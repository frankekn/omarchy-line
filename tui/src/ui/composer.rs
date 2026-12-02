use crate::app::human_size;
use crate::input::input_window;
use crate::model::Chat;
use crate::{App, Attach};
use ratatui::prelude::*;
use ratatui::widgets::Paragraph;
use std::path::Path;
use unicode_width::UnicodeWidthStr;

use super::{dim, fit, keys, pane};

#[allow(clippy::too_many_arguments)]
pub(super) fn draw_composer(
    f: &mut Frame,
    app: &mut App,
    quote_area: Rect,
    input_area: Rect,
    in_chat: bool,
    quoting: bool,
    peeking: Option<&(String, String)>,
    title: Option<&str>,
    accent: Color,
    on_accent: Color,
) {
    let input_block = pane(Line::default(), in_chat, accent);
    let input_inner = input_block.inner(input_area);
    f.render_widget(input_block, input_area);
    if let Some(r) = app.reply_to.as_ref().filter(|_| quoting) {
        let hint = "  Esc 取消引言";
        let room = (quote_area.width as usize).saturating_sub(hint.width() + 3);
        f.render_widget(
            Paragraph::new(Line::from(vec![
                Span::styled(" ▎", Style::new().fg(accent)),
                Span::styled(fit(&format!("回覆 {}", r.quote), room), dim()),
                Span::styled(hint, dim()),
            ])),
            quote_area,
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
                fit(title.unwrap_or(""), 20)
            ),
            dim(),
        ),
        (false, _) => Span::styled("先選一個聊天室", dim()),
        (true, true) if chip.is_some() => Span::styled("Enter 送出　Esc 取消附件", dim()),
        (true, true) => Span::styled(
            format!("傳訊息給 {}…", fit(title.unwrap_or(""), room.saturating_sub(12))),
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
}

#[allow(clippy::too_many_arguments)]
pub(super) fn draw_status_bar(
    f: &mut Frame,
    app: &App,
    area: Rect,
    in_chat: bool,
    tight: bool,
    narrow: bool,
    peeking: bool,
    title: Option<&str>,
    accent: Color,
    on_accent: Color,
) {
    // 左：模式標籤＋目前聊天室＋按鍵提示（或狀態訊息）。右：跟 daemon 的連線。
    let (mode, hints) = if app.confirm.is_some() {
        ("確認", keys(&[("Enter", "確定"), ("其他鍵", "取消")]))
    } else if let Some(a) = &app.albums {
        if a.open.is_some() {
            ("相簿", keys(&[("↑↓", "選擇"), ("Enter", "看圖"), ("o", "外部程式開"), ("r", "重新整理"), ("Esc", "回相簿清單")]))
        } else {
            ("相簿", keys(&[("↑↓", "選擇"), ("Enter", "開啟"), ("r", "重新整理"), ("Esc", "關閉")]))
        }
    } else if app.theme_picker.is_some() {
        ("主題", keys(&[("↑↓", "預覽"), ("Enter", "套用"), ("Esc", "還原")]))
    } else if app.cat_prompt.is_some() {
        ("分類", keys(&[("↑↓", "選擇"), ("Enter", "確定"), ("Esc", "取消")]))
    } else if app.path_prompt.is_some() {
        ("附檔", keys(&[("Tab", "補完"), ("Enter", "附加"), ("Esc", "取消")]))
    } else if app.search.as_ref().is_some_and(|s| s.forward.is_some()) {
        ("轉傳", keys(&[("↑↓", "選擇"), ("Enter", "送過去"), ("Esc", "取消")]))
    } else if app.search.is_some() {
        ("搜尋", keys(&[("↑↓", "選擇"), ("Enter", "開啟"), ("^X", "隱藏／取消隱藏"), ("Esc", "取消")]))
    } else if peeking {
        ("預覽", keys(&[("↑↓", "選擇"), ("Enter", "進入"), ("Esc", "回到這個聊天室")]))
    } else if app.cursor().is_some() {
        ("選取", keys(&[("R", "回覆"), ("r", "表情"), ("f", "轉傳"), ("s", "跟著貼"), ("d", "收回"), ("x", "本機刪除"), ("Enter", "開啟"), ("Esc", "取消")]))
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
    if let Some(name) = title.filter(|_| !narrow) {
        left.push(Span::raw(format!("{}  ", fit(name, 24))));
    }
    if app.status.is_empty() {
        left.extend(hints.spans);
    } else {
        left.push(Span::styled(app.status.clone(), Style::new().fg(app.theme.warning)));
    }
    f.render_widget(Paragraph::new(Line::from(left)), area);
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
    let w = (link.width() as u16).min(area.width);
    f.render_widget(
        Paragraph::new(link),
        Rect { x: area.right() - w, width: w, ..area },
    );
}
