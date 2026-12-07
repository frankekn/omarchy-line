import QtQuick
import QtTest

Item {
  id: root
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

  Column {
    width: parent.width
    Column {
      id: logoutKeptBox
      width: parent.width
      visible: root.canLogin && root.logoutKeptError.length > 0

      function announce(line) {
        line.Accessible.announce(line.text)
        root.heard = root.heard.concat([(line === logoutKeptReasonText ? "reason " : "note ") + line.text])
      }

          Text {
            id: logoutKeptReasonText
            width: parent.width
            text: root.trErr(root.logoutKeptError)
            color: root.urgent
            font.family: root.fontFamily
            font.pixelSize: root.fontBody
            wrapMode: Text.Wrap

            Accessible.role: Accessible.StaticText
            Accessible.name: text
            readonly property bool shown: root.opened && visible
            onShownChanged: if (shown) {
              logoutKeptBox.announce(logoutKeptReasonText)
              if (root.logoutRetryNote.length > 0) logoutKeptBox.announce(logoutRetryNoteText)
            }
          }

          Text {
            id: logoutRetryNoteText
            width: parent.width
            visible: root.logoutRetryNote.length > 0
            text: root.logoutRetryNote
            color: root.urgent
            font.family: root.fontFamily
            font.pixelSize: root.fontBody
            wrapMode: Text.Wrap

            Accessible.role: Accessible.StaticText
            Accessible.name: text
            onTextChanged: if (root.logoutRetryNote.length > 0 && logoutKeptReasonText.shown) logoutKeptBox.announce(logoutRetryNoteText)
          }
    }
  }

  TestCase {
    name: "KeptAnnounce"
    when: windowShown

    function init() {
      root.opened = true
      root.canLogin = true
      root.logoutKeptError = ""
      root.logoutRetryNote = ""
      root.heard = []
    }

    function test_lineShowingInOpenPanel() {
      root.logoutKeptError = "kept"
      compare(root.heard, ["reason kept"])
    }

    function test_reopenWithLineUp() {
      root.logoutKeptError = "kept"
      root.opened = false
      compare(root.heard, ["reason kept"])
      root.opened = true
      compare(root.heard, ["reason kept", "reason kept"])
    }

    function test_reopenWithNoteUp() {
      root.logoutKeptError = "kept"
      root.logoutRetryNote = "boom"
      root.opened = false
      root.opened = true
      compare(root.heard, ["reason kept", "note boom", "reason kept", "note boom"])
    }

    function test_flipWhileClosed() {
      root.opened = false
      root.logoutKeptError = "kept"
      root.canLogin = false
      root.canLogin = true
      root.logoutRetryNote = "boom"
      compare(root.heard, [])
      root.opened = true
      compare(root.heard, ["reason kept", "note boom"])
    }

    function test_noteLandsOnShownLine() {
      root.logoutKeptError = "kept"
      root.logoutRetryNote = "boom"
      root.logoutRetryNote = ""
      root.logoutRetryNote = "boom"
      compare(root.heard, ["reason kept", "note boom", "note boom"])
    }

    function test_noteOnHiddenLine() {
      root.logoutKeptError = "kept"
      root.canLogin = false
      root.logoutRetryNote = "boom"
      compare(root.heard, ["reason kept"])
      root.canLogin = true
      compare(root.heard, ["reason kept", "reason kept", "note boom"])
    }
  }
}
