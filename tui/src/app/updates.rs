use super::composer::{discard_stage, system_open};
use crate::model::Msg;
use crate::stickers::{STICKER_CELL};
use crate::ui::fit;
use crate::{model, App, Attach, Update, UNCONFIRMED};
use ratatui::prelude::Size;
use ratatui_image::Resize;
use serde_json::Value;
use std::io::{stdout, Write};
use std::time::{Duration, Instant};

/// 把 rows 併進 msgs（舊的在前）：同 id 的換掉，新的照時間插進去，其餘不動。
pub(super) fn merge_by_id(msgs: &mut Vec<Msg>, rows: Vec<Msg>) {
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

/// 本機刪掉的一則（deleteMessage）從畫面上拿掉。回傳有沒有拿掉東西：自己的回覆與推送的事件各會來一次。
pub(super) fn remove_msg(msgs: &mut Vec<Msg>, id: &str) -> bool {
    let before = msgs.len();
    msgs.retain(|m| m.id != id);
    msgs.len() < before
}

impl App {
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
            // 本機刪掉了整個聊天室：開著的就回清單，清單上先拿掉；之後照樣靠 state.json 對齊。
            "deleteChat" => {
                if is_open {
                    self.status = "這個聊天室的本機紀錄已刪除".into();
                }
                self.forget_chat(&chat);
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
                remove_msg(&mut self.msgs, &field("messageId"));
            }
            // 已讀、表情、編輯：開著的那個過一下重讀，一次收齊。
            _ if is_open => {
                self.reload_at.get_or_insert_with(|| Instant::now() + Duration::from_millis(1500));
            }
            _ => {}
        }
    }

    pub(crate) fn apply(&mut self, u: Update) {
        match u {
            Update::State(snap) => {
                // 連得上 socket 不代表有登入：daemon 重啟後憑證失效、被踢下線都會在這裡看到。
                // 主迴圈看到 needs_login 就切去登入畫面。
                self.needs_login = snap.me.is_none();
                // 確定登出了（自己按的、網頁或面板按的都走這裡）：上一個帳號的東西全部丟掉，只做一次
                // （reset 會清掉 me，重新登入後主迴圈才會再設）。daemon 重啟中不算，見 signed_out。
                if snap.signed_out && !self.me.is_empty() {
                    self.reset_after_logout();
                }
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
                    && self.status == e
                {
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
                    && self.status == text
                {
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
                // 手動同步完的那一次重讀：「已同步 …」留著，那是使用者要看的結果。之後的重讀照常清掉；
                // 比它新的先回來（它被蓋過了）也一樣收掉，不留著等一個不會再來的回覆。
                if self.sync_reload.take_if(|r| *r <= req) != Some(req) {
                    self.status.clear();
                }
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
            Update::Synced(result) => self.on_synced(result),
            Update::DeletedMessage(chat, id) => {
                if self.msgs_chat().as_deref() == Some(chat.as_str()) {
                    remove_msg(&mut self.msgs, &id);
                }
                self.peek_cache.remove(&chat);
                self.status = "已從這台電腦刪除這則（LINE 上沒有收回）".into();
            }
            Update::DeletedChat(mid, name) => {
                self.forget_chat(&mid);
                self.load_chats();
                self.status = format!("已刪除 {name} 在這台電腦的紀錄（LINE 上的聊天室還在）");
            }
            // 清理與切到登入畫面都交給 State（signed_out）。這個回覆可能在重新登入之後才被處理
            // （登入畫面期間不收 Update），所以這裡什麼都不動，免得把新的登入清掉。
            Update::LoggedOut(Ok(())) => {}
            Update::LoggedOut(Err(e)) => self.status = format!("登出失敗：{e}"),
            Update::AlbumList(seq, next, result) => self.on_album_list(seq, next, result),
            Update::AlbumPhotos(seq, next, result) => self.on_album_photos(seq, next, result),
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
pub(super) fn set_media(m: &mut Msg, path: &str) {
    m.media_path = Some(path.to_string());
    if m.kind == "IMAGE" || m.kind == "STICKER" {
        m.text.clear();
    }
}

/// 輸入框的字或游標動了（打字、刪字、移游標、貼上）：取消選中的訊息。選了一則之後只要一開始打字，
/// R／r／d／f／s 就只是字，不會半路變成回覆或收回。選好訊息再按 R（輸入框裡原本就有字也行）不受影響。
pub(crate) fn selection_after_edit<T>(sel: Option<T>, before: (&str, usize), now: (&str, usize)) -> Option<T> {
    if before == now { sel } else { None }
}

/// 選中的訊息（聊天室, id）在畫面上那份訊息裡第幾則。畫面上是別的聊天室、或那則不在了：None。
pub(super) fn resolve_selection<'a>(sel: Option<(&str, &str)>, shown_chat: Option<&str>, mut ids: impl Iterator<Item = &'a str>) -> Option<usize> {
    let (chat, id) = sel?;
    if shown_chat != Some(chat) {
        return None;
    }
    ids.position(|x| x == id)
}

/// 清單換了之後，原本選中的聊天室在新結果裡第幾筆。不在了就是 None —— 不退回別筆。
pub(super) fn repick(mid: &str, hits: &[String]) -> Option<usize> {
    hits.iter().position(|m| m == mid)
}

/// 有沒有在看開著的聊天室：開著、焦點、沒預覽別的、沒浮層、捲在最底下（跟面板的 viewingChat() 同義）。
pub(super) fn viewing(open: bool, focused: bool, peeking: bool, overlay: bool, scroll: u16) -> bool {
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
    let body: String = format!("{who}：{}", fit(&msg.text, 80)).chars().filter(|c| !c.is_control()).collect();
    let mut out = stdout();
    let _ = write!(out, "\x1b]9;{body}\x07");
    let _ = out.flush();
}
