use crate::app::{complete_path, system_open, PEEK_HINT};
use crate::input::{edit, insert_at, Edit};
use crate::{theme, App, Confirm, PathPrompt, Sidebar, ThemePicker};
use crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use std::ops::ControlFlow;
use std::time::Instant;

fn handle_sticker_key(app: &mut App, key: KeyEvent) -> bool {
    let Some(pick) = app.sticker_pick else {
        return false;
    };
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
            return true;
        }
        KeyCode::Esc => {
            app.sticker_pick = None;
            return true;
        }
        _ => pick,
    };
    app.sticker_pick = Some(next);
    true
}

/// 確認框（本機刪除、登出）只認沒按 Ctrl／Alt 的 Enter，其他鍵一律取消。
/// 不用字母：Ctrl-D 之後接著打的字（例如 yes 的 y）不能變成確認。
fn confirms(key: &KeyEvent) -> bool {
    key.code == KeyCode::Enter && !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
}

/// 相簿（Ctrl-O）開著時，按鍵全部歸它。
fn handle_albums_key(app: &mut App, key: KeyEvent) -> bool {
    if app.albums.is_none() {
        return false;
    }
    match key.code {
        KeyCode::Up | KeyCode::Char('k') => app.album_move(-1),
        KeyCode::Down | KeyCode::Char('j') => app.album_move(1),
        KeyCode::Enter => app.album_enter(),
        KeyCode::Char('o') if app.albums.as_ref().is_some_and(|a| a.open.is_some()) => app.album_external(),
        KeyCode::Char('r') => app.album_refresh(),
        KeyCode::Esc | KeyCode::Char('q') => app.album_back(),
        _ => {}
    }
    true
}

fn handle_search_key(app: &mut App, key: KeyEvent) -> bool {
    if app.search.is_none() {
        return false;
    }
    let hits = app.search_hits().len();
    // 選取丟了（見 Search::lost）就沒有選中的那筆：Enter／Ctrl-X 不做事。
    let picked = app.search.as_ref().filter(|s| !s.lost).map_or(usize::MAX, |s| s.pick);
    match key.code {
        KeyCode::Esc => app.search = None,
        // 轉傳的目的地選單裡不做這件事。
        KeyCode::Char('x')
            if key.modifiers.contains(KeyModifiers::CONTROL)
                && app.search.as_ref().is_some_and(|s| s.forward.is_none()) =>
        {
            let hits: Vec<(String, String, bool)> = app
                .search_hits()
                .iter()
                .map(|c| (c.mid.clone(), c.name.clone(), c.hidden))
                .collect();
            if let Some((mid, name, hidden)) = hits.get(picked).cloned() {
                let next = hits
                    .get(picked + 1)
                    .or_else(|| picked.checked_sub(1).and_then(|p| hits.get(p)))
                    .map(|h| h.0.clone());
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
            let Some(search) = app.search.as_mut() else {
                return true;
            };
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
    true
}

pub(crate) fn handle_key(app: &mut App, key: KeyEvent) -> ControlFlow<()> {
    if key.kind != KeyEventKind::Press {
        return ControlFlow::Continue(());
    }
    if key.code != KeyCode::Char('d') {
        app.unsend_armed = None;
    }
    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
        return ControlFlow::Break(());
    }
    if handle_sticker_key(app, key) {
        return ControlFlow::Continue(());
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
            KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => return ControlFlow::Break(()),
            // Esc／q／Enter 都是關掉。
            KeyCode::Esc | KeyCode::Char('q') | KeyCode::Enter => app.viewer = None,
            _ => {}
        }
        return ControlFlow::Continue(());
    }
    // 確認框（本機刪除、登出）：只有 Enter 是確定，其他鍵一律取消（見 confirms）。
    if let Some(c) = app.confirm.take() {
        if confirms(&key) {
            app.run_confirm(c);
        } else {
            app.status = "已取消".into();
        }
        return ControlFlow::Continue(());
    }
    if handle_albums_key(app, key) {
        return ControlFlow::Continue(());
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
                return ControlFlow::Continue(());
            }
            KeyCode::Esc => {
                app.theme = tp.original.clone();
                app.theme_picker = None;
                return ControlFlow::Continue(());
            }
            _ => {}
        }
        // 預覽：游標所在的主題直接套到整個畫面。
        if let Some(tp) = &app.theme_picker {
            app.theme = theme::Theme::load(&tp.names[tp.pick]);
        }
        return ControlFlow::Continue(());
    }
    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('y') {
        let names = theme::all_names();
        let pick = names.iter().position(|n| *n == app.theme.name).unwrap_or(0);
        app.theme_picker = Some(ThemePicker { names, pick, original: app.theme.clone() });
        return ControlFlow::Continue(());
    }
    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('b') {
        app.sidebar = match app.sidebar {
            Sidebar::Full => Sidebar::Names,
            Sidebar::Names => Sidebar::Hidden,
            Sidebar::Hidden => Sidebar::Full,
        };
        return ControlFlow::Continue(());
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
        return ControlFlow::Continue(());
    }
    if key.code == KeyCode::F(1) {
        app.help = true;
        app.help_scroll = 0;
        return ControlFlow::Continue(());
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
        return ControlFlow::Continue(());
    }
    // @ 選單：打字篩、↑↓ 選、Enter 放進輸入框、Esc 就只留一個 @。
    if app.mention.is_some() {
        let hits = app.mention_hits();
        let Some(m) = app.mention.as_mut() else {
            return ControlFlow::Continue(());
        };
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
        return ControlFlow::Continue(());
    }
    // 訊息搜尋開著時，按鍵全部歸它。
    if app.msg_search.is_some() {
        let Some(ms) = app.msg_search.as_mut() else {
            return ControlFlow::Continue(());
        };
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
        return ControlFlow::Continue(());
    }
    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('s') {
        app.start_msg_search();
        return ControlFlow::Continue(());
    }
    if handle_search_key(app, key) {
        return ControlFlow::Continue(());
    }
    // 分類選單開著時，按鍵全部歸它。
    if app.cat_prompt.is_some() {
        let choices = app.cat_choices();
        let Some(p) = app.cat_prompt.as_mut() else {
            return ControlFlow::Continue(());
        };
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
        return ControlFlow::Continue(());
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
        return ControlFlow::Continue(());
    }
    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('g') {
        app.end_peek(); // 預覽別的聊天室時：貼圖是送給開著的那個，先回到它
        app.open_sticker_picker();
        return ControlFlow::Continue(());
    }
    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('n') {
        app.open_next_unread();
        return ControlFlow::Continue(());
    }
    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('p') {
        app.toggle_pin();
        return ControlFlow::Continue(());
    }
    // 手動同步、本機刪除聊天室、相簿：跟 Ctrl-P 一樣，對象是畫面上的那個（預覽中的也算）。
    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('r') {
        app.start_sync();
        return ControlFlow::Continue(());
    }
    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('d') {
        // 輸入框有字：照 readline 刪游標後一個字，不開確認框。
        if app.peeking().is_none() && !app.input.is_empty() {
            edit(&mut app.input, &mut app.caret, Edit::Delete);
        } else {
            app.ask_delete_chat();
        }
        return ControlFlow::Continue(());
    }
    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('o') {
        app.open_albums();
        return ControlFlow::Continue(());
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
        return ControlFlow::Continue(());
    }
    if key.modifiers.contains(KeyModifiers::CONTROL) && app.open.is_some() {
        match key.code {
            // 隱藏在清單或 / 的結果裡做；聊天室裡按了不要打出一個 x。
            KeyCode::Char('x') => {
                app.status = "隱藏聊天室：回清單（Esc）或在 / 的結果裡按 Ctrl-X".into();
                return ControlFlow::Continue(());
            }
            KeyCode::Char('v') => {
                app.paste();
                return ControlFlow::Continue(());
            }
            KeyCode::Char('f') => {
                let mut prompt = PathPrompt::default();
                prompt.set("~/".into());
                app.path_prompt = Some(prompt);
                return ControlFlow::Continue(());
            }
            KeyCode::Char('t') => {
                app.start_cat_prompt();
                return ControlFlow::Continue(());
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
                return ControlFlow::Continue(());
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
        }
        KeyCode::Tab if app.open.is_some() => app.move_cursor(true),
        KeyCode::BackTab if app.open.is_some() => app.move_cursor(false),
        KeyCode::Backspace if app.open.is_none() => {}
        // 輸入框已經空了再按一次，才拿掉附件。
        KeyCode::Backspace if app.input.is_empty() => app.drop_attach(),
        KeyCode::Backspace => edit(&mut app.input, &mut app.caret, Edit::Backspace),
        // 輸入框的游標。沒開聊天室時沒有輸入框，這些鍵不做事。
        KeyCode::Left | KeyCode::Right | KeyCode::Home | KeyCode::End | KeyCode::Delete if app.open.is_some() => {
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
        // x：只從這台電腦刪掉（不是收回）。確認框裡講清楚。
        KeyCode::Char('x') if plain && app.cursor().is_some() && app.input.is_empty() => app.ask_delete_message(),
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
        KeyCode::Char('@') if app.open.as_deref().is_some_and(|c| !c.starts_with('u')) => {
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
                    // 登出：回不去（要重新掃 QR），先開確認框。
                    'L' => app.confirm = Some(Confirm::Logout),
                    '/' => app.start_search(),
                    '?' => {
                        app.help = true;
                        app.help_scroll = 0;
                    }
                    'q' => return ControlFlow::Break(()),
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
    ControlFlow::Continue(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(code: KeyCode, mods: KeyModifiers) -> KeyEvent {
        KeyEvent::new(code, mods)
    }

    #[test]
    fn only_plain_enter_confirms() {
        assert!(confirms(&key(KeyCode::Enter, KeyModifiers::NONE)));
        // 打字流裡的字、Ctrl-Y（換主題）、帶 Ctrl／Alt 的 Enter、Esc：全部是取消。
        for (code, mods) in [
            (KeyCode::Char('y'), KeyModifiers::NONE),
            (KeyCode::Char('Y'), KeyModifiers::SHIFT),
            (KeyCode::Char('y'), KeyModifiers::CONTROL),
            (KeyCode::Enter, KeyModifiers::CONTROL),
            (KeyCode::Enter, KeyModifiers::ALT),
            (KeyCode::Esc, KeyModifiers::NONE),
            (KeyCode::Char('q'), KeyModifiers::NONE),
        ] {
            assert!(!confirms(&key(code, mods)), "{code:?} {mods:?}");
        }
    }
}
