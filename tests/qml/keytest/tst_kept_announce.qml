import QtQuick
import QtTest

Item {
  id: host
  width: 300; height: 300
  property bool opened: true
  property bool canLogin: true
  property string logoutKeptError: ""
  property string logoutRetryNote: ""
  property color urgent: "red"
  property string fontFamily: "sans"
  property int fontBody: 14
  property var heard: []
  function trErr(s) { return s }

  QtObject {
    id: loginPane
    readonly property var panel: host
  }

  Column {
    id: logoutKeptBox
    width: parent.width
    visible: loginPane.panel.canLogin && loginPane.panel.logoutKeptError.length > 0

    function announce(line) {
      line.Accessible.announce(line.text)
      loginPane.panel.heard = loginPane.panel.heard.concat([(line === logoutKeptReasonText ? "reason " : "note ") + line.text])
    }

    Text {
      id: logoutKeptReasonText
      textFormat: Text.PlainText
      width: parent.width
      text: loginPane.panel.trErr(loginPane.panel.logoutKeptError)
      color: loginPane.panel.urgent
      font.family: loginPane.panel.fontFamily
      font.pixelSize: loginPane.panel.fontBody
      wrapMode: Text.Wrap

      Accessible.role: Accessible.StaticText
      Accessible.name: text
      readonly property bool shown: loginPane.panel.opened && visible
      onShownChanged: if (shown) {
        logoutKeptBox.announce(logoutKeptReasonText)
        if (loginPane.panel.logoutRetryNote.length > 0) logoutKeptBox.announce(logoutRetryNoteText)
      }
    }

    Text {
      id: logoutRetryNoteText
      textFormat: Text.PlainText
      width: parent.width
      visible: loginPane.panel.logoutRetryNote.length > 0
      text: loginPane.panel.logoutRetryNote
      color: loginPane.panel.urgent
      font.family: loginPane.panel.fontFamily
      font.pixelSize: loginPane.panel.fontBody
      wrapMode: Text.Wrap

      Accessible.role: Accessible.StaticText
      Accessible.name: text
      onTextChanged: if (loginPane.panel.logoutRetryNote.length > 0 && logoutKeptReasonText.shown) logoutKeptBox.announce(logoutRetryNoteText)
    }
  }

  TestCase {
    name: "KeptAnnounce"
    when: windowShown

    function init() {
      host.opened = true
      host.canLogin = true
      host.logoutKeptError = ""
      host.logoutRetryNote = ""
      host.heard = []
    }

    function test_lineShowingInOpenPanel() {
      host.logoutKeptError = "kept"
      compare(host.heard, ["reason kept"])
    }

    function test_reopenWithLineUp() {
      host.logoutKeptError = "kept"
      host.opened = false
      compare(host.heard, ["reason kept"])
      host.opened = true
      compare(host.heard, ["reason kept", "reason kept"])
    }

    function test_reopenWithNoteUp() {
      host.logoutKeptError = "kept"
      host.logoutRetryNote = "boom"
      host.opened = false
      host.opened = true
      compare(host.heard, ["reason kept", "note boom", "reason kept", "note boom"])
    }

    function test_flipWhileClosed() {
      host.opened = false
      host.logoutKeptError = "kept"
      host.canLogin = false
      host.canLogin = true
      host.logoutRetryNote = "boom"
      compare(host.heard, [])
      host.opened = true
      compare(host.heard, ["reason kept", "note boom"])
    }

    function test_noteLandsOnShownLine() {
      host.logoutKeptError = "kept"
      host.logoutRetryNote = "boom"
      host.logoutRetryNote = ""
      host.logoutRetryNote = "boom"
      compare(host.heard, ["reason kept", "note boom", "note boom"])
    }

    function test_noteOnHiddenLine() {
      host.logoutKeptError = "kept"
      host.canLogin = false
      host.logoutRetryNote = "boom"
      compare(host.heard, ["reason kept"])
      host.canLogin = true
      compare(host.heard, ["reason kept", "reason kept", "note boom"])
    }
  }
}
