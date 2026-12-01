use crate::model::Chat;
use crate::{categories, client, model, App, CatChoice, CatPrompt, ListRow, Update};
use std::time::{Duration, Instant};

impl App {
    /// 照分區排（★ 釘選 → 分類 → 群組 → 一對一 → 官方帳號），區內維持最近活動的順序。
    /// 清單畫出來的順序就是 chats 的順序，所以分區一定是連續的。
    /// selected 是索引，排完要指回原本那個聊天室。
    pub(super) fn sort_sections(&mut self) {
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
    pub(super) fn visible_rows(&self) -> Vec<ListRow> {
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

    /// 畫面上的那個聊天室（mid、名稱）：正在預覽的、開著的，或清單選中的。
    /// 跟 Ctrl-P 同一個對象，只是清單游標停在分區標題上時不算（Ctrl-D、Ctrl-O 不能落到看不見的那個上）。
    pub(crate) fn screen_chat(&self) -> Option<(String, String)> {
        match (self.peeking(), &self.open) {
            (Some(c), _) => Some((c.mid.clone(), c.name.clone())),
            (None, Some(mid)) => Some((mid.clone(), self.open_name.clone())),
            (None, None) => self.chats.get(self.selected).filter(|_| self.on_header.is_none()).map(|c| (c.mid.clone(), c.name.clone())),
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

    /// 右邊現在該預覽哪個聊天室：開著聊天室時是正在預覽的那個，沒開時是清單游標上的。
    pub(super) fn preview_target(&self) -> Option<String> {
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
}
