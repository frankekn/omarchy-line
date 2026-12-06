// The focus rule (Panel.qml settleFocus and its two triggers) on Qt's own
// focus machinery. The rule block below is a verbatim copy of Panel.qml's;
// tests/qml/run.js fails when the two differ. The layers stand in for the
// panel's: the login column shows while needsLogin, the list and chat columns
// by view and twoPane, and a TextInput outside them for an open menu.
// Qt.callLater needs the event loop, hence wait(0) after each change.
//
//   QT_QPA_PLATFORM=offscreen qmltestrunner -input tst_focus_rule.qml
import QtQuick
import QtTest
import QtQuick.Window

Item {
  id: root
  width: 300; height: 300
  property bool needsLogin: false
  property string view: "chat"
  property bool twoPane: false
  property var lightbox: null
  property bool keptShown: true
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
    if (held.visible && held !== root.focusPlaced) return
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

  function openPicture() { root.lightbox = { s: 1 }; keyCatcher.forceActiveFocus() }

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
      TextInput { id: replyField; objectName: "replyField"; width: 100; height: 20 }
    }
    TextInput { id: menuInput; objectName: "menuInput"; width: 50; height: 20; y: 200 }
  }
  TestCase {
    name: "Rule"
    when: windowShown
    function holder() { return keyCatcher.Window.activeFocusItem }
    function init() {
      root.lightbox = null; root.keptShown = true; root.needsLogin = false; root.view = "chat"; root.twoPane = false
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
    function test_menuKeepsFocus() {
      menuInput.forceActiveFocus()
      root.needsLogin = true; wait(0); root.needsLogin = false; wait(0)
      compare(holder(), menuInput, "visible menu input keeps focus")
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
    function test_userMoveClearsPlaced() {
      replyField.forceActiveFocus()
      root.needsLogin = true; wait(0)             // rule places catcher
      menuInput.forceActiveFocus(); keyCatcher.forceActiveFocus()  // user moves away and back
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
