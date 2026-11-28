use crate::model;
use crate::App;
use ratatui::prelude::*;
use ratatui::widgets::{Paragraph, Scrollbar, ScrollbarOrientation, ScrollbarState, Wrap};
use ratatui_image::{Resize, StatefulImage};
use std::time::Instant;
use unicode_width::UnicodeWidthStr;

use super::{dim, draw_avatar, fit, pane, rich, sender_color, wrapped_rows, AVATAR_W};

pub(super) fn draw_chat(
    f: &mut Frame,
    app: &mut App,
    msg_area: Rect,
    in_chat: bool,
    accent: Color,
    on_accent: Color,
) -> Option<(String, String)> {
    // 開著聊天室但在預覽別的：這一段畫的是被預覽的那個。msgs／scroll／cursor 是開著那個的，
    // 先換出來，畫完換回去（下面整段都讀 app.msgs，這樣不必每處都分兩種情況）。
    let peeking = app.peeking().map(|c| (c.mid.clone(), c.name.clone()));
    let saved = peeking.as_ref().map(|(mid, _)| {
        let shown = app.peek_cache.get(mid).cloned().unwrap_or_default();
        (std::mem::replace(&mut app.msgs, shown), app.scroll, app.sel.take(), app.busy)
    });
    // 右邊這個預覽讀不到：寫出來，不要一直「載入中」。
    let shown_mid = peeking
        .as_ref()
        .map(|(m, _)| m.clone())
        .or_else(|| app.open.is_none().then(|| app.preview.clone()).flatten());
    let preview_err = app
        .preview_failed
        .as_ref()
        .filter(|(m, _)| Some(m) == shown_mid.as_ref())
        .map(|(_, e)| e.clone());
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
    let inner = msg_block.inner(msg_area);
    f.render_widget(msg_block, msg_area);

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
        let full =
            u16::from(sep) + u16::from(divider) + gap + u16::from(head) + quote + img.height + text.height + react;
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
            msg_area.inner(Margin::new(0, 1)),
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
                    f,
                    &mut app.avatars,
                    &app.picker,
                    slot,
                    &m.from,
                    m.avatar_path.as_deref(),
                    &m.from_name,
                    color,
                    on_accent,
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
                    Span::styled(
                        fit(&r.quote, max_w.saturating_sub(2) as usize),
                        dim().add_modifier(Modifier::ITALIC),
                    ),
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
                    && app.anim_frames.contains_key(id)
                    && !app.anim_play.contains_key(&m.id)
                {
                    app.anim_play.insert(m.id.clone(), Instant::now());
                }
                let start = app.anim_play.get(&m.id).copied();
                if let Some(frame) = anim
                    .as_deref()
                    .zip(start)
                    .and_then(|(id, t)| app.anim_frame(id, r.as_size(), Some(t)))
                {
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
            let body = if m.kind == "UNSENT" {
                Text::from(Span::styled(m.text.clone(), dim()))
            } else {
                rich(&m.text, accent)
            };
            f.render_widget(
                Paragraph::new(body).wrap(Wrap { trim: false }).scroll((cut, 0)),
                put(Rect { x, y, width: s.text.width, height: s.text.height.saturating_sub(cut) }),
            );
            cy += s.text.height as i32;
        }
        if !m.reactions.is_empty()
            && let Some(y) = whole(cy, 1)
        {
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
    peeking
}
