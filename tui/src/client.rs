//! 跟 omarchy-line 的 enil daemon 講話。協定見 docs/protocol.md：
//! unix socket 上一行一個 JSON，登入狀態與聊天室清單在 state.json。
//!
//! 這裡完全不碰 LINE —— 登入、E2EE、輪詢都在 daemon 那側。
//! 每個請求開一條新連線：daemon 支援並行連線，這樣就不必自己管
//! 單一連線上的請求／回應配對。

use serde_json::{json, Value};
use std::env;
use std::fmt;
use std::io::{BufRead, BufReader, ErrorKind, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// 一般指令等回覆的上限。daemon 卡住時不能讓「傳送中…」與那條執行緒永遠掛著。
const TIMEOUT: Duration = Duration::from_secs(30);
/// 傳檔、下載原檔：要上傳／下載整個檔案，給長一點。
const TRANSFER_TIMEOUT: Duration = Duration::from_secs(300);

fn is_valid_profile_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else { return false };
    (first.is_ascii_lowercase() || first.is_ascii_digit())
        && name.len() <= 32
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

pub fn resolve_state_dir(state_home: &Path, profile: Option<&str>) -> PathBuf {
    let root = state_home.join("enil");
    match profile.map(str::trim).filter(|p| !p.is_empty() && *p != "default") {
        Some(name) if is_valid_profile_name(name) => root.join("profiles").join(name),
        _ => root,
    }
}

/// $XDG_STATE_HOME（沒設就是 ~/.local/state）。
pub fn state_home() -> PathBuf {
    env::var("XDG_STATE_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(format!("{}/.local/state", env::var("HOME").unwrap_or_default())))
}

/// daemon 的 state 目錄。TUI 只讀這裡（state.json、sock），自己的檔案放在 store::dir()。
pub fn state_dir() -> PathBuf {
    let profile = env::var("ENIL_PROFILE").ok();
    resolve_state_dir(&state_home(), profile.as_deref())
}

pub fn state_path() -> PathBuf {
    state_dir().join("state.json")
}

/// 讀 state.json（登入狀態、聊天室清單、未讀數）。daemon 是整檔原子寫入，讀到的一定是完整的一份。
pub fn read_state() -> Result<Value, String> {
    let raw = std::fs::read_to_string(state_path()).map_err(|_| "讀不到 state.json（daemon 沒在跑？）".to_string())?;
    serde_json::from_str(&raw).map_err(|e| format!("state.json 格式不對：{e}"))
}

/// 一個請求沒成功。送訊息的時候兩種要分開處理：
#[derive(Debug, Clone, PartialEq)]
pub enum CallError {
    /// 確定沒做：連不上 daemon，或 daemon 回了 `ok:false`。可以放心重送。
    Refused(String),
    /// 不知道做了沒：請求寫出去之後才斷線或逾時。daemon 可能已經交給 LINE 了，
    /// 重送就可能送兩次 —— 等 history／message 事件帶回同一個 requestId 才知道。
    Unconfirmed(String),
}

impl fmt::Display for CallError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CallError::Refused(e) | CallError::Unconfirmed(e) => f.write_str(e),
        }
    }
}

/// 每次送出用一個新的 requestId（docs/protocol.md「The five send commands take an optional non-empty requestId」）。
/// 同一個行程裡靠計數器不重複，不同行程靠 pid 與時間。
pub fn new_request_id() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let ms = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis());
    format!("tui-{}-{ms}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed))
}

fn call(req: Value, timeout: Duration) -> Result<Value, CallError> {
    let mut stream = UnixStream::connect(state_dir().join("sock"))
        .map_err(|_| CallError::Refused("daemon 沒在跑（systemctl --user start enil）".into()))?;
    let mut line = req.to_string();
    line.push('\n');
    // 寫到一半斷掉也算不確定：daemon 可能已經讀到整行。
    stream.write_all(line.as_bytes()).map_err(|e| CallError::Unconfirmed(e.to_string()))?;

    // daemon 對每一條連線都會推送（新訊息、聊天室列），回覆之前可能先收到幾行推送。
    // 推送沒有 ok 欄位，跳過，等真正的回覆。逾時算整個請求的，推送不會讓它重新計時。
    let deadline = Instant::now() + timeout;
    let mut reader = BufReader::new(stream);
    let res = loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let late = || CallError::Unconfirmed(format!("daemon {} 秒沒有回應", timeout.as_secs()));
        if left.is_zero() {
            return Err(late());
        }
        reader.get_ref().set_read_timeout(Some(left)).map_err(|e| CallError::Unconfirmed(e.to_string()))?;
        let mut buf = String::new();
        match reader.read_line(&mut buf) {
            Ok(0) => return Err(CallError::Unconfirmed("daemon 沒有回應就斷線了".into())),
            Ok(_) => {}
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => return Err(late()),
            Err(e) => return Err(CallError::Unconfirmed(e.to_string())),
        }
        let Ok(v) = serde_json::from_str::<Value>(&buf) else { continue };
        if v.get("ok").is_some() {
            break v;
        }
    };
    if res.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(res.get("data").cloned().unwrap_or(Value::Null))
    } else {
        Err(CallError::Refused(res.get("error").and_then(Value::as_str).unwrap_or("未知錯誤").to_string()))
    }
}

/// 不改變 LINE 上任何東西（或重做也無妨）的指令：錯誤只需要一句話。
pub fn request(req: Value) -> Result<Value, String> {
    call(req, TIMEOUT).map_err(|e| e.to_string())
}

/// 訂閱 daemon 的推送：一條常駐連線。會一直擋到斷線才回來，重連由呼叫端決定。
///
/// 收到的推送有兩種，原樣交給 on_frame：
/// - `{"event": {seq, kind, chat, …}, "boot": …}`：事件（message、read、reaction、unsend、edit…）
/// - `{"chat": <聊天室列>, "chatsRevision": N, "boot": …}`：某一列聊天室變了
///
/// subscribe 本身的回覆（一頁舊事件）不用：漏掉的由呼叫端重讀 state.json 與歷史補上。
/// includeChats 一定要帶，不然 daemon 會把聊天室列的推送濾掉。
pub fn subscribe(on_open: impl FnOnce(), mut on_frame: impl FnMut(Value)) -> Result<(), String> {
    let mut stream = UnixStream::connect(state_dir().join("sock")).map_err(|e| e.to_string())?;
    stream
        .write_all(b"{\"cmd\":\"subscribe\",\"includeChats\":true,\"limit\":1}\n")
        .map_err(|e| e.to_string())?;
    on_open();
    for line in BufReader::new(stream).lines() {
        let line = line.map_err(|e| e.to_string())?;
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        if v.get("event").is_some_and(Value::is_object) || v.get("chat").is_some_and(Value::is_object) {
            on_frame(v);
        }
    }
    Ok(())
}

/// mark_read：順便請 daemon 標已讀（對方會看到「已讀」）。只有使用者真的在看這個聊天室時才帶，
/// 見 App::viewing_open_chat。往前翻頁時一律不動已讀。
pub fn history(chat: &str, count: u32, before: Option<&str>, mark_read: bool) -> Result<Value, String> {
    let mut req = json!({ "cmd": "history", "chat": chat, "count": count });
    match before {
        Some(id) => req["before"] = json!(id),
        None if mark_read => req["markRead"] = json!(true),
        None => {}
    }
    request(req)
}

/// 預覽：最新一頁，但不標已讀。清單上移動游標時用 —— 只是看一眼，不算讀過。
pub fn peek(chat: &str, count: u32) -> Result<Value, String> {
    request(json!({ "cmd": "history", "chat": chat, "count": count }))
}

/// 下載原檔（不是縮圖），回傳 { path }。
pub fn download(chat: &str, message_id: &str) -> Result<Value, String> {
    call(json!({ "cmd": "download", "chat": chat, "messageId": message_id }), TRANSFER_TIMEOUT).map_err(|e| e.to_string())
}

/// 圖片／影片的縮圖，回傳 { path }。history 不帶縮圖，要畫的時候才跟 daemon 要。
pub fn preview(chat: &str, message_id: &str) -> Result<Value, String> {
    request(json!({ "cmd": "preview", "chat": chat, "messageId": message_id }))
}

/// 公開網址的圖（貼圖、FLEX 的圖），daemon 抓好快取，回傳 { path }。
pub fn image(url: &str) -> Result<Value, String> {
    request(json!({ "cmd": "image", "url": url }))
}

/// 送檔案或圖片。daemon 依檔案內容決定當圖片、影片還是一般檔案送。
pub fn send_file(chat: &str, path: &str, request_id: &str) -> Result<Value, CallError> {
    call(json!({ "cmd": "sendFile", "chat": chat, "path": path, "requestId": request_id }), TRANSFER_TIMEOUT)
}

/// 剪貼簿的圖片，第一步：daemon 讀剪貼簿、存一份快照，回傳快照名（stage）。
/// 剪貼簿在 daemon 那側讀（wl-paste），TUI 不自己寫檔。沒有可送的圖時是錯誤，錯誤訊息說明原因。
pub fn probe_clipboard_image(chat: &str) -> Result<String, String> {
    let v = request(json!({ "cmd": "probeClipboardImage", "chat": chat }))?;
    v.get("stage").and_then(Value::as_str).map(str::to_string).ok_or_else(|| "daemon 沒回剪貼簿快照".into())
}

/// 第二步：送出那份快照。成功或失敗 daemon 都會刪掉快照，失敗後要重送得重新 probe。
pub fn send_clipboard_image(chat: &str, stage: &str, request_id: &str) -> Result<Value, CallError> {
    call(json!({ "cmd": "sendClipboardImage", "chat": chat, "stage": stage, "requestId": request_id }), TRANSFER_TIMEOUT)
}

/// 不送了：放掉 probe 留下的快照。
pub fn discard_clipboard_image(stage: &str) -> Result<Value, String> {
    request(json!({ "cmd": "discardClipboardImage", "stage": stage }))
}

/// mentions：[{ mid, start, end }]，start／end 是 text 的 UTF-16 索引（LINE 的算法）。
pub fn send(chat: &str, text: &str, mentions: Value, request_id: &str) -> Result<Value, CallError> {
    call(json!({ "cmd": "send", "chat": chat, "text": text, "mentions": mentions, "requestId": request_id }), TIMEOUT)
}

/// 回覆（帶引言）：跟 send 一樣，多一個 replyTo（被回覆那則的 id）。
pub fn reply(chat: &str, text: &str, reply_to: &str, mentions: Value, request_id: &str) -> Result<Value, CallError> {
    call(
        json!({ "cmd": "reply", "chat": chat, "text": text, "replyTo": reply_to, "mentions": mentions, "requestId": request_id }),
        TIMEOUT,
    )
}

/// 隱藏／取消隱藏聊天室（只存在這台電腦的 daemon 的 hidden.json，手機上不會藏起來）。
pub fn set_hidden(chat: &str, hidden: bool) -> Result<Value, String> {
    request(json!({ "cmd": if hidden { "hide" } else { "unhide" }, "chat": chat }))
}

/// 釘選／取消釘選（daemon 的 pinned.json：面板、網頁、TUI 看到的是同一份）。
pub fn set_pinned(chat: &str, pinned: bool) -> Result<Value, String> {
    request(json!({ "cmd": if pinned { "pin" } else { "unpin" }, "chat": chat }))
}

/// 把聊天室放進分類（沒有就建立），category 是 None = 不分類（daemon 的 categories.json：面板、網頁、TUI 同一份）。
pub fn set_category(chat: &str, category: Option<&str>) -> Result<Value, String> {
    set_category_call(chat, category).map_err(|e| e.to_string())
}

/// 同 set_category，但保留 Refused（daemon 確定不收）與 Unconfirmed／連不上的差別：搬家要靠它決定重不重試。
pub fn set_category_call(chat: &str, category: Option<&str>) -> Result<Value, CallError> {
    call(json!({ "cmd": "setCategory", "chat": chat, "category": category }), TIMEOUT)
}

/// daemon 現有的分類 { categories: [{ name, chats }] }，依顯示順序。
pub fn categories() -> Result<Value, String> {
    request(json!({ "cmd": "categories" }))
}

pub fn unsend(chat: &str, message_id: &str) -> Result<Value, String> {
    request(json!({ "cmd": "unsend", "chat": chat, "messageId": message_id }))
}

/// type：NICE／LOVE／FUN／AMAZING／SAD／OMG，UNDO 是收回自己的回應。
pub fn react(chat: &str, message_id: &str, kind: &str) -> Result<Value, String> {
    request(json!({ "cmd": "react", "chat": chat, "messageId": message_id, "type": kind }))
}

/// 送貼圖。只能送自己擁有的貼圖組裡的（daemon 會擋）。版本不是數字就不帶，用 daemon 清單裡的。
pub fn send_sticker(chat: &str, s: &crate::model::Sticker, request_id: &str) -> Result<Value, CallError> {
    let mut req = json!({ "cmd": "sendSticker", "chat": chat, "packageId": s.pkg, "stickerId": s.id, "requestId": request_id });
    if let Ok(v) = s.ver.parse::<u64>() {
        req["version"] = json!(v);
    }
    call(req, TIMEOUT)
}

/// 擁有的貼圖組 { packages: [{ id, name, version, stickers: [{ id, url, animated }] }] }。
pub fn stickers() -> Result<Value, String> {
    request(json!({ "cmd": "stickers" }))
}

/// 搜尋 daemon 存著的訊息（只有純文字），回傳 { results, partial, more, scanned }。
pub fn search(q: &str) -> Result<Value, String> {
    request(json!({ "cmd": "search", "q": q, "limit": 100 }))
}

pub fn members(chat: &str) -> Result<Value, String> {
    request(json!({ "cmd": "members", "chat": chat }))
}

/// 手動同步：daemon 重建推送連線、重抓聊天室清單，回傳 { chats, link, at }。
/// 它會先等進行中的那一輪跑完再跑自己的一輪，兩輪加起來可能超過一般的 30 秒，給長一點。
pub fn sync() -> Result<Value, String> {
    call(json!({ "cmd": "sync" }), TRANSFER_TIMEOUT).map_err(|e| e.to_string())
}

/// 只刪這台電腦上的一則（daemon 的本機歷史、索引、快取的媒體）。不會從 LINE 收回 —— 收回是 unsend。
pub fn delete_message(chat: &str, message_id: &str) -> Result<Value, String> {
    request(json!({ "cmd": "deleteMessage", "chat": chat, "messageId": message_id }))
}

/// 只刪這台電腦上這個聊天室的紀錄（歷史、草稿、快取的媒體），並從清單拿掉，直到有新訊息。
/// LINE 上的聊天室不受影響。
pub fn delete_chat(chat: &str) -> Result<Value, String> {
    request(json!({ "cmd": "deleteChat", "chat": chat }))
}

/// 聊天室的相簿 { albums, hasMore?, nextCursor? }。refresh 是不用 daemon 30 秒的快取。
pub fn albums_list(chat: &str, refresh: bool, cursor: Option<&str>) -> Result<Value, String> {
    let mut req = json!({ "cmd": "albumsList", "chat": chat, "refresh": refresh });
    if let Some(c) = cursor {
        req["cursor"] = json!(c);
    }
    request(req)
}

/// 一本相簿的照片 { albumId, photos, nextCursor }。
pub fn album_photos(chat: &str, album_id: &str, cursor: Option<&str>) -> Result<Value, String> {
    let mut req = json!({ "cmd": "albumPhotos", "chat": chat, "albumId": album_id });
    if let Some(c) = cursor {
        req["cursor"] = json!(c);
    }
    request(req)
}

/// 相簿裡的一張照片或影片：daemon 下載到 media/albums/，回傳 { path }。要整個檔案，給長一點。
pub fn album_photo(chat: &str, album_id: &str, oid: &str, sid: &str) -> Result<Value, String> {
    let mut req = json!({ "cmd": "albumPhoto", "chat": chat, "albumId": album_id, "oid": oid });
    if !sid.is_empty() {
        req["sid"] = json!(sid);
    }
    call(req, TRANSFER_TIMEOUT).map_err(|e| e.to_string())
}

/// 登出 LINE。daemon 清掉憑證與聊天室清單，state.json 回到 idle，面板、網頁、TUI 都要重新登入。
pub fn logout() -> Result<Value, String> {
    request(json!({ "cmd": "logout" }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_state_dir_honors_valid_profiles() {
        let base = Path::new("/state");
        assert_eq!(resolve_state_dir(base, None), Path::new("/state/enil"));
        assert_eq!(resolve_state_dir(base, Some("")), Path::new("/state/enil"));
        assert_eq!(resolve_state_dir(base, Some("default")), Path::new("/state/enil"));
        assert_eq!(resolve_state_dir(base, Some("work")), Path::new("/state/enil/profiles/work"));
        assert_eq!(resolve_state_dir(base, Some("0a_b-1")), Path::new("/state/enil/profiles/0a_b-1"));
        assert_eq!(resolve_state_dir(base, Some("../evil")), Path::new("/state/enil"));
        assert_eq!(resolve_state_dir(base, Some("BadCaps")), Path::new("/state/enil"));
    }
}
