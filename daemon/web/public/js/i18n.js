// Language selection and UI strings. No browser or view dependencies.
const strings = {
  signinTitle: ["連接你的 LINE", "Connect to LINE"],
  webKey: ["Web key", "Web key"],
  connectingTitle: ["正在連線到你的 LINE", "Connecting to your LINE"],
  connectingIntro: [
    "正在等你的電腦回應，連上後會自動打開對話。",
    "Waiting for your computer to answer. Your conversations open as soon as it does.",
  ],
  connectingRetry: ["立即重試", "Try now"],
  connectingUseKey: ["改用 web key 登入", "Sign in with a web key instead"],
  gatewayTitle: ["需要登入", "Sign-in needed"],
  gatewayIntro: [
    "這個網址的登入還沒完成。如果重新登入後又回到這裡，請聯絡幫你安裝的人。",
    "The sign-in for this address is not complete. If you come back here after you sign in again, contact the person who set this up.",
  ],
  signin: ["登入", "Sign in"],
  invalidKey: ["Web key 不正確。", "Incorrect web key."],
  rateLimited: [
    "嘗試次數過多，請稍後再試。",
    "Too many attempts. Try again later.",
  ],
  linkRateLimited: [
    "連結登入暫時被鎖定，請在下方輸入 web key。",
    "Link sign-in is temporarily locked. Enter your web key below.",
  ],
  signinFailed: [
    "無法登入，請檢查連線。",
    "Sign-in failed. Check your connection.",
  ],
  webSignout: ["離開網頁", "Leave web page"],
  connected: ["已連線", "Connected"],
  connecting: ["連線中", "Connecting"],
  reconnecting: ["連線中斷，準備重連", "Disconnected, reconnecting"],
  reconnectingShort: ["重新連線中…", "Reconnecting…"],
  noInternet: ["目前無網路連線", "No internet"],
  backOnline: ["已恢復連線", "Back online"],
  updateReady: ["有新版本。", "A new version is ready."],
  updateReadyUnsent: [
    "有新版本。重新載入會移除未送出的檔案。",
    "A new version is ready. Reloading removes unsent files.",
  ],
  reloadPage: ["重新載入", "Reload"],
  daemonOffline: [
    "無法連到 enil",
    "Can't reach enil",
  ],
  pushDown: ["LINE 即時連線中斷。", "The LINE push connection is down."],
  restricted: ["LINE 帳號受到限制", "The LINE account is restricted"],
  retryConnect: ["重試", "Retry"],
  retrySync: ["點此重試", "Tap to retry"],
  sync: ["同步", "Sync"],
  syncing: ["同步中…", "Syncing…"],
  synced: ["同步完成", "Synced"],
  stale: ["聊天清單可能已過時。", "The chat list may be stale."],
  incomingCall: ["來電中", "is calling"],
  incomplete: [
    "清單不完整；搜尋只包含已載入的聊天。",
    "The list is incomplete; search only covers loaded chats.",
  ],
  groupKeyWarningLegacy: [
    "偵測到舊版群組金鑰。enil 已暫停傳送，請用官方 LINE 確認。",
    "Legacy group key detected. Sending paused. Check in the official LINE app.",
  ],
  groupKeyWarningMixed: [
    "同一把群組金鑰出現兩種加密方式，部分成員可能無法閱讀。enil 已暫停傳送。",
    "Two encryption methods used the same group key. Some members may not be able to read messages. Sending paused.",
  ],
  groupKeyWarningMissing: [
    "無法取得群組金鑰。enil 已暫停傳送，請用官方 LINE 確認。",
    "Group key unavailable. Sending paused. Check in the official LINE app.",
  ],
  lineTitle: ["登入 LINE", "Sign in to LINE"],
  qrAlt: ["LINE 登入 QR code", "LINE login QR code"],
  lineLogin: ["登入 LINE", "Sign in to LINE"],
  lineRetry: ["重試", "Try again"],
  lineIdle: [
    "登入後就能在這裡查看你的聊天。",
    "Sign in to see your chats here.",
  ],
  lineStarting: ["正在準備登入…", "Preparing sign-in…"],
  lineQr: ["用 LINE 掃描 QR code。", "Scan the QR code with LINE."],
  linePin: ["在 LINE 輸入這組 PIN。", "Enter this PIN in LINE."],
  lineError: ["登入失敗。", "Sign-in failed."],
  lineLogout: ["登出 LINE", "Sign out of LINE"],
  lineLogoutAgain: ["再登出一次", "Sign out again"],
  logoutStillKept: [
    "再試一次，登入資料仍留在磁碟上",
    "Tried again: the login data is still on disk",
  ],
  confirmLogout: ["確定要登出 LINE？", "Sign out of LINE?"],
  chats: ["聊天", "Chats"],
  me: ["我", "You"],
  search: ["搜尋聊天", "Search chats"],
  toggleSearch: ["搜尋與捷徑", "Search and shortcuts"],
  pullToSync: ["下拉同步", "Pull to sync"],
  releaseToSync: ["放開同步", "Release to sync"],
  emptyTitle: ["選擇一個聊天室", "Choose a conversation"],
  noChats: ["沒有符合的聊天室。", "No chats found."],
  noUnreadChats: ["沒有未讀的聊天室。", "No unread chats."],
  unreadOnly: ["未讀", "Unread"],
  hidden: ["已隱藏", "Hidden"],
  hide: ["隱藏", "Hide"],
  unhide: ["取消隱藏", "Unhide"],
  chatOptions: ["聊天室選項", "Chat options"],
  chatActions: ["聊天室動作", "Chat actions"],
  // Pin and mute.
  pin: ["釘選", "Pin"],
  unpin: ["取消釘選", "Unpin"],
  pinnedChat: ["已釘選", "Pinned"],
  mute: ["靜音", "Mute"],
  unmute: ["取消靜音", "Unmute"],
  mutedChat: ["已靜音", "Muted"],
  // Chat categories. {name} is the category's name.
  category: ["分類", "Category"],
  noCategory: ["不分類", "No category"],
  uncategorized: ["未分類", "Uncategorized"],
  officialAccounts: ["官方帳號", "Official accounts"],
  newCategoryName: ["新分類名稱", "New category name"],
  categoryName: ["分類名稱", "Category name"],
  addCategory: ["新增", "Add"],
  saveCategory: ["儲存", "Save"],
  renameCategory: ["重新命名", "Rename"],
  renameCategoryTitle: ["重新命名分類", "Rename category"],
  deleteCategory: ["刪除分類", "Delete category"],
  confirmDeleteCategory: [
    "刪除分類「{name}」？裡面的聊天室不會被刪除。",
    "Delete the category “{name}”? Its chats are kept.",
  ],
  moveCategoryUp: ["上移", "Move up"],
  moveCategoryDown: ["下移", "Move down"],
  categoryOptions: ["分類選項：{name}", "Options for {name}"],
  back: ["返回", "Back"],
  group: ["群組聊天", "Group conversation"],
  direct: ["聊天室", "Conversation"],
  loading: ["載入中…", "Loading…"],
  noMessages: ["還沒有訊息。", "No messages yet."],
  older: ["載入更早的訊息", "Load older messages"],
  jumpLatest: ["回到最新訊息", "Jump to latest"],
  latestArrival: ["新訊息", "New messages"],
  today: ["今天", "Today"],
  yesterday: ["昨天", "Yesterday"],
  unreadDivider: ["未讀訊息", "Unread"],
  messageLabel: ["訊息", "Message"],
  mention: ["提及成員", "Mention members"],
  membersUnavailable: ["無法載入成員名單", "Could not load members"],
  messagePlaceholder: ["輸入訊息…", "Message…"],
  send: ["送出", "Send"],
  suggestedDrafts: ["AI 建議草稿", "Suggested drafts"],
  useDraft: ["套用編輯", "Edit"],
  sendSuggestion: ["送出", "Send"],
  dismissSuggestion: ["忽略", "Dismiss"],
  suggestionSent: ["已送出建議草稿", "Suggested draft sent"],
  attach: ["附加檔案", "Attach files"],
  attachPhoto: ["相簿", "Photos"],
  profile: ["帳號", "Profile"],
  switchProfile: ["切換帳號", "Switch profile"],
  addProfile: ["＋ 新增帳號", "+ Add profile"],
  removeProfile: ["刪除帳號", "Remove"],
  profilePrompt: [
    "輸入新帳號名稱（小寫英文、數字、- 或 _，例如 work）：",
    "New profile name (lowercase letters, digits, - or _, e.g. work):",
  ],
  confirmRemoveProfile: [
    "確定要停止並移除這個帳號設定？",
    "Stop and remove this profile?",
  ],
  dropFiles: ["放開以上傳檔案", "Drop files to upload"],
  sendFilesTo: ["傳送到「{name}」", "Send to {name}"],
  removeFile: ["移除 {name}", "Remove {name}"],
  cancel: ["取消", "Cancel"],
  uploading: ["上傳中", "Uploading"],
  uploadFailed: ["上傳失敗", "Upload failed"],
  reselectFile: [
    "請重新選擇要重送的檔案。",
    "Select the file again to retry.",
  ],
  imageTooLarge: ["圖片太大（超過 20 MB）", "Image too large (over 20 MB)"],
  videoTooLarge: ["影片太大（超過 1 GB）", "Video too large (over 1 GB)"],
  fileTooLarge: ["檔案太大（超過 1 GB）", "File too large (over 1 GB)"],
  stickers: ["貼圖", "Stickers"],
  sticker: ["貼圖", "Sticker"],
  stickerShop: ["在 LINE STORE 開啟", "Open in LINE STORE"],
  playStickerSound: ["播放貼圖音效", "Play sticker sound"],
  stickerSoundFailed: ["無法播放貼圖音效", "Couldn't play the sticker sound"],
  refresh: ["重新整理", "Refresh"],
  close: ["關閉", "Close"],
  previousImage: ["上一張圖片", "Previous image"],
  nextImage: ["下一張圖片", "Next image"],
  zoomIn: ["放大", "Zoom in"],
  zoomOut: ["縮小", "Zoom out"],
  noStickers: ["沒有可用的貼圖。", "No stickers available."],
  recentStickers: ["最近使用", "Recent"],
  sendSticker: ["送出貼圖", "Send sticker"],
  messageActions: ["訊息動作", "Message actions"],
  reply: ["回覆", "Reply"],
  jumpToOrigin: ["跳到原訊息", "Jump to original message"],
  missingOrigin: [
    "原訊息不在這一頁裡，往上捲可以載入更舊的",
    "The original isn't in this page — scroll up to load older",
  ],
  cancelReply: ["取消回覆", "Cancel reply"],
  reaction: ["表情", "React"],
  reactionNICE: ["讚", "Like"],
  reactionLOVE: ["喜愛", "Love"],
  reactionFUN: ["大笑", "Laugh"],
  reactionAMAZING: ["驚訝", "Surprised"],
  reactionSAD: ["難過", "Sad"],
  reactionOMG: ["驚嚇", "Shocked"],
  undoReaction: ["取消表情", "Remove reaction"],
  // The button under a message that lists who reacted, and its dialog.
  seeReactions: ["查看誰按了表情", "See who reacted"],
  reactionPill: [
    "{name} {count}，查看誰按了表情",
    "{name} {count}, see who reacted",
  ],
  reactionPillMine: [
    "{name} {count}，包含你，查看誰按了表情",
    "{name} {count}, including you, see who reacted",
  ],
  reactionList: ["按了表情的人", "Reactions"],
  reactionsUnavailable: ["無法載入表情名單", "Could not load reactions"],
  moreReactions: ["更多表情", "More reactions"],
  lineEmoji: ["LINE 表情貼", "LINE emoji"],
  sticonsUnavailable: [
    "有些 LINE 表情貼無法載入",
    "Some LINE emoji could not be loaded",
  ],
  sticonPackUnavailable: [
    "這組 LINE 表情貼無法載入",
    "This LINE emoji pack could not be loaded",
  ],
  unsend: ["收回", "Unsend"],
  confirmUnsend: ["確定要收回這則訊息？", "Unsend this message?"],
  unsent: ["已收回訊息", "Message unsent"],
  deleteChat: ["刪除聊天室", "Delete chat"],
  confirmDeleteChat: [
    "確定要刪除「{name}」的本機紀錄？（僅刪除本機紀錄並自清單移除，收到新訊息時會再顯示，不會影響 LINE 伺服器或其他裝置）",
    "Delete local history for “{name}”? (Only clears local history and removes it from the list until a new message arrives; LINE servers and other devices are not affected.)",
  ],
  unnamedChat: ["這個聊天室", "this chat"],
  chatDeleted: ["已刪除聊天室紀錄", "Chat history deleted locally"],
  deleteMessage: ["刪除", "Delete"],
  confirmDeleteMessage: [
    "確定要在本機刪除這則訊息？（不會收回或影響其他裝置）",
    "Delete this message locally? (Will not unsend or affect other devices.)",
  ],
  messageDeleted: ["已在本機刪除訊息", "Message deleted locally"],
  decryptFailed: ["無法解密這則訊息", "Unable to decrypt this message"],
  message: ["訊息", "Message"],
  // A person in a group chat. {name} is their display name.
  openPerson: ["與 {name} 聊天", "Chat with {name}"],
  mentionPerson: ["提及 {name}", "Mention {name}"],
  memberCount: ["{count} 位成員", "{count} members"],
  systemEvent: ["尚未支援的聊天室事件", "Unsupported chat event"],
  announcementSet: ["{actor}設定了公告", "{actor} set an announcement"],
  eventMember: ["成員", "A member"],
  eventJoin: ["{actor}加入了群組", "{actor} joined the group"],
  eventLeave: ["{actor}退出了群組", "{actor} left the group"],
  eventInvite: ["{actor}邀請{members}加入群組", "{actor} invited {members}"],
  eventCancelInvite: [
    "{actor}取消了對{members}的邀請",
    "{actor} cancelled the invitation to {members}",
  ],
  eventRemove: [
    "{actor}將{members}移出了群組",
    "{actor} removed {members} from the group",
  ],
  eventRename: [
    "{actor}將群組名稱改為「{name}」",
    "{actor} renamed the group to “{name}”",
  ],
  // The people an event happened to: none known, or the first few named.
  eventOnePerson: ["一位成員", "a member"],
  eventPeople: ["{count} 位成員", "{count} members"],
  eventMorePeople: ["{members}等 {count} 人", "{members} and {more} more"],
  postEvent: ["貼文動態", "Post activity"],
  postAlbumAdd: [
    "新增了 {count} 個項目到相簿「{album}」",
    "Added {count} items to the album “{album}”",
  ],
  postAlbumAddOne: [
    "新增了 1 個項目到相簿「{album}」",
    "Added 1 item to the album “{album}”",
  ],
  postAlbum: ["更新了相簿「{album}」", "Updated the album “{album}”"],
  postNote: ["記事本：{text}", "Note: {text}"],
  postNoteBare: ["發佈了記事本貼文", "Posted a note"],
  notePreviewFailed: ["暫時無法顯示記事本預覽", "Note preview unavailable"],
  openInLine: ["在 LINE 開啟", "Open in LINE"],
  albums: ["相簿", "Albums"],
  viewAlbum: ["瀏覽相簿", "View album"],
  noAlbums: ["這個聊天室還沒有相簿。", "No albums in this chat yet."],
  noAlbumsLoadedYet: [
    "目前載入的頁面中沒有這個聊天室的相簿，可繼續載入更多。",
    "No albums for this chat in loaded pages yet — load more to continue.",
  ],
  noAlbumPhotos: ["這本相簿還沒有照片。", "No photos in this album yet."],
  albumPhotoCount: ["{count} 個項目", "{count} items"],
  albumLoadMoreAlbums: ["載入更多相簿", "Load more albums"],
  albumLoadMore: ["載入更多照片", "Load more photos"],
  albumVideo: ["影片", "Video"],
  albumBack: ["返回相簿列表", "Back to albums"],
  downloadPhoto: ["下載", "Download"],
  albumUnavailable: ["無法載入相簿。", "Could not load albums."],
  chatMedia: ["照片和影片", "Photos and videos"],
  noChatMedia: [
    "這個聊天室還沒有照片或影片。",
    "No photos or videos in this chat yet.",
  ],
  chatMediaFailed: [
    "無法載入照片和影片。",
    "Could not load photos and videos.",
  ],
  goToMessage: ["前往訊息", "Go to message"],
  read: ["已讀", "Read"],
  queued: ["排隊待傳", "Queued"],
  cancelSend: ["取消", "Cancel"],
  sending: ["傳送中", "Sending"],
  sent: ["已送出", "Sent"],
  failed: ["傳送失敗", "Failed"],
  uncertain: ["尚未確認送達", "Delivery unconfirmed"],
  retry: ["重送", "Retry"],
  confirmRetry: [
    "這則訊息的送達狀態尚未確認。重送可能造成重複，確定要繼續？",
    "Delivery is unconfirmed. Retrying may send a duplicate. Continue?",
  ],
  offlineAction: [
    "連線中斷，請稍後再試。",
    "Disconnected. Try again when connected.",
  ],
  download: ["下載", "Download"],
  openFile: ["開啟", "Open"],
  cachedFile: ["已下載", "Ready"],
  shareFile: ["分享", "Share"],
  downloadOriginal: ["下載原圖", "Download original"],
  mediaExpired: ["附件已無法使用", "Attachment unavailable"],
  image: ["圖片", "Image"],
  video: ["影片", "Video"],
  playVideo: ["播放影片", "Play video"],
  file: ["檔案", "File"],
  mediaFailed: ["無法載入附件", "Could not load attachment"],
  storageFailed: [
    "無法儲存草稿；重新整理後可能遺失。",
    "Drafts could not be saved and may be lost on reload.",
  ],
  genericError: ["操作失敗。", "The action failed."],
  // Settings panel.
  settings: ["設定", "Settings"],
  textSize: ["介面字體", "Interface text"],
  messageTextSize: ["閱讀字體", "Reading text"],
  theme: ["主題配色", "Theme"],
  themeSystem: ["跟隨系統", "Match system"],
  messageSound: ["新訊息提示音", "New message sound"],
  autoRead: ["自動標記已讀", "Auto mark as read"],
  originalImage: ["傳送原圖", "Send original photos"],
  pushNotifications: ["背景推播通知", "Background push notifications"],
  pushEnable: ["接收此帳號的推播通知", "Enable push for this profile"],
  pushHidePreview: ["隱藏通知訊息內容", "Hide message preview"],
  pushTest: ["傳送測試通知", "Send test notification"],
  pushEnabled: ["已啟用推播通知", "Push notifications enabled"],
  pushDisabled: ["已關閉推播通知", "Push notifications disabled"],
  pushTestSent: ["已送出測試通知", "Test notification sent"],
  pushTestFailed: ["測試通知送出失敗", "Could not send test notification"],
  pushFailed: ["無法變更推播設定", "Could not update push notifications"],
  pushDenied: [
    "瀏覽器已封鎖通知權限，請到系統或瀏覽器設定中重新允許。",
    "Notification permission is blocked. Allow notifications in your browser or OS settings.",
  ],
  pushInstallHint: [
    "在 iPhone / iPad 上，請先透過 Safari 分享選單「加入主畫面」，再從主畫面開啟即可啟用背景推播。",
    "On iPhone / iPad, add this page to your Home Screen via Safari's Share menu and open it from there to enable background push.",
  ],
  pushExpired: [
    "推播訂閱已過期，請重新開啟推播通知。",
    "Push subscription expired. Re-enable push notifications.",
  ],
  markRead: ["標記已讀", "Mark as read"],
  resizeSidebar: ["調整聊天列表寬度", "Resize chat list"],
  settingsSaveFailed: [
    "無法儲存設定；重新整理後會還原。",
    "Settings could not be saved and will reset on reload.",
  ],
  // Quick switcher, next unread and the tab title.
  switcher: ["切換聊天室", "Switch chat"],
  switcherPlaceholder: ["輸入聊天室名稱", "Type a chat name"],
  switcherResult: ["個結果", "result"],
  switcherResults: ["個結果", "results"],
  selectChat: ["選擇", "Select"],
  openChatKey: ["開啟", "Open"],
  unreadCount: ["未讀", "Unread"],
  nextUnread: ["下一個未讀", "Next unread"],
  openUnread: ["開啟未讀聊天", "Open unread chat"],
  noOtherUnread: ["沒有其他未讀聊天室", "No other unread chats"],
  titleSignin: ["需要登入", "Sign-in required"],
  titleOffline: ["離線", "Offline"],
  // Daemon status in the settings dialog.
  daemonStatus: ["狀態", "Status"],
  statusLogin: ["LINE 登入", "LINE sign-in"],
  statusLoggedIn: ["已登入", "Signed in"],
  statusLoggedOut: ["未登入", "Signed out"],
  statusLoginError: ["登入失敗", "Sign-in failed"],
  statusLoggingIn: ["登入中", "Signing in"],
  statusPush: ["推播連線", "Push connection"],
  statusPushUp: ["已連線", "Connected"],
  statusPushDown: ["已中斷", "Disconnected"],
  statusPushHalted: ["因 LINE 限制暫停", "Paused by a LINE restriction"],
  statusSince: ["自", "since"],
  statusSynced: ["上次同步", "Last sync"],
  statusFailures: ["連續同步失敗", "Sync failures in a row"],
  statusUpdated: ["狀態更新", "State updated"],
  // Debug logs & diagnostic export.
  debugLogs: ["除錯日誌", "Debug logs"],
  debugLogEnable: [
    "暫時開啟詳細除錯（30 分鐘）",
    "Enable verbose debug logs (30 min)",
  ],
  debugLogView: ["查看日誌", "View logs"],
  debugLogDownload: ["下載診斷檔", "Download diagnostics"],
  debugLogUntilHint: [
    "詳細除錯中（剩餘約 {min} 分鐘）",
    "Verbose logging active (~{min} min left)",
  ],
  debugLogPersistentHint: [
    "詳細除錯中（由環境變數啟用）",
    "Verbose logging active (via environment)",
  ],
  debugLogEnabledToast: [
    "已開啟 30 分鐘詳細除錯",
    "Verbose logging enabled for 30 min",
  ],
  debugLogDisabledToast: [
    "已恢復一般除錯等級",
    "Restored normal log level",
  ],
  debugLogEnvPinnedToast: [
    "詳細除錯由環境變數啟用，無法從設定關閉",
    "Verbose logging is pinned by environment",
  ],
  debugLogUpdateFailed: ["無法更新除錯設定", "Could not update log level"],
  debugLogEmpty: ["沒有符合條件的日誌。", "No matching log entries."],
  debugLogCount: ["顯示 {count} 筆", "{count} entries"],
  debugLogModeDebug: ["詳細除錯中", "Debug mode"],
  debugLogOfflineFallback: [
    "僅顯示瀏覽器本機暫存",
    "Browser buffer only",
  ],
  debugLogExportReady: ["已下載診斷檔", "Diagnostics downloaded"],
  debugLogOfflineExport: [
    "daemon 離線，已下載瀏覽器暫存",
    "Daemon offline; downloaded browser buffer",
  ],
  debugLogSource: ["來源", "Source"],
  debugLogSourceAll: ["全部", "All"],
  debugLogSourceDaemon: ["Daemon", "Daemon"],
  debugLogSourceWeb: ["Web", "Web"],
  debugLogMinLevel: ["等級", "Level"],
  debugLogLevelDebug: ["Debug+", "Debug+"],
  debugLogLevelInfo: ["Info+", "Info+"],
  debugLogLevelWarn: ["Warn+", "Warn+"],
  debugLogLevelError: ["Error", "Error"],
  debugLogSearchPlaceholder: [
    "篩選模組或訊息關鍵字",
    "Filter scope or message",
  ],
  debugLogLive: ["自動更新", "Auto-refresh"],
  // Message actions, voice and location.
  copy: ["複製", "Copy"],
  copied: ["已複製", "Copied"],
  copyManual: [
    "瀏覽器不允許自動複製，請手動複製以下文字。",
    "The browser blocked copying. Copy the text below by hand.",
  ],
  save: ["另存", "Save"],
  forward: ["轉傳", "Forward"],
  forwardTo: ["轉傳到", "Forward to"],
  groupTag: ["群組", "Group"],
  confirmForward: ["要把這則訊息轉傳到", "Forward this message to"],
  forwarded: ["已轉傳到", "Forwarded to"],
  forwardUncertain: [
    "尚未確認是否已轉傳到",
    "Could not confirm the forward to",
  ],
  playVoice: ["播放語音", "Play voice message"],
  voiceMessage: ["語音訊息", "Voice message"],
  location: ["位置", "Location"],
  openInMaps: ["在地圖中開啟", "Open in Maps"],
  // Full message search.
  messageSearch: ["搜尋訊息", "Search messages"],
  messageSearchPlaceholder: [
    "輸入要找的文字，按 Enter 搜尋",
    "Type text to find, then press Enter",
  ],
  messageSearchScope: [
    "只搜尋已同步到你主機的訊息。",
    "Searches only messages synced to your host.",
  ],
  messageSearchIn: ["只搜尋：", "Only in:"],
  messageSearchAll: ["搜尋全部聊天室", "Search all chats"],
  chatSearch: ["在此聊天室搜尋", "Search in this chat"],
  chatSearchShort: ["搜尋", "Search"],
  searching: ["搜尋中…", "Searching…"],
  searchResults: ["筆結果", "results"],
  searchNoResults: ["沒有找到符合的訊息。", "No cached messages match."],
  // {reason} is the daemon's or the connection's own error text.
  searchFailed: ["搜尋失敗：{reason}", "Search failed: {reason}"],
  searchPartial: [
    "搜尋逾時，只列出部分結果。",
    "The search timed out; the results are incomplete.",
  ],
  searchMore: ["載入更多結果", "Load more results"],
  searchMissing: [
    "找不到這則訊息，可能已收回或太舊。",
    "The message could not be found. It may be unsent or too old.",
  ],
  searchJumping: ["正在找這則訊息…", "Finding the message…"],
  // Account actions at the bottom of the settings dialog.
  profiles: ["多帳號", "Profiles"],
  agentConnect: ["連接 AI", "Connect an AI"],
  agentConnectNote: [
    "把複製的內容貼給你的 AI。登入後，它能讀取、傳送和刪除你的訊息。",
    "Paste the copied text to your AI. After you sign in, it can read, send and delete your messages.",
  ],
  agentConnectText: [
    `請連接我的 LINE。這是 MCP 伺服器（Streamable HTTP）：
{url}

用 OAuth 登入（授權碼流程，PKCE S256）：
用戶端編號（client ID）：{clientId}
用戶端密碼（client secret）：不需要；如果欄位必填，填 none
授權網址：{authorizeUrl}
權杖網址：{tokenUrl}
resource：{url}

請把登入頁給我，我會自己登入。不要向我要密碼。
連接好後，用 list_profiles 確認 LINE 已登入。`,
    `Please connect to my LINE. This is the MCP server (Streamable HTTP):
{url}

Sign in with OAuth (authorization code flow, PKCE S256):
Client ID: {clientId}
Client secret: not needed; if the field is required, enter none
Authorization URL: {authorizeUrl}
Token URL: {tokenUrl}
resource: {url}

Give me the sign-in page. I will sign in myself. Do not ask me for a password.
When you are connected, use list_profiles to check that LINE is signed in.`,
  ],
  agentConnectProfile: [
    '每次呼叫 LINE 工具都要帶 profile: "{profile}"。沒帶的話，會操作到另一個 LINE 帳號。',
    'Pass profile: "{profile}" in every LINE tool call. Without it, the call uses a different LINE account.',
  ],
  account: ["帳號", "Account"],
  webSignoutNote: [
    "只登出這個瀏覽器，LINE 保持登入。",
    "Signs out this browser only. LINE stays signed in.",
  ],
  lineLogoutNote: [
    "讓 daemon 登出 LINE。面板和所有瀏覽器都要重新掃描 QR code 才能使用。",
    "Signs the daemon out of LINE. The panel and every browser need a new QR code sign-in.",
  ],
  sessionExpiredNotice: [
    "網頁登入已失效。請先複製需要的草稿，再重新登入。",
    "Your web session expired. Copy any draft before signing in again.",
  ],
  signInAgain: ["重新登入", "Sign in again"],
  signInRequired: ["需要重新登入", "Sign-in required"],
};

export function isEnglish(language = "") {
  return /^en(?:-|$)/i.test(language);
}

export function createTranslator(language = "") {
  const english = isEnglish(language);
  return (key) => {
    const row = Object.hasOwn(strings, key) ? strings[key] : null;
    return (row || [key, key])[english ? 1 : 0];
  };
}

export const wireErrors = {
  SEND_FAILED: ["傳送失敗", "Send failed"],
  GROUP_KEY_UNSAFE: [
    "群組加密金鑰無法安全使用，未送出。請改用官方 LINE 確認。",
    "Not sent. The group encryption key may be incompatible. Check in the official LINE app.",
  ],
  CLIPBOARD_STAGE_EXPIRED: [
    "剪貼簿暫存已失效",
    "Clipboard staging expired",
  ],
  CLIPBOARD_NO_IMAGE: [
    "剪貼簿裡沒有圖片",
    "No image on the clipboard",
  ],
  CLIPBOARD_IMAGE_TOO_LARGE: [
    "剪貼簿的圖片太大（超過 {limit}）",
    "Clipboard image too large (over {limit})",
  ],
  CLIPBOARD_READ_FAILED: [
    "讀不到剪貼簿",
    "Couldn't read the clipboard",
  ],
  CLIPBOARD_IMAGE_UNREADABLE: [
    "剪貼簿的圖片讀不到",
    "Couldn't read the clipboard image",
  ],
  CLIPBOARD_UNSUPPORTED_TYPE: [
    "剪貼簿的圖片格式不支援: {mime}",
    "Unsupported clipboard image type: {mime}",
  ],
  WL_PASTE_NOT_FOUND: [
    "找不到 wl-paste，請 sudo pacman -S wl-clipboard",
    "wl-paste not found — sudo pacman -S wl-clipboard",
  ],
  WAYLAND_UNREACHABLE: [
    "連不上 Wayland，請 systemctl --user restart enil",
    "Can't reach Wayland — systemctl --user restart enil",
  ],
  UNSEND_OWN_ONLY: [
    "只能收回自己傳的訊息",
    "You can only unsend your own messages",
  ],
  ENCODE_ERROR: ["回覆無法編碼", "The reply couldn't be encoded"],
  IMAGE_DOWNLOAD_FAILED: ["圖片下載失敗", "Image download failed"],
  ROOM_NO_MEMBERS: [
    "多人聊天室（room）拿不到成員名單",
    "Rooms don't expose a member list",
  ],
  ROOM_NO_FILES: [
    "多人聊天室（room）暫不支援傳檔案",
    "Rooms can't take files",
  ],
  NOT_LOGGED_IN: ["尚未登入", "Not logged in"],
  FILE_NOT_FOUND: ["找不到檔案", "File not found"],
  FILE_NOT_FOUND_PATH: ["找不到檔案: {path}", "File not found: {path}"],
  NOT_REGULAR_FILE: ["不是一般檔案", "Not a regular file"],
  NOT_REGULAR_FILE_PATH: [
    "不是一般檔案: {path}",
    "Not a regular file: {path}",
  ],
  MESSAGE_NOT_FOUND: ["找不到訊息", "Message not found"],
  FILE_EXPIRED: [
    "檔案已過期（LINE 只保留 7 天）",
    "File expired (LINE keeps files for 7 days)",
  ],
  FILE_GONE: ["檔案已過期或已被刪除", "File expired or deleted"],
  FILE_DECRYPT_FAILED: ["無法解密這個檔案", "Could not decrypt this file"],
  NO_CHAT_SPECIFIED: ["沒有指定是哪一間聊天室", "No chat specified"],
  NO_REPLY_TARGET: [
    "沒有指定要回覆哪一則訊息",
    "No message specified to reply to",
  ],
  NO_CHAT_CURSOR: ["沒有這個聊天室的游標", "No cursor for this chat"],
  LOGIN_IN_PROGRESS: ["登入中，請稍候", "Logging in — hold on"],
  LOGOUT_TOKEN_KEPT: [
    "已登出，但登入資料還留在磁碟上的 storage.json",
    "Logged out, but the login token is still in storage.json on disk",
  ],
  DAEMON_STOPPING: [
    "enil 正在關閉，請稍後再試",
    "enil is shutting down — try again in a moment",
  ],
  LOGIN_EXPIRED: [
    "登入已過期，請重新掃描",
    "Login expired — scan again",
  ],
  LOGIN_STATE_CHANGED: [
    "登入狀態已變更，請再試一次",
    "Login state changed — try again",
  ],
  BAD_MESSAGE_ID: ["訊息 id 不對", "Bad message id"],
  MESSAGE_NOT_IN_CACHE: ["訊息不在快取裡", "Message not in cache"],
  MESSAGE_NOT_IN_CHAT: ["訊息不在這個聊天室", "Message not in this chat"],
  MESSAGE_ALREADY_UNSENT: ["訊息已收回", "Message already unsent"],
  STICKER_LIST_MALFORMED: ["貼圖清單格式不對", "Sticker list malformed"],
  BAD_STICKER_ID: ["貼圖編號不對", "Bad sticker id"],
  NOT_GROUP_NO_MEMBERS: [
    "這不是群組，沒有成員名單",
    "Not a group — no member list",
  ],
  CHAT_NO_MEMBERS: [
    "這個聊天室沒有成員名單",
    "This chat has no member list",
  ],
  STICKER_PACK_NOT_OWNED: [
    "這個貼圖包不在你的貼圖清單裡",
    "That pack isn't in your sticker list",
  ],
  LINE_UNREACHABLE: [
    "連不上 LINE，稍後重試",
    "Can't reach LINE — try again later",
  ],
  LINE_RESTRICTED: [
    "LINE 限制了這個帳號，已暫停連線",
    "LINE restricted this account — connection paused",
  ],
  IMAGE_TOO_LARGE: [
    "圖片太大（超過 {limit}）",
    "Image too large (over {limit})",
  ],
  VIDEO_TOO_LARGE: [
    "影片太大（超過 {limit}）",
    "Video too large (over {limit})",
  ],
  FILE_TOO_LARGE: [
    "檔案太大（超過 {limit}）",
    "File too large (over {limit})",
  ],
  MEDIA_BUSY: [
    "媒體請求過多，請稍後再試",
    "Too many media requests — try again shortly",
  ],
  COMMAND_BUSY: [
    "請求過多，請稍後再試",
    "Too many requests — try again shortly",
  ],
  CATEGORY_NOT_FOUND: ["沒有這個分類", "No such category"],
  CATEGORY_NAME_EMPTY: [
    "分類名稱不能是空的",
    "The category name can't be empty",
  ],
  CATEGORY_NAME_CONTROL_CHARS: [
    "分類名稱不能有控制字元",
    "The category name can't contain control characters",
  ],
  CATEGORY_NAME_TOO_LONG: [
    "分類名稱最多 {max} 個字",
    "A category name can have at most {max} characters",
  ],
  CATEGORY_LIMIT: ["最多 {max} 個分類", "At most {max} categories"],
  CATEGORY_RESERVED: [
    "「{name}」是保留的分區名稱",
    "“{name}” is a reserved section name",
  ],
  CATEGORY_FULL: [
    "「{name}」已經有 {max} 間聊天室",
    "“{name}” already has {max} chats",
  ],
  CATEGORY_DUPLICATE: [
    "已經有「{name}」這個分類",
    "There is already a category named “{name}”",
  ],
  CATEGORY_INDEX_INT: [
    "index 必須是整數",
    "Category index must be an integer",
  ],
  SYNC_FAILED: ["同步失敗：{detail}", "Sync failed: {detail}"],
  STICKERS_LOAD_FAILED: [
    "貼圖清單讀不到：{detail}",
    "Couldn't load stickers: {detail}",
  ],
  DELETE_NOT_SAVED: [
    "刪除紀錄寫不進磁碟，沒有刪除",
    "Not deleted: the deletion record couldn't be saved",
  ],
  DELETE_FILES_LEFT: [
    "已從清單刪除，但有些本機檔案刪不掉",
    "Removed from the list, but some local files couldn't be deleted",
  ],
  DELETE_MEDIA_LEFT: [
    "訊息已刪除，但有些本機媒體檔刪不掉",
    "Message deleted, but some of its local media files couldn't be deleted",
  ],
  UNSUPPORTED_CHAT: ["不支援的聊天室", "Unsupported chat"],
  UNSUPPORTED_REACTION: ["不支援的表情", "Unsupported reaction"],
  STICON_PACK_NOT_OWNED: [
    "你沒有這組 LINE 表情貼",
    "You don't have this LINE emoji pack",
  ],
  STICON_PACK_UNREADABLE: [
    "這組 LINE 表情貼的資料讀不到，請稍後再試",
    "Couldn't read this LINE emoji pack. Try again later.",
  ],
  STICON_REFUSED: [
    "LINE 不接受這個表情貼",
    "LINE didn't accept this emoji",
  ],
  STICONS_LOAD_FAILED: [
    "LINE 表情貼清單讀不到：{detail}",
    "Couldn't load your LINE emoji: {detail}",
  ],
  FORWARD_UNSUPPORTED: [
    "這種訊息無法轉傳",
    "This kind of message can't be forwarded",
  ],
  DOWNLOAD_FAILED: ["下載失敗", "Download failed"],
  UNKNOWN_ERROR: ["不明錯誤", "Unknown error"],
  CANCELED: ["已取消", "Canceled"],
  MESSAGE_TOO_LONG: ["訊息過長", "Message is too long"],
  DRAFT_SENDING: [
    "建議草稿正在送出中",
    "Suggested draft is already being sent",
  ],
  DRAFT_NOT_FOUND: [
    "找不到這個建議草稿",
    "Suggested draft not found",
  ],
  BAD_SINCE_SEQ: ["sinceSeq 不對", "Invalid sinceSeq"],
  BAD_KINDS: ["kinds 不對", "Invalid kinds"],
  INVALID_CURSOR: ["無效的分頁游標", "Invalid pagination cursor"],
  BAD_REQUEST: ["請求格式錯誤", "Bad request"],
  BAD_REQUEST_ID: ["請求 ID 格式錯誤", "Bad request id"],
  WEB_CLIPBOARD_FORBIDDEN: [
    "網頁版不能使用這台主機的剪貼簿",
    "Clipboard commands are disabled on the web page",
  ],
  WEB_UNSUPPORTED_CMD: [
    "網頁版不支援這個指令",
    "This command is not supported on the web page",
  ],
  WEB_UPLOAD_NOT_OWNED: [
    "只能傳送從網頁上傳的檔案",
    "Can only send files uploaded from the web page",
  ],
  WEB_UPLOAD_ALREADY_SENT: [
    "每個從網頁上傳的檔案只能傳送一次",
    "Each uploaded file can only be sent once",
  ],
  WEB_COMMAND_FAILED: ["指令處理失敗", "Command failed"],
  REMOTE_DISCONNECTED: [
    "遠端 daemon 連線中斷",
    "Remote daemon disconnected",
  ],
  REMOTE_NOT_CONNECTED: [
    "遠端 daemon 尚未連線",
    "Remote daemon not connected",
  ],
  REMOTE_QUEUE_FULL: [
    "遠端佇列已滿，請稍後再試",
    "Remote queue is full — try again shortly",
  ],
  REMOTE_RESYNCING: [
    "遠端狀態重新同步中",
    "Remote state is resyncing",
  ],
  REMOTE_BAD_RESPONSE: [
    "遠端回應格式錯誤",
    "Malformed response from remote daemon",
  ],
  REMOTE_MEDIA_FAILED: [
    "遠端媒體下載失敗",
    "Remote media download failed",
  ],
  REMOTE_UNREACHABLE: [
    "遠端 daemon 無法連線",
    "Remote daemon is unreachable",
  ],
  ACCOUNT_CHANGED: [
    "帳號已變更，請重新傳送",
    "Account changed — send again",
  ],
  UPLOAD_FILE_NOT_FOUND: [
    "找不到要傳送的檔案",
    "File to send not found",
  ],
  EMPTY_FILE: ["無法傳送空檔案", "Cannot send an empty file"],
  REMOTE_UPLOAD_BAD_RESPONSE: [
    "遠端上傳回傳異常",
    "Invalid upload response from remote daemon",
  ],
  REMOTE_UPLOAD_FAILED: [
    "遠端上傳連線失敗",
    "Upload to remote daemon failed",
  ],
  PROFILE_DEFAULT_ONLY: [
    "只有 default daemon 支援 profile 管理",
    "Profile management requires the default daemon",
  ],
  BAD_PROFILE_NAME: ["profile 名稱格式錯誤", "Invalid profile name"],
};

const wireCodeByZh = new Map(
  Object.entries(wireErrors)
    .filter(([, row]) => !row[0].includes("{"))
    .map(([code, row]) => [row[0], code]),
);

export function wireErrorFormatter(language = "") {
  const english = isEnglish(language);
  const idx = english ? 1 : 0;
  /**
   * @param {string | undefined} code
   * @param {string} [fallbackText]
   * @param {Record<string, string | number>} [params]
   */
  return (code, fallbackText = "", params) => {
    const row = typeof code === "string" && Object.hasOwn(wireErrors, code)
      ? wireErrors[code]
      : null;
    if (!row) return String(fallbackText || "");
    let text = row[idx];
    if (params && typeof params === "object") {
      text = text.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key) => {
        if (!Object.hasOwn(params, key)) return match;
        let replacement = String(params[key]);
        if (english && key === "detail") {
          const nested = wireCodeByZh.get(replacement);
          if (nested) replacement = wireErrors[nested][1];
        }
        return replacement;
      });
    }
    return text;
  };
}
