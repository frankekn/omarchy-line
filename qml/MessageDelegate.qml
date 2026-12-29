pragma ComponentBehavior: Bound
import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "../PanelKit.js" as PanelKit

Column {
  id: msgDelegate

  required property var panel
  required property RowModel rowModel
  required property string rowKey
  readonly property var modelData: rowModel.byKey[rowKey] || ({})
  // 大頭貼掛在一串連續發言的第一則，而「上一則是誰講的」只有索引問得到。
  required property int index
  readonly property bool withAvatar:
    panel.showAvatarAt(panel.messages, msgDelegate.index)
  // 一段的開頭跟上面拉開，同一段裡的靠近。
  readonly property bool runStart: panel.startsRunAt(panel.messages, msgDelegate.index)
  readonly property bool systemEvent: panel.isSystemEvent(modelData)
  // 收回的訊息 LINE 照樣送過來，daemon 只清掉 hasMedia、把 text 換成
  // 「已收回訊息」；stickerUrl／flexImages 還在，不擋的話畫面上會是
  // 一張照常顯示的貼圖，旁邊一句訊息說它已經被收回。
  readonly property bool recalled: modelData.unsent === true
  // 縮圖、點擊、燈箱三處要問的是同一句話，問一次就好。
  readonly property bool mediaOk: panel.mediaUsable(modelData)
  readonly property string thumbPath: panel.thumbPath(modelData)
  // 會有縮圖的那幾種。訊息不帶圖片尺寸，圖出來之前先照上限留一塊方的。
  readonly property bool pictured: mediaOk && modelData.hasMedia === true
    && (modelData.contentType === "IMAGE"
        || (modelData.contentType === "VIDEO" && modelData.previewable === true))
  readonly property bool mediaLoading:
    !!panel.previewRequests[String(modelData.id || "")]
  readonly property bool sticker: !recalled
    && modelData.stickerUrl !== undefined
    && modelData.stickerUrl.length > 0
  // 上次離開之後進來的第一則就是這一則嗎（開聊天室時算一次，記的是 id ——
  // 前置舊訊息之後索引會整批位移）。
  readonly property bool firstUnread: panel.unreadMarkId.length > 0
    && String(modelData.id || "") === panel.unreadMarkId
  // 自己講的靠右、別人的靠左，跟 LINE 一樣。群組左邊留一條大頭貼的寬度，
  // 同一個人連著講的那幾則才會對齊；右邊留一點給捲軸。
  readonly property bool mine: !systemEvent && String(modelData.from || "") === panel.myMid
  readonly property bool grouped:
    /^[cr]/.test(String(panel.activeChat ? panel.activeChat.mid || "" : ""))
  readonly property real avatarSize: Math.round(Style.space(28) * panel.fontScale)
  readonly property real leftInset: grouped && !mine ? avatarSize + Style.space(6) : 0
  readonly property real rightInset: Style.space(10)
  // 剩下的四分之一留給旁邊的時間與已讀，也讓兩邊一眼就分得開。
  readonly property real contentMax: Math.max(1, Math.floor((width - leftInset - rightInset) * 0.75))
  // 時間貼在這一則最下面那一塊旁邊，所以要知道那一塊有多寬。
  readonly property real tailWidth: attachLabel.visible ? attachLabel.width
    : thumb.visible ? thumb.width
    : flexStrip.visible ? flexStrip.width
    : stickerImg.visible ? stickerImg.width : bubble.width
  readonly property real tailHeight: attachLabel.visible ? attachLabel.height
    : thumb.visible ? thumb.height
    : flexStrip.visible ? flexStrip.height
    : stickerImg.visible ? stickerImg.height : bubble.height
  // 旁邊放不下時間（和滑過去才出現的 ⋯）時改放到下面，排成一行。字級調大、
  // 視窗切窄時才會發生。寬度要拿文字自己的，拿排好的那一塊會繞成迴圈。
  readonly property real metaNatural: Math.max(clockLabel.implicitWidth,
    readLabel.visible ? readLabel.implicitWidth : 0,
    editedLabel.visible ? editedLabel.implicitWidth : 0)
  readonly property bool metaBelow: leftInset + tailWidth + Style.space(8) + metaNatural
    + moreButton.width + rightInset > width
  function sideX(w) {
    return msgDelegate.mine ? msgDelegate.width - msgDelegate.rightInset - w : msgDelegate.leftInset
  }
  topPadding: runStart ? Style.space(8) : 0
  spacing: Style.space(1)

  HoverHandler { id: rowHover }

  // 排好之後高度才又變了。剛生出來的那一次不算。
  signal resized()
  property bool placed: false
  onHeightChanged: if (placed) resized()

  Component.onCompleted: {
    placed = true
    panel.fetchPreview(modelData)
  }
  onModelDataChanged: panel.fetchPreview(modelData)

  // 未讀分隔線。日期分隔線是 section 畫的，這一條不是 —— 它只出現一次，
  // 不是「同一天的訊息歸成一段」那種分組。
  Item {
    width: parent.width
    height: unreadLabel.implicitHeight + Style.space(6)
    visible: msgDelegate.firstUnread

    Rectangle {
      anchors.verticalCenter: parent.verticalCenter
      anchors.left: parent.left
      anchors.right: unreadLabel.left
      anchors.rightMargin: Style.space(6)
      height: 1
      color: msgDelegate.panel.urgent
      opacity: 0.5
    }

    Text {
      id: unreadLabel
      textFormat: Text.PlainText
      anchors.verticalCenter: parent.verticalCenter
      anchors.right: parent.right
      text: msgDelegate.panel.tr("chat.unreadDivider")
      color: msgDelegate.panel.urgent
      font.family: msgDelegate.panel.fontFamily
      font.pixelSize: Math.max(1, msgDelegate.panel.fontBody - 1)
    }
  }

  // 系統事件沒有「誰說的」可言，給一行置中灰字就好。
  Text {
    textFormat: Text.PlainText
    width: parent.width
    visible: msgDelegate.systemEvent
    text: msgDelegate.panel.systemEventText(msgDelegate.modelData)
    horizontalAlignment: Text.AlignHCenter
    color: msgDelegate.panel.dim
    font.family: msgDelegate.panel.fontFamily
    font.pixelSize: Math.max(1, msgDelegate.panel.fontBody - 1)
    wrapMode: Text.Wrap
  }

  // 誰說的。群組裡同一個人連著講的那幾則只有第一則掛大頭貼和名字 ——
  // 每一則都掛的話，一長串下來就是一排一模一樣的圓圈。1:1 看左右就知道是誰。
  // 大頭貼比名字高，往下伸到泡泡左邊留的那一條裡，不另外佔高度。
  Item {
    width: parent.width
    height: senderName.implicitHeight + Style.space(2)
    visible: msgDelegate.withAvatar

    AvatarBadge {
      panel: msgDelegate.panel
      width: msgDelegate.avatarSize
      height: width
      picture: msgDelegate.modelData.fromAvatar || ""
      label: msgDelegate.panel.avatarInitial(msgDelegate.modelData.fromName || msgDelegate.modelData.from)
      seed: msgDelegate.modelData.from || ""
    }

    Text {
      id: senderName
      textFormat: Text.PlainText
      x: msgDelegate.avatarSize + Style.space(6)
      width: Math.max(0, parent.width - x)
      text: msgDelegate.modelData.fromName || "?"
      color: msgDelegate.panel.dim
      font.family: msgDelegate.panel.fontFamily
      font.pixelSize: msgDelegate.panel.fontBody
      elide: Text.ElideRight
    }
  }

  // 泡泡：引言在上、本文在下，寬度跟著內容走。
  Item {
    id: bubble
    readonly property bool hasQuote: !msgDelegate.systemEvent && !msgDelegate.recalled
      && msgDelegate.modelData.replyTo !== undefined
    // 貼圖載入中或載不到（404／離線）時圖都是 0 高，這行要回來頂位子。
    readonly property bool hasBody: !msgDelegate.modelData.hasMedia && !msgDelegate.systemEvent
      && (!msgDelegate.sticker || stickerImg.status !== Image.Ready)
    readonly property real padX: Style.space(9)
    readonly property real padY: Style.space(5)
    // 一定要各自先讀好：文字的 implicitWidth 第一次被讀才會算、算完就發變更，
    // 在 width 的條件式裡才第一次讀到的話，width 會算到一半又觸發自己。
    readonly property real quoteNatural: quoteLabel.implicitWidth
    readonly property real bodyNatural: msgBody.implicitWidth
    visible: hasQuote || hasBody
    // 本文比短訊息的泡泡寬（見 msgBody.width），多出來的那塊不該接滑鼠。
    clip: true
    x: msgDelegate.sideX(width)
    width: Math.min(msgDelegate.contentMax, Math.ceil(Math.max(
      hasQuote ? quoteNatural + quoteLabel.anchors.leftMargin + quoteRule.width : 0,
      hasBody ? bodyNatural : 0)) + padX * 2)
    height: Math.ceil((hasQuote ? quoteBlock.height : 0) + (hasBody ? msgBody.height : 0)
      + (hasQuote && hasBody ? Style.space(3) : 0)) + padY * 2

    Rectangle {
      anchors.fill: parent
      radius: Math.max(Style.cornerRadius, Style.space(8))
      color: msgDelegate.recalled ? "transparent"
        : msgDelegate.mine ? Qt.alpha(Commons.Color.accent, 0.25)
        : Qt.alpha(msgDelegate.panel.foreground, 0.1)
    }

    // 引言。daemon 只給 { id, fromName?, text? }，查不到原文時只有 id ——
    // 那也要畫得出來（退成一行「訊息」），不能整塊消失。
    Item {
      id: quoteBlock
      x: bubble.padX
      y: bubble.padY
      width: parent.width - bubble.padX * 2
      height: quoteLabel.implicitHeight + Style.space(4)
      visible: bubble.hasQuote

      Rectangle {
        id: quoteRule
        width: Math.max(1, Style.space(2))
        height: parent.height
        color: msgDelegate.panel.dim
        opacity: 0.6
      }

      Text {
        id: quoteLabel
        textFormat: Text.PlainText
        anchors.left: quoteRule.right
        anchors.leftMargin: Style.space(6)
        anchors.verticalCenter: parent.verticalCenter
        // 照上限排，理由同 msgBody.width。
        width: msgDelegate.contentMax - bubble.padX * 2 - quoteRule.width - anchors.leftMargin
        horizontalAlignment: Text.AlignLeft
        text: msgDelegate.panel.quoteText(msgDelegate.modelData.replyTo)
        color: msgDelegate.panel.dim
        font.family: msgDelegate.panel.fontFamily
        font.pixelSize: Math.max(1, msgDelegate.panel.fontBody - 1)
        // elide 只處理單行，而引言的原文可能是好幾行（quoteText 已經先壓成
        // 一行了，這兩行是保險）—— 撐開的話這一列會疊到別人身上。
        maximumLineCount: 1
        elide: Text.ElideRight
      }

      MouseArea {
        anchors.fill: parent
        cursorShape: Qt.PointingHandCursor
        onClicked: msgDelegate.panel.scrollToMessage(msgDelegate.modelData.replyTo.id)
      }
    }

    // 本文要能拖曳選字、Ctrl+C 複製、連結能點，所以是 TextEdit 不是
    // Text。readOnly 擋掉編輯；在 Qt 6.11 量過：TextEdit 會抓住滑鼠，
    // 在會捲動的列表裡往下拖是選字不是捲動，而唯讀狀態的 Ctrl+C
    // 照樣進得了剪貼簿。
    TextEdit {
      id: msgBody
      x: bubble.padX
      y: bubble.padY + (bubble.hasQuote ? quoteBlock.height + Style.space(3) : 0)
      // 照上限排，不照泡泡：泡泡的寬是從這裡的 implicitWidth 算的，綁回去就成一圈。
      // 所以要明講靠左，不然阿拉伯文、希伯來文會貼到泡泡外面那一側。
      width: msgDelegate.contentMax - bubble.padX * 2
      horizontalAlignment: TextEdit.AlignLeft
      visible: bubble.hasBody
      readOnly: true
      selectByMouse: true
      // 焦點一走就把反白收掉，不然畫面上會同時留著好幾段選取。
      persistentSelection: false
      activeFocusOnPress: true
      textFormat: TextEdit.RichText
      text: msgDelegate.panel.bodyHtml(msgDelegate.modelData)
      color: (msgDelegate.modelData.decryptFailed || msgDelegate.modelData.pending || msgDelegate.recalled)
        ? msgDelegate.panel.dim : msgDelegate.panel.foreground
      // 收回的那一句是 LINE 代說的，不是對方打的字，斜體才分得出來。
      font.italic: msgDelegate.recalled
      font.family: msgDelegate.panel.fontFamily
      font.pixelSize: msgDelegate.panel.fontBody
      selectionColor: Style.selectionFillFor(msgDelegate.panel.foreground, Commons.Color.accent)
      selectedTextColor: msgDelegate.panel.foreground
      wrapMode: TextEdit.Wrap
      onLinkActivated: function(link) { msgDelegate.panel.openLink(link) }
      // 不接下 Esc 的話它會冒到 keyCatcher，變成直接退出對話；
      // 跟回覆框同一套（Esc 離開這裡，再 Esc 才退出）。
      Keys.onEscapePressed: msgDelegate.panel.dropBodyFocus()
      Keys.onPressed: function(event) {
        // 整段複製的鍵盤入口，跟右鍵選單的「複製訊息」同一件事。
        // TextEdit 自己沒有用到這個組合（量過）。
        if (event.key === Qt.Key_C && (event.modifiers & Qt.ControlModifier)
            && (event.modifiers & Qt.ShiftModifier)) {
          msgDelegate.panel.copyText(msgDelegate.panel.bodyText(msgDelegate.modelData))
          event.accepted = true
        }
      }

      // 沒有這個 handler，TextEdit 根本收不到 hover 事件，
      // hoveredLink 永遠是空的（量過）；游標形狀也是它帶的。
      HoverHandler {
        cursorShape: msgBody.hoveredLink.length > 0
          ? Qt.PointingHandCursor : Qt.IBeamCursor
      }

      // 右鍵開選單。只收右鍵，左鍵照樣落到底下的 TextEdit 去選字。
      // 往外擴到泡泡的邊，按在留白上也算。
      MouseArea {
        id: bodyMenu
        anchors.fill: parent
        anchors.leftMargin: -bubble.padX
        anchors.rightMargin: -bubble.padX
        anchors.bottomMargin: -bubble.padY
        acceptedButtons: Qt.RightButton
        onClicked: function(mouse) {
          var p = bodyMenu.mapToItem(msgBody, mouse.x, mouse.y)
          msgDelegate.panel.openMessageMenu(msgBody, p.x, p.y, msgDelegate.modelData)
        }
      }
    }
  }

  // 貼圖與 FLEX 圖由 daemon 下載，再讀取本機快取，
  // 不走 hasMedia／download 那條路（getData() 對貼圖會丟例外）。
  // 網址過 stickerStill 才畫：動態貼圖的網址指向 APNG，Qt 只畫得出第一格
  // 卻要抓幾百 KB。別人送來的動態貼圖一直是這條路，自己送出的那則從
  // 2.4.0 起也是（daemon 帶 STKOPT，LINE 推回來的就是動態網址）。
  CachedImage {
    id: stickerImg
    panel: msgDelegate.panel
    x: msgDelegate.sideX(width)
    visible: msgDelegate.sticker && status === Image.Ready
    remoteSource: msgDelegate.sticker
      ? msgDelegate.panel.stickerStill(msgDelegate.modelData.stickerUrl) : ""
    asynchronous: true
    fillMode: Image.PreserveAspectFit
    width: Style.space(120)
    height: Math.min(implicitHeight * (width / Math.max(1, implicitWidth)), Style.space(160))

    // 貼圖一載進來本文那一行就收起來了，右鍵沒有別的地方可按 ——
    // 沒有這一塊，貼圖訊息就等於沒有回覆、表情、收回。左鍵不收
    //（貼圖沒有原檔可以開），照舊落到底下去。
    MouseArea {
      id: stickerMenu
      anchors.fill: parent
      acceptedButtons: Qt.RightButton
      onClicked: function(mouse) {
        msgDelegate.panel.openMessageMenu(stickerMenu, mouse.x, mouse.y, msgDelegate.modelData)
      }
    }
  }

  // 圖片直接顯示縮圖；還沒抓到就先留一行字，不要跳版。
  // FLEX 的內容多半就在圖裡（carousel 每個 bubble 一張），
  // 所以不做完整版面引擎，把圖排成一列就是 carousel 本身；排不下就換行。
  // 公開 CDN 圖片透過 daemon 快取，避免 shell 內的 HTTPS。
  Flow {
    id: flexStrip
    readonly property int pictures: (msgDelegate.modelData.flexImages ?? []).length
    visible: !msgDelegate.recalled
      && msgDelegate.modelData.flexImages !== undefined
      && msgDelegate.modelData.flexImages.length > 0
    x: msgDelegate.sideX(width)
    width: Math.min(msgDelegate.contentMax,
                    pictures * Style.space(120) + Math.max(0, pictures - 1) * spacing)
    spacing: Style.space(6)

    Repeater {
      model: msgDelegate.modelData.flexImages ?? []

      CachedImage {
        id: flexImg
        panel: msgDelegate.panel
        required property string modelData
        remoteSource: modelData
        asynchronous: true
        fillMode: Image.PreserveAspectFit
        width: Style.space(120)
        height: Math.min(implicitHeight * (width / Math.max(1, implicitWidth)), Style.space(160))
        opacity: flexHover.containsMouse ? 0.85 : 1.0

        // 點下去直接把同一個 CDN 網址丟進燈箱：沒有原檔可以 download，
        // 燈箱也使用同一份本機快取。
        MouseArea {
          id: flexHover
          anchors.fill: parent
          hoverEnabled: true
          cursorShape: Qt.PointingHandCursor
          onClicked: msgDelegate.panel.showPicture("", flexImg.modelData, msgDelegate.panel.tr("image"))
        }
      }
    }
  }

  // 顯示的是縮圖；圖片點下去在面板裡放大，影片點下去才交給外部程式。
  Image {
    id: thumb
    readonly property string messageId: String(msgDelegate.modelData.id || "")
    onStatusChanged: {
      if (status === Image.Ready) {
        msgDelegate.panel.finishPreviewDecode(messageId)
        return
      }
      var failed = String(source || "")
      if (status !== Image.Error || !failed) return
      msgDelegate.panel.retryPreview(messageId, true)
    }
    visible: status === Image.Ready
    x: msgDelegate.sideX(width)
    // 打不開的附件連縮圖都不畫，跟 pictureList 同一條規則 ——
    // 兩邊要是各判各的，就會出現一張看得到、←/→ 卻走不到的圖。
    source: msgDelegate.mediaOk && msgDelegate.thumbPath
      ? PanelKit.fileUrl(msgDelegate.thumbPath) : ""
    asynchronous: true
    sourceSize.width: Math.round(Style.space(220) * Screen.devicePixelRatio)
    sourceSize.height: Math.round(Style.space(220) * Screen.devicePixelRatio)
    fillMode: Image.PreserveAspectFit
    width: Math.min(msgDelegate.contentMax, Style.space(220))
    height: Math.min(implicitHeight * (width / Math.max(1, implicitWidth)), Style.space(220))
    opacity: thumbHover.containsMouse ? 0.85 : 1.0

    MouseArea {
      id: thumbHover
      anchors.fill: parent
      enabled: msgDelegate.mediaOk
      hoverEnabled: true
      acceptedButtons: Qt.LeftButton | Qt.RightButton
      cursorShape: Qt.PointingHandCursor
      onClicked: function(mouse) {
        // 圖片訊息沒有文字泡泡，右鍵只能按在縮圖上；不收的話一整串照片
        // 就等於沒有回覆、表情、收回。
        if (mouse.button === Qt.RightButton) {
          msgDelegate.panel.openMessageMenu(thumb, mouse.x, mouse.y, msgDelegate.modelData)
          return
        }
        if (msgDelegate.modelData.contentType === "IMAGE")
          msgDelegate.panel.showPicture(msgDelegate.modelData.id, PanelKit.fileUrl(msgDelegate.thumbPath),
                                        msgDelegate.modelData.fileName || msgDelegate.panel.tr("image"))
        else msgDelegate.panel.openMedia(msgDelegate.modelData.id, "external")
      }
    }
  }

  Text {
    id: attachLabel
    textFormat: Text.PlainText
    x: msgDelegate.sideX(width)
    width: msgDelegate.pictured ? thumb.width
      : Math.min(Math.ceil(implicitWidth), msgDelegate.contentMax)
    height: msgDelegate.pictured ? Math.max(implicitHeight, Style.space(220)) : implicitHeight
    horizontalAlignment: msgDelegate.pictured ? Text.AlignHCenter : Text.AlignLeft
    verticalAlignment: msgDelegate.pictured ? Text.AlignVCenter : Text.AlignTop
    // 縮圖還在解碼、解不開的時候也在；只有畫得出圖才讓開。
    visible: msgDelegate.modelData.hasMedia === true && thumb.status !== Image.Ready
    // 過期的圖片沒有縮圖可看，但那不是「載入失敗」—— 那句話正是
    // U39 要拿掉的謊。過不了 mediaUsable 就一律走 📎 那條，
    // 名字後面自己會帶（已過期）。
    text: thumb.status === Image.Loading ? ""
      : msgDelegate.mediaLoading ? msgDelegate.panel.tr("loading")
      : msgDelegate.modelData.contentType === "IMAGE" && msgDelegate.mediaOk
        ? msgDelegate.panel.tr("image.retry") : "📎 " + msgDelegate.panel.mediaLabel(msgDelegate.modelData)
    color: msgDelegate.panel.dim
    font.family: msgDelegate.panel.fontFamily
    font.pixelSize: msgDelegate.panel.fontBody
    wrapMode: Text.Wrap

    Rectangle {
      anchors.fill: parent
      z: -1
      visible: msgDelegate.pictured
      radius: Math.max(Style.cornerRadius, Style.space(8))
      color: Qt.alpha(msgDelegate.panel.foreground, 0.06)
    }

    MouseArea {
      id: attachClick
      anchors.fill: parent
      acceptedButtons: Qt.LeftButton | Qt.RightButton
      // 左鍵只有真的開得起來的附件才有意義，右鍵一律要開得了選單 ——
      // 所以條件從 enabled 搬進來，不然過期／收回的附件連右鍵都沒有。
      readonly property bool openable:
        msgDelegate.mediaOk
      cursorShape: attachClick.openable ? Qt.PointingHandCursor : Qt.ArrowCursor
      onClicked: function(mouse) {
        if (mouse.button === Qt.RightButton)
          msgDelegate.panel.openMessageMenu(attachClick, mouse.x, mouse.y, msgDelegate.modelData)
        else if (attachClick.openable) {
          if (msgDelegate.modelData.contentType === "IMAGE") {
            msgDelegate.panel.finishPreviewRetry(msgDelegate.modelData.id)
            msgDelegate.panel.retryPreview(msgDelegate.modelData.id, false)
          } else msgDelegate.panel.openMedia(msgDelegate.modelData.id, "external")
        }
      }
    }
  }

  // 時間與已讀，貼在上面那一塊的外側、對齊它的底。高度只佔一個像素（零高的東西
  // Column 不排），字往上長，才不會每一則都多出一行。字比那一塊還高的時候（一個字的
  // 泡泡配上已讀、已編輯和時間）補上差額，不然會蓋到上一則。
  Item {
    id: metaAnchor
    visible: !msgDelegate.systemEvent
    width: parent.width
    height: msgDelegate.metaBelow ? metaLines.implicitHeight
      : Math.max(1, metaLines.implicitHeight - msgDelegate.tailHeight)

    // 右鍵選單的另一個入口，滑鼠移到這一則才出現，掛在時間的外側。
    IconButton {
      id: moreButton
      panel: msgDelegate.panel
      visible: rowHover.hovered || hovered
      activeFocusOnTab: false
      anchors.bottom: parent.bottom
      width: Math.round(Style.space(20) * msgDelegate.panel.fontScale)
      height: width
      x: msgDelegate.mine
        ? Math.max(0, metaLines.x - width - Style.space(2))
        : Math.min(parent.width - width, metaLines.x + metaLines.width + Style.space(2))
      z: 1
      icon: "\u{F01D8}"
      label: msgDelegate.panel.tr("button.messageMenu")
      onClicked: msgDelegate.panel.openMessageMenu(moreButton, 0, moreButton.height, msgDelegate.modelData)
    }

    Grid {
      id: metaLines
      anchors.bottom: parent.bottom
      columns: msgDelegate.metaBelow ? 3 : 1
      columnSpacing: Style.space(6)
      horizontalItemAlignment: msgDelegate.mine ? Grid.AlignRight : Grid.AlignLeft
      x: msgDelegate.metaBelow ? msgDelegate.sideX(width)
        : msgDelegate.mine
        ? msgDelegate.sideX(msgDelegate.tailWidth) - width - Style.space(6)
        : msgDelegate.leftInset + msgDelegate.tailWidth + Style.space(6)

      // 已讀。只有自己傳的訊息才有 —— LINE 回報的是「誰讀了我送的」，
      // 不是反過來。什麼都不知道的時候 readText 回空字串，這一列就不存在。
      Text {
        id: readLabel
        textFormat: Text.PlainText
        visible: text.length > 0
        text: msgDelegate.panel.readText(msgDelegate.modelData)
        color: msgDelegate.panel.dim
        font.family: msgDelegate.panel.fontFamily
        font.pixelSize: Math.max(1, msgDelegate.panel.fontBody - 2)
      }

      // 自己一行：跟時間併排的話，窄面板上會被切掉。
      Text {
        id: editedLabel
        textFormat: Text.PlainText
        visible: msgDelegate.modelData.edited === true
        text: msgDelegate.panel.tr("msg.edited")
        color: msgDelegate.panel.dim
        font.family: msgDelegate.panel.fontFamily
        font.pixelSize: Math.max(1, msgDelegate.panel.fontBody - 2)
      }

      Text {
        id: clockLabel
        textFormat: Text.PlainText
        text: msgDelegate.panel.clockText(msgDelegate.modelData.time)
        color: msgDelegate.panel.dim
        font.family: msgDelegate.panel.fontFamily
        font.pixelSize: Math.max(1, msgDelegate.panel.fontBody - 2)
      }
    }
  }

  Flow {
    visible: msgDelegate.modelData.failed === true
    x: msgDelegate.sideX(width)
    width: Math.min(msgDelegate.contentMax,
                    Math.ceil(failedLabel.implicitWidth + retryLabel.implicitWidth) + spacing)
    spacing: Style.space(10)

    Text {
      id: failedLabel
      textFormat: Text.PlainText
      width: Math.min(implicitWidth, parent.width)
      text: msgDelegate.panel.tr(msgDelegate.modelData.uncertain === true ? "send.uncertain" : "send.failedKept")
      color: msgDelegate.panel.urgent
      font.family: msgDelegate.panel.fontFamily
      font.pixelSize: Math.max(1, msgDelegate.panel.fontBody - 1)
      wrapMode: Text.Wrap
    }

    // 不知道送出去了沒的那種，第一下只把警告換上來，再按一次才真的重送。
    Text {
      id: retryLabel
      textFormat: Text.PlainText
      width: Math.min(implicitWidth, parent.width)
      text: msgDelegate.panel.tr(
        msgDelegate.panel.retryArmed === msgDelegate.rowKey ? "send.retryAnyway" : "send.retry")
      color: retryHover.containsMouse ? Commons.Color.accent : msgDelegate.panel.foreground
      font.family: msgDelegate.panel.fontFamily
      font.pixelSize: Math.max(1, msgDelegate.panel.fontBody - 1)
      font.underline: true
      wrapMode: Text.Wrap

      Accessible.role: Accessible.Button
      Accessible.name: text
      Accessible.onPressAction: msgDelegate.panel.retryFailed(msgDelegate.modelData)

      MouseArea {
        id: retryHover
        anchors.fill: parent
        anchors.margins: -Style.space(4)
        hoverEnabled: true
        cursorShape: Qt.PointingHandCursor
        onClicked: msgDelegate.panel.retryFailed(msgDelegate.modelData)
      }
    }
  }

  // 表情列。契約給的是整串（不是差異），照著畫就是。自己選的那個描邊，
  // 再點一次就是收回 —— LINE 一個人在同一則上只有一個表情，沒有別的入口。
  Row {
    id: reactionBar
    x: msgDelegate.sideX(width)
    spacing: Style.space(4)
    visible: !msgDelegate.recalled
      && msgDelegate.modelData.reactions !== undefined
      && msgDelegate.modelData.reactions.length > 0

    Repeater {
      model: msgDelegate.modelData.reactions ?? []

      BorderSurface {
        id: reactionPill
        required property var modelData
        readonly property bool mine: modelData.mine === true
        width: Math.round(pillFace.implicitWidth + Style.space(10))
        height: Math.round(pillLabel.implicitHeight + Style.space(4))
        radius: Style.cornerRadius
        color: pillHover.containsMouse
          ? Style.hoverFillFor(msgDelegate.panel.foreground, Commons.Color.accent) : "transparent"
        borderSpec: Border.flat(reactionPill.mine ? Commons.Color.accent : msgDelegate.panel.dim, 1)

        Row {
          id: pillFace
          anchors.centerIn: parent
          spacing: Style.space(4)

          CachedImage {
            id: pillImage
            panel: msgDelegate.panel
            remoteSource: String(reactionPill.modelData.url || "")
            visible: status === Image.Ready
            asynchronous: true
            fillMode: Image.PreserveAspectFit
            width: pillLabel.implicitHeight
            height: pillLabel.implicitHeight
          }

          Text {
            id: pillLabel
            textFormat: Text.PlainText
            text: (pillImage.visible ? ""
                : msgDelegate.panel.reactionEmoji(reactionPill.modelData.type) + " ")
              + Number(reactionPill.modelData.count || 0)
            color: reactionPill.mine ? Commons.Color.accent : msgDelegate.panel.dim
            font.family: msgDelegate.panel.fontFamily
            font.pixelSize: Math.max(1, msgDelegate.panel.fontBody - 1)
          }
        }

        MouseArea {
          id: pillHover
          anchors.fill: parent
          hoverEnabled: true
          cursorShape: Qt.PointingHandCursor
          onClicked: msgDelegate.panel.toggleReaction(msgDelegate.modelData,
                                                      reactionPill.modelData.type)
        }
      }
    }
  }
}
