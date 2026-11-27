//! enil-tui —— 在終端機用 LINE。
//!
//! 這支程式不碰 LINE 協定：它只是 omarchy-line 的 enil daemon 的消費者，
//! 走 unix socket 收發一行一個 JSON、讀 state.json。跟 omarchy 面板是同一個契約
//! （docs/protocol.md）。
//!
//! 版面：左邊聊天室清單、右邊訊息、底下輸入列。
//! 網路請求都丟到背景執行緒，UI 執行緒不阻塞 —— daemon 抓歷史要跟 LINE
//! 來回一趟，同步做會整個卡住。

mod archive;
mod categories;
mod client;
mod model;
mod theme;

use crossterm::event::{
    self, DisableBracketedPaste, DisableFocusChange, DisableMouseCapture, EnableBracketedPaste,
    EnableFocusChange, EnableMouseCapture, Event,
    KeyCode, KeyEventKind, KeyModifiers, MouseButton, MouseEventKind,
};
use crossterm::terminal::{disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen};
use crossterm::execute;
use model::{Chat, Msg};
use ratatui::prelude::*;
use ratatui::widgets::{
    Block, BorderType, Clear, List, ListItem, ListState, Paragraph, Scrollbar, ScrollbarOrientation,
    ScrollbarState, Wrap,
};
use ratatui_image::picker::Picker;
use ratatui_image::protocol::{Protocol, StatefulProtocol};
use ratatui_image::{Resize, StatefulImage};
use std::collections::{HashMap, HashSet};
use serde_json::Value;
use std::io::{stdout, IsTerminal, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

/// state.json 讀到的一份：登入狀態與聊天室清單。
struct StateSnap {
    boot: String,
    /// chatsRevision：比推送來的聊天室列舊就不能蓋過去。
    revision: i64,
    /// 登入完成後自己的 mid。還沒登入就是 None。
    me: Option<String>,
    /// 全部的聊天室，含隱藏的（搜尋用）。
    chats: Vec<Chat>,
}

/// 丟給背景抓圖執行緒的工作。
type MediaJob = Box<dyn FnOnce() -> Update + Send>;

enum Update {
    State(StateSnap),
    /// daemon 推來的單一聊天室列（bootId, chatsRevision, 那一列）。
    ChatRow(String, i64, Chat),
    /// 某個聊天室的最新一頁（聊天室、請求序號（見 Pages）、訊息、「這次有請 daemon 標已讀」時送出當下的
    /// read_seq，見 owe_read）。不是開著的聊天室、或比畫面上那頁舊，就丟掉。
    Messages(String, u64, Vec<Msg>, Option<u64>),
    /// 最新一頁沒讀到（聊天室、請求序號、這次有沒有要標已讀、錯誤）。有要標已讀的話記成欠著，
    /// 等下一次回來看或下一個事件再標。過期的同樣丟掉，不讓別的聊天室的錯誤跑到畫面上。
    HeadFailed(String, u64, bool, String),
    /// 往前翻頁沒讀到（聊天室、接在哪一頁後面、錯誤）。
    OlderFailed(String, u64, String),
    /// 預覽沒讀到（聊天室、請求序號、錯誤）。
    PreviewFailed(String, u64, String),
    /// 某個聊天室往前翻的一頁（聊天室、接在哪一頁後面（Pages::page）、訊息）。
    Older(String, u64, Vec<Msg>),
    /// daemon 推來的新訊息（chat mid、訊息本身）。
    Incoming(String, Msg),
    /// 其他推送：已讀、收回、表情、編輯、刪除（事件 kind, 整個事件物件）。
    Event(String, Value),
    /// 訊息的圖（縮圖、貼圖、FLEX 圖）抓好了（訊息 id、路徑；None＝抓不到）。
    /// 動態貼圖順便附上解好的每一格（貼圖網址、每一格）。
    MediaPath(String, Option<String>, Option<(String, Vec<(image::DynamicImage, u32)>)>),
    /// 訊息搜尋的結果（搜的是哪個字串、結果）。
    MsgHits(String, archive::Found),
    /// 群組成員載入好了（聊天室, [(mid, 名稱)]）。
    Members(String, Vec<(String, String)>),
    /// 原檔下載好了，交給系統開。
    Downloaded(String),
    /// 貼圖選單要的某張貼圖圖檔好了（貼圖 id、路徑）。
    StickerImage(String, String),
    /// 動態貼圖解好的每一格（貼圖 id、[（圖, 這一格的毫秒數）]）。
    StickerFrames(String, Vec<(image::DynamicImage, u32)>),
    /// 擁有的貼圖組（拿不到就是錯誤訊息）。
    StickerPacks(Result<Vec<StickerPack>, String>),
    /// 圖片原檔下載並解好了（訊息 id、路徑、圖），給看圖畫面。
    ImageReady(String, String, Box<image::DynamicImage>),
    /// 語音下載好了，播放。
    Play(String),
    /// 推送連線接上／斷了。
    Online(bool),
    /// 清單游標所在聊天室的預覽（mid、請求序號、訊息）。
    Preview(String, u64, Vec<Msg>),
    Sent,
    /// 送不出去：把沒送出的東西還回去（聊天室、原本的字、挑過的 @、附件；附件已經送出就是 None）。
    SendFailed { chat: String, input: String, mentions: Vec<(String, String)>, attach: Option<String>, reply: Option<model::Reply>, error: String },
    Error(String),
    /// 只是要在狀態列顯示一句話（不是錯誤）。
    Status(String),
}

/// Ctrl-S：搜尋訊息（daemon 的 search 指令）。
struct MsgSearch {
    query: String,
    pick: usize,
    /// 目前顯示的結果，與它是搜哪個字串的結果。
    found: archive::Found,
    searched: String,
    /// 字串改過、還沒送出去搜：停下來一會兒才送（daemon 一次只跑一個搜尋，每個字都送太浪費）。
    dirty: Option<Instant>,
}

#[derive(Default)]
struct Search {
    query: String,
    /// 結果裡選中第幾筆。
    pick: usize,
    /// 有值＝這是轉傳的目的地選單：Enter 送過去，不開聊天室。
    forward: Option<Forward>,
    /// 清單變了（daemon 依新訊息重排）而選中的那個聊天室不在結果裡了：沒有選取，
    /// Enter／Ctrl-X 不做事，不要落到別的聊天室上。↑↓ 或打字重新選。
    lost: bool,
}

/// 隱藏／取消隱藏之後游標該停哪：等 state.json 真的反映了這次變更才套用（之前的重讀不算）。
struct HideAnchor {
    /// 被隱藏／取消隱藏的那個聊天室。
    changed: String,
    hide: bool,
    /// 清單游標：隱藏的是游標上的那個時，停到畫面上接替它位置的那一列。
    list: Option<String>,
    /// `/` 的結果：取消隱藏後跟著同一個聊天室；隱藏後停在接替它位置的那一筆。
    search: Option<String>,
}

/// 要轉傳的東西。
#[derive(Clone)]
enum Forward {
    Text(String),
    Sticker(model::Sticker),
    /// 有原檔的訊息（圖片、影片、語音、檔案）：先跟 daemon 下載原檔，再當成檔案送。
    File { chat: String, message_id: String },
}

#[derive(Default)]
struct PathPrompt {
    text: String,
    /// 目前這個前綴補得出來的候選。只在內容變動時重算（要讀目錄）。
    matches: Vec<String>,
}

impl PathPrompt {
    fn set(&mut self, text: String) {
        self.matches = complete_path(&text).1;
        self.text = text;
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Sidebar {
    Full,
    /// 一行一筆，只有名稱與未讀。
    Names,
    /// 不顯示：跟窄視窗一樣一次只看一邊，對話佔滿整個視窗，Esc 回清單。
    Hidden,
}

fn vip_path() -> std::path::PathBuf {
    client::state_dir().join("vip")
}

fn load_vip() -> HashSet<String> {
    std::fs::read_to_string(vip_path())
        .unwrap_or_default()
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(String::from)
        .collect()
}

/// 清單上的一列。
#[derive(Clone)]
enum ListRow {
    Chat(usize),
    /// 分區標題（分區名稱）。
    Header(String),
}

/// 一組擁有的貼圖。
struct StickerPack {
    name: String,
    stickers: Vec<model::Sticker>,
    /// 每張貼圖的圖檔：貼圖 id → （網址, 是不是動態的）。
    art: HashMap<String, (String, bool)>,
}

/// `stickers` 的回覆：{ packages: [{ id, name, version, stickers: [{ id, url, animated }] }] }。
fn parse_packs(v: &Value) -> Vec<StickerPack> {
    v.get("packages")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|p| {
                    let pkg = p.get("id")?.as_str()?.to_string();
                    let ver = p.get("version").and_then(Value::as_u64).unwrap_or(0).to_string();
                    let mut art = HashMap::new();
                    let stickers = p
                        .get("stickers")?
                        .as_array()?
                        .iter()
                        .filter_map(|st| {
                            let id = st.get("id")?.as_str()?.to_string();
                            let url = st.get("url").and_then(Value::as_str).unwrap_or("").to_string();
                            art.insert(id.clone(), (url, st.get("animated").and_then(Value::as_bool) == Some(true)));
                            Some(model::Sticker { id, pkg: pkg.clone(), ver: ver.clone() })
                        })
                        .collect::<Vec<_>>();
                    let name = p.get("name").and_then(Value::as_str).unwrap_or(&pkg).to_string();
                    (!stickers.is_empty()).then_some(StickerPack { name, stickers, art })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 讀 state.json 並整理成畫面要的。在背景執行緒跑（真的 daemon 的檔案有幾百 KB）。
fn load_state() -> Result<StateSnap, String> {
    let state = client::read_state()?;
    Ok(StateSnap {
        boot: state.get("bootId").and_then(Value::as_str).unwrap_or("").to_string(),
        revision: state.get("chatsRevision").and_then(Value::as_i64).unwrap_or(0),
        me: logged_in_mid(&state),
        chats: model::parse_chats(state.get("chats").unwrap_or(&Value::Null)),
    })
}

/// 解開 APNG 的每一格（已經照 APNG 的規則疊好），回傳（圖, 毫秒）。不是 APNG 或解不開就是 None。
/// ponytail: 最多取 120 格，太長的動畫後面就不播了；貼圖通常幾十格。
fn decode_apng(path: &str) -> Option<Vec<(image::DynamicImage, u32)>> {
    use image::AnimationDecoder;
    let file = std::io::BufReader::new(std::fs::File::open(path).ok()?);
    let decoder = image::codecs::png::PngDecoder::new(file).ok()?;
    if !decoder.is_apng().ok()? {
        return None;
    }
    let frames: Vec<(image::DynamicImage, u32)> = decoder
        .apng()
        .ok()?
        .into_frames()
        .take(120)
        .filter_map(Result::ok)
        .map(|f| {
            let (n, d) = f.delay().numer_denom_ms();
            let ms = if d == 0 { 100 } else { (n / d).clamp(20, 2000) };
            (image::DynamicImage::ImageRgba8(f.into_buffer()), ms)
        })
        .collect();
    (frames.len() > 1).then_some(frames)
}

/// 貼圖選單每一格的大小（欄, 列）。
const STICKER_CELL: (u16, u16) = (12, 6);

/// 貼圖選單最多記幾張。
const STICKERS_MAX: usize = 48;

fn stickers_path() -> std::path::PathBuf {
    client::state_dir().join("stickers")
}

/// stickers 檔：一行一張「id<Tab>貼圖組<Tab>版本」，最近的在前。
fn load_stickers() -> Vec<model::Sticker> {
    std::fs::read_to_string(stickers_path())
        .unwrap_or_default()
        .lines()
        .filter_map(|l| {
            let mut f = l.split('\t');
            let st = model::Sticker { id: f.next()?.into(), pkg: f.next()?.into(), ver: f.next()?.into() };
            [&st.id, &st.pkg, &st.ver].iter().all(|v| !v.is_empty() && v.chars().all(|c| c.is_ascii_digit())).then_some(st)
        })
        .collect()
}

/// 全螢幕看圖。
struct Viewer {
    /// 看的是哪一則（msgs 的 id；←→ 從這裡找上一張／下一張）。
    id: String,
    path: Option<String>,
    /// None = 還在下載或解碼。
    image: Option<StatefulProtocol>,
}

/// 主題選單。游標移到哪個主題，整個畫面就先換成那個（預覽）；Esc 換回 original。
struct ThemePicker {
    names: Vec<String>,
    pick: usize,
    original: theme::Theme,
}

/// 分類選單：把某個聊天室放進哪個分類。
struct CatPrompt {
    mid: String,
    name: String,
    query: String,
    pick: usize,
}

/// 分類選單裡的一個選項。
#[derive(Clone, PartialEq)]
enum CatChoice {
    Existing(String),
    New(String),
    /// 不分類：回到自動區（群組／一對一）。
    Clear,
}

impl CatChoice {
    fn label(&self) -> String {
        match self {
            CatChoice::Existing(n) => n.clone(),
            CatChoice::New(n) => format!("＋ 新增「{n}」"),
            CatChoice::Clear => "（不分類）".into(),
        }
    }
}

/// 開著的聊天室的請求序號。回覆可能晚到（先開 A、換到 B、再回 A，第一次的 A 才回來），
/// 每個最新一頁的請求都有一個遞增的序號，只套用比畫面上那頁新的。
#[derive(Default)]
struct Pages {
    /// 最後發出去的序號。
    last: u64,
    /// 畫面上那頁的序號：比它舊（或一樣）的回覆都過期了。開聊天室時設成「這次開之前」。
    floor: u64,
    /// 畫面上那頁的代號：每次開聊天室（同一個也算）、每次換上新的最新一頁都加一。
    /// 往前翻的那頁只接得上送出時的那一頁。
    epoch: u64,
}

impl Pages {
    /// 開一個聊天室：之前發出去的全部過期。
    fn open(&mut self) -> u64 {
        self.last += 1;
        self.floor = self.last - 1;
        // 重開同一個聊天室時 floor 可能沒變（沒有請求在路上），代號一定要換：之前送出的往前翻頁全部作廢。
        self.epoch += 1;
        self.last
    }

    /// 重讀最新一頁。
    fn reload(&mut self) -> u64 {
        self.last += 1;
        self.last
    }

    /// 這個序號的回覆比畫面上那頁新嗎？
    fn fresh(&self, seq: u64) -> bool {
        seq > self.floor
    }

    /// 回覆套上畫面了。
    fn shown(&mut self, seq: u64) {
        self.floor = seq;
        self.epoch += 1;
    }

    /// 目前這頁的代號。往前翻的那頁要接在同一頁後面，最新一頁換過（或重開過）就不能接了。
    fn page(&self) -> u64 {
        self.epoch
    }
}

struct App {
    chats: Vec<Chat>,
    selected: usize,
    msgs: Vec<Msg>,
    scroll: u16,
    input: String,
    /// 輸入框的游標，以字（char）為單位，0..=input 的字數。
    caret: usize,
    status: String,
    me: String,
    open: Option<String>,
    busy: bool,
    /// 終端機視窗有沒有焦點。決定要不要跳桌面通知。
    focused: bool,
    /// 推送那條連線通不通（daemon 還在不在）。
    online: bool,
    /// daemon 這次開機的 id（state.json 的 bootId、推送的 boot）。變了就是重啟過。
    boot: String,
    /// 手上的聊天室清單是哪個 chatsRevision 的。None＝還沒讀過。
    chats_rev: Option<i64>,
    /// 上次讀 state.json 時它的修改時間。變了才重讀。
    state_mtime: Option<SystemTime>,
    /// daemon 活著但沒登入 LINE（重啟後憑證失效、被踢下線）。主迴圈看到就切去登入畫面。
    needs_login: bool,
    /// 開著的聊天室的名稱。另外記一份：從搜尋開的聊天室不一定在 chats 裡（例如隱藏的）。
    open_name: String,
    /// `/` 搜尋。None 是沒在搜。
    search: Option<Search>,
    msg_search: Option<MsgSearch>,
    /// 開著的聊天室有已讀／表情／編輯的推送：過一下再重讀（一次把一陣子的變化收齊，
    /// 不要大群組裡每有人讀一次就打一次 LINE）。
    reload_at: Option<Instant>,
    /// 開著的聊天室可能有沒標的已讀：重讀時使用者沒在看（沒焦點、有浮層、在預覽別的、往上捲著），
    /// 或標已讀的那次請求失敗了。回來看的那一刻再標（見主迴圈）；標成功才清掉。
    owe_read: bool,
    /// 開著的聊天室的請求序號（見 Pages）。
    pages: Pages,
    /// 隱藏／取消隱藏後要把游標放回哪（見 HideAnchor）。
    hide_anchor: Option<HideAnchor>,
    /// 往前翻到底了：是哪一頁（Pages::page）翻到底的。同一頁再按 g 不再問 daemon。
    older_done: Option<u64>,
    /// 預覽請求的序號：只有最新的那個能在畫面上報錯、清錯。
    preview_seq: u64,
    /// 預覽讀不到的那個聊天室（mid、錯誤）。游標停在它上面時不重抓（不然每一幀重送），
    /// 窗格寫出錯誤而不是一直「載入中」；游標移開再回來就重試。
    preview_failed: Option<(String, String)>,
    /// 要回覆的那則（R 選的）。輸入框上面畫一行引言，Enter 送出時走 reply。換聊天室就丟掉。
    reply_to: Option<model::Reply>,
    /// 開聊天室那一刻的未讀數。第一份最新一頁回來才知道分隔線該在哪一則，算完歸零。
    unread_count: i64,
    /// 「未讀訊息」分隔線畫在這一則之上。聊天室開著時不動（之後的重讀不再算），換聊天室才重算。
    unread_mark: Option<String>,
    /// 開聊天室時狀態列的「載入 X…」是哪個請求的、寫的是什麼。那個回覆被丟掉時要擦掉，不然一直掛著。
    loading: Option<(u64, String)>,
    /// 每次欠下已讀就加一。標已讀的請求成功回來時，期間又欠了新的就不清 owe_read。
    read_seq: u64,
    /// 上一輪主迴圈是不是在看。只在「沒在看 → 在看」那一下補標，失敗了也不會每一幀重送。
    was_viewing: bool,
    /// 選取訊息後按 d 的第一下：記住是哪則，再按一次才真的收回。
    unsend_armed: Option<String>,
    /// 選取訊息後按 r：表情選單。
    react_picker: bool,
    /// 打 @ 之後的成員選單。
    mention: Option<Search>,
    /// 群組成員（打 @ 用），依聊天室快取。
    members: HashMap<String, Vec<(String, String)>>,
    /// 這次要送的訊息裡挑過的 @（mid, 名稱）。送出時才換算位置。
    pending_mentions: Vec<(String, String)>,
    /// 正在播的語音（mpv）。再按一次同一則就停。
    player: Option<std::process::Child>,
    /// 搜尋的範圍：state.json 裡全部的聊天室，含隱藏的（chats 只有清單上畫的）。
    /// daemon 沒有好友清單，還沒聊過的人搜不到。
    all_chats: Vec<Chat>,
    /// 按鍵說明開著。
    help: bool,
    /// 說明捲到第幾列。小螢幕（14 吋筆電）放不下整份說明時用。
    help_scroll: u16,
    /// 上次畫說明時最多能捲幾列。畫的時候才知道（看終端機多高），按鍵處理拿它來夾限。
    help_max: std::cell::Cell<u16>,
    /// 掛著等送出的附件（本機路徑）。Enter 送出，Esc 或在空的輸入框按 Backspace 取消。
    attach: Option<String>,
    /// Ctrl-F 的路徑輸入框。None 是沒開。
    path_prompt: Option<PathPrompt>,
    /// 開著聊天室時，使用者用 ↑↓／滾輪動了左邊清單。這時右邊預覽清單上選中的那個
    /// （見 peeking）；Enter 進去、Esc 回到開著的那個。
    peek: bool,
    /// 各聊天室打到一半的字。離開聊天室時收起來，回來時放回輸入框。只在記憶體裡。
    drafts: HashMap<String, String>,
    /// 預覽抓過的訊息，依聊天室。同一個聊天室回頭再看就不再問 LINE。
    /// 不會過期：daemon 會推送每一則新訊息，收到時把那個聊天室丟掉就好（見 Incoming）。
    peek_cache: HashMap<String, Vec<Msg>>,
    /// 右邊目前預覽的是哪個聊天室（沒開聊天室時，跟著清單游標）。None = 還沒抓。
    preview: Option<String>,
    /// 上一輪看到的游標所在聊天室，與它從什麼時候開始停在那裡。停下來一會兒才抓預覽，
    /// 快速掃過時不必每個都打一次 LINE。
    preview_seen: Option<String>,
    preview_moved: Instant,
    /// 視窗窄到只能顯示一欄（draw 每一幀更新）。
    narrow: bool,
    /// Ctrl-B 輪流切：展開 → 只有名稱 → 隱藏（對話最大化）。
    sidebar: Sidebar,
    /// VIP 聊天室的 mid。置頂、未讀永遠顯示在狀態列。存在 state 目錄的
    /// `vip` 檔（一行一個 mid）—— state 目錄是跟著帳號走的，mid 也是。
    vip: HashSet<String>,
    theme: theme::Theme,
    tx: Sender<Update>,
    /// 背景抓圖的工作佇列（縮圖、貼圖、FLEX 圖）。幾條固定的執行緒消化，
    /// 不要一頁四十張圖就開四十條連線擠爆 daemon 的媒體佇列。
    media_tx: Sender<MediaJob>,
    /// 訊息圖（訊息 id → 路徑）。None＝已經排進佇列、或抓不到 —— 都不要再抓。
    /// 重讀歷史拿到的是沒有圖的新一份，靠這裡把抓過的放回去。
    media_paths: HashMap<String, Option<String>>,
    // 上次繪製的版面。滑鼠事件只有座標，要靠這個判斷點到哪一區。
    list_area: Rect,
    /// 上次畫出來的清單每一列在哪、是什麼（聊天室或分區標題）。滑鼠靠它對回去。
    list_rows: Vec<(Rect, ListRow)>,
    /// 上次畫出來的清單每一列是哪個聊天室（跟 list_rows 對齊；標題是空字串）。滑鼠點下去時清單可能
    /// 已經換了（daemon 重排），要用 mid 找回來，不能用索引。
    list_mids: Vec<String>,
    /// 分類（自己分的）與收合狀態。
    cats: categories::Categories,
    /// 分類選單（c／Ctrl-T）。None 是沒開。
    cat_prompt: Option<CatPrompt>,
    /// 主題選單（Ctrl-Y）。
    theme_picker: Option<ThemePicker>,
    /// TUI 內看圖（圖片訊息按 Enter）。
    viewer: Option<Viewer>,
    /// 最近用過或看過的貼圖，最近的在前。存在 state 目錄的 stickers 檔。
    stickers: Vec<model::Sticker>,
    /// 貼圖選單（Ctrl-G）開著時：選中第幾張。
    sticker_pick: Option<usize>,
    /// 貼圖選單的縮圖，依貼圖 id。None = 抓不到或解不開（記住，不要一直重抓）。
    sticker_imgs: HashMap<String, Option<Protocol>>,
    /// 已經跟 daemon 要了、還沒回來的縮圖（畫面每一幀都會檢查，不能重複要）。
    sticker_pending: HashSet<String>,
    /// 動態貼圖的每一格（原圖）。依貼圖 id。
    anim_frames: HashMap<String, std::rc::Rc<Vec<(image::DynamicImage, u32)>>>,
    /// 動態貼圖縮到某個大小後的每一格，依（貼圖 id, 寬, 高）—— 訊息裡和選單裡的大小不同。
    anim_protos: HashMap<(String, u16, u16), Vec<Protocol>>,
    /// 動畫的時間原點：每一幀用「現在離它多久」決定畫哪一格。
    anim_clock: Instant,
    /// 對話裡的動態貼圖只播一輪：訊息 id → 這一輪開始的時間。點一下就重設。
    anim_play: HashMap<String, Instant>,
    /// 擁有的貼圖組（第一次開選單時跟 daemon 要）。
    packs: Vec<StickerPack>,
    /// 貼圖組已經在跟 daemon 要了。
    packs_loading: bool,
    /// 貼圖選單的分頁：0 是「最近」，1.. 是 packs[分頁-1]。
    sticker_tab: usize,
    /// 清單游標停在某個分區標題上（那一區的名稱）。這時 selected 不變，Enter／空白鍵切換收合。
    on_header: Option<String>,
    msg_area: Rect,
    list_offset: usize,
    /// 上次畫出來的每則訊息佔哪一塊（區域、msgs 索引）。點擊要靠它對回訊息。
    msg_rects: Vec<(Rect, usize)>,
    /// 跟 msg_rects 對齊：那一塊是哪則訊息（id）。點下去時 msgs 可能已經換了，要用 id 找回來。
    msg_ids: Vec<String>,
    /// Tab 選中的訊息（msgs 索引）。Enter 開啟它的附件或連結。
    /// 選中的訊息：（聊天室 mid, 訊息 id）。用 id 不用索引 —— 清單重讀、換聊天室、預覽別的之後，
    /// 索引會指到別則。只有在畫面上看得到它時才算數（見 cursor()）。
    sel: Option<(String, String)>,
    /// 終端機支援的圖片協定（ghostty→kitty、foot→sixel，偵測不到就半格字元）。
    picker: Picker,
    /// 解碼後的圖片，依訊息 id 快取 —— 每幀重新解碼會很慢。
    /// None 是「解不開」：也要記住，不然每一幀都會重讀一次檔案。
    images: HashMap<String, Option<StatefulProtocol>>,
    /// 大頭貼，依發話者 mid 快取。固定 4×2 格，同一張會在畫面上出現很多次。
    avatars: HashMap<String, Option<Protocol>>,
}

impl App {
    fn spawn<F>(&self, f: F)
    where
        F: FnOnce() -> Update + Send + 'static,
    {
        let tx = self.tx.clone();
        thread::spawn(move || {
            let _ = tx.send(f());
        });
    }

    /// 重讀 state.json（聊天室清單與登入狀態都在裡面，daemon 沒有對應的 socket 指令）。
    fn load_chats(&mut self) {
        self.spawn(|| match load_state() {
            Ok(snap) => Update::State(snap),
            Err(e) => Update::Error(e),
        });
    }

    /// 主迴圈定期呼叫：state.json 改過了（daemon 每次都是整檔重寫）就重讀。只 stat，不讀檔。
    fn watch_state(&mut self) {
        let mtime = std::fs::metadata(client::state_path()).and_then(|m| m.modified()).ok();
        if mtime.is_some() && mtime != self.state_mtime {
            self.state_mtime = mtime;
            self.load_chats();
        }
    }

    /// 清單換成新的一份。選取要跟著聊天室走，不是跟著位置（見 State）。
    fn set_chats(&mut self, all: Vec<Chat>) {
        let keep = self.chats.get(self.selected).map(|c| c.mid.clone());
        // `/` 的結果也要跟著聊天室走：daemon 每有新訊息就重排，索引會指到別人。
        let picked = self.search.as_ref().filter(|s| !s.lost).and_then(|s| self.search_hits().get(s.pick).map(|c| c.mid.clone()));
        self.chats = all.iter().filter(|c| !c.hidden).cloned().collect();
        self.all_chats = all;
        if let Some(i) = keep.and_then(|mid| self.chats.iter().position(|c| c.mid == mid)) {
            self.selected = i;
        } else if self.selected >= self.chats.len() {
            self.selected = self.chats.len().saturating_sub(1);
        }
        self.sort_sections();
        if let Some(mid) = picked {
            let hits: Vec<String> = self.search_hits().iter().map(|c| c.mid.clone()).collect();
            if let Some(s) = self.search.as_mut() {
                match repick(&mid, &hits) {
                    Some(j) => s.pick = j,
                    None => s.lost = true,
                }
            }
        }
        self.apply_hide_anchor();
    }

    /// state.json 已經反映了這次隱藏／取消隱藏：把清單游標與搜尋結果的選取放到該放的地方。
    fn apply_hide_anchor(&mut self) {
        let Some(a) = &self.hide_anchor else { return };
        let done = if a.hide {
            !self.chats.iter().any(|c| c.mid == a.changed)
        } else {
            self.all_chats.iter().any(|c| c.mid == a.changed && !c.hidden)
        };
        if !done {
            return;
        }
        let Some(a) = self.hide_anchor.take() else { return };
        if let Some(i) = a.list.and_then(|mid| self.chats.iter().position(|c| c.mid == mid)) {
            self.selected = i;
            self.on_header = None;
        }
        if let Some(j) = a.search.and_then(|mid| self.search_hits().iter().position(|c| c.mid == mid)) {
            if let Some(s) = self.search.as_mut() {
                s.pick = j;
                s.lost = false;
            }
        }
    }

    /// 清單上畫在這個聊天室下面的那一個（沒有就上面那個）：它被隱藏後，游標停到這裡。
    fn neighbor_in_list(&self, mid: &str) -> Option<String> {
        let rows: Vec<usize> = self.visible_rows().into_iter().filter_map(|r| match r {
            ListRow::Chat(i) => Some(i),
            ListRow::Header(_) => None,
        }).collect();
        let at = rows.iter().position(|&i| self.chats[i].mid == mid)?;
        rows.get(at + 1).or_else(|| at.checked_sub(1).and_then(|p| rows.get(p))).map(|&i| self.chats[i].mid.clone())
    }

    /// 離開開著的聊天室回到清單（Esc 的最後一層；在搜尋裡隱藏了開著的那個也是）。
    fn leave_chat(&mut self) {
        self.sel = None;
        self.stash_draft();
        self.open = None;
        self.attach = None;
        self.msgs.clear();
        self.preview = None; // 回清單後重新預覽（剛才讀過，內容可能變了）
        self.unread_mark = None;
    }

    /// 這份清單（state.json 或推送）比手上的新嗎？daemon 重啟過，chatsRevision 從頭算。
    fn newer_chats(&mut self, boot: &str, revision: i64) -> bool {
        if self.boot != boot {
            self.boot = boot.to_string();
            self.chats_rev = None;
        }
        if self.chats_rev.is_some_and(|r| revision < r) {
            return false;
        }
        self.chats_rev = Some(revision);
        true
    }

    /// 畫面上這些訊息是哪個聊天室的：開著的那個，沒開就是清單上預覽的那個。
    fn msgs_chat(&self) -> Option<String> {
        self.open.clone().or_else(|| self.preview.clone())
    }

    /// 選中的訊息在 msgs 裡第幾則。不在畫面上（換了聊天室、正在預覽別的、那則不見了）就是 None，
    /// 所有對選中訊息的動作（r／d／f／R／s／Enter）都經過這裡，看不到的不會被動到。
    fn cursor(&self) -> Option<usize> {
        let shown = if self.peeking().is_some() { None } else { self.msgs_chat() };
        resolve_selection(self.sel.as_ref().map(|(c, i)| (c.as_str(), i.as_str())), shown.as_deref(), self.msgs.iter().map(|m| m.id.as_str()))
    }

    /// 選 msgs 的第 i 則（記成聊天室＋訊息 id）。None＝取消選取。
    fn select(&mut self, i: Option<usize>) {
        self.sel = i.and_then(|i| Some((self.msgs_chat()?, self.msgs.get(i)?.id.clone())));
    }

    fn spawn_media(&self, job: MediaJob) {
        let _ = self.media_tx.send(job);
    }

    /// history 不帶縮圖：要畫的圖在背景一張一張跟 daemon 要（preview 或 image），好了再換上。
    fn fetch_media(&mut self, chat: &str, list: &mut [Msg]) {
        for m in list.iter_mut() {
            let Some(src) = m.media_src.clone() else { continue };
            if m.media_path.is_some() {
                continue;
            }
            match self.media_paths.get(&m.id) {
                Some(Some(path)) => {
                    set_media(m, path);
                    continue;
                }
                Some(None) => continue,
                None => {
                    self.media_paths.insert(m.id.clone(), None);
                }
            }
            let (chat, id, sticker) = (chat.to_string(), m.id.clone(), m.kind == "STICKER");
            self.spawn_media(Box::new(move || {
                let got = match &src {
                    model::MediaSrc::Preview => client::preview(&chat, &id),
                    model::MediaSrc::Url(url) => client::image(url),
                };
                let path = got.ok().and_then(|v| v.get("path").and_then(Value::as_str).map(str::to_string));
                // 動態貼圖：在這個背景執行緒順便把每一格解開（APNG 解碼要一點時間，不能卡畫面）。
                let frames = match (&src, &path) {
                    (model::MediaSrc::Url(url), Some(p)) if sticker => decode_apng(p).map(|f| (url.clone(), f)),
                    _ => None,
                };
                Update::MediaPath(id, path, frames)
            }));
        }
    }

    /// 擁有的貼圖組裡的這張貼圖（送貼圖要貼圖組與版本，訊息本身只帶貼圖 id）。
    /// 貼圖組還沒載入時先去要，這次回 Err 說明。
    fn owned_sticker(&mut self, id: &str) -> Result<model::Sticker, String> {
        if self.packs.is_empty() {
            self.load_packs();
            return Err("貼圖清單載入中，等一下再試".into());
        }
        self.packs
            .iter()
            .flat_map(|p| p.stickers.iter())
            .find(|s| s.id == id)
            .cloned()
            .ok_or_else(|| "這張貼圖不在你擁有的貼圖組裡，送不了".into())
    }

    fn load_packs(&mut self) {
        if self.packs_loading {
            return;
        }
        self.packs_loading = true;
        self.spawn(|| Update::StickerPacks(client::stickers().map(|v| parse_packs(&v)).map_err(|e| format!("拿不到擁有的貼圖：{e}"))));
    }

    /// 照分區排（VIP → 自己的分類 → 群組 → 一對一），區內維持最近活動的順序。
    /// 清單畫出來的順序就是 chats 的順序，所以分區一定是連續的。
    /// selected 是索引，排完要指回原本那個聊天室。
    fn sort_sections(&mut self) {
        let selected = self.chats.get(self.selected).map(|c| c.mid.clone());
        let (vip, cats) = (&self.vip, &self.cats);
        self.chats.sort_by_key(|c| cats.section(&c.mid, vip.contains(&c.mid)).1); // 穩定排序
        if let Some(i) = selected.and_then(|mid| self.chats.iter().position(|c| c.mid == mid)) {
            self.selected = i;
        }
    }

    fn section_of(&self, i: usize) -> String {
        self.chats.get(i).map_or_else(String::new, |c| self.cats.section(&c.mid, self.vip.contains(&c.mid)).0)
    }

    /// 收合的分區裡的聊天室不在清單上，游標也跳過它們。
    fn visible(&self, i: usize) -> bool {
        !self.cats.collapsed.contains(&self.section_of(i))
    }

    /// 清單上看得到的列，依畫面順序：每區一個標題，收合的區只有標題。
    fn visible_rows(&self) -> Vec<ListRow> {
        let mut out = Vec::new();
        let mut last: Option<String> = None;
        for i in 0..self.chats.len() {
            let section = self.section_of(i);
            if last.as_ref() != Some(&section) {
                out.push(ListRow::Header(section.clone()));
                last = Some(section.clone());
            }
            if !self.cats.collapsed.contains(&section) {
                out.push(ListRow::Chat(i));
            }
        }
        out
    }

    /// 清單游標往上（-1）或往下（+1）一列，標題也停。
    fn move_selection(&mut self, delta: i32) {
        let rows = self.visible_rows();
        let here = rows.iter().position(|r| match (r, &self.on_header) {
            (ListRow::Header(h), Some(on)) => h == on,
            (ListRow::Chat(i), None) => *i == self.selected,
            _ => false,
        });
        let next = match (here, delta < 0) {
            (Some(h), true) => h.checked_sub(1),
            (Some(h), false) => Some(h + 1),
            // 游標所在的聊天室看不見（例如剛被收起來）：從頭或尾找。
            (None, true) => rows.len().checked_sub(1),
            (None, false) => Some(0),
        };
        match next.and_then(|n| rows.get(n)) {
            Some(ListRow::Chat(i)) => {
                self.selected = *i;
                self.on_header = None;
            }
            Some(ListRow::Header(h)) => self.on_header = Some(h.clone()),
            None => {}
        }
    }

    /// 收合／展開某一區。游標所在的聊天室被收起來時，游標停到那一區的標題上 ——
    /// 再按一次就展開回來，不會跳到別的地方去。
    fn toggle_section(&mut self, section: &str) {
        if let Err(e) = self.cats.toggle_collapsed(section) {
            self.status = format!("收合狀態存不了：{e}");
        }
        if self.on_header.is_none() && !self.visible(self.selected) {
            self.on_header = Some(section.to_string());
        }
    }

    /// n／Ctrl-N：照清單順序找下一個有未讀的聊天室並打開，到底繞回最上面。
    /// 收合的分區也找（未讀數在標題上看得到，不能因為收起來就跳過），找到就展開那一區。
    fn open_next_unread(&mut self) {
        let n = self.chats.len();
        // 聊天室開著：從它的下一個找（它本身已經讀過）。在清單上：游標所在的那個也算。
        let (start, first) = match self.open.as_ref().and_then(|mid| self.chats.iter().position(|c| &c.mid == mid)) {
            Some(i) => (i, 1),
            None => (self.selected, if self.on_header.is_some() { 1 } else { 0 }),
        };
        let next = (first..first + n).map(|k| (start + k) % n).find(|&i| self.chats[i].unread > 0 && Some(&self.chats[i].mid) != self.open.as_ref());
        let Some(i) = next else {
            self.status = "沒有未讀了".into();
            return;
        };
        let section = self.section_of(i);
        let _ = self.cats.expand(&section);
        self.selected = i;
        self.on_header = None;
        self.open_selected();
    }

    /// 空白鍵（或在標題上按 Enter）：切換游標所在那一區。
    fn toggle_current_section(&mut self) {
        let section = self.on_header.clone().unwrap_or_else(|| self.section_of(self.selected));
        self.toggle_section(&section);
    }

    /// c／Ctrl-T：幫畫面上的那個聊天室（預覽中的、開著的，或清單選中的）選分類。
    fn start_cat_prompt(&mut self) {
        let target = match (self.peeking(), &self.open) {
            (Some(c), _) => Some((c.mid.clone(), c.name.clone())),
            (None, Some(mid)) => Some((mid.clone(), self.open_name.clone())),
            (None, None) => self.chats.get(self.selected).map(|c| (c.mid.clone(), c.name.clone())),
        };
        if let Some((mid, name)) = target {
            self.cat_prompt = Some(CatPrompt { mid, name, query: String::new(), pick: 0 });
        }
    }

    /// 分類選單目前的選項：符合關鍵字的既有分類、打了新名字就多一個「新增」、已經有分類就多一個「不分類」。
    fn cat_choices(&self) -> Vec<CatChoice> {
        let Some(p) = &self.cat_prompt else { return vec![] };
        let q = p.query.trim();
        let mut out: Vec<CatChoice> = self
            .cats
            .names()
            .into_iter()
            .filter(|n| n.to_lowercase().contains(&q.to_lowercase()))
            .map(|n| CatChoice::Existing(n.to_string()))
            .collect();
        let exists = self.cats.names().iter().any(|n| *n == q);
        if !q.is_empty() && !exists && !categories::reserved(q) {
            out.insert(0, CatChoice::New(q.to_string()));
        }
        if self.cats.of(&p.mid).is_some() {
            out.push(CatChoice::Clear);
        }
        out
    }

    fn apply_cat(&mut self, choice: CatChoice) {
        let Some(p) = self.cat_prompt.take() else { return };
        let cat = match &choice {
            CatChoice::Existing(n) | CatChoice::New(n) => Some(n.clone()),
            CatChoice::Clear => None,
        };
        if let Err(e) = self.cats.set(&p.mid, cat.as_deref()) {
            self.status = format!("分類存不了：{e}");
            return;
        }
        // 放進一個收合的分區：打開它，不然剛分好的聊天室（還可能是游標所在的）就不見了。
        let section = self.cats.section(&p.mid, self.vip.contains(&p.mid)).0;
        let _ = self.cats.expand(&section);
        self.sort_sections();
        self.status = match cat {
            Some(c) if self.vip.contains(&p.mid) => format!("{} 放進「{c}」（是 VIP，仍顯示在 VIP 區）", p.name),
            Some(c) => format!("{} 放進「{c}」", p.name),
            None => format!("{} 不分類", p.name),
        };
    }

    /// 開著聊天室，但右邊正在預覽清單上選中的另一個。輸入框這時不收字：
    /// 它屬於開著的那個，畫面上卻是別人 —— 一個 Enter 就送錯人。
    fn peeking(&self) -> Option<&Chat> {
        let open = self.open.as_ref()?;
        let chat = self.chats.get(self.selected)?;
        (self.peek && !self.narrow && self.on_header.is_none() && &chat.mid != open).then_some(chat)
    }

    /// Esc：不預覽了，回到開著的那個；清單游標也移回它。
    fn end_peek(&mut self) {
        self.peek = false;
        if let Some(i) = self.open.as_ref().and_then(|mid| self.chats.iter().position(|c| &c.mid == mid)) {
            self.selected = i;
        }
    }

    /// Ctrl-P：把畫面上的那個聊天室（開著的，或正在預覽的）設成 VIP，或取消。
    fn toggle_vip(&mut self) {
        let target = match (self.peeking(), &self.open) {
            (Some(c), _) => Some((c.mid.clone(), c.name.clone())),
            (None, Some(mid)) => Some((mid.clone(), self.open_name.clone())),
            (None, None) => self.chats.get(self.selected).map(|c| (c.mid.clone(), c.name.clone())),
        };
        let Some((mid, name)) = target else { return };
        self.status = if self.vip.remove(&mid) {
            format!("已取消 VIP：{name}")
        } else {
            self.vip.insert(mid);
            format!("★ {name} 設為 VIP")
        };
        let mut lines: Vec<&str> = self.vip.iter().map(String::as_str).collect();
        lines.sort();
        if let Err(e) = std::fs::write(vip_path(), lines.join("\n") + "\n") {
            self.status = format!("VIP 名單存不了：{e}");
        }
        self.sort_sections();
    }

    /// 主迴圈每一輪呼叫：游標停在一個還沒預覽的聊天室上就抓它的訊息。
    ///
    /// 兩種情況：沒開聊天室（訊息直接放進 msgs），或開著聊天室但在預覽別的（peeking ——
    /// msgs 是開著那個的，不能動，畫面直接讀 peek_cache）。
    /// 已讀、收回、表情、編輯、刪除、重新驗證過的歷史。
    fn on_event(&mut self, kind: &str, data: &Value) {
        let field = |k: &str| data.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let chat = field("chat");
        // 預覽快取是那個聊天室舊的樣子了。
        self.peek_cache.remove(&chat);
        if self.preview.as_deref() == Some(chat.as_str()) && self.open.is_none() {
            self.preview = None; // 清單預覽中的那個：重抓
        }
        let is_open = self.open.as_deref() == Some(chat.as_str());
        match kind {
            // 收回：馬上在畫面上換掉，不等重讀 —— 收回常常是「送錯了」，越快消失越好。
            "unsend" => {
                let id = field("messageId");
                if let Some(m) = self.msgs.iter_mut().find(|m| m.id == id) {
                    m.text = "[已收回]".into();
                    m.kind = "UNSENT".into();
                    m.media_path = None;
                    m.media_src = None;
                    m.has_media = false;
                    m.link = None;
                    m.reactions.clear();
                }
            }
            // 本機刪掉的一則：拿掉就好。游標的索引會跟著錯開，取消選取。
            "deleteMessage" => {
                let id = field("messageId");
                if self.msgs.iter().any(|m| m.id == id) {
                    self.msgs.retain(|m| m.id != id);
                }
            }
            // 已讀、表情、編輯：開著的那個過一下重讀，一次收齊。
            _ if is_open => {
                self.reload_at.get_or_insert_with(|| Instant::now() + Duration::from_millis(1500));
            }
            _ => {}
        }
    }

    /// 右邊現在該預覽哪個聊天室：開著聊天室時是正在預覽的那個，沒開時是清單游標上的。
    fn preview_target(&self) -> Option<String> {
        match &self.open {
            Some(_) => self.peeking().map(|c| c.mid.clone()),
            None => self.chats.get(self.selected).map(|c| c.mid.clone()),
        }
    }

    /// 發一個預覽請求（帶序號，晚到的舊回覆不能在畫面上報錯）。
    fn request_preview(&mut self, mid: String) {
        self.preview = Some(mid.clone());
        self.preview_seq += 1;
        let (seq, me) = (self.preview_seq, self.me.clone());
        self.spawn(move || match client::peek(&mid, 30) {
            Ok(v) => Update::Preview(mid, seq, model::parse_msgs(&v, &me)),
            Err(e) => Update::PreviewFailed(mid, seq, e),
        });
    }

    fn update_preview(&mut self) {
        if self.narrow {
            return; // 單欄時右邊根本不顯示
        }
        // 游標已經離開讀不到的那個：忘掉失敗，回來時重試一次。
        if let Some((failed, _)) = self.preview_failed.clone().filter(|(m, _)| Some(m) != self.preview_target().as_ref()) {
            self.preview_failed = None;
            if self.preview.as_deref() == Some(failed.as_str()) {
                self.preview = None;
            }
        }
        if self.open.is_some() {
            let Some(mid) = self.peeking().map(|c| c.mid.clone()) else { return };
            if self.peek_cache.contains_key(&mid) || self.preview.as_deref() == Some(mid.as_str()) {
                return; // 已經有了，或正在抓
            }
            if self.preview_seen.as_deref() != Some(mid.as_str()) {
                self.preview_seen = Some(mid);
                self.preview_moved = Instant::now();
                return;
            }
            if self.preview_moved.elapsed() < Duration::from_millis(200) {
                return;
            }
            self.request_preview(mid);
            return;
        }
        let Some(mid) = self.chats.get(self.selected).map(|c| c.mid.clone()) else { return };
        if self.preview.as_deref() == Some(mid.as_str()) {
            return;
        }
        // 看過的直接用，不必等游標停下來。
        if let Some(cached) = self.peek_cache.get(&mid) {
            self.sel = None;
            self.msgs = cached.clone();
            self.scroll = 0;
            self.busy = false;
            self.preview = Some(mid);
            return;
        }
        if self.preview_seen.as_deref() != Some(mid.as_str()) {
            self.preview_seen = Some(mid);
            self.preview_moved = Instant::now();
            return;
        }
        if self.preview_moved.elapsed() < Duration::from_millis(200) {
            return;
        }
        // 先清掉上一個的訊息：抓的這段時間右邊顯示「載入中」，不要掛著別人的對話。
        self.msgs.clear();
        self.sel = None;
        self.busy = true;
        self.request_preview(mid);
    }

    fn open_selected(&mut self) {
        if let Some(chat) = self.chats.get(self.selected) {
            self.open_chat(chat.mid.clone(), chat.name.clone());
        }
    }

    /// 把輸入框收進目前聊天室的草稿，清空輸入框。離開聊天室（切到別的、回清單）時呼叫。
    fn stash_draft(&mut self) {
        let text = std::mem::take(&mut self.input);
        self.caret = 0;
        if let Some(mid) = &self.open {
            if text.trim().is_empty() {
                self.drafts.remove(mid);
            } else {
                self.drafts.insert(mid.clone(), text);
            }
        }
    }

    fn open_chat(&mut self, mid: String, name: String) {
        self.stash_draft();
        self.on_header = None;
        self.peek = false;
        self.preview = None;
        // 清單游標跟著開的那個走（從搜尋開的也是），不然下一個 ↑↓ 會從奇怪的地方開始。
        if let Some(i) = self.chats.iter().position(|c| c.mid == mid) {
            self.selected = i;
        }
        self.input = self.drafts.remove(&mid).unwrap_or_default();
        self.caret = self.input.chars().count(); // 草稿回來時游標在最後
        let me = self.me.clone();
        self.open = Some(mid.clone());
        self.msgs.clear();
        self.sel = None;
        self.anim_play.clear(); // 預覽時播過的不算：進來就讓畫面上的動態貼圖再播一輪
        // 附件是掛給「剛才那個聊天室」的。帶到下一個聊天室，一個 Enter 就送錯人。
        self.attach = None;
        self.pending_mentions.clear();
        self.mention = None;
        self.unsend_armed = None;
        self.react_picker = false;
        self.reload_at = None;
        self.scroll = 0;
        self.busy = true;
        self.status = format!("載入 {name}…");
        self.open_name = name;
        // 未讀分隔線：先記下有幾則沒讀，第一份最新一頁回來時再找是哪一則（見 Messages）。
        self.unread_count = self.chats.iter().chain(self.all_chats.iter()).find(|c| c.mid == mid).map_or(0, |c| c.unread);
        self.unread_mark = None;
        self.reply_to = None; // 引言是回給剛才那個聊天室的
        // 進聊天室就是讀了：下面的 history 會請 daemon 標已讀，這裡先把清單上的數字清掉，
        // 不然要等下一次定期重整（最長一分鐘）徽章才會消失。
        if let Some(chat) = self.chats.iter_mut().find(|c| c.mid == mid) {
            chat.unread = 0;
        }
        // 按 Enter 進來是明確的動作：標已讀。上一個聊天室欠的已讀跟這個無關。
        self.owe_read = false;
        let seq = self.read_seq;
        let req = self.pages.open();
        self.loading = Some((req, self.status.clone()));
        self.spawn(move || match client::history(&mid, 40, None, true) {
            Ok(v) => Update::Messages(mid, req, model::parse_msgs(&v, &me), Some(seq)),
            Err(e) => Update::HeadFailed(mid, req, true, e),
        });
    }

    /// `/`：開搜尋。範圍是 state.json 裡的全部聊天室（含隱藏的），打字過濾都在本機做。
    fn start_search(&mut self) {
        self.search = Some(Search::default());
    }

    /// Ctrl-S：開訊息搜尋。打字停一下才跟 daemon 搜（見主迴圈）。
    fn start_msg_search(&mut self) {
        self.msg_search = Some(MsgSearch {
            query: String::new(),
            pick: 0,
            found: archive::Found::default(),
            searched: String::new(),
            dirty: None,
        });
    }

    /// 聊天室名稱。搜尋結果裡只有 mid；一對一的找不到時用發話者名字（就是對方）。
    fn chat_name(&self, mid: &str) -> Option<String> {
        self.chats.iter().chain(self.all_chats.iter()).find(|c| c.mid == mid).map(|c| c.name.clone())
    }

    /// 搜尋結果：名稱包含關鍵字（不分大小寫），維持「最近有動靜的在前」。
    fn search_hits(&self) -> Vec<&Chat> {
        let Some(search) = &self.search else { return vec![] };
        let q = search.query.to_lowercase();
        let pool = if self.all_chats.is_empty() { &self.chats } else { &self.all_chats };
        let mut hits: Vec<&Chat> = pool.iter().filter(|c| c.name.to_lowercase().contains(&q)).collect();
        hits.sort_by_key(|c| c.hidden); // 隱藏的排最後，跟面板一樣（穩定排序，其餘順序不動）
        hits
    }

    /// 有浮層蓋住對話（說明、搜尋、各種選單、看圖）。
    fn overlay_open(&self) -> bool {
        self.help
            || self.search.is_some()
            || self.msg_search.is_some()
            || self.path_prompt.is_some()
            || self.react_picker
            || self.mention.is_some()
            || self.cat_prompt.is_some()
            || self.theme_picker.is_some()
            || self.sticker_pick.is_some()
            || self.viewer.is_some()
    }

    /// 使用者現在真的在看開著的聊天室嗎？是才標已讀 —— 標了對方就看到「已讀」。
    fn viewing_open_chat(&self) -> bool {
        viewing(self.open.is_some(), self.focused, self.peeking().is_some(), self.overlay_open(), self.scroll)
    }

    /// 重讀開著的聊天室最新一頁。使用者正在看才順便標已讀；沒在看就只更新畫面，
    /// 並記下欠一次已讀（這一頁裡可能有沒讀的，例如斷線期間進來的），回來看時再標。
    fn reload_open(&mut self) {
        let Some(mid) = self.open.clone() else { return };
        let me = self.me.clone();
        let mark = self.viewing_open_chat();
        if !mark {
            self.owe(); // 推送裡的新訊息也走這裡
        }
        let seq = self.read_seq;
        let req = self.pages.reload();
        self.spawn(move || match client::history(&mid, 40, None, mark) {
            Ok(v) => Update::Messages(mid, req, model::parse_msgs(&v, &me), mark.then_some(seq)),
            Err(e) => Update::HeadFailed(mid, req, mark, e),
        });
    }

    fn owe(&mut self) {
        self.owe_read = true;
        self.read_seq += 1;
    }

    fn load_older(&mut self) {
        let (Some(mid), Some(first)) = (self.open.clone(), self.msgs.first().cloned()) else {
            return;
        };
        if self.busy {
            return;
        }
        let page = self.pages.page();
        if self.older_done == Some(page) {
            self.status = "沒有更舊的了".into();
            return;
        }
        self.busy = true;
        let me = self.me.clone();
        self.spawn(move || match client::history(&mid, 40, Some(&first.id), false) {
            Ok(v) => Update::Older(mid, page, model::parse_msgs(&v, &me)),
            Err(e) => Update::OlderFailed(mid, page, e),
        });
    }

    /// scroll 是「從最新往回跳過幾則」。往上滾到底時要停在最舊那則，
    /// 不然 end 會變 0、整個訊息區空白。
    fn clamp_scroll(&mut self) {
        let max = self.msgs.len().saturating_sub(1) as u16;
        if self.scroll > max {
            self.scroll = max;
        }
    }

    /// 捲動之後呼叫：夾限，並在接近最舊時預先往前抓一頁 ——
    /// 否則捲到頂就停住，使用者得記得按 g 才有更多。
    fn on_scrolled(&mut self) {
        self.clamp_scroll();
        if (self.scroll as usize) + 5 >= self.msgs.len() {
            self.load_older();
        }
    }

    /// Tab／Shift-Tab：在可開啟的訊息之間移動。從最新的開始往舊的走，走到頭就取消選取。
    fn move_cursor(&mut self, older: bool) {
        let len = self.msgs.len();
        let cur = self.cursor();
        // 每一則都能選：可以開的（↗）Enter 開，任何一則都能回表情，自己的能收回。
        let ok = |i: &usize| self.msgs[*i].kind != "UNSENT";
        let next = if older {
            (0..cur.unwrap_or(len)).rev().find(ok)
        } else {
            (cur.map_or(len, |c| c + 1)..len).find(ok)
        };
        self.select(next);
        // 選到畫面外的就捲過去，把它放在最底下。
        if let Some(i) = next {
            if !self.msg_rects.iter().any(|(_, idx)| *idx == i) {
                self.scroll = (len - 1 - i) as u16;
            }
        }
    }

    /// 開啟一則訊息：有原檔的下載後交給系統，否則開它的連結。
    fn open_msg(&mut self, i: usize) {
        let Some(m) = self.msgs.get(i) else { return };
        let audio = m.kind == "AUDIO";
        // 語音正在播：這一下是「停」。
        if audio && self.player.as_mut().is_some_and(|p| matches!(p.try_wait(), Ok(None))) {
            if let Some(mut p) = self.player.take() {
                let _ = p.kill();
                let _ = p.wait();
            }
            self.status = "已停止".into();
            return;
        }
        if m.kind == "STICKER" {
            // 貼圖：再播一次（靜態貼圖沒有動畫版，這下就沒事）。
            let id = m.id.clone();
            self.anim_play.insert(id, Instant::now());
        } else if m.kind == "IMAGE" && m.has_media {
            let id = m.id.clone();
            self.view_image(id);
        } else if m.has_media {
            let (Some(chat), id) = (self.msgs_chat(), m.id.clone()) else { return };
            self.status = "下載中…".into();
            self.spawn(move || {
                match client::download(&chat, &id)
                    .and_then(|v| v.get("path").and_then(Value::as_str).map(str::to_string).ok_or("daemon 沒回路徑".into()))
                {
                    Ok(path) if audio => Update::Play(path),
                    Ok(path) => Update::Downloaded(path),
                    Err(e) => Update::Error(e),
                }
            });
        } else if let Some(url) = m.link.clone() {
            self.status = system_open(&url);
        } else if let Some(r) = m.reply.clone() {
            // 沒有附件或連結的回覆：Enter 跳到被回覆的那則（在這一頁裡才找得到）。
            match self.msgs.iter().position(|x| x.id == r.id) {
                Some(j) => {
                    self.select(Some(j));
                    self.scroll = (self.msgs.len() - 1 - j) as u16;
                }
                None => self.status = "原訊息不在這一頁裡，往上捲可以載入更舊的".into(),
            }
        }
    }

    /// 在 TUI 裡全螢幕看一張圖。原檔下載與解碼在背景做（大圖解碼要好一陣子），好了才換上。
    fn view_image(&mut self, id: String) {
        let Some(chat) = self.msgs_chat() else { return };
        self.viewer = Some(Viewer { id: id.clone(), path: None, image: None });
        self.spawn(move || {
            let got = client::download(&chat, &id)
                .and_then(|v| v.get("path").and_then(Value::as_str).map(str::to_string).ok_or("daemon 沒回路徑".into()))
                .and_then(|path| {
                    let img = image::ImageReader::open(&path)
                        .map_err(|e| e.to_string())?
                        .with_guessed_format()
                        .map_err(|e| e.to_string())?
                        .decode()
                        .map_err(|e| format!("圖片解不開：{e}"))?;
                    Ok((path, img))
                });
            match got {
                Ok((path, img)) => Update::ImageReady(id, path, Box::new(img)),
                Err(e) => Update::Error(format!("看不了這張圖：{e}")),
            }
        });
    }

    /// 看圖時 ←→：這個聊天室的上一張／下一張圖（只算圖片訊息）。
    fn viewer_step(&mut self, older: bool) {
        let Some(v) = &self.viewer else { return };
        let Some(here) = self.msgs.iter().position(|m| m.id == v.id) else { return };
        let is_image = |m: &Msg| m.kind == "IMAGE" && m.has_media;
        let next = if older {
            self.msgs[..here].iter().rposition(is_image)
        } else {
            self.msgs[here + 1..].iter().position(is_image).map(|k| here + 1 + k)
        };
        match next {
            Some(i) => {
                self.select(Some(i)); // 關掉看圖時，游標停在最後看的那張
                let id = self.msgs[i].id.clone();
                self.view_image(id);
            }
            None => self.status = if older { "這是最早的一張".into() } else { "這是最新的一張".into() },
        }
    }

    fn save_stickers(&self) {
        let body: String = self.stickers.iter().map(|s| format!("{}\t{}\t{}\n", s.id, s.pkg, s.ver)).collect();
        let _ = std::fs::write(stickers_path(), body);
    }

    /// 送貼圖到開著的聊天室，並把它排到貼圖選單最前面。
    fn send_sticker(&mut self, st: model::Sticker) {
        let Some(mid) = self.open.clone() else { return };
        self.stickers.retain(|s| *s != st);
        self.stickers.insert(0, st.clone());
        self.stickers.truncate(STICKERS_MAX);
        self.save_stickers();
        self.status = "送出貼圖…".into();
        self.spawn(move || match client::send_sticker(&mid, &st) {
            Ok(_) => Update::Sent,
            Err(e) => Update::Error(format!("貼圖送不出去：{e}")),
        });
    }

    /// Ctrl-G：開貼圖選單。第一次開時跟 daemon 要擁有的貼圖組；縮圖畫到時才要（見 want_sticker_image）。
    fn open_sticker_picker(&mut self) {
        if self.open.is_none() {
            self.status = "先打開一個聊天室，再按 Ctrl-G 選貼圖".into();
            return;
        }
        self.sticker_pick = Some(0);
        // 「最近」是空的就直接從第一組擁有的貼圖開始。
        self.sticker_tab = if self.stickers.is_empty() && !self.packs.is_empty() { 1 } else { self.sticker_tab.min(self.packs.len()) };
        if self.packs.is_empty() {
            self.load_packs();
        }
    }

    /// 動態貼圖現在該畫的那一格，縮到 size。不是動態貼圖（或還沒解好）就是 None。
    /// start 是 None 就一直循環（選單）；有給就只播一輪，播完回 None，呼叫端畫回靜態圖。
    /// 每個大小的每一格只建一次 Protocol；之後每一幀只是挑一格畫。
    fn anim_frame(&mut self, id: &str, size: Size, start: Option<Instant>) -> Option<&Protocol> {
        let frames = self.anim_frames.get(id)?.clone();
        let key = (id.to_string(), size.width, size.height);
        if !self.anim_protos.contains_key(&key) {
            let protos: Vec<Protocol> = frames
                .iter()
                .filter_map(|(img, _)| self.picker.new_protocol(img.clone(), size, Resize::Fit(None)).ok())
                .collect();
            if protos.len() != frames.len() {
                return None;
            }
            self.anim_protos.insert(key.clone(), protos);
        }
        let total: u32 = frames.iter().map(|(_, d)| *d).sum::<u32>().max(1);
        let mut t = match start {
            Some(s) if s.elapsed().as_millis() >= total as u128 => return None,
            Some(s) => s.elapsed().as_millis() as u32,
            None => (self.anim_clock.elapsed().as_millis() % total as u128) as u32,
        };
        let mut idx = 0;
        for (i, (_, d)) in frames.iter().enumerate() {
            if t < *d {
                idx = i;
                break;
            }
            t -= d;
        }
        self.anim_protos.get(&key).and_then(|p| p.get(idx))
    }

    /// 選單目前這一頁的貼圖。
    fn sticker_page(&self) -> &[model::Sticker] {
        match self.sticker_tab {
            0 => &self.stickers,
            t => self.packs.get(t - 1).map_or(&[][..], |p| &p.stickers[..]),
        }
    }

    /// 畫到某張貼圖時才跟 daemon 要縮圖（一組 40 張，全部預先抓太多）。
    /// 圖檔網址在貼圖組的清單裡；清單還沒回來就等下一幀再要。
    fn want_sticker_image(&mut self, id: &str) {
        if self.sticker_imgs.contains_key(id) || self.sticker_pending.contains(id) {
            return;
        }
        let Some((url, animated)) = self.packs.iter().find_map(|p| p.art.get(id)).cloned() else {
            if !self.packs.is_empty() {
                self.sticker_imgs.insert(id.to_string(), None); // 不在擁有的貼圖組裡
            }
            return;
        };
        self.sticker_pending.insert(id.to_string());
        let id = id.to_string();
        self.spawn_media(Box::new(move || match client::image(&url) {
            Ok(v) => {
                let path = v.get("path").and_then(Value::as_str).unwrap_or("").to_string();
                // 動態貼圖：在這個背景執行緒順便把每一格解開（APNG 解碼要一點時間，不能卡畫面）。
                if animated {
                    if let Some(frames) = decode_apng(&path) {
                        return Update::StickerFrames(id, frames);
                    }
                }
                Update::StickerImage(id, path)
            }
            Err(_) => Update::StickerImage(id, String::new()),
        }));
    }

    /// 選中的那則：r 表情、d 收回。
    fn react_selected(&mut self, kind: &'static str) {
        let Some(m) = self.cursor().and_then(|i| self.msgs.get(i)) else { return };
        let id = m.id.clone();
        let Some(chat) = self.msgs_chat() else { return };
        self.react_picker = false;
        self.status = "送出表情…".into();
        self.spawn(move || match client::react(&chat, &id, kind) {
            Ok(_) => Update::Error(String::new()), // 成功不用說什麼；畫面靠推送回來的事件重讀
            Err(e) => Update::Error(format!("表情送不出去：{e}")),
        });
    }

    /// f：轉傳選中的訊息。先開聊天室選單，選好才送（見 forward_to）。
    fn start_forward(&mut self) {
        let Some(m) = self.cursor().and_then(|i| self.msgs.get(i)).cloned() else { return };
        let item = if let Some(id) = &m.sticker_id {
            match self.owned_sticker(id) {
                Ok(st) => Forward::Sticker(st),
                Err(e) => {
                    self.status = e;
                    return;
                }
            }
        } else if m.has_media {
            let Some(chat) = self.msgs_chat() else { return };
            Forward::File { chat, message_id: m.id.clone() }
        } else if m.kind == "NONE" && !m.text.is_empty() {
            Forward::Text(m.text.clone())
        } else {
            // FLEX 卡片要用 LINE 自己的格式重送，daemon 沒有這個指令。
            self.status = format!("這種訊息（{}）還不能轉傳", m.kind);
            return;
        };
        self.start_search();
        if let Some(search) = self.search.as_mut() {
            search.forward = Some(item);
        }
    }

    fn forward_to(&mut self, item: Forward, mid: String, name: String) {
        self.status = format!("轉傳到 {name}…");
        self.spawn(move || {
            let sent = match item {
                Forward::Text(text) => client::send(&mid, &text, serde_json::json!([])).map(|_| ()),
                Forward::Sticker(st) => client::send_sticker(&mid, &st).map(|_| ()),
                Forward::File { chat, message_id } => client::download(&chat, &message_id).and_then(|v| {
                    let path = v.get("path").and_then(Value::as_str).ok_or("daemon 沒回路徑")?.to_string();
                    client::send_file(&mid, &path).map(|_| ())
                }),
            };
            match sent {
                Ok(()) => Update::Status(format!("已轉傳到 {name}")),
                Err(e) => Update::Error(format!("轉傳失敗：{e}")),
            }
        });
    }

    /// R：回覆選中的那則。輸入框上面出現引言，Enter 送出。跟面板一樣，收回的與系統事件不能回。
    fn start_reply(&mut self) {
        let Some(m) = self.cursor().and_then(|i| self.msgs.get(i)) else { return };
        if m.id.is_empty() || m.kind == "UNSENT" || m.kind == "CHATEVENT" || m.kind == "POSTNOTIFICATION" {
            self.status = "這則不能回覆".into();
            return;
        }
        let who = if m.mine { "我" } else { m.from_name.as_str() };
        // 圖片與貼圖拿到圖之後文字是空的（見 set_media）：引言用跟面板一樣的標示。
        let body = match (m.text.is_empty(), m.kind.as_str()) {
            (true, "IMAGE") => "[圖片]",
            (true, "STICKER") => "[貼圖]",
            _ => m.text.as_str(),
        };
        self.reply_to = Some(model::Reply { id: m.id.clone(), quote: model::quote_text(who, body) });
        // 取消選取：接下來打的字要進輸入框，不是被當成 r／d／f 這些鍵。
        self.sel = None;
        self.status.clear();
    }

    /// Ctrl-X：隱藏聊天室，或把隱藏的放回清單（daemon 的 hide／unhide）。清單照樣靠 state.json 更新。
    /// search_next：在 `/` 的結果裡做的話，接替它位置的那一筆（隱藏時）。
    fn toggle_hidden(&mut self, mid: String, name: String, hide: bool, search_next: Option<String>) {
        // 隱藏開著的那個：跟面板一樣回到清單，不要留在一個清單上已經沒有的聊天室裡。
        if hide && self.open.as_deref() == Some(mid.as_str()) {
            self.leave_chat();
        }
        let on_cursor = self.chats.get(self.selected).is_some_and(|c| c.mid == mid);
        self.hide_anchor = Some(HideAnchor {
            changed: mid.clone(),
            hide,
            list: if hide && on_cursor { self.neighbor_in_list(&mid) } else { None },
            search: if hide { search_next } else { Some(mid.clone()) },
        });
        self.spawn(move || match client::set_hidden(&mid, hide) {
            Ok(_) if hide => Update::Status(format!("已隱藏 {name}（/ 搜尋找得到，Ctrl-X 取消隱藏）")),
            Ok(_) => Update::Status(format!("已取消隱藏 {name}")),
            Err(e) => Update::Error(format!("{}失敗：{e}", if hide { "隱藏" } else { "取消隱藏" })),
        });
    }

    fn unsend_selected(&mut self) {
        let Some(m) = self.cursor().and_then(|i| self.msgs.get(i)) else { return };
        if !m.mine {
            self.status = "只能收回自己的訊息".into();
            return;
        }
        let id = m.id.clone();
        let Some(chat) = self.msgs_chat() else { return };
        // 收回是送不回來的：第一下只提示，同一則再按一次才送。
        if self.unsend_armed.as_deref() != Some(id.as_str()) {
            self.unsend_armed = Some(id);
            self.status = "再按一次 d 收回這則（LINE 只能收回 24 小時內的）".into();
            return;
        }
        self.unsend_armed = None;
        self.status = "收回中…".into();
        self.spawn(move || match client::unsend(&chat, &id) {
            Ok(_) => Update::Error(String::new()),
            Err(e) => Update::Error(format!("收回失敗：{e}")),
        });
    }

    /// 打 @：開成員選單。群組的成員第一次用時才跟 daemon 要。
    fn start_mention(&mut self) {
        let Some(chat) = self.open.clone() else { return };
        self.mention = Some(Search::default());
        if !self.members.contains_key(&chat) {
            self.spawn(move || match client::members(&chat) {
                Ok(v) => Update::Members(
                    chat,
                    v.as_array()
                        .map(|a| {
                            a.iter()
                                .map(|m| {
                                    let s = |k| m.get(k).and_then(Value::as_str).unwrap_or("").to_string();
                                    (s("mid"), s("name"))
                                })
                                .collect()
                        })
                        .unwrap_or_default(),
                ),
                Err(e) => Update::Error(format!("成員載入失敗：{e}")),
            });
        }
    }

    /// 成員選單的候選：名稱包含已經打的字。
    fn mention_hits(&self) -> Vec<(String, String)> {
        let (Some(m), Some(chat)) = (&self.mention, &self.open) else { return vec![] };
        let q = m.query.to_lowercase();
        self.members
            .get(chat)
            .map(|list| list.iter().filter(|(_, n)| n.to_lowercase().contains(&q)).cloned().collect())
            .unwrap_or_default()
    }

    /// 在背景用 mpv 播語音（不開視窗）。沒有 mpv 就交給系統的預設程式。
    fn play(&mut self, path: &str) {
        if let Some(mut p) = self.player.take() {
            let _ = p.kill();
            let _ = p.wait();
        }
        let spawned = Command::new("mpv")
            .args(["--no-video", "--really-quiet", "--"])
            .arg(path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        match spawned {
            Ok(child) => {
                self.player = Some(child);
                self.status = "▶ 播放中（再按一次停止）".into();
            }
            Err(_) => self.status = system_open(path),
        }
    }

    fn send_input(&mut self) {
        let text = self.input.trim().to_string();
        let Some(mid) = self.open.clone() else { return };
        let attach = self.attach.take();
        if text.is_empty() && attach.is_none() {
            return;
        }
        let input = std::mem::take(&mut self.input);
        self.caret = 0;
        let picked = std::mem::take(&mut self.pending_mentions);
        let mentions = mention_spans(&text, &picked);
        // 引言跟著文字走；只送附件時留著，等下一句。
        let reply = if text.is_empty() { None } else { self.reply_to.take() };
        self.status = "傳送中…".into();
        // 附件與文字分開送，附件先：LINE 沒有「圖片加說明」這種單一訊息。
        // 送不出去的那部分原封不動還回去（見 SendFailed），不要讓人重打一次。
        self.spawn(move || {
            let failed = |attach: Option<String>, error: String| Update::SendFailed { chat: mid.clone(), input: input.clone(), mentions: picked.clone(), attach, reply: reply.clone(), error };
            if let Some(path) = &attach {
                if let Err(e) = client::send_file(&mid, path) {
                    return failed(attach.clone(), e);
                }
            }
            if !text.is_empty() {
                let sent = match &reply {
                    Some(r) => client::reply(&mid, &text, &r.id, mentions),
                    None => client::send(&mid, &text, mentions),
                };
                if let Err(e) = sent {
                    // 附件已經送出去了，只還字。
                    return failed(None, e);
                }
            }
            Update::Sent
        });
    }

    /// 把一個檔案掛成附件。給的可以是路徑、~ 開頭的路徑、或 file:// 網址。
    fn attach_file(&mut self, raw: &str) -> bool {
        let path = local_path(raw);
        if Path::new(&path).is_file() {
            self.status = "已附加，Enter 送出".into();
            self.attach = Some(path);
            true
        } else {
            self.status = format!("找不到檔案：{}", fit(raw.trim(), 50));
            false
        }
    }

    /// Ctrl-V：依序看剪貼簿裡有沒有「複製的檔案」、圖片、文字。
    fn paste(&mut self) {
        match clipboard() {
            Clip::File(path) => {
                self.attach_file(&path);
            }
            Clip::Image(path) => {
                self.status = "已附加剪貼簿的圖片，Enter 送出".into();
                self.attach = Some(path);
            }
            Clip::Text(text) => self.paste_text(&text),
            Clip::Empty => self.status = "剪貼簿是空的（或讀不到，需要 wl-paste）".into(),
        }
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
    fn on_paste(&mut self, text: String) {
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

    fn apply(&mut self, u: Update) {
        match u {
            Update::State(snap) => {
                // 連得上 socket 不代表有登入：daemon 重啟後憑證失效、被踢下線都會在這裡看到。
                // 主迴圈看到 needs_login 就切去登入畫面。
                self.needs_login = snap.me.is_none();
                // 選取要跟著聊天室走，不是跟著位置。state.json 每次有新訊息都會重寫，期間誰收到
                // 新訊息誰就排到前面 —— 只記位置的話，選取會自己跳到別的聊天室，右邊的預覽也跟著換
                // （「沒人碰，TUI 自己換了聊天室」就是這個）。所以先記住是哪一個，換完再找回來（set_chats）。
                // 比推送來的聊天室列舊的檔案不能蓋過去（docs/protocol.md 的 Push frames）。
                let first = self.chats_rev.is_none();
                if self.newer_chats(&snap.boot, snap.revision) {
                    self.set_chats(snap.chats);
                    if first {
                        self.status.clear();
                    }
                }
            }
            Update::ChatRow(boot, revision, row) => {
                if self.newer_chats(&boot, revision) {
                    let mut all = self.all_chats.clone();
                    match all.iter_mut().find(|c| c.mid == row.mid) {
                        Some(c) => *c = row,
                        None => all.insert(0, row),
                    }
                    self.set_chats(all);
                }
            }
            Update::Downloaded(path) => self.status = system_open(&path),
            Update::StickerPacks(p) => {
                self.packs_loading = false;
                self.packs = match p {
                    Ok(p) => p,
                    Err(e) => {
                        self.status = e;
                        return;
                    }
                };
                if self.sticker_pick.is_some() && self.sticker_tab == 0 && self.stickers.is_empty() && !self.packs.is_empty() {
                    self.sticker_tab = 1;
                }
            }
            Update::StickerFrames(id, frames) => {
                self.sticker_pending.remove(&id);
                // 選單的靜態縮圖用第一格，動畫另外畫（見 anim_frame）。
                let first = frames[0].0.clone();
                let proto = self.picker.new_protocol(first, Size::new(STICKER_CELL.0 - 2, STICKER_CELL.1 - 1), Resize::Fit(None)).ok();
                self.sticker_imgs.insert(id.clone(), proto);
                self.anim_frames.insert(id, std::rc::Rc::new(frames));
            }
            Update::StickerImage(id, path) => {
                self.sticker_pending.remove(&id);
                let proto = image::ImageReader::open(&path)
                    .ok()
                    .and_then(|r| r.with_guessed_format().ok())
                    .and_then(|r| r.decode().ok())
                    .and_then(|img| self.picker.new_protocol(img, Size::new(STICKER_CELL.0 - 2, STICKER_CELL.1 - 1), Resize::Fit(None)).ok());
                self.sticker_imgs.insert(id, proto);
            }
            Update::ImageReady(id, path, img) => {
                // 等的這段時間可能已經關掉、或換到別張了。
                if let Some(v) = self.viewer.as_mut().filter(|v| v.id == id) {
                    v.path = Some(path);
                    v.image = Some(self.picker.new_resize_protocol(*img));
                }
            }
            Update::Members(chat, list) => {
                self.members.insert(chat, list);
            }
            Update::Event(kind, data) => self.on_event(&kind, &data),
            Update::Play(path) => self.play(&path),
            Update::Online(up) => {
                self.online = up;
                // （重新）接上，或 daemon 重啟過：斷線期間的推送收不到了，清單與開著的聊天室重讀一次。
                // 重新接上的也可能是剛重啟、還沒登入的 daemon —— state.json 會說。
                if up {
                    self.load_chats();
                    self.reload_open();
                }
            }
            Update::MediaPath(id, path, frames) => {
                if let Some((url, frames)) = frames {
                    self.anim_frames.insert(url, std::rc::Rc::new(frames));
                }
                let Some(path) = path else { return };
                self.media_paths.insert(id.clone(), Some(path.clone()));
                for m in self.msgs.iter_mut().chain(self.peek_cache.values_mut().flatten()).filter(|m| m.id == id) {
                    set_media(m, &path);
                }
            }
            Update::MsgHits(query, found) => {
                if let Some(ms) = self.msg_search.as_mut().filter(|ms| ms.query == query) {
                    ms.found = found;
                    ms.searched = query;
                    ms.pick = 0;
                }
            }
            // 回來時游標可能已經移走、或已經開了聊天室 —— 那就是過期的，丟掉。
            Update::Preview(mid, seq, mut m) => {
                // 最新的那個預覽讀到了：它之前報的錯（如果還掛在狀態列）收掉。
                if seq == self.preview_seq {
                    if let Some((_, e)) = self.preview_failed.take_if(|(f, _)| *f == mid) {
                        if self.status == e {
                            self.status.clear();
                        }
                    }
                }
                self.fetch_media(&mid, &mut m);
                // 游標已經移走也照樣留著：等一下回來看就不用再抓。
                self.peek_cache.insert(mid.clone(), m.clone());
                let still = self.open.is_none() && self.chats.get(self.selected).is_some_and(|c| c.mid == mid);
                if still {
                    self.msgs = m;
                    self.scroll = 0;
                    self.busy = false;
                }
            }
            // 過期的回覆：已經換到別的聊天室（它欠的已讀下次打開時會標），或畫面上已經是更新的一頁
            // （例如 A → B → 再回 A，第一次開 A 的回覆才到）。丟掉；它掛的「載入 X…」也擦掉。
            Update::Messages(chat, req, ..) | Update::HeadFailed(chat, req, ..)
                if self.open.as_deref() != Some(chat.as_str()) || !self.pages.fresh(req) =>
            {
                if let Some((_, text)) = self.loading.take_if(|(r, _)| *r == req) {
                    if self.status == text {
                        self.status.clear();
                    }
                }
            }
            Update::Older(chat, page, _) | Update::OlderFailed(chat, page, _)
                if self.open.as_deref() != Some(chat.as_str()) || self.pages.page() != page => {}
            Update::Messages(chat, req, mut m, marked) => {
                self.pages.shown(req);
                self.loading = None;
                // 只認開聊天室後的第一份：之後的重讀（新訊息進來）再算會把分隔線一路往下推。
                if self.unread_count > 0 {
                    self.unread_mark = model::first_unread_index(&m, self.unread_count).map(|i| m[i].id.clone());
                    self.unread_count = 0;
                }
                // 標已讀成功：送出之後沒再欠新的才算還清。
                if marked == Some(self.read_seq) {
                    self.owe_read = false;
                }
                self.fetch_media(&chat, &mut m);
                self.msgs = m; // 選取是記 id 的：那則還在就還選著
                self.busy = false;
                self.status.clear();
            }
            Update::Older(chat, page, m) => {
                self.busy = false;
                // before 會把錨點那則一起回傳，去重才不會多一筆。
                let known: Vec<String> = self.msgs.iter().map(|x| x.id.clone()).collect();
                let mut fresh: Vec<Msg> = m.into_iter().filter(|x| !known.contains(&x.id)).collect();
                if fresh.is_empty() {
                    self.older_done = Some(page);
                    self.status = "沒有更舊的了".into();
                } else {
                    self.fetch_media(&chat, &mut fresh);
                    let mut merged = fresh;
                    merged.extend(self.msgs.drain(..));
                    self.msgs = merged;
                }
            }
            Update::Incoming(chat, mut msg) => {
                let is_open = self.open.as_deref() == Some(chat.as_str());
                let mut name = chat.clone();
                match self.chats.iter().position(|c| c.mid == chat) {
                    Some(i) => {
                        // 移到最上面。selected 是索引，清單動了要跟著修，
                        // 不然游標會默默換到另一個聊天室。
                        let mut c = self.chats.remove(i);
                        c.last_text = msg.text.replace('\n', " ");
                        c.last_from = msg.from_name.clone();
                        c.last_time = msg.time;
                        if !msg.mine && !(is_open && self.viewing_open_chat()) {
                            c.unread += 1;
                        }
                        name = c.name.clone();
                        self.chats.insert(0, c);
                        if i == self.selected {
                            self.selected = 0;
                        } else if i > self.selected {
                            self.selected += 1;
                        }
                        self.sort_sections();
                    }
                    // 不在清單裡（新聊天室）—— 整個重讀。
                    None => self.load_chats(),
                }
                // daemon 只要有面板連著就不發桌面通知（TUI 的推送連線也算），所以這裡要自己發；
                // 靜音與隱藏的聊天室照 daemon 的規則不發。
                self.peek_cache.remove(&chat);
                if self.preview.as_deref() == Some(chat.as_str()) {
                    self.preview = None; // 下一輪 update_preview 會重抓
                }
                let quiet = self.all_chats.iter().any(|c| c.mid == chat && (c.muted || c.hidden));
                if should_notify(&msg, is_open, self.focused) && !quiet {
                    notify(&name, &msg);
                }
                if is_open && !msg.mine && !self.viewing_open_chat() {
                    self.owe();
                }
                if is_open && self.scroll == 0 {
                    // 重讀而不是直接 append：順便標已讀，已讀數與表情也一起對齊。
                    self.reload_open();
                } else if is_open && !self.msgs.iter().any(|m| m.id == msg.id) {
                    // 正在往回看歷史：重讀會把載入的舊訊息丟掉，所以只接在後面，
                    // scroll 加一讓畫面停在原處。
                    self.fetch_media(&chat, std::slice::from_mut(&mut msg));
                    self.msgs.push(msg);
                    self.scroll += 1;
                }
            }
            Update::Sent => {
                self.status.clear();
                // 推送也會帶回自己送的那則，這裡先丟，免得推送晚到時回清單看到舊的。
                if let Some(mid) = &self.open {
                    self.peek_cache.remove(mid);
                }
                // 自己送的訊息也會從 listen() 回來，但重讀一次不用等那一拍。
                self.reload_open();
            }
            Update::Status(text) => self.status = text,
            Update::SendFailed { chat, input, mentions, attach, reply, error } => {
                // 還在同一個聊天室、而且還沒打新的字或掛新的附件：放回輸入框。否則不蓋掉，只說一聲。
                let untouched = self.open.as_deref() == Some(chat.as_str()) && self.input.is_empty() && self.attach.is_none();
                self.status = if untouched {
                    self.caret = input.chars().count();
                    self.input = input;
                    self.pending_mentions = mentions;
                    self.attach = attach;
                    if reply.is_some() {
                        self.reply_to = reply;
                    }
                    format!("沒送出去（內容放回輸入框了）：{error}")
                } else {
                    let name = self.all_chats.iter().find(|c| c.mid == chat).map_or(chat.as_str(), |c| c.name.as_str());
                    format!("沒送出去（{name}）：{error}")
                };
            }
            Update::Error(e) if self.viewer.as_ref().is_some_and(|v| v.image.is_none()) && !e.is_empty() => {
                self.viewer = None; // 載入失敗：關掉空白的看圖畫面，錯誤顯示在狀態列
                self.status = e;
            }
            Update::HeadFailed(_, req, mark, e) => {
                if mark {
                    self.owe();
                }
                if self.loading.take_if(|(r, _)| *r == req).is_some() {
                    self.busy = false; // 開聊天室的那一次失敗：不要一直顯示載入中
                }
                self.status = e;
            }
            Update::OlderFailed(_, _, e) => {
                self.busy = false;
                self.status = e;
            }
            Update::PreviewFailed(mid, seq, e) => {
                // 只有最新的那個請求、而且右邊現在還是它，才說；清單上的「載入中」是它掛的才收掉。
                if seq == self.preview_seq && self.preview_target().as_deref() == Some(mid.as_str()) {
                    if self.open.is_none() {
                        self.busy = false;
                    }
                    self.status = e.clone();
                    self.preview_failed = Some((mid, e));
                }
            }
            Update::Error(e) => {
                self.busy = false;
                self.status = e;
            }
        }
    }
}

/// 訊息的圖拿到了：填上路徑。圖片與貼圖的「[圖片]」只是還沒拿到圖時的標示，拿掉。
fn set_media(m: &mut Msg, path: &str) {
    m.media_path = Some(path.to_string());
    if m.kind == "IMAGE" || m.kind == "STICKER" {
        m.text.clear();
    }
}

/// 依字元數截斷（不是 byte）—— 中文一個字算一個，切在 byte 邊界會 panic。
/// 送出時把挑過的 @ 換算成 LINE 要的位置（UTF-16 索引）。挑了卻在送出前刪掉的就不算；
/// 同一個人提及兩次就各算一次（依序往後找）。
fn mention_spans(text: &str, picked: &[(String, String)]) -> Value {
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
    /// 圖片內容，已經存成檔案。
    Image(String),
    Text(String),
    Empty,
}

/// 讀剪貼簿。終端機的貼上只會送文字，圖片與「複製的檔案」要自己問。
/// ponytail: 只支援 Wayland（wl-paste）。X11 要 xclip、macOS 要 pngpaste，用到再加；
/// 複製了多個檔案時只取第一個。
fn clipboard() -> Clip {
    let run = |args: &[&str]| {
        Command::new("wl-paste").args(args).stderr(Stdio::null()).output().ok().map(|o| o.stdout)
    };
    let types = String::from_utf8_lossy(&run(&["--list-types"]).unwrap_or_default()).into_owned();
    let has = |mime: &str| types.lines().any(|t| t == mime);

    if has("text/uri-list") {
        let list = String::from_utf8_lossy(&run(&["--type", "text/uri-list"]).unwrap_or_default()).into_owned();
        if let Some(uri) = list.lines().find(|l| l.starts_with("file://")) {
            return Clip::File(uri.trim().to_string());
        }
    }
    for (mime, ext) in [("image/png", "png"), ("image/jpeg", "jpg"), ("image/webp", "webp"), ("image/gif", "gif")] {
        if !has(mime) {
            continue;
        }
        let bytes = run(&["--type", mime]).unwrap_or_default();
        let dir = client::state_dir().join("media");
        let path = dir.join(format!("paste-{}.{ext}", now_ms()));
        if !bytes.is_empty() && std::fs::create_dir_all(&dir).is_ok() && std::fs::write(&path, bytes).is_ok() {
            // 跟 daemon 的媒體快取一樣只給自己讀。
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
            }
            return Clip::Image(path.to_string_lossy().into_owned());
        }
    }
    match run(&["--no-newline", "--type", "text"]) {
        Some(bytes) if !bytes.is_empty() => Clip::Text(String::from_utf8_lossy(&bytes).into_owned()),
        _ => Clip::Empty,
    }
}

/// 把使用者給的東西變成本機路徑：去掉 file://（並解開 %XX，中文檔名在 URI 裡都是編碼過的）、
/// 展開開頭的 ~。
fn local_path(raw: &str) -> String {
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

fn percent_decode(s: &str) -> String {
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
fn complete_path(input: &str) -> (String, Vec<String>) {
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

fn human_size(bytes: u64) -> String {
    match bytes {
        b if b < 1024 => format!("{b} B"),
        b if b < 1024 * 1024 => format!("{} KB", b.div_ceil(1024)),
        b => format!("{:.1} MB", b as f64 / 1048576.0),
    }
}

/// 把檔案或網址交給系統的預設程式，回傳要顯示在狀態列的字。
/// 輸出全部丟掉：xdg-open 往終端機寫任何東西都會把畫面弄花。
fn system_open(target: &str) -> String {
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

/// 換滑鼠指標的形狀（OSC 22，名稱同 CSS cursor）。ghostty、kitty、foot 認得，
/// 不認得的終端機會安靜忽略。
fn set_pointer(shape: &str) {
    let mut out = stdout();
    let _ = write!(out, "\x1b]22;{shape}\x1b\\");
    let _ = out.flush();
}

/// 折行後佔幾列。ratatui 的 Wrap 以字詞為單位折，寬字元塞不下時也會提早換行，
/// ponytail: 這裡用「寬度 − 1」當每列容量留一點餘裕，不重做一遍它的折行。
/// 英文長句仍可能少算一列，最後一行會被切掉；真的常遇到再改用 Paragraph::line_count。
fn wrapped_rows(text: &str, width: u16) -> u16 {
    let cap = width.saturating_sub(1).max(1) as usize;
    text.lines()
        .map(|l| Line::from(l).width().div_ceil(cap).max(1) as u16)
        .sum::<u16>()
        .max(1)
}

const PEEK_HINT: &str = "預覽中：Enter 進入，Esc 回到原本的聊天室";

/// 輸入框的字或游標動了（打字、刪字、移游標、貼上）：取消選中的訊息。選了一則之後只要一開始打字，
/// R／r／d／f／s 就只是字，不會半路變成回覆或收回。選好訊息再按 R（輸入框裡原本就有字也行）不受影響。
fn selection_after_edit<T>(sel: Option<T>, before: (&str, usize), now: (&str, usize)) -> Option<T> {
    if before == now { sel } else { None }
}

/// 選中的訊息（聊天室, id）在畫面上那份訊息裡第幾則。畫面上是別的聊天室、或那則不在了：None。
fn resolve_selection<'a>(sel: Option<(&str, &str)>, shown_chat: Option<&str>, mut ids: impl Iterator<Item = &'a str>) -> Option<usize> {
    let (chat, id) = sel?;
    if shown_chat != Some(chat) {
        return None;
    }
    ids.position(|x| x == id)
}

/// 清單換了之後，原本選中的聊天室在新結果裡第幾筆。不在了就是 None —— 不退回別筆。
fn repick(mid: &str, hits: &[String]) -> Option<usize> {
    hits.iter().position(|m| m == mid)
}

/// 有沒有在看開著的聊天室：開著、焦點、沒預覽別的、沒浮層、捲在最底下（跟面板的 viewingChat() 同義）。
fn viewing(open: bool, focused: bool, peeking: bool, overlay: bool, scroll: u16) -> bool {
    open && focused && !peeking && !overlay && scroll == 0
}

/// 要不要補標欠著的已讀：只在「沒在看 → 在看」那一下。一直在看就不重送，daemon 掛了也不會被每一幀打一次。
fn retry_read(owed: bool, viewing_now: bool, was_viewing: bool) -> bool {
    owed && viewing_now && !was_viewing
}

/// 這則新訊息要不要跳桌面通知。
fn should_notify(msg: &Msg, is_open: bool, focused: bool) -> bool {
    // 自己發的（包含從手機發的）不通知；正盯著那個聊天室看也不通知。
    !msg.mine && !(focused && is_open)
}

/// 桌面通知：OSC 9，由終端機自己轉成系統通知，不用另外叫 notify-send。
/// ponytail: 只送 OSC 9（ghostty、WezTerm、iTerm2 認得）。kitty 要 OSC 99、foot 要
/// OSC 777，那些終端機上這行會被安靜忽略；真的要用再依 TERM 分流。
fn notify(chat: &str, msg: &Msg) {
    let who = if msg.from_name.is_empty() || msg.from_name == chat {
        chat.to_string()
    } else {
        format!("{chat}｜{}", msg.from_name)
    };
    // 訊息內文是別人寫的，直接塞進 escape sequence 等於讓對方對你的終端機下指令。
    // 控制字元全部拿掉（含 ESC 與 BEL，後者會提前結束這個 OSC）。
    let body: String = format!("{who}：{}", fit(&msg.text, 80))
        .chars()
        .filter(|c| !c.is_control())
        .collect();
    let mut out = stdout();
    let _ = write!(out, "\x1b]9;{body}\x07");
    let _ = out.flush();
}

/// 依顯示寬度折行（寬字元算兩格），每段不超過 max。說明文字是中文，沒有空白可以斷，所以按字切。
fn wrap_width(s: &str, max: usize) -> Vec<String> {
    let mut out = vec![String::new()];
    let mut used = 0;
    for c in s.chars() {
        let w = c.width().unwrap_or(0);
        if used + w > max && used > 0 {
            out.push(String::new());
            used = 0;
        }
        if let Some(last) = out.last_mut() {
            last.push(c);
        }
        used += w;
    }
    out
}

/// 截到顯示寬度 max 以內（寬字元算兩格），放不下就補 …
fn fit(s: &str, max: usize) -> String {
    if s.width() <= max {
        return s.to_string();
    }
    let mut out = String::new();
    let mut used = 0;
    for c in s.chars() {
        let w = c.width().unwrap_or(0);
        if used + w + 1 > max {
            break;
        }
        out.push(c);
        used += w;
    }
    out + "…"
}

/// 把網址標成底線＋強調色，看得出哪裡點得開。
fn rich(text: &str, accent: Color) -> Text<'static> {
    let link = Style::new().fg(accent).add_modifier(Modifier::UNDERLINED);
    text.lines()
        .map(|l| {
            let mut spans = Vec::new();
            let mut rest = l;
            while let Some(at) = [rest.find("https://"), rest.find("http://")].into_iter().flatten().min() {
                let end = rest[at..].find(char::is_whitespace).map_or(rest.len(), |e| at + e);
                spans.push(Span::raw(rest[..at].to_string()));
                spans.push(Span::styled(rest[at..end].to_string(), link));
                rest = &rest[end..];
            }
            spans.push(Span::raw(rest.to_string()));
            Line::from(spans)
        })
        .collect::<Vec<_>>()
        .into()
}

/// 發話者的顏色。同一個名字永遠同一色，群組裡才分得出誰是誰。
fn sender_color(name: &str) -> Color {
    const PALETTE: [Color; 8] = [
        Color::Cyan,
        Color::Magenta,
        Color::Yellow,
        Color::Blue,
        Color::LightRed,
        Color::LightCyan,
        Color::LightMagenta,
        Color::LightBlue,
    ];
    let h = name.bytes().fold(0usize, |a, b| a.wrapping_mul(31).wrapping_add(b as usize));
    PALETTE[h % PALETTE.len()]
}

/// 視窗寬度在這以內就改成單欄，清單與對話二選一。
const NARROW_COLS: u16 = 50;

/// 大頭貼的寬度（格）。高度固定兩列，格子大約是 1:2，所以畫出來接近正方形。
const AVATAR_W: u16 = 4;

/// 畫一張大頭貼。同一張圖只解一次（依 mid 快取，訊息區與清單共用 —— 一對一聊天室的
/// mid 就是對方的 mid）。沒有照片就畫名字的第一個字，底色用 color。
#[allow(clippy::too_many_arguments)]
fn draw_avatar(
    f: &mut Frame,
    cache: &mut HashMap<String, Option<Protocol>>,
    picker: &Picker,
    slot: Rect,
    key: &str,
    path: Option<&str>,
    name: &str,
    color: Color,
    on_color: Color,
) {
    if let Some(path) = path.filter(|_| !cache.contains_key(key)) {
        // with_guessed_format：快取檔沒有副檔名，要看內容判斷格式。
        let proto = image::ImageReader::open(path)
            .ok()
            .and_then(|r| r.with_guessed_format().ok())
            .and_then(|r| r.decode().ok())
            .and_then(|img| picker.new_protocol(img, Size::new(AVATAR_W, 2), Resize::Fit(None)).ok());
        cache.insert(key.to_string(), proto);
    }
    match cache.get(key) {
        Some(Some(proto)) => f.render_widget(ratatui_image::Image::new(proto), slot),
        _ => {
            let initial = name.chars().next().unwrap_or('?');
            f.render_widget(
                Paragraph::new(format!(" {initial}"))
                    .style(Style::new().fg(on_color).bg(color).add_modifier(Modifier::BOLD)),
                slot,
            );
        }
    }
}

thread_local! {
    /// 這一幀的主題配色。dim()／pane() 是到處都在用的小函式，不想每個呼叫都多帶一個參數，
    /// 所以 draw() 開頭設一次。
    static PALETTE: std::cell::RefCell<Option<theme::Theme>> = const { std::cell::RefCell::new(None) };
}

fn palette<T>(f: impl FnOnce(&theme::Theme) -> T) -> Option<T> {
    PALETTE.with(|p| p.borrow().as_ref().map(f))
}

/// 次要文字。主題有給次要文字的顏色就用它，否則用終端機的「暗淡」效果。
fn dim() -> Style {
    match palette(|t| t.muted).flatten() {
        Some(c) => Style::new().fg(c),
        None => Style::new().add_modifier(Modifier::DIM),
    }
}

/// 主題的底色與文字色（沒設就是終端機自己的）。浮層 Clear 之後要靠它把底色補回來。
fn base() -> Style {
    let mut s = Style::new();
    if let Some(bg) = palette(|t| t.bg).flatten() {
        s = s.bg(bg);
    }
    if let Some(fg) = palette(|t| t.text).flatten() {
        s = s.fg(fg);
    }
    s
}

/// 面板外框：圓角，焦點所在的那個用強調色。
fn pane(title: Line<'static>, active: bool, accent: Color) -> Block<'static> {
    Block::bordered()
        .border_type(BorderType::Rounded)
        .border_style(match (active, palette(|t| t.border).flatten()) {
            (true, _) => Style::new().fg(accent),
            (false, Some(c)) => Style::new().fg(c),
            (false, None) => dim(),
        })
        .style(base())
        .title(title)
}

/// 底下那行按鍵提示：鍵名加粗、說明調暗。
fn keys(pairs: &[(&'static str, &'static str)]) -> Line<'static> {
    let mut spans = Vec::new();
    for (key, what) in pairs {
        spans.push(Span::styled(*key, Style::new().add_modifier(Modifier::BOLD)));
        spans.push(Span::styled(format!(" {what}   "), dim()));
    }
    Line::from(spans)
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

fn draw(f: &mut Frame, app: &mut App) {
    PALETTE.with(|p| *p.borrow_mut() = Some(app.theme.clone()));
    // 主題有底色就先鋪滿整個畫面；沒有（終端機主題）就什麼都不畫，用終端機自己的背景。
    if app.theme.bg.is_some() {
        f.render_widget(Block::new().style(base()), f.area());
    }
    // 上面左右兩欄（清單｜訊息＋輸入列），最底下一整條狀態列。
    let rows = Layout::vertical([Constraint::Min(4), Constraint::Length(1)]).split(f.area());
    let in_chat = app.open.is_some();
    // 窄視窗（50 欄以內）放不下兩欄：一次只顯示一邊，沒開聊天室時是清單，開了就是對話，
    // Esc 回清單。另一邊的寬度是 0 —— 照樣走過下面的繪製，只是什麼都畫不出來。
    // tight：視窗真的窄，狀態列的字也要省。single：一次只顯示一邊（窄，或使用者把清單藏起來）。
    let tight = f.area().width <= NARROW_COLS;
    let narrow = tight || app.sidebar == Sidebar::Hidden;
    app.narrow = narrow;
    let compact = app.sidebar == Sidebar::Names && !narrow;
    let cols = Layout::horizontal(match (narrow, in_chat) {
        (true, true) => [Constraint::Length(0), Constraint::Min(0)],
        (true, false) => [Constraint::Min(0), Constraint::Length(0)],
        (false, _) => [Constraint::Length(if compact { 22 } else { 34 }), Constraint::Min(20)],
    })
    .split(rows[0]);
    // 右欄：訊息、回覆的引言（有的時候一行）、輸入框。
    let quoting = in_chat && app.reply_to.is_some() && app.peeking().is_none();
    let right = Layout::vertical([Constraint::Min(3), Constraint::Length(u16::from(quoting)), Constraint::Length(3)]).split(cols[1]);
    let accent = app.theme.accent;
    let on_accent = app.theme.on_accent;
    let selection = app.theme.selection;

    // ---------------------------------------------------------------- 聊天室清單
    // 兩行一筆：名稱＋時間，底下預覽＋未讀徽章。收窄時一行一筆：名稱＋未讀徽章。
    // 分區之間插一列標題；收合的分區只剩標題。每一列是什麼記在 rows（滑鼠與大頭貼用）。
    let list_w = cols[0].width.saturating_sub(2) as usize;
    // 展開時每筆左邊留給大頭貼的寬度（收窄時只有名稱，不畫）。
    let lead = if compact { 0 } else { AVATAR_W as usize };
    let today = model::day_index(now_ms());
    // 每個分區的未讀總數（標題上顯示；收合起來也看得到有沒有人找你）。
    let mut section_unread: HashMap<String, i64> = HashMap::new();
    for i in 0..app.chats.len() {
        *section_unread.entry(app.section_of(i)).or_default() += app.chats[i].unread.max(0);
    }
    let mut layout: Vec<(u16, ListRow)> = Vec::new();
    let mut items: Vec<ListItem> = Vec::new();
    let mut last_section: Option<String> = None;
    for idx in 0..app.chats.len() {
        let section = app.section_of(idx);
        let collapsed = app.cats.collapsed.contains(&section);
        if last_section.as_ref() != Some(&section) {
            last_section = Some(section.clone());
            let unread = section_unread.get(&section).copied().unwrap_or(0);
            let count = if unread > 0 { format!(" {unread} ") } else { String::new() };
            let on = app.on_header.as_ref() == Some(&section);
            let head = format!("{} {}", if collapsed { "▸" } else { "▾" }, section);
            let head = fit(&head, list_w.saturating_sub(1 + count.width()));
            let pad = list_w.saturating_sub(head.width() + count.width());
            items.push(
                ListItem::new(Line::from(vec![
                    Span::styled(head, Style::new().fg(accent).add_modifier(Modifier::BOLD)),
                    Span::raw(" ".repeat(pad)),
                    Span::styled(count, Style::new().fg(on_accent).bg(accent).add_modifier(Modifier::BOLD)),
                ]))
                // 游標停在標題上：整列反白（沒有主題的選取色時也看得出來）。
                .style(match (on, selection) {
                    (true, Some(bg)) => Style::new().bg(bg),
                    (true, None) => Style::new().add_modifier(Modifier::REVERSED),
                    _ => Style::new(),
                }),
            );
            layout.push((1, ListRow::Header(section.clone())));
        }
        if collapsed {
            continue;
        }
        let c = &app.chats[idx];
        layout.push((if compact { 1 } else { 2 }, ListRow::Chat(idx)));
        items.push({
            let selected = idx == app.selected && app.on_header.is_none();
            let bar = if selected {
                Span::styled("▌", Style::new().fg(accent))
            } else {
                Span::raw(" ")
            };
            let when = match c.last_time {
                0 => String::new(),
                t if model::day_index(t) == today => model::clock(t),
                t => model::day_label(t),
            };
            let label = if app.vip.contains(&c.mid) { format!("★ {}", c.name) } else { c.name.clone() };
            let name = fit(&label, list_w.saturating_sub(3 + lead + when.width()));
            let name_style = match (selected, c.unread > 0) {
                (true, _) => Style::new().fg(accent).add_modifier(Modifier::BOLD),
                (_, true) => Style::new().add_modifier(Modifier::BOLD),
                _ => Style::new(),
            };
            let pad = list_w.saturating_sub(2 + lead + name.width() + when.width());

            let badge = match c.unread {
                n if n <= 0 => String::new(),
                n if n > 99 => " 99+ ".into(),
                n => format!(" {n} "),
            };
            // 群組的預覽帶上是誰說的；一對一時發話者就是聊天室名稱，不重複。
            let preview = if c.last_from.is_empty() || c.last_from == c.name {
                c.last_text.clone()
            } else {
                format!("{}：{}", c.last_from, c.last_text)
            };
            let preview = fit(&preview, list_w.saturating_sub(3 + lead + badge.width()));
            let pad2 = list_w.saturating_sub(2 + lead + preview.width() + badge.width());

            if compact {
                let name = fit(&label, list_w.saturating_sub(3 + badge.width()));
                let pad = list_w.saturating_sub(2 + name.width() + badge.width());
                ListItem::new(Line::from(vec![
                    bar,
                    Span::raw(" "),
                    Span::styled(name, name_style),
                    Span::raw(" ".repeat(pad)),
                    Span::styled(
                        badge,
                        Style::new().fg(on_accent).bg(accent).add_modifier(Modifier::BOLD),
                    ),
                ]))
                .style(match selection {
                    Some(bg) if selected => Style::new().bg(bg),
                    _ => Style::new(),
                })
            } else {
            ListItem::new(vec![
                Line::from(vec![
                    bar.clone(),
                    Span::raw(" ".repeat(1 + lead)),
                    Span::styled(name, name_style),
                    Span::raw(" ".repeat(pad)),
                    Span::styled(when, dim()),
                ]),
                Line::from(vec![
                    bar,
                    Span::raw(" ".repeat(1 + lead)),
                    Span::styled(preview, dim()),
                    Span::raw(" ".repeat(pad2)),
                    Span::styled(
                        badge,
                        Style::new().fg(on_accent).bg(accent).add_modifier(Modifier::BOLD),
                    ),
                ]),
            ])
            // 選取列鋪上主題的選取底色（有主題檔才有）。
            .style(match selection {
                Some(bg) if selected => Style::new().bg(bg),
                _ => Style::new(),
            })
            }
        });
    }

    app.list_area = cols[0];
    app.msg_area = right[0];

    let unread: i64 = app.chats.iter().map(|c| c.unread.max(0)).sum();
    let mut list_title = vec![Span::styled(" LINE ", Style::new().add_modifier(Modifier::BOLD))];
    if unread > 0 {
        let label = if compact { format!("· {unread} ") } else { format!("· 未讀 {unread} ") };
        list_title.push(Span::styled(label, Style::new().fg(accent)));
    }
    let mut list_state = ListState::default();
    // ListState 的索引是「列」（含分區標題），不是 chats 的索引。
    list_state.select(layout.iter().position(|(_, r)| match (r, &app.on_header) {
        (ListRow::Header(h), Some(on)) => h == on,
        (ListRow::Chat(i), None) => *i == app.selected,
        _ => false,
    }));
    *list_state.offset_mut() = app.list_offset;
    f.render_stateful_widget(
        List::new(items).block({
            // 側欄的底色跟訊息區分開（主題有給的話）。
            let block = pane(Line::from(list_title), !in_chat, accent);
            match app.theme.sidebar_bg {
                Some(bg) => block.style(base().bg(bg)),
                None => block,
            }
        }),
        cols[0],
        &mut list_state,
    );
    // ratatui 會依選取項調整 offset，記回來給滑鼠換算用。
    app.list_offset = list_state.offset();

    // 從捲動的位置開始，算出每一列在畫面上的位置：滑鼠點擊與大頭貼都用它。
    let inner = cols[0].inner(Margin::new(1, 1));
    app.list_rows.clear();
    app.list_mids.clear();
    let mut y = inner.y;
    for (h, row) in layout.into_iter().skip(app.list_offset) {
        if y + h > inner.bottom() {
            break;
        }
        app.list_mids.push(match &row {
            ListRow::Chat(i) => app.chats.get(*i).map_or_else(String::new, |c| c.mid.clone()),
            ListRow::Header(_) => String::new(),
        });
        app.list_rows.push((Rect { y, height: h, ..inner }, row));
        y += h;
    }
    // 大頭貼疊在清單上：圖片要自己的 Rect，塞不進 ListItem，所以清單先留空格、畫完再放上去。
    if !compact {
        for (r, row) in app.list_rows.clone() {
            let ListRow::Chat(i) = row else { continue };
            let c = &app.chats[i];
            let slot = Rect { x: inner.x + 1, y: r.y, width: AVATAR_W, height: 2 }.intersection(inner);
            draw_avatar(
                f, &mut app.avatars, &app.picker, slot,
                &c.mid, c.avatar_path.as_deref(), &c.name, sender_color(&c.name), on_accent,
            );
        }
    }

    // ---------------------------------------------------------------- 訊息
    // 開著聊天室但在預覽別的：這一段畫的是被預覽的那個。msgs／scroll／cursor 是開著那個的，
    // 先換出來，畫完換回去（下面整段都讀 app.msgs，這樣不必每處都分兩種情況）。
    let peeking = app.peeking().map(|c| (c.mid.clone(), c.name.clone()));
    let saved = peeking.as_ref().map(|(mid, _)| {
        let shown = app.peek_cache.get(mid).cloned().unwrap_or_default();
        (std::mem::replace(&mut app.msgs, shown), app.scroll, app.sel.take(), app.busy)
    });
    // 右邊這個預覽讀不到：寫出來，不要一直「載入中」。
    let shown_mid = peeking.as_ref().map(|(m, _)| m.clone()).or_else(|| app.open.is_none().then(|| app.preview.clone()).flatten());
    let preview_err = app.preview_failed.as_ref().filter(|(m, _)| Some(m) == shown_mid.as_ref()).map(|(_, e)| e.clone());
    if saved.is_some() {
        app.scroll = 0;
        app.busy = app.msgs.is_empty() && preview_err.is_none(); // 還沒抓到就是「載入中」
    }
    let title = match &peeking {
        Some(_) => None,
        None => app.open.as_ref().map(|_| app.open_name.clone()),
    };
    let preview_name = match (&peeking, &app.open, &app.preview) {
        (Some((_, name)), _, _) => Some(name.clone()),
        (None, None, Some(mid)) => app.chats.iter().find(|c| &c.mid == mid).map(|c| c.name.clone()),
        _ => None,
    };
    let mut msg_block = pane(
        match &title {
            Some(name) => Line::from(Span::styled(
                format!(" {name} "),
                Style::new().add_modifier(Modifier::BOLD),
            )),
            // 預覽：名稱調暗，加一個「Enter 進入」，看得出還沒進去。
            None => match &preview_name {
                Some(name) => Line::from(vec![
                    Span::styled(format!(" {name} "), dim().add_modifier(Modifier::BOLD)),
                    Span::styled("· Enter 進入 ", dim()),
                ]),
                None => Line::default(),
            },
        },
        in_chat,
        accent,
    );
    if app.scroll > 0 {
        msg_block = msg_block
            .title_bottom(Line::from(format!(" ↓ 下面還有 {} 則 ", app.scroll)).right_aligned());
    }
    let inner = msg_block.inner(right[0]);
    f.render_widget(msg_block, right[0]);

    if app.msgs.is_empty() {
        let failed = preview_err.map(|e| format!("預覽讀不到：{e}"));
        let note = if let Some(f) = failed.as_deref() {
            f
        } else if app.busy {
            "載入中…"
        } else if !in_chat && app.preview.is_none() {
            "選一個聊天室"
        } else {
            "沒有訊息（LINE 只保留約兩週）"
        };
        let mid = Rect { y: inner.y + inner.height / 2, height: 1.min(inner.height), ..inner };
        f.render_widget(Paragraph::new(note).style(dim()).alignment(Alignment::Center), mid);
    }

    // 由下往上排：聊天室看的是最新的，捲動就是「從底往上跳過幾則」。
    // 每則是自己的一塊（圖片需要自己的 Rect）。全部靠左，靠名字的顏色分人。
    const IMAGE_ROWS: u16 = 12;
    const STICKER_ROWS: u16 = 6;
    /// 一則訊息排版後的尺寸。sep＝上面要不要日期線；head＝要不要「名字 時間」那行。
    struct Slot {
        i: usize,
        sep: bool,
        head: bool,
        gap: u16,
        img: Size,
        text: Size,
        /// 上面要不要「未讀訊息」分隔線。
        divider: bool,
        /// 引言那一行（0 或 1）。
        quote: u16,
        /// 上面被切掉幾列。最舊那則放不下時只畫它的尾端，跟下面接起來。
        skip: u16,
    }
    // 每則的橫向配置：選取標記(1) 空(1) 大頭貼(4) 空(1) 內容… ↗ 捲軸
    let max_w = inner.width.saturating_sub(AVATAR_W + 6);
    let end = app.msgs.len().saturating_sub(app.scroll as usize);
    let mut y = inner.bottom();
    let mut stack: Vec<(Slot, u16)> = Vec::new();

    for i in (0..end).rev() {
        let m = &app.msgs[i];
        let prev = i.checked_sub(1).map(|p| &app.msgs[p]);
        let sep = prev.is_none_or(|p| model::day_index(p.time) != model::day_index(m.time));
        let divider = app.unread_mark.as_deref() == Some(m.id.as_str()) && app.open.is_some();
        let quote = u16::from(m.reply.is_some());
        // 同一個人五分鐘內連續發的，只有第一則顯示名字與時間。分隔線下面的那則一定有名字。
        let head = sep
            || divider
            || prev.is_some_and(|p| {
                p.mine != m.mine || p.from_name != m.from_name || m.time - p.time > 5 * 60_000
            });
        let gap = u16::from(head && !sep);

        let img = match &m.media_path {
            None => Size::ZERO,
            Some(path) => {
                // with_guessed_format：貼圖與 FLEX 的快取檔沒有副檔名，要看內容判斷格式。
                let proto = app.images.entry(m.id.clone()).or_insert_with(|| {
                    image::ImageReader::open(path)
                        .ok()
                        .and_then(|r| r.with_guessed_format().ok())
                        .and_then(|r| r.decode().ok())
                        .map(|img| app.picker.new_resize_protocol(img))
                });
                let rows = if m.kind == "STICKER" { STICKER_ROWS } else { IMAGE_ROWS };
                match proto {
                    // 問它實際會畫多大，才能靠右對齊，也不會在圖下面留空行。
                    Some(p) => p.size_for(Resize::Fit(None), Size::new(max_w.min(60), rows)),
                    None => Size::new(14.min(max_w), 1), // 「[圖片讀不到]」
                }
            }
        };
        let text = if m.text.is_empty() {
            Size::ZERO
        } else {
            let longest = m.text.lines().map(|l| l.width()).max().unwrap_or(0) as u16;
            let w = (longest + 1).min(max_w).max(1);
            Size::new(w, wrapped_rows(&m.text, w))
        };
        let react = u16::from(!m.reactions.is_empty());
        let full = u16::from(sep) + u16::from(divider) + gap + u16::from(head) + quote + img.height + text.height + react;
        let room = y.saturating_sub(inner.y);
        if full == 0 || room == 0 {
            break;
        }
        if full <= room {
            y -= full;
            stack.push((Slot { i, sep, head, gap, img, text, divider, quote, skip: 0 }, full));
            continue;
        }
        // 放不下。以前在這裡直接停，一則長訊息就讓上面留一大片空白、更舊的全部不見。
        // 最底下那則（整個區域都放不下它）畫開頭，其餘畫尾端：視覺上都是從下往上接。
        let skip = if stack.is_empty() { 0 } else { full - room };
        y = inner.y;
        stack.push((Slot { i, sep, head, gap, img, text, divider, quote, skip }, room));
        break;
    }

    if stack.len() < app.msgs.len() {
        f.render_stateful_widget(
            Scrollbar::new(ScrollbarOrientation::VerticalRight).begin_symbol(None).end_symbol(None),
            right[0].inner(Margin::new(0, 1)),
            &mut ScrollbarState::new(app.msgs.len()).position(end.saturating_sub(1)),
        );
    }

    app.msg_rects.clear();
    app.msg_ids.clear();
    let cur = app.cursor();
    for (s, h) in stack.into_iter().rev() {
        // 複製一份：迴圈裡要更新動畫快取（&mut app），不能一直借著 app.msgs。
        let m = &app.msgs[s.i].clone();
        let area = Rect { x: inner.x, y, width: inner.width, height: h };
        y += h;
        // 所有東西都夾在這一則分到的區域裡 —— 被截短的訊息不能畫到別人頭上。
        let put = |r: Rect| r.intersection(area);
        // cy 是「沒被切掉時」的位置，上面切掉的列在區域外面（cy 可能比區域頂端還小）。
        // whole：整個放得進這一則的區域才畫 —— 日期線、名字、大頭貼、圖片切一半沒有意義。
        let mut cy = area.y as i32 - s.skip as i32;
        let whole = |y: i32, h: u16| (y >= area.y as i32 && y + h as i32 <= area.bottom() as i32).then_some(y as u16);

        if let Some(y) = whole(cy, 1).filter(|_| s.sep) {
            f.render_widget(
                Paragraph::new(format!("──────  {}  ──────", model::day_label_long(m.time)))
                    .style(dim())
                    .alignment(Alignment::Center),
                put(Rect { y, height: 1, ..area }),
            );
        }
        // 空一行在分隔線上面：分隔線要貼著它下面那則。
        cy += i32::from(s.sep) + s.gap as i32;
        if let Some(y) = whole(cy, 1).filter(|_| s.divider) {
            f.render_widget(
                Paragraph::new("──────  未讀訊息  ──────").style(Style::new().fg(accent)).alignment(Alignment::Center),
                put(Rect { y, height: 1, ..area }),
            );
        }
        cy += i32::from(s.divider);

        let selected = cur == Some(s.i);
        let color = if m.mine { accent } else { sender_color(&m.from_name) };
        let x = inner.x + 3 + AVATAR_W;
        let top = cy.max(area.y as i32) as u16;
        let body = put(Rect { y: top, height: area.bottom().saturating_sub(top), ..area });
        app.msg_rects.push((body, s.i));
        app.msg_ids.push(m.id.clone());

        // Tab 選中的那則，最左邊畫一條。
        if selected {
            f.render_widget(
                Paragraph::new(vec![Line::from("┃"); body.height as usize]).style(Style::new().fg(accent)),
                Rect { width: 1.min(body.width), ..body },
            );
        }

        if s.head {
            // 大頭貼：佔名字那行與下一行。
            if let Some(y) = whole(cy, 2) {
                let slot = put(Rect { x: inner.x + 2, y, width: AVATAR_W, height: 2 });
                draw_avatar(
                    f, &mut app.avatars, &app.picker, slot,
                    &m.from, m.avatar_path.as_deref(), &m.from_name, color, on_accent,
                );
            }

            let who = if m.mine { "我" } else { &m.from_name };
            let line = Line::from(vec![
                Span::styled(
                    fit(who, max_w.saturating_sub(7) as usize),
                    Style::new().fg(color).add_modifier(Modifier::BOLD),
                ),
                Span::raw("  "),
                Span::styled(model::clock(m.time), dim().add_modifier(Modifier::ITALIC)),
            ]);
            let w = line.width() as u16;
            if let Some(y) = whole(cy, 1) {
                f.render_widget(Paragraph::new(line), put(Rect { x, y, width: w, height: 1 }));
            }
            cy += 1;
        }

        // 引言：回覆的是哪一則（Enter 跳過去）。
        if let (Some(r), Some(y)) = (m.reply.as_ref(), whole(cy, s.quote)) {
            f.render_widget(
                Paragraph::new(Line::from(vec![
                    Span::styled("▎", dim()),
                    Span::styled(fit(&r.quote, max_w.saturating_sub(2) as usize), dim().add_modifier(Modifier::ITALIC)),
                ])),
                put(Rect { x, y, width: max_w, height: 1 }),
            );
        }
        cy += s.quote as i32;

        // ↗：這則點得開（附件或連結）。放在內容第一行的外側。
        if m.openable() {
            let first_w = if s.img.height > 0 { s.img.width } else { s.text.width };
            let style = if selected {
                Style::new().fg(accent).add_modifier(Modifier::REVERSED)
            } else {
                Style::new().fg(accent)
            };
            if let Some(y) = whole(cy, 1) {
                f.render_widget(
                    Paragraph::new("↗").style(style),
                    put(Rect { x: x + first_w + 1, y, width: 1, height: 1 }),
                );
            }
        }

        if s.img.height > 0 {
            if let Some(y) = whole(cy, s.img.height) {
                let r = put(Rect { x, y, width: s.img.width, height: s.img.height });
                // 動態貼圖：每一格跟著圖一起在背景解好（依貼圖網址），第一次畫出來時播一輪（點了再播），
                // 其餘時間畫靜態的。
                let anim = m.sticker_url().map(str::to_string);
                if let Some(id) = &anim {
                    if app.anim_frames.contains_key(id) && !app.anim_play.contains_key(&m.id) {
                        app.anim_play.insert(m.id.clone(), Instant::now());
                    }
                }
                let start = app.anim_play.get(&m.id).copied();
                if let Some(frame) = anim.as_deref().zip(start).and_then(|(id, t)| app.anim_frame(id, r.as_size(), Some(t))) {
                    f.render_widget(ratatui_image::Image::new(frame), r);
                } else {
                match app.images.get_mut(&m.id) {
                    Some(Some(proto)) => f.render_stateful_widget(StatefulImage::default(), r, proto),
                    _ => f.render_widget(Paragraph::new("[圖片讀不到]").style(dim()), r),
                }
                }
            }
            cy += s.img.height as i32;
        }
        // 靠右放在內容第一列的小標籤：自己發的顯示已讀（一對一只說「已讀」，群組帶人數），
        // 別人的訊息 @ 了我（或 @所有人）就標「@你」。
        let tag = if m.mine && m.read_count > 0 {
            let one_to_one = app.open.as_deref().is_some_and(|c| c.starts_with('u'));
            Some((if one_to_one { "已讀".to_string() } else { format!("已讀 {}", m.read_count) }, dim()))
        } else if !m.mine && m.mentions.iter().any(|x| *x == app.me || x == "all") {
            Some(("@你".to_string(), Style::new().fg(accent).add_modifier(Modifier::BOLD)))
        } else {
            None
        };
        if let (Some((tag, style)), Some(y)) = (tag, whole(cy, 1)) {
            let w = tag.width() as u16;
            f.render_widget(
                Paragraph::new(tag).style(style),
                put(Rect { x: inner.right().saturating_sub(w + 2), y, width: w, height: 1 }),
            );
        }
        if s.text.height > 0 {
            // 上面被切掉的話，從第 cut 列開始畫（Paragraph 的 scroll），顯示的是尾端。
            let cut = (area.y as i32 - cy).max(0) as u16;
            let y = cy.max(area.y as i32) as u16;
            let body = if m.kind == "UNSENT" { Text::from(Span::styled(m.text.clone(), dim())) } else { rich(&m.text, accent) };
            f.render_widget(
                Paragraph::new(body).wrap(Wrap { trim: false }).scroll((cut, 0)),
                put(Rect { x, y, width: s.text.width, height: s.text.height.saturating_sub(cut) }),
            );
            cy += s.text.height as i32;
        }
        if !m.reactions.is_empty() {
            if let Some(y) = whole(cy, 1) {
                f.render_widget(
                    Paragraph::new(model::reaction_summary(&m.reactions)),
                    put(Rect { x, y, width: inner.right().saturating_sub(x), height: 1 }),
                );
            }
        }
    }

    if let Some((msgs, scroll, cursor, busy)) = saved {
        app.msgs = msgs;
        app.scroll = scroll;
        app.sel = cursor;
        app.busy = busy;
        app.msg_rects.clear(); // 點擊對應的是開著那個的索引，預覽中的不能點
        app.msg_ids.clear();
    }
    // 輸入框與狀態列用的是開著的那個。
    let title = app.open.as_ref().map(|_| app.open_name.clone());

    // ---------------------------------------------------------------- 輸入列
    let input_block = pane(Line::default(), in_chat, accent);
    let input_inner = input_block.inner(right[2]);
    f.render_widget(input_block, right[2]);
    if let Some(r) = app.reply_to.as_ref().filter(|_| quoting) {
        let hint = "  Esc 取消引言";
        let room = (right[1].width as usize).saturating_sub(hint.width() + 3);
        f.render_widget(
            Paragraph::new(Line::from(vec![
                Span::styled(" ▎", Style::new().fg(accent)),
                Span::styled(fit(&format!("回覆 {}", r.quote), room), dim()),
                Span::styled(hint, dim()),
            ])),
            right[1],
        );
    }
    // 掛著的附件：輸入框最前面一個標籤，檔名與大小。
    let chip = app.attach.as_ref().map(|path| {
        let name = Path::new(path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        format!(" {} · {} ", fit(&name, 28), human_size(size))
    });
    let chip_w = chip.as_ref().map_or(0, |c| c.width() + 1);
    let room = (input_inner.width.saturating_sub(3) as usize).saturating_sub(chip_w); // 「› 」與游標那一格
    // 放不下時捲動，游標永遠看得到。used = 游標前面那段的顯示寬度（畫游標位置用）。
    let (shown, used) = input_window(&app.input, app.caret, room);
    let body = match (in_chat, app.input.is_empty()) {
        _ if peeking.is_some() => Span::styled(
            format!(
                "Enter 進入 {}　Esc 回到 {}",
                fit(&peeking.as_ref().unwrap().1, 20),
                fit(title.as_deref().unwrap_or(""), 20)
            ),
            dim(),
        ),
        (false, _) => Span::styled("先選一個聊天室", dim()),
        (true, true) if chip.is_some() => Span::styled("Enter 送出　Esc 取消附件", dim()),
        (true, true) => Span::styled(
            format!("傳訊息給 {}…", fit(title.as_deref().unwrap_or(""), room.saturating_sub(12))),
            dim(),
        ),
        (true, false) => Span::raw(shown),
    };
    let prompt = Span::styled("› ", if in_chat { Style::new().fg(accent) } else { dim() });
    let mut input_line = vec![prompt];
    if let Some(chip) = chip {
        input_line.push(Span::styled(chip, Style::new().fg(on_accent).bg(accent)));
        input_line.push(Span::raw(" "));
    }
    input_line.push(body);
    f.render_widget(Paragraph::new(Line::from(input_line)), input_inner);
    // 游標放在輸入位置：輸入法（fcitx5）的候選字視窗是跟著游標走的。
    if in_chat && peeking.is_none() && input_inner.width > 2 {
        f.set_cursor_position((input_inner.x + 2 + (chip_w + used) as u16, input_inner.y));
    }

    // ---------------------------------------------------------------- 狀態列
    // 左：模式標籤＋目前聊天室＋按鍵提示（或狀態訊息）。右：跟 daemon 的連線。
    let (mode, hints) = if app.theme_picker.is_some() {
        ("主題", keys(&[("↑↓", "預覽"), ("Enter", "套用"), ("Esc", "還原")]))
    } else if app.cat_prompt.is_some() {
        ("分類", keys(&[("↑↓", "選擇"), ("Enter", "確定"), ("Esc", "取消")]))
    } else if app.path_prompt.is_some() {
        ("附檔", keys(&[("Tab", "補完"), ("Enter", "附加"), ("Esc", "取消")]))
    } else if app.search.as_ref().is_some_and(|s| s.forward.is_some()) {
        ("轉傳", keys(&[("↑↓", "選擇"), ("Enter", "送過去"), ("Esc", "取消")]))
    } else if app.search.is_some() {
        ("搜尋", keys(&[("↑↓", "選擇"), ("Enter", "開啟"), ("^X", "隱藏／取消隱藏"), ("Esc", "取消")]))
    } else if peeking.is_some() {
        ("預覽", keys(&[("↑↓", "選擇"), ("Enter", "進入"), ("Esc", "回到這個聊天室")]))
    } else if app.cursor().is_some() {
        ("選取", keys(&[("R", "回覆"), ("r", "表情"), ("f", "轉傳"), ("s", "跟著貼"), ("d", "收回"), ("Enter", "開啟"), ("Esc", "取消")]))
    } else if in_chat {
        if tight {
            // 放不下全部：先給離開這個畫面的鍵，其餘看 F1。
            ("對話", keys(&[("Esc", "清單"), ("Enter", "送出"), ("F1", "按鍵")]))
        } else {
            ("對話", keys(&[("Enter", "送出"), ("^V", "貼上"), ("^F", "附檔"), ("Tab", "選附件 ↗"), ("/", "搜尋"), ("F1", "按鍵"), ("Esc", "返回")]))
        }
    } else if tight {
        ("清單", keys(&[("Enter", "開啟"), ("/", "搜尋"), ("?", "按鍵")]))
    } else {
        ("清單", keys(&[("↑↓", "選擇"), ("Enter", "開啟"), ("n", "下一個未讀"), ("/", "搜尋"), ("^X", "隱藏"), ("?", "按鍵"), ("q", "離開")]))
    };
    let mut left = vec![
        Span::styled(
            format!(" {mode} "),
            Style::new().fg(on_accent).bg(accent).add_modifier(Modifier::BOLD),
        ),
        Span::raw(" "),
    ];
    // 單欄時聊天室名稱已經在外框標題上，這裡不重複。
    if let Some(name) = title.as_ref().filter(|_| !narrow) {
        left.push(Span::raw(format!("{}  ", fit(name, 24))));
    }
    if app.status.is_empty() {
        left.extend(hints.spans);
    } else {
        left.push(Span::styled(app.status.clone(), Style::new().fg(app.theme.warning)));
    }
    f.render_widget(Paragraph::new(Line::from(left)), rows[1]);
    let (dot, label) = if app.online { (app.theme.ok, "已連線") } else { (app.theme.error, "離線") };
    let link = Line::from(vec![
        Span::styled(" ●", Style::new().fg(dot)),
        Span::styled(if tight { " ".to_string() } else { format!(" {label} ") }, dim()),
    ]);
    // VIP 的未讀：不管現在看的是哪個畫面（對話最大化時看不到清單）都在這裡。
    let waiting: Vec<&Chat> = app.chats.iter().filter(|c| c.unread > 0 && app.vip.contains(&c.mid)).collect();
    let link = match waiting.first() {
        None => link,
        Some(first) => {
            let total: i64 = waiting.iter().map(|c| c.unread).sum();
            let text = match (tight, waiting.len()) {
                (true, _) => format!(" ★ {total} "),
                (false, 1) => format!(" ★ {} {total} ", fit(&first.name, 16)),
                (false, n) => format!(" ★ {} 等 {n} 個 · {total} ", fit(&first.name, 12)),
            };
            let mut spans = vec![Span::styled(
                text,
                Style::new().fg(on_accent).bg(accent).add_modifier(Modifier::BOLD),
            )];
            spans.extend(link.spans);
            Line::from(spans)
        }
    };
    let w = (link.width() as u16).min(rows[1].width);
    f.render_widget(
        Paragraph::new(link),
        Rect { x: rows[1].right() - w, width: w, ..rows[1] },
    );

    draw_overlays(f, app);
}

/// 搜尋結果的內文：從關鍵字前幾個字開始，截到 max 寬，關鍵字反白。
fn snippet(text: &str, term: &str, max: usize, accent: Color) -> Vec<Span<'static>> {
    let lower = text.to_lowercase();
    // 小寫化可能改變位元組長度（少數字元），對不上就退回不反白、從頭顯示。
    let at = (!term.is_empty() && lower.len() == text.len()).then(|| lower.find(term)).flatten();
    let Some(at) = at else { return vec![Span::raw(fit(text, max))] };
    let lead: String = text[..at].chars().rev().take(8).collect::<Vec<_>>().into_iter().rev().collect();
    let prefix = if lead.len() < at { format!("…{lead}") } else { lead };
    let hit = &text[at..at + term.len()];
    let rest = fit(&text[at + term.len()..], max.saturating_sub(prefix.width() + hit.width()));
    vec![
        Span::raw(prefix),
        Span::styled(hit.to_string(), Style::new().fg(accent).add_modifier(Modifier::BOLD | Modifier::UNDERLINED)),
        Span::raw(rest),
    ]
}

/// 在 area 正中間切一塊 w×h（放不下就縮到放得下）。
fn centered(area: Rect, w: u16, h: u16) -> Rect {
    let (w, h) = (w.min(area.width), h.min(area.height));
    Rect { x: area.x + (area.width - w) / 2, y: area.y + (area.height - h) / 2, width: w, height: h }
}

/// 搜尋與按鍵說明的浮層。draw() 最後呼叫，蓋在其他東西上面。
fn draw_overlays(f: &mut Frame, app: &mut App) {
    let accent = app.theme.accent;
    let bold = Style::new().add_modifier(Modifier::BOLD);

    if let Some(search) = &app.search {
        let hits = app.search_hits();
        let area = centered(f.area(), 56, 18);
        f.render_widget(Clear, area);
        let title = if search.forward.is_some() { " 轉傳到… " } else { " 搜尋聊天室 " };
        let block = pane(Line::from(Span::styled(title, bold)), true, accent)
            .title_bottom(Line::from(format!(" {} 筆 ", hits.len())).right_aligned());
        let inner = block.inner(area);
        f.render_widget(block, area);
        if inner.height < 2 || inner.width < 6 {
            return;
        }

        f.render_widget(
            Paragraph::new(Line::from(vec![
                Span::styled("/ ", Style::new().fg(accent)),
                Span::raw(search.query.clone()),
            ])),
            Rect { height: 1, ..inner },
        );
        // 游標放在關鍵字後面，輸入法的候選字視窗才會出現在這裡。
        let cx = inner.x + 2 + search.query.width() as u16;
        f.set_cursor_position((cx.min(inner.right() - 1), inner.y));

        let rows = (inner.height - 1) as usize;
        let start = (search.pick + 1).saturating_sub(rows); // 選中的那筆永遠看得到
        let w = inner.width as usize;
        let lines: Vec<Line> = hits
            .iter()
            .enumerate()
            .skip(start)
            .take(rows)
            .map(|(i, c)| {
                let picked = i == search.pick && !search.lost;
                let badge = if c.unread > 0 { format!(" {} ", c.unread.min(999)) } else { String::new() };
                // 隱藏的聊天室（清單上不畫）：標出來。
                let note = if c.hidden { "已隱藏" } else { "" };
                let name = fit(&c.name, w.saturating_sub(3 + badge.width() + note.width()));
                let pad = w.saturating_sub(2 + name.width() + badge.width() + note.width());
                let line = Line::from(vec![
                    Span::styled(if picked { "▌ " } else { "  " }, Style::new().fg(accent)),
                    Span::styled(name, if picked { bold.fg(accent) } else { Style::new() }),
                    Span::raw(" ".repeat(pad)),
                    Span::styled(note, dim()),
                    Span::styled(badge, Style::new().fg(app.theme.on_accent).bg(accent)),
                ]);
                match app.theme.selection {
                    Some(bg) if picked => line.style(Style::new().bg(bg)),
                    _ => line,
                }
            })
            .collect();
        let list = Rect { y: inner.y + 1, height: inner.height - 1, ..inner };
        if lines.is_empty() {
            f.render_widget(Paragraph::new("  沒有符合的聊天室").style(dim()), list);
        } else {
            f.render_widget(Paragraph::new(lines), list);
        }
    }

    if app.react_picker {
        const PICK: [(&str, &str); 7] = [
            ("1", "NICE"), ("2", "LOVE"), ("3", "FUN"), ("4", "AMAZING"), ("5", "SAD"), ("6", "OMG"), ("0", "UNDO"),
        ];
        let line = Line::from(
            PICK.iter()
                .flat_map(|(k, kind)| {
                    let glyph = if *kind == "UNDO" { "取消回應" } else { model::reaction_glyph(kind) };
                    [Span::styled(format!(" {k} "), bold.fg(accent)), Span::raw(format!("{glyph}  "))]
                })
                .collect::<Vec<_>>(),
        );
        let area = centered(f.area(), line.width() as u16 + 4, 3);
        f.render_widget(Clear, area);
        f.render_widget(
            Paragraph::new(line).block(pane(Line::from(Span::styled(" 表情 ", bold)), true, accent)),
            area,
        );
    }

    if app.mention.is_some() {
        let hits = app.mention_hits();
        let pick = app.mention.as_ref().map_or(0, |m| m.pick);
        let query = app.mention.as_ref().map_or(String::new(), |m| m.query.clone());
        let loaded = app.open.as_ref().is_some_and(|c| app.members.contains_key(c));
        let area = centered(f.area(), 40, 12);
        f.render_widget(Clear, area);
        let block = pane(Line::from(Span::styled(" 提及 ", bold)), true, accent)
            .title_bottom(Line::from(" Enter 選　Esc 只打 @ ").right_aligned());
        let inner = block.inner(area);
        f.render_widget(block, area);
        let mut lines = vec![Line::from(vec![Span::styled("@", Style::new().fg(accent)), Span::raw(query)])];
        if !loaded {
            lines.push(Line::from(Span::styled(" 載入成員…", dim())));
        }
        let rows = inner.height.saturating_sub(1) as usize;
        let start = (pick + 1).saturating_sub(rows);
        for (i, (_, name)) in hits.iter().enumerate().skip(start).take(rows) {
            let picked = i == pick;
            lines.push(Line::from(vec![
                Span::styled(if picked { "▌ " } else { "  " }, Style::new().fg(accent)),
                Span::styled(fit(name, inner.width.saturating_sub(3) as usize), if picked { bold.fg(accent) } else { Style::new() }),
            ]));
        }
        f.render_widget(Paragraph::new(lines), inner);
    }

    if let Some(ms) = &app.msg_search {
        let hits = &ms.found.hits;
        let area = centered(f.area(), 100, 26);
        f.render_widget(Clear, area);
        let more = if ms.found.partial || ms.found.more { "+" } else { "" };
        let block = pane(Line::from(Span::styled(" 搜尋訊息 ", bold)), true, accent).title_bottom(
            Line::from(format!(" {}{more} 筆 · Enter 開聊天室 · Esc 關閉 ", hits.len())).right_aligned(),
        );
        let inner = block.inner(area);
        f.render_widget(block, area);
        if inner.height >= 2 && inner.width > 10 {
            f.render_widget(
                Paragraph::new(Line::from(vec![Span::styled("⌕ ", Style::new().fg(accent)), Span::raw(ms.query.clone())])),
                Rect { height: 1, ..inner },
            );
            let cx = inner.x + 2 + ms.query.width() as u16;
            f.set_cursor_position((cx.min(inner.right() - 1), inner.y));

            // 一筆兩行：日期、聊天室、發話者；底下是內文，從第一個關鍵字前一點開始，關鍵字反白。
            let rows = ((inner.height - 1) / 2) as usize;
            let start = (ms.pick + 1).saturating_sub(rows);
            let w = inner.width as usize;
            // daemon 是整段關鍵字當一個子字串比對，反白也用整段。
            let first = ms.searched.to_lowercase();
            let mut lines: Vec<Line> = Vec::new();
            for (i, h) in hits.iter().enumerate().skip(start).take(rows) {
                let picked = i == ms.pick;
                let bar = Span::styled(if picked { "▌ " } else { "  " }, Style::new().fg(accent));
                let chat = app.chat_name(&h.chat).unwrap_or_else(|| h.from_name.clone());
                let who = if h.from_name == chat { String::new() } else { format!(" · {}", h.from_name) };
                lines.push(Line::from(vec![
                    bar.clone(),
                    Span::styled(format!("{} {}  ", model::day_label(h.time), model::clock(h.time)), dim()),
                    Span::styled(fit(&format!("{chat}{who}"), w.saturating_sub(16)), if picked { bold.fg(accent) } else { bold }),
                ]));
                lines.push(Line::from([vec![bar], snippet(&h.text, &first, w.saturating_sub(4), accent)].concat()));
            }
            let list = Rect { y: inner.y + 1, height: inner.height - 1, ..inner };
            let note = if ms.query.trim().is_empty() {
                "  打字開始搜尋（只找 daemon 存著的純文字訊息，整段比對）"
            } else if ms.searched != ms.query {
                "  搜尋中…"
            } else {
                "  沒有符合的訊息"
            };
            if lines.is_empty() {
                f.render_widget(Paragraph::new(note).style(dim()), list);
            } else {
                f.render_widget(Paragraph::new(lines), list);
            }
        }
    }

    if let Some(v) = app.viewer.as_mut() {
        let area = f.area();
        f.render_widget(Clear, area);
        let mut block = pane(Line::from(Span::styled(" 圖片 ", bold)), true, accent).title_bottom(
            Line::from(" ←→ 上一張／下一張   o 用外部程式開   Esc 關閉 ").right_aligned(),
        );
        // 狀態列被全螢幕蓋住了，「這是最早的一張」之類的訊息改放在這裡。
        if !app.status.is_empty() {
            block = block.title_bottom(Line::from(Span::styled(format!(" {} ", app.status), Style::new().fg(app.theme.warning))));
        }
        let inner = block.inner(area);
        f.render_widget(block, area);
        match v.image.as_mut() {
            Some(img) => {
                // 等比例縮到放得下，置中。
                let size = img.size_for(Resize::Fit(None), inner.as_size());
                let spot = Rect {
                    x: inner.x + inner.width.saturating_sub(size.width) / 2,
                    y: inner.y + inner.height.saturating_sub(size.height) / 2,
                    width: size.width.min(inner.width),
                    height: size.height.min(inner.height),
                };
                f.render_stateful_widget(StatefulImage::default(), spot, img);
            }
            None => {
                let mid = Rect { y: inner.y + inner.height / 2, height: 1.min(inner.height), ..inner };
                f.render_widget(Paragraph::new("載入中…").style(dim()).alignment(Alignment::Center), mid);
            }
        }
        return; // 全螢幕，其他浮層不用畫
    }

    if let Some(pick) = app.sticker_pick {
        let (cw, ch) = STICKER_CELL;
        let area = centered(f.area(), cw * 6 + 2, ch * 4 + 4);
        f.render_widget(Clear, area);
        let block = pane(Line::from(Span::styled(" 貼圖 ", bold)), true, accent)
            .title_bottom(Line::from(" Tab 換一組   方向鍵選   Enter 送出   Esc 取消 ").right_aligned());
        let inner = block.inner(area);
        f.render_widget(block, area);

        // 分頁列：最近、各組貼圖。目前這頁反白；放不下就從目前這頁往前少列幾個。
        let mut names = vec!["最近".to_string()];
        names.extend(app.packs.iter().map(|p| fit(&p.name, 14)));
        let start = app.sticker_tab.saturating_sub(2);
        let mut tabs: Vec<Span> = Vec::new();
        for (i, n) in names.iter().enumerate().skip(start) {
            let style = if i == app.sticker_tab { Style::new().fg(app.theme.on_accent).bg(accent).add_modifier(Modifier::BOLD) } else { dim() };
            tabs.push(Span::styled(format!(" {n} "), style));
            tabs.push(Span::raw(" "));
        }
        f.render_widget(Paragraph::new(Line::from(tabs)), Rect { height: 1, ..inner });
        let grid = Rect { y: inner.y + 2, height: inner.height.saturating_sub(2), ..inner };

        let page: Vec<model::Sticker> = app.sticker_page().to_vec();
        if page.is_empty() {
            let note = if app.sticker_tab == 0 {
                "還沒有最近用過的貼圖。按 Tab 看你擁有的貼圖組。"
            } else {
                "載入中…"
            };
            f.render_widget(Paragraph::new(note).style(dim()).alignment(Alignment::Center), Rect { y: grid.y + 2, height: 1, ..grid });
        }
        let per_row = (grid.width / cw).max(1) as usize;
        let rows = (grid.height / ch).max(1) as usize;
        // 選中的那張永遠看得到：捲到選中那一列。
        let first_row = (pick / per_row + 1).saturating_sub(rows);
        for (i, st) in page.iter().enumerate().skip(first_row * per_row).take(per_row * rows) {
            let (col, row) = ((i % per_row) as u16, (i / per_row - first_row) as u16);
            let cell = Rect { x: grid.x + col * cw, y: grid.y + row * ch, width: cw, height: ch };
            if i == pick {
                f.render_widget(Block::bordered().border_type(BorderType::Rounded).border_style(Style::new().fg(accent)), cell);
            }
            let img_area = Rect { x: cell.x + 1, y: cell.y, width: cw - 2, height: ch - 1 };
            app.want_sticker_image(&st.id);
            if let Some(frame) = app.anim_frame(&st.id, img_area.as_size(), None) {
                f.render_widget(ratatui_image::Image::new(frame), img_area);
                continue;
            }
            match app.sticker_imgs.get(&st.id) {
                Some(Some(p)) => f.render_widget(ratatui_image::Image::new(p), img_area),
                Some(None) => f.render_widget(Paragraph::new("[貼圖]").style(dim()), img_area),
                None => f.render_widget(Paragraph::new("…").style(dim()), img_area),
            }
        }
    }

    if let Some(tp) = &app.theme_picker {
        let height = (tp.names.len() as u16 + 2).min(f.area().height.saturating_sub(2)).max(5);
        let area = centered(f.area(), 44, height);
        f.render_widget(Clear, area);
        let block = pane(Line::from(Span::styled(" 主題 ", bold)), true, accent)
            .title_bottom(Line::from(" ↑↓ 預覽   Enter 套用   Esc 還原 ").right_aligned());
        let inner = block.inner(area);
        f.render_widget(block, area);
        let rows = inner.height as usize;
        let start = (tp.pick + 1).saturating_sub(rows);
        let lines: Vec<Line> = tp
            .names
            .iter()
            .enumerate()
            .skip(start)
            .take(rows)
            .map(|(i, n)| {
                let picked = i == tp.pick;
                let note = match n.as_str() {
                    theme::OMARCHY => "  跟著系統主題",
                    theme::TERMINAL => "  用終端機的配色",
                    _ => "",
                };
                let line = Line::from(vec![
                    Span::styled(if picked { "▌ " } else { "  " }, Style::new().fg(accent)),
                    Span::styled(n.clone(), if picked { bold.fg(accent) } else { Style::new() }),
                    Span::styled(note, dim()),
                ]);
                match app.theme.selection {
                    Some(bg) if picked => line.style(Style::new().bg(bg)),
                    _ => line,
                }
            })
            .collect();
        f.render_widget(Paragraph::new(lines), inner);
    }

    if let Some(p) = &app.cat_prompt {
        let choices = app.cat_choices();
        let area = centered(f.area(), 48, (choices.len() as u16 + 4).clamp(6, 16));
        f.render_widget(Clear, area);
        let block = pane(Line::from(Span::styled(format!(" {} 的分類 ", fit(&p.name, 24)), bold)), true, accent)
            .title_bottom(Line::from(" 打字篩選或新增   Enter 確定   Esc 取消 ").right_aligned());
        let inner = block.inner(area);
        f.render_widget(block, area);
        if inner.height >= 2 && inner.width > 4 {
            let now = app.cats.of(&p.mid).map(String::from);
            let mut lines = vec![Line::from(vec![Span::styled("› ", Style::new().fg(accent)), Span::raw(p.query.clone())])];
            if choices.is_empty() {
                lines.push(Line::from(Span::styled("  打一個名字來建立第一個分類", dim())));
            }
            for (i, c) in choices.iter().enumerate().take(inner.height as usize - 1) {
                let picked = i == p.pick;
                let mark = if matches!(c, CatChoice::Existing(n) if Some(n) == now.as_ref()) { "  ✓" } else { "" };
                let line = Line::from(vec![
                    Span::styled(if picked { "▌ " } else { "  " }, Style::new().fg(accent)),
                    Span::styled(c.label(), if picked { bold.fg(accent) } else { Style::new() }),
                    Span::styled(mark, dim()),
                ]);
                lines.push(match app.theme.selection {
                    Some(bg) if picked => line.style(Style::new().bg(bg)),
                    _ => line,
                });
            }
            f.render_widget(Paragraph::new(lines), inner);
            f.set_cursor_position((inner.x + 2 + p.query.width() as u16, inner.y));
        }
    }

    if let Some(prompt) = &app.path_prompt {
        let area = centered(f.area(), 72, 14);
        f.render_widget(Clear, area);
        let block = pane(Line::from(Span::styled(" 附加檔案 ", bold)), true, accent)
            .title_bottom(Line::from(" Tab 補完   Enter 附加   Esc 取消 ").right_aligned());
        let inner = block.inner(area);
        f.render_widget(block, area);
        if inner.height >= 1 && inner.width > 4 {
            // 路徑太長時顯示尾巴。
            let room = inner.width as usize - 3;
            let mut shown = String::new();
            let mut used = 0;
            for c in prompt.text.chars().rev() {
                let w = c.width().unwrap_or(0);
                if used + w > room {
                    break;
                }
                shown.insert(0, c);
                used += w;
            }
            let mut lines = vec![Line::from(vec![Span::styled("› ", Style::new().fg(accent)), Span::raw(shown)])];
            lines.extend(
                prompt.matches.iter().take(inner.height as usize - 1).map(|m| {
                    Line::from(Span::styled(format!("  {}", fit(m, room)), dim()))
                }),
            );
            f.render_widget(Paragraph::new(lines), inner);
            f.set_cursor_position((inner.x + 2 + used as u16, inner.y));
        }
    }

    if app.help {
        // 分組：每組一個標題加幾個按鍵。高度不夠時整組搬到右欄，組不會被拆開。
        const HELP: &[(&str, &[(&str, &str)])] = &[
            ("VIP", &[
                ("Ctrl-P", "把這個聊天室設為 VIP／取消"),
                ("", "VIP 置頂，未讀數一直顯示在狀態列"),
            ]),
            ("清單", &[
                ("↑ ↓  j k", "選聊天室"),
                ("Enter", "開啟聊天室"),
                ("/", "搜尋全部聊天室（隱藏的排在最後，標「已隱藏」）"),
                ("Ctrl-X", "隱藏選中的聊天室；在 / 的結果裡是隱藏／取消隱藏"),
                ("Ctrl-S", "搜尋訊息內容（daemon 存著的純文字訊息）"),
                ("r", "重整清單"),
                ("c", "幫選中的聊天室選分類（聊天室裡用 Ctrl-T）"),
                ("n", "打開下一個有未讀的聊天室（任何時候都可以按 Ctrl-N）"),
                ("空白鍵", "收合／展開游標所在的分區"),
                ("q", "離開"),
            ]),
            ("對話", &[
                ("Enter", "送出（輸入框有字時）"),
                ("← →  ^← ^→", "輸入框：移一個字／跳一個詞"),
                ("Home End", "輸入框：開頭／結尾（也可 Ctrl-A、Ctrl-E）"),
                ("^W ^U ^K", "刪前一個詞／刪到開頭／刪到結尾"),
                ("Tab  ⇧Tab", "選訊息（之後 R 回覆、r 表情、f 轉傳、s 跟著貼貼圖、d 收回、Enter 開）"),
                ("PgUp PgDn", "捲動訊息"),
                ("g", "載入更舊的訊息（輸入框空的時候）"),
                ("/", "搜尋全部聊天室（輸入框空的時候）"),
                ("Esc", "一次退一層：取消選取 → 取消引言（字留著）→ 取消附件 → 回清單"),
            ]),
            ("訊息", &[
                ("Tab ⇧Tab", "選一則訊息，選中後："),
                ("  R", "回覆：輸入框上面出現引言，Enter 送出"),
                ("  r", "表情回應（1–6 選，0 取消回應）"),
                ("  d", "收回自己的訊息（按兩次）"),
                ("  Enter", "開附件或連結（標 ↗ 的）；回覆的訊息跳到被回覆的那則"),
                ("@", "群組裡打 @ 挑人提及"),
            ]),
            ("附件", &[
                ("Ctrl-V", "貼上：圖片或複製的檔案變附件"),
                ("Ctrl-F", "附加檔案（輸入路徑，Tab 補完）"),
                ("Ctrl-G", "貼圖（最近用過與聊天室裡出現過的）"),
                ("拖檔案進來", "附加那個檔案"),
            ]),
            ("任何時候", &[
                ("Ctrl-B", "清單：展開 → 只有名稱 → 隱藏"),
                ("Ctrl-Y", "換主題（Omarchy、終端機、內建、自訂）"),
                ("? 或 F1", "這個說明（聊天時 ? 是字，用 F1）；j/k 捲動"),
                ("Ctrl-C", "離開"),
            ]),
            ("滑鼠", &[
                ("點聊天室", "開啟"),
                ("點 ↗ 訊息", "開啟附件或連結"),
                ("滾輪", "捲動"),
            ]),
        ];
        // 一列是「   鍵（補到 12 寬）說明」。說明太長就在說明那一欄折行，不要切掉。
        const KEY_W: usize = 15;
        let screen = f.area();
        let longest = HELP.iter().flat_map(|(_, rows)| rows.iter()).map(|(_, what)| what.width()).max().unwrap_or(0);
        let rows_total: u16 = HELP.iter().map(|(_, rows)| rows.len() as u16 + 1).sum();
        // 欄寬：剛好放得下最長的說明，但不超過螢幕（兩欄時各一半）。
        let fit_w = (KEY_W + longest + 1) as u16;
        let two = rows_total + 2 > screen.height && screen.width >= 58 * 2 + 3;
        let room = if two { screen.width.saturating_sub(3) / 2 } else { screen.width.saturating_sub(2) };
        let col_w = fit_w.min(room).max(KEY_W as u16 + 10);
        let desc_w = (col_w as usize).saturating_sub(KEY_W + 1).max(1);
        let group_lines = |(title, rows): &(&'static str, &'static [(&'static str, &'static str)])| -> Vec<Line<'static>> {
            let mut out = vec![Line::from(Span::styled(format!(" {title}"), bold.fg(accent)))];
            for (key, what) in rows.iter() {
                let pad = 12usize.saturating_sub(key.width());
                for (n, piece) in wrap_width(what, desc_w).into_iter().enumerate() {
                    let lead = if n == 0 { format!("   {key}{}", " ".repeat(pad)) } else { " ".repeat(KEY_W) };
                    out.push(Line::from(vec![Span::styled(lead, bold), Span::raw(piece)]));
                }
            }
            out
        };
        let total: u16 = HELP.iter().map(|g| group_lines(g).len() as u16 + 1).sum();
        let mut cols: Vec<Vec<Line>> = vec![vec![]];
        let half = total.div_ceil(2) as usize;
        for g in HELP {
            if two && cols.len() == 1 && cols[0].len() >= half {
                cols.push(vec![]);
            }
            let last = cols.len() - 1;
            if !cols[last].is_empty() {
                cols[last].push(Line::default()); // 組與組之間空一行
            }
            cols[last].extend(group_lines(g));
        }
        let total = cols.iter().map(Vec::len).max().unwrap_or(0) as u16;
        let area = centered(screen, col_w * cols.len() as u16 + 2, total + 2);
        // 還是放不下就捲動（兩欄一起捲）。能捲多少要畫的時候才知道，記給按鍵處理用。
        let max = total.saturating_sub(area.height.saturating_sub(2));
        app.help_max.set(max);
        let scroll = app.help_scroll.min(max);
        let hint = if max > 0 { " j/k 捲動　Esc 關閉 " } else { " Esc 關閉 " };
        let mut block = pane(Line::from(Span::styled(" 按鍵 ", bold)), true, accent)
            .title_bottom(Line::from(hint).right_aligned());
        if scroll < max {
            block = block.title_bottom(Line::from(Span::styled(" ↓ 下面還有 ", Style::new().fg(accent))));
        }
        let inner = block.inner(area);
        f.render_widget(Clear, area);
        f.render_widget(block, area);
        for (i, lines) in cols.into_iter().enumerate() {
            let x = inner.x + i as u16 * col_w;
            let col = Rect { x, width: col_w.min(inner.right().saturating_sub(x)), ..inner };
            f.render_widget(Paragraph::new(lines).scroll((scroll, 0)), col);
        }
    }
}

fn restore_terminal() -> std::io::Result<()> {
    set_pointer("text"); // 還給終端機平常的 I-beam
    disable_raw_mode()?;
    execute!(
        stdout(),
        LeaveAlternateScreen,
        DisableMouseCapture,
        DisableFocusChange,
        DisableBracketedPaste
    )
}

/// state.json 裡，登入完成後自己的 mid。還沒登入就是 None。
fn logged_in_mid(state: &Value) -> Option<String> {
    let ok = state.pointer("/login/status").and_then(Value::as_str) == Some("ok");
    let mid = state.pointer("/me/mid").and_then(Value::as_str).unwrap_or("");
    (ok && !mid.is_empty()).then(|| mid.to_string())
}

/// daemon 還沒登入時的畫面。回傳登入後自己的 mid；使用者離開就是 None。
///
/// 登入本身還是 daemon 在做，這裡只是把它寫在 state.json 裡的進度畫出來：QR 的 PNG、
/// 要在手機上輸入的 PIN。QR 需要有人拿手機在旁邊，所以不自動產生 —— 按 Enter 才要。
/// focused：終端機有沒有焦點。登入畫面也要跟著焦點事件更新，登入完回主畫面時才不會用到舊的值
/// （登入後的重讀要靠它決定標不標已讀）。
fn login_screen(
    term: &mut Terminal<CrosstermBackend<std::io::Stdout>>,
    picker: &Picker,
    focused: &mut bool,
) -> std::io::Result<Option<String>> {
    let theme = theme::Theme::load(&theme::saved_choice());
    PALETTE.with(|p| *p.borrow_mut() = Some(theme.clone()));
    let bold = Style::new().add_modifier(Modifier::BOLD);
    let mut state = Value::Null;
    let mut asked: Option<Instant> = None;
    // (PNG 路徑, 解好的圖)。daemon 每產生一次 QR 就換檔名，路徑變了才重新解。
    let mut qr: Option<(String, Option<StatefulProtocol>)> = None;

    loop {
        if asked.is_none_or(|t| t.elapsed() > Duration::from_secs(1)) {
            asked = Some(Instant::now());
            state = client::read_state().unwrap_or(Value::Null);
            // 心跳 30 秒一次，超過 180 秒沒更新就是 daemon 不在了（檔案還留著）。
            let beat = state.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
            if now_ms() - beat > 180_000 {
                state = Value::Null;
            }
        }
        if let Some(mid) = logged_in_mid(&state) {
            return Ok(Some(mid));
        }
        let field = |k: &str| {
            state.pointer(&format!("/login/{k}")).and_then(Value::as_str).unwrap_or("").to_string()
        };
        let status = field("status");
        let png = field("qrPng");
        if status != "qr" || png.is_empty() {
            qr = None;
        } else if qr.as_ref().is_none_or(|(path, _)| *path != png) {
            let image = image::ImageReader::open(&png)
                .ok()
                .and_then(|r| r.decode().ok())
                .map(|img| picker.new_resize_protocol(img));
            qr = Some((png.clone(), image));
        }

        let lines: Vec<Line> = match status.as_str() {
            "qr" => vec![Line::from(Span::styled("用手機的 LINE 掃這個 QR", bold))],
            "pin" => vec![
                Line::from("到手機的 LINE 輸入這組數字"),
                Line::from(Span::styled(field("pin"), bold.fg(theme.accent))),
            ],
            // ok 但 state.json 還沒有自己的 mid：登入完成、還在讀個人資料。
            "starting" | "ok" => vec![Line::from("登入中…")],
            "" => vec![Line::from("連不上 daemon（systemctl --user start enil）")],
            // idle：沒有可用的憑證；error：上一次登入失敗。
            _ => vec![
                Line::from(Span::styled(field("error"), Style::new().fg(theme.warning))),
                Line::from(vec![Span::styled("Enter", bold), Span::raw(" 產生登入用的 QR")]),
            ],
        };

        term.draw(|f| {
            // 盡量大：QR 是正方形，格子大約 1:2，所以寬取高的兩倍。上限是為了超寬螢幕。
            let h = f.area().height.saturating_sub(2).min(46);
            let area = centered(f.area(), h * 2, h);
            let block = pane(Line::from(Span::styled(" 登入 LINE ", bold)), true, theme.accent)
                .title_bottom(Line::from(" Enter 登入   q 離開 ").right_aligned());
            let inner = block.inner(area).inner(Margin::new(2, 1));
            f.render_widget(block, area);
            let text_h = 4.min(inner.height);
            f.render_widget(
                Paragraph::new(lines).wrap(Wrap { trim: false }),
                Rect { height: text_h, ..inner },
            );
            if let Some((_, Some(image))) = qr.as_mut() {
                let rest = Rect { y: inner.y + text_h, height: inner.height - text_h, ..inner };
                // Scale 會把小圖放大到填滿（預設的 Fit 只縮不放，QR 就只有原圖那麼大）。
                // Nearest：QR 是黑白方塊，內插會糊掉反而難掃。
                let scale = Resize::Scale(Some(ratatui_image::FilterType::Nearest));
                let size = image.size_for(scale.clone(), rest.as_size());
                let spot = Rect {
                    x: rest.x + rest.width.saturating_sub(size.width) / 2,
                    width: size.width.min(rest.width),
                    height: size.height.min(rest.height),
                    ..rest
                };
                f.render_stateful_widget(StatefulImage::default().resize(scale), spot, image);
            }
        })?;

        if !event::poll(Duration::from_millis(200))? {
            continue;
        }
        let key = match event::read()? {
            Event::Key(key) => key,
            Event::FocusGained => {
                *focused = true;
                continue;
            }
            Event::FocusLost => {
                *focused = false;
                continue;
            }
            _ => continue,
        };
        if key.kind != KeyEventKind::Press {
            continue;
        }
        match key.code {
            KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => return Ok(None),
            KeyCode::Char('q') | KeyCode::Esc => return Ok(None),
            KeyCode::Enter => {
                // daemon 自己會擋重複的請求（已經在登入中就不再開一次）。
                let _ = client::request(serde_json::json!({ "cmd": "login" }));
                asked = None;
            }
            _ => {}
        }
    }
}

/// 輸入框的編輯動作。
#[derive(Clone, Copy)]
enum Edit {
    Left,
    Right,
    WordLeft,
    WordRight,
    Home,
    End,
    Backspace,
    Delete,
    /// Ctrl-W：刪掉游標前一個詞（先跳過空白，再刪到下一個空白）。
    DeleteWord,
    /// Ctrl-U：刪到開頭。
    DeleteToStart,
    /// Ctrl-K：刪到結尾。
    DeleteToEnd,
}

/// 字的索引 → 位元組索引。String 只能用位元組切，游標用字算（中文一個字三個位元組）。
fn byte_at(text: &str, caret: usize) -> usize {
    text.char_indices().nth(caret).map_or(text.len(), |(i, _)| i)
}

/// 游標往左跳一個詞之後的位置。詞以空白分隔：連續的中文會被當成一個詞。
fn word_left(chars: &[char], mut i: usize) -> usize {
    while i > 0 && chars[i - 1].is_whitespace() {
        i -= 1;
    }
    while i > 0 && !chars[i - 1].is_whitespace() {
        i -= 1;
    }
    i
}

fn word_right(chars: &[char], mut i: usize) -> usize {
    while i < chars.len() && chars[i].is_whitespace() {
        i += 1;
    }
    while i < chars.len() && !chars[i].is_whitespace() {
        i += 1;
    }
    i
}

fn edit(text: &mut String, caret: &mut usize, op: Edit) {
    let chars: Vec<char> = text.chars().collect();
    let len = chars.len();
    let at = (*caret).min(len);
    // 刪掉 [from, to) 這幾個字，游標停在 from。
    let mut cut = |from: usize, to: usize| {
        let (b0, b1) = (byte_at(text, from), byte_at(text, to));
        text.replace_range(b0..b1, "");
        *caret = from;
    };
    match op {
        Edit::Left => *caret = at.saturating_sub(1),
        Edit::Right => *caret = (at + 1).min(len),
        Edit::WordLeft => *caret = word_left(&chars, at),
        Edit::WordRight => *caret = word_right(&chars, at),
        Edit::Home => *caret = 0,
        Edit::End => *caret = len,
        Edit::Backspace if at > 0 => cut(at - 1, at),
        Edit::Delete if at < len => cut(at, at + 1),
        Edit::DeleteWord => cut(word_left(&chars, at), at),
        Edit::DeleteToStart => cut(0, at),
        Edit::DeleteToEnd => cut(at, len),
        Edit::Backspace | Edit::Delete => {}
    }
}

/// 在游標處插入，游標移到插入的字後面。
fn insert_at(text: &mut String, caret: &mut usize, s: &str) {
    let at = (*caret).min(text.chars().count());
    text.insert_str(byte_at(text, at), s);
    *caret = at + s.chars().count();
}

/// 輸入框只有一行：決定要顯示哪一段，回傳（顯示的字, 游標在顯示段裡的顯示寬度）。
/// 游標一定看得見；游標後面若還有字，留三分之一的寬度給它們，不要讓游標老是貼在右邊。
fn input_window(text: &str, caret: usize, room: usize) -> (String, usize) {
    // 貼進來的多行文字：換行用符號表示，送出時還是真的換行。
    let chars: Vec<char> = text.chars().map(|c| if c == '\n' { '⏎' } else { c }).collect();
    let caret = caret.min(chars.len());
    let w = |c: &char| c.width().unwrap_or(0);
    let after_w: usize = chars[caret..].iter().map(w).sum();
    let budget = room.saturating_sub(after_w.min(room / 3));
    let (mut start, mut used) = (caret, 0);
    while start > 0 && used + w(&chars[start - 1]) <= budget {
        start -= 1;
        used += w(&chars[start]);
    }
    let (mut end, mut total) = (caret, used);
    while end < chars.len() && total + w(&chars[end]) <= room {
        total += w(&chars[end]);
        end += 1;
    }
    (chars[start..end].iter().collect(), used)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // 先確認 daemon 活著（ping 不需要登入），再從 state.json 拿自己的 mid ——
    // 沒有它就分不出哪些訊息是自己發的。
    client::request(serde_json::json!({ "cmd": "ping" }))?;
    let mut me = client::read_state().ok().and_then(|s| logged_in_mid(&s)).unwrap_or_default();

    // 問終端機支援哪個圖片協定（ghostty→kitty、foot→sixel）。
    // 只在 stdin 真的是終端機時才問：from_query_stdio 會寫查詢並讀回應，
    // 管線裡沒有回應者，它會把輸入狀態弄壞（實測滑鼠事件之後全部收不到）。
    // ENIL_TUI_HALFBLOCKS=1 可略過查詢：某些終端機（或 pty 測試環境）沒有回應者，
    // 查詢會把輸入狀態弄壞。
    let skip_query = std::env::var("ENIL_TUI_HALFBLOCKS").is_ok();
    let picker = if !skip_query && std::io::stdin().is_terminal() {
        Picker::from_query_stdio().unwrap_or_else(|_| Picker::halfblocks())
    } else {
        Picker::halfblocks()
    };

    // 當掉時先把終端機還原（離開替代畫面、關掉 raw mode 與滑鼠回報…）再印出錯誤，
    // 不然殼層會留在一個看不到游標、打字沒回應的狀態。
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let _ = restore_terminal();
        default_hook(info);
    }));
    enable_raw_mode()?;
    // BracketedPaste：貼上的整段文字變成一個事件。沒開的話貼多行會被當成一個個按鍵，
    // 每個換行都是一次「送出」。
    execute!(
        stdout(),
        EnterAlternateScreen,
        EnableMouseCapture,
        EnableFocusChange,
        EnableBracketedPaste
    )?;
    let mut term = Terminal::new(CrosstermBackend::new(stdout()))?;

    // 還沒登入就先過登入畫面。使用者在那裡離開的話，程式也就結束。
    let mut focused = true;
    if me.is_empty() {
        match login_screen(&mut term, &picker, &mut focused) {
            Ok(Some(mid)) => me = mid,
            other => {
                restore_terminal()?;
                return other.map(|_| ()).map_err(Into::into);
            }
        }
    }

    let (tx, rx): (Sender<Update>, Receiver<Update>) = channel();
    // 抓圖的執行緒：四條，跟 daemon 媒體佇列同時跑的上限一樣。
    let (media_tx, media_rx) = channel::<MediaJob>();
    let media_rx = std::sync::Arc::new(std::sync::Mutex::new(media_rx));
    for _ in 0..4 {
        let (rx, tx) = (media_rx.clone(), tx.clone());
        thread::spawn(move || loop {
            let job = match rx.lock() {
                Ok(rx) => rx.recv(),
                Err(_) => return,
            };
            let Ok(job) = job else { return };
            let _ = tx.send(job());
        });
    }
    let mut app = App {
        chats: vec![],
        selected: 0,
        msgs: vec![],
        scroll: 0,
        input: String::new(),
        caret: 0,
        status: "載入聊天室…".into(),
        me,
        open: None,
        busy: false,
        focused,
        online: false,
        boot: String::new(),
        chats_rev: None,
        state_mtime: None,
        needs_login: false,
        narrow: false,
        peek_cache: HashMap::new(),
        drafts: HashMap::new(),
        peek: false,
        preview: None,
        preview_seen: None,
        preview_moved: Instant::now(),
        sidebar: Sidebar::Full,
        vip: load_vip(),
        open_name: String::new(),
        search: None,
        msg_search: None,
        player: None,
        reload_at: None,
        owe_read: false,
        pages: Pages::default(),
        older_done: None,
        hide_anchor: None,
        preview_seq: 0,
        preview_failed: None,
        reply_to: None,
        unread_count: 0,
        unread_mark: None,
        loading: None,
        read_seq: 0,
        was_viewing: false,
        unsend_armed: None,
        react_picker: false,
        mention: None,
        members: HashMap::new(),
        pending_mentions: Vec::new(),
        all_chats: vec![],
        help: false,
        help_scroll: 0,
        help_max: std::cell::Cell::new(0),
        attach: None,
        path_prompt: None,
        theme: theme::Theme::load(&theme::saved_choice()),
        tx,
        media_tx,
        media_paths: HashMap::new(),
        list_area: Rect::default(),
        msg_area: Rect::default(),
        list_offset: 0,
        list_rows: vec![],
        list_mids: vec![],
        cats: categories::Categories::load(&client::state_dir()),
        cat_prompt: None,
        theme_picker: None,
        viewer: None,
        stickers: load_stickers(),
        sticker_pick: None,
        sticker_imgs: HashMap::new(),
        sticker_pending: HashSet::new(),
        anim_frames: HashMap::new(),
        anim_protos: HashMap::new(),
        anim_clock: Instant::now(),
        anim_play: HashMap::new(),
        packs: vec![],
        packs_loading: false,
        sticker_tab: 0,
        on_header: None,
        msg_rects: vec![],
        msg_ids: vec![],
        sel: None,
        picker,
        images: HashMap::new(),
        avatars: HashMap::new(),
    };
    app.watch_state();

    // 推送：一條常駐連線收新訊息與聊天室列。daemon 重啟會斷線，隔幾秒再連。
    // 事件依 seq 去重；boot 變了就是 daemon 重啟過，seq 從頭算，也要整個重讀。
    {
        let (tx, me) = (app.tx.clone(), app.me.clone());
        thread::spawn(move || {
            let (mut boot, mut seq) = (String::new(), 0_i64);
            loop {
                let _ = client::subscribe(
                    || {
                        let _ = tx.send(Update::Online(true));
                    },
                    |frame| {
                        let b = frame.get("boot").and_then(Value::as_str).unwrap_or("").to_string();
                        if b != boot {
                            if !boot.is_empty() {
                                let _ = tx.send(Update::Online(true));
                            }
                            boot = b.clone();
                            seq = 0;
                        }
                        if let Some(row) = frame.get("chat") {
                            let rev = frame.get("chatsRevision").and_then(Value::as_i64).unwrap_or(0);
                            if let Some(chat) = model::parse_chats(&Value::Array(vec![row.clone()])).pop() {
                                let _ = tx.send(Update::ChatRow(b, rev, chat));
                            }
                            return;
                        }
                        let Some(ev) = frame.get("event") else { return };
                        let n = ev.get("seq").and_then(Value::as_i64).unwrap_or(0);
                        if n <= seq {
                            return;
                        }
                        seq = n;
                        let kind = ev.get("kind").and_then(Value::as_str).unwrap_or("").to_string();
                        if kind != "message" {
                            let _ = tx.send(Update::Event(kind, ev.clone()));
                            return;
                        }
                        let chat = ev.get("chat").and_then(Value::as_str).unwrap_or("").to_string();
                        let msg = ev.get("message").cloned().unwrap_or(Value::Null);
                        if let Some(msg) = model::parse_msgs(&Value::Array(vec![msg]), &me).pop() {
                            let _ = tx.send(Update::Incoming(chat, msg));
                        }
                    },
                );
                let _ = tx.send(Update::Online(false));
                thread::sleep(Duration::from_secs(5));
            }
        });
    }

    let mut last_theme = Instant::now();
    let mut hand = false; // 指標現在是不是手指，只在變的時候才送序列
    // 上一輪的輸入框（字、游標）。變了就取消選中的訊息（見 selection_after_edit）。
    let mut last_input = (String::new(), 0usize);
    let res = loop {
        if (app.input.as_str(), app.caret) != (last_input.0.as_str(), last_input.1) {
            app.sel = selection_after_edit(app.sel.take(), (&last_input.0, last_input.1), (&app.input, app.caret));
            last_input = (app.input.clone(), app.caret);
        }
        term.draw(|f| draw(f, &mut app))?;

        while let Ok(u) = rx.try_recv() {
            app.apply(u);
        }

        // 換主題要跟上：一秒看一次主題檔的修改時間（一次 stat，不讀檔）。
        if last_theme.elapsed() > Duration::from_secs(1) {
            last_theme = Instant::now();
            app.theme.refresh();
            app.watch_state();
        }

        // daemon 沒登入：切到登入畫面，登入完回來把清單與開著的聊天室重讀一次。
        if app.needs_login {
            match login_screen(&mut term, &app.picker, &mut app.focused)? {
                Some(mid) => {
                    app.me = mid;
                    app.needs_login = false;
                    app.status.clear();
                    app.load_chats();
                    app.reload_open();
                }
                None => break Ok(()),
            }
        }
        app.update_preview();
        if app.peeking().is_none() && app.status == PEEK_HINT {
            app.status.clear();
        }
        // 欠著的已讀：回來看（焦點回來、浮層關了、預覽結束、捲回底部）的那一下就標。
        let viewing_now = app.viewing_open_chat();
        if retry_read(app.owe_read, viewing_now, app.was_viewing) {
            if let Some(c) = app.open.clone().and_then(|mid| app.chats.iter_mut().find(|c| c.mid == mid)) {
                c.unread = 0;
            }
            app.reload_open();
        }
        app.was_viewing = viewing_now;
        // 已讀／表情／編輯的推送：到時間重讀開著的聊天室。往上捲著的時候不重讀（會把載入的
        // 舊訊息丟掉），等捲回底部的下一個事件。選中訊息時照樣重讀：選取記的是 id，重讀後還選著。
        if app.reload_at.is_some_and(|t| Instant::now() >= t) {
            app.reload_at = None;
            if app.scroll == 0 {
                app.reload_open();
            }
        }
        // 播完的 mpv 收屍，不然留著殭屍行程，下次按也會誤判成「正在播」。
        if app.player.as_mut().is_some_and(|p| !matches!(p.try_wait(), Ok(None))) {
            app.player = None;
        }
        // 訊息搜尋：打字停下來 300 毫秒才跟 daemon 搜。
        if let Some(ms) = app.msg_search.as_mut().filter(|ms| ms.dirty.is_some_and(|t| t.elapsed() > Duration::from_millis(300))) {
            ms.dirty = None;
            let q = ms.query.clone();
            if q.trim().is_empty() {
                ms.found = archive::Found::default();
                ms.searched = q;
            } else {
                app.spawn(move || match client::search(&q) {
                    Ok(v) => Update::MsgHits(q, archive::parse(&v)),
                    Err(e) => Update::Error(format!("搜尋失敗：{e}")),
                });
            }
        }

        if !event::poll(Duration::from_millis(120))? {
            continue;
        }
        let ev = event::read()?;
        match ev {
            Event::FocusGained => app.focused = true,
            Event::FocusLost => app.focused = false,
            _ => {}
        }
        if let Event::Paste(text) = ev {
            app.on_paste(text);
            continue;
        }
        // 說明開著時滾輪捲說明。
        if let (true, Event::Mouse(m)) = (app.help, &ev) {
            let max = app.help_max.get();
            match m.kind {
                MouseEventKind::ScrollDown => app.help_scroll = app.help_scroll.saturating_add(3).min(max),
                MouseEventKind::ScrollUp => app.help_scroll = app.help_scroll.saturating_sub(3),
                _ => {}
            }
            continue;
        }
        // 浮層開著時滑鼠不作用，免得點穿到底下的清單。
        // 看圖時：點一下就關掉，其他滑鼠動作不理。
        if let (Event::Mouse(m), Some(_)) = (&ev, &app.viewer) {
            if matches!(m.kind, MouseEventKind::Down(_)) {
                app.viewer = None;
            }
            continue;
        }
        if matches!(ev, Event::Mouse(_)) && (app.help || app.search.is_some() || app.msg_search.is_some() || app.path_prompt.is_some() || app.react_picker || app.mention.is_some() || app.cat_prompt.is_some() || app.theme_picker.is_some() || app.sticker_pick.is_some()) {
            continue;
        }
        if let Event::Mouse(m) = ev {
            let (col, row) = (m.column, m.row);
            let in_list = app.list_area.contains(Position::new(col, row));
            let in_msgs = app.msg_area.contains(Position::new(col, row));
            match m.kind {
                // 滑到點得下去的東西上就換成手指：可開啟的訊息、清單裡的聊天室。
                MouseEventKind::Moved => {
                    // 上一幀畫的位置：msgs 可能已經換了，用 id 找回來（找不到就不算）。
                    let over_msg = app.msg_rects.iter().zip(&app.msg_ids).any(|((r, _), id)| {
                        r.contains(Position::new(col, row)) && app.msgs.iter().any(|m| &m.id == id && m.openable())
                    });
                    let over_chat = in_list && app.list_rows.iter().any(|(r, _)| r.contains(Position::new(col, row)));
                    let now = over_msg || over_chat;
                    if now != hand {
                        hand = now;
                        set_pointer(if hand { "pointer" } else { "default" });
                    }
                }
                MouseEventKind::Down(MouseButton::Left) if in_list => {
                    let hit = app
                        .list_rows
                        .iter()
                        .zip(&app.list_mids)
                        .find(|((r, _), _)| r.contains(Position::new(col, row)))
                        .map(|((_, t), mid)| (t.clone(), mid.clone()));
                    match hit {
                        // 清單從上一幀到現在可能重排過：用 mid 找回點到的那個，找不到就不開。
                        Some((ListRow::Chat(_), mid)) => {
                            if let Some(i) = app.chats.iter().position(|c| c.mid == mid) {
                                app.selected = i;
                                app.on_header = None;
                                app.open_selected();
                            }
                        }
                        Some((ListRow::Header(section), _)) => app.toggle_section(&section),
                        None => {}
                    }
                }
                // 點訊息：選中它；點得開的（↗）就直接開。跟面板「點下去」同一個行為。
                MouseEventKind::Down(MouseButton::Left) if in_msgs => {
                    let hit = app
                        .msg_rects
                        .iter()
                        .zip(&app.msg_ids)
                        .find(|((r, _), _)| r.contains(Position::new(col, row)))
                        .and_then(|(_, id)| app.msgs.iter().position(|m| &m.id == id));
                    if let Some(i) = hit {
                        app.select(Some(i));
                        app.open_msg(i);
                    }
                }
                // scroll 是「從最新往回跳過幾則」，所以往上滾要加。
                // 往上＝回溯歷史，跟捲軸與 PageUp 的直覺一致。
                MouseEventKind::ScrollUp if in_msgs => {
                    app.scroll = app.scroll.saturating_add(3);
                    app.on_scrolled();
                }
                MouseEventKind::ScrollDown if in_msgs => app.scroll = app.scroll.saturating_sub(3),
                MouseEventKind::ScrollUp if in_list => {
                    app.move_selection(-1);
                    app.peek = app.open.is_some();
                    app.sel = None;
                }
                MouseEventKind::ScrollDown if in_list => {
                    app.move_selection(1);
                    app.peek = app.open.is_some();
                    app.sel = None;
                }
                _ => {}
            }
            continue;
        }
        let Event::Key(key) = ev else { continue };
        if key.kind != KeyEventKind::Press {
            continue;
        }
        if key.code != KeyCode::Char('d') {
            app.unsend_armed = None;
        }
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
            break Ok(());
        }
        // 貼圖選單開著時，按鍵全部歸它。
        if let Some(pick) = app.sticker_pick {
            let n = app.sticker_page().len();
            let per_row = 6; // 跟畫面一樣：centered 的寬度是 6 格
            let tabs = app.packs.len() + 1;
            let next = match key.code {
                // 換一組：回到第一張。
                KeyCode::Tab => {
                    app.sticker_tab = (app.sticker_tab + 1) % tabs;
                    0
                }
                KeyCode::BackTab => {
                    app.sticker_tab = (app.sticker_tab + tabs - 1) % tabs;
                    0
                }
                KeyCode::Left => pick.saturating_sub(1),
                KeyCode::Right => (pick + 1).min(n.saturating_sub(1)),
                KeyCode::Up => pick.saturating_sub(per_row),
                KeyCode::Down => (pick + per_row).min(n.saturating_sub(1)),
                KeyCode::Enter | KeyCode::Char(' ') => {
                    app.sticker_pick = None;
                    if let Some(st) = app.sticker_page().get(pick).cloned() {
                        app.send_sticker(st);
                    }
                    continue;
                }
                KeyCode::Esc => {
                    app.sticker_pick = None;
                    continue;
                }
                _ => pick,
            };
            app.sticker_pick = Some(next);
            continue;
        }
        // 看圖時，按鍵全部歸它。
        if let Some(v) = app.viewer.as_ref() {
            match key.code {
                KeyCode::Left | KeyCode::Char('h') | KeyCode::Char('k') => app.viewer_step(true),
                KeyCode::Right | KeyCode::Char('l') | KeyCode::Char('j') => app.viewer_step(false),
                KeyCode::Char('o') => {
                    if let Some(path) = v.path.clone() {
                        app.status = system_open(&path);
                    }
                }
                KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => break Ok(()),
                // Esc／q／Enter 都是關掉。
                KeyCode::Esc | KeyCode::Char('q') | KeyCode::Enter => app.viewer = None,
                _ => {}
            }
            continue;
        }
        // 主題選單開著時，按鍵全部歸它。
        if let Some(tp) = app.theme_picker.as_mut() {
            match key.code {
                KeyCode::Up | KeyCode::Char('k') => tp.pick = tp.pick.saturating_sub(1),
                KeyCode::Down | KeyCode::Char('j') if tp.pick + 1 < tp.names.len() => tp.pick += 1,
                KeyCode::Enter => {
                    let name = tp.names[tp.pick].clone();
                    app.theme_picker = None;
                    app.status = match theme::save_choice(&name) {
                        Ok(()) => format!("主題：{name}"),
                        Err(e) => format!("主題存不了：{e}"),
                    };
                    continue;
                }
                KeyCode::Esc => {
                    app.theme = tp.original.clone();
                    app.theme_picker = None;
                    continue;
                }
                _ => {}
            }
            // 預覽：游標所在的主題直接套到整個畫面。
            if let Some(tp) = &app.theme_picker {
                app.theme = theme::Theme::load(&tp.names[tp.pick]);
            }
            continue;
        }
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('y') {
            let names = theme::all_names();
            let pick = names.iter().position(|n| *n == app.theme.name).unwrap_or(0);
            app.theme_picker = Some(ThemePicker { names, pick, original: app.theme.clone() });
            continue;
        }
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('b') {
            app.sidebar = match app.sidebar {
                Sidebar::Full => Sidebar::Names,
                Sidebar::Names => Sidebar::Hidden,
                Sidebar::Hidden => Sidebar::Full,
            };
            continue;
        }
        // 說明：可以捲（小螢幕放不下整份），Esc／q／?／F1／Enter 關閉。
        if app.help {
            let max = app.help_max.get();
            let page = 10;
            app.help_scroll = match key.code {
                KeyCode::Char('j') | KeyCode::Down => app.help_scroll.saturating_add(1),
                KeyCode::Char('k') | KeyCode::Up => app.help_scroll.saturating_sub(1),
                KeyCode::PageDown | KeyCode::Char(' ') => app.help_scroll.saturating_add(page),
                KeyCode::PageUp => app.help_scroll.saturating_sub(page),
                KeyCode::Home | KeyCode::Char('g') => 0,
                KeyCode::End | KeyCode::Char('G') => max,
                KeyCode::Esc | KeyCode::Enter | KeyCode::F(1) | KeyCode::Char('q') | KeyCode::Char('?') => {
                    app.help = false;
                    app.help_scroll
                }
                _ => app.help_scroll,
            }
            .min(max);
            continue;
        }
        if key.code == KeyCode::F(1) {
            app.help = true;
            app.help_scroll = 0;
            continue;
        }
        // 表情選單：數字選，其他鍵取消。
        if app.react_picker {
            match key.code {
                KeyCode::Char('1') => app.react_selected("NICE"),
                KeyCode::Char('2') => app.react_selected("LOVE"),
                KeyCode::Char('3') => app.react_selected("FUN"),
                KeyCode::Char('4') => app.react_selected("AMAZING"),
                KeyCode::Char('5') => app.react_selected("SAD"),
                KeyCode::Char('6') => app.react_selected("OMG"),
                KeyCode::Char('0') => app.react_selected("UNDO"),
                _ => app.react_picker = false,
            }
            continue;
        }
        // @ 選單：打字篩、↑↓ 選、Enter 放進輸入框、Esc 就只留一個 @。
        if app.mention.is_some() {
            let hits = app.mention_hits();
            let Some(m) = app.mention.as_mut() else { continue };
            match key.code {
                KeyCode::Esc => app.mention = None,
                KeyCode::Up => m.pick = m.pick.saturating_sub(1),
                KeyCode::Down if m.pick + 1 < hits.len() => m.pick += 1,
                KeyCode::Backspace if m.query.is_empty() => {
                    app.mention = None;
                    edit(&mut app.input, &mut app.caret, Edit::Backspace); // 連那個 @ 一起刪
                }
                KeyCode::Backspace => {
                    m.query.pop();
                    m.pick = 0;
                }
                KeyCode::Char(c) => {
                    m.query.push(c);
                    m.pick = 0;
                }
                KeyCode::Enter => {
                    if let Some((mid, name)) = hits.get(m.pick).cloned() {
                        insert_at(&mut app.input, &mut app.caret, &format!("{name} ")); // 輸入框裡已經有那個 @
                        app.pending_mentions.push((mid, name));
                    }
                    app.mention = None;
                }
                _ => {}
            }
            continue;
        }
        // 訊息搜尋開著時，按鍵全部歸它。
        if app.msg_search.is_some() {
            let Some(ms) = app.msg_search.as_mut() else { continue };
            let hits: Vec<(String, String)> = ms.found.hits.iter().map(|h| (h.chat.clone(), h.from_name.clone())).collect();
            match key.code {
                KeyCode::Esc => app.msg_search = None,
                KeyCode::Up => ms.pick = ms.pick.saturating_sub(1),
                KeyCode::Down if ms.pick + 1 < hits.len() => ms.pick += 1,
                KeyCode::Backspace => {
                    ms.query.pop();
                    ms.pick = 0;
                    ms.dirty = Some(Instant::now());
                }
                KeyCode::Char(c) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                    ms.query.push(c);
                    ms.pick = 0;
                    ms.dirty = Some(Instant::now());
                }
                KeyCode::Enter => {
                    if let Some((mid, from)) = hits.get(ms.pick).cloned() {
                        app.msg_search = None;
                        let name = app.chat_name(&mid).unwrap_or(from);
                        app.open_chat(mid, name);
                    }
                }
                _ => {}
            }
            continue;
        }
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('s') {
            app.start_msg_search();
            continue;
        }
        // 搜尋開著時，按鍵全部歸它。
        if app.search.is_some() {
            let hits = app.search_hits().len();
            // 選取丟了（見 Search::lost）就沒有選中的那筆：Enter／Ctrl-X 不做事。
            let picked = app.search.as_ref().filter(|s| !s.lost).map_or(usize::MAX, |s| s.pick);
            match key.code {
                KeyCode::Esc => app.search = None,
                // 轉傳的目的地選單裡不做這件事。
                KeyCode::Char('x')
                    if key.modifiers.contains(KeyModifiers::CONTROL) && app.search.as_ref().is_some_and(|s| s.forward.is_none()) =>
                {
                    let hits: Vec<(String, String, bool)> = app.search_hits().iter().map(|c| (c.mid.clone(), c.name.clone(), c.hidden)).collect();
                    if let Some((mid, name, hidden)) = hits.get(picked).cloned() {
                        let next = hits.get(picked + 1).or_else(|| picked.checked_sub(1).and_then(|p| hits.get(p))).map(|h| h.0.clone());
                        app.toggle_hidden(mid, name, !hidden, next);
                    }
                }
                KeyCode::Enter => {
                    let hit = app.search_hits().get(picked).map(|c| (c.mid.clone(), c.name.clone()));
                    let forward = app.search.as_ref().and_then(|s| s.forward.clone());
                    if let (Some((mid, name)), Some(item)) = (hit.clone(), forward) {
                        app.search = None;
                        app.forward_to(item, mid, name);
                    } else if let Some((mid, name)) = hit {
                        app.search = None;
                        // 清單裡有的話游標也移過去，沒有（排在 60 名外）就只開聊天室。
                        if let Some(i) = app.chats.iter().position(|c| c.mid == mid) {
                            app.selected = i;
                        }
                        app.open_chat(mid, name);
                    }
                }
                code => {
                    let Some(search) = app.search.as_mut() else { continue };
                    match code {
                        KeyCode::Up if search.lost => search.lost = false,
                        KeyCode::Down if search.lost => search.lost = false,
                        KeyCode::Up => search.pick = search.pick.saturating_sub(1),
                        KeyCode::Down if search.pick + 1 < hits => search.pick += 1,
                        KeyCode::Backspace => {
                            search.query.pop();
                            search.pick = 0;
                            search.lost = false;
                        }
                        KeyCode::Char(c) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                            search.query.push(c);
                            search.pick = 0;
                            search.lost = false;
                        }
                        _ => {}
                    }
                }
            }
            continue;
        }
        // 路徑輸入框開著時，按鍵全部歸它。
        // 分類選單開著時，按鍵全部歸它。
        if app.cat_prompt.is_some() {
            let choices = app.cat_choices();
            let Some(p) = app.cat_prompt.as_mut() else { continue };
            match key.code {
                KeyCode::Esc => app.cat_prompt = None,
                KeyCode::Up => p.pick = p.pick.saturating_sub(1),
                KeyCode::Down if p.pick + 1 < choices.len() => p.pick += 1,
                KeyCode::Backspace => {
                    p.query.pop();
                    p.pick = 0;
                }
                KeyCode::Char(c) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                    p.query.push(c);
                    p.pick = 0;
                }
                KeyCode::Enter => {
                    if let Some(choice) = choices.get(p.pick).cloned() {
                        app.apply_cat(choice);
                    }
                }
                _ => {}
            }
            continue;
        }
        if let Some(prompt) = app.path_prompt.as_mut() {
            match key.code {
                KeyCode::Esc => app.path_prompt = None,
                KeyCode::Tab => {
                    let completed = complete_path(&prompt.text).0;
                    prompt.set(completed);
                }
                KeyCode::Backspace => {
                    let mut text = prompt.text.clone();
                    text.pop();
                    prompt.set(text);
                }
                KeyCode::Char(c) => {
                    let text = format!("{}{c}", prompt.text);
                    prompt.set(text);
                }
                KeyCode::Enter => {
                    let text = prompt.text.clone();
                    // 是檔案才關掉；打錯了留著讓人改，錯誤顯示在狀態列。
                    if app.attach_file(&text) {
                        app.path_prompt = None;
                    }
                }
                _ => {}
            }
            continue;
        }
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('g') {
            app.end_peek(); // 預覽別的聊天室時：貼圖是送給開著的那個，先回到它
            app.open_sticker_picker();
            continue;
        }
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('n') {
            app.open_next_unread();
            continue;
        }
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('p') {
            app.toggle_vip();
            continue;
        }
        // 預覽別的聊天室時：只認移動、進入、回去。打字、貼上、附檔、送出都屬於開著的那個，
        // 這時畫面上卻是別人，一律不收。
        if let Some((pmid, pname)) = app.peeking().map(|c| (c.mid.clone(), c.name.clone())) {
            match key.code {
                // 進的是畫面上正在預覽的那個（用 mid，不用清單索引）。
                KeyCode::Enter => app.open_chat(pmid, pname),
                KeyCode::Esc => app.end_peek(),
                KeyCode::Up => app.move_selection(-1),
                KeyCode::Down => app.move_selection(1),
                KeyCode::Char('t') if key.modifiers.contains(KeyModifiers::CONTROL) => app.start_cat_prompt(),
                KeyCode::Char('q') if key.modifiers.contains(KeyModifiers::CONTROL) => {}
                KeyCode::Char(_) => app.status = PEEK_HINT.into(),
                _ => {}
            }
            continue;
        }
        if key.modifiers.contains(KeyModifiers::CONTROL) && app.open.is_some() {
            match key.code {
                // 隱藏在清單或 / 的結果裡做；聊天室裡按了不要打出一個 x。
                KeyCode::Char('x') => {
                    app.status = "隱藏聊天室：回清單（Esc）或在 / 的結果裡按 Ctrl-X".into();
                    continue;
                }
                KeyCode::Char('v') => {
                    app.paste();
                    continue;
                }
                KeyCode::Char('f') => {
                    let mut prompt = PathPrompt::default();
                    prompt.set("~/".into());
                    app.path_prompt = Some(prompt);
                    continue;
                }
                KeyCode::Char('t') => {
                    app.start_cat_prompt();
                    continue;
                }
                // 終端機慣用的編輯鍵。沒攔下來的話，Ctrl-A 會把「a」打進輸入框。
                KeyCode::Char(c @ ('a' | 'e' | 'w' | 'u' | 'k')) => {
                    let op = match c {
                        'a' => Edit::Home,
                        'e' => Edit::End,
                        'w' => Edit::DeleteWord,
                        'u' => Edit::DeleteToStart,
                        _ => Edit::DeleteToEnd,
                    };
                    edit(&mut app.input, &mut app.caret, op);
                    continue;
                }
                _ => {}
            }
        }
        let plain = !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
        match key.code {
            // 輸入框有字時 Enter 永遠是送出，不管有沒有選中訊息 —— 打到一半的字不能被吃掉。
            KeyCode::Enter if app.open.is_none() && app.on_header.is_some() => {
                app.toggle_current_section();
            }
            KeyCode::Enter => {
                if app.open.is_some() && (!app.input.is_empty() || app.attach.is_some()) {
                    app.send_input();
                } else if let Some(i) = app.cursor() {
                    app.open_msg(i);
                } else if app.open.is_none() {
                    app.open_selected();
                }
                // 聊天室開著、輸入框是空的、沒選訊息：什麼都不做。以前會開清單游標上的那個 ——
                // 窄視窗或從 / 開了隱藏的聊天室時，那個根本不在畫面上，還會被標成已讀。
            }
            KeyCode::Tab if app.open.is_some() => app.move_cursor(true),
            KeyCode::BackTab if app.open.is_some() => app.move_cursor(false),
            KeyCode::Backspace if app.open.is_none() => {}
            // 輸入框已經空了再按一次，才拿掉附件。
            KeyCode::Backspace if app.input.is_empty() => app.attach = None,
            KeyCode::Backspace => edit(&mut app.input, &mut app.caret, Edit::Backspace),
            // 輸入框的游標。沒開聊天室時沒有輸入框，這些鍵不做事。
            KeyCode::Left | KeyCode::Right | KeyCode::Home | KeyCode::End | KeyCode::Delete
                if app.open.is_some() =>
            {
                let word = key.modifiers.contains(KeyModifiers::CONTROL);
                let op = match key.code {
                    KeyCode::Left if word => Edit::WordLeft,
                    KeyCode::Right if word => Edit::WordRight,
                    KeyCode::Left => Edit::Left,
                    KeyCode::Right => Edit::Right,
                    KeyCode::Home => Edit::Home,
                    KeyCode::End => Edit::End,
                    _ => Edit::Delete,
                };
                edit(&mut app.input, &mut app.caret, op);
            }
            // 移清單游標＝開始預覽別的：選中的訊息不帶過去。
            KeyCode::Up => {
                app.move_selection(-1);
                app.peek = app.open.is_some();
                app.sel = None;
            }
            KeyCode::Down => {
                app.move_selection(1);
                app.peek = app.open.is_some();
                app.sel = None;
            }
            KeyCode::PageUp => {
                app.scroll = app.scroll.saturating_add(10);
                app.on_scrolled();
            }
            KeyCode::PageDown => app.scroll = app.scroll.saturating_sub(10),
            // 先取消選取，再按一次才回清單。
            KeyCode::Esc if app.cursor().is_some() => app.sel = None,
            // 引言拿掉，打到一半的字留著（跟面板一樣一次退一層）。
            KeyCode::Esc if app.reply_to.is_some() && app.peeking().is_none() => app.reply_to = None,
            KeyCode::Esc if app.attach.is_some() => {
                app.attach = None;
                app.status.clear();
            }
            KeyCode::Esc => app.leave_chat(),
            // 選中一則訊息、輸入框是空的：r 表情、d 收回。
            // Ctrl-D、Ctrl-R… 不是這些字母：只認沒按 Ctrl／Alt 的。
            KeyCode::Char('r') if plain && app.cursor().is_some() && app.input.is_empty() => app.react_picker = true,
            KeyCode::Char('d') if plain && app.cursor().is_some() && app.input.is_empty() => app.unsend_selected(),
            // 回覆可以接在打到一半的字上（Esc 拿掉引言後字還在，再選一則回覆），所以不要求輸入框是空的。
            KeyCode::Char('R') if plain && app.cursor().is_some() => app.start_reply(),
            KeyCode::Char('f') if plain && app.cursor().is_some() && app.input.is_empty() => app.start_forward(),
            // 選中一則貼圖按 s：送一張一樣的到這個聊天室（跟著貼）。
            // 訊息只帶貼圖 id，要在擁有的貼圖組裡找得到才送得出去。
            KeyCode::Char('s') if plain && app.cursor().is_some() && app.input.is_empty() => {
                match app.cursor().and_then(|i| app.msgs.get(i)).and_then(|m| m.sticker_id.clone()) {
                    Some(id) => match app.owned_sticker(&id) {
                        Ok(st) => {
                            app.sel = None;
                            app.send_sticker(st);
                        }
                        Err(e) => app.status = e,
                    },
                    None => app.status = "選中的不是貼圖".into(),
                }
            }
            // 群組裡打 @：挑人。一對一沒有要提及的對象。
            KeyCode::Char('@')
                if app.open.as_deref().is_some_and(|c| !c.starts_with('u')) =>
            {
                insert_at(&mut app.input, &mut app.caret, "@");
                app.start_mention();
            }
            KeyCode::Char(c) => {
                // 清單模式：字母一律是快捷鍵。輸入框屬於聊天室，沒開聊天室時它不存在 ——
                // 以前這裡還要求輸入框是空的，於是只要有字殘留在輸入框（離開聊天室沒清），
                // q 之類的鍵就全部被吃進一個看不見的輸入框。
                if app.open.is_none() && c == 'x' && key.modifiers.contains(KeyModifiers::CONTROL) {
                    // 清單上的都是沒隱藏的；游標在分區標題上時不做事。
                    if let Some(chat) = app.chats.get(app.selected).filter(|_| app.on_header.is_none()) {
                        let (mid, name) = (chat.mid.clone(), chat.name.clone());
                        app.toggle_hidden(mid, name, true, None);
                    }
                } else if !plain {
                    // 沒有處理的 Ctrl／Alt 組合（Ctrl-Q、Alt-D…）：不當成字母快捷鍵，也不打進輸入框。
                } else if app.open.is_none() {
                    match c {
                        'j' => app.move_selection(1),
                        'k' => app.move_selection(-1),
                        // 空白鍵：收合／展開游標所在的分區。
                        ' ' => app.toggle_current_section(),
                        'c' => app.start_cat_prompt(),
                        'n' => app.open_next_unread(),
                        'r' => app.load_chats(),
                        '/' => app.start_search(),
                        '?' => {
                            app.help = true;
                            app.help_scroll = 0;
                        }
                        'q' => break Ok(()),
                        _ => {}
                    }
                } else if app.input.is_empty() && c == 'g' {
                    app.load_older();
                } else if app.input.is_empty() && c == '/' {
                    app.start_search();
                } else {
                    insert_at(&mut app.input, &mut app.caret, c.encode_utf8(&mut [0; 4]));
                }
            }
            _ => {}
        }
    };

    if let Some(mut p) = app.player.take() {
        let _ = p.kill(); // 關掉 TUI 時語音也停
    }
    restore_terminal()?;
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_are_marked() {
        let text = rich("看這個https://a.example/x 很棒\n第二行", Color::Green);
        let spans: Vec<&str> = text.lines[0].spans.iter().map(|s| s.content.as_ref()).collect();
        assert_eq!(spans, ["看這個", "https://a.example/x", " 很棒"]);
        assert!(text.lines[0].spans[1].style.add_modifier.contains(Modifier::UNDERLINED));
        assert_eq!(text.lines.len(), 2);
    }

    #[test]
    fn paths_from_clipboard_and_drag() {
        // 檔案管理員給的是編碼過的 URI，中文檔名要解得回來。
        assert_eq!(local_path("file:///tmp/%E5%A0%B1%E5%83%B9%20v2.pdf\n"), "/tmp/報價 v2.pdf");
        // 不是 URI 的路徑原樣保留：檔名裡真的有 % 的不能被解掉。
        assert_eq!(local_path("/tmp/100%25.txt"), "/tmp/100%25.txt");
        assert_eq!(percent_decode("a%zzb%4"), "a%zzb%4"); // 壞掉的編碼不動
        let home = std::env::var("HOME").unwrap_or_default();
        assert_eq!(local_path("~/a.png"), format!("{home}/a.png"));
        assert_eq!(human_size(900), "900 B");
        assert_eq!(human_size(347_566), "340 KB");
        assert_eq!(human_size(3 * 1024 * 1024), "3.0 MB");
    }

    #[test]
    fn path_completion() {
        let dir = std::env::temp_dir().join(format!("enil-tui-test-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("reports")).unwrap();
        for f in ["report-jan.pdf", "report-feb.pdf", "notes.txt", ".hidden"] {
            std::fs::write(dir.join(f), b"x").unwrap();
        }
        let base = format!("{}/", dir.display());
        // 多個候選：補到共同前綴，目錄帶 /。
        let (text, names) = complete_path(&format!("{base}rep"));
        assert_eq!(text, format!("{base}report"));
        assert_eq!(names, ["report-feb.pdf", "report-jan.pdf", "reports/"]);
        // 唯一候選：補完整個名字。
        assert_eq!(complete_path(&format!("{base}no")).0, format!("{base}notes.txt"));
        // 隱藏檔要自己打出那個點才列。
        assert!(!complete_path(&base).1.contains(&".hidden".to_string()));
        assert_eq!(complete_path(&format!("{base}.")).1, [".hidden"]);
        // 沒有符合的：輸入不動。
        assert_eq!(complete_path(&format!("{base}zzz")).0, format!("{base}zzz"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn mention_positions_are_utf16() {
        let picked = vec![("u1".to_string(), "小安".to_string()), ("u2".to_string(), "Bob".to_string())];
        // 😀 在 UTF-16 是兩個單位：位置要照那樣算，不是位元組也不是字元數。
        let spans = mention_spans("😀 @小安 跟 @Bob 好", &picked);
        assert_eq!(spans, serde_json::json!([{"mid":"u1","start":3,"end":6},{"mid":"u2","start":9,"end":13}]));
        // 挑了又刪掉的不算。
        assert_eq!(mention_spans("沒有提及", &picked), serde_json::json!([]));
    }

    #[test]
    fn input_editing() {
        let run = |text: &str, caret: usize, ops: &[Edit]| {
            let (mut t, mut c) = (text.to_string(), caret);
            for op in ops {
                edit(&mut t, &mut c, *op);
            }
            (t, c)
        };
        // 中文一個字三個位元組，游標以字算。
        assert_eq!(run("你好世界", 4, &[Edit::Left, Edit::Left, Edit::Backspace]), ("你世界".into(), 1));
        assert_eq!(run("你好世界", 0, &[Edit::Delete, Edit::End]), ("好世界".into(), 3));
        // 頭尾按過頭不會壞。
        assert_eq!(run("ab", 0, &[Edit::Left, Edit::Backspace]), ("ab".into(), 0));
        assert_eq!(run("ab", 2, &[Edit::Right, Edit::Delete]), ("ab".into(), 2));
        // 詞：以空白分隔。
        assert_eq!(run("hello big world", 15, &[Edit::WordLeft]), ("hello big world".into(), 10));
        assert_eq!(run("hello big world", 15, &[Edit::DeleteWord]), ("hello big ".into(), 10));
        assert_eq!(run("hello big ", 10, &[Edit::DeleteWord]), ("hello ".into(), 6));
        assert_eq!(run("hello big world", 0, &[Edit::WordRight, Edit::WordRight]), ("hello big world".into(), 9));
        assert_eq!(run("hello world", 5, &[Edit::DeleteToStart]), (" world".into(), 0));
        assert_eq!(run("hello world", 5, &[Edit::DeleteToEnd]), ("hello".into(), 5));
        // 插入在游標處。
        let (mut t, mut c) = ("你世界".to_string(), 1);
        insert_at(&mut t, &mut c, "好");
        assert_eq!((t.as_str(), c), ("你好世界", 2));
    }

    #[test]
    fn input_window_keeps_caret_visible() {
        // 放得下：全部顯示，游標寬度照實算（中文兩格）。
        assert_eq!(input_window("你好", 1, 20), ("你好".into(), 2));
        // 放不下、游標在最後：顯示尾巴（跟以前一樣）。
        let (s, w) = input_window("abcdefghij", 10, 4);
        assert_eq!((s.as_str(), w), ("ghij", 4));
        // 游標在中間：游標前後都看得到。
        let (s, w) = input_window("abcdefghij", 5, 6);
        assert!(s.contains('e') && s.contains('f'), "{s}");
        assert!(w <= 6);
        // 換行顯示成 ⏎。
        assert_eq!(input_window("a\nb", 3, 10).0, "a⏎b");
    }

    #[test]
    fn viewing_needs_full_attention() {
        // 開著、有焦點、沒預覽別的、沒浮層、在最底下：才算在看。
        assert!(viewing(true, true, false, false, 0));
        assert!(!viewing(false, true, false, false, 0)); // 沒開聊天室
        assert!(!viewing(true, false, false, false, 0)); // 終端機沒焦點
        assert!(!viewing(true, true, true, false, 0)); // 在預覽清單上的別的聊天室
        assert!(!viewing(true, true, false, true, 0)); // 有浮層蓋著
        assert!(!viewing(true, true, false, false, 3)); // 往上捲著
    }

    #[test]
    fn late_pages_are_dropped() {
        // 開 A（第一次的回覆卡住）→ 換到 B → 再回 A → 推送觸發重讀 → 第一次的才回來。
        let mut p = Pages::default();
        let a1 = p.open();
        let b = p.open();
        assert!(!p.fresh(a1)); // 換到 B 之後，A 第一次的已經過期
        let a2 = p.open();
        assert!(!p.fresh(b));
        assert!(p.fresh(a2));
        p.shown(a2);
        let page = p.page();
        let a3 = p.reload();
        assert!(p.fresh(a3));
        p.shown(a3);
        assert!(!p.fresh(a1)); // 最舊的那個晚到：不能蓋掉有新訊息的那頁
        assert!(!p.fresh(a2));
        assert_ne!(p.page(), page); // 最新一頁換過了：接在舊頁後面的往前翻頁不能套
    }

    #[test]
    fn typing_clears_message_selection() {
        // 選了第 3 則，輸入框沒動：還選著（接著按 R 就是回覆它，輸入框原本有字也一樣）。
        assert_eq!(selection_after_edit(Some(3), ("草稿", 2), ("草稿", 2)), Some(3));
        // 開始打字、刪字、移游標：取消選取，之後的 R 只是字。
        assert_eq!(selection_after_edit(Some(3), ("", 0), ("O", 1)), None);
        assert_eq!(selection_after_edit(Some(3), ("Ok", 2), ("O", 1)), None);
        assert_eq!(selection_after_edit(Some(3), ("Ok", 2), ("Ok", 1)), None);
    }

    #[test]
    fn selection_is_anchored_by_id() {
        let ids = ["a1", "a2", "a3"];
        // 同一個聊天室、那則還在：找得到，不管它現在排第幾。
        assert_eq!(resolve_selection(Some(("A", "a2")), Some("A"), ids.into_iter()), Some(1));
        assert_eq!(resolve_selection(Some(("A", "a2")), Some("A"), ["x", "y", "a2"].into_iter()), Some(2));
        // 畫面上換成別的聊天室（j 移到 Alice、隱藏後回清單）：沒有選取，r／d 不會動到別人的訊息。
        assert_eq!(resolve_selection(Some(("A", "a2")), Some("B"), ids.into_iter()), None);
        assert_eq!(resolve_selection(Some(("A", "a2")), None, ids.into_iter()), None);
        // 那則不見了（被刪掉）：沒有選取。
        assert_eq!(resolve_selection(Some(("A", "a9")), Some("A"), ids.into_iter()), None);
        assert_eq!(resolve_selection(None, Some("A"), ids.into_iter()), None);
    }

    #[test]
    fn search_pick_follows_the_chat() {
        let hits = ["u3".to_string(), "u1".into(), "u2".into()];
        assert_eq!(repick("u1", &hits), Some(1)); // 重排了：跟著聊天室走
        assert_eq!(repick("u9", &hits), None); // 不在了：不選，不退回別筆
    }

    #[test]
    fn help_wraps_by_display_width() {
        assert_eq!(wrap_width("一二三四五", 4), ["一二", "三四", "五"]);
        assert_eq!(wrap_width("ab一", 3), ["ab", "一"]);
        assert_eq!(wrap_width("短", 10), ["短"]);
    }

    #[test]
    fn reopening_same_chat_drops_older_page() {
        // A 開著、沒有請求在路上 → 按 g（往前翻，記下這一頁）→ Esc → 再開 A。
        let mut p = Pages::default();
        let a = p.open();
        p.shown(a);
        let page = p.page();
        let again = p.open();
        assert_ne!(p.page(), page); // 往前翻的那頁晚到：接不上重開後的頁
        assert!(p.fresh(again));
        assert!(!p.fresh(a));
    }

    #[test]
    fn owed_read_retries_only_on_return() {
        assert!(retry_read(true, true, false)); // 剛回來看：補標
        assert!(!retry_read(true, true, true)); // 一直在看（例如上次失敗了）：不每一幀重送
        assert!(!retry_read(true, false, true)); // 走開了
        assert!(!retry_read(false, true, false)); // 沒欠
    }

    #[test]
    fn fit_counts_display_width() {
        assert_eq!(fit("短", 10), "短");
        assert_eq!(fit("工程部公告與值班", 9), "工程部公…"); // 寬字元兩格
        assert_eq!(fit("abcdef", 4), "abc…");
    }
}
