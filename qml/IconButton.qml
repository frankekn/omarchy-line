pragma ComponentBehavior: Bound
import QtQuick
import qs.Commons
import qs.Commons as Commons

// 只有一個圖示的按鈕：附件、貼圖、送出，以及標題和訊息旁的 ⋯。
// 滑鼠按下去不搶焦點，打到一半的字和游標留在輸入框裡；鍵盤用 Tab 走得到。
Item {
  id: button
  required property var panel
  // Nerd Font 的 md- 圖示。
  property string icon: ""
  property string label: ""
  // 開著或可以按的狀態，用強調色。
  property bool active: false
  readonly property alias hovered: area.containsMouse
  signal clicked()

  implicitWidth: Math.round(Style.space(28) * button.panel.fontScale)
  implicitHeight: implicitWidth
  activeFocusOnTab: true
  Keys.onReturnPressed: button.clicked()
  Keys.onEnterPressed: button.clicked()
  Keys.onSpacePressed: button.clicked()

  Accessible.role: Accessible.Button
  Accessible.name: button.label
  Accessible.onPressAction: if (button.enabled) button.clicked()

  Rectangle {
    anchors.fill: parent
    radius: Style.cornerRadius
    color: area.containsMouse
      ? Style.hoverFillFor(button.panel.foreground, Commons.Color.accent) : "transparent"
    border.width: button.activeFocus ? 1 : 0
    border.color: Commons.Color.accent
  }

  Text {
    textFormat: Text.PlainText
    anchors.centerIn: parent
    text: button.icon
    color: button.active || area.containsMouse ? Commons.Color.accent : button.panel.dim
    opacity: button.enabled ? 1 : 0.5
    font.family: button.panel.fontFamily
    font.pixelSize: Math.max(1, Math.round(button.height * 0.6))
  }

  MouseArea {
    id: area
    anchors.fill: parent
    hoverEnabled: true
    cursorShape: Qt.PointingHandCursor
    onClicked: button.clicked()
  }
}
