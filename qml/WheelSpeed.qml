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

  // 一格滾輪還沒走完的距離，正的往上。記距離不記終點：滑到一半前置了一頁舊訊息、
  // 或上面的圖片長高了，contentY 整個位移，剩下的距離還是對的。
  property real remaining: 0
  readonly property bool climbing: remaining > 0
  property double lastWheelAt: 0

  function stop() { wheelSpeed.remaining = 0 }

  y: wheelSpeed.view.originY
  width: wheelSpeed.view.width
  height: Math.max(wheelSpeed.view.height, wheelSpeed.view.contentHeight)
  acceptedButtons: Qt.NoButton
  onWheel: function(wheel) {
    var now = Date.now()
    var streaming = now - wheelSpeed.lastWheelAt < 20
    wheelSpeed.lastWheelAt = now
    var distance = panel.wheelDistance(wheel.angleDelta.y, wheel.pixelDelta.y)
    // 觸控板（一直來、或一次只有一點點）本來就是連續的，直接跟手；補動畫只會變成延遲。
    if (!panel.smoothScroll || streaming || Math.abs(distance) < 24) {
      panel.wheelScroll(wheelSpeed.view, wheel.angleDelta.y, wheel.pixelDelta.y)
      return
    }
    // 換方向就從現在的位置走，不必先把反方向剩下的走完。
    if (wheelSpeed.remaining * distance < 0) wheelSpeed.remaining = 0
    wheelSpeed.remaining += distance
  }

  // 每一幀走掉剩下的一部分，照時間算，60 Hz 和 120 Hz 一樣快（約 0.15 秒走完）。
  FrameAnimation {
    running: wheelSpeed.remaining !== 0
    onTriggered: {
      var left = wheelSpeed.remaining
      var step = left * (1 - Math.exp(-Math.min(frameTime || 1 / 60, 0.05) / 0.035))
      if (Math.abs(left - step) < 0.5) step = left
      wheelSpeed.remaining = left - step
      if (!panel.scrollBy(wheelSpeed.view, step)) wheelSpeed.stop()
    }
  }
}
