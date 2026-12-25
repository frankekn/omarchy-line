import QtQuick
import qs.Commons
import qs.Commons as Commons

// 選單裡的一格。最近用過那一排和格子共用這一個 —— 兩份的話「點下去會送出」
// 遲早只剩一邊還對。modelData 是 required：GridView 和 Repeater 都會自己填。
Item {
  id: stickerCell

  required property var panel
  required property var modelData
  property int side: Style.space(64)

  width: stickerCell.side
  height: stickerCell.side

  Rectangle {
    anchors.fill: parent
    anchors.margins: Style.space(2)
    radius: Style.cornerRadius
    color: stickerCellHover.containsMouse
      ? Style.hoverFillFor(stickerCell.panel.foreground, Commons.Color.accent) : "transparent"
  }

  CachedImage {
    id: stickerCellImage
    panel: stickerCell.panel
    anchors.fill: parent
    anchors.margins: Style.space(6)
    remoteSource: stickerCell.modelData ? String(stickerCell.modelData.url || "") : ""
    asynchronous: true
    fillMode: Image.PreserveAspectFit
    // 一格 64px 卻去解一張 370px 的原圖，一包幾百張就是幾百 MB 的貼圖記憶體。
    // 跟大頭貼同一個理由用實體像素，不然 HiDPI 上是糊的。
    sourceSize.width: Math.round(width * Screen.devicePixelRatio)
    sourceSize.height: Math.round(height * Screen.devicePixelRatio)
  }

  // 圖載不到（離線、CDN 404）時這一格不能是一片空白 —— 那看起來像少了一張，
  // 其實編號還在、按下去照樣送得出去。
  Text {
    textFormat: Text.PlainText
    anchors.centerIn: parent
    visible: stickerCellImage.downloadFailed || stickerCellImage.status === Image.Error
    text: "?"
    color: stickerCell.panel.dim
    font.family: stickerCell.panel.fontFamily
    font.pixelSize: stickerCell.panel.fontBody
  }

  MouseArea {
    id: stickerCellHover
    anchors.fill: parent
    hoverEnabled: true
    cursorShape: Qt.PointingHandCursor
    onClicked: stickerCell.panel.sendSticker(stickerCell.modelData)
  }
}
