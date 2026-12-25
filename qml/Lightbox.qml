import QtQuick

Item {
  id: lightboxLayer
  required property var panel
  required property int stageMargin
  anchors.fill: parent
  visible: !!lightboxLayer.panel.lightbox

  Rectangle {
    anchors.fill: parent
    color: Qt.rgba(0, 0, 0, 0.93)
  }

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
    onClicked: function(mouse) { if (mouse.button === Qt.LeftButton) lightboxLayer.panel.closeLightbox() }
    onWheel: function(wheel) { wheel.accepted = true }
  }

  Item {
    id: lightStage
    anchors.left: parent.left
    anchors.right: parent.right
    anchors.top: parent.top
    anchors.bottom: lightCaption.top
    anchors.bottomMargin: lightboxLayer.stageMargin
    clip: true

    CachedImage {
      id: lightImg
      panel: lightboxLayer.panel
      anchors.fill: parent
      remoteSource: lightboxLayer.panel.lightbox ? lightboxLayer.panel.lightbox.source : ""
      asynchronous: true
      cache: false
      fillMode: Image.PreserveAspectFit
      transform: [
        Scale {
          origin.x: lightImg.width / 2
          origin.y: lightImg.height / 2
          xScale: lightboxLayer.panel.lightScale
          yScale: lightboxLayer.panel.lightScale
        },
        Translate { x: lightboxLayer.panel.lightX; y: lightboxLayer.panel.lightY }
      ]
    }

    MouseArea {
      id: lightArea
      anchors.fill: parent
      acceptedButtons: Qt.LeftButton
      cursorShape: lightboxLayer.panel.lightScale > 1 ? Qt.OpenHandCursor : Qt.ArrowCursor

      // grabX/grabY 是上一格的位置（平移用增量），pressX/pressY 是按下的那一點
      // （判斷有沒有拖曳用總位移）—— 兩者不能共用，邊拖邊更新就永遠不會超過門檻。
      property real grabX: 0
      property real grabY: 0
      property real pressX: 0
      property real pressY: 0
      property bool dragged: false

      function applyPan(x, y) {
        var c = lightboxLayer.panel.clampPan(x, y, lightboxLayer.panel.lightScale,
                              lightImg.paintedWidth, lightImg.paintedHeight, width, height)
        lightboxLayer.panel.lightX = c.x
        lightboxLayer.panel.lightY = c.y
      }

      onPressed: function(mouse) {
        lightArea.grabX = mouse.x
        lightArea.grabY = mouse.y
        lightArea.pressX = mouse.x
        lightArea.pressY = mouse.y
        lightArea.dragged = false
      }
      onPositionChanged: function(mouse) {
        if (lightboxLayer.panel.isDrag(mouse.x - lightArea.pressX, mouse.y - lightArea.pressY))
          lightArea.dragged = true
        if (lightboxLayer.panel.lightScale <= 1) return
        lightArea.applyPan(lightboxLayer.panel.lightX + mouse.x - lightArea.grabX,
                           lightboxLayer.panel.lightY + mouse.y - lightArea.grabY)
        lightArea.grabX = mouse.x
        lightArea.grabY = mouse.y
      }
      // 只有點在圖外面（背景）才關；拖完放開的那一下也不算點擊，
      // 否則平移一次圖就不見了。
      onClicked: function(mouse) {
        if (lightArea.dragged) return
        if (lightboxLayer.panel.outsidePicture(mouse.x, mouse.y, width, height, lightboxLayer.panel.lightX, lightboxLayer.panel.lightY,
                                lightboxLayer.panel.lightScale, lightImg.paintedWidth, lightImg.paintedHeight))
          lightboxLayer.panel.closeLightbox()
      }
      onDoubleClicked: function(mouse) {
        // 已經放大就一次縮回 1×（zoomAt 會夾到下限並歸零平移）。
        var z = lightboxLayer.panel.zoomAt(lightboxLayer.panel.lightScale, lightboxLayer.panel.lightX, lightboxLayer.panel.lightY,
                            mouse.x - width / 2, mouse.y - height / 2,
                            lightboxLayer.panel.lightScale > 1 ? 0.01 : 2)
        lightboxLayer.panel.lightScale = z.scale
        lightArea.applyPan(z.x, z.y)
      }
      onWheel: function(wheel) {
        var z = lightboxLayer.panel.zoomAt(lightboxLayer.panel.lightScale, lightboxLayer.panel.lightX, lightboxLayer.panel.lightY,
                            wheel.x - width / 2, wheel.y - height / 2,
                            wheel.angleDelta.y > 0 ? 1.2 : 1 / 1.2)
        lightboxLayer.panel.lightScale = z.scale
        lightArea.applyPan(z.x, z.y)
      }
    }
  }

  Text {
    id: lightCaption
    textFormat: Text.PlainText
    anchors.left: parent.left
    anchors.right: parent.right
    anchors.bottom: lightHint.top
    horizontalAlignment: Text.AlignHCenter
    elide: Text.ElideMiddle
    text: lightboxLayer.panel.lightboxCaption()
    color: lightboxLayer.panel.foreground
    font.family: lightboxLayer.panel.fontFamily
    font.pixelSize: lightboxLayer.panel.fontBody
  }

  Text {
    id: lightHint
    textFormat: Text.PlainText
    anchors.left: parent.left
    anchors.right: parent.right
    anchors.bottom: parent.bottom
    horizontalAlignment: Text.AlignHCenter
    text: lightboxLayer.panel.tr("lightbox.hint")
    color: lightboxLayer.panel.dim
    font.family: lightboxLayer.panel.fontFamily
    font.pixelSize: Math.max(1, lightboxLayer.panel.fontBody - 1)
  }
}
