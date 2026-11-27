//! App 的行為：背景執行緒回來的 Update 怎麼套上畫面、按鍵與滑鼠怎麼變成動作，
//! 以及這些用到的小函式（剪貼簿、路徑、通知…）。

use crate::client::CallError;
use crate::input::insert_at;
use crate::model::{Chat, Msg};
use crate::stickers::{decode_apng, parse_packs, stickers_path, STICKERS_MAX, STICKER_CELL};
use crate::ui::fit;
use crate::{
    archive, categories, client, load_state, model, store, App, Attach, CatChoice, CatPrompt, Forward,
    HideAnchor, ListRow, MediaJob, MsgSearch, Search, Unsent, Update, Viewer, UNCONFIRMED,
};
use ratatui::prelude::*;
use ratatui_image::protocol::Protocol;
use ratatui_image::Resize;
use serde_json::Value;
use std::io::{stdout, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

/// 放掉 probeClipboardImage 留下的快照（不送了、或回來時已經換了聊天室）。
fn discard_stage(stage: String) {
    thread::spawn(move || {
        let _ = client::discard_clipboard_image(&stage);
    });
}

/// 把 rows 併進 msgs（舊的在前）：同 id 的換掉，新的照時間插進去，其餘不動。
fn merge_by_id(msgs: &mut Vec<Msg>, rows: Vec<Msg>) {
    for row in rows {
        match msgs.iter_mut().find(|m| m.id == row.id) {
            Some(m) => *m = row,
            None => {
                let at = msgs.iter().position(|m| m.time > row.time).unwrap_or(msgs.len());
                msgs.insert(at, row);
            }
        }
    }
}

/// 開著的聊天室的請求序號。回覆可能晚到（先開 A、換到 B、再回 A，第一次的 A 才回來），
/// 每個最新一頁的請求都有一個遞增的序號，只套用比畫面上那頁新的。
#[derive(Default)]
pub(crate) struct Pages {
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

impl App {
    pub(crate) fn spawn<F>(&self, f: F)
    where
        F: FnOnce() -> Update + Send + 'static,
    {
        let tx = self.tx.clone();
        thread::spawn(move || {
            let _ = tx.send(f());
        });
    }

    /// 重讀 state.json（聊天室清單與登入狀態都在裡面，daemon 沒有對應的 socket 指令）。
    pub(crate) fn load_chats(&mut self) {
        self.spawn(|| match load_state() {
            Ok(snap) => Update::State(snap),
            Err(e) => Update::Error(e),
        });
    }

    /// 主迴圈定期呼叫：state.json 改過了（daemon 每次都是整檔重寫）就重讀。只 stat，不讀檔。
    pub(crate) fn watch_state(&mut self) {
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
        if let Some(j) = a.search.and_then(|mid| self.search_hits().iter().position(|c| c.mid == mid))
            && let Some(s) = self.search.as_mut() {
                s.pick = j;
                s.lost = false;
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
    pub(crate) fn leave_chat(&mut self) {
        self.sel = None;
        self.stash_draft();
        self.open = None;
        self.drop_attach();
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
    pub(crate) fn cursor(&self) -> Option<usize> {
        let shown = if self.peeking().is_some() { None } else { self.msgs_chat() };
        resolve_selection(self.sel.as_ref().map(|(c, i)| (c.as_str(), i.as_str())), shown.as_deref(), self.msgs.iter().map(|m| m.id.as_str()))
    }

    /// 選 msgs 的第 i 則（記成聊天室＋訊息 id）。None＝取消選取。
    pub(crate) fn select(&mut self, i: Option<usize>) {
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
    pub(crate) fn owned_sticker(&mut self, id: &str) -> Result<model::Sticker, String> {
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

    /// 照分區排（★ 釘選 → 分類 → 群組 → 一對一 → 官方帳號），區內維持最近活動的順序。
    /// 清單畫出來的順序就是 chats 的順序，所以分區一定是連續的。
    /// selected 是索引，排完要指回原本那個聊天室。
    fn sort_sections(&mut self) {
        let selected = self.chats.get(self.selected).map(|c| c.mid.clone());
        let cats = &self.cats;
        self.chats.sort_by_key(|c| cats.section(c).1); // 穩定排序
        if let Some(i) = selected.and_then(|mid| self.chats.iter().position(|c| c.mid == mid)) {
            self.selected = i;
        }
    }

    pub(crate) fn section_of(&self, i: usize) -> String {
        self.chats.get(i).map_or_else(String::new, |c| self.cats.section(c).0)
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
    pub(crate) fn move_selection(&mut self, delta: i32) {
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
    pub(crate) fn toggle_section(&mut self, section: &str) {
        if let Err(e) = self.cats.toggle_collapsed(section) {
            self.status = format!("收合狀態存不了：{e}");
        }
        if self.on_header.is_none() && !self.visible(self.selected) {
            self.on_header = Some(section.to_string());
        }
    }

    /// n／Ctrl-N：照清單順序找下一個有未讀的聊天室並打開，到底繞回最上面。
    /// 收合的分區也找（未讀數在標題上看得到，不能因為收起來就跳過），找到就展開那一區。
    pub(crate) fn open_next_unread(&mut self) {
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
    pub(crate) fn toggle_current_section(&mut self) {
        let section = self.on_header.clone().unwrap_or_else(|| self.section_of(self.selected));
        self.toggle_section(&section);
    }

    /// c／Ctrl-T：幫畫面上的那個聊天室（預覽中的、開著的，或清單選中的）選分類。
    pub(crate) fn start_cat_prompt(&mut self) {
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
    pub(crate) fn cat_choices(&self) -> Vec<CatChoice> {
        let Some(p) = &self.cat_prompt else { return vec![] };
        let q = p.query.trim();
        let mut out: Vec<CatChoice> = self
            .cats
            .names
            .iter()
            .filter(|n| n.to_lowercase().contains(&q.to_lowercase()))
            .map(|n| CatChoice::Existing(n.clone()))
            .collect();
        if !q.is_empty() && !self.cats.names.iter().any(|n| n == q) && !categories::reserved(q) {
            out.insert(0, CatChoice::New(q.to_string()));
        }
        if self.category_of(&p.mid).is_some() {
            out.push(CatChoice::Clear);
        }
        out
    }

    /// 這個聊天室現在的分類（清單上的那一列）。
    pub(crate) fn category_of(&self, mid: &str) -> Option<&str> {
        self.all_chats.iter().chain(self.chats.iter()).find(|c| c.mid == mid)?.category.as_deref()
    }

    /// 放進分類（或不分類）：清單先照新的排，daemon 的 setCategory 寫完 state.json 會再對一次；
    /// 沒成功就重讀 state.json 排回來（同 toggle_pin）。
    pub(crate) fn apply_cat(&mut self, choice: CatChoice) {
        let Some(p) = self.cat_prompt.take() else { return };
        let cat = match choice {
            CatChoice::Existing(n) | CatChoice::New(n) => Some(n),
            CatChoice::Clear => None,
        };
        if let Some(c) = cat.as_ref().filter(|c| !self.cats.names.contains(c)) {
            self.cats.names.push(c.clone()); // daemon 建在最後面
        }
        for c in self.chats.iter_mut().chain(self.all_chats.iter_mut()).filter(|c| c.mid == p.mid) {
            c.category = cat.clone();
        }
        // 放進一個收合的分區：打開它，不然剛分好的聊天室（還可能是游標所在的）就不見了。
        let pinned = self.is_pinned(&p.mid);
        if let Some(section) = self.chats.iter().find(|c| c.mid == p.mid).map(|c| self.cats.section(c).0) {
            let _ = self.cats.expand(&section);
        }
        self.sort_sections();
        let done = match &cat {
            Some(c) if pinned => format!("{} 放進「{c}」（已釘選，仍顯示在釘選區）", p.name),
            Some(c) => format!("{} 放進「{c}」", p.name),
            None => format!("{} 不分類", p.name),
        };
        self.status = done.clone();
        self.spawn(move || match client::set_category(&p.mid, cat.as_deref()) {
            Ok(_) => Update::Status(done),
            Err(e) => Update::CatFailed(format!("分類失敗：{e}")),
        });
    }

    /// 開著聊天室，但右邊正在預覽清單上選中的另一個。輸入框這時不收字：
    /// 它屬於開著的那個，畫面上卻是別人 —— 一個 Enter 就送錯人。
    pub(crate) fn peeking(&self) -> Option<&Chat> {
        let open = self.open.as_ref()?;
        let chat = self.chats.get(self.selected)?;
        (self.peek && !self.narrow && self.on_header.is_none() && &chat.mid != open).then_some(chat)
    }

    /// Esc：不預覽了，回到開著的那個；清單游標也移回它。
    pub(crate) fn end_peek(&mut self) {
        self.peek = false;
        if let Some(i) = self.open.as_ref().and_then(|mid| self.chats.iter().position(|c| &c.mid == mid)) {
            self.selected = i;
        }
    }

    fn is_pinned(&self, mid: &str) -> bool {
        self.all_chats.iter().chain(self.chats.iter()).any(|c| c.mid == mid && c.pinned)
    }

    /// Ctrl-P：釘選畫面上的那個聊天室（開著的，或正在預覽的），或取消。用 daemon 的 pin／unpin，
    /// 面板與網頁看到的是同一份。清單先照新的排，daemon 寫完 state.json 會再對一次。
    pub(crate) fn toggle_pin(&mut self) {
        let target = match (self.peeking(), &self.open) {
            (Some(c), _) => Some((c.mid.clone(), c.name.clone())),
            (None, Some(mid)) => Some((mid.clone(), self.open_name.clone())),
            (None, None) => self.chats.get(self.selected).map(|c| (c.mid.clone(), c.name.clone())),
        };
        let Some((mid, name)) = target else { return };
        let pinned = !self.is_pinned(&mid);
        for c in self.chats.iter_mut().chain(self.all_chats.iter_mut()).filter(|c| c.mid == mid) {
            c.pinned = pinned;
        }
        self.sort_sections();
        let done = if pinned { format!("★ 已釘選 {name}") } else { format!("已取消釘選 {name}") };
        self.status = done.clone();
        self.spawn(move || match client::set_pinned(&mid, pinned) {
            Ok(_) => Update::Status(done),
            Err(e) => Update::PinFailed(format!("{}失敗：{e}", if pinned { "釘選" } else { "取消釘選" })),
        });
    }

    /// 送出結果不明的那幾則：history 或推送帶回同一個 requestId，就是真的送到了。
    fn confirm_sent(&mut self, msgs: &[Msg]) {
        if self.unconfirmed.is_empty() {
            return;
        }
        let before = self.unconfirmed.len();
        for id in msgs.iter().filter_map(|m| m.request_id.as_ref()) {
            self.unconfirmed.remove(id);
        }
        if self.unconfirmed.len() < before && self.status.starts_with(UNCONFIRMED) {
            self.status = if self.unconfirmed.is_empty() {
                "剛才沒確認的訊息已經送到了".into()
            } else {
                format!("{UNCONFIRMED}：還有 {} 則等確認", self.unconfirmed.len())
            };
        }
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
            // 本機刪掉了整個聊天室：開著的就回清單；清單靠 state.json 更新。
            "deleteChat" => {
                if is_open {
                    self.leave_chat();
                    self.status = "這個聊天室的本機紀錄已刪除".into();
                }
                self.load_chats();
            }
            // 背景重新驗證過的一頁：照 id 換掉或補上，其餘不動（docs/protocol.md 的 history 事件）。
            "history" => {
                let mut rows = model::parse_msgs(data.get("messages").unwrap_or(&Value::Null), &self.me);
                self.confirm_sent(&rows);
                if self.msgs_chat().as_deref() == Some(chat.as_str()) && !rows.is_empty() {
                    self.fetch_media(&chat, &mut rows);
                    merge_by_id(&mut self.msgs, rows);
                }
            }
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

    pub(crate) fn update_preview(&mut self) {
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

    pub(crate) fn open_selected(&mut self) {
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

    pub(crate) fn open_chat(&mut self, mid: String, name: String) {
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
        self.drop_attach();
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
    pub(crate) fn start_search(&mut self) {
        self.search = Some(Search::default());
    }

    /// Ctrl-S：開訊息搜尋。打字停一下才跟 daemon 搜（見主迴圈）。
    pub(crate) fn start_msg_search(&mut self) {
        self.msg_search = Some(MsgSearch {
            query: String::new(),
            pick: 0,
            found: archive::Found::default(),
            searched: String::new(),
            dirty: None,
        });
    }

    /// 聊天室名稱。搜尋結果裡只有 mid；一對一的找不到時用發話者名字（就是對方）。
    pub(crate) fn chat_name(&self, mid: &str) -> Option<String> {
        self.chats.iter().chain(self.all_chats.iter()).find(|c| c.mid == mid).map(|c| c.name.clone())
    }

    /// 搜尋結果：名稱包含關鍵字（不分大小寫），維持「最近有動靜的在前」。
    pub(crate) fn search_hits(&self) -> Vec<&Chat> {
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
    pub(crate) fn viewing_open_chat(&self) -> bool {
        viewing(self.open.is_some(), self.focused, self.peeking().is_some(), self.overlay_open(), self.scroll)
    }

    /// 重讀開著的聊天室最新一頁。使用者正在看才順便標已讀；沒在看就只更新畫面，
    /// 並記下欠一次已讀（這一頁裡可能有沒讀的，例如斷線期間進來的），回來看時再標。
    pub(crate) fn reload_open(&mut self) {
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

    pub(crate) fn load_older(&mut self) {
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
    pub(crate) fn on_scrolled(&mut self) {
        self.clamp_scroll();
        if (self.scroll as usize) + 5 >= self.msgs.len() {
            self.load_older();
        }
    }

    /// Tab／Shift-Tab：在可開啟的訊息之間移動。從最新的開始往舊的走，走到頭就取消選取。
    pub(crate) fn move_cursor(&mut self, older: bool) {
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
        if let Some(i) = next
            && !self.msg_rects.iter().any(|(_, idx)| *idx == i) {
                self.scroll = (len - 1 - i) as u16;
            }
    }

    /// 開啟一則訊息：有原檔的下載後交給系統，否則開它的連結。
    pub(crate) fn open_msg(&mut self, i: usize) {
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
    pub(crate) fn viewer_step(&mut self, older: bool) {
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
        let _ = store::write_atomic(&stickers_path(), body.as_bytes());
    }

    /// 送貼圖到開著的聊天室，並把它排到貼圖選單最前面。
    pub(crate) fn send_sticker(&mut self, st: model::Sticker) {
        let Some(mid) = self.open.clone() else { return };
        self.stickers.retain(|s| *s != st);
        self.stickers.insert(0, st.clone());
        self.stickers.truncate(STICKERS_MAX);
        self.save_stickers();
        self.status = "送出貼圖…".into();
        self.spawn(move || {
            let rid = client::new_request_id();
            match client::send_sticker(&mid, &st, &rid) {
                Ok(_) => Update::Sent,
                Err(CallError::Refused(e)) => Update::Error(format!("貼圖送不出去：{e}")),
                Err(CallError::Unconfirmed(e)) => Update::Unconfirmed { chat: mid, request_id: rid, error: e, rest: None },
            }
        });
    }

    /// Ctrl-G：開貼圖選單。第一次開時跟 daemon 要擁有的貼圖組；縮圖畫到時才要（見 want_sticker_image）。
    pub(crate) fn open_sticker_picker(&mut self) {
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
    pub(crate) fn anim_frame(&mut self, id: &str, size: Size, start: Option<Instant>) -> Option<&Protocol> {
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
    pub(crate) fn sticker_page(&self) -> &[model::Sticker] {
        match self.sticker_tab {
            0 => &self.stickers,
            t => self.packs.get(t - 1).map_or(&[][..], |p| &p.stickers[..]),
        }
    }

    /// 畫到某張貼圖時才跟 daemon 要縮圖（一組 40 張，全部預先抓太多）。
    /// 圖檔網址在貼圖組的清單裡；清單還沒回來就等下一幀再要。
    pub(crate) fn want_sticker_image(&mut self, id: &str) {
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
                if animated
                    && let Some(frames) = decode_apng(&path) {
                        return Update::StickerFrames(id, frames);
                    }
                Update::StickerImage(id, path)
            }
            Err(_) => Update::StickerImage(id, String::new()),
        }));
    }

    /// 選中的那則：r 表情、d 收回。
    pub(crate) fn react_selected(&mut self, kind: &'static str) {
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
    pub(crate) fn start_forward(&mut self) {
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

    pub(crate) fn forward_to(&mut self, item: Forward, mid: String, name: String) {
        self.status = format!("轉傳到 {name}…");
        self.spawn(move || {
            let rid = client::new_request_id();
            let sent = match item {
                Forward::Text(text) => client::send(&mid, &text, serde_json::json!([]), &rid),
                Forward::Sticker(st) => client::send_sticker(&mid, &st, &rid),
                Forward::File { chat, message_id } => {
                    let path = client::download(&chat, &message_id)
                        .and_then(|v| v.get("path").and_then(Value::as_str).map(str::to_string).ok_or("daemon 沒回路徑".into()));
                    match path {
                        Ok(path) => client::send_file(&mid, &path, &rid),
                        Err(e) => Err(CallError::Refused(e)),
                    }
                }
            };
            match sent {
                Ok(_) => Update::Status(format!("已轉傳到 {name}")),
                Err(CallError::Refused(e)) => Update::Error(format!("轉傳失敗：{e}")),
                Err(CallError::Unconfirmed(e)) => Update::Unconfirmed { chat: mid, request_id: rid, error: e, rest: None },
            }
        });
    }

    /// R：回覆選中的那則。輸入框上面出現引言，Enter 送出。跟面板一樣，收回的與系統事件不能回。
    pub(crate) fn start_reply(&mut self) {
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
    pub(crate) fn toggle_hidden(&mut self, mid: String, name: String, hide: bool, search_next: Option<String>) {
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

    pub(crate) fn unsend_selected(&mut self) {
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
    pub(crate) fn start_mention(&mut self) {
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
    pub(crate) fn mention_hits(&self) -> Vec<(String, String)> {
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
    fn restore_unsent(&mut self, chat: &str, u: Unsent) -> bool {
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

    pub(crate) fn apply(&mut self, u: Update) {
        match u {
            Update::State(snap) => {
                // 連得上 socket 不代表有登入：daemon 重啟後憑證失效、被踢下線都會在這裡看到。
                // 主迴圈看到 needs_login 就切去登入畫面。
                self.needs_login = snap.me.is_none();
                self.restricted = snap.restricted;
                // 選取要跟著聊天室走，不是跟著位置。state.json 每次有新訊息都會重寫，期間誰收到
                // 新訊息誰就排到前面 —— 只記位置的話，選取會自己跳到別的聊天室，右邊的預覽也跟著換
                // （「沒人碰，TUI 自己換了聊天室」就是這個）。所以先記住是哪一個，換完再找回來（set_chats）。
                // 比推送來的聊天室列舊的檔案不能蓋過去（docs/protocol.md 的 Push frames）。
                let first = self.chats_rev.is_none();
                if self.newer_chats(&snap.boot, snap.revision) {
                    self.cats.names = snap.categories;
                    self.set_chats(snap.chats);
                    if first {
                        self.status.clear();
                    }
                }
            }
            Update::ChatRow(boot, revision, row) => {
                // 還沒有基底清單（第一份 state.json 還沒讀到）：不能拿這一列當整份清單，
                // 也不能讓它的 revision 把等一下那份完整的擋掉。去讀完整的。
                if self.chats_rev.is_none() {
                    self.load_chats();
                    return;
                }
                if self.newer_chats(&boot, revision) {
                    let mut all = self.all_chats.clone();
                    match all.iter_mut().find(|c| c.mid == row.mid) {
                        Some(c) => *c = row,
                        None => all.insert(0, row),
                    }
                    self.set_chats(all);
                }
            }
            Update::ClipboardStaged { chat, result } => match result {
                Ok(stage) if self.open.as_deref() == Some(chat.as_str()) => {
                    self.drop_attach();
                    self.attach = Some(Attach::Clipboard(stage));
                    self.status = "已附加剪貼簿的圖片，Enter 送出".into();
                }
                // 等的這段時間換了聊天室：附件是給剛才那個的，放掉。
                Ok(stage) => discard_stage(stage),
                Err(e) => self.status = e,
            },
            Update::Migrated(result) => match result {
                Ok((0, 0)) => {}
                Ok((_, skipped)) if skipped > 0 => self.status = format!("分類已搬進 daemon，略過 {skipped} 筆"),
                Ok((n, _)) => self.status = format!("已把 {n} 筆舊的分類搬到 daemon，現在跟面板、網頁共用"),
                Err(e) => self.status = e,
            },
            Update::PinFailed(e) | Update::CatFailed(e) => {
                self.status = e;
                self.load_chats();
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
                if seq == self.preview_seq
                    && let Some((_, e)) = self.preview_failed.take_if(|(f, _)| *f == mid)
                        && self.status == e {
                            self.status.clear();
                        }
                self.confirm_sent(&m);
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
                if let Some((_, text)) = self.loading.take_if(|(r, _)| *r == req)
                    && self.status == text {
                        self.status.clear();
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
                self.confirm_sent(&m);
                self.fetch_media(&chat, &mut m);
                self.msgs = m; // 選取是記 id 的：那則還在就還選著
                self.busy = false;
                self.status.clear();
            }
            Update::Older(chat, page, m) => {
                self.busy = false;
                self.confirm_sent(&m);
                // before 會把錨點那則一起回傳，去重才不會多一筆。
                let known: Vec<String> = self.msgs.iter().map(|x| x.id.clone()).collect();
                let mut fresh: Vec<Msg> = m.into_iter().filter(|x| !known.contains(&x.id)).collect();
                if fresh.is_empty() {
                    self.older_done = Some(page);
                    self.status = "沒有更舊的了".into();
                } else {
                    self.fetch_media(&chat, &mut fresh);
                    let mut merged = fresh;
                    merged.append(&mut self.msgs);
                    self.msgs = merged;
                }
            }
            Update::Incoming(chat, raw) => {
                let Some(mut msg) = model::parse_msgs(&Value::Array(vec![raw]), &self.me).pop() else { return };
                self.confirm_sent(std::slice::from_ref(&msg));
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
                        if !(msg.mine || (is_open && self.viewing_open_chat())) {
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
            Update::SendFailed { chat, unsent, error } => {
                self.status = if self.restore_unsent(&chat, unsent) {
                    format!("沒送出去（內容放回輸入框了）：{error}")
                } else {
                    let name = self.all_chats.iter().find(|c| c.mid == chat).map_or(chat.as_str(), |c| c.name.as_str());
                    format!("沒送出去（{name}）：{error}")
                };
            }
            Update::Unconfirmed { chat, request_id, error, rest } => {
                self.unconfirmed.insert(request_id);
                let back = rest.is_some_and(|r| self.restore_unsent(&chat, r));
                self.status = format!(
                    "{UNCONFIRMED}（{error}）：可能已經送到 LINE，等推回來確認，先不要重送{}",
                    if back { "；後面的字還沒送，放回輸入框了" } else { "" }
                );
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
    /// 有圖片。內容由 daemon 讀（probeClipboardImage），TUI 不自己存檔。
    Image,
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

pub(crate) const PEEK_HINT: &str = "預覽中：Enter 進入，Esc 回到原本的聊天室";

/// 輸入框的字或游標動了（打字、刪字、移游標、貼上）：取消選中的訊息。選了一則之後只要一開始打字，
/// R／r／d／f／s 就只是字，不會半路變成回覆或收回。選好訊息再按 R（輸入框裡原本就有字也行）不受影響。
pub(crate) fn selection_after_edit<T>(sel: Option<T>, before: (&str, usize), now: (&str, usize)) -> Option<T> {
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
pub(crate) fn retry_read(owed: bool, viewing_now: bool, was_viewing: bool) -> bool {
    owed && viewing_now && !was_viewing
}

/// 這則新訊息要不要跳桌面通知。
fn should_notify(msg: &Msg, is_open: bool, focused: bool) -> bool {
    // 自己發的（包含從手機發的）不通知；正盯著那個聊天室看也不通知。
    !(msg.mine || (focused && is_open))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn revalidated_rows_merge_by_id() {
        let msgs = |v: Value| model::parse_msgs(&v, "me");
        let mut shown = msgs(serde_json::json!([
            {"id": "1", "time": 10, "text": "a"},
            {"id": "3", "time": 30, "text": "c"},
            {"id": "4", "time": 40, "text": "d"},
        ]));
        // 換掉 3 的內容、補上漏掉的 2；history 事件沒提到的 1、4 不動。
        merge_by_id(&mut shown, msgs(serde_json::json!([
            {"id": "3", "time": 30, "text": "c（已編輯）"},
            {"id": "2", "time": 20, "text": "b"},
        ])));
        let got: Vec<(&str, &str)> = shown.iter().map(|m| (m.id.as_str(), m.text.as_str())).collect();
        assert_eq!(got, [("1", "a"), ("2", "b"), ("3", "c（已編輯）"), ("4", "d")]);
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
}
