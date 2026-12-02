use super::composer::system_open;
use super::updates::set_media;
use crate::client::CallError;
use crate::model::{Chat, Msg};
use crate::stickers::{decode_apng, parse_packs, stickers_path, STICKERS_MAX};
use crate::{archive, client, model, store, App, Confirm, Forward, MediaJob, MsgSearch, Search, Update, Viewer};
use ratatui::prelude::Size;
use ratatui_image::protocol::Protocol;
use ratatui_image::Resize;
use serde_json::Value;
use std::process::{Command, Stdio};
use std::time::Instant;

/// 讀檔並解碼成圖（看圖畫面用）。在背景執行緒呼叫：大圖解碼要好一陣子。
pub(super) fn decode_image(path: &str) -> Result<image::DynamicImage, String> {
    image::ImageReader::open(path)
        .map_err(|e| e.to_string())?
        .with_guessed_format()
        .map_err(|e| e.to_string())?
        .decode()
        .map_err(|e| format!("圖片解不開：{e}"))
}

impl App {
    fn spawn_media(&self, job: MediaJob) {
        let _ = self.media_tx.send(job);
    }

    /// history 不帶縮圖：要畫的圖在背景一張一張跟 daemon 要（preview 或 image），好了再換上。
    pub(super) fn fetch_media(&mut self, chat: &str, list: &mut [Msg]) {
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

    /// 把輸入框收進目前聊天室的草稿，清空輸入框。離開聊天室（切到別的、回清單）時呼叫。
    pub(super) fn stash_draft(&mut self) {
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

    /// 搜尋結果：名稱包含關鍵字（不分大小寫），維持「最近有動靜的在前」。
    pub(crate) fn search_hits(&self) -> Vec<&Chat> {
        let Some(search) = &self.search else { return vec![] };
        let q = search.query.to_lowercase();
        let pool = if self.all_chats.is_empty() { &self.chats } else { &self.all_chats };
        let mut hits: Vec<&Chat> = pool.iter().filter(|c| c.name.to_lowercase().contains(&q)).collect();
        hits.sort_by_key(|c| c.hidden); // 隱藏的排最後，跟面板一樣（穩定排序，其餘順序不動）
        hits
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

    pub(super) fn owe(&mut self) {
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
            && !self.msg_rects.iter().any(|(_, idx)| *idx == i)
        {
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
                .and_then(|path| decode_image(&path).map(|img| (path, img)));
            match got {
                Ok((path, img)) => Update::ImageReady(id, path, Box::new(img)),
                Err(e) => Update::Error(format!("看不了這張圖：{e}")),
            }
        });
    }

    /// 看圖時 ←→：這個聊天室的上一張／下一張圖（只算圖片訊息）。
    pub(crate) fn viewer_step(&mut self, older: bool) {
        // 從相簿開的：在那本相簿的照片裡前後走。
        if self.albums.as_ref().is_some_and(|a| a.open.is_some()) {
            self.album_step(older);
            return;
        }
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
                    && let Some(frames) = decode_apng(&path)
                {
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

    /// x：只從這台電腦刪掉選中的那則（daemon 的 deleteMessage）。不是收回，先開確認框講清楚。
    pub(crate) fn ask_delete_message(&mut self) {
        let Some(m) = self.cursor().and_then(|i| self.msgs.get(i)) else { return };
        if m.id.is_empty() {
            self.status = "這則還沒有 id，不能刪".into();
            return;
        }
        let Some(chat) = self.msgs_chat() else { return };
        let who = if m.mine { "我" } else { m.from_name.as_str() };
        // 圖片與貼圖拿到圖之後文字是空的（見 set_media）：跟引言一樣補上標示。
        let body = match (m.text.is_empty(), m.kind.as_str()) {
            (true, "IMAGE") => "[圖片]",
            (true, "STICKER") => "[貼圖]",
            _ => m.text.as_str(),
        };
        self.confirm = Some(Confirm::DeleteMessage { chat, id: m.id.clone(), quote: model::quote_text(who, body) });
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
    pub(super) fn play(&mut self, path: &str) {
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
}
