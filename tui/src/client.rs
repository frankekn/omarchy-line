//! 跟 omarchy-line 的 enil daemon 講話。協定見 docs/protocol.md：
//! unix socket 上一行一個 JSON，登入狀態與聊天室清單在 state.json。
//!
//! 這裡完全不碰 LINE —— 登入、E2EE、輪詢都在 daemon 那側。
//! 每個請求開一條新連線：daemon 支援並行連線，這樣就不必自己管
//! 單一連線上的請求／回應配對。

use serde_json::{json, Value};
use std::env;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;

pub fn state_dir() -> PathBuf {
    let base = env::var("XDG_STATE_HOME").unwrap_or_else(|_| {
        format!("{}/.local/state", env::var("HOME").unwrap_or_default())
    });
    PathBuf::from(base).join("enil")
}

pub fn state_path() -> PathBuf {
    state_dir().join("state.json")
}

/// 讀 state.json（登入狀態、聊天室清單、未讀數）。daemon 是整檔原子寫入，讀到的一定是完整的一份。
pub fn read_state() -> Result<Value, String> {
    let raw = std::fs::read_to_string(state_path()).map_err(|_| "讀不到 state.json（daemon 沒在跑？）".to_string())?;
    serde_json::from_str(&raw).map_err(|e| format!("state.json 格式不對：{e}"))
}

pub fn request(req: Value) -> Result<Value, String> {
    let mut stream = UnixStream::connect(state_dir().join("sock"))
        .map_err(|_| "daemon 沒在跑（systemctl --user start enil）".to_string())?;
    let mut line = req.to_string();
    line.push('\n');
    stream.write_all(line.as_bytes()).map_err(|e| e.to_string())?;

    // daemon 對每一條連線都會推送（新訊息、聊天室列），回覆之前可能先收到幾行推送。
    // 推送沒有 ok 欄位，跳過，等真正的回覆。
    let mut reader = BufReader::new(stream);
    let res = loop {
        let mut buf = String::new();
        if reader.read_line(&mut buf).map_err(|e| e.to_string())? == 0 {
            return Err("daemon 沒有回應就斷線了".into());
        }
        let Ok(v) = serde_json::from_str::<Value>(&buf) else { continue };
        if v.get("ok").is_some() {
            break v;
        }
    };
    if res.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(res.get("data").cloned().unwrap_or(Value::Null))
    } else {
        Err(res
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("未知錯誤")
            .to_string())
    }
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
    request(json!({ "cmd": "download", "chat": chat, "messageId": message_id }))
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
pub fn send_file(chat: &str, path: &str) -> Result<Value, String> {
    request(json!({ "cmd": "sendFile", "chat": chat, "path": path }))
}

/// mentions：[{ mid, start, end }]，start／end 是 text 的 UTF-16 索引（LINE 的算法）。
pub fn send(chat: &str, text: &str, mentions: Value) -> Result<Value, String> {
    request(json!({ "cmd": "send", "chat": chat, "text": text, "mentions": mentions }))
}

/// 回覆（帶引言）：跟 send 一樣，多一個 replyTo（被回覆那則的 id）。
pub fn reply(chat: &str, text: &str, reply_to: &str, mentions: Value) -> Result<Value, String> {
    request(json!({ "cmd": "reply", "chat": chat, "text": text, "replyTo": reply_to, "mentions": mentions }))
}

/// 隱藏／取消隱藏聊天室（只存在這台電腦的 daemon 的 hidden.json，手機上不會藏起來）。
pub fn set_hidden(chat: &str, hidden: bool) -> Result<Value, String> {
    request(json!({ "cmd": if hidden { "hide" } else { "unhide" }, "chat": chat }))
}

pub fn unsend(chat: &str, message_id: &str) -> Result<Value, String> {
    request(json!({ "cmd": "unsend", "chat": chat, "messageId": message_id }))
}

/// type：NICE／LOVE／FUN／AMAZING／SAD／OMG，UNDO 是收回自己的回應。
pub fn react(chat: &str, message_id: &str, kind: &str) -> Result<Value, String> {
    request(json!({ "cmd": "react", "chat": chat, "messageId": message_id, "type": kind }))
}

/// 送貼圖。只能送自己擁有的貼圖組裡的（daemon 會擋）。版本不是數字就不帶，用 daemon 清單裡的。
pub fn send_sticker(chat: &str, s: &crate::model::Sticker) -> Result<Value, String> {
    let mut req = json!({ "cmd": "sendSticker", "chat": chat, "packageId": s.pkg, "stickerId": s.id });
    if let Ok(v) = s.ver.parse::<u64>() {
        req["version"] = json!(v);
    }
    request(req)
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
