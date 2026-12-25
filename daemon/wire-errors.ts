/**
 * Canonical structured wire error codes shared between the daemon, remote proxy,
 * Web adapter, and frontend clients.
 *
 * Intentionally zero-import so standalone `daemon/web/` and client tests can
 * consume it without pulling in daemon internals or vendored code.
 */

export const WIRE_ERROR_CATALOG = {
  SEND_FAILED: { zh: "傳送失敗", en: "Send failed" },
  GROUP_KEY_UNSAFE: {
    zh: "群組加密金鑰無法安全使用，未送出。請改用官方 LINE 確認。",
    en:
      "Not sent. The group encryption key may be incompatible. Check in the official LINE app.",
  },
  CLIPBOARD_STAGE_EXPIRED: {
    zh: "剪貼簿暫存已失效",
    en: "Clipboard staging expired",
  },
  CLIPBOARD_NO_IMAGE: {
    zh: "剪貼簿裡沒有圖片",
    en: "No image on the clipboard",
  },
  CLIPBOARD_IMAGE_TOO_LARGE: {
    zh: "剪貼簿的圖片太大（超過 {limit}）",
    en: "Clipboard image too large (over {limit})",
  },
  CLIPBOARD_READ_FAILED: {
    zh: "讀不到剪貼簿",
    en: "Couldn't read the clipboard",
  },
  CLIPBOARD_IMAGE_UNREADABLE: {
    zh: "剪貼簿的圖片讀不到",
    en: "Couldn't read the clipboard image",
  },
  CLIPBOARD_UNSUPPORTED_TYPE: {
    zh: "剪貼簿的圖片格式不支援: {mime}",
    en: "Unsupported clipboard image type: {mime}",
  },
  WL_PASTE_NOT_FOUND: {
    zh: "找不到 wl-paste，請 sudo pacman -S wl-clipboard",
    en: "wl-paste not found — sudo pacman -S wl-clipboard",
  },
  WAYLAND_UNREACHABLE: {
    zh: "連不上 Wayland，請 systemctl --user restart enil",
    en: "Can't reach Wayland — systemctl --user restart enil",
  },
  UNSEND_OWN_ONLY: {
    zh: "只能收回自己傳的訊息",
    en: "You can only unsend your own messages",
  },
  ENCODE_ERROR: {
    zh: "回覆無法編碼",
    en: "The reply couldn't be encoded",
  },
  IMAGE_DOWNLOAD_FAILED: {
    zh: "圖片下載失敗",
    en: "Image download failed",
  },
  ROOM_NO_MEMBERS: {
    zh: "多人聊天室（room）拿不到成員名單",
    en: "Rooms don't expose a member list",
  },
  ROOM_NO_FILES: {
    zh: "多人聊天室（room）暫不支援傳檔案",
    en: "Rooms can't take files",
  },
  NOT_LOGGED_IN: { zh: "尚未登入", en: "Not logged in" },
  FILE_NOT_FOUND: { zh: "找不到檔案", en: "File not found" },
  FILE_NOT_FOUND_PATH: {
    zh: "找不到檔案: {path}",
    en: "File not found: {path}",
  },
  NOT_REGULAR_FILE: { zh: "不是一般檔案", en: "Not a regular file" },
  NOT_REGULAR_FILE_PATH: {
    zh: "不是一般檔案: {path}",
    en: "Not a regular file: {path}",
  },
  MESSAGE_NOT_FOUND: { zh: "找不到訊息", en: "Message not found" },
  FILE_EXPIRED: {
    zh: "檔案已過期（LINE 只保留 7 天）",
    en: "File expired (LINE keeps files for 7 days)",
  },
  FILE_GONE: {
    zh: "檔案已過期或已被刪除",
    en: "File expired or deleted",
  },
  FILE_DECRYPT_FAILED: {
    zh: "無法解密這個檔案",
    en: "Could not decrypt this file",
  },
  NO_CHAT_SPECIFIED: {
    zh: "沒有指定是哪一間聊天室",
    en: "No chat specified",
  },
  NO_REPLY_TARGET: {
    zh: "沒有指定要回覆哪一則訊息",
    en: "No message specified to reply to",
  },
  NO_CHAT_CURSOR: {
    zh: "沒有這個聊天室的游標",
    en: "No cursor for this chat",
  },
  LOGIN_IN_PROGRESS: {
    zh: "登入中，請稍候",
    en: "Logging in — hold on",
  },
  LOGOUT_TOKEN_KEPT: {
    zh: "已登出，但登入資料還留在磁碟上的 storage.json",
    en: "Logged out, but the login token is still in storage.json on disk",
  },
  DAEMON_STOPPING: {
    zh: "enil 正在關閉，請稍後再試",
    en: "enil is shutting down — try again in a moment",
  },
  LOGIN_EXPIRED: {
    zh: "登入已過期，請重新掃描",
    en: "Login expired — scan again",
  },
  LOGIN_STATE_CHANGED: {
    zh: "登入狀態已變更，請再試一次",
    en: "Login state changed — try again",
  },
  BAD_MESSAGE_ID: { zh: "訊息 id 不對", en: "Bad message id" },
  MESSAGE_NOT_IN_CACHE: {
    zh: "訊息不在快取裡",
    en: "Message not in cache",
  },
  MESSAGE_NOT_IN_CHAT: {
    zh: "訊息不在這個聊天室",
    en: "Message not in this chat",
  },
  MESSAGE_ALREADY_UNSENT: {
    zh: "訊息已收回",
    en: "Message already unsent",
  },
  STICKER_LIST_MALFORMED: {
    zh: "貼圖清單格式不對",
    en: "Sticker list malformed",
  },
  BAD_STICKER_ID: { zh: "貼圖編號不對", en: "Bad sticker id" },
  NOT_GROUP_NO_MEMBERS: {
    zh: "這不是群組，沒有成員名單",
    en: "Not a group — no member list",
  },
  CHAT_NO_MEMBERS: {
    zh: "這個聊天室沒有成員名單",
    en: "This chat has no member list",
  },
  STICKER_PACK_NOT_OWNED: {
    zh: "這個貼圖包不在你的貼圖清單裡",
    en: "That pack isn't in your sticker list",
  },
  LINE_UNREACHABLE: {
    zh: "連不上 LINE，稍後重試",
    en: "Can't reach LINE — try again later",
  },
  LINE_RESTRICTED: {
    zh: "LINE 限制了這個帳號，已暫停連線",
    en: "LINE restricted this account — connection paused",
  },
  IMAGE_TOO_LARGE: {
    zh: "圖片太大（超過 {limit}）",
    en: "Image too large (over {limit})",
  },
  VIDEO_TOO_LARGE: {
    zh: "影片太大（超過 {limit}）",
    en: "Video too large (over {limit})",
  },
  FILE_TOO_LARGE: {
    zh: "檔案太大（超過 {limit}）",
    en: "File too large (over {limit})",
  },
  MEDIA_BUSY: {
    zh: "媒體請求過多，請稍後再試",
    en: "Too many media requests — try again shortly",
  },
  COMMAND_BUSY: {
    zh: "請求過多，請稍後再試",
    en: "Too many requests — try again shortly",
  },
  CATEGORY_NOT_FOUND: { zh: "沒有這個分類", en: "No such category" },
  CATEGORY_NAME_EMPTY: {
    zh: "分類名稱不能是空的",
    en: "The category name can't be empty",
  },
  CATEGORY_NAME_CONTROL_CHARS: {
    zh: "分類名稱不能有控制字元",
    en: "The category name can't contain control characters",
  },
  CATEGORY_NAME_TOO_LONG: {
    zh: "分類名稱最多 {max} 個字",
    en: "A category name can have at most {max} characters",
  },
  CATEGORY_LIMIT: {
    zh: "最多 {max} 個分類",
    en: "At most {max} categories",
  },
  CATEGORY_RESERVED: {
    zh: "「{name}」是保留的分區名稱",
    en: "“{name}” is a reserved section name",
  },
  CATEGORY_FULL: {
    zh: "「{name}」已經有 {max} 間聊天室",
    en: "“{name}” already has {max} chats",
  },
  CATEGORY_DUPLICATE: {
    zh: "已經有「{name}」這個分類",
    en: "There is already a category named “{name}”",
  },
  CATEGORY_INDEX_INT: {
    zh: "index 必須是整數",
    en: "Category index must be an integer",
  },
  SYNC_FAILED: {
    zh: "同步失敗：{detail}",
    en: "Sync failed: {detail}",
  },
  STICKERS_LOAD_FAILED: {
    zh: "貼圖清單讀不到：{detail}",
    en: "Couldn't load stickers: {detail}",
  },
  DELETE_NOT_SAVED: {
    zh: "刪除紀錄寫不進磁碟，沒有刪除",
    en: "Not deleted: the deletion record couldn't be saved",
  },
  DELETE_FILES_LEFT: {
    zh: "已從清單刪除，但有些本機檔案刪不掉",
    en: "Removed from the list, but some local files couldn't be deleted",
  },
  DELETE_MEDIA_LEFT: {
    zh: "訊息已刪除，但有些本機媒體檔刪不掉",
    en:
      "Message deleted, but some of its local media files couldn't be deleted",
  },
  UNSUPPORTED_CHAT: { zh: "不支援的聊天室", en: "Unsupported chat" },
  UNSUPPORTED_REACTION: { zh: "不支援的表情", en: "Unsupported reaction" },
  STICON_PACK_NOT_OWNED: {
    zh: "你沒有這組 LINE 表情貼",
    en: "You don't have this LINE emoji pack",
  },
  STICON_PACK_UNREADABLE: {
    zh: "這組 LINE 表情貼的資料讀不到，請稍後再試",
    en: "Couldn't read this LINE emoji pack. Try again later.",
  },
  STICON_REFUSED: {
    zh: "LINE 不接受這個表情貼",
    en: "LINE didn't accept this emoji",
  },
  STICONS_LOAD_FAILED: {
    zh: "LINE 表情貼清單讀不到：{detail}",
    en: "Couldn't load your LINE emoji: {detail}",
  },
  FORWARD_UNSUPPORTED: {
    zh: "這種訊息無法轉傳",
    en: "This kind of message can't be forwarded",
  },
  DOWNLOAD_FAILED: { zh: "下載失敗", en: "Download failed" },
  UNKNOWN_ERROR: { zh: "不明錯誤", en: "Unknown error" },
  CANCELED: { zh: "已取消", en: "Canceled" },
  MESSAGE_TOO_LONG: { zh: "訊息過長", en: "Message is too long" },
  DRAFT_SENDING: {
    zh: "建議草稿正在送出中",
    en: "Suggested draft is already being sent",
  },
  DRAFT_NOT_FOUND: {
    zh: "找不到這個建議草稿",
    en: "Suggested draft not found",
  },
  BAD_SINCE_SEQ: { zh: "sinceSeq 不對", en: "Invalid sinceSeq" },
  BAD_KINDS: { zh: "kinds 不對", en: "Invalid kinds" },
  INVALID_CURSOR: {
    zh: "無效的分頁游標",
    en: "Invalid pagination cursor",
  },
  BAD_REQUEST: { zh: "bad request", en: "Bad request" },
  BAD_REQUEST_ID: { zh: "bad request id", en: "Bad request id" },
  WEB_CLIPBOARD_FORBIDDEN: {
    zh: "網頁版不能使用這台主機的剪貼簿",
    en: "Clipboard commands are disabled on the web page",
  },
  WEB_UNSUPPORTED_CMD: {
    zh: "網頁版不支援這個指令",
    en: "This command is not supported on the web page",
  },
  WEB_UPLOAD_NOT_OWNED: {
    zh: "只能傳送從網頁上傳的檔案",
    en: "Can only send files uploaded from the web page",
  },
  WEB_UPLOAD_ALREADY_SENT: {
    zh: "每個從網頁上傳的檔案只能傳送一次",
    en: "Each uploaded file can only be sent once",
  },
  WEB_COMMAND_FAILED: { zh: "指令處理失敗", en: "Command failed" },
  REMOTE_DISCONNECTED: {
    zh: "遠端 daemon 連線中斷",
    en: "Remote daemon disconnected",
  },
  REMOTE_NOT_CONNECTED: {
    zh: "遠端 daemon 尚未連線",
    en: "Remote daemon not connected",
  },
  REMOTE_QUEUE_FULL: {
    zh: "遠端佇列已滿，請稍後再試",
    en: "Remote queue is full — try again shortly",
  },
  REMOTE_RESYNCING: {
    zh: "遠端狀態重新同步中",
    en: "Remote state is resyncing",
  },
  REMOTE_BAD_RESPONSE: {
    zh: "遠端回應格式錯誤",
    en: "Malformed response from remote daemon",
  },
  REMOTE_MEDIA_FAILED: {
    zh: "遠端媒體下載失敗",
    en: "Remote media download failed",
  },
  REMOTE_UNREACHABLE: {
    zh: "遠端 daemon 無法連線",
    en: "Remote daemon is unreachable",
  },
  ACCOUNT_CHANGED: {
    zh: "帳號已變更，請重新傳送",
    en: "Account changed — send again",
  },
  UPLOAD_FILE_NOT_FOUND: {
    zh: "找不到要傳送的檔案",
    en: "File to send not found",
  },
  EMPTY_FILE: { zh: "無法傳送空檔案", en: "Cannot send an empty file" },
  REMOTE_UPLOAD_BAD_RESPONSE: {
    zh: "遠端上傳回傳異常",
    en: "Invalid upload response from remote daemon",
  },
  REMOTE_UPLOAD_FAILED: {
    zh: "遠端上傳連線失敗",
    en: "Upload to remote daemon failed",
  },
  PROFILE_DEFAULT_ONLY: {
    zh: "只有 default daemon 支援 profile 管理",
    en: "Profile management requires the default daemon",
  },
  BAD_PROFILE_NAME: {
    zh: "profile 名稱格式錯誤",
    en: "Invalid profile name",
  },
} as const;

export type WireErrorCode = keyof typeof WIRE_ERROR_CATALOG;
export type WireErrorParams = Record<string, string | number>;

const EXACT_CODE_BY_ZH = new Map<string, WireErrorCode>(
  (Object.entries(WIRE_ERROR_CATALOG) as Array<
    [WireErrorCode, { zh: string; en: string }]
  >)
    .filter(([, entry]) => !entry.zh.includes("{"))
    .map(([code, entry]) => [entry.zh, code]),
);

const PATTERN_RULES: Array<{
  re: RegExp;
  code: WireErrorCode;
  params: (match: RegExpMatchArray) => WireErrorParams;
}> = [
  {
    re: /^同步失敗：(.*)$/s,
    code: "SYNC_FAILED",
    params: (m) => ({ detail: m[1] }),
  },
  {
    re: /^貼圖清單讀不到：(.*)$/s,
    code: "STICKERS_LOAD_FAILED",
    params: (m) => ({ detail: m[1] }),
  },
  {
    re: /^LINE 表情貼清單讀不到：(.*)$/s,
    code: "STICONS_LOAD_FAILED",
    params: (m) => ({ detail: m[1] }),
  },
  {
    re: /^剪貼簿的圖片格式不支援: (.+)$/,
    code: "CLIPBOARD_UNSUPPORTED_TYPE",
    params: (m) => ({ mime: m[1] }),
  },
  {
    re: /^剪貼簿的圖片太大（超過 (.+)）$/,
    code: "CLIPBOARD_IMAGE_TOO_LARGE",
    params: (m) => ({ limit: m[1] }),
  },
  {
    re: /^找不到檔案: (.+)$/,
    code: "FILE_NOT_FOUND_PATH",
    params: (m) => ({ path: m[1] }),
  },
  {
    re: /^不是一般檔案: (.+)$/,
    code: "NOT_REGULAR_FILE_PATH",
    params: (m) => ({ path: m[1] }),
  },
  {
    re: /^圖片太大（超過 (.+)）$/,
    code: "IMAGE_TOO_LARGE",
    params: (m) => ({ limit: m[1] }),
  },
  {
    re: /^影片太大（超過 (.+)）$/,
    code: "VIDEO_TOO_LARGE",
    params: (m) => ({ limit: m[1] }),
  },
  {
    re: /^檔案太大（超過 (.+)）$/,
    code: "FILE_TOO_LARGE",
    params: (m) => ({ limit: m[1] }),
  },
  {
    re: /^分類名稱最多 (\d+) 個字$/,
    code: "CATEGORY_NAME_TOO_LONG",
    params: (m) => ({ max: Number(m[1]) }),
  },
  {
    re: /^最多 (\d+) 個分類$/,
    code: "CATEGORY_LIMIT",
    params: (m) => ({ max: Number(m[1]) }),
  },
  {
    re: /^「(.+)」是保留的分區名稱$/,
    code: "CATEGORY_RESERVED",
    params: (m) => ({ name: m[1] }),
  },
  {
    re: /^「(.+)」已經有 (\d+) 間聊天室$/,
    code: "CATEGORY_FULL",
    params: (m) => ({ name: m[1], max: Number(m[2]) }),
  },
  {
    re: /^已經有「(.+)」這個分類$/,
    code: "CATEGORY_DUPLICATE",
    params: (m) => ({ name: m[1] }),
  },
];

export function formatWireErrorText(
  code: WireErrorCode,
  lang: "zh" | "en",
  params?: WireErrorParams,
): string {
  const entry = WIRE_ERROR_CATALOG[code];
  let out: string = entry[lang];
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (lang === "en" && key === "detail" && typeof value === "string") {
        const nested = classifyWireError(value);
        const translated = nested
          ? formatWireErrorText(nested.code, "en", nested.params)
          : value;
        out = out.replaceAll(`{${key}}`, translated);
      } else {
        out = out.replaceAll(`{${key}}`, String(value));
      }
    }
  }
  return out;
}

export function classifyWireError(
  text: string,
): { code: WireErrorCode; params?: WireErrorParams } | null {
  const exact = EXACT_CODE_BY_ZH.get(text);
  if (exact) return { code: exact };
  for (const rule of PATTERN_RULES) {
    const match = text.match(rule.re);
    if (match) return { code: rule.code, params: rule.params(match) };
  }
  return null;
}

export function wireErrorReply(
  code: WireErrorCode,
  params?: WireErrorParams,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...(extra ?? {}),
    ok: false,
    code,
    error: formatWireErrorText(code, "zh", params),
    ...(params ? { params } : {}),
  };
}

/**
 * Adds structured `code` (and `params` when parameterized) to canonical
 * `{ ok: false, error }` replies without altering existing fields or touching
 * already-coded or uncatalogued messages.
 */
export function enrichWireError<T extends Record<string, unknown>>(
  reply: T,
): T & { code?: string; params?: WireErrorParams } {
  if (
    reply.ok !== false ||
    typeof reply.error !== "string" ||
    typeof reply.code === "string"
  ) {
    return reply;
  }
  const classified = classifyWireError(reply.error);
  if (!classified) return reply;
  return {
    ...reply,
    code: classified.code,
    ...(classified.params ? { params: classified.params } : {}),
  };
}
