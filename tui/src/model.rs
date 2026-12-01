//! daemon 回傳的資料形狀（docs/protocol.md 的 state.json 與 Message shape）。只取 UI 會用到的欄位。

use serde_json::Value;
use std::process::Command;
use std::sync::OnceLock;

#[derive(Clone, Debug)]
pub struct Chat {
    pub mid: String,
    pub name: String,
    pub unread: i64,
    pub last_text: String,
    /// 最後一則的發話者與時間（epoch 毫秒，沒有就是 0）。
    pub last_from: String,
    pub last_time: i64,
    /// 大頭貼的本機路徑（一對一是對方的照片，群組是群組圖）。
    pub avatar_path: Option<String>,
    /// 使用者在面板上隱藏的聊天室：清單上不畫，搜尋還找得到。
    pub hidden: bool,
    /// 靜音的聊天室：不跳通知。
    pub muted: bool,
    /// 釘選的聊天室（daemon 的 pinned.json）：排在清單最上面，未讀一直顯示在狀態列。
    pub pinned: bool,
    /// 分類（daemon 的 categories.json）：沒分類就是 None。名稱的順序在 state.json 的 `categories`。
    pub category: Option<String>,
    /// 官方帳號（LINE bot：商店、銀行等）的一對一聊天室。沒有分類、沒釘選時進「官方帳號」區。
    pub official: bool,
}

/// 訊息的圖要去哪裡拿。history 不帶縮圖，畫面要用時才在背景跟 daemon 要。
#[derive(Clone, Debug, PartialEq)]
pub enum MediaSrc {
    /// 圖片／影片的縮圖：`preview` 指令。
    Preview,
    /// 公開網址的圖（貼圖、FLEX 的第一張圖）：`image` 指令。
    Url(String),
}

#[derive(Clone, Debug)]
pub struct Msg {
    pub id: String,
    pub from_name: String,
    pub text: String,
    pub time: i64,
    pub mine: bool,
    /// 要畫的圖的本機路徑：圖片縮圖、貼圖、或 FLEX 的第一張圖。
    /// 一開始通常是 None，背景照 media_src 跟 daemon 要到之後才填上。
    pub media_path: Option<String>,
    /// 圖要去哪裡拿。None ＝ 沒有圖可畫。
    pub media_src: Option<MediaSrc>,
    /// contentType 原樣（IMAGE / STICKER / FLEX …）。
    pub kind: String,
    /// 有原檔可以跟 daemon 要（圖片／影片／語音／檔案）。
    pub has_media: bool,
    /// 這則可以開的網址：文字裡的第一個網址。
    pub link: Option<String>,
    /// 發話者的 mid。大頭貼依它快取。
    pub from: String,
    /// 發話者大頭貼的本機路徑（daemon 已經快取好才有）。
    pub avatar_path: Option<String>,
    /// 自己發的有幾個人讀了。
    pub read_count: i64,
    /// 表情回應的種類（NICE、LOVE…），一人一筆。
    pub reactions: Vec<String>,
    /// @ 了誰（mid；"all" 是 @所有人）。
    pub mentions: Vec<String>,
    /// 貼圖訊息的貼圖 id（從 stickerUrl 取出）。訊息不帶貼圖組，
    /// 要送一張一樣的得去擁有的貼圖組裡找。
    pub sticker_id: Option<String>,
    /// 這則是回覆哪一則（daemon 的 replyTo）。收回的與系統事件不畫引言，跟面板一樣。
    pub reply: Option<Reply>,
    /// 送出時帶的 requestId（LINE 有保留下來才有）。送出結果不明時靠它對回來。
    pub request_id: Option<String>,
}

/// 引言：回覆的是哪一則（id）、畫在上面的那一行字。
#[derive(Clone, Debug, PartialEq)]
pub struct Reply {
    pub id: String,
    pub quote: String,
}

/// 引言那一行，跟面板的 quoteText()（EventLog.js）一樣：「名字：內文」壓成一行。
/// daemon 查不到原文時 replyTo 只有 id，內文就退成「訊息」——「某某：」後面一片空白像壞掉。
pub fn quote_text(from_name: &str, text: &str) -> String {
    let body = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let body = if body.is_empty() { "訊息".to_string() } else { body };
    if from_name.is_empty() { body } else { format!("{from_name}：{body}") }
}

fn is_system_event(kind: &str) -> bool {
    kind == "CHATEVENT" || kind == "POSTNOTIFICATION"
}

/// 未讀分隔線畫在哪一則之上，跟面板的 firstUnreadIndex()（EventLog.js）一樣：daemon 只給得到
/// 「這間還有幾則未讀」，所以從最後一則往回數，只算別人說的（自己送的、系統事件都不進未讀數）。
/// 數不滿就是 None —— 這一頁還沒讀到那麼舊的地方，寧可不畫也不要畫在錯的位置。
pub fn first_unread_index(msgs: &[Msg], unread: i64) -> Option<usize> {
    let mut left = unread;
    if left <= 0 {
        return None;
    }
    for (i, m) in msgs.iter().enumerate().rev() {
        if m.mine || is_system_event(&m.kind) {
            continue;
        }
        left -= 1;
        if left == 0 {
            return Some(i);
        }
    }
    None
}

#[derive(Clone, Debug, PartialEq)]
pub struct Sticker {
    pub id: String,
    pub pkg: String,
    pub ver: String,
}

/// 表情回應的種類 → 畫面上的符號。
pub fn reaction_glyph(kind: &str) -> &'static str {
    match kind {
        "NICE" => "👍",
        "LOVE" => "❤️",
        "FUN" => "😆",
        "AMAZING" => "😲",
        "SAD" => "😢",
        "OMG" => "😱",
        _ => "✨", // LINE 的自訂／付費回應
    }
}

/// 一則訊息的表情統計，例如「👍 2  ❤️ 1」，出現多的在前。
pub fn reaction_summary(kinds: &[String]) -> String {
    let mut counts: Vec<(&str, usize)> = Vec::new();
    for k in kinds.iter().filter(|k| k.as_str() != "UNDO") {
        match counts.iter_mut().find(|(g, _)| *g == reaction_glyph(k)) {
            Some(c) => c.1 += 1,
            None => counts.push((reaction_glyph(k), 1)),
        }
    }
    counts.sort_by_key(|c| std::cmp::Reverse(c.1));
    counts.iter().map(|(g, n)| if *n > 1 { format!("{g} {n}") } else { g.to_string() }).collect::<Vec<_>>().join("  ")
}

impl Msg {
    pub fn openable(&self) -> bool {
        self.has_media || self.link.is_some()
    }

    /// 貼圖的圖檔網址。動態貼圖的每一格依它快取。
    pub fn sticker_url(&self) -> Option<&str> {
        match (&self.media_src, self.kind.as_str()) {
            (Some(MediaSrc::Url(u)), "STICKER") => Some(u),
            _ => None,
        }
    }
}

fn s(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

/// reactions 是 [{ type, count, mine }]：攤開成一人一筆。
fn reaction_kinds(v: &Value) -> Vec<String> {
    v.get("reactions")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .flat_map(|x| std::iter::repeat_n(s(x, "type"), n(x, "count").max(1) as usize))
                .collect()
        })
        .unwrap_or_default()
}

fn n(v: &Value, k: &str) -> i64 {
    v.get(k).and_then(Value::as_i64).unwrap_or(0)
}

fn flag(v: &Value, k: &str) -> bool {
    v.get(k).and_then(Value::as_bool) == Some(true)
}

/// state.json 頂層的 `categories`：分類名稱，依 daemon 的顯示順序（沒有分類時整個欄位不存在）。
pub fn parse_categories(v: &Value) -> Vec<String> {
    v.as_array().map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect()).unwrap_or_default()
}

pub fn parse_chats(v: &Value) -> Vec<Chat> {
    v.as_array()
        .map(|arr| {
            arr.iter()
                .map(|c| Chat {
                    mid: s(c, "mid"),
                    name: {
                        let name = s(c, "name");
                        if name.is_empty() { s(c, "mid") } else { name }
                    },
                    unread: n(c, "unread"),
                    last_text: s(c, "lastText").replace('\n', " "),
                    last_from: s(c, "lastFrom"),
                    last_time: n(c, "lastTime"),
                    avatar_path: Some(s(c, "avatarPath")).filter(|p| !p.is_empty()),
                    hidden: flag(c, "hidden"),
                    muted: flag(c, "muted"),
                    pinned: flag(c, "pinned"),
                    category: Some(s(c, "category")).filter(|c| !c.is_empty()),
                    official: flag(c, "official"),
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 聊天室相簿（albumsList 的一筆）。
#[derive(Clone, Debug, PartialEq)]
pub struct Album {
    pub id: String,
    /// 沒有標題時是 albumId（跟網頁一樣）。
    pub title: String,
    pub count: i64,
    /// 最後更新的時間（沒有就是建立的時間），epoch 毫秒。
    pub time: i64,
}

/// 相簿裡的一張照片或影片（albumPhotos 的一筆）。
#[derive(Clone, Debug, PartialEq)]
pub struct AlbumPhoto {
    pub oid: String,
    /// albumPhoto 要帶回去的 sid（"a" 照片、"v" 影片）。
    pub sid: String,
    pub video: bool,
    pub shot_time: i64,
    pub owner: String,
    /// daemon 已經快取好的檔案：有的話不必再要 albumPhoto。
    pub local_path: Option<String>,
}

/// 下一頁的游標：只認非空字串（null、空字串都是沒有下一頁）。
fn next_cursor(v: &Value) -> Option<String> {
    v.get("nextCursor").and_then(Value::as_str).filter(|c| !c.is_empty()).map(String::from)
}

/// albumsList 的回覆 → （相簿, 下一頁的游標）。跟網頁一樣，hasMore 是 true 才算有下一頁。
pub fn parse_albums(v: &Value) -> (Vec<Album>, Option<String>) {
    let albums = v
        .get("albums")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter(|x| !s(x, "albumId").is_empty())
                .map(|x| {
                    let (id, title) = (s(x, "albumId"), s(x, "title"));
                    Album {
                        title: if title.is_empty() { id.clone() } else { title },
                        id,
                        count: n(x, "photoCount"),
                        time: match n(x, "updateTime") {
                            0 => n(x, "createTime"),
                            t => t,
                        },
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    (albums, if flag(v, "hasMore") { next_cursor(v) } else { None })
}

/// albumPhotos 的回覆 → （照片, 下一頁的游標）。
pub fn parse_album_photos(v: &Value) -> (Vec<AlbumPhoto>, Option<String>) {
    let photos = v
        .get("photos")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter(|x| !s(x, "oid").is_empty())
                .map(|x| AlbumPhoto {
                    oid: s(x, "oid"),
                    sid: s(x, "sid"),
                    video: flag(x, "isVideo"),
                    shot_time: n(x, "shotTime"),
                    owner: s(x, "ownerName"),
                    local_path: Some(s(x, "localPath")).filter(|p| !p.is_empty()),
                })
                .collect()
        })
        .unwrap_or_default();
    (photos, next_cursor(v))
}

/// 相簿的下一頁併進已有的：同一本換成新的，整份照最近更新的在前排（跟網頁一樣）。
pub fn merge_albums(have: &mut Vec<Album>, more: Vec<Album>) {
    for a in more {
        match have.iter_mut().find(|h| h.id == a.id) {
            Some(h) => *h = a,
            None => have.push(a),
        }
    }
    have.sort_by_key(|a| std::cmp::Reverse(a.time)); // 穩定排序：一樣新的維持原本的順序
}

pub fn parse_msgs(v: &Value, me: &str) -> Vec<Msg> {
    v.as_array()
        .map(|arr| {
            arr.iter()
                .map(|m| {
                    let kind = s(m, "contentType");
                    // mediaPath 只有 daemon 剛好已經快取好縮圖時才有；其餘照 media_src 之後再要。
                    let media_path = Some(s(m, "mediaPath")).filter(|p| !p.is_empty());
                    let sticker_url = s(m, "stickerUrl");
                    let flex_image = m
                        .get("flexImages")
                        .and_then(|l| l.get(0))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    // 跟面板同一個條件：圖片，或 daemon 說有獨立縮圖的影片；收回、過期的不要。
                    let thumb = kind == "IMAGE" || (kind == "VIDEO" && flag(m, "previewable"));
                    let media_src = match kind.as_str() {
                        _ if media_path.is_some() => None,
                        "STICKER" if !sticker_url.is_empty() => Some(MediaSrc::Url(sticker_url.clone())),
                        "FLEX" if !flex_image.is_empty() => Some(MediaSrc::Url(flex_image)),
                        _ if thumb && s(m, "mediaState") == "ok" => Some(MediaSrc::Preview),
                        _ => None,
                    };
                    let text = body(m, media_path.is_some());
                    let link = first_url(&s(m, "text")).filter(|u| is_web_url(u));
                    Msg {
                        id: s(m, "id"),
                        from_name: s(m, "fromName"),
                        text,
                        time: n(m, "time"),
                        mine: s(m, "from") == me,
                        media_path,
                        media_src,
                        // 收回的訊息 contentType 還留著原本的，畫面靠 UNSENT 認。
                        kind: if flag(m, "unsent") { "UNSENT".into() } else { kind },
                        has_media: flag(m, "hasMedia"),
                        link,
                        from: s(m, "from"),
                        avatar_path: Some(s(m, "fromAvatar")).filter(|p| !p.is_empty()),
                        read_count: m.get("readBy").map_or(0, |r| n(r, "count")),
                        reactions: reaction_kinds(m),
                        mentions: m
                            .get("mentions")
                            .and_then(Value::as_array)
                            .map(|a| {
                                a.iter()
                                    .map(|x| if flag(x, "all") { "all".to_string() } else { s(x, "mid") })
                                    .filter(|x| !x.is_empty())
                                    .collect()
                            })
                            .unwrap_or_default(),
                        sticker_id: sticker_url
                            .split("/sticker/")
                            .nth(1)
                            .and_then(|rest| rest.split('/').next())
                            .filter(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_digit()))
                            .map(String::from),
                        reply: m
                            .get("replyTo")
                            .filter(|_| !flag(m, "unsent") && !is_system_event(&s(m, "contentType")))
                            .map(|r| Reply { id: s(r, "id"), quote: quote_text(&s(r, "fromName"), &s(r, "text")) })
                            .filter(|r| !r.id.is_empty()),
                        request_id: Some(s(m, "requestId")).filter(|r| !r.is_empty()),
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 訊息本文。有文字就是文字；沒有的依型別給一個讀得懂的標示。
/// has_image 為真時圖片與貼圖不需要文字 —— 圖本身就是內容。
fn body(m: &Value, has_image: bool) -> String {
    let text = s(m, "text");
    let alt = s(m, "altText");
    let kind = s(m, "contentType");
    match kind.as_str() {
        // 系統事件的 text 常常就是事件名本身（"CHATEVENT"），照印就是英文代碼。
        "CHATEVENT" | "POSTNOTIFICATION" => system_text(m, &kind, text),
        // 通話紀錄的 text 是 daemon 依 metadata 寫好的（未接來電、語音通話 3:25…）。
        _ if !text.is_empty() => text,
        "CALL" => "[通話]".into(),
        // 解密失敗只對「本來該有文字」的訊息有意義；E2EE 的圖片與檔案本來就沒有 text。
        "NONE" if m.get("decryptFailed").and_then(Value::as_bool) == Some(true) => {
            "[E2EE 解密失敗]".into()
        }
        "FLEX" if !alt.is_empty() => alt,
        "FLEX" => "[FLEX]".into(),
        "IMAGE" if has_image => String::new(),
        "STICKER" if has_image => String::new(),
        "IMAGE" => "[圖片]".into(),
        "STICKER" => "[貼圖]".into(),
        "VIDEO" => format!("[影片]{}", size_suffix(m)),
        // 語音的大小沒什麼意義，長度才是。
        "AUDIO" => format!("[語音]{}", length(m)),
        "FILE" => {
            let name = s(m, "fileName");
            format!("[檔案] {}{}", if name.is_empty() { "未命名" } else { &name }, size_suffix(m))
        }
        _ if !alt.is_empty() => alt,
        _ => format!("[{kind}]"),
    }
}

/// 系統事件（CHATEVENT／POSTNOTIFICATION）的一行字，跟面板的 systemEventText()（EventLog.js）同樣的規則：
/// daemon 解出的公告、相簿、記事本用結構化欄位寫；其餘 text 是人話才用，空的或就是事件名就給標籤。
fn system_text(m: &Value, kind: &str, text: String) -> String {
    let live = !flag(m, "unsent") && !flag(m, "decryptFailed");
    let field = |k: &str| m.get(k).filter(|_| live);
    if let Some(e) = field("chatEvent").filter(|e| kind == "CHATEVENT" && s(e, "kind") == "announcement") {
        let actor = s(e, "actor");
        return format!("{}設定了公告", if actor.is_empty() { "成員" } else { &actor });
    }
    if let Some(p) = field("postEvent").filter(|_| kind == "POSTNOTIFICATION") {
        match s(p, "kind").as_str() {
            "album" => {
                let (album, count) = (s(p, "album"), n(p, "count"));
                return match count {
                    1 => format!("新增了 1 個項目到相簿「{album}」"),
                    c if c > 0 => format!("新增了 {c} 個項目到相簿「{album}」"),
                    _ => format!("更新了相簿「{album}」"),
                };
            }
            "note" => {
                let t = s(p, "text");
                return if t.is_empty() { "發佈了記事本貼文".into() } else { format!("記事本：{t}") };
            }
            _ => {}
        }
    }
    if text.is_empty() || text.to_uppercase() == kind {
        return if kind == "POSTNOTIFICATION" { "[貼文通知]".into() } else { "[系統事件]".into() };
    }
    text
}

/// 語音長度，例如 " 0:12"。沒有就是空字串。
fn length(m: &Value) -> String {
    match n(m, "audioMs") / 1000 {
        s if s <= 0 => String::new(),
        s => format!(" {}:{:02}", s / 60, s % 60),
    }
}

fn size_suffix(m: &Value) -> String {
    match n(m, "fileSize") {
        b if b <= 0 => String::new(),
        b if b < 1024 * 1024 => format!("（{} KB）", (b + 1023) / 1024),
        b => format!("（{:.1} MB）", b as f64 / 1048576.0),
    }
}

fn first_url(text: &str) -> Option<String> {
    let start = text.find("https://").or_else(|| text.find("http://"))?;
    Some(text[start..].split_whitespace().next()?.to_string())
}

/// 只開 http(s)。連結是對方給的，file:// 或自訂 scheme 交給 xdg-open 等於讓對方
/// 挑一個本機程式來執行。
fn is_web_url(u: &str) -> bool {
    u.starts_with("https://") || u.starts_with("http://")
}

pub fn parse_tz_offset(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() != 5 {
        return None;
    }
    let sign = match s.as_bytes()[0] {
        b'+' => 1_i64,
        b'-' => -1_i64,
        _ => return None,
    };
    let hours: i64 = s[1..3].parse().ok()?;
    let mins: i64 = s[3..5].parse().ok()?;
    if hours > 23 || mins > 59 {
        return None;
    }
    Some(sign * (hours * 3600 + mins * 60))
}

fn local_tz_offset_secs() -> i64 {
    static OFFSET: OnceLock<i64> = OnceLock::new();
    *OFFSET.get_or_init(|| {
        Command::new("date")
            .arg("+%z")
            .output()
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| String::from_utf8(o.stdout).ok())
            .and_then(|s| parse_tz_offset(&s))
            .unwrap_or(0)
    })
}

pub fn clock_with_offset(ms: i64, offset_secs: i64) -> String {
    let secs = ms.div_euclid(1000) + offset_secs;
    let mins = secs.div_euclid(60).rem_euclid(60);
    let hours = secs.div_euclid(3600).rem_euclid(24);
    format!("{hours:02}:{mins:02}")
}

pub fn day_index_with_offset(ms: i64, offset_secs: i64) -> i64 {
    (ms.div_euclid(1000) + offset_secs).div_euclid(86_400)
}

/// epoch 毫秒 → 本地 HH:MM。避免為了這個拉進 chrono。
pub fn clock(ms: i64) -> String {
    clock_with_offset(ms, local_tz_offset_secs())
}

/// 本地日的序號。只用來判斷「跨日了沒」。
pub fn day_index(ms: i64) -> i64 {
    day_index_with_offset(ms, local_tz_offset_secs())
}

/// 日期分隔線用的：MM/DD 加星期。1970-01-01 是星期四。
pub fn day_label_long(ms: i64) -> String {
    const WEEK: [&str; 7] = ["四", "五", "六", "日", "一", "二", "三"];
    format!("{} 週{}", day_label(ms), WEEK[day_index(ms).rem_euclid(7) as usize])
}

/// 日序號 → MM/DD。只顯示 HH:MM 的話，昨天 19:30 排在今天 15:01 前面會看起來像亂序。
pub fn day_label(ms: i64) -> String {
    let days = day_index(ms);
    // 1970-01-01 起算的民用曆換算，避免拉進日期函式庫。
    let (mut y, mut d) = (1970_i64, days);
    loop {
        let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
        let len = if leap { 366 } else { 365 };
        if d < len { break; }
        d -= len;
        y += 1;
    }
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let months = [31, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    let mut mo = 0;
    while mo < 12 && d >= months[mo] {
        d -= months[mo];
        mo += 1;
    }
    format!("{:02}/{:02}", mo + 1, d + 1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn one(v: Value) -> Msg {
        parse_msgs(&json!([v]), "uME").pop().unwrap()
    }

    #[test]
    fn albums_and_their_pages() {
        // 沒標題用 albumId；沒有 updateTime 用 createTime；沒有 albumId 的不收。
        let (albums, more) = parse_albums(&json!({
            "albums": [
                {"albumId": "1", "title": "出遊", "photoCount": 3, "createTime": 10, "updateTime": 50},
                {"albumId": "2", "createTime": 40},
                {"title": "壞的"},
            ],
            "hasMore": true, "nextCursor": "c1",
        }));
        assert_eq!(albums.iter().map(|a| (a.id.as_str(), a.title.as_str(), a.time)).collect::<Vec<_>>(), [("1", "出遊", 50), ("2", "2", 40)]);
        assert_eq!(more.as_deref(), Some("c1"));
        // hasMore 不是 true、或游標是空的：沒有下一頁。
        assert_eq!(parse_albums(&json!({"albums": [], "nextCursor": "c1"})).1, None);
        assert_eq!(parse_albums(&json!({"albums": [], "hasMore": true, "nextCursor": ""})).1, None);

        // 下一頁：同一本換成新的，整份照最近更新的在前。
        let mut have = albums;
        let (next, _) = parse_albums(&json!({"albums": [
            {"albumId": "3", "title": "聚餐", "updateTime": 45},
            {"albumId": "1", "title": "出遊（改名）", "updateTime": 60},
        ]}));
        merge_albums(&mut have, next);
        assert_eq!(have.iter().map(|a| a.title.as_str()).collect::<Vec<_>>(), ["出遊（改名）", "聚餐", "2"]);

        // 照片：nextCursor 是 null 就是最後一頁；localPath 有才帶。
        let (photos, more) = parse_album_photos(&json!({
            "albumId": "1",
            "photos": [
                {"oid": "o1", "sid": "a", "isVideo": false, "shotTime": 5, "localPath": "/m/o1"},
                {"oid": "o2", "sid": "v", "isVideo": true, "ownerName": "小安"},
                {"sid": "a"},
            ],
            "nextCursor": null,
        }));
        assert_eq!(photos.len(), 2);
        assert_eq!(photos[0].local_path.as_deref(), Some("/m/o1"));
        assert!(photos[1].video && photos[1].owner == "小安" && photos[1].local_path.is_none());
        assert_eq!(more, None);
        assert_eq!(parse_album_photos(&json!({"photos": [], "nextCursor": "p2"})).1.as_deref(), Some("p2"));
    }

    #[test]
    fn chat_official_flag() {
        let rows = parse_chats(&json!([{"mid":"uBot","official":true},{"mid":"uFriend"}]));
        assert!(rows[0].official);
        assert!(!rows[1].official);
    }

    #[test]
    fn body_per_type() {
        assert_eq!(one(json!({"contentType":"NONE","text":"嗨"})).text, "嗨");
        assert_eq!(one(json!({"contentType":"NONE","text":"","decryptFailed":true})).text, "[E2EE 解密失敗]");
        // 有圖就不需要文字；還沒拿到圖先放標示，縮圖照 media_src 再要。
        assert_eq!(one(json!({"contentType":"IMAGE","hasMedia":true,"mediaPath":"/a.jpg"})).text, "");
        let img = one(json!({"contentType":"IMAGE","hasMedia":true,"mediaState":"ok"}));
        assert_eq!((img.text.as_str(), img.media_src), ("[圖片]", Some(MediaSrc::Preview)));
        // 過期的、沒有獨立縮圖的影片：不要縮圖。
        assert_eq!(one(json!({"contentType":"IMAGE","hasMedia":false,"mediaState":"expired"})).media_src, None);
        assert_eq!(one(json!({"contentType":"VIDEO","hasMedia":true,"mediaState":"ok"})).media_src, None);
        assert_eq!(one(json!({"contentType":"VIDEO","hasMedia":true,"mediaState":"ok","previewable":true})).media_src, Some(MediaSrc::Preview));
        let url = "https://stickershop.line-scdn.net/stickershop/v1/sticker/52002734/android/sticker_animation.png";
        let stk = one(json!({"contentType":"STICKER","stickerUrl":url}));
        assert_eq!((stk.text.as_str(), stk.sticker_url(), stk.sticker_id.as_deref()), ("[貼圖]", Some(url), Some("52002734")));
        assert!(!stk.openable());
        // E2EE 的檔案 decryptFailed 可能是 true，但那不該蓋掉檔名。
        let f = one(json!({"contentType":"FILE","hasMedia":true,"decryptFailed":true,"fileName":"報價.pdf","fileSize":347566}));
        assert_eq!(f.text, "[檔案] 報價.pdf（340 KB）");
        assert!(f.openable());
        assert_eq!(one(json!({"contentType":"VIDEO","hasMedia":true,"fileSize":3145728})).text, "[影片]（3.0 MB）");
        assert_eq!(one(json!({"contentType":"AUDIO","hasMedia":true,"fileSize":9000,"audioMs":72500})).text, "[語音] 1:12");
        assert_eq!(one(json!({"contentType":"CALL","text":"語音通話 3:25"})).text, "語音通話 3:25");
        assert_eq!(one(json!({"contentType":"CALL","text":""})).text, "[通話]");
        // 收回的：daemon 給的文字照用，畫面靠 UNSENT 調暗。
        let gone = one(json!({"contentType":"IMAGE","unsent":true,"text":"已收回訊息","mediaState":"unsent"}));
        assert_eq!((gone.kind.as_str(), gone.text.as_str(), gone.media_src), ("UNSENT", "已收回訊息", None));
        assert_eq!(one(json!({"contentType":"RICH","altText":"優惠"})).text, "優惠");
        assert_eq!(one(json!({"contentType":"LOCATION"})).text, "[LOCATION]");
    }

    #[test]
    fn reply_quotes() {
        let r = one(json!({"contentType":"NONE","text":"好","replyTo":{"id":"m1","fromName":"小安","text":"明天\n七點  見"}}));
        assert_eq!(r.reply, Some(Reply { id: "m1".into(), quote: "小安：明天 七點 見".into() }));
        // daemon 查不到原文：只有 id，退成「訊息」。
        assert_eq!(one(json!({"contentType":"NONE","text":"x","replyTo":{"id":"m2"}})).reply.unwrap().quote, "訊息");
        assert_eq!(quote_text("小安", ""), "小安：訊息");
        // 收回的、系統事件、沒有 id 的：不畫引言。
        assert_eq!(one(json!({"contentType":"NONE","unsent":true,"text":"已收回訊息","replyTo":{"id":"m1"}})).reply, None);
        assert_eq!(one(json!({"contentType":"CHATEVENT","replyTo":{"id":"m1"}})).reply, None);
        assert_eq!(one(json!({"contentType":"NONE","text":"x","replyTo":{}})).reply, None);
    }

    #[test]
    fn unread_divider_position() {
        // 從最後往回數別人的訊息：自己的與系統事件不算。
        let msgs = parse_msgs(&json!([
            {"id":"a","from":"u1","contentType":"NONE","text":"1"},
            {"id":"b","from":"u2","contentType":"NONE","text":"2"},
            {"id":"c","from":"uME","contentType":"NONE","text":"我"},
            {"id":"d","from":"u1","contentType":"CHATEVENT","text":""},
            {"id":"e","from":"u1","contentType":"NONE","text":"3"}
        ]), "uME");
        assert_eq!(first_unread_index(&msgs, 1), Some(4));
        assert_eq!(first_unread_index(&msgs, 2), Some(1));
        assert_eq!(first_unread_index(&msgs, 3), Some(0));
        // 這一頁數不滿：不畫。沒有未讀：不畫。
        assert_eq!(first_unread_index(&msgs, 4), None);
        assert_eq!(first_unread_index(&msgs, 0), None);
    }

    #[test]
    fn system_events() {
        // 事件名本身或空的：標籤，不印英文代碼。
        assert_eq!(one(json!({"contentType":"CHATEVENT","text":"CHATEVENT"})).text, "[系統事件]");
        assert_eq!(one(json!({"contentType":"CHATEVENT","text":"chatevent"})).text, "[系統事件]");
        assert_eq!(one(json!({"contentType":"POSTNOTIFICATION","text":""})).text, "[貼文通知]");
        // 人話照用。
        assert_eq!(one(json!({"contentType":"CHATEVENT","text":"小安加入了群組"})).text, "小安加入了群組");
        // daemon 解出的結構化欄位。
        let ann = json!({"contentType":"CHATEVENT","text":"x","chatEvent":{"kind":"announcement","actor":"小安"}});
        assert_eq!(one(ann).text, "小安設定了公告");
        assert_eq!(one(json!({"contentType":"CHATEVENT","chatEvent":{"kind":"announcement","actor":""}})).text, "成員設定了公告");
        let album = |count| json!({"contentType":"POSTNOTIFICATION","postEvent":{"kind":"album","album":"爬山","count":count}});
        assert_eq!(one(album(1)).text, "新增了 1 個項目到相簿「爬山」");
        assert_eq!(one(album(3)).text, "新增了 3 個項目到相簿「爬山」");
        assert_eq!(one(album(0)).text, "更新了相簿「爬山」");
        assert_eq!(one(json!({"contentType":"POSTNOTIFICATION","postEvent":{"kind":"note","text":"集合地點"}})).text, "記事本：集合地點");
        assert_eq!(one(json!({"contentType":"POSTNOTIFICATION","postEvent":{"kind":"note","text":""}})).text, "發佈了記事本貼文");
        // 收回的不用結構化欄位。
        let gone = json!({"contentType":"POSTNOTIFICATION","unsent":true,"text":"已收回訊息","postEvent":{"kind":"note","text":"x"}});
        assert_eq!(one(gone).text, "已收回訊息");
    }

    #[test]
    fn reactions_and_reads() {
        let m = one(json!({"contentType":"NONE","text":"x","from":"uME","readBy":{"count":3,"all":false},
            "reactions":[{"type":"NICE","count":2,"mine":false},{"type":"LOVE","count":1,"mine":true},{"type":"X","count":1}],
            "mentions":[{"start":0,"end":1,"name":"我","mid":"uME"},{"start":0,"end":1,"name":"全部","all":true}]}));
        assert_eq!(m.read_count, 3);
        assert_eq!(reaction_summary(&m.reactions), "👍 2  ❤️  ✨");
        assert_eq!(m.mentions, ["uME", "all"]);
        assert_eq!(reaction_summary(&[]), "");
        assert_eq!(reaction_summary(&["UNDO".into()]), ""); // 收回的回應不算
    }

    #[test]
    fn flex_and_links() {
        let m = one(json!({"contentType":"FLEX","altText":"商品 NT$990","flexImages":["https://example.com/a.png"]}));
        assert_eq!(m.text, "商品 NT$990");
        assert_eq!(m.media_src, Some(MediaSrc::Url("https://example.com/a.png".into())));
        assert_eq!(one(json!({"contentType":"FLEX"})).text, "[FLEX]");
        // 文字裡的網址，前面黏著中文也要找得到。
        let t = one(json!({"contentType":"NONE","text":"看這個https://example.com/x 很棒"}));
        assert_eq!(t.link.as_deref(), Some("https://example.com/x"));
        // 非 http(s) 的連結不開。
        let bad = one(json!({"contentType":"NONE","text":"file:///etc/passwd"}));
        assert_eq!(bad.link, None);
        assert!(!bad.openable());
    }

    #[test]
    fn timezone_offset_parsing_and_clock() {
        assert_eq!(parse_tz_offset("+0800\n"), Some(8 * 3600));
        assert_eq!(parse_tz_offset("-0500"), Some(-5 * 3600));
        assert_eq!(parse_tz_offset("+0530"), Some(5 * 3600 + 1800));
        assert_eq!(parse_tz_offset("+0000"), Some(0));
        assert_eq!(parse_tz_offset("UTC"), None);
        assert_eq!(parse_tz_offset("+2500"), None);
        assert_eq!(clock_with_offset(0, 8 * 3600), "08:00");
        assert_eq!(clock_with_offset(0, -5 * 3600), "19:00");
        assert_eq!(day_index_with_offset(0, -5 * 3600), -1);
    }
}
