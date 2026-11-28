use super::PEEK_HINT;
use crate::client::CallError;
use crate::input::insert_at;
use crate::ui::fit;
use crate::{client, App, Attach, Unsent, Update};
use serde_json::Value;
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;

/// 放掉 probeClipboardImage 留下的快照（不送了、或回來時已經換了聊天室）。
pub(super) fn discard_stage(stage: String) {
    thread::spawn(move || {
        let _ = client::discard_clipboard_image(&stage);
    });
}

impl App {
    pub(crate) fn send_input(&mut self) {
        let text = self.input.trim().to_string();
        let Some(mid) = self.open.clone() else { return };
        if text.is_empty() && self.attach.is_none() {
            return;
        }
        let attach = self.attach.take();
        let input = std::mem::take(&mut self.input);
        self.caret = 0;
        let picked = std::mem::take(&mut self.pending_mentions);
        let mentions = mention_spans(&text, &picked);
        // 引言跟著文字走；只送附件時留著，等下一句。
        let reply = if text.is_empty() { None } else { self.reply_to.take() };
        self.status = "傳送中…".into();
        // 附件與文字分開送，附件先：LINE 沒有「圖片加說明」這種單一訊息。每一則各帶一個 requestId。
        // 確定沒送出的部分原封不動還回去（SendFailed）；結果不明的不還，等確認（Unconfirmed）。
        self.spawn(move || {
            let unsent = |attach: Option<Attach>| Unsent { input: input.clone(), mentions: picked.clone(), attach, reply: reply.clone() };
            if let Some(a) = &attach {
                let rid = client::new_request_id();
                let sent = match a {
                    Attach::File(path) => client::send_file(&mid, path, &rid),
                    Attach::Clipboard(stage) => client::send_clipboard_image(&mid, stage, &rid),
                };
                match sent {
                    Ok(_) => {}
                    Err(CallError::Refused(e)) => {
                        // 剪貼簿的快照 daemon 失敗時也會刪掉，還回去也送不了：要重送得再 Ctrl-V 一次。
                        let keep = matches!(a, Attach::File(_)).then(|| a.clone());
                        return Update::SendFailed { chat: mid.clone(), unsent: unsent(keep), error: e };
                    }
                    // 附件可能已經送出：不還。後面的字還沒送，還回輸入框，不要在不知道附件到了沒時接著送。
                    Err(CallError::Unconfirmed(e)) => {
                        let rest = (!text.is_empty()).then(|| unsent(None));
                        return Update::Unconfirmed { chat: mid.clone(), request_id: rid, error: e, rest };
                    }
                }
            }
            if !text.is_empty() {
                let rid = client::new_request_id();
                let sent = match &reply {
                    Some(r) => client::reply(&mid, &text, &r.id, mentions, &rid),
                    None => client::send(&mid, &text, mentions, &rid),
                };
                match sent {
                    Ok(_) => {}
                    // 附件已經送出去了，只還字。
                    Err(CallError::Refused(e)) => return Update::SendFailed { chat: mid.clone(), unsent: unsent(None), error: e },
                    Err(CallError::Unconfirmed(e)) => {
                        return Update::Unconfirmed { chat: mid.clone(), request_id: rid, error: e, rest: None };
                    }
                }
            }
            Update::Sent
        });
    }

    /// 拿掉掛著的附件。剪貼簿的圖片還要請 daemon 放掉快照。
    pub(crate) fn drop_attach(&mut self) {
        if let Some(Attach::Clipboard(stage)) = self.attach.take() {
            discard_stage(stage);
        }
    }

    /// 沒送出去的東西放回輸入框：還在同一個聊天室、而且還沒打新的字或掛新的附件才放。回傳有沒有放回去。
    pub(super) fn restore_unsent(&mut self, chat: &str, u: Unsent) -> bool {
        let untouched = self.open.as_deref() == Some(chat) && self.input.is_empty() && self.attach.is_none();
        if !untouched || (u.input.is_empty() && u.attach.is_none()) {
            return false;
        }
        self.caret = u.input.chars().count();
        self.input = u.input;
        self.pending_mentions = u.mentions;
        self.attach = u.attach;
        if u.reply.is_some() {
            self.reply_to = u.reply;
        }
        true
    }

    /// 把一個檔案掛成附件。給的可以是路徑、~ 開頭的路徑、或 file:// 網址。
    pub(crate) fn attach_file(&mut self, raw: &str) -> bool {
        let path = local_path(raw);
        if Path::new(&path).is_file() {
            self.status = "已附加，Enter 送出".into();
            self.drop_attach();
            self.attach = Some(Attach::File(path));
            true
        } else {
            self.status = format!("找不到檔案：{}", fit(raw.trim(), 50));
            false
        }
    }

    /// Ctrl-V：依序看剪貼簿裡有沒有「複製的檔案」、圖片、文字。
    pub(crate) fn paste(&mut self) {
        match clipboard() {
            Clip::File(path) => {
                self.attach_file(&path);
            }
            Clip::Image => self.probe_clipboard(),
            Clip::Text(text) => self.paste_text(&text),
            Clip::Empty => self.status = "剪貼簿是空的（或讀不到，需要 wl-paste）".into(),
        }
    }

    /// 剪貼簿裡是圖片：請 daemon 讀出來存一份快照（probeClipboardImage），回來後掛成附件，Enter 送出。
    /// TUI 不自己把圖寫進任何目錄。讀剪貼簿最久要 5 秒，在背景做；回來時已經換了聊天室就放掉快照。
    fn probe_clipboard(&mut self) {
        let Some(chat) = self.open.clone() else { return };
        self.status = "讀取剪貼簿的圖片…".into();
        self.spawn(move || {
            let result = client::probe_clipboard_image(&chat);
            Update::ClipboardStaged { chat, result }
        });
    }

    /// 貼上文字。如果整段就是一個存在的檔案路徑（把檔案拖進終端機就是貼路徑），當成附件。
    fn paste_text(&mut self, text: &str) {
        let one_line = !text.trim().contains('\n');
        if one_line && Path::new(&local_path(text)).is_file() {
            self.attach_file(text);
        } else {
            insert_at(&mut self.input, &mut self.caret, text.trim_end_matches('\n'));
        }
    }

    /// 終端機的貼上（bracketed paste）。浮層開著時貼進浮層的輸入框。
    pub(crate) fn on_paste(&mut self, text: String) {
        // 終端機貼上時常把換行送成 \r（跟按 Enter 同一個字元）。轉回來，不然送出去的
        // 訊息裡是 \r，在 LINE 上不會換行。
        let text = text.replace("\r\n", "\n").replace('\r', "\n");
        let first_line = text.lines().next().unwrap_or("").to_string();
        if let Some(p) = self.cat_prompt.as_mut() {
            p.query.push_str(first_line.trim());
            p.pick = 0;
        } else if let Some(prompt) = self.path_prompt.as_mut() {
            let joined = format!("{}{}", prompt.text, first_line.trim());
            prompt.set(joined);
        } else if let Some(ms) = self.msg_search.as_mut() {
            ms.query.push_str(&first_line);
            ms.pick = 0;
        } else if let Some(search) = self.search.as_mut() {
            search.query.push_str(&first_line);
            search.pick = 0;
        } else if self.peeking().is_some() {
            // 預覽別的聊天室時輸入框不收字（它屬於開著的那個，畫面上卻是別人）；貼上也一樣。
            self.status = PEEK_HINT.into();
        } else if self.open.is_some() {
            // 剪貼簿只有圖片時，終端機貼出來的是空的 —— 那就自己去剪貼簿拿。
            if text.trim().is_empty() { self.paste() } else { self.paste_text(&text) }
        }
    }
}

/// 依字元數截斷（不是 byte）—— 中文一個字算一個，切在 byte 邊界會 panic。
/// 送出時把挑過的 @ 換算成 LINE 要的位置（UTF-16 索引）。挑了卻在送出前刪掉的就不算；
/// 同一個人提及兩次就各算一次（依序往後找）。
pub(super) fn mention_spans(text: &str, picked: &[(String, String)]) -> Value {
    let mut from = 0;
    let mut spans = Vec::new();
    for (mid, name) in picked {
        let needle = format!("@{name}");
        let Some(at) = text[from..].find(&needle).map(|i| i + from) else { continue };
        let start = text[..at].encode_utf16().count();
        spans.push(serde_json::json!({ "mid": mid, "start": start, "end": start + needle.encode_utf16().count() }));
        from = at + needle.len();
    }
    Value::Array(spans)
}

/// 剪貼簿裡的東西。
enum Clip {
    /// 在檔案管理員裡複製的檔案（text/uri-list 的第一個）。
    File(String),
    /// 有圖片。內容由 daemon 讀（probeClipboardImage），TUI 不自己存檔。
    Image,
    Text(String),
    Empty,
}

/// 讀剪貼簿。終端機的貼上只會送文字，圖片與「複製的檔案」要自己問。
/// ponytail: 只支援 Wayland（wl-paste）。X11 要 xclip、macOS 要 pngpaste，用到再加；
/// 複製了多個檔案時只取第一個。
fn clipboard() -> Clip {
    let run = |args: &[&str]| Command::new("wl-paste").args(args).stderr(Stdio::null()).output().ok().map(|o| o.stdout);
    let types = String::from_utf8_lossy(&run(&["--list-types"]).unwrap_or_default()).into_owned();
    let has = |mime: &str| types.lines().any(|t| t == mime);

    if has("text/uri-list") {
        let list = String::from_utf8_lossy(&run(&["--type", "text/uri-list"]).unwrap_or_default()).into_owned();
        if let Some(uri) = list.lines().find(|l| l.starts_with("file://")) {
            return Clip::File(uri.trim().to_string());
        }
    }
    // daemon 認得的圖片格式（docs/architecture.md「Clipboard images send directly」）。
    if ["image/png", "image/jpeg", "image/webp", "image/gif"].into_iter().any(has) {
        return Clip::Image;
    }
    match run(&["--no-newline", "--type", "text"]) {
        Some(bytes) if !bytes.is_empty() => Clip::Text(String::from_utf8_lossy(&bytes).into_owned()),
        _ => Clip::Empty,
    }
}

/// 把使用者給的東西變成本機路徑：去掉 file://（並解開 %XX，中文檔名在 URI 裡都是編碼過的）、
/// 展開開頭的 ~。
pub(super) fn local_path(raw: &str) -> String {
    let raw = raw.trim();
    let path = match raw.strip_prefix("file://") {
        Some(rest) => percent_decode(rest),
        None => raw.to_string(),
    };
    match path.strip_prefix("~/") {
        Some(rest) => format!("{}/{rest}", std::env::var("HOME").unwrap_or_default()),
        None => path,
    }
}

pub(super) fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = bytes.get(i + 1..i + 3).and_then(|h| std::str::from_utf8(h).ok());
        match (bytes[i], hex.and_then(|h| u8::from_str_radix(h, 16).ok())) {
            (b'%', Some(byte)) => {
                out.push(byte);
                i += 3;
            }
            (b, _) => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 路徑補完：回傳（補到共同前綴之後的輸入, 候選清單）。目錄的候選帶結尾的 /。
/// 輸入裡的 ~ 原樣保留，只在查目錄時展開。
pub(crate) fn complete_path(input: &str) -> (String, Vec<String>) {
    let split = input.rfind('/').map_or(0, |i| i + 1);
    let (base, prefix) = input.split_at(split);
    let dir = if base.is_empty() { ".".to_string() } else { local_path(base) };
    let mut names: Vec<String> = std::fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            // 隱藏檔要自己打出那個點才列。
            let wanted = name.starts_with(prefix) && (prefix.starts_with('.') || !name.starts_with('.'));
            wanted.then(|| if e.path().is_dir() { name + "/" } else { name })
        })
        .collect();
    names.sort();
    let common = names.iter().skip(1).fold(names.first().cloned().unwrap_or_default(), |acc, n| {
        acc.chars().zip(n.chars()).take_while(|(a, b)| a == b).map(|(a, _)| a).collect()
    });
    let completed = if common.len() > prefix.len() { format!("{base}{common}") } else { input.to_string() };
    (completed, names)
}

pub(crate) fn human_size(bytes: u64) -> String {
    match bytes {
        b if b < 1024 => format!("{b} B"),
        b if b < 1024 * 1024 => format!("{} KB", b.div_ceil(1024)),
        b => format!("{:.1} MB", b as f64 / 1048576.0),
    }
}

/// 把檔案或網址交給系統的預設程式，回傳要顯示在狀態列的字。
/// 輸出全部丟掉：xdg-open 往終端機寫任何東西都會把畫面弄花。
pub(crate) fn system_open(target: &str) -> String {
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    match Command::new(opener)
        .arg(target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(mut child) => {
            // 收屍，不然每開一次留一個殭屍行程。
            thread::spawn(move || {
                let _ = child.wait();
            });
            format!("已開啟 {}", fit(target, 70))
        }
        Err(e) => format!("{opener} 失敗：{e}"),
    }
}
