use crate::model;
use crate::{now_ms, App, ListRow};
use ratatui::prelude::*;
use ratatui::widgets::{List, ListItem, ListState};
use std::collections::HashMap;
use unicode_width::UnicodeWidthStr;

use super::{base, dim, draw_avatar, fit, pane, sender_color, AVATAR_W};

pub(super) fn draw_sidebar(
    f: &mut Frame,
    app: &mut App,
    list_area: Rect,
    in_chat: bool,
    compact: bool,
) {
    let accent = app.theme.accent;
    let on_accent = app.theme.on_accent;
    let selection = app.theme.selection;
    // 兩行一筆：名稱＋時間，底下預覽＋未讀徽章。收窄時一行一筆：名稱＋未讀徽章。
    // 分區之間插一列標題；收合的分區只剩標題。每一列是什麼記在 rows（滑鼠與大頭貼用）。
    let list_w = list_area.width.saturating_sub(2) as usize;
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
            let label = if c.pinned { format!("★ {}", c.name) } else { c.name.clone() };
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

    app.list_area = list_area;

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
        list_area,
        &mut list_state,
    );
    // ratatui 會依選取項調整 offset，記回來給滑鼠換算用。
    app.list_offset = list_state.offset();

    // 從捲動的位置開始，算出每一列在畫面上的位置：滑鼠點擊與大頭貼都用它。
    let inner = list_area.inner(Margin::new(1, 1));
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
                f,
                &mut app.avatars,
                &app.picker,
                slot,
                &c.mid,
                c.avatar_path.as_deref(),
                &c.name,
                sender_color(&c.name),
                on_accent,
            );
        }
    }
}
