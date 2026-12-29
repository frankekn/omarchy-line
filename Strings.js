// Strings.js — 面板的可見字串表：zh-TW 與 en 兩份，t()/fmt()/err() 純函式。
//
// 不用 .pragma library：Qt.include("Strings.js") 在 .pragma library 裡
// （PanelKit.js / EventLog.js）也載得動，node 測試 harness 走同一條路 ——
// pragma 檔不能 .import，所以這份刻意是普通 JS。
//
// 語言一律以參數傳入（"zh" / "en"），模組本身不記狀態：
// QML 端 `Strings.t("k", uiLang)` 的 binding 會在 uiLang 變動時重估，
// node 端直接帶 lang 測。
//
// err() 是 daemon 線上字串的顯示層翻譯：daemon 回的中文錯誤照樣比對原字串
// （wire 值不動），只有畫給使用者看時才換成英文。帶可變尾巴的
// （"同步失敗：…"）走 ERR_PREFIX 前綴表。

var STRINGS = {
  // 登入 / daemon 狀態
  "login.line":            { zh: "登入 LINE", en: "Log in to LINE" },
  "login.retry":           { zh: "再試一次", en: "Try again" },
  "login.qr":              { zh: "掃描登入", en: "Scan to log in" },
  "login.qr.detail":       { zh: "手機 LINE →「加入好友」→ 行動條碼",
                             en: "Phone: LINE → Add friend → QR code" },
  "login.qr.note":         { zh: "掃完會出現一組 PIN，要在手機上輸入。",
                             en: "A PIN appears after the scan — enter it on your phone." },
  "login.pin":             { zh: "手機輸入 PIN", en: "Enter the PIN on your phone" },
  "login.pin.detail":      { zh: "在手機上輸入這組數字", en: "Enter this number on your phone" },
  "login.error":           { zh: "登入失敗", en: "Login failed" },
  "login.idle":            { zh: "尚未登入", en: "Not logged in" },
  "login.starting":        { zh: "啟動中", en: "Starting" },
  "login.idle.detail":     { zh: "按下面的按鈕開始登入，手機要在手邊",
                             en: "Press the button below to log in — have your phone ready" },
  "login.starting.detail": { zh: "daemon 正在啟動…", en: "daemon is starting…" },
  "daemon.offline":        { zh: "DAEMON 離線", en: "DAEMON OFFLINE" },
  "daemon.notRunning":     { zh: "daemon 沒在跑", en: "daemon is not running" },
  "daemon.notRunningHint": { zh: "daemon 沒在跑——點「啟動 daemon」帶起來",
                             en: "daemon is not running — “start daemon” brings it up" },
  "daemon.starting":       { zh: "正在啟動 daemon…", en: "starting daemon…" },
  "daemon.startBtn":       { zh: "啟動 daemon", en: "start daemon" },
  "acc.daemonStart":       { zh: "啟動 LINE daemon", en: "start the LINE daemon" },

  // 遠端 Host 代理設定
  "remote.placeholder":    { zh: "遠端主機連結，例如 http://100.x.y.z:3440",
                             en: "Remote host URL, e.g. http://100.x.y.z:3440" },
  "remote.apply":          { zh: "連線", en: "Connect" },
  "remote.local":          { zh: "本機", en: "Local" },
  "remote.invalid":        { zh: "請輸入 http:// 或 https:// 遠端主機網址",
                             en: "Enter an http:// or https:// remote host URL" },
  "remote.switching":      { zh: "正在切換連線模式…", en: "Switching daemon mode…" },
  "remote.offline":        { zh: "遠端主機離線", en: "REMOTE HOST OFFLINE" },
  "remote.unreachable":    { zh: "連不上遠端主機，重連中", en: "Can't reach the remote host, reconnecting" },
  "remote.saveFailed":     { zh: "無法儲存遠端主機設定", en: "Failed to save remote host config" },
  "remote.readFailed":     { zh: "無法讀取遠端主機設定，請檢查 remote.json 和檔案權限", en: "Cannot read remote host settings. Check remote.json and its permissions." },
  "remote.loginHint":      { zh: "或直接貼上遠端主機（Tailscale）連結，免本機登入：",
                             en: "Or paste your remote host (Tailscale) URL to connect without logging in locally:" },

  // 清單摘要 / 搜尋
  "summary.unread":     { zh: "%1 則未讀", en: "%1 unread" },
  "search.placeholder": { zh: "搜尋聊天室…", en: "Search chats…" },
  "search.none":        { zh: "沒有符合的聊天室", en: "No matching chats" },
  "list.empty":         { zh: "沒有聊天室", en: "No chats" },
  "list.loading":       { zh: "正在載入聊天室…", en: "Loading chats…" },
  "button.attach":      { zh: "傳送檔案", en: "Send a file" },
  "button.sticker":     { zh: "貼圖", en: "Stickers" },
  "button.send":        { zh: "送出", en: "Send" },
  "button.chatMenu":    { zh: "聊天室選單", en: "Chat menu" },
  "button.messageMenu": { zh: "訊息選單", en: "Message menu" },
  "chat.pick":          { zh: "選一個聊天室開始聊天", en: "Select a chat to start messaging" },
  "chat.loading":       { zh: "載入中…", en: "Loading…" },
  "chat.noHistory":     { zh: "這個聊天室讀不到歷史訊息", en: "Couldn't load this chat's history" },
  "chat.unreadDivider": { zh: "未讀訊息", en: "Unread" },

  // 訊息列
  "msg.edited":        { zh: "已編輯", en: "edited" },
  "msg.unsent":        { zh: "已收回訊息", en: "Message unsent" },
  "image":             { zh: "圖片", en: "Image" },
  "image.retry":       { zh: "[圖片載入失敗，點此重試]",
                         en: "[image failed to load — tap to retry]" },
  "reply":             { zh: "回覆", en: "Reply" },
  "reply.quote":       { zh: "回覆 %1", en: "Reply %1" },
  "reply.seeking":     { zh: "正在找原訊息…", en: "Finding the original…" },
  "reply.missOrigin":  { zh: "找不到原訊息，可能已刪除或太舊",
                         en: "Original not found: deleted or too old" },

  // 右鍵選單 / 複製 / 連結
  "ctx.copy":          { zh: "複製訊息", en: "Copy message" },
  "ctx.copyLink":      { zh: "複製連結", en: "Copy link" },
  "ctx.openLink":      { zh: "開啟連結", en: "Open link" },
  "ctx.unsend":        { zh: "收回", en: "Unsend" },
  "ctx.deleteMessage": { zh: "本機刪除", en: "Delete locally" },
  "ctx.confirmUnsend": { zh: "確定收回這則訊息", en: "Unsend this message" },
  "ctx.confirmDeleteMessage": { zh: "確定從這台電腦刪除（不會收回）", en: "Delete from this computer (does not unsend)" },
  "menu.pin":          { zh: "釘選", en: "Pin" },
  "menu.unpin":        { zh: "取消釘選", en: "Unpin" },
  "menu.mute":         { zh: "靜音", en: "Mute" },
  "menu.unmute":       { zh: "取消靜音", en: "Unmute" },
  "menu.hide":         { zh: "隱藏聊天", en: "Hide chat" },
  "menu.unhide":       { zh: "取消隱藏", en: "Unhide" },
  "menu.deleteChat":   { zh: "刪除聊天室（僅本機）", en: "Delete chat (local)" },
  "menu.confirmDeleteChat": { zh: "確定刪除「%1」的本機紀錄", en: "Delete local history of “%1”" },
  "menu.cancel":       { zh: "取消", en: "Cancel" },
  "menu.confirmLogout": { zh: "確定登出 LINE", en: "Log out of LINE" },
  "menu.category":     { zh: "分類", en: "Category" },
  "menu.newCategory":  { zh: "新增分類…", en: "New category…" },
  "menu.noCategory":   { zh: "不分類", en: "No category" },
  "menu.renameCategory": { zh: "重新命名", en: "Rename" },
  "menu.moveCategoryUp": { zh: "上移", en: "Move up" },
  "menu.moveCategoryDown": { zh: "下移", en: "Move down" },
  "menu.deleteCategory": { zh: "刪除分類", en: "Delete category" },
  "cat.placeholder":   { zh: "分類名稱，Enter 確定", en: "Category name, Enter to confirm" },
  "cat.uncategorized": { zh: "未分類", en: "Uncategorized" },
  "cat.chats":         { zh: "聊天室", en: "Chats" },
  "cat.official":      { zh: "官方帳號", en: "Official accounts" },
  "cat.pinned":        { zh: "已釘選", en: "Pinned" },
  "chat.pinned":       { zh: "已釘選", en: "Pinned" },
  "chat.muted":        { zh: "已靜音", en: "Muted" },
  "chat.jumpLatest":   { zh: "回到最新訊息", en: "Jump to latest" },
  "copy.noWlcopy":     { zh: "複製失敗：系統裡找不到 wl-copy",
                         en: "Copy failed: wl-copy not found" },
  "copy.failed":       { zh: "複製失敗", en: "Copy failed" },
  "link.bad":          { zh: "這個連結打不開", en: "Can't open this link" },

  // 輸入列 / 傳送
  "send.sending":      { zh: "傳送中…", en: "Sending…" },
  "send.failed":       { zh: "傳送失敗", en: "Send failed" },
  "send.failedKept":   { zh: "傳送失敗；內容保留在這裡", en: "Send failed; the text stays here" },
  "send.uncertain":    { zh: "尚未確認送達；內容保留在這裡", en: "Delivery unconfirmed; the text stays here" },
  "send.retry":        { zh: "重送", en: "Retry" },
  "send.retryAnyway":  { zh: "可能會重複，再按一次重送", en: "May send a duplicate. Click again to retry" },
  "send.fileFailed":   { zh: "傳送檔案失敗", en: "File send failed" },
  "send.draftWait":    { zh: "前一則正在等待草稿載入",
                         en: "The previous send is waiting on its draft load" },
  "send.afterDraft":   { zh: "草稿載入後傳送", en: "Will send once drafts load" },
  "picker.afterDraft": { zh: "草稿載入後開啟選檔", en: "Will open the picker once drafts load" },
  "picker.title":      { zh: "選擇要傳送的檔案", en: "Choose a file to send" },
  "zenity.missing":    { zh: "找不到 zenity，請 sudo pacman -S zenity",
                         en: "zenity not found — sudo pacman -S zenity" },

  // 斷線 / 同步
  "drop.msg":   { zh: "連線中斷，請確認訊息是否送出",
                  en: "Connection dropped — check whether the message went out" },
  "drop.img":   { zh: "連線中斷，圖片尚未送出",
                  en: "Connection dropped — the image wasn't sent" },
  "sync":       { zh: "同步", en: "Sync" },
  "syncing":    { zh: "同步中…", en: "Syncing…" },
  "synced":     { zh: "已同步 %1", en: "Synced %1" },
  "logout":     { zh: "登出", en: "Log out" },
  "logout.again":   { zh: "再登出一次", en: "Log out again" },
  "logout.againBusy": { zh: "登出中…", en: "Logging out…" },
  "logout.stillKept": { zh: "再試一次，登入資料仍留在磁碟上",
                        en: "Tried again: the login data is still on disk" },
  "logout.dismiss": { zh: "關閉", en: "Close" },

  // 草稿
  "draft.notSaved":   { zh: "草稿尚未保存：%1", en: "Draft not saved: %1" },
  "draft.unreadable": { zh: "草稿檔無法讀取；本次不會覆寫",
                        en: "Draft file unreadable; leaving it untouched this run" },
  "draft.verCap":     { zh: "草稿版本已達上限；本次不會覆寫",
                        en: "Draft version cap reached; leaving it untouched this run" },

  // 貼圖 / 燈箱 / 無障礙標籤
  "sticker.scrollL": { zh: "往左捲貼圖包分頁", en: "Scroll sticker packs left" },
  "sticker.scrollR": { zh: "往右捲貼圖包分頁", en: "Scroll sticker packs right" },
  "sticker.pack":    { zh: "貼圖包 %1", en: "Pack %1" },
  "loading":         { zh: "載入中…", en: "Loading…" },
  "draft.writeFail": { zh: "寫入失敗", en: "write failed" },
  "wire.clipExpired":{ zh: "剪貼簿暫存已失效", en: "Clipboard staging expired" },
  "sticker.loading": { zh: "載入中…", en: "Loading…" },
  "sticker.none":    { zh: "這個帳號沒有貼圖包", en: "This account has no sticker packs" },
  "sticker.packFail":{ zh: "這個貼圖包這次讀不到，按 ⟳ 再試一次",
                       en: "This pack couldn't be read this time — hit ⟳ to retry" },
  "lightbox.hint":   { zh: "滾輪縮放 · 拖曳平移 · ←/→ 換圖 · o 用外部程式開 · Esc 關閉",
                       en: "Wheel zooms · drag pans · ←/→ images · o opens externally · Esc closes" },
  "settings":        { zh: "設定", en: "Settings" },
  "set.textLarger":  { zh: "放大字級（%1%）", en: "Larger text (%1%)" },
  "set.textSmaller": { zh: "縮小字級（%1%）", en: "Smaller text (%1%)" },
  "set.scroll":      { zh: "捲動速度：%1", en: "Scroll speed: %1" },
  "set.history":     { zh: "每次讀取：%1 則", en: "Messages per page: %1" },
  "set.placement":   { zh: "面板位置：%1", en: "Panel position: %1" },
  "set.remote":      { zh: "遠端主機", en: "Remote host" },
  "sep.or":          { zh: " 或 ", en: " or " },
  "sep.semi":        { zh: "；", en: "; " },
  "sep.colon":       { zh: "：", en: ": " },
  "me":              { zh: "我", en: "me" },

  // PanelKit.js —— 面板 helper 的產出字
  "place.web":           { zh: "網頁", en: "Web page" },
  "web.noUrl":           { zh: "網頁位址沒設定或格式不對，請檢查外掛設定的 Web page URL",
                           en: "The web page address is missing or not valid. Check Web page URL in the plugin settings" },
  "place.app":           { zh: "視窗", en: "Window" },
  "place.center":        { zh: "置中", en: "Centered" },
  "place.bar":           { zh: "貼齊 bar", en: "Below the bar" },
  "hidden.row":          { zh: "已隱藏 · %1", en: "Hidden · %1" },
  "hidden.only":         { zh: "已隱藏", en: "Hidden" },
  "media.expired":       { zh: "（已過期）", en: " (expired)" },
  "media.unsent":        { zh: "（已收回）", en: " (unsent)" },
  "ago.now":             { zh: "剛剛", en: "now" },
  "ago.min":             { zh: "%1 分", en: "%1 min" },
  "ago.hour":            { zh: "%1 時", en: "%1 h" },
  "ago.day":             { zh: "%1 天", en: "%1 d" },
  "ct.e2eeFail":         { zh: "[E2EE 解密失敗]", en: "[E2EE decryption failed]" },
  "ct.sticker":          { zh: "[貼圖]", en: "[Sticker]" },
  "ct.nonText":          { zh: "非文字", en: "non-text" },
  "mention.all":         { zh: "全部", en: "All" },
  "list.partial":        { zh: "目前顯示 %1 個聊天室，尚有聊天室未載入",
                           en: "Showing %1 loaded chats — more exist on the server" },
  "list.partialSearch":  { zh: "；搜尋範圍僅限已載入資料",
                           en: "; search covers loaded chats only" },
  "link.down":           { zh: "LINE 連線中斷，重連中", en: "LINE link down, reconnecting" },
  "link.downAgo":        { zh: "LINE 連線中斷，重連中（%1）",
                           en: "LINE link down, reconnecting (%1 ago)" },
  "link.retry":          { zh: "重試", en: "Retry" },
  "link.restricted":     { zh: "LINE 限制了這個帳號（%1），已暫停連線",
                           en: "LINE restricted this account (%1); connection paused" },
  "list.stale":          { zh: "LINE 清單可能過期", en: "Chat list may be stale" },
  "list.staleAgo":       { zh: "LINE 清單可能過期（最後更新 %1前）",
                           en: "Chat list may be stale (last update %1 ago)" },
  "login.tokenExpired":  { zh: "登入已過期，請重新掃描", en: "Login expired — scan again" },
  "login.network":       { zh: "連不上 LINE，稍後重試", en: "Can't reach LINE — try again later" },
  "login.restricted":    { zh: "LINE 限制了這個帳號，稍後再登入", en: "LINE restricted this account — log in later" },
  "login.qrExpired":     { zh: "QR code 已過期，請重新登入取得新的", en: "QR code expired — log in again for a new one" },
  "members.none":        { zh: "讀不到成員名單", en: "Couldn't load the member list" },
  "err.stickers":        { zh: "貼圖清單讀不到", en: "Couldn't load stickers" },
  "err.sync":            { zh: "同步失敗", en: "Sync failed" },
  "err.download":        { zh: "下載失敗", en: "Download failed" },
  "err.hide":            { zh: "隱藏失敗", en: "Hide failed" },
  "err.unhide":          { zh: "取消隱藏失敗", en: "Unhide failed" },
  "err.deleteMessage":   { zh: "刪除訊息失敗", en: "Delete message failed" },
  "err.deleteChat":      { zh: "刪除聊天室失敗", en: "Delete chat failed" },
  "err.setCategory":     { zh: "設定分類失敗", en: "Set category failed" },
  "err.renameCategory":  { zh: "重新命名分類失敗", en: "Rename category failed" },
  "err.deleteCategory":  { zh: "刪除分類失敗", en: "Delete category failed" },
  "err.moveCategory":    { zh: "移動分類失敗", en: "Move category failed" },
  "err.setting":         { zh: "設定沒有存成", en: "Couldn't save the setting" },
  "err.generic":         { zh: "失敗", en: "Failed" },

  // EventLog.js
  "read.all":    { zh: "已讀", en: "Read" },
  "read.n":      { zh: "已讀 %1", en: "Read %1" },
  "sys.post":    { zh: "貼文通知", en: "Post notification" },
  "sys.postAlbumAdd": { zh: "新增了 %1 個項目到相簿「%2」", en: "Added %1 items to the album “%2”" },
  "sys.postAlbumAddOne": { zh: "新增了 1 個項目到相簿「%1」", en: "Added 1 item to the album “%1”" },
  "sys.postAlbum": { zh: "更新了相簿「%1」", en: "Updated the album “%1”" },
  "sys.postNote": { zh: "記事本：%1", en: "Note: %1" },
  "sys.postNoteBare": { zh: "發佈了記事本貼文", en: "Posted a note" },
  "sys.event":   { zh: "系統事件", en: "System event" },
  "sys.announcement": { zh: "%1設定了公告", en: "%1 set an announcement" },
  "sys.member":  { zh: "成員", en: "A member" },
  "sys.join":    { zh: "%1加入了群組", en: "%1 joined the group" },
  "sys.leave":   { zh: "%1退出了群組", en: "%1 left the group" },
  "sys.invite":  { zh: "%1邀請%2加入群組", en: "%1 invited %2" },
  "sys.cancelInvite": { zh: "%1取消了對%2的邀請", en: "%1 cancelled the invitation to %2" },
  "sys.remove":  { zh: "%1將%2移出了群組", en: "%1 removed %2 from the group" },
  "sys.rename":  { zh: "%1將群組名稱改為「%2」", en: "%1 renamed the group to “%2”" },
  "sys.nameSep": { zh: "、", en: ", " },
  "sys.onePerson": { zh: "一位成員", en: "a member" },
  "sys.people":  { zh: "%1 位成員", en: "%1 members" },
  "sys.morePeople": { zh: "%1等 %2 人", en: "%1 and %3 more" },
  "notif.msg":   { zh: "訊息", en: "message" },
  "day.today":   { zh: "今天", en: "Today" },
  "day.yesterday":{ zh: "昨天", en: "Yesterday" },
  "day.md":      { zh: "%1月%2日", en: "%1/%2" },
  "day.ymd":     { zh: "%1年%2月%3日", en: "%2/%3/%1" },
};

// daemon 線上（socket 錯誤、history 文字 fallback）的中文原字串 —— 英文介面
// 顯示時才翻，比對 wire 值時仍用原文。
var WIRE_EN = {
  "LINE 沒有回應，稍後再試": "LINE isn't responding — try again later",
  "下載失敗": "Download failed",
  "縮圖下載失敗": "Thumbnail download failed",
  "縮圖不可用": "Thumbnail unavailable",
  "不支援的聊天室": "Unsupported chat",
  "不支援的表情": "Unsupported reaction",
  "你沒有這組 LINE 表情貼": "You don't have this LINE emoji pack",
  "這組 LINE 表情貼的資料讀不到，請稍後再試": "Couldn't read this LINE emoji pack. Try again later.",
  "LINE 不接受這個表情貼": "LINE didn't accept this emoji",
  "不明錯誤": "Unknown error",
  "[付款]": "[Payment]",
  "[位置]": "[Location]",
  "[連結]": "[Link]",
  "[音樂]": "[Music]",
  "[通話]": "[Call]",
  "[聯絡資訊]": "[Contact]",
  "[禮物]": "[Gift]",
  "[新訊息]": "[New message]",
  "[檔案]": "[File]",
  "檔案": "File",
  "[圖片]": "[Image]",
  "圖片": "Image",
  "[影片]": "[Video]",
  "影片": "Video",
  "[語音]": "[Voice]",
  "[貼圖]": "[Sticker]",
  "[貼文通知]": "[Post]",
  "[系統事件]": "[System event]",
  "[E2EE 解密失敗]": "[E2EE decryption failed]",
  "傳送失敗": "Send failed",
  "剪貼簿暫存已失效": "Clipboard staging expired",
  "剪貼簿裡沒有圖片": "No image on the clipboard",
  "剪貼簿的圖片太大（超過 20 MB）": "Clipboard image too large (over 20 MB)",
  "只能收回自己傳的訊息": "You can only unsend your own messages",
  "回覆無法編碼": "The reply couldn't be encoded",
  "圖片下載失敗": "Image download failed",
  "多人聊天室（room）拿不到成員名單": "Rooms don't expose a member list",
  "多人聊天室（room）暫不支援傳檔案": "Rooms can't take files",
  "尚未登入": "Not logged in",
  "已收回訊息": "Message unsent",
  "我": "me",
  "找不到檔案": "File not found",
  "不是一般檔案": "Not a regular file",
  "找不到訊息": "Message not found",
  "檔案已過期（LINE 只保留 7 天）": "File expired (LINE keeps files for 7 days)",
  "檔案已過期或已被刪除": "File expired or deleted",
  "無法解密這個檔案": "Could not decrypt this file",
  "沒有指定是哪一間聊天室": "No chat specified",
  "沒有指定要回覆哪一則訊息": "No message specified to reply to",
  "沒有這個聊天室的游標": "No cursor for this chat",
  "登入中，請稍候": "Logging in — hold on",
  "已登出，但登入資料還留在磁碟上的 storage.json": "Logged out, but the login token is still in storage.json on disk",
  "enil 正在關閉，請稍後再試": "enil is shutting down — try again in a moment",
  "登入已過期，請重新掃描": "Login expired — scan again",
  "登入狀態已變更，請再試一次": "Login state changed — try again",
  "訊息 id 不對": "Bad message id",
  "刪除紀錄寫不進磁碟，沒有刪除": "Not deleted: the deletion record couldn't be saved",
  "已從清單刪除，但有些本機檔案刪不掉": "Removed from the list, but some local files couldn't be deleted",
  "訊息已刪除，但有些本機媒體檔刪不掉": "Message deleted, but some of its local media files couldn't be deleted",
  "訊息不在快取裡": "Message not in cache",
  "訊息不在這個聊天室": "Message not in this chat",
  "訊息已收回": "Message already unsent",
  "貼圖清單格式不對": "Sticker list malformed",
  "貼圖編號不對": "Bad sticker id",
  "這不是群組，沒有成員名單": "Not a group — no member list",
  "這個聊天室沒有成員名單": "This chat has no member list",
  "這個貼圖包不在你的貼圖清單裡": "That pack isn't in your sticker list",
  "連不上 LINE，稍後重試": "Can't reach LINE — try again later",
  "找不到 wl-paste，請 sudo pacman -S wl-clipboard":
    "wl-paste not found — sudo pacman -S wl-clipboard",
  "連不上 Wayland，請 systemctl --user restart enil":
    "Can't reach Wayland — systemctl --user restart enil",
  "讀不到剪貼簿": "Couldn't read the clipboard",
  "圖片太大（超過 20 MB）": "Image too large (over 20 MB)",
  "影片太大（超過 1 GB）": "Video too large (over 1 GB)",
  "檔案太大（超過 1 GB）": "File too large (over 1 GB)",
  "媒體請求過多，請稍後再試": "Too many media requests — try again shortly",
  "沒有這個分類": "No such category",
  "分類名稱不能是空的": "The category name can't be empty",
  "分類名稱不能有控制字元": "The category name can't contain control characters",
};

// 帶可變尾巴的線上字串：前綴命中就翻前綴，尾巴再遞迴過一次 err()。
var WIRE_PREFIX = [
  ["同步失敗：", "Sync failed: "],
  ["貼圖清單讀不到：", "Couldn't load stickers: "],
  ["LINE 表情貼清單讀不到：", "Couldn't load your LINE emoji: "],
  ["剪貼簿的圖片格式不支援: ", "Unsupported clipboard image type: "],
  ["找不到檔案: ", "File not found: "],
  ["不是一般檔案: ", "Not a regular file: "],
];

// 帶變數在中間的線上字串（名字夾在句子裡，前綴表接不住）：整句比對，數字與名字
// 原樣帶進英文句子。整句錨定（^…$），使用者訊息裡剛好有半句不會被改。
var WIRE_PATTERN = [
  [/^分類名稱最多 (\d+) 個字$/, "A category name can have at most $1 characters"],
  [/^最多 (\d+) 個分類$/, "At most $1 categories"],
  [/^「(.+)」是保留的分區名稱$/, "“$1” is a reserved section name"],
  [/^「(.+)」已經有 (\d+) 間聊天室$/, "“$1” already has $2 chats"],
  [/^已經有「(.+)」這個分類$/, "There is already a category named “$1”"],
];

// 可以出現在字串中段的安全 token（多字、不會撞到一般中文名詞）——
// 例如聊天室清單預覽 "已隱藏 · 我： [圖片]"。裸 "我" 不進這張表：
// 會把使用者自己打的「我們家」吃掉，只能靠 WIRE_EN 的精確比對。
var WIRE_TOKENS = [
  ["已隱藏 · ", "Hidden · "],
  ["我: ", "me: "],
  ["（已過期）", " (expired)"],
  ["（已收回）", " (unsent)"],
  ["（已編輯）", " (edited)"],
  // 括號包住的都是 daemon 佔位字，出現在組合字串中段也安全替換。
  ["[E2EE 解密失敗]", "[E2EE decryption failed]"],
  ["[已收回訊息]", "[message unsent]"],
  ["已收回訊息", "Message unsent"],
  ["[貼文通知]", "[Post]"],
  ["[系統事件]", "[System event]"],
  ["[新訊息]", "[New message]"],
  ["[貼圖]", "[Sticker]"],
  ["[圖片]", "[Image]"],
  ["[影片]", "[Video]"],
  ["[語音]", "[Voice]"],
  ["[檔案]", "[File]"],
  ["[位置]", "[Location]"],
  ["[連結]", "[Link]"],
  ["[音樂]", "[Music]"],
  ["[通話]", "[Call]"],
  ["[聯絡資訊]", "[Contact]"],
  ["[付款]", "[Payment]"],
  ["[禮物]", "[Gift]"],
];

// "繁體中文" | "English" | "System"（看 localeName）→ "zh" | "en"
function normalizeLang(raw, localeName) {
  if (raw === "en" || raw === "English") return "en";
  if (raw === "zh" || raw === "繁體中文") return "zh";
  var loc = String(localeName || "");
  return loc.indexOf("zh") === 0 ? "zh" : "en";
}

function t(key, lang) {
  var row = STRINGS[key];
  if (!row) return key;
  var v = row[lang];
  return v === undefined ? (row.zh === undefined ? key : row.zh) : v;
}

// fmt("read.n", lang, 3) —— %1..%9 位置插值。
function fmt(key, lang) {
  var s = t(key, lang);
  for (var i = 2; i < arguments.length; i++)
    s = s.split("%" + (i - 1)).join(String(arguments[i]));
  return s;
}

// Structured wire error codes returned alongside `reply.error` on `{ ok: false }`.
var WIRE_CODE_EN = {
  SEND_FAILED: "Send failed",
  GROUP_KEY_UNSAFE: "Not sent. The group encryption key may be incompatible. Check in the official LINE app.",
  CLIPBOARD_STAGE_EXPIRED: "Clipboard staging expired",
  CLIPBOARD_NO_IMAGE: "No image on the clipboard",
  CLIPBOARD_IMAGE_TOO_LARGE: "Clipboard image too large (over {limit})",
  CLIPBOARD_READ_FAILED: "Couldn't read the clipboard",
  CLIPBOARD_IMAGE_UNREADABLE: "Couldn't read the clipboard image",
  CLIPBOARD_UNSUPPORTED_TYPE: "Unsupported clipboard image type: {mime}",
  WL_PASTE_NOT_FOUND: "wl-paste not found — sudo pacman -S wl-clipboard",
  WAYLAND_UNREACHABLE: "Can't reach Wayland — systemctl --user restart enil",
  UNSEND_OWN_ONLY: "You can only unsend your own messages",
  ENCODE_ERROR: "The reply couldn't be encoded",
  IMAGE_DOWNLOAD_FAILED: "Image download failed",
  ROOM_NO_MEMBERS: "Rooms don't expose a member list",
  ROOM_NO_FILES: "Rooms can't take files",
  NOT_LOGGED_IN: "Not logged in",
  FILE_NOT_FOUND: "File not found",
  FILE_NOT_FOUND_PATH: "File not found: {path}",
  NOT_REGULAR_FILE: "Not a regular file",
  NOT_REGULAR_FILE_PATH: "Not a regular file: {path}",
  MESSAGE_NOT_FOUND: "Message not found",
  FILE_EXPIRED: "File expired (LINE keeps files for 7 days)",
  FILE_GONE: "File expired or deleted",
  FILE_DECRYPT_FAILED: "Could not decrypt this file",
  NO_CHAT_SPECIFIED: "No chat specified",
  NO_REPLY_TARGET: "No message specified to reply to",
  NO_CHAT_CURSOR: "No cursor for this chat",
  LOGIN_IN_PROGRESS: "Logging in — hold on",
  LOGOUT_TOKEN_KEPT: "Logged out, but the login token is still in storage.json on disk",
  DAEMON_STOPPING: "enil is shutting down — try again in a moment",
  LOGIN_EXPIRED: "Login expired — scan again",
  LOGIN_STATE_CHANGED: "Login state changed — try again",
  BAD_MESSAGE_ID: "Bad message id",
  MESSAGE_NOT_IN_CACHE: "Message not in cache",
  MESSAGE_NOT_IN_CHAT: "Message not in this chat",
  MESSAGE_ALREADY_UNSENT: "Message already unsent",
  STICKER_LIST_MALFORMED: "Sticker list malformed",
  BAD_STICKER_ID: "Bad sticker id",
  NOT_GROUP_NO_MEMBERS: "Not a group — no member list",
  CHAT_NO_MEMBERS: "This chat has no member list",
  STICKER_PACK_NOT_OWNED: "That pack isn't in your sticker list",
  LINE_UNREACHABLE: "Can't reach LINE — try again later",
  LINE_RESTRICTED: "LINE restricted this account — connection paused",
  IMAGE_TOO_LARGE: "Image too large (over {limit})",
  VIDEO_TOO_LARGE: "Video too large (over {limit})",
  FILE_TOO_LARGE: "File too large (over {limit})",
  MEDIA_BUSY: "Too many media requests — try again shortly",
  COMMAND_BUSY: "Too many requests — try again shortly",
  CATEGORY_NOT_FOUND: "No such category",
  CATEGORY_NAME_EMPTY: "The category name can't be empty",
  CATEGORY_NAME_CONTROL_CHARS:
    "The category name can't contain control characters",
  CATEGORY_NAME_TOO_LONG: "A category name can have at most {max} characters",
  CATEGORY_LIMIT: "At most {max} categories",
  CATEGORY_RESERVED: "“{name}” is a reserved section name",
  CATEGORY_FULL: "“{name}” already has {max} chats",
  CATEGORY_DUPLICATE: "There is already a category named “{name}”",
  CATEGORY_INDEX_INT: "Category index must be an integer",
  SYNC_FAILED: "Sync failed: {detail}",
  STICKERS_LOAD_FAILED: "Couldn't load stickers: {detail}",
  DELETE_NOT_SAVED: "Not deleted: the deletion record couldn't be saved",
  DELETE_FILES_LEFT: "Removed from the list, but some local files couldn't be deleted",
  DELETE_MEDIA_LEFT: "Message deleted, but some of its local media files couldn't be deleted",
  UNSUPPORTED_CHAT: "Unsupported chat",
  UNSUPPORTED_REACTION: "Unsupported reaction",
  STICON_PACK_NOT_OWNED: "You don't have this LINE emoji pack",
  STICON_PACK_UNREADABLE: "Couldn't read this LINE emoji pack. Try again later.",
  STICON_REFUSED: "LINE didn't accept this emoji",
  STICONS_LOAD_FAILED: "Couldn't load your LINE emoji: {detail}",
  FORWARD_UNSUPPORTED: "This kind of message can't be forwarded",
  DOWNLOAD_FAILED: "Download failed",
  UNKNOWN_ERROR: "Unknown error",
  CANCELED: "Canceled",
  MESSAGE_TOO_LONG: "Message is too long",
  DRAFT_SENDING: "Suggested draft is already being sent",
  DRAFT_NOT_FOUND: "Suggested draft not found",
  BAD_SINCE_SEQ: "Invalid sinceSeq",
  BAD_KINDS: "Invalid kinds",
  INVALID_CURSOR: "Invalid pagination cursor",
  BAD_REQUEST: "Bad request",
  BAD_REQUEST_ID: "Bad request id",
  WEB_CLIPBOARD_FORBIDDEN: "Clipboard commands are disabled on the web page",
  WEB_UNSUPPORTED_CMD: "This command is not supported on the web page",
  WEB_UPLOAD_NOT_OWNED: "Can only send files uploaded from the web page",
  WEB_UPLOAD_ALREADY_SENT: "Each uploaded file can only be sent once",
  WEB_COMMAND_FAILED: "Command failed",
  REMOTE_DISCONNECTED: "Remote daemon disconnected",
  REMOTE_NOT_CONNECTED: "Remote daemon not connected",
  REMOTE_QUEUE_FULL: "Remote queue is full — try again shortly",
  REMOTE_RESYNCING: "Remote state is resyncing",
  REMOTE_BAD_RESPONSE: "Malformed response from remote daemon",
  REMOTE_MEDIA_FAILED: "Remote media download failed",
  REMOTE_UNREACHABLE: "Remote daemon is unreachable",
  ACCOUNT_CHANGED: "Account changed — send again",
  UPLOAD_FILE_NOT_FOUND: "File to send not found",
  EMPTY_FILE: "Cannot send an empty file",
  REMOTE_UPLOAD_BAD_RESPONSE: "Invalid upload response from remote daemon",
  REMOTE_UPLOAD_FAILED: "Upload to remote daemon failed",
  PROFILE_DEFAULT_ONLY: "Profile management requires the default daemon",
  BAD_PROFILE_NAME: "Invalid profile name",
};

// daemon 回來的中文錯誤 / 佔位字 → 依顯示語言換英文；zh 介面原樣回傳。
// 精確比對 → 前綴（尾巴遞迴再過一次）→ 整句樣式（名字夾在中間）→ 中段 token 掃過。
function err(text, lang) {
  if (lang !== "en") return text;
  var s = String(text == null ? "" : text);
  if (s.length === 0) return s;
  var hit = WIRE_EN[s];
  if (hit !== undefined) return hit;
  for (var i = 0; i < WIRE_PREFIX.length; i++) {
    var p = WIRE_PREFIX[i];
    if (s.indexOf(p[0]) === 0) return p[1] + err(s.slice(p[0].length), lang);
  }
  for (var r = 0; r < WIRE_PATTERN.length; r++)
    if (WIRE_PATTERN[r][0].test(s)) return s.replace(WIRE_PATTERN[r][0], WIRE_PATTERN[r][1]);
  for (var j = 0; j < WIRE_TOKENS.length; j++)
    s = s.split(WIRE_TOKENS[j][0]).join(WIRE_TOKENS[j][1]);
  return s;
}

function errCode(code, params, fallbackText, lang) {
  if (lang === "en" && code && Object.prototype.hasOwnProperty.call(WIRE_CODE_EN, code)) {
    var tmpl = WIRE_CODE_EN[code];
    if (params && typeof params === "object") {
      for (var k in params) {
        if (!Object.prototype.hasOwnProperty.call(params, k)) continue;
        var val = k === "detail"
          ? err(String(params[k]), "en")
          : String(params[k]);
        tmpl = tmpl.split("{" + k + "}").join(val);
      }
    }
    return tmpl;
  }
  return err(fallbackText, lang);
}

function errReply(reply, lang) {
  if (!reply || typeof reply !== "object") return err(reply, lang);
  return errCode(reply.code, reply.params, reply.error, lang);
}
