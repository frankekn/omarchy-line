import QtQuick

// 三個捲動區各掛一顆，實作只有這一份。只吃滾輪：acceptedButtons 是 NoButton，
// 按下、拖曳、點擊照樣穿過去給下面的 delegate（滾輪的送達不看 acceptedButtons，
// 這一層還是收得到），interactive 也就原封不動，觸控和拖曳仍歸 Flickable。
// ListView／GridView 會把宣告在裡面的 Item 收進 contentItem，座標是內容座標，
// 所以貼著整份內容鋪，y 跟著 originY（虛擬化之後內容頂端不一定是 0）——
// 捲到哪裡滑鼠都還在這一層上面。它疊在 delegate 底下沒關係：delegate 沒有人接
// 滾輪，事件會一路往下找到這裡才被吃掉，Flickable 自己那套步距就輪不到。
MouseArea {
  id: wheelSpeed
  required property var panel

  required property Flickable view

  y: wheelSpeed.view.originY
  width: wheelSpeed.view.width
  height: Math.max(wheelSpeed.view.height, wheelSpeed.view.contentHeight)
  acceptedButtons: Qt.NoButton
  onWheel: function(wheel) {
    panel.wheelScroll(wheelSpeed.view, wheel.angleDelta.y, wheel.pixelDelta.y)
  }
}
