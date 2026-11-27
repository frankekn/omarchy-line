//! 畫面：draw()、浮層、清單與訊息的繪製，以及只給畫面用的樣式與文字小函式。

use crate::app::human_size;
use crate::input::input_window;
use crate::model::{self, Chat};
use crate::stickers::STICKER_CELL;
use crate::{now_ms, theme, App, Attach, CatChoice, ListRow, Sidebar};
use ratatui::prelude::*;
use ratatui::widgets::{
    Block, BorderType, Clear, List, ListItem, ListState, Paragraph, Scrollbar, ScrollbarOrientation,
    ScrollbarState, Wrap,
};
use ratatui_image::picker::Picker;
use ratatui_image::protocol::Protocol;
use ratatui_image::{Resize, StatefulImage};
use std::collections::HashMap;
use std::path::Path;
use std::time::Instant;
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

/// 折行後佔幾列。ratatui 的 Wrap 以字詞為單位折，寬字元塞不下時也會提早換行，
/// ponytail: 這裡用「寬度 − 1」當每列容量留一點餘裕，不重做一遍它的折行。
/// 英文長句仍可能少算一列，最後一行會被切掉；真的常遇到再改用 Paragraph::line_count。
fn wrapped_rows(text: &str, width: u16) -> u16 {
    let cap = width.saturating_sub(1).max(1) as usize;
    text.lines()
        .map(|l| Line::from(l).width().div_ceil(cap).max(1) as u16)
        .sum::<u16>()
        .max(1)
}

/// 依顯示寬度折行（寬字元算兩格），每段不超過 max。說明文字是中文，沒有空白可以斷，所以按字切。
fn wrap_width(s: &str, max: usize) -> Vec<String> {
    let mut out = vec![String::new()];
    let mut used = 0;
    for c in s.chars() {
        let w = c.width().unwrap_or(0);
        if used + w > max && used > 0 {
            out.push(String::new());
            used = 0;
        }
        if let Some(last) = out.last_mut() {
            last.push(c);
        }
        used += w;
    }
    out
}

/// 截到顯示寬度 max 以內（寬字元算兩格），放不下就補 …
pub(crate) fn fit(s: &str, max: usize) -> String {
    if s.width() <= max {
        return s.to_string();
    }
    let mut out = String::new();
    let mut used = 0;
    for c in s.chars() {
        let w = c.width().unwrap_or(0);
        if used + w + 1 > max {
            break;
        }
        out.push(c);
        used += w;
    }
    out + "…"
}

/// 把網址標成底線＋強調色，看得出哪裡點得開。
fn rich(text: &str, accent: Color) -> Text<'static> {
    let link = Style::new().fg(accent).add_modifier(Modifier::UNDERLINED);
    text.lines()
        .map(|l| {
            let mut spans = Vec::new();
            let mut rest = l;
            while let Some(at) = [rest.find("https://"), rest.find("http://")].into_iter().flatten().min() {
                let end = rest[at..].find(char::is_whitespace).map_or(rest.len(), |e| at + e);
                spans.push(Span::raw(rest[..at].to_string()));
                spans.push(Span::styled(rest[at..end].to_string(), link));
                rest = &rest[end..];
            }
            spans.push(Span::raw(rest.to_string()));
            Line::from(spans)
        })
        .collect::<Vec<_>>()
        .into()
}

/// 發話者的顏色。同一個名字永遠同一色，群組裡才分得出誰是誰。
fn sender_color(name: &str) -> Color {
    const PALETTE: [Color; 8] = [
        Color::Cyan,
        Color::Magenta,
        Color::Yellow,
        Color::Blue,
        Color::LightRed,
        Color::LightCyan,
        Color::LightMagenta,
        Color::LightBlue,
    ];
    let h = name.bytes().fold(0usize, |a, b| a.wrapping_mul(31).wrapping_add(b as usize));
    PALETTE[h % PALETTE.len()]
}

/// 視窗寬度在這以內就改成單欄，清單與對話二選一。
const NARROW_COLS: u16 = 50;

/// 大頭貼的寬度（格）。高度固定兩列，格子大約是 1:2，所以畫出來接近正方形。
const AVATAR_W: u16 = 4;

/// 畫一張大頭貼。同一張圖只解一次（依 mid 快取，訊息區與清單共用 —— 一對一聊天室的
/// mid 就是對方的 mid）。沒有照片就畫名字的第一個字，底色用 color。
#[allow(clippy::too_many_arguments)]
fn draw_avatar(
    f: &mut Frame,
    cache: &mut HashMap<String, Option<Protocol>>,
    picker: &Picker,
    slot: Rect,
    key: &str,
    path: Option<&str>,
    name: &str,
    color: Color,
    on_color: Color,
) {
    if let Some(path) = path.filter(|_| !cache.contains_key(key)) {
        // with_guessed_format：快取檔沒有副檔名，要看內容判斷格式。
        let proto = image::ImageReader::open(path)
            .ok()
            .and_then(|r| r.with_guessed_format().ok())
            .and_then(|r| r.decode().ok())
            .and_then(|img| picker.new_protocol(img, Size::new(AVATAR_W, 2), Resize::Fit(None)).ok());
        cache.insert(key.to_string(), proto);
    }
    match cache.get(key) {
        Some(Some(proto)) => f.render_widget(ratatui_image::Image::new(proto), slot),
        _ => {
            let initial = name.chars().next().unwrap_or('?');
            f.render_widget(
                Paragraph::new(format!(" {initial}"))
                    .style(Style::new().fg(on_color).bg(color).add_modifier(Modifier::BOLD)),
                slot,
            );
        }
    }
}

thread_local! {
    /// 這一幀的主題配色。dim()／pane() 是到處都在用的小函式，不想每個呼叫都多帶一個參數，
    /// 所以 draw() 開頭設一次。
    pub(crate) static PALETTE: std::cell::RefCell<Option<theme::Theme>> = const { std::cell::RefCell::new(None) };
}

fn palette<T>(f: impl FnOnce(&theme::Theme) -> T) -> Option<T> {
    PALETTE.with(|p| p.borrow().as_ref().map(f))
}

/// 次要文字。主題有給次要文字的顏色就用它，否則用終端機的「暗淡」效果。
fn dim() -> Style {
    match palette(|t| t.muted).flatten() {
        Some(c) => Style::new().fg(c),
        None => Style::new().add_modifier(Modifier::DIM),
    }
}

/// 主題的底色與文字色（沒設就是終端機自己的）。浮層 Clear 之後要靠它把底色補回來。
fn base() -> Style {
    let mut s = Style::new();
    if let Some(bg) = palette(|t| t.bg).flatten() {
        s = s.bg(bg);
    }
    if let Some(fg) = palette(|t| t.text).flatten() {
        s = s.fg(fg);
    }
    s
}

/// 面板外框：圓角，焦點所在的那個用強調色。
pub(crate) fn pane(title: Line<'static>, active: bool, accent: Color) -> Block<'static> {
    Block::bordered()
        .border_type(BorderType::Rounded)
        .border_style(match (active, palette(|t| t.border).flatten()) {
            (true, _) => Style::new().fg(accent),
            (false, Some(c)) => Style::new().fg(c),
            (false, None) => dim(),
        })
        .style(base())
        .title(title)
}

/// 底下那行按鍵提示：鍵名加粗、說明調暗。
fn keys(pairs: &[(&'static str, &'static str)]) -> Line<'static> {
    let mut spans = Vec::new();
    for (key, what) in pairs {
        spans.push(Span::styled(*key, Style::new().add_modifier(Modifier::BOLD)));
        spans.push(Span::styled(format!(" {what}   "), dim()));
    }
    Line::from(spans)
}

pub(crate) fn draw(f: &mut Frame, app: &mut App) {
    PALETTE.with(|p| *p.borrow_mut() = Some(app.theme.clone()));
    // 主題有底色就先鋪滿整個畫面；沒有（終端機主題）就什麼都不畫，用終端機自己的背景。
    if app.theme.bg.is_some() {
        f.render_widget(Block::new().style(base()), f.area());
    }
    // 上面左右兩欄（清單｜訊息＋輸入列），最底下一整條狀態列。
    let rows = Layout::vertical([Constraint::Min(4), Constraint::Length(1)]).split(f.area());
    let in_chat = app.open.is_some();
    // 窄視窗（50 欄以內）放不下兩欄：一次只顯示一邊，沒開聊天室時是清單，開了就是對話，
    // Esc 回清單。另一邊的寬度是 0 —— 照樣走過下面的繪製，只是什麼都畫不出來。
    // tight：視窗真的窄，狀態列的字也要省。single：一次只顯示一邊（窄，或使用者把清單藏起來）。
    let tight = f.area().width <= NARROW_COLS;
    let narrow = tight || app.sidebar == Sidebar::Hidden;
    app.narrow = narrow;
    let compact = app.sidebar == Sidebar::Names && !narrow;
    let cols = Layout::horizontal(match (narrow, in_chat) {
        (true, true) => [Constraint::Length(0), Constraint::Min(0)],
        (true, false) => [Constraint::Min(0), Constraint::Length(0)],
        (false, _) => [Constraint::Length(if compact { 22 } else { 34 }), Constraint::Min(20)],
    })
    .split(rows[0]);
    // 右欄：訊息、回覆的引言（有的時候一行）、輸入框。
    let quoting = in_chat && app.reply_to.is_some() && app.peeking().is_none();
    let right = Layout::vertical([Constraint::Min(3), Constraint::Length(u16::from(quoting)), Constraint::Length(3)]).split(cols[1]);
    let accent = app.theme.accent;
    let on_accent = app.theme.on_accent;
    let selection = app.theme.selection;

    // ---------------------------------------------------------------- 聊天室清單
    // 兩行一筆：名稱＋時間，底下預覽＋未讀徽章。收窄時一行一筆：名稱＋未讀徽章。
    // 分區之間插一列標題；收合的分區只剩標題。每一列是什麼記在 rows（滑鼠與大頭貼用）。
    let list_w = cols[0].width.saturating_sub(2) as usize;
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

    app.list_area = cols[0];
    app.msg_area = right[0];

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
        cols[0],
        &mut list_state,
    );
    // ratatui 會依選取項調整 offset，記回來給滑鼠換算用。
    app.list_offset = list_state.offset();

    // 從捲動的位置開始，算出每一列在畫面上的位置：滑鼠點擊與大頭貼都用它。
    let inner = cols[0].inner(Margin::new(1, 1));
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
                f, &mut app.avatars, &app.picker, slot,
                &c.mid, c.avatar_path.as_deref(), &c.name, sender_color(&c.name), on_accent,
            );
        }
    }

    // ---------------------------------------------------------------- 訊息
    // 開著聊天室但在預覽別的：這一段畫的是被預覽的那個。msgs／scroll／cursor 是開著那個的，
    // 先換出來，畫完換回去（下面整段都讀 app.msgs，這樣不必每處都分兩種情況）。
    let peeking = app.peeking().map(|c| (c.mid.clone(), c.name.clone()));
    let saved = peeking.as_ref().map(|(mid, _)| {
        let shown = app.peek_cache.get(mid).cloned().unwrap_or_default();
        (std::mem::replace(&mut app.msgs, shown), app.scroll, app.sel.take(), app.busy)
    });
    // 右邊這個預覽讀不到：寫出來，不要一直「載入中」。
    let shown_mid = peeking.as_ref().map(|(m, _)| m.clone()).or_else(|| app.open.is_none().then(|| app.preview.clone()).flatten());
    let preview_err = app.preview_failed.as_ref().filter(|(m, _)| Some(m) == shown_mid.as_ref()).map(|(_, e)| e.clone());
    if saved.is_some() {
        app.scroll = 0;
        app.busy = app.msgs.is_empty() && preview_err.is_none(); // 還沒抓到就是「載入中」
    }
    let title = match &peeking {
        Some(_) => None,
        None => app.open.as_ref().map(|_| app.open_name.clone()),
    };
    let preview_name = match (&peeking, &app.open, &app.preview) {
        (Some((_, name)), _, _) => Some(name.clone()),
        (None, None, Some(mid)) => app.chats.iter().find(|c| &c.mid == mid).map(|c| c.name.clone()),
        _ => None,
    };
    let mut msg_block = pane(
        match &title {
            Some(name) => Line::from(Span::styled(
                format!(" {name} "),
                Style::new().add_modifier(Modifier::BOLD),
            )),
            // 預覽：名稱調暗，加一個「Enter 進入」，看得出還沒進去。
            None => match &preview_name {
                Some(name) => Line::from(vec![
                    Span::styled(format!(" {name} "), dim().add_modifier(Modifier::BOLD)),
                    Span::styled("· Enter 進入 ", dim()),
                ]),
                None => Line::default(),
            },
        },
        in_chat,
        accent,
    );
    if app.scroll > 0 {
        msg_block = msg_block
            .title_bottom(Line::from(format!(" ↓ 下面還有 {} 則 ", app.scroll)).right_aligned());
    }
    let inner = msg_block.inner(right[0]);
    f.render_widget(msg_block, right[0]);

    if app.msgs.is_empty() {
        let failed = preview_err.map(|e| format!("預覽讀不到：{e}"));
        let note = if let Some(f) = failed.as_deref() {
            f
        } else if app.busy {
            "載入中…"
        } else if !in_chat && app.preview.is_none() {
            "選一個聊天室"
        } else {
            "沒有訊息（LINE 只保留約兩週）"
        };
        let mid = Rect { y: inner.y + inner.height / 2, height: 1.min(inner.height), ..inner };
        f.render_widget(Paragraph::new(note).style(dim()).alignment(Alignment::Center), mid);
    }

    // 由下往上排：聊天室看的是最新的，捲動就是「從底往上跳過幾則」。
    // 每則是自己的一塊（圖片需要自己的 Rect）。全部靠左，靠名字的顏色分人。
    const IMAGE_ROWS: u16 = 12;
    const STICKER_ROWS: u16 = 6;
    /// 一則訊息排版後的尺寸。sep＝上面要不要日期線；head＝要不要「名字 時間」那行。
    struct Slot {
        i: usize,
        sep: bool,
        head: bool,
        gap: u16,
        img: Size,
        text: Size,
        /// 上面要不要「未讀訊息」分隔線。
        divider: bool,
        /// 引言那一行（0 或 1）。
        quote: u16,
        /// 上面被切掉幾列。最舊那則放不下時只畫它的尾端，跟下面接起來。
        skip: u16,
    }
    // 每則的橫向配置：選取標記(1) 空(1) 大頭貼(4) 空(1) 內容… ↗ 捲軸
    let max_w = inner.width.saturating_sub(AVATAR_W + 6);
    let end = app.msgs.len().saturating_sub(app.scroll as usize);
    let mut y = inner.bottom();
    let mut stack: Vec<(Slot, u16)> = Vec::new();

    for i in (0..end).rev() {
        let m = &app.msgs[i];
        let prev = i.checked_sub(1).map(|p| &app.msgs[p]);
        let sep = prev.is_none_or(|p| model::day_index(p.time) != model::day_index(m.time));
        let divider = app.unread_mark.as_deref() == Some(m.id.as_str()) && app.open.is_some();
        let quote = u16::from(m.reply.is_some());
        // 同一個人五分鐘內連續發的，只有第一則顯示名字與時間。分隔線下面的那則一定有名字。
        let head = sep
            || divider
            || prev.is_some_and(|p| {
                p.mine != m.mine || p.from_name != m.from_name || m.time - p.time > 5 * 60_000
            });
        let gap = u16::from(head && !sep);

        let img = match &m.media_path {
            None => Size::ZERO,
            Some(path) => {
                // with_guessed_format：貼圖與 FLEX 的快取檔沒有副檔名，要看內容判斷格式。
                let proto = app.images.entry(m.id.clone()).or_insert_with(|| {
                    image::ImageReader::open(path)
                        .ok()
                        .and_then(|r| r.with_guessed_format().ok())
                        .and_then(|r| r.decode().ok())
                        .map(|img| app.picker.new_resize_protocol(img))
                });
                let rows = if m.kind == "STICKER" { STICKER_ROWS } else { IMAGE_ROWS };
                match proto {
                    // 問它實際會畫多大，才能靠右對齊，也不會在圖下面留空行。
                    Some(p) => p.size_for(Resize::Fit(None), Size::new(max_w.min(60), rows)),
                    None => Size::new(14.min(max_w), 1), // 「[圖片讀不到]」
                }
            }
        };
        let text = if m.text.is_empty() {
            Size::ZERO
        } else {
            let longest = m.text.lines().map(|l| l.width()).max().unwrap_or(0) as u16;
            let w = (longest + 1).min(max_w).max(1);
            Size::new(w, wrapped_rows(&m.text, w))
        };
        let react = u16::from(!m.reactions.is_empty());
        let full = u16::from(sep) + u16::from(divider) + gap + u16::from(head) + quote + img.height + text.height + react;
        let room = y.saturating_sub(inner.y);
        if full == 0 || room == 0 {
            break;
        }
        if full <= room {
            y -= full;
            stack.push((Slot { i, sep, head, gap, img, text, divider, quote, skip: 0 }, full));
            continue;
        }
        // 放不下。以前在這裡直接停，一則長訊息就讓上面留一大片空白、更舊的全部不見。
        // 最底下那則（整個區域都放不下它）畫開頭，其餘畫尾端：視覺上都是從下往上接。
        let skip = if stack.is_empty() { 0 } else { full - room };
        y = inner.y;
        stack.push((Slot { i, sep, head, gap, img, text, divider, quote, skip }, room));
        break;
    }

    if stack.len() < app.msgs.len() {
        f.render_stateful_widget(
            Scrollbar::new(ScrollbarOrientation::VerticalRight).begin_symbol(None).end_symbol(None),
            right[0].inner(Margin::new(0, 1)),
            &mut ScrollbarState::new(app.msgs.len()).position(end.saturating_sub(1)),
        );
    }

    app.msg_rects.clear();
    app.msg_ids.clear();
    let cur = app.cursor();
    for (s, h) in stack.into_iter().rev() {
        // 複製一份：迴圈裡要更新動畫快取（&mut app），不能一直借著 app.msgs。
        let m = &app.msgs[s.i].clone();
        let area = Rect { x: inner.x, y, width: inner.width, height: h };
        y += h;
        // 所有東西都夾在這一則分到的區域裡 —— 被截短的訊息不能畫到別人頭上。
        let put = |r: Rect| r.intersection(area);
        // cy 是「沒被切掉時」的位置，上面切掉的列在區域外面（cy 可能比區域頂端還小）。
        // whole：整個放得進這一則的區域才畫 —— 日期線、名字、大頭貼、圖片切一半沒有意義。
        let mut cy = area.y as i32 - s.skip as i32;
        let whole = |y: i32, h: u16| (y >= area.y as i32 && y + h as i32 <= area.bottom() as i32).then_some(y as u16);

        if let Some(y) = whole(cy, 1).filter(|_| s.sep) {
            f.render_widget(
                Paragraph::new(format!("──────  {}  ──────", model::day_label_long(m.time)))
                    .style(dim())
                    .alignment(Alignment::Center),
                put(Rect { y, height: 1, ..area }),
            );
        }
        // 空一行在分隔線上面：分隔線要貼著它下面那則。
        cy += i32::from(s.sep) + s.gap as i32;
        if let Some(y) = whole(cy, 1).filter(|_| s.divider) {
            f.render_widget(
                Paragraph::new("──────  未讀訊息  ──────").style(Style::new().fg(accent)).alignment(Alignment::Center),
                put(Rect { y, height: 1, ..area }),
            );
        }
        cy += i32::from(s.divider);

        let selected = cur == Some(s.i);
        let color = if m.mine { accent } else { sender_color(&m.from_name) };
        let x = inner.x + 3 + AVATAR_W;
        let top = cy.max(area.y as i32) as u16;
        let body = put(Rect { y: top, height: area.bottom().saturating_sub(top), ..area });
        app.msg_rects.push((body, s.i));
        app.msg_ids.push(m.id.clone());

        // Tab 選中的那則，最左邊畫一條。
        if selected {
            f.render_widget(
                Paragraph::new(vec![Line::from("┃"); body.height as usize]).style(Style::new().fg(accent)),
                Rect { width: 1.min(body.width), ..body },
            );
        }

        if s.head {
            // 大頭貼：佔名字那行與下一行。
            if let Some(y) = whole(cy, 2) {
                let slot = put(Rect { x: inner.x + 2, y, width: AVATAR_W, height: 2 });
                draw_avatar(
                    f, &mut app.avatars, &app.picker, slot,
                    &m.from, m.avatar_path.as_deref(), &m.from_name, color, on_accent,
                );
            }

            let who = if m.mine { "我" } else { &m.from_name };
            let line = Line::from(vec![
                Span::styled(
                    fit(who, max_w.saturating_sub(7) as usize),
                    Style::new().fg(color).add_modifier(Modifier::BOLD),
                ),
                Span::raw("  "),
                Span::styled(model::clock(m.time), dim().add_modifier(Modifier::ITALIC)),
            ]);
            let w = line.width() as u16;
            if let Some(y) = whole(cy, 1) {
                f.render_widget(Paragraph::new(line), put(Rect { x, y, width: w, height: 1 }));
            }
            cy += 1;
        }

        // 引言：回覆的是哪一則（Enter 跳過去）。
        if let (Some(r), Some(y)) = (m.reply.as_ref(), whole(cy, s.quote)) {
            f.render_widget(
                Paragraph::new(Line::from(vec![
                    Span::styled("▎", dim()),
                    Span::styled(fit(&r.quote, max_w.saturating_sub(2) as usize), dim().add_modifier(Modifier::ITALIC)),
                ])),
                put(Rect { x, y, width: max_w, height: 1 }),
            );
        }
        cy += s.quote as i32;

        // ↗：這則點得開（附件或連結）。放在內容第一行的外側。
        if m.openable() {
            let first_w = if s.img.height > 0 { s.img.width } else { s.text.width };
            let style = if selected {
                Style::new().fg(accent).add_modifier(Modifier::REVERSED)
            } else {
                Style::new().fg(accent)
            };
            if let Some(y) = whole(cy, 1) {
                f.render_widget(
                    Paragraph::new("↗").style(style),
                    put(Rect { x: x + first_w + 1, y, width: 1, height: 1 }),
                );
            }
        }

        if s.img.height > 0 {
            if let Some(y) = whole(cy, s.img.height) {
                let r = put(Rect { x, y, width: s.img.width, height: s.img.height });
                // 動態貼圖：每一格跟著圖一起在背景解好（依貼圖網址），第一次畫出來時播一輪（點了再播），
                // 其餘時間畫靜態的。
                let anim = m.sticker_url().map(str::to_string);
                if let Some(id) = &anim
                    && app.anim_frames.contains_key(id) && !app.anim_play.contains_key(&m.id) {
                        app.anim_play.insert(m.id.clone(), Instant::now());
                    }
                let start = app.anim_play.get(&m.id).copied();
                if let Some(frame) = anim.as_deref().zip(start).and_then(|(id, t)| app.anim_frame(id, r.as_size(), Some(t))) {
                    f.render_widget(ratatui_image::Image::new(frame), r);
                } else {
                match app.images.get_mut(&m.id) {
                    Some(Some(proto)) => f.render_stateful_widget(StatefulImage::default(), r, proto),
                    _ => f.render_widget(Paragraph::new("[圖片讀不到]").style(dim()), r),
                }
                }
            }
            cy += s.img.height as i32;
        }
        // 靠右放在內容第一列的小標籤：自己發的顯示已讀（一對一只說「已讀」，群組帶人數），
        // 別人的訊息 @ 了我（或 @所有人）就標「@你」。
        let tag = if m.mine && m.read_count > 0 {
            let one_to_one = app.open.as_deref().is_some_and(|c| c.starts_with('u'));
            Some((if one_to_one { "已讀".to_string() } else { format!("已讀 {}", m.read_count) }, dim()))
        } else if !m.mine && m.mentions.iter().any(|x| *x == app.me || x == "all") {
            Some(("@你".to_string(), Style::new().fg(accent).add_modifier(Modifier::BOLD)))
        } else {
            None
        };
        if let (Some((tag, style)), Some(y)) = (tag, whole(cy, 1)) {
            let w = tag.width() as u16;
            f.render_widget(
                Paragraph::new(tag).style(style),
                put(Rect { x: inner.right().saturating_sub(w + 2), y, width: w, height: 1 }),
            );
        }
        if s.text.height > 0 {
            // 上面被切掉的話，從第 cut 列開始畫（Paragraph 的 scroll），顯示的是尾端。
            let cut = (area.y as i32 - cy).max(0) as u16;
            let y = cy.max(area.y as i32) as u16;
            let body = if m.kind == "UNSENT" { Text::from(Span::styled(m.text.clone(), dim())) } else { rich(&m.text, accent) };
            f.render_widget(
                Paragraph::new(body).wrap(Wrap { trim: false }).scroll((cut, 0)),
                put(Rect { x, y, width: s.text.width, height: s.text.height.saturating_sub(cut) }),
            );
            cy += s.text.height as i32;
        }
        if !m.reactions.is_empty()
            && let Some(y) = whole(cy, 1) {
                f.render_widget(
                    Paragraph::new(model::reaction_summary(&m.reactions)),
                    put(Rect { x, y, width: inner.right().saturating_sub(x), height: 1 }),
                );
            }
    }

    if let Some((msgs, scroll, cursor, busy)) = saved {
        app.msgs = msgs;
        app.scroll = scroll;
        app.sel = cursor;
        app.busy = busy;
        app.msg_rects.clear(); // 點擊對應的是開著那個的索引，預覽中的不能點
        app.msg_ids.clear();
    }
    // 輸入框與狀態列用的是開著的那個。
    let title = app.open.as_ref().map(|_| app.open_name.clone());

    // ---------------------------------------------------------------- 輸入列
    let input_block = pane(Line::default(), in_chat, accent);
    let input_inner = input_block.inner(right[2]);
    f.render_widget(input_block, right[2]);
    if let Some(r) = app.reply_to.as_ref().filter(|_| quoting) {
        let hint = "  Esc 取消引言";
        let room = (right[1].width as usize).saturating_sub(hint.width() + 3);
        f.render_widget(
            Paragraph::new(Line::from(vec![
                Span::styled(" ▎", Style::new().fg(accent)),
                Span::styled(fit(&format!("回覆 {}", r.quote), room), dim()),
                Span::styled(hint, dim()),
            ])),
            right[1],
        );
    }
    // 掛著的附件：輸入框最前面一個標籤，檔名與大小。
    let chip = app.attach.as_ref().map(|a| match a {
        Attach::File(path) => {
            let name = Path::new(path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
            format!(" {} · {} ", fit(&name, 28), human_size(size))
        }
        Attach::Clipboard(_) => " 剪貼簿的圖片 ".to_string(),
    });
    let chip_w = chip.as_ref().map_or(0, |c| c.width() + 1);
    let room = (input_inner.width.saturating_sub(3) as usize).saturating_sub(chip_w); // 「› 」與游標那一格
    // 放不下時捲動，游標永遠看得到。used = 游標前面那段的顯示寬度（畫游標位置用）。
    let (shown, used) = input_window(&app.input, app.caret, room);
    let body = match (in_chat, app.input.is_empty()) {
        _ if peeking.is_some() => Span::styled(
            format!(
                "Enter 進入 {}　Esc 回到 {}",
                fit(&peeking.as_ref().unwrap().1, 20),
                fit(title.as_deref().unwrap_or(""), 20)
            ),
            dim(),
        ),
        (false, _) => Span::styled("先選一個聊天室", dim()),
        (true, true) if chip.is_some() => Span::styled("Enter 送出　Esc 取消附件", dim()),
        (true, true) => Span::styled(
            format!("傳訊息給 {}…", fit(title.as_deref().unwrap_or(""), room.saturating_sub(12))),
            dim(),
        ),
        (true, false) => Span::raw(shown),
    };
    let prompt = Span::styled("› ", if in_chat { Style::new().fg(accent) } else { dim() });
    let mut input_line = vec![prompt];
    if let Some(chip) = chip {
        input_line.push(Span::styled(chip, Style::new().fg(on_accent).bg(accent)));
        input_line.push(Span::raw(" "));
    }
    input_line.push(body);
    f.render_widget(Paragraph::new(Line::from(input_line)), input_inner);
    // 游標放在輸入位置：輸入法（fcitx5）的候選字視窗是跟著游標走的。
    if in_chat && peeking.is_none() && input_inner.width > 2 {
        f.set_cursor_position((input_inner.x + 2 + (chip_w + used) as u16, input_inner.y));
    }

    // ---------------------------------------------------------------- 狀態列
    // 左：模式標籤＋目前聊天室＋按鍵提示（或狀態訊息）。右：跟 daemon 的連線。
    let (mode, hints) = if app.theme_picker.is_some() {
        ("主題", keys(&[("↑↓", "預覽"), ("Enter", "套用"), ("Esc", "還原")]))
    } else if app.cat_prompt.is_some() {
        ("分類", keys(&[("↑↓", "選擇"), ("Enter", "確定"), ("Esc", "取消")]))
    } else if app.path_prompt.is_some() {
        ("附檔", keys(&[("Tab", "補完"), ("Enter", "附加"), ("Esc", "取消")]))
    } else if app.search.as_ref().is_some_and(|s| s.forward.is_some()) {
        ("轉傳", keys(&[("↑↓", "選擇"), ("Enter", "送過去"), ("Esc", "取消")]))
    } else if app.search.is_some() {
        ("搜尋", keys(&[("↑↓", "選擇"), ("Enter", "開啟"), ("^X", "隱藏／取消隱藏"), ("Esc", "取消")]))
    } else if peeking.is_some() {
        ("預覽", keys(&[("↑↓", "選擇"), ("Enter", "進入"), ("Esc", "回到這個聊天室")]))
    } else if app.cursor().is_some() {
        ("選取", keys(&[("R", "回覆"), ("r", "表情"), ("f", "轉傳"), ("s", "跟著貼"), ("d", "收回"), ("Enter", "開啟"), ("Esc", "取消")]))
    } else if in_chat {
        if tight {
            // 放不下全部：先給離開這個畫面的鍵，其餘看 F1。
            ("對話", keys(&[("Esc", "清單"), ("Enter", "送出"), ("F1", "按鍵")]))
        } else {
            ("對話", keys(&[("Enter", "送出"), ("^V", "貼上"), ("^F", "附檔"), ("Tab", "選附件 ↗"), ("/", "搜尋"), ("F1", "按鍵"), ("Esc", "返回")]))
        }
    } else if tight {
        ("清單", keys(&[("Enter", "開啟"), ("/", "搜尋"), ("?", "按鍵")]))
    } else {
        ("清單", keys(&[("↑↓", "選擇"), ("Enter", "開啟"), ("n", "下一個未讀"), ("/", "搜尋"), ("^X", "隱藏"), ("?", "按鍵"), ("q", "離開")]))
    };
    let mut left = vec![
        Span::styled(
            format!(" {mode} "),
            Style::new().fg(on_accent).bg(accent).add_modifier(Modifier::BOLD),
        ),
        Span::raw(" "),
    ];
    // 單欄時聊天室名稱已經在外框標題上，這裡不重複。
    if let Some(name) = title.as_ref().filter(|_| !narrow) {
        left.push(Span::raw(format!("{}  ", fit(name, 24))));
    }
    if app.status.is_empty() {
        left.extend(hints.spans);
    } else {
        left.push(Span::styled(app.status.clone(), Style::new().fg(app.theme.warning)));
    }
    f.render_widget(Paragraph::new(Line::from(left)), rows[1]);
    let (dot, label) = if app.online { (app.theme.ok, "已連線") } else { (app.theme.error, "離線") };
    let mut link = Vec::new();
    // LINE 限制了帳號：daemon 已經停掉自動連線。一直顯示，跟面板的限制通知一樣。
    if let Some(code) = &app.restricted {
        link.push(Span::styled(
            if tight { " ⛔ ".to_string() } else { format!(" ⛔ LINE 限制了這個帳號（{code}），已停止自動連線 ") },
            Style::new().fg(app.theme.error).add_modifier(Modifier::BOLD),
        ));
    }
    if !app.unconfirmed.is_empty() {
        link.push(Span::styled(format!(" 未確認 {} ", app.unconfirmed.len()), Style::new().fg(app.theme.warning)));
    }
    link.push(Span::styled(" ●", Style::new().fg(dot)));
    link.push(Span::styled(if tight { " ".to_string() } else { format!(" {label} ") }, dim()));
    let link = Line::from(link);
    // 釘選的未讀：不管現在看的是哪個畫面（對話最大化時看不到清單）都在這裡。
    let waiting: Vec<&Chat> = app.chats.iter().filter(|c| c.unread > 0 && c.pinned).collect();
    let link = match waiting.first() {
        None => link,
        Some(first) => {
            let total: i64 = waiting.iter().map(|c| c.unread).sum();
            let text = match (tight, waiting.len()) {
                (true, _) => format!(" ★ {total} "),
                (false, 1) => format!(" ★ {} {total} ", fit(&first.name, 16)),
                (false, n) => format!(" ★ {} 等 {n} 個 · {total} ", fit(&first.name, 12)),
            };
            let mut spans = vec![Span::styled(
                text,
                Style::new().fg(on_accent).bg(accent).add_modifier(Modifier::BOLD),
            )];
            spans.extend(link.spans);
            Line::from(spans)
        }
    };
    let w = (link.width() as u16).min(rows[1].width);
    f.render_widget(
        Paragraph::new(link),
        Rect { x: rows[1].right() - w, width: w, ..rows[1] },
    );

    draw_overlays(f, app);
}

/// 搜尋結果的內文：從關鍵字前幾個字開始，截到 max 寬，關鍵字反白。
fn snippet(text: &str, term: &str, max: usize, accent: Color) -> Vec<Span<'static>> {
    let lower = text.to_lowercase();
    // 小寫化可能改變位元組長度（少數字元），對不上就退回不反白、從頭顯示。
    let at = (!term.is_empty() && lower.len() == text.len()).then(|| lower.find(term)).flatten();
    let Some(at) = at else { return vec![Span::raw(fit(text, max))] };
    let lead: String = text[..at].chars().rev().take(8).collect::<Vec<_>>().into_iter().rev().collect();
    let prefix = if lead.len() < at { format!("…{lead}") } else { lead };
    let hit = &text[at..at + term.len()];
    let rest = fit(&text[at + term.len()..], max.saturating_sub(prefix.width() + hit.width()));
    vec![
        Span::raw(prefix),
        Span::styled(hit.to_string(), Style::new().fg(accent).add_modifier(Modifier::BOLD | Modifier::UNDERLINED)),
        Span::raw(rest),
    ]
}

/// 在 area 正中間切一塊 w×h（放不下就縮到放得下）。
pub(crate) fn centered(area: Rect, w: u16, h: u16) -> Rect {
    let (w, h) = (w.min(area.width), h.min(area.height));
    Rect { x: area.x + (area.width - w) / 2, y: area.y + (area.height - h) / 2, width: w, height: h }
}

/// 搜尋與按鍵說明的浮層。draw() 最後呼叫，蓋在其他東西上面。
fn draw_overlays(f: &mut Frame, app: &mut App) {
    let accent = app.theme.accent;
    let bold = Style::new().add_modifier(Modifier::BOLD);

    if let Some(search) = &app.search {
        let hits = app.search_hits();
        let area = centered(f.area(), 56, 18);
        f.render_widget(Clear, area);
        let title = if search.forward.is_some() { " 轉傳到… " } else { " 搜尋聊天室 " };
        let block = pane(Line::from(Span::styled(title, bold)), true, accent)
            .title_bottom(Line::from(format!(" {} 筆 ", hits.len())).right_aligned());
        let inner = block.inner(area);
        f.render_widget(block, area);
        if inner.height < 2 || inner.width < 6 {
            return;
        }

        f.render_widget(
            Paragraph::new(Line::from(vec![
                Span::styled("/ ", Style::new().fg(accent)),
                Span::raw(search.query.clone()),
            ])),
            Rect { height: 1, ..inner },
        );
        // 游標放在關鍵字後面，輸入法的候選字視窗才會出現在這裡。
        let cx = inner.x + 2 + search.query.width() as u16;
        f.set_cursor_position((cx.min(inner.right() - 1), inner.y));

        let rows = (inner.height - 1) as usize;
        let start = (search.pick + 1).saturating_sub(rows); // 選中的那筆永遠看得到
        let w = inner.width as usize;
        let lines: Vec<Line> = hits
            .iter()
            .enumerate()
            .skip(start)
            .take(rows)
            .map(|(i, c)| {
                let picked = i == search.pick && !search.lost;
                let badge = if c.unread > 0 { format!(" {} ", c.unread.min(999)) } else { String::new() };
                // 隱藏的聊天室（清單上不畫）：標出來。
                let note = if c.hidden { "已隱藏" } else { "" };
                let name = fit(&c.name, w.saturating_sub(3 + badge.width() + note.width()));
                let pad = w.saturating_sub(2 + name.width() + badge.width() + note.width());
                let line = Line::from(vec![
                    Span::styled(if picked { "▌ " } else { "  " }, Style::new().fg(accent)),
                    Span::styled(name, if picked { bold.fg(accent) } else { Style::new() }),
                    Span::raw(" ".repeat(pad)),
                    Span::styled(note, dim()),
                    Span::styled(badge, Style::new().fg(app.theme.on_accent).bg(accent)),
                ]);
                match app.theme.selection {
                    Some(bg) if picked => line.style(Style::new().bg(bg)),
                    _ => line,
                }
            })
            .collect();
        let list = Rect { y: inner.y + 1, height: inner.height - 1, ..inner };
        if lines.is_empty() {
            f.render_widget(Paragraph::new("  沒有符合的聊天室").style(dim()), list);
        } else {
            f.render_widget(Paragraph::new(lines), list);
        }
    }

    if app.react_picker {
        const PICK: [(&str, &str); 7] = [
            ("1", "NICE"), ("2", "LOVE"), ("3", "FUN"), ("4", "AMAZING"), ("5", "SAD"), ("6", "OMG"), ("0", "UNDO"),
        ];
        let line = Line::from(
            PICK.iter()
                .flat_map(|(k, kind)| {
                    let glyph = if *kind == "UNDO" { "取消回應" } else { model::reaction_glyph(kind) };
                    [Span::styled(format!(" {k} "), bold.fg(accent)), Span::raw(format!("{glyph}  "))]
                })
                .collect::<Vec<_>>(),
        );
        let area = centered(f.area(), line.width() as u16 + 4, 3);
        f.render_widget(Clear, area);
        f.render_widget(
            Paragraph::new(line).block(pane(Line::from(Span::styled(" 表情 ", bold)), true, accent)),
            area,
        );
    }

    if app.mention.is_some() {
        let hits = app.mention_hits();
        let pick = app.mention.as_ref().map_or(0, |m| m.pick);
        let query = app.mention.as_ref().map_or(String::new(), |m| m.query.clone());
        let loaded = app.open.as_ref().is_some_and(|c| app.members.contains_key(c));
        let area = centered(f.area(), 40, 12);
        f.render_widget(Clear, area);
        let block = pane(Line::from(Span::styled(" 提及 ", bold)), true, accent)
            .title_bottom(Line::from(" Enter 選　Esc 只打 @ ").right_aligned());
        let inner = block.inner(area);
        f.render_widget(block, area);
        let mut lines = vec![Line::from(vec![Span::styled("@", Style::new().fg(accent)), Span::raw(query)])];
        if !loaded {
            lines.push(Line::from(Span::styled(" 載入成員…", dim())));
        }
        let rows = inner.height.saturating_sub(1) as usize;
        let start = (pick + 1).saturating_sub(rows);
        for (i, (_, name)) in hits.iter().enumerate().skip(start).take(rows) {
            let picked = i == pick;
            lines.push(Line::from(vec![
                Span::styled(if picked { "▌ " } else { "  " }, Style::new().fg(accent)),
                Span::styled(fit(name, inner.width.saturating_sub(3) as usize), if picked { bold.fg(accent) } else { Style::new() }),
            ]));
        }
        f.render_widget(Paragraph::new(lines), inner);
    }

    if let Some(ms) = &app.msg_search {
        let hits = &ms.found.hits;
        let area = centered(f.area(), 100, 26);
        f.render_widget(Clear, area);
        let more = if ms.found.partial || ms.found.more { "+" } else { "" };
        let block = pane(Line::from(Span::styled(" 搜尋訊息 ", bold)), true, accent).title_bottom(
            Line::from(format!(" {}{more} 筆 · Enter 開聊天室 · Esc 關閉 ", hits.len())).right_aligned(),
        );
        let inner = block.inner(area);
        f.render_widget(block, area);
        if inner.height >= 2 && inner.width > 10 {
            f.render_widget(
                Paragraph::new(Line::from(vec![Span::styled("⌕ ", Style::new().fg(accent)), Span::raw(ms.query.clone())])),
                Rect { height: 1, ..inner },
            );
            let cx = inner.x + 2 + ms.query.width() as u16;
            f.set_cursor_position((cx.min(inner.right() - 1), inner.y));

            // 一筆兩行：日期、聊天室、發話者；底下是內文，從第一個關鍵字前一點開始，關鍵字反白。
            let rows = ((inner.height - 1) / 2) as usize;
            let start = (ms.pick + 1).saturating_sub(rows);
            let w = inner.width as usize;
            // daemon 是整段關鍵字當一個子字串比對，反白也用整段。
            let first = ms.searched.to_lowercase();
            let mut lines: Vec<Line> = Vec::new();
            for (i, h) in hits.iter().enumerate().skip(start).take(rows) {
                let picked = i == ms.pick;
                let bar = Span::styled(if picked { "▌ " } else { "  " }, Style::new().fg(accent));
                let chat = app.chat_name(&h.chat).unwrap_or_else(|| h.from_name.clone());
                let who = if h.from_name == chat { String::new() } else { format!(" · {}", h.from_name) };
                lines.push(Line::from(vec![
                    bar.clone(),
                    Span::styled(format!("{} {}  ", model::day_label(h.time), model::clock(h.time)), dim()),
                    Span::styled(fit(&format!("{chat}{who}"), w.saturating_sub(16)), if picked { bold.fg(accent) } else { bold }),
                ]));
                lines.push(Line::from([vec![bar], snippet(&h.text, &first, w.saturating_sub(4), accent)].concat()));
            }
            let list = Rect { y: inner.y + 1, height: inner.height - 1, ..inner };
            let note = if ms.query.trim().is_empty() {
                "  打字開始搜尋（只找 daemon 存著的純文字訊息，整段比對）"
            } else if ms.searched != ms.query {
                "  搜尋中…"
            } else {
                "  沒有符合的訊息"
            };
            if lines.is_empty() {
                f.render_widget(Paragraph::new(note).style(dim()), list);
            } else {
                f.render_widget(Paragraph::new(lines), list);
            }
        }
    }

    if let Some(v) = app.viewer.as_mut() {
        let area = f.area();
        f.render_widget(Clear, area);
        let mut block = pane(Line::from(Span::styled(" 圖片 ", bold)), true, accent).title_bottom(
            Line::from(" ←→ 上一張／下一張   o 用外部程式開   Esc 關閉 ").right_aligned(),
        );
        // 狀態列被全螢幕蓋住了，「這是最早的一張」之類的訊息改放在這裡。
        if !app.status.is_empty() {
            block = block.title_bottom(Line::from(Span::styled(format!(" {} ", app.status), Style::new().fg(app.theme.warning))));
        }
        let inner = block.inner(area);
        f.render_widget(block, area);
        match v.image.as_mut() {
            Some(img) => {
                // 等比例縮到放得下，置中。
                let size = img.size_for(Resize::Fit(None), inner.as_size());
                let spot = Rect {
                    x: inner.x + inner.width.saturating_sub(size.width) / 2,
                    y: inner.y + inner.height.saturating_sub(size.height) / 2,
                    width: size.width.min(inner.width),
                    height: size.height.min(inner.height),
                };
                f.render_stateful_widget(StatefulImage::default(), spot, img);
            }
            None => {
                let mid = Rect { y: inner.y + inner.height / 2, height: 1.min(inner.height), ..inner };
                f.render_widget(Paragraph::new("載入中…").style(dim()).alignment(Alignment::Center), mid);
            }
        }
        return; // 全螢幕，其他浮層不用畫
    }

    if let Some(pick) = app.sticker_pick {
        let (cw, ch) = STICKER_CELL;
        let area = centered(f.area(), cw * 6 + 2, ch * 4 + 4);
        f.render_widget(Clear, area);
        let block = pane(Line::from(Span::styled(" 貼圖 ", bold)), true, accent)
            .title_bottom(Line::from(" Tab 換一組   方向鍵選   Enter 送出   Esc 取消 ").right_aligned());
        let inner = block.inner(area);
        f.render_widget(block, area);

        // 分頁列：最近、各組貼圖。目前這頁反白；放不下就從目前這頁往前少列幾個。
        let mut names = vec!["最近".to_string()];
        names.extend(app.packs.iter().map(|p| fit(&p.name, 14)));
        let start = app.sticker_tab.saturating_sub(2);
        let mut tabs: Vec<Span> = Vec::new();
        for (i, n) in names.iter().enumerate().skip(start) {
            let style = if i == app.sticker_tab { Style::new().fg(app.theme.on_accent).bg(accent).add_modifier(Modifier::BOLD) } else { dim() };
            tabs.push(Span::styled(format!(" {n} "), style));
            tabs.push(Span::raw(" "));
        }
        f.render_widget(Paragraph::new(Line::from(tabs)), Rect { height: 1, ..inner });
        let grid = Rect { y: inner.y + 2, height: inner.height.saturating_sub(2), ..inner };

        let page: Vec<model::Sticker> = app.sticker_page().to_vec();
        if page.is_empty() {
            let note = if app.sticker_tab == 0 {
                "還沒有最近用過的貼圖。按 Tab 看你擁有的貼圖組。"
            } else {
                "載入中…"
            };
            f.render_widget(Paragraph::new(note).style(dim()).alignment(Alignment::Center), Rect { y: grid.y + 2, height: 1, ..grid });
        }
        let per_row = (grid.width / cw).max(1) as usize;
        let rows = (grid.height / ch).max(1) as usize;
        // 選中的那張永遠看得到：捲到選中那一列。
        let first_row = (pick / per_row + 1).saturating_sub(rows);
        for (i, st) in page.iter().enumerate().skip(first_row * per_row).take(per_row * rows) {
            let (col, row) = ((i % per_row) as u16, (i / per_row - first_row) as u16);
            let cell = Rect { x: grid.x + col * cw, y: grid.y + row * ch, width: cw, height: ch };
            if i == pick {
                f.render_widget(Block::bordered().border_type(BorderType::Rounded).border_style(Style::new().fg(accent)), cell);
            }
            let img_area = Rect { x: cell.x + 1, y: cell.y, width: cw - 2, height: ch - 1 };
            app.want_sticker_image(&st.id);
            if let Some(frame) = app.anim_frame(&st.id, img_area.as_size(), None) {
                f.render_widget(ratatui_image::Image::new(frame), img_area);
                continue;
            }
            match app.sticker_imgs.get(&st.id) {
                Some(Some(p)) => f.render_widget(ratatui_image::Image::new(p), img_area),
                Some(None) => f.render_widget(Paragraph::new("[貼圖]").style(dim()), img_area),
                None => f.render_widget(Paragraph::new("…").style(dim()), img_area),
            }
        }
    }

    if let Some(tp) = &app.theme_picker {
        let height = (tp.names.len() as u16 + 2).min(f.area().height.saturating_sub(2)).max(5);
        let area = centered(f.area(), 44, height);
        f.render_widget(Clear, area);
        let block = pane(Line::from(Span::styled(" 主題 ", bold)), true, accent)
            .title_bottom(Line::from(" ↑↓ 預覽   Enter 套用   Esc 還原 ").right_aligned());
        let inner = block.inner(area);
        f.render_widget(block, area);
        let rows = inner.height as usize;
        let start = (tp.pick + 1).saturating_sub(rows);
        let lines: Vec<Line> = tp
            .names
            .iter()
            .enumerate()
            .skip(start)
            .take(rows)
            .map(|(i, n)| {
                let picked = i == tp.pick;
                let note = match n.as_str() {
                    theme::OMARCHY => "  跟著系統主題",
                    theme::TERMINAL => "  用終端機的配色",
                    _ => "",
                };
                let line = Line::from(vec![
                    Span::styled(if picked { "▌ " } else { "  " }, Style::new().fg(accent)),
                    Span::styled(n.clone(), if picked { bold.fg(accent) } else { Style::new() }),
                    Span::styled(note, dim()),
                ]);
                match app.theme.selection {
                    Some(bg) if picked => line.style(Style::new().bg(bg)),
                    _ => line,
                }
            })
            .collect();
        f.render_widget(Paragraph::new(lines), inner);
    }

    if let Some(p) = &app.cat_prompt {
        let choices = app.cat_choices();
        let area = centered(f.area(), 48, (choices.len() as u16 + 4).clamp(6, 16));
        f.render_widget(Clear, area);
        let block = pane(Line::from(Span::styled(format!(" {} 的分類 ", fit(&p.name, 24)), bold)), true, accent)
            .title_bottom(Line::from(" 打字篩選或新增   Enter 確定   Esc 取消 ").right_aligned());
        let inner = block.inner(area);
        f.render_widget(block, area);
        if inner.height >= 2 && inner.width > 4 {
            let now = app.category_of(&p.mid).map(String::from);
            let mut lines = vec![Line::from(vec![Span::styled("› ", Style::new().fg(accent)), Span::raw(p.query.clone())])];
            if choices.is_empty() {
                lines.push(Line::from(Span::styled("  打一個名字來建立第一個分類", dim())));
            }
            for (i, c) in choices.iter().enumerate().take(inner.height as usize - 1) {
                let picked = i == p.pick;
                let mark = if matches!(c, CatChoice::Existing(n) if Some(n) == now.as_ref()) { "  ✓" } else { "" };
                let line = Line::from(vec![
                    Span::styled(if picked { "▌ " } else { "  " }, Style::new().fg(accent)),
                    Span::styled(c.label(), if picked { bold.fg(accent) } else { Style::new() }),
                    Span::styled(mark, dim()),
                ]);
                lines.push(match app.theme.selection {
                    Some(bg) if picked => line.style(Style::new().bg(bg)),
                    _ => line,
                });
            }
            f.render_widget(Paragraph::new(lines), inner);
            f.set_cursor_position((inner.x + 2 + p.query.width() as u16, inner.y));
        }
    }

    if let Some(prompt) = &app.path_prompt {
        let area = centered(f.area(), 72, 14);
        f.render_widget(Clear, area);
        let block = pane(Line::from(Span::styled(" 附加檔案 ", bold)), true, accent)
            .title_bottom(Line::from(" Tab 補完   Enter 附加   Esc 取消 ").right_aligned());
        let inner = block.inner(area);
        f.render_widget(block, area);
        if inner.height >= 1 && inner.width > 4 {
            // 路徑太長時顯示尾巴。
            let room = inner.width as usize - 3;
            let mut shown = String::new();
            let mut used = 0;
            for c in prompt.text.chars().rev() {
                let w = c.width().unwrap_or(0);
                if used + w > room {
                    break;
                }
                shown.insert(0, c);
                used += w;
            }
            let mut lines = vec![Line::from(vec![Span::styled("› ", Style::new().fg(accent)), Span::raw(shown)])];
            lines.extend(
                prompt.matches.iter().take(inner.height as usize - 1).map(|m| {
                    Line::from(Span::styled(format!("  {}", fit(m, room)), dim()))
                }),
            );
            f.render_widget(Paragraph::new(lines), inner);
            f.set_cursor_position((inner.x + 2 + used as u16, inner.y));
        }
    }

    if app.help {
        // 分組：每組一個標題加幾個按鍵。高度不夠時整組搬到右欄，組不會被拆開。
        const HELP: &[(&str, &[(&str, &str)])] = &[
            ("釘選", &[
                ("Ctrl-P", "釘選這個聊天室／取消（跟面板、網頁同一份）"),
                ("", "釘選的排最上面，未讀數一直顯示在狀態列"),
            ]),
            ("清單", &[
                ("↑ ↓  j k", "選聊天室"),
                ("Enter", "開啟聊天室"),
                ("/", "搜尋全部聊天室（隱藏的排在最後，標「已隱藏」）"),
                ("Ctrl-X", "隱藏選中的聊天室；在 / 的結果裡是隱藏／取消隱藏"),
                ("Ctrl-S", "搜尋訊息內容（daemon 存著的純文字訊息）"),
                ("r", "重整清單"),
                ("c", "幫選中的聊天室選分類（聊天室裡用 Ctrl-T）"),
                ("n", "打開下一個有未讀的聊天室（任何時候都可以按 Ctrl-N）"),
                ("空白鍵", "收合／展開游標所在的分區"),
                ("q", "離開"),
            ]),
            ("對話", &[
                ("Enter", "送出（輸入框有字時）"),
                ("← →  ^← ^→", "輸入框：移一個字／跳一個詞"),
                ("Home End", "輸入框：開頭／結尾（也可 Ctrl-A、Ctrl-E）"),
                ("^W ^U ^K", "刪前一個詞／刪到開頭／刪到結尾"),
                ("Tab  ⇧Tab", "選訊息（之後 R 回覆、r 表情、f 轉傳、s 跟著貼貼圖、d 收回、Enter 開）"),
                ("PgUp PgDn", "捲動訊息"),
                ("g", "載入更舊的訊息（輸入框空的時候）"),
                ("/", "搜尋全部聊天室（輸入框空的時候）"),
                ("Esc", "一次退一層：取消選取 → 取消引言（字留著）→ 取消附件 → 回清單"),
            ]),
            ("訊息", &[
                ("Tab ⇧Tab", "選一則訊息，選中後："),
                ("  R", "回覆：輸入框上面出現引言，Enter 送出"),
                ("  r", "表情回應（1–6 選，0 取消回應）"),
                ("  d", "收回自己的訊息（按兩次）"),
                ("  Enter", "開附件或連結（標 ↗ 的）；回覆的訊息跳到被回覆的那則"),
                ("@", "群組裡打 @ 挑人提及"),
            ]),
            ("附件", &[
                ("Ctrl-V", "貼上：圖片或複製的檔案變附件"),
                ("Ctrl-F", "附加檔案（輸入路徑，Tab 補完）"),
                ("Ctrl-G", "貼圖（最近用過與聊天室裡出現過的）"),
                ("拖檔案進來", "附加那個檔案"),
            ]),
            ("任何時候", &[
                ("Ctrl-B", "清單：展開 → 只有名稱 → 隱藏"),
                ("Ctrl-Y", "換主題（Omarchy、終端機、內建、自訂）"),
                ("? 或 F1", "這個說明（聊天時 ? 是字，用 F1）；j/k 捲動"),
                ("Ctrl-C", "離開"),
            ]),
            ("滑鼠", &[
                ("點聊天室", "開啟"),
                ("點 ↗ 訊息", "開啟附件或連結"),
                ("滾輪", "捲動"),
            ]),
        ];
        // 一列是「   鍵（補到 12 寬）說明」。說明太長就在說明那一欄折行，不要切掉。
        const KEY_W: usize = 15;
        let screen = f.area();
        let longest = HELP.iter().flat_map(|(_, rows)| rows.iter()).map(|(_, what)| what.width()).max().unwrap_or(0);
        let rows_total: u16 = HELP.iter().map(|(_, rows)| rows.len() as u16 + 1).sum();
        // 欄寬：剛好放得下最長的說明，但不超過螢幕（兩欄時各一半）。
        let fit_w = (KEY_W + longest + 1) as u16;
        let two = rows_total + 2 > screen.height && screen.width >= 58 * 2 + 3;
        let room = if two { screen.width.saturating_sub(3) / 2 } else { screen.width.saturating_sub(2) };
        let col_w = fit_w.min(room).max(KEY_W as u16 + 10);
        let desc_w = (col_w as usize).saturating_sub(KEY_W + 1).max(1);
        let group_lines = |(title, rows): &(&'static str, &'static [(&'static str, &'static str)])| -> Vec<Line<'static>> {
            let mut out = vec![Line::from(Span::styled(format!(" {title}"), bold.fg(accent)))];
            for (key, what) in rows.iter() {
                let pad = 12usize.saturating_sub(key.width());
                for (n, piece) in wrap_width(what, desc_w).into_iter().enumerate() {
                    let lead = if n == 0 { format!("   {key}{}", " ".repeat(pad)) } else { " ".repeat(KEY_W) };
                    out.push(Line::from(vec![Span::styled(lead, bold), Span::raw(piece)]));
                }
            }
            out
        };
        let total: u16 = HELP.iter().map(|g| group_lines(g).len() as u16 + 1).sum();
        let mut cols: Vec<Vec<Line>> = vec![vec![]];
        let half = total.div_ceil(2) as usize;
        for g in HELP {
            if two && cols.len() == 1 && cols[0].len() >= half {
                cols.push(vec![]);
            }
            let last = cols.len() - 1;
            if !cols[last].is_empty() {
                cols[last].push(Line::default()); // 組與組之間空一行
            }
            cols[last].extend(group_lines(g));
        }
        let total = cols.iter().map(Vec::len).max().unwrap_or(0) as u16;
        let area = centered(screen, col_w * cols.len() as u16 + 2, total + 2);
        // 還是放不下就捲動（兩欄一起捲）。能捲多少要畫的時候才知道，記給按鍵處理用。
        let max = total.saturating_sub(area.height.saturating_sub(2));
        app.help_max.set(max);
        let scroll = app.help_scroll.min(max);
        let hint = if max > 0 { " j/k 捲動　Esc 關閉 " } else { " Esc 關閉 " };
        let mut block = pane(Line::from(Span::styled(" 按鍵 ", bold)), true, accent)
            .title_bottom(Line::from(hint).right_aligned());
        if scroll < max {
            block = block.title_bottom(Line::from(Span::styled(" ↓ 下面還有 ", Style::new().fg(accent))));
        }
        let inner = block.inner(area);
        f.render_widget(Clear, area);
        f.render_widget(block, area);
        for (i, lines) in cols.into_iter().enumerate() {
            let x = inner.x + i as u16 * col_w;
            let col = Rect { x, width: col_w.min(inner.right().saturating_sub(x)), ..inner };
            f.render_widget(Paragraph::new(lines).scroll((scroll, 0)), col);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_are_marked() {
        let text = rich("看這個https://a.example/x 很棒\n第二行", Color::Green);
        let spans: Vec<&str> = text.lines[0].spans.iter().map(|s| s.content.as_ref()).collect();
        assert_eq!(spans, ["看這個", "https://a.example/x", " 很棒"]);
        assert!(text.lines[0].spans[1].style.add_modifier.contains(Modifier::UNDERLINED));
        assert_eq!(text.lines.len(), 2);
    }

    #[test]
    fn help_wraps_by_display_width() {
        assert_eq!(wrap_width("一二三四五", 4), ["一二", "三四", "五"]);
        assert_eq!(wrap_width("ab一", 3), ["ab", "一"]);
        assert_eq!(wrap_width("短", 10), ["短"]);
    }

    #[test]
    fn fit_counts_display_width() {
        assert_eq!(fit("短", 10), "短");
        assert_eq!(fit("工程部公告與值班", 9), "工程部公…"); // 寬字元兩格
        assert_eq!(fit("abcdef", 4), "abc…");
    }
}
