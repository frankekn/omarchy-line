// Drive the production lightbox over a thumbnail, message body and list wheel.
import QtQuick
import QtTest
import "../../../qml"

Item {
  id: root
  width: 300; height: 300
  property var lightbox: ({ source: "" })
  property real lightScale: 1
  property real lightX: 0
  property real lightY: 0
  property bool sockConnected: false
  property var imagePaths: ({})
  property color foreground: "white"
  property color dim: "gray"
  property string fontFamily: "sans-serif"
  property int fontBody: 14
  function lightboxCaption() { return "Picture" }
  function tr(key) { return key }
  function fetchImage(url) {}
  function releaseImage(url) {}
  function zoomAt(scale, x, y, cx, cy, factor) {
    root.pictureWheels++
    return { scale: scale * factor, x: x, y: y }
  }
  function clampPan(x, y) { return { x: x, y: y } }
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

  Lightbox { panel: root; stageMargin: 70 }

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
