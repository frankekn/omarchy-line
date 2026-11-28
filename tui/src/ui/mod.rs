//! 畫面：draw()、浮層、清單與訊息的繪製，以及只給畫面用的樣式與文字小函式。

mod chat;
mod composer;
mod overlays;
mod sidebar;

use crate::{theme, App, Sidebar};
use ratatui::prelude::*;
use ratatui::widgets::{Block, BorderType, Paragraph};
use ratatui_image::picker::Picker;
use ratatui_image::protocol::Protocol;
use ratatui_image::Resize;
use std::collections::HashMap;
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

/// 在 area 正中間切一塊 w×h（放不下就縮到放得下）。
pub(crate) fn centered(area: Rect, w: u16, h: u16) -> Rect {
    let (w, h) = (w.min(area.width), h.min(area.height));
    Rect { x: area.x + (area.width - w) / 2, y: area.y + (area.height - h) / 2, width: w, height: h }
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

    sidebar::draw_sidebar(f, app, cols[0], in_chat, compact);
    app.msg_area = right[0];
    let peeking = chat::draw_chat(f, app, right[0], in_chat, accent, on_accent);
    // 輸入框與狀態列用的是開著的那個。
    let title = app.open.as_ref().map(|_| app.open_name.clone());
    composer::draw_composer(
        f,
        app,
        right[1],
        right[2],
        in_chat,
        quoting,
        peeking.as_ref(),
        title.as_deref(),
        accent,
        on_accent,
    );
    composer::draw_status_bar(
        f,
        app,
        rows[1],
        in_chat,
        tight,
        narrow,
        peeking.is_some(),
        title.as_deref(),
        accent,
        on_accent,
    );
    overlays::draw_overlays(f, app);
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
