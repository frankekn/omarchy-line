// The focus rule (Panel.qml settleFocus and its two triggers) on Qt's own
// focus machinery. The rule block below is a verbatim copy of Panel.qml's;
// tests/qml/run.js fails when the two differ. The layers stand in for the
// panel's: the login column shows while needsLogin, the list and chat columns
// by view and twoPane, a TextInput outside them for a visible field the rule
// must leave alone, and msgMenu: a real Popup with the input page's field,
// whose onVisibleChanged is a verbatim copy of Panel.qml's (run.js checks).
// Qt.callLater needs the event loop, hence wait(0) after each change.
//
//   QT_QPA_PLATFORM=offscreen qmltestrunner -input tst_focus_rule.qml
import QtQuick
import QtTest
import QtQuick.Window
import QtQuick.Controls

Item {
  id: root
  width: 300; height: 300
  property bool needsLogin: false
  property string view: "chat"
  property bool twoPane: false
  property var lightbox: null
  property bool keptShown: true
  property bool hasChat: true
  // The panel itself (Panel.qml root.opened). Closing it closes the menu.
  property bool opened: true
  onOpenedChanged: if (!opened) msgMenu.close()
  readonly property Item focusLanding:
    root.needsLogin ? keyCatcher : (root.view === "chat" ? replyField : searchField)
  // Verbatim from Panel.qml.
  property Item focusPlaced: null
  readonly property Item focusHolder: keyCatcher.Window.activeFocusItem
  onFocusHolderChanged: {
    if (!root.focusHolder) return
    if (root.focusHolder !== root.focusPlaced) root.focusPlaced = null
    Qt.callLater(root.settleFocus)
  }
  onFocusLandingChanged: Qt.callLater(root.settleFocus)
  function settleFocus() {
    var held = keyCatcher.Window.activeFocusItem
    var land = root.focusLanding
    if (!held || !land || held === land) return
    // Disabling the item that has focus hands it to the window's root item,
    // where keys reach nothing (the reply box when a two-pane chat is
    // removed). That counts as hidden.
    var nowhere = held === keyCatcher.Window.contentItem
    if (held.visible && !nowhere && held !== root.focusPlaced) return
    root.focusPlaced = land
    land.forceActiveFocus()
  }
  Connections {
    target: root.focusHolder
    function onVisibleChanged() {
      if (root.focusHolder && !root.focusHolder.visible) Qt.callLater(root.settleFocus)
    }
  }

  // Another window, to take activation away from this one.
  Window { id: otherWin; width: 50; height: 50; visible: false
    TextInput { width: 40; height: 20; focus: true } }

  // Panel.qml's openPicture() focus lines (run.js checks them there).
  function openPicture() { root.lightbox = { s: 1 }; keyCatcher.forceActiveFocus(); root.focusPlaced = null }

  // The shipped dispatcher, as in tst_logout_key.qml.
  PanelKeyCatcher {
    id: keyCatcher; objectName: "keyCatcher"
    anchors.fill: parent
    focus: true
    Column {
      visible: root.needsLogin
      Text { id: retry; objectName: "retry"; text: "retry"; visible: root.keptShown }
    }
    Column {
      y: 40
      visible: !root.needsLogin && (root.twoPane || root.view === "list")
      TextInput { id: searchField; objectName: "searchField"; width: 100; height: 20 }
      Text { id: logoutLabel; objectName: "logoutLabel"; text: "logout" }
    }
    Column {
      y: 100
      visible: !root.needsLogin && (root.twoPane || root.view === "chat")
      TextInput { id: replyField; objectName: "replyField"; width: 100; height: 20; enabled: root.hasChat }
    }
    TextInput { id: otherInput; objectName: "otherInput"; width: 50; height: 20; y: 200 }
    Popup {
      id: msgMenu
      property string page: ""
      property string category: ""
      readonly property bool inputPage: msgMenu.page === "new" || msgMenu.page === "rename"
      padding: 0; modal: false; focus: true
      closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
      x: 150; y: 100; width: 120; height: 60
      onOpenedChanged: if (!opened && root.opened) root.dropBodyFocus()
      contentItem: Column {
        Text { text: "menu" }
        TextField {
          id: menuInput; objectName: "menuInput"; width: 100
          visible: msgMenu.inputPage
          // Verbatim from Panel.qml.
              onVisibleChanged: {
                // 離開輸入頁（選單關掉也算）就放掉 focus。Popup 是 focus scope，
                // 留著的話之後每次開選單，Qt 都把鍵盤交給這個看不見的輸入框：
                // 焦點規則會把它搬到選單底下（Enter 送出回覆草稿、Esc 關不掉選單）。
                // 放掉之後，開選單時鍵盤在 Popup 自己身上，Esc 由 closePolicy 關掉。
                if (!visible) { focus = false; return }
                text = msgMenu.page === "rename" ? msgMenu.category : ""
                forceActiveFocus()
                selectAll()
              }
          Keys.onEscapePressed: msgMenu.close()
        }
      }
    }
  }
  function dropBodyFocus() { if (root.focusLanding) root.focusLanding.forceActiveFocus() }
  TestCase {
    name: "Rule"
    when: windowShown
    function holder() { return keyCatcher.Window.activeFocusItem }
    function init() {
      root.lightbox = null; root.keptShown = true; root.needsLogin = false; root.view = "chat"; root.twoPane = false
      root.opened = true; msgMenu.close(); root.hasChat = true
      wait(0); root.focusPlaced = null
    }
    function test_restartBackToReply() {
      replyField.forceActiveFocus()
      root.needsLogin = true; wait(0)
      compare(holder(), keyCatcher, "restart: hidden reply hands to catcher")
      root.needsLogin = false; wait(0)
      compare(holder(), replyField, "back: reply")
    }
    function test_escParkedStays() {
      replyField.forceActiveFocus(); keyCatcher.forceActiveFocus()   // Esc out of the reply box
      root.needsLogin = true; wait(0); root.needsLogin = false; wait(0)
      compare(holder(), keyCatcher, "user-parked catcher stays (as main)")
    }
    function test_lightboxRestart() {
      replyField.forceActiveFocus(); openPicture(); wait(0)
      root.needsLogin = true; wait(0); root.needsLogin = false; wait(0)
      compare(holder(), keyCatcher, "lightbox keeps catcher")
    }
    function test_logoutFromLabelThenLogin() {
      root.view = "list"; wait(0)
      logoutLabel.forceActiveFocus()
      root.needsLogin = true; wait(0)
      compare(holder(), keyCatcher, "hidden 登出 hands to catcher")
      root.needsLogin = false; wait(0)
      compare(holder(), searchField, "login after: search box")
    }
    function test_logoutFromSearch() {
      root.view = "list"; wait(0)
      searchField.forceActiveFocus()
      root.needsLogin = true; wait(0)
      compare(holder(), keyCatcher, "hidden search hands to catcher")
    }
    function test_visibleInputKeepsFocus() {
      otherInput.forceActiveFocus()
      root.needsLogin = true; wait(0); root.needsLogin = false; wait(0)
      compare(holder(), otherInput, "a visible input keeps focus across a restart")
    }
    function test_hiddenRetryOffline() {
      root.view = "list"; root.needsLogin = true; wait(0)
      retry.forceActiveFocus()
      root.needsLogin = false; wait(0)
      compare(holder(), searchField, "hidden retry hands to landing")
    }
    function test_keptLineHidesOnLoginScreen() {
      root.needsLogin = true; wait(0)
      retry.forceActiveFocus()
      root.keptShown = false; wait(0)   // the kept line hides when a QR login starts
      compare(holder(), keyCatcher, "retry hidden on the login screen: catcher")
    }
    function test_twoPaneViewSwitchLeavesFocus() {
      root.twoPane = true; root.view = "list"; wait(0)
      searchField.forceActiveFocus()
      root.view = "chat"; wait(0)
      compare(holder(), searchField, "two-pane: visible search keeps focus on a view switch")
    }
    // After the input page was used once, a later menu still owns the keys:
    // focus stays in the open Popup, Return reaches no field under it, and
    // Esc closes it. Before, the hidden field kept the Popup's scope focus,
    // the rule moved it to the reply box, and the menu stayed open.
    function test_menuAfterInputPage() {
      var sent = 0
      replyField.accepted.connect(function () { sent++ })
      replyField.forceActiveFocus(); wait(0)
      msgMenu.page = "new"; msgMenu.open(); wait(30)
      compare(holder(), menuInput, "the input page focuses its field")
      keyClick(Qt.Key_Escape); wait(30)
      compare(msgMenu.opened, false, "Esc cancels the input page")
      compare(holder(), replyField, "closing hands back to the landing")
      msgMenu.page = ""; msgMenu.open(); wait(30)
      verify(holder() !== menuInput && holder() !== replyField,
             "focus is in the open menu, not on its hidden field or under it")
      keyClick(Qt.Key_Return); wait(30)
      compare(sent, 0, "Return does not reach the reply box under the menu")
      compare(msgMenu.opened, true)
      keyClick(Qt.Key_Escape); wait(30)
      compare(msgMenu.opened, false, "Esc closes the menu")
      compare(holder(), replyField)
    }
    function test_panelCloseClosesMenu() {
      replyField.forceActiveFocus(); wait(0)
      msgMenu.page = ""; msgMenu.open(); wait(30)
      root.opened = false; wait(0)
      compare(msgMenu.opened, false, "closing the panel closes the menu")
      root.opened = true; wait(0)
      replyField.forceActiveFocus(); wait(30)   // LinePanel's focusTarget on open
      compare(msgMenu.opened, false, "the menu does not come back over the landing")
      compare(holder(), replyField)
    }
    function test_lightboxAfterRestartWhileAway() {
      replyField.forceActiveFocus(); wait(0)
      root.needsLogin = true; wait(0)              // rule parks focus on the catcher
      away()
      root.needsLogin = false; wait(0)             // ends while away: nothing to move yet
      // Re-activation and a picture click in one event batch, before the rule runs.
      keyCatcher.Window.window.requestActivate(); root.openPicture()
      wait(50); otherWin.visible = false; wait(20)
      compare(holder(), keyCatcher, "the lightbox keeps the keys, not the reply box under it")
    }
    function test_disabledReplyToLanding() {
      root.twoPane = true; root.view = "chat"; wait(0)
      replyField.forceActiveFocus(); wait(0)
      root.hasChat = false; root.view = "list"; wait(30)   // the open chat was removed
      compare(holder(), searchField, "a disabled reply box hands focus to the landing, not the window's root item")
    }
    function test_userMoveClearsPlaced() {
      replyField.forceActiveFocus()
      root.needsLogin = true; wait(0)             // rule places catcher
      otherInput.forceActiveFocus(); keyCatcher.forceActiveFocus()  // user moves away and back
      root.needsLogin = false; wait(0)
      compare(holder(), keyCatcher, "a placement the user moved off is no longer the rule's")
    }
    function away() { otherWin.visible = true; otherWin.requestActivate(); wait(50) }
    function back() { keyCatcher.Window.window.requestActivate(); wait(50); otherWin.visible = false; wait(20) }
    function test_windowSwitchDuringRestart() {
      replyField.forceActiveFocus()
      root.needsLogin = true; wait(0)
      compare(holder(), keyCatcher, "restart parks focus on the catcher")
      away(); back()
      root.needsLogin = false; wait(0)
      compare(holder(), replyField, "a window switch in between keeps the placement: back to reply")
    }
    function test_restartStartsWhileAway() {
      replyField.forceActiveFocus()
      away()
      root.needsLogin = true; wait(0)
      back()
      compare(holder(), keyCatcher, "the reply box hidden while away is left on return")
      root.needsLogin = false; wait(0)
      compare(holder(), replyField, "and the turn back returns it")
    }
    function test_restartEndsWhileAway() {
      replyField.forceActiveFocus()
      root.needsLogin = true; wait(0)
      away()
      root.needsLogin = false; wait(0)
      back()
      compare(holder(), replyField, "a restart that ends while away returns focus on return")
    }
    function test_escParkedSurvivesWindowSwitch() {
      replyField.forceActiveFocus()
      keyCatcher.forceActiveFocus()
      away(); back()
      compare(holder(), keyCatcher, "Esc-parked focus stays after a window switch")
    }
  }
}
