// Nothing under the lightbox reacts to the pointer. The chat under it has the
// same kinds of handlers as Panel.qml's: a thumbnail MouseArea that hovers and
// opens the message menu on a right click, a message body's HoverHandler, and
// WheelSpeed (a MouseArea that takes only the wheel) in the message list. The
// lightbox on top is the backdrop MouseArea verbatim from Panel.qml (run.js
// checks it) and, for the picture, a MouseArea that takes only the left
// button and the wheel, as lightArea does.
//
//   QT_QPA_PLATFORM=offscreen qmltestrunner -input tst_lightbox_input.qml
import QtQuick
import QtTest

Item {
  id: root
  width: 300; height: 300
  property var lightbox: ({ s: 1 })
  property int closed: 0
  property int menus: 0
  property int listWheels: 0
  property int pictureWheels: 0
  function closeLightbox() { root.closed++ }

  // The chat under the lightbox: the list's wheel everywhere, a thumbnail on
  // the left half and a message body on the right, side by side so neither
  // takes the hover from the other. Any event that gets through the lightbox
  // lands on one of these.
  Item {
    anchors.fill: parent
    MouseArea {
      id: listWheel
      anchors.fill: parent
      acceptedButtons: Qt.NoButton
      onWheel: function(wheel) { root.listWheels++ }
    }
    Item {
      x: 150; width: 150; height: parent.height
      HoverHandler { id: bodyHover }
    }
    MouseArea {
      id: thumbHover
      x: 0; width: 150; height: parent.height
      hoverEnabled: true
      acceptedButtons: Qt.LeftButton | Qt.RightButton
      onClicked: function(mouse) { if (mouse.button === Qt.RightButton) root.menus++ }
    }
  }

  Item {
    id: lightboxLayer
    anchors.fill: parent
    visible: !!root.lightbox

    // Verbatim from Panel.qml (the backdrop).
        // 燈箱蓋住整張卡片，底下的清單／輸入框不該還點得到；點空白處等於關掉。
        // Every button, the hover and the wheel stop here. A right click let
        // through opened the message menu on a thumbnail under the lightbox,
        // and closing that menu focused the reply box under it; the wheel
        // scrolled the list and the hover lit thumbnails. Qt takes the cursor
        // from the topmost item that sets one, so this one sets the arrow, or
        // a thumbnail's hand shows through. lightArea above takes only the
        // left button and the wheel, so the rest over the picture also ends
        // here. Only a left click closes.
        MouseArea {
          anchors.fill: parent
          acceptedButtons: Qt.AllButtons
          hoverEnabled: true
          cursorShape: Qt.ArrowCursor
          onClicked: function(mouse) { if (mouse.button === Qt.LeftButton) root.closeLightbox() }
          onWheel: function(wheel) { wheel.accepted = true }
        }

    // The picture: the top 200px, as lightStage sits above the caption.
    MouseArea {
      id: lightArea
      x: 0; y: 0; width: parent.width; height: 200
      acceptedButtons: Qt.LeftButton
      onWheel: function(wheel) { root.pictureWheels++ }
    }
  }

  TestCase {
    name: "LightboxInput"
    when: windowShown

    // Below the picture, where only the backdrop is between the pointer and
    // the chat (the caption and hint lines), over the thumbnail.
    readonly property int belowX: 75
    readonly property int belowY: 260

    function init() {
      root.closed = 0; root.menus = 0; root.listWheels = 0; root.pictureWheels = 0
      mouseMove(root, 5, 5); wait(0)
    }
    function test_rightClickOnPicture() {
      mouseClick(root, 75, 100, Qt.RightButton); wait(0)
      compare(root.menus, 0, "a right click on the picture opens no menu under it")
      compare(root.closed, 0, "and does not close the lightbox")
    }
    function test_rightClickBelowPicture() {
      mouseClick(root, belowX, belowY, Qt.RightButton); wait(0)
      compare(root.menus, 0, "a right click beside the picture opens no menu under it")
      compare(root.closed, 0, "and does not close the lightbox")
    }
    function test_middleClick() {
      mouseClick(root, belowX, belowY, Qt.MiddleButton); wait(0)
      mouseClick(root, 75, 100, Qt.MiddleButton); wait(0)
      compare(root.closed, 0, "a middle click does not close the lightbox")
    }
    function test_leftClickBelowPictureCloses() {
      mouseClick(root, belowX, belowY, Qt.LeftButton); wait(0)
      compare(root.closed, 1, "a left click beside the picture closes the lightbox")
      compare(root.menus, 0)
    }
    function test_wheelBelowPicture() {
      mouseWheel(root, belowX, belowY, 0, -120); wait(0)
      compare(root.listWheels, 0, "the wheel beside the picture does not scroll the list under it")
      mouseWheel(root, 150, 100, 0, -120); wait(0)
      compare(root.pictureWheels, 1, "the wheel on the picture still zooms it")
      compare(root.listWheels, 0)
    }
    function test_hoverThumbnail() {
      mouseMove(root, belowX, belowY); wait(20)
      mouseMove(root, belowX + 5, belowY + 5); wait(20)
      compare(thumbHover.containsMouse, false, "no hover on a thumbnail under the lightbox")
      mouseMove(root, 75, 100); wait(20)
      compare(thumbHover.containsMouse, false, "nor under the picture")
    }
    function test_hoverMessageBody() {
      mouseMove(root, 225, belowY); wait(20)
      mouseMove(root, 230, belowY + 5); wait(20)
      compare(bodyHover.hovered, false, "no hover on a message body under the lightbox")
      mouseMove(root, 225, 100); wait(20)
      compare(bodyHover.hovered, false, "nor under the picture")
    }
  }
}
