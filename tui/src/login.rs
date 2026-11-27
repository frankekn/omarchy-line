//! daemon 還沒登入時的畫面。

use crate::ui::{centered, pane, PALETTE};
use crate::{client, logged_in_mid, now_ms, theme};
use crossterm::event::{self, Event, KeyCode, KeyEventKind, KeyModifiers};
use ratatui::prelude::*;
use ratatui::widgets::{Paragraph, Wrap};
use ratatui_image::picker::Picker;
use ratatui_image::protocol::StatefulProtocol;
use ratatui_image::{Resize, StatefulImage};
use serde_json::Value;
use std::time::{Duration, Instant};

/// daemon 還沒登入時的畫面。回傳登入後自己的 mid；使用者離開就是 None。
///
/// 登入本身還是 daemon 在做，這裡只是把它寫在 state.json 裡的進度畫出來：QR 的 PNG、
/// 要在手機上輸入的 PIN。QR 需要有人拿手機在旁邊，所以不自動產生 —— 按 Enter 才要。
/// focused：終端機有沒有焦點。登入畫面也要跟著焦點事件更新，登入完回主畫面時才不會用到舊的值
/// （登入後的重讀要靠它決定標不標已讀）。
pub(crate) fn login_screen(
    term: &mut Terminal<CrosstermBackend<std::io::Stdout>>,
    picker: &Picker,
    focused: &mut bool,
) -> std::io::Result<Option<String>> {
    let theme = theme::Theme::load(&theme::saved_choice());
    PALETTE.with(|p| *p.borrow_mut() = Some(theme.clone()));
    let bold = Style::new().add_modifier(Modifier::BOLD);
    let mut state = Value::Null;
    let mut asked: Option<Instant> = None;
    // (PNG 路徑, 解好的圖)。daemon 每產生一次 QR 就換檔名，路徑變了才重新解。
    let mut qr: Option<(String, Option<StatefulProtocol>)> = None;

    loop {
        if asked.is_none_or(|t| t.elapsed() > Duration::from_secs(1)) {
            asked = Some(Instant::now());
            state = client::read_state().unwrap_or(Value::Null);
            // 心跳 30 秒一次，超過 180 秒沒更新就是 daemon 不在了（檔案還留著）。
            let beat = state.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
            if now_ms() - beat > 180_000 {
                state = Value::Null;
            }
        }
        if let Some(mid) = logged_in_mid(&state) {
            return Ok(Some(mid));
        }
        let field = |k: &str| {
            state.pointer(&format!("/login/{k}")).and_then(Value::as_str).unwrap_or("").to_string()
        };
        let status = field("status");
        let png = field("qrPng");
        if status != "qr" || png.is_empty() {
            qr = None;
        } else if qr.as_ref().is_none_or(|(path, _)| *path != png) {
            let image = image::ImageReader::open(&png)
                .ok()
                .and_then(|r| r.decode().ok())
                .map(|img| picker.new_resize_protocol(img));
            qr = Some((png.clone(), image));
        }

        let lines: Vec<Line> = match status.as_str() {
            "qr" => vec![Line::from(Span::styled("用手機的 LINE 掃這個 QR", bold))],
            "pin" => vec![
                Line::from("到手機的 LINE 輸入這組數字"),
                Line::from(Span::styled(field("pin"), bold.fg(theme.accent))),
            ],
            // ok 但 state.json 還沒有自己的 mid：登入完成、還在讀個人資料。
            "starting" | "ok" => vec![Line::from("登入中…")],
            "" => vec![Line::from("連不上 daemon（systemctl --user start enil）")],
            // idle：沒有可用的憑證；error：上一次登入失敗。
            _ => vec![
                Line::from(Span::styled(field("error"), Style::new().fg(theme.warning))),
                Line::from(vec![Span::styled("Enter", bold), Span::raw(" 產生登入用的 QR")]),
            ],
        };

        term.draw(|f| {
            // 盡量大：QR 是正方形，格子大約 1:2，所以寬取高的兩倍。上限是為了超寬螢幕。
            let h = f.area().height.saturating_sub(2).min(46);
            let area = centered(f.area(), h * 2, h);
            let block = pane(Line::from(Span::styled(" 登入 LINE ", bold)), true, theme.accent)
                .title_bottom(Line::from(" Enter 登入   q 離開 ").right_aligned());
            let inner = block.inner(area).inner(Margin::new(2, 1));
            f.render_widget(block, area);
            let text_h = 4.min(inner.height);
            f.render_widget(
                Paragraph::new(lines).wrap(Wrap { trim: false }),
                Rect { height: text_h, ..inner },
            );
            if let Some((_, Some(image))) = qr.as_mut() {
                let rest = Rect { y: inner.y + text_h, height: inner.height - text_h, ..inner };
                // Scale 會把小圖放大到填滿（預設的 Fit 只縮不放，QR 就只有原圖那麼大）。
                // Nearest：QR 是黑白方塊，內插會糊掉反而難掃。
                let scale = Resize::Scale(Some(ratatui_image::FilterType::Nearest));
                let size = image.size_for(scale.clone(), rest.as_size());
                let spot = Rect {
                    x: rest.x + rest.width.saturating_sub(size.width) / 2,
                    width: size.width.min(rest.width),
                    height: size.height.min(rest.height),
                    ..rest
                };
                f.render_stateful_widget(StatefulImage::default().resize(scale), spot, image);
            }
        })?;

        if !event::poll(Duration::from_millis(200))? {
            continue;
        }
        let key = match event::read()? {
            Event::Key(key) => key,
            Event::FocusGained => {
                *focused = true;
                continue;
            }
            Event::FocusLost => {
                *focused = false;
                continue;
            }
            _ => continue,
        };
        if key.kind != KeyEventKind::Press {
            continue;
        }
        match key.code {
            KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => return Ok(None),
            KeyCode::Char('q') | KeyCode::Esc => return Ok(None),
            KeyCode::Enter => {
                // daemon 自己會擋重複的請求（已經在登入中就不再開一次）。
                let _ = client::request(serde_json::json!({ "cmd": "login" }));
                asked = None;
            }
            _ => {}
        }
    }
}
