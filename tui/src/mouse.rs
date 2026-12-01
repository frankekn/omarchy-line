use crate::{set_pointer, App, ListRow};
use crossterm::event::{MouseButton, MouseEvent, MouseEventKind};
use ratatui::prelude::Position;

fn modal_blocks_mouse(app: &App) -> bool {
    app.help
        || app.search.is_some()
        || app.msg_search.is_some()
        || app.path_prompt.is_some()
        || app.react_picker
        || app.mention.is_some()
        || app.cat_prompt.is_some()
        || app.theme_picker.is_some()
        || app.sticker_pick.is_some()
        || app.confirm.is_some()
        || app.albums.is_some()
}

pub(crate) fn handle_mouse(app: &mut App, m: MouseEvent, hand: &mut bool) {
    // 說明開著時滾輪捲說明。
    if app.help {
        let max = app.help_max.get();
        match m.kind {
            MouseEventKind::ScrollDown => app.help_scroll = app.help_scroll.saturating_add(3).min(max),
            MouseEventKind::ScrollUp => app.help_scroll = app.help_scroll.saturating_sub(3),
            _ => {}
        }
        return;
    }
    // 看圖時：點一下就關掉，其他滑鼠動作不理。
    if app.viewer.is_some() {
        if matches!(m.kind, MouseEventKind::Down(_)) {
            app.viewer = None;
        }
        return;
    }
    // 浮層開著時滑鼠不作用，免得點穿到底下的清單。
    if modal_blocks_mouse(app) {
        return;
    }

    let (col, row) = (m.column, m.row);
    let in_list = app.list_area.contains(Position::new(col, row));
    let in_msgs = app.msg_area.contains(Position::new(col, row));
    match m.kind {
        // 滑到點得下去的東西上就換成手指：可開啟的訊息、清單裡的聊天室。
        MouseEventKind::Moved => {
            // 上一幀畫的位置：msgs 可能已經換了，用 id 找回來（找不到就不算）。
            let over_msg = app.msg_rects.iter().zip(&app.msg_ids).any(|((r, _), id)| {
                r.contains(Position::new(col, row)) && app.msgs.iter().any(|msg| &msg.id == id && msg.openable())
            });
            let over_chat = in_list && app.list_rows.iter().any(|(r, _)| r.contains(Position::new(col, row)));
            let now = over_msg || over_chat;
            if now != *hand {
                *hand = now;
                set_pointer(if *hand { "pointer" } else { "default" });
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
                .and_then(|(_, id)| app.msgs.iter().position(|msg| &msg.id == id));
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
}
