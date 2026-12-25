pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Effects
import "../PanelKit.js" as PanelKit

// 圓形大頭貼。圓角遮罩要一張材質，材質要一個 FBO —— 沒有圖的那幾列不該付這個錢，
// 所以 hasPicture 是 false 時整組圖層都不開，看得見的就是底下那顆縮寫圓；圖載不到
// （檔案被清掉了）也是退回同一顆，不會留一個空洞。
// Quickshell.Widgets 的 ClippingRectangle 也做得到，但那個模組的外掛只註冊在
// quickshell 執行檔裡（qmldir 是 optional plugin + prefer :/qt/qml/…），qmllint
// 和純 qml 都吃不到；MultiEffect 是 shell 自己在用的那一套（Tray、image-picker）。
Item {
  id: badge
  required property var panel

  // 本機絕對路徑，空字串代表沒有大頭貼
  property string picture: ""
  // 沒有大頭貼時畫的縮寫
  property string label: ""
  // 配色用的 mid
  property string seed: ""
  readonly property bool hasPicture: badge.picture.length > 0

  Rectangle {
    anchors.fill: parent
    radius: width / 2
    color: badge.panel.avatarColor(badge.seed)

    Text {
      textFormat: Text.PlainText
      anchors.centerIn: parent
      text: badge.label
      // 底色是固定的深色，白字才一定讀得到 —— 跟著主題走會在淺色主題上消失。
      color: "#ffffff"
      font.family: badge.panel.fontFamily
      font.pixelSize: Math.max(1, Math.round(parent.width * 0.5))
    }
  }

  Item {
    id: circleMask
    anchors.fill: parent
    visible: false
    layer.enabled: badge.hasPicture

    Rectangle {
      anchors.fill: parent
      radius: width / 2
      color: "white"
    }
  }

  Image {
    id: badgePicture
    anchors.fill: parent
    // 載入中、或路徑指到一個已經不在的檔案時，看得見的是底下那顆縮寫圓。
    visible: badge.hasPicture && badgePicture.status === Image.Ready
    source: badge.hasPicture ? PanelKit.fileUrl(badge.picture) : ""
    fillMode: Image.PreserveAspectCrop
    asynchronous: true
    cache: true
    // 用邏輯像素解碼在 HiDPI 上是糊的（跟 shell 的 Tray 同一個理由）。
    sourceSize.width: Math.round(width * Screen.devicePixelRatio)
    sourceSize.height: Math.round(height * Screen.devicePixelRatio)
    layer.enabled: badgePicture.visible
    layer.smooth: true
    layer.effect: MultiEffect {
      maskEnabled: true
      maskSource: circleMask
      maskThresholdMin: 0.5
      maskSpreadAtMin: 0.1
    }
  }
}
