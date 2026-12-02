//! Ctrl-O：聊天室的相簿（daemon 的 albumsList／albumPhotos／albumPhoto）。
//! 先列相簿，Enter 開一本列它的照片；照片 Enter 在 TUI 裡看（跟圖片訊息同一個看圖畫面），
//! 影片與 o 交給系統的程式開。游標走到最後一筆、還有下一頁時自動往下要。

use super::chat::decode_image;
use crate::{client, model, AlbumView, Albums, App, Update, Viewer};
use serde_json::Value;

/// 游標到了最後一筆、還有下一頁、沒有請求在路上：該要下一頁了。
pub(super) fn wants_next_page(pick: usize, len: usize, more: bool, loading: bool) -> bool {
    more && !loading && pick + 1 >= len
}

/// 這張照片（或影片）的本機檔案：daemon 已經快取好的直接用，否則請它下載。
fn photo_path(chat: &str, album: &str, p: &model::AlbumPhoto) -> Result<String, String> {
    if let Some(path) = &p.local_path {
        return Ok(path.clone());
    }
    client::album_photo(chat, album, &p.oid, &p.sid)?
        .get("path")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| "daemon 沒回路徑".into())
}

impl App {
    /// Ctrl-O：畫面上那個聊天室的相簿。
    pub(crate) fn open_albums(&mut self) {
        let Some((chat, name)) = self.screen_chat() else { return };
        self.albums = Some(Albums {
            chat,
            name,
            list: vec![],
            more: None,
            pick: 0,
            open: None,
            loading: false,
            error: None,
            want: 0,
        });
        self.load_albums(false, false);
    }

    /// 要相簿清單。refresh：不用 daemon 30 秒的快取；next：接在後面的下一頁。
    pub(crate) fn load_albums(&mut self, refresh: bool, next: bool) {
        let Some(a) = self.albums.as_mut() else { return };
        let cursor = match (next, &a.more) {
            (true, None) => return,
            (true, Some(c)) => Some(c.clone()),
            (false, _) => None,
        };
        self.album_seq += 1;
        let seq = self.album_seq;
        a.want = seq;
        a.loading = true;
        a.error = None;
        let chat = a.chat.clone();
        self.spawn(move || {
            let got = client::albums_list(&chat, refresh, cursor.as_deref()).map(|v| model::parse_albums(&v));
            Update::AlbumList(seq, next, got)
        });
    }

    /// 要開著的那本相簿的照片。next：接在後面的下一頁。
    pub(crate) fn load_photos(&mut self, next: bool) {
        let Some(a) = self.albums.as_mut() else { return };
        let Some(v) = a.open.as_ref() else { return };
        let cursor = match (next, &v.more) {
            (true, None) => return,
            (true, Some(c)) => Some(c.clone()),
            (false, _) => None,
        };
        let (chat, album) = (a.chat.clone(), v.id.clone());
        self.album_seq += 1;
        let seq = self.album_seq;
        a.want = seq;
        a.loading = true;
        a.error = None;
        self.spawn(move || {
            let got = client::album_photos(&chat, &album, cursor.as_deref()).map(|v| model::parse_album_photos(&v));
            Update::AlbumPhotos(seq, next, got)
        });
    }

    pub(super) fn on_album_list(&mut self, seq: u64, next: bool, result: Result<(Vec<model::Album>, Option<String>), String>) {
        let Some(a) = self.albums.as_mut().filter(|a| a.want == seq) else { return };
        a.loading = false;
        match result {
            Ok((list, more)) if next => {
                // 下一頁併進來會重排：游標跟著原本那本走。
                let picked = a.list.get(a.pick).map(|x| x.id.clone());
                model::merge_albums(&mut a.list, list);
                a.pick = picked.and_then(|id| a.list.iter().position(|x| x.id == id)).unwrap_or(a.pick);
                a.more = more;
            }
            Ok((list, more)) => {
                a.list = list;
                a.pick = 0;
                a.more = more;
            }
            Err(e) => a.error = Some(e),
        }
    }

    pub(super) fn on_album_photos(&mut self, seq: u64, next: bool, result: Result<(Vec<model::AlbumPhoto>, Option<String>), String>) {
        let Some(a) = self.albums.as_mut().filter(|a| a.want == seq) else { return };
        a.loading = false;
        let Some(v) = a.open.as_mut() else { return };
        match result {
            Ok((photos, more)) => {
                if next {
                    v.photos.extend(photos);
                } else {
                    v.photos = photos;
                    v.pick = 0;
                }
                v.more = more;
            }
            Err(e) => a.error = Some(e),
        }
    }

    /// ↑↓：移游標。走到最後一筆、還有下一頁就去要。
    pub(crate) fn album_move(&mut self, delta: isize) {
        let Some(a) = self.albums.as_mut() else { return };
        let loading = a.loading;
        let due = match a.open.as_mut() {
            Some(v) => {
                v.pick = v.pick.saturating_add_signed(delta).min(v.photos.len().saturating_sub(1));
                wants_next_page(v.pick, v.photos.len(), v.more.is_some(), loading)
            }
            None => {
                a.pick = a.pick.saturating_add_signed(delta).min(a.list.len().saturating_sub(1));
                wants_next_page(a.pick, a.list.len(), a.more.is_some(), loading)
            }
        };
        if due && delta > 0 {
            match self.albums.as_ref().is_some_and(|a| a.open.is_some()) {
                true => self.load_photos(true),
                false => self.load_albums(false, true),
            }
        }
    }

    /// Enter：清單上是開那本相簿；照片上是看圖（影片交給系統的程式）。
    pub(crate) fn album_enter(&mut self) {
        let Some(a) = self.albums.as_mut() else { return };
        match &a.open {
            None => {
                let Some(album) = a.list.get(a.pick).cloned() else { return };
                a.open = Some(AlbumView { id: album.id, title: album.title, photos: vec![], more: None, pick: 0 });
                self.load_photos(false);
            }
            Some(v) => match v.photos.get(v.pick) {
                Some(p) if p.video => self.album_external(),
                Some(_) => {
                    let i = v.pick;
                    self.album_view(i);
                }
                None => {}
            },
        }
    }

    /// Esc：照片清單回到相簿清單，相簿清單就關掉。
    pub(crate) fn album_back(&mut self) {
        match self.albums.as_mut() {
            Some(a) if a.open.is_some() => {
                a.open = None;
                // 還在路上的照片請求對不上了：丟掉它的回覆，也不再算「載入中」。
                a.want = 0;
                a.loading = false;
                a.error = None;
            }
            _ => self.albums = None,
        }
    }

    /// r：重新整理目前這一層（相簿清單不用 daemon 的快取）。
    pub(crate) fn album_refresh(&mut self) {
        match self.albums.as_ref().map(|a| a.open.is_some()) {
            Some(true) => self.load_photos(false),
            Some(false) => self.load_albums(true, false),
            None => {}
        }
    }

    /// 開著的相簿第 i 張：（聊天室、相簿 id、照片）。
    fn album_photo_at(&self, i: usize) -> Option<(String, String, model::AlbumPhoto)> {
        let a = self.albums.as_ref()?;
        let v = a.open.as_ref()?;
        Some((a.chat.clone(), v.id.clone(), v.photos.get(i)?.clone()))
    }

    /// 在 TUI 裡全螢幕看第 i 張。下載與解碼在背景做，好了才換上（同圖片訊息，見 view_image）。
    fn album_view(&mut self, i: usize) {
        let Some((chat, album, p)) = self.album_photo_at(i) else { return };
        let id = p.oid.clone();
        self.viewer = Some(Viewer { id: id.clone(), path: None, image: None });
        self.spawn(move || match photo_path(&chat, &album, &p).and_then(|path| decode_image(&path).map(|img| (path, img))) {
            Ok((path, img)) => Update::ImageReady(id, path, Box::new(img)),
            Err(e) => Update::Error(format!("看不了這張圖：{e}")),
        });
    }

    /// o（或影片按 Enter）：下載後交給系統的預設程式。
    pub(crate) fn album_external(&mut self) {
        let Some(i) = self.albums.as_ref().and_then(|a| a.open.as_ref()).map(|v| v.pick) else { return };
        let Some((chat, album, p)) = self.album_photo_at(i) else { return };
        self.status = "下載中…".into();
        self.spawn(move || match photo_path(&chat, &album, &p) {
            Ok(path) => Update::Downloaded(path),
            Err(e) => Update::Error(e),
        });
    }

    /// 看圖時 ←→：這本相簿的上一張／下一張照片（影片跳過，看圖畫面畫不了）。
    pub(crate) fn album_step(&mut self, older: bool) {
        let Some(v) = self.albums.as_ref().and_then(|a| a.open.as_ref()) else { return };
        let Some(here) = self.viewer.as_ref().and_then(|w| v.photos.iter().position(|p| p.oid == w.id)) else { return };
        let next = if older {
            v.photos[..here].iter().rposition(|p| !p.video)
        } else {
            v.photos[here + 1..].iter().position(|p| !p.video).map(|k| here + 1 + k)
        };
        let Some(i) = next else {
            self.status = if older { "這是這本相簿的第一張".into() } else { "這是目前載入的最後一張".into() };
            return;
        };
        // 關掉看圖時，清單游標停在最後看的那張；走到最後一筆就順便要下一頁。
        let delta = i as isize - v.pick as isize;
        self.album_move(delta);
        self.album_view(i);
    }
}
