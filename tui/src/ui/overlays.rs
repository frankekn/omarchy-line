use crate::model;
use crate::stickers::STICKER_CELL;
use crate::{theme, App, CatChoice, Confirm};
use ratatui::prelude::*;
use ratatui::widgets::{Block, BorderType, Clear, Paragraph};
use ratatui_image::{Resize, StatefulImage};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

use super::{centered, dim, fit, pane, wrap_width};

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

/// 搜尋與按鍵說明的浮層。draw() 最後呼叫，蓋在其他東西上面。
pub(super) fn draw_overlays(f: &mut Frame, app: &mut App) {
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

    // 相簿在看圖之前畫：從相簿開的圖是全螢幕，蓋在它上面，Esc 關掉看圖就回到這裡。
    if let Some(a) = &app.albums {
        let area = centered(f.area(), 72, 22);
        f.render_widget(Clear, area);
        let (title, hint) = match &a.open {
            Some(v) => (format!(" {} ", fit(&v.title, 48)), " Enter 看圖   o 外部程式開   r 重新整理   Esc 返回 "),
            None => (format!(" {} · 相簿 ", fit(&a.name, 40)), " Enter 開啟   r 重新整理   Esc 關閉 "),
        };
        let block = pane(Line::from(Span::styled(title, bold)), true, accent).title_bottom(Line::from(hint).right_aligned());
        let inner = block.inner(area);
        f.render_widget(block, area);
        if inner.height >= 2 && inner.width > 12 {
            let w = inner.width as usize;
            // 每一列：左邊名稱，右邊補充（張數與日期；照片是拍攝時間與誰放的）。
            let (rows, pick, more): (Vec<(String, String)>, usize, bool) = match &a.open {
                None => (
                    a.list
                        .iter()
                        .map(|al| {
                            let when = if al.time > 0 { format!(" · {}", model::day_label(al.time)) } else { String::new() };
                            (al.title.clone(), format!("{} 張{when}", al.count))
                        })
                        .collect(),
                    a.pick,
                    a.more.is_some(),
                ),
                Some(v) => (
                    v.photos
                        .iter()
                        .enumerate()
                        .map(|(i, p)| {
                            let when = (p.shot_time > 0).then(|| format!("{} {}", model::day_label(p.shot_time), model::clock(p.shot_time)));
                            let note = when.into_iter().chain((!p.owner.is_empty()).then(|| p.owner.clone())).collect::<Vec<_>>().join(" · ");
                            (format!("{:>3}. {}", i + 1, if p.video { "影片" } else { "照片" }), note)
                        })
                        .collect(),
                    v.pick,
                    v.more.is_some(),
                ),
            };
            let mut top: Vec<Line> = Vec::new();
            // daemon 的錯誤（多人聊天室、不支援的聊天室…）原樣顯示。
            if let Some(e) = &a.error {
                for piece in wrap_width(e, w.saturating_sub(2)) {
                    top.push(Line::from(Span::styled(format!(" {piece}"), Style::new().fg(app.theme.warning))));
                }
            }
            let empty = if a.open.is_some() { "  這本相簿沒有照片" } else { "  這個聊天室沒有相簿" };
            let note = match (a.loading, rows.is_empty(), more) {
                (true, true, _) => Some("  載入中…"),
                (true, false, _) => Some("  載入更多…"),
                (false, true, true) => Some("  這一頁是空的，按 ↓ 載入更多"),
                (false, true, false) if a.error.is_none() => Some(empty),
                (false, false, true) => Some("  ↓ 還有更多"),
                _ => None,
            };
            let room = (inner.height as usize).saturating_sub(top.len() + usize::from(note.is_some()));
            let start = (pick + 1).saturating_sub(room); // 選中的那筆永遠看得到
            let mut lines = top;
            for (i, (label, side)) in rows.iter().enumerate().skip(start).take(room) {
                let picked = i == pick;
                let side = fit(side, w / 2);
                let label = fit(label, w.saturating_sub(4 + side.width()));
                let pad = w.saturating_sub(3 + label.width() + side.width());
                let line = Line::from(vec![
                    Span::styled(if picked { "▌ " } else { "  " }, Style::new().fg(accent)),
                    Span::styled(label, if picked { bold.fg(accent) } else { Style::new() }),
                    Span::raw(" ".repeat(pad)),
                    Span::styled(side, dim()),
                ]);
                lines.push(match app.theme.selection {
                    Some(bg) if picked => line.style(Style::new().bg(bg)),
                    _ => line,
                });
            }
            if let Some(n) = note {
                lines.push(Line::from(Span::styled(n, dim())));
            }
            f.render_widget(Paragraph::new(lines), inner);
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

    // 確認框：本機刪除與登出都回不去。把會發生什麼、不會發生什麼寫清楚，特別是「本機刪除不是收回」。
    if let Some(c) = &app.confirm {
        let (title, body): (String, Vec<String>) = match c {
            Confirm::DeleteMessage { quote, .. } => (
                " 從這台電腦刪除這則訊息 ".into(),
                vec![
                    format!("「{quote}」"),
                    String::new(),
                    "只刪掉這台電腦上的紀錄（daemon 存的歷史、索引與快取的檔案）。".into(),
                    "這不是收回：LINE 上的訊息還在，對方和你的手機都還看得到。".into(),
                    "要從 LINE 收回自己的訊息，請改按 d。".into(),
                ],
            ),
            Confirm::DeleteChat { name, .. } => (
                format!(" 刪除「{}」的本機紀錄 ", fit(name, 24)),
                vec![
                    "只刪掉這台電腦上這個聊天室的歷史、草稿、快取的檔案與相簿，並從清單拿掉；釘選、靜音、隱藏與分類也會一起清掉。".into(),
                    "這不是退出或刪除 LINE 上的聊天室：訊息都還在，對方不會收到任何通知。".into(),
                    "之後有新訊息時，它會再出現在清單上。".into(),
                ],
            ),
            Confirm::Logout => (
                " 登出 LINE ".into(),
                vec![
                    "daemon 會登出這個帳號，清掉這台電腦上的登入憑證與聊天室清單。".into(),
                    "面板、網頁和 TUI 都會回到登入畫面，之後要用手機重新掃 QR 登入。".into(),
                ],
            ),
        };
        let w = 68.min(f.area().width);
        let text_w = (w as usize).saturating_sub(4).max(1);
        let mut lines: Vec<Line> = Vec::new();
        for (n, l) in body.iter().enumerate() {
            // 刪除訊息時第一行是那則的引言：一行就好，放不下就截掉。
            if n == 0 && matches!(c, Confirm::DeleteMessage { .. }) {
                lines.push(Line::from(Span::styled(format!(" {}", fit(l, text_w)), dim())));
                continue;
            }
            lines.extend(wrap_width(l, text_w).into_iter().map(|p| Line::from(format!(" {p}"))));
        }
        let area = centered(f.area(), w, lines.len() as u16 + 2);
        f.render_widget(Clear, area);
        let block = pane(Line::from(Span::styled(title, bold.fg(app.theme.warning))), true, accent)
            .title_bottom(Line::from(" Enter 確定   其他鍵取消 ").right_aligned());
        f.render_widget(Paragraph::new(lines).block(block), area);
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
                ("Ctrl-R", "手動同步：daemon 重抓聊天室清單、重建推送連線（任何時候）"),
                ("Ctrl-D", "刪除畫面上那個聊天室在這台電腦的紀錄（不影響 LINE，要按 Enter 確認；輸入框有字時是刪游標後一個字）"),
                ("Ctrl-O", "畫面上那個聊天室的相簿（Enter 開相簿、看圖）"),
                ("L", "登出 LINE（要按 Enter 確認，之後回到登入畫面）"),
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
                ("Tab  ⇧Tab", "選訊息（之後 R 回覆、r 表情、f 轉傳、s 跟著貼貼圖、d 收回、x 本機刪除、Enter 開）"),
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
                ("  x", "只從這台電腦刪除（不是收回，LINE 上還在；要按 Enter 確認）"),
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
