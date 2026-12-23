//! App 的行為：背景執行緒回來的 Update 怎麼套上畫面、按鍵與滑鼠怎麼變成動作，
//! 以及這些用到的小函式（剪貼簿、路徑、通知…）。

mod albums;
mod chat;
mod composer;
mod sidebar;
mod updates;

pub(crate) use composer::{complete_path, human_size, system_open};
pub(crate) use updates::{retry_read, selection_after_edit};

use crate::model::Chat;
use crate::{client, load_state, App, Confirm, HideAnchor, ListRow, Update};
use serde_json::Value;
use std::thread;

pub(crate) const PEEK_HINT: &str = "預覽中：Enter 進入，Esc 回到原本的聊天室";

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
    pub(super) fn open(&mut self) -> u64 {
        self.last += 1;
        self.floor = self.last - 1;
        // 重開同一個聊天室時 floor 可能沒變（沒有請求在路上），代號一定要換：之前送出的往前翻頁全部作廢。
        self.epoch += 1;
        self.last
    }

    /// 重讀最新一頁。
    pub(super) fn reload(&mut self) -> u64 {
        self.last += 1;
        self.last
    }

    /// 這個序號的回覆比畫面上那頁新嗎？
    pub(super) fn fresh(&self, seq: u64) -> bool {
        seq > self.floor
    }

    /// 回覆套上畫面了。
    pub(super) fn shown(&mut self, seq: u64) {
        self.floor = seq;
        self.epoch += 1;
    }

    /// 目前這頁的代號。往前翻的那頁要接在同一頁後面，最新一頁換過（或重開過）就不能接了。
    pub(super) fn page(&self) -> u64 {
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
    pub(super) fn set_chats(&mut self, all: Vec<Chat>) {
        let keep = self.chats.get(self.selected).map(|c| c.mid.clone());
        // `/` 的結果也要跟著聊天室走：daemon 每有新訊息就重排，索引會指到別人。
        let picked = self
            .search
            .as_ref()
            .filter(|s| !s.lost)
            .and_then(|s| self.search_hits().get(s.pick).map(|c| c.mid.clone()));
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
                match updates::repick(&mid, &hits) {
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
            && let Some(s) = self.search.as_mut()
        {
            s.pick = j;
            s.lost = false;
        }
    }

    /// 清單上畫在這個聊天室下面的那一個（沒有就上面那個）：它被隱藏後，游標停到這裡。
    pub(super) fn neighbor_in_list(&self, mid: &str) -> Option<String> {
        let rows: Vec<usize> = self
            .visible_rows()
            .into_iter()
            .filter_map(|r| match r {
                ListRow::Chat(i) => Some(i),
                ListRow::Header(_) => None,
            })
            .collect();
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
    pub(super) fn newer_chats(&mut self, boot: &str, revision: i64) -> bool {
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
    pub(super) fn msgs_chat(&self) -> Option<String> {
        self.open.clone().or_else(|| self.preview.clone())
    }

    /// 選中的訊息在 msgs 裡第幾則。不在畫面上（換了聊天室、正在預覽別的、那則不見了）就是 None，
    /// 所有對選中訊息的動作（r／d／f／R／s／Enter）都經過這裡，看不到的不會被動到。
    pub(crate) fn cursor(&self) -> Option<usize> {
        let shown = if self.peeking().is_some() { None } else { self.msgs_chat() };
        updates::resolve_selection(
            self.sel.as_ref().map(|(c, i)| (c.as_str(), i.as_str())),
            shown.as_deref(),
            self.msgs.iter().map(|m| m.id.as_str()),
        )
    }

    /// 選 msgs 的第 i 則（記成聊天室＋訊息 id）。None＝取消選取。
    pub(crate) fn select(&mut self, i: Option<usize>) {
        self.sel = i.and_then(|i| Some((self.msgs_chat()?, self.msgs.get(i)?.id.clone())));
    }

    /// 有浮層蓋住對話（說明、搜尋、各種選單、看圖）。
    pub(super) fn overlay_open(&self) -> bool {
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
            || self.confirm.is_some()
            || self.albums.is_some()
    }

    /// 使用者現在真的在看開著的聊天室嗎？是才標已讀 —— 標了對方就看到「已讀」。
    pub(crate) fn viewing_open_chat(&self) -> bool {
        updates::viewing(
            self.open.is_some(),
            self.focused,
            self.peeking().is_some(),
            self.overlay_open(),
            self.scroll,
        )
    }

    /// 聊天室名稱。搜尋結果裡只有 mid；一對一的找不到時用發話者名字（就是對方）。
    pub(crate) fn chat_name(&self, mid: &str) -> Option<String> {
        self.chats.iter().chain(self.all_chats.iter()).find(|c| c.mid == mid).map(|c| c.name.clone())
    }
}

/// 手動同步、本機刪除、登出：daemon 的 sync／deleteMessage／deleteChat／logout。
impl App {
    /// Ctrl-R：手動同步（daemon 重建推送連線、重抓聊天室清單）。上一次還沒回來就不再送。
    pub(crate) fn start_sync(&mut self) {
        if self.syncing {
            self.status = "同步中，請稍候…".into();
            return;
        }
        self.syncing = true;
        self.status = "同步中…".into();
        self.spawn(|| Update::Synced(client::sync()));
    }

    /// 同步回來了。成功就跟網頁一樣重讀開著的聊天室（標不標已讀照「正在看」決定，見 reload_open）。
    pub(super) fn on_synced(&mut self, result: Result<Value, String>) {
        self.syncing = false;
        match result {
            Ok(v) => {
                self.status = sync_summary(&v);
                self.load_chats();
                // 預覽快取是同步之前的樣子：丟掉，清單上預覽中的那個重抓。
                self.peek_cache.clear();
                if self.open.is_none() {
                    self.preview = None;
                }
                self.reload_open();
                // 這一次重讀回來時不要把「已同步 …」擦掉（只放過這一次）。
                self.sync_reload = self.open.is_some().then_some(self.pages.last);
            }
            // daemon 的錯誤已經寫成「同步失敗：…」；連不上 daemon 之類的才補上開頭。
            Err(e) if e.starts_with("同步失敗") => self.status = e,
            Err(e) => self.status = format!("同步失敗：{e}"),
        }
    }

    /// 確認框按了 y：真的去做。
    pub(crate) fn run_confirm(&mut self, c: Confirm) {
        match c {
            Confirm::DeleteMessage { chat, id, .. } => {
                self.status = "從這台電腦刪除中…".into();
                self.spawn(move || match client::delete_message(&chat, &id) {
                    Ok(_) => Update::DeletedMessage(chat, id),
                    Err(e) => Update::Error(delete_error(e)),
                });
            }
            Confirm::DeleteChat { mid, name } => {
                self.status = format!("刪除 {name} 的本機紀錄中…");
                self.spawn(move || match client::delete_chat(&mid) {
                    Ok(_) => Update::DeletedChat(mid, name),
                    Err(e) => Update::Error(delete_error(e)),
                });
            }
            Confirm::Logout => {
                self.status = "登出中…".into();
                self.spawn(|| Update::LoggedOut(client::logout().map(drop)));
            }
        }
    }

    /// Ctrl-D：刪除畫面上那個聊天室在這台電腦的紀錄。先開確認框。
    pub(crate) fn ask_delete_chat(&mut self) {
        if let Some((mid, name)) = self.screen_chat() {
            self.confirm = Some(Confirm::DeleteChat { mid, name });
        }
    }

    /// 這個聊天室的本機紀錄刪掉了（自己刪的，或推送來的 deleteChat 事件）：開著的回清單，從清單拿掉，
    /// 它的草稿與預覽快取一起丟。清單之後照樣靠 state.json 對齊；有新訊息時 daemon 會再列回來。
    pub(super) fn forget_chat(&mut self, mid: &str) {
        if self.open.as_deref() == Some(mid) {
            self.leave_chat();
        }
        self.drafts.remove(mid);
        self.peek_cache.remove(mid);
        if self.preview.as_deref() == Some(mid) {
            self.preview = None;
        }
        // 游標在它上面：跟隱藏一樣停到畫面上接替它位置的那一列。
        let on_cursor = self.chats.get(self.selected).is_some_and(|c| c.mid == mid);
        let next = if on_cursor { self.neighbor_in_list(mid) } else { None };
        let all = self.all_chats.iter().filter(|c| c.mid != mid).cloned().collect();
        self.set_chats(all);
        if let Some(i) = next.and_then(|n| self.chats.iter().position(|c| c.mid == n)) {
            self.selected = i;
            self.on_header = None;
        }
    }

    /// 確定登出了（state.json 的 signed_out）：手上的聊天室、訊息、草稿都是上一個帳號的，全部丟掉。
    /// needs_login 由 State 決定，主迴圈看到就切去登入畫面。
    pub(super) fn reset_after_logout(&mut self) {
        self.leave_chat();
        self.drafts.clear();
        self.peek_cache.clear();
        self.members.clear();
        self.unconfirmed.clear();
        self.pending_mentions.clear();
        self.reply_to = None;
        self.albums = None;
        self.set_chats(vec![]);
        self.selected = 0;
        self.on_header = None;
        // 下一次登入（可能是別的帳號）的第一份 state.json 一定要收，不能被這個帳號的 chatsRevision 擋掉。
        self.chats_rev = None;
        self.me.clear();
        self.status = "已登出".into();
    }
}

/// 同步成功時狀態列的那句：完成的時間、抓到幾個聊天室；推送連線在同步開始時是斷的就補一句。
pub(super) fn sync_summary(v: &Value) -> String {
    let at = v.get("at").and_then(Value::as_i64).unwrap_or_else(crate::now_ms);
    let chats = v.get("chats").and_then(Value::as_i64).unwrap_or(0);
    let down = v.get("link").and_then(Value::as_str) == Some("down");
    format!("已同步 {}，{chats} 個聊天室{}", crate::model::clock(at), if down { "（推送連線重新連線中）" } else { "" })
}

/// 在 App 上實作的隱藏/取消隱藏（需要同時讀取 `neighbor_in_list` 與 `HideAnchor`）。
impl App {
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
}

/// 已經刪掉、只是有些檔案還留著時，daemon 也回錯誤。那句話自己說得清楚，
/// 前面再寫「刪除失敗」就錯了。
fn delete_error(e: String) -> String {
    if e.starts_with("訊息已刪除") || e.starts_with("已從清單刪除") {
        e
    } else {
        format!("本機刪除失敗：{e}")
    }
}

#[cfg(test)]
mod tests {
    use super::composer::{local_path, mention_spans, percent_decode};
    use super::albums::wants_next_page;
    use super::updates::{merge_by_id, remove_msg, repick, resolve_selection, viewing};
    use super::*;
    use crate::model;
    use serde_json::Value;

    #[test]
    fn a_finished_delete_is_not_called_a_failure() {
        for done in ["訊息已刪除，但有些本機媒體檔刪不掉", "已從清單刪除，但有些本機檔案刪不掉"] {
            assert_eq!(delete_error(done.into()), done);
        }
        assert_eq!(delete_error("尚未登入".into()), "本機刪除失敗：尚未登入");
    }

    #[test]
    fn revalidated_rows_merge_by_id() {
        let msgs = |v: Value| model::parse_msgs(&v, "me");
        let mut shown = msgs(serde_json::json!([
            {"id": "1", "time": 10, "text": "a"},
            {"id": "3", "time": 30, "text": "c"},
            {"id": "4", "time": 40, "text": "d"},
        ]));
        // 換掉 3 的內容、補上漏掉的 2；history 事件沒提到的 1、4 不動。
        merge_by_id(
            &mut shown,
            msgs(serde_json::json!([
                {"id": "3", "time": 30, "text": "c（已編輯）"},
                {"id": "2", "time": 20, "text": "b"},
            ])),
        );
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
    fn sync_summary_reports_time_count_and_link() {
        let at = 1_735_000_000_000;
        let ok = sync_summary(&serde_json::json!({ "chats": 12, "link": "up", "at": at }));
        assert_eq!(ok, format!("已同步 {}，12 個聊天室", model::clock(at)));
        let down = sync_summary(&serde_json::json!({ "chats": 0, "link": "down", "at": at }));
        assert!(down.ends_with("（推送連線重新連線中）"), "{down}");
    }

    #[test]
    fn local_delete_removes_only_that_message() {
        let mut msgs = model::parse_msgs(
            &serde_json::json!([{"id": "1", "time": 1}, {"id": "2", "time": 2}, {"id": "3", "time": 3}]),
            "me",
        );
        assert!(remove_msg(&mut msgs, "2"));
        assert_eq!(msgs.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["1", "3"]);
        // 推送的事件與自己的回覆都會走一次：第二次沒東西可刪，不出錯。
        assert!(!remove_msg(&mut msgs, "2"));
        assert_eq!(msgs.len(), 2);
    }

    #[test]
    fn album_paging_waits_for_the_last_row() {
        assert!(!wants_next_page(0, 3, true, false)); // 還沒到底
        assert!(wants_next_page(2, 3, true, false)); // 到底、還有下一頁
        assert!(!wants_next_page(2, 3, false, false)); // 沒有下一頁
        assert!(!wants_next_page(2, 3, true, true)); // 已經在要了
        assert!(wants_next_page(0, 0, true, false)); // 這一頁是空的但還有下一頁：往下就去要
    }

    /// 測試用的 App（App::new 只讀主題、收合狀態、最近貼圖這幾個檔，不連 daemon）。
    /// 收端留著回傳，背景執行緒送回來的 Update 才不會因為沒人收而出錯。
    fn test_app() -> (App, std::sync::mpsc::Receiver<Update>) {
        let (tx, rx) = std::sync::mpsc::channel();
        let (media_tx, _) = std::sync::mpsc::channel();
        let app = App::new("uOLD".into(), true, ratatui_image::picker::Picker::halfblocks(), tx, media_tx);
        (app, rx)
    }

    fn snap(revision: i64, me: Option<&str>, signed_out: bool) -> crate::StateSnap {
        crate::StateSnap {
            boot: "b1".into(),
            revision,
            me: me.map(String::from),
            chats: model::parse_chats(&serde_json::json!([{ "mid": "cA", "name": "A" }])),
            categories: vec![],
            restricted: None,
            signed_out,
        }
    }

    #[test]
    fn signed_out_needs_a_settled_teardown() {
        let s = |v: Value| crate::signed_out(&serde_json::json!({ "login": v }));
        assert!(s(serde_json::json!({ "status": "idle", "attempt": "logout", "settled": true })));
        assert!(s(serde_json::json!({ "status": "error", "reason": "token_expired", "settled": true })));
        // daemon 重啟中、網路暫時失敗、還在登入：都不是登出，草稿與未確認的送出要留著。
        assert!(!s(serde_json::json!({ "status": "starting", "attempt": "resume" })));
        assert!(!s(serde_json::json!({ "status": "error", "reason": "network", "settled": true })));
        assert!(!s(serde_json::json!({ "status": "ok" })));
        // 舊的 daemon 沒有 settled：只認 idle 與 token_expired。
        assert!(s(serde_json::json!({ "status": "idle" })));
        assert!(!s(serde_json::json!({ "status": "error", "reason": "network" })));
    }

    #[test]
    fn logout_cleanup_runs_on_state_not_on_the_reply() {
        let (mut app, _rx) = test_app();
        app.open = Some("cA".into());
        app.drafts.insert("cB".into(), "打到一半".into());
        app.unconfirmed.insert("rid-1".into());
        app.members.insert("cA".into(), vec![("u1".into(), "小安".into())]);

        // daemon 重啟中（還沒登入，但不是登出）：切去登入畫面，東西都留著。
        app.apply(Update::State(snap(1, None, false)));
        assert!(app.needs_login);
        assert_eq!(app.me, "uOLD");
        assert!(app.drafts.contains_key("cB") && app.unconfirmed.contains("rid-1"));

        // 確定登出（自己按的、網頁或面板按的都一樣）：上一個帳號的東西全部丟掉。
        app.apply(Update::State(snap(2, None, true)));
        assert!(app.needs_login);
        assert!(app.me.is_empty() && app.open.is_none());
        assert!(app.drafts.is_empty() && app.unconfirmed.is_empty() && app.members.is_empty());

        // 重新登入之後，登出的回覆才被處理（登入畫面期間不收 Update）：不能把新的登入清掉。
        app.me = "uNEW".into();
        app.needs_login = false;
        app.drafts.insert("cA".into(), "新的草稿".into());
        app.apply(Update::LoggedOut(Ok(())));
        assert_eq!(app.me, "uNEW");
        assert!(!app.needs_login && app.drafts.contains_key("cA"));
        // 同一份登出的 state.json 晚到也只清一次：me 已經清過、又設回來之前不會再跑。
        app.me.clear();
        app.drafts.insert("cA".into(), "還在".into());
        app.apply(Update::State(snap(3, None, true)));
        assert!(app.drafts.contains_key("cA"));
    }

    fn albums_with(want: u64) -> crate::Albums {
        crate::Albums {
            chat: "cA".into(),
            name: "A".into(),
            list: vec![],
            more: None,
            pick: 0,
            open: None,
            loading: true,
            error: None,
            want,
        }
    }

    #[test]
    fn late_album_replies_are_dropped() {
        let (mut app, _rx) = test_app();
        let album = |id: &str| model::Album { id: id.into(), title: id.into(), count: 1, time: 1 };
        app.albums = Some(albums_with(2));
        // 舊的請求（例如重新整理之前送的）晚到：丟掉，還在等新的。
        app.on_album_list(1, false, Ok((vec![album("old")], None)));
        let a = app.albums.as_ref().unwrap();
        assert!(a.list.is_empty() && a.loading);
        app.on_album_list(2, false, Ok((vec![album("101")], None)));
        let a = app.albums.as_ref().unwrap();
        assert_eq!(a.list, [album("101")]);
        assert!(!a.loading);

        // 開了一本、照片還在路上就返回：那個回覆對不上了，相簿清單不受影響。
        let a = app.albums.as_mut().unwrap();
        a.open = Some(crate::AlbumView { id: "101".into(), title: "101".into(), photos: vec![], more: None, pick: 0 });
        a.want = 3;
        a.loading = true;
        app.album_back();
        let a = app.albums.as_ref().unwrap();
        assert!(a.open.is_none() && !a.loading && a.want == 0);
        let photo = model::AlbumPhoto { oid: "o1".into(), sid: "a".into(), video: false, shot_time: 0, owner: String::new(), local_path: None };
        app.on_album_photos(3, false, Ok((vec![photo.clone()], None)));
        app.on_album_list(3, false, Ok((vec![], None)));
        assert_eq!(app.albums.as_ref().unwrap().list, [album("101")]);

        // 照片清單開著時，比它舊的照片回覆一樣丟掉。
        let a = app.albums.as_mut().unwrap();
        a.open = Some(crate::AlbumView { id: "101".into(), title: "101".into(), photos: vec![], more: None, pick: 0 });
        a.want = 5;
        app.on_album_photos(4, false, Ok((vec![photo.clone()], None)));
        assert!(app.albums.as_ref().unwrap().open.as_ref().unwrap().photos.is_empty());
        app.on_album_photos(5, false, Ok((vec![photo], None)));
        assert_eq!(app.albums.as_ref().unwrap().open.as_ref().unwrap().photos.len(), 1);
        // Esc 兩次：先回相簿清單，再關掉。
        app.album_back();
        app.album_back();
        assert!(app.albums.is_none());
    }

    #[test]
    fn synced_status_survives_only_its_own_reload() {
        let (mut app, _rx) = test_app();
        app.open = Some("cA".into());
        let first = app.pages.reload();
        app.status = "已同步 12:00，3 個聊天室".into();
        app.sync_reload = Some(first);
        app.apply(Update::Messages("cA".into(), first, vec![], None));
        assert_eq!(app.status, "已同步 12:00，3 個聊天室");
        assert_eq!(app.sync_reload, None);
        // 之後推送觸發的重讀照常清掉狀態列。
        let next = app.pages.reload();
        app.apply(Update::Messages("cA".into(), next, vec![], None));
        assert!(app.status.is_empty());
    }

    #[test]
    fn owed_read_retries_only_on_return() {
        assert!(retry_read(true, true, false)); // 剛回來看：補標
        assert!(!retry_read(true, true, true)); // 一直在看（例如上次失敗了）：不每一幀重送
        assert!(!retry_read(true, false, true)); // 走開了
        assert!(!retry_read(false, true, false)); // 沒欠
    }
}
