pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls
import qs.Commons
import qs.Commons as Commons
import qs.Ui

Item {
  id: stickerPicker

  required property var panel

  visible: stickerPicker.panel.stickerOpen
  height: stickerColumn.implicitHeight

  // 一格的邊長；四格高就是格子的高度上限。
  readonly property int cell: Style.space(64)

  BorderSurface {
    anchors.fill: parent
    color: Commons.Color.background
    borderSpec: Border.flat(stickerPicker.panel.dim, 1)
    radius: Style.cornerRadius
  }

  Column {
    id: stickerColumn
    width: parent.width

    // 最近用過的排最上面：真正常按的就是這幾張，不該每次都先翻分頁。
    // 一排放不下就橫著捲。
    Item {
      width: stickerColumn.width
      height: stickerPicker.cell
      visible: stickerPicker.panel.recentStickers.length > 0

      // 分頁列那顆滾輪的同一件事：十六張排一列多半放不下，而滑鼠只有
      // 垂直滾輪，橫向的 Flickable 收不到。
      WheelHandler {
        onWheel: function(event) {
          recentStickerFlick.contentX = stickerPicker.panel.stickerTabScroll(
            recentStickerFlick.contentX, event.angleDelta.y, event.pixelDelta.y,
            stickerPicker.cell, recentStickerFlick.width,
            recentStickerFlick.contentWidth)
        }
      }

      Flickable {
        id: recentStickerFlick
        anchors.fill: parent
        clip: true
        contentWidth: recentStickerRow.width
        flickableDirection: Flickable.HorizontalFlick
        boundsBehavior: Flickable.StopAtBounds

        Row {
          id: recentStickerRow
          height: stickerPicker.cell

          Repeater {
            model: stickerPicker.panel.recentStickers

            StickerCell {
              panel: stickerPicker.panel
              side: stickerPicker.cell
            }
          }
        }
      }
    }

    Rectangle {
      width: stickerColumn.width
      height: 1
      visible: stickerPicker.panel.recentStickers.length > 0
      color: Qt.rgba(stickerPicker.panel.foreground.r,
                     stickerPicker.panel.foreground.g,
                     stickerPicker.panel.foreground.b, 0.14)
    }

    // 分頁列：貼圖包的名字，照小舖給的順序，橫著捲。⟳ 釘在右邊不跟著
    // 捲走 —— 清單讀壞的時候要按的正是那一顆。
    Item {
      id: stickerTabStrip
      width: stickerColumn.width
      height: Style.spacing.popupRowHeight

      // 滾輪一刻度走的距離：約兩格分頁，捲個幾下就換一屏，又不會一下飛到底。
      readonly property int tabStep: Style.space(96)

      // ‹ 和 › 按一下走一刻度滾輪那麼遠（120 就是一刻度的 angleDelta，
      // 單位 1/8 度）。滑鼠點的和輔助技術按的都走這裡，同一段運算不會
      // 各抄一份、日後只改到其中一份。
      function scrollTabs(notches) {
        stickerTabs.contentX = stickerPicker.panel.stickerTabScroll(
          stickerTabs.contentX, notches * 120, 0, stickerTabStrip.tabStep,
          stickerTabs.width, stickerTabs.contentWidth)
      }

      // 滑鼠的垂直滾輪捲這一列。掛在外層而不是 Flickable 裡面：Flickable
      // 的預設屬性會把子物件塞進 contentItem，handler 就沒掛在誰身上了。
      // 橫向的 Flickable 自己不吃滾輪，事件才冒得上來給這一個。
      WheelHandler {
        onWheel: function(event) {
          stickerTabs.contentX = stickerPicker.panel.stickerTabScroll(
            stickerTabs.contentX, event.angleDelta.y, event.pixelDelta.y,
            stickerTabStrip.tabStep, stickerTabs.width, stickerTabs.contentWidth)
        }
      }

      // 換包的路有三條（點分頁、←/→、清單剛回來自動選第一包），全部
      // 落在 stickerTab 這一個屬性上，所以捲動也只掛在它身上。
      Connections {
        target: stickerPicker.panel
        function onStickerTabChanged() { Qt.callLater(stickerTabs.showSelected) }
        function onStickerOpenChanged() { Qt.callLater(stickerTabs.showSelected) }
      }

      Flickable {
        id: stickerTabs
        anchors.left: parent.left
        anchors.right: stickerRefresh.left
        anchors.rightMargin: Style.space(4)
        anchors.verticalCenter: parent.verticalCenter
        height: parent.height
        clip: true
        contentWidth: stickerTabRow.width
        flickableDirection: Flickable.HorizontalFlick
        boundsBehavior: Flickable.StopAtBounds

        // 捲到底還差多少。兩顆箭頭要不要出現看的是這個。
        readonly property real maxX: Math.max(0, contentWidth - width)

        // 把選到的那一包捲進畫面。方向鍵換包時非有不可（選中的那一格
        // 本來就在畫面外），用點的則是把貼在邊上的那半格補齊。
        // 排到這一輪的最後才算：清單剛回來時 Repeater 還沒把格子生出來。
        function showSelected() {
          var tab = stickerTabRepeat.itemAt(
            stickerPicker.panel.stickerTabIndex(stickerPicker.panel.stickerTab))
          if (!tab) return
          stickerTabs.contentX = stickerPicker.panel.stickerTabInView(
            stickerTabs.contentX, tab.x, tab.width,
            stickerTabs.width, stickerTabs.contentWidth)
        }

        Row {
          id: stickerTabRow
          height: stickerTabs.height

          Repeater {
            id: stickerTabRepeat
            model: stickerPicker.panel.stickerPacks

            Rectangle {
              id: stickerTab
              required property var modelData
              height: stickerTabRow.height
              width: stickerTabLabel.width + Style.spacing.controlPaddingX * 2
              color: String(stickerTab.modelData.id || "") === stickerPicker.panel.stickerTab
                ? Style.hoverFillFor(stickerPicker.panel.foreground, Commons.Color.accent) : "transparent"

              Text {
                id: stickerTabLabel
                textFormat: Text.PlainText
                anchors.centerIn: parent
                // 名字長的貼圖包不能把整列撐成一條，認得出來就夠了。
                width: Math.min(implicitWidth, Style.space(120))
                text: stickerPicker.panel.stickerPackName(stickerTab.modelData)
                color: String(stickerTab.modelData.id || "") === stickerPicker.panel.stickerTab
                  ? stickerPicker.panel.foreground : stickerPicker.panel.dim
                font.family: stickerPicker.panel.fontFamily
                font.pixelSize: stickerPicker.panel.fontBody
                elide: Text.ElideRight
              }

              MouseArea {
                anchors.fill: parent
                cursorShape: Qt.PointingHandCursor
                onClicked: stickerPicker.panel.stickerTab = String(stickerTab.modelData.id || "")
              }
            }
          }
        }
      }

      // 「這一邊還有」得看得見，不然沒人知道要捲；按下去也是捲，
      // 沒有滾輪的觸控裝置就只剩這條路。疊在列上面而不是把列擠窄：
      // 擠窄會改掉捲到底的位置，箭頭會在自己出現和消失之間來回跳。
      // 底色跟選單同一個，蓋掉的是被邊界切一半的那個名字。
      Rectangle {
        id: stickerTabLeft
        anchors.left: stickerTabs.left
        anchors.top: stickerTabs.top
        anchors.bottom: stickerTabs.bottom
        width: Style.space(20)
        visible: stickerTabs.contentX > 0.5
        color: Commons.Color.background

        // 按得下去就得報得出名字：這一列在沒有滾輪的機器上只剩這兩顆，
        // 而讀螢幕的人聽到的本來只有一個「‹」。
        Accessible.role: Accessible.Button
        Accessible.name: stickerPicker.panel.tr("sticker.scrollL")
        Accessible.onPressAction: stickerTabStrip.scrollTabs(1)

        Text {
          textFormat: Text.PlainText
          anchors.centerIn: parent
          text: "‹"
          color: stickerTabLeftHover.containsMouse ? Commons.Color.accent : stickerPicker.panel.foreground
          font.family: stickerPicker.panel.fontFamily
          font.pixelSize: stickerPicker.panel.fontBody
        }

        MouseArea {
          id: stickerTabLeftHover
          anchors.fill: parent
          hoverEnabled: true
          cursorShape: Qt.PointingHandCursor
          onClicked: stickerTabStrip.scrollTabs(1)
        }
      }

      Rectangle {
        id: stickerTabRight
        anchors.right: stickerTabs.right
        anchors.top: stickerTabs.top
        anchors.bottom: stickerTabs.bottom
        width: Style.space(20)
        visible: stickerTabs.contentX < stickerTabs.maxX - 0.5
        color: Commons.Color.background

        Accessible.role: Accessible.Button
        Accessible.name: stickerPicker.panel.tr("sticker.scrollR")
        Accessible.onPressAction: stickerTabStrip.scrollTabs(-1)

        Text {
          textFormat: Text.PlainText
          anchors.centerIn: parent
          text: "›"
          color: stickerTabRightHover.containsMouse ? Commons.Color.accent : stickerPicker.panel.foreground
          font.family: stickerPicker.panel.fontFamily
          font.pixelSize: stickerPicker.panel.fontBody
        }

        MouseArea {
          id: stickerTabRightHover
          anchors.fill: parent
          hoverEnabled: true
          cursorShape: Qt.PointingHandCursor
          onClicked: stickerTabStrip.scrollTabs(-1)
        }
      }

      Text {
        id: stickerRefresh
        textFormat: Text.PlainText
        anchors.right: parent.right
        anchors.rightMargin: Style.spacing.controlPaddingX
        anchors.verticalCenter: parent.verticalCenter
        // 清單在 daemon 那邊快取一小時：買了新貼圖包不必等它過期，
        // 也不必重開面板。
        text: stickerPicker.panel.stickerLoading ? "…" : "⟳"
        color: stickerRefreshHover.containsMouse ? Commons.Color.accent : stickerPicker.panel.dim
        font.family: stickerPicker.panel.fontFamily
        font.pixelSize: stickerPicker.panel.fontBody

        MouseArea {
          id: stickerRefreshHover
          anchors.fill: parent
          anchors.margins: -Style.space(4)
          hoverEnabled: true
          cursorShape: Qt.PointingHandCursor
          onClicked: stickerPicker.panel.loadStickers(true)
        }
      }
    }

    // 讀不到、還在讀、這個帳號沒有貼圖包 —— 三種都要說出來，
    // 不然選單就是一片空白，看不出是壞了還是本來就沒有。
    Text {
      id: stickerStatus
      width: stickerColumn.width
      visible: text.length > 0
      leftPadding: Style.spacing.controlPaddingX
      rightPadding: Style.spacing.controlPaddingX
      topPadding: Style.space(6)
      bottomPadding: Style.space(6)
      textFormat: Text.PlainText
      text: stickerPicker.panel.stickerStatusText()
      color: stickerPicker.panel.stickerError.length > 0
        ? stickerPicker.panel.urgent : stickerPicker.panel.dim
      font.family: stickerPicker.panel.fontFamily
      font.pixelSize: stickerPicker.panel.fontBody
      elide: Text.ElideRight
    }

    // 只有選到的那一包會生成 delegate：model 就是那一包攤出來的格子，
    // 54 包不會同時掛在場景上。
    GridView {
      id: stickerGrid
      width: stickerColumn.width
      height: stickerPicker.panel.stickerGridHeight(
        stickerPicker.panel.stickerGridModel.length,
        stickerGrid.width, stickerPicker.cell, 4)
      cellWidth: stickerPicker.cell
      cellHeight: stickerPicker.cell
      clip: true
      // 每一格都是一次 CDN 下載，只多快取一列：捲動時不必邊捲邊抓，
      // 也不會為了看不見的幾百張把記憶體吃光。
      cacheBuffer: stickerPicker.cell
      boundsBehavior: Flickable.StopAtBounds
      model: stickerPicker.panel.stickerGridModel
      ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }

      delegate: StickerCell {
        panel: stickerPicker.panel
        side: stickerGrid.cellWidth
      }

      // 貼圖格也是同一顆：一包幾百張，最看得出滾輪一格走多遠。
      WheelSpeed {
        panel: stickerPicker.panel
        view: stickerGrid
      }
    }
  }
}
