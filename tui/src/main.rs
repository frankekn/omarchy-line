//! enil-tui —— 在終端機用 LINE。
//!
//! 這支程式不碰 LINE 協定：它只是 omarchy-line 的 enil daemon 的消費者，
//! 走 unix socket 收發一行一個 JSON、讀 state.json。跟 omarchy 面板是同一個契約
//! （docs/protocol.md）。
//!
//! 版面：左邊聊天室清單、右邊訊息、底下輸入列。
//! 網路請求都丟到背景執行緒，UI 執行緒不阻塞 —— daemon 抓歷史要跟 LINE
//! 來回一趟，同步做會整個卡住。

mod app;
mod archive;
mod categories;
mod input;
mod login;
mod stickers;
mod store;
mod theme;
mod ui;
pub(crate) use enil_tui::{client, model};

use app::{complete_path, retry_read, selection_after_edit, system_open, Pages, PEEK_HINT};
use input::{edit, insert_at, Edit};
use login::login_screen;
use stickers::{load_stickers, StickerPack};
use ui::draw;

use crossterm::event::{
    self, DisableBracketedPaste, DisableFocusChange, DisableMouseCapture, EnableBracketedPaste,
    EnableFocusChange, EnableMouseCapture, Event,
    KeyCode, KeyEventKind, KeyModifiers, MouseButton, MouseEventKind,
};
use crossterm::terminal::{disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen};
use crossterm::execute;
use model::{Chat, Msg};
use ratatui::prelude::*;
use ratatui_image::picker::Picker;
use ratatui_image::protocol::{Protocol, StatefulProtocol};
use std::collections::{HashMap, HashSet};
use serde_json::Value;
use std::io::{stdout, IsTerminal, Write};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// state.json 讀到的一份：登入狀態與聊天室清單。
struct StateSnap {
    boot: String,
    /// chatsRevision：比推送來的聊天室列舊就不能蓋過去。
    revision: i64,
    /// 登入完成後自己的 mid。還沒登入就是 None。
    me: Option<String>,
    /// 全部的聊天室，含隱藏的（搜尋用）。
    chats: Vec<Chat>,
    /// 分類名稱（daemon 的順序）。
    categories: Vec<String>,
    /// LINE 限制了帳號、daemon 停掉自動連線時的代碼（`link.reason == "restricted"`）。
    restricted: Option<String>,
}

/// 掛著等送出的附件。
#[derive(Clone)]
enum Attach {
    /// 本機檔案（路徑）。
    File(String),
    /// 剪貼簿的圖片：daemon 讀好、存成快照的名字（probeClipboardImage 的 stage）。
    Clipboard(String),
}

/// 確定沒送出去的東西：原封不動還回輸入框，不要讓人重打一次。
struct Unsent {
    input: String,
    mentions: Vec<(String, String)>,
    attach: Option<Attach>,
    reply: Option<model::Reply>,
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
    /// daemon 推來的新訊息（chat mid、訊息原樣）。在 UI 執行緒用當下的 me 解，
    /// 中途換帳號登入後「哪些是自己發的」才不會用舊的帳號判斷。
    Incoming(String, Value),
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
    /// 確定沒送出去（daemon 拒絕或根本連不上）：把沒送出的東西還回去。
    SendFailed { chat: String, unsent: Unsent, error: String },
    /// 送出結果不明：請求寫出去了，回覆沒回來（斷線、逾時）。daemon 可能已經交給 LINE ——
    /// 不能把內容還回輸入框讓人再按一次 Enter。記下 requestId，等 history 或 message 事件帶回同一個 id。
    /// rest：這次根本還沒送的部分（附件未確認時，後面的文字還沒送），照 SendFailed 的規則還回去。
    Unconfirmed { chat: String, request_id: String, error: String, rest: Option<Unsent> },
    /// 剪貼簿的圖片 daemon 讀好了（聊天室、快照名或錯誤）。
    ClipboardStaged { chat: String, result: Result<String, String> },
    /// 釘選／取消釘選沒成功：清單先照新的排了，重讀 state.json 排回來。
    PinFailed(String),
    /// 分類沒存成：同 PinFailed，清單先照新的排了，重讀 state.json 排回來。
    CatFailed(String),
    /// 舊的 enil-tui/categories 搬進 daemon 的結果（搬了幾筆，略過幾筆）。
    Migrated(Result<(usize, usize), String>),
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

/// 送出結果不明時狀態列的開頭。確認之後靠它判斷狀態列上的是不是這句。
const UNCONFIRMED: &str = "送出未確認";

/// 清單上的一列。
#[derive(Clone)]
enum ListRow {
    Chat(usize),
    /// 分區標題（分區名稱）。
    Header(String),
}

/// 讀 state.json 並整理成畫面要的。在背景執行緒跑（真的 daemon 的檔案有幾百 KB）。
fn load_state() -> Result<StateSnap, String> {
    let state = client::read_state()?;
    Ok(StateSnap {
        boot: state.get("bootId").and_then(Value::as_str).unwrap_or("").to_string(),
        revision: state.get("chatsRevision").and_then(Value::as_i64).unwrap_or(0),
        me: logged_in_mid(&state),
        chats: model::parse_chats(state.get("chats").unwrap_or(&Value::Null)),
        categories: model::parse_categories(state.get("categories").unwrap_or(&Value::Null)),
        restricted: (state.pointer("/link/reason").and_then(Value::as_str) == Some("restricted"))
            .then(|| state.pointer("/link/code").and_then(Value::as_str).unwrap_or("?").to_string()),
    })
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
    /// 不分類：回到自動區（群組／一對一／官方帳號）。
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
    /// LINE 限制了帳號（代碼）：daemon 已經停掉自動連線。狀態列一直顯示，跟面板的限制通知一樣。
    restricted: Option<String>,
    /// 送出結果不明的 requestId。history 或推送帶回同一個 id 就拿掉（見 confirm_sent）。
    unconfirmed: HashSet<String>,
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
    /// 掛著等送出的附件。Enter 送出，Esc 或在空的輸入框按 Backspace 取消。
    attach: Option<Attach>,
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

/// 換滑鼠指標的形狀（OSC 22，名稱同 CSS cursor）。ghostty、kitty、foot 認得，
/// 不認得的終端機會安靜忽略。
fn set_pointer(shape: &str) {
    let mut out = stdout();
    let _ = write!(out, "\x1b]22;{shape}\x1b\\");
    let _ = out.flush();
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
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
        restricted: None,
        unconfirmed: HashSet::new(),
        narrow: false,
        peek_cache: HashMap::new(),
        drafts: HashMap::new(),
        peek: false,
        preview: None,
        preview_seen: None,
        preview_moved: Instant::now(),
        sidebar: Sidebar::Full,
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
        cats: categories::Categories::load(&store::dir()),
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
    app.spawn(|| {
        Update::Migrated(categories::migrate(
            &store::dir(),
            || client::categories().map(|v| v.get("categories").and_then(Value::as_array).map_or(0, Vec::len)),
            |chat, category| client::set_category_call(chat, Some(category)).map(drop),
        ))
    });

    // 推送：一條常駐連線收新訊息與聊天室列。daemon 重啟會斷線，隔幾秒再連。
    // 事件依 seq 去重；boot 變了就是 daemon 重啟過，seq 從頭算，也要整個重讀。
    {
        let tx = app.tx.clone();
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
                        let _ = tx.send(Update::Incoming(chat, ev.get("message").cloned().unwrap_or(Value::Null)));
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
            app.toggle_pin();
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
            KeyCode::Backspace if app.input.is_empty() => app.drop_attach(),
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
                app.drop_attach();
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
