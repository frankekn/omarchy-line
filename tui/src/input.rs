//! 輸入框的編輯：游標以字（char）為單位，String 以位元組切。

use unicode_width::UnicodeWidthChar;

/// 輸入框的編輯動作。
#[derive(Clone, Copy)]
pub(crate) enum Edit {
    Left,
    Right,
    WordLeft,
    WordRight,
    Home,
    End,
    Backspace,
    Delete,
    /// Ctrl-W：刪掉游標前一個詞（先跳過空白，再刪到下一個空白）。
    DeleteWord,
    /// Ctrl-U：刪到開頭。
    DeleteToStart,
    /// Ctrl-K：刪到結尾。
    DeleteToEnd,
}

/// 字的索引 → 位元組索引。String 只能用位元組切，游標用字算（中文一個字三個位元組）。
fn byte_at(text: &str, caret: usize) -> usize {
    text.char_indices().nth(caret).map_or(text.len(), |(i, _)| i)
}

/// 游標往左跳一個詞之後的位置。詞以空白分隔：連續的中文會被當成一個詞。
fn word_left(chars: &[char], mut i: usize) -> usize {
    while i > 0 && chars[i - 1].is_whitespace() {
        i -= 1;
    }
    while i > 0 && !chars[i - 1].is_whitespace() {
        i -= 1;
    }
    i
}

fn word_right(chars: &[char], mut i: usize) -> usize {
    while i < chars.len() && chars[i].is_whitespace() {
        i += 1;
    }
    while i < chars.len() && !chars[i].is_whitespace() {
        i += 1;
    }
    i
}

pub(crate) fn edit(text: &mut String, caret: &mut usize, op: Edit) {
    let chars: Vec<char> = text.chars().collect();
    let len = chars.len();
    let at = (*caret).min(len);
    // 刪掉 [from, to) 這幾個字，游標停在 from。
    let mut cut = |from: usize, to: usize| {
        let (b0, b1) = (byte_at(text, from), byte_at(text, to));
        text.replace_range(b0..b1, "");
        *caret = from;
    };
    match op {
        Edit::Left => *caret = at.saturating_sub(1),
        Edit::Right => *caret = (at + 1).min(len),
        Edit::WordLeft => *caret = word_left(&chars, at),
        Edit::WordRight => *caret = word_right(&chars, at),
        Edit::Home => *caret = 0,
        Edit::End => *caret = len,
        Edit::Backspace if at > 0 => cut(at - 1, at),
        Edit::Delete if at < len => cut(at, at + 1),
        Edit::DeleteWord => cut(word_left(&chars, at), at),
        Edit::DeleteToStart => cut(0, at),
        Edit::DeleteToEnd => cut(at, len),
        Edit::Backspace | Edit::Delete => {}
    }
}

/// 在游標處插入，游標移到插入的字後面。
pub(crate) fn insert_at(text: &mut String, caret: &mut usize, s: &str) {
    let at = (*caret).min(text.chars().count());
    text.insert_str(byte_at(text, at), s);
    *caret = at + s.chars().count();
}

/// 輸入框只有一行：決定要顯示哪一段，回傳（顯示的字, 游標在顯示段裡的顯示寬度）。
/// 游標一定看得見；游標後面若還有字，留三分之一的寬度給它們，不要讓游標老是貼在右邊。
pub(crate) fn input_window(text: &str, caret: usize, room: usize) -> (String, usize) {
    // 貼進來的多行文字：換行用符號表示，送出時還是真的換行。
    let chars: Vec<char> = text.chars().map(|c| if c == '\n' { '⏎' } else { c }).collect();
    let caret = caret.min(chars.len());
    let w = |c: &char| c.width().unwrap_or(0);
    let after_w: usize = chars[caret..].iter().map(w).sum();
    let budget = room.saturating_sub(after_w.min(room / 3));
    let (mut start, mut used) = (caret, 0);
    while start > 0 && used + w(&chars[start - 1]) <= budget {
        start -= 1;
        used += w(&chars[start]);
    }
    let (mut end, mut total) = (caret, used);
    while end < chars.len() && total + w(&chars[end]) <= room {
        total += w(&chars[end]);
        end += 1;
    }
    (chars[start..end].iter().collect(), used)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_editing() {
        let run = |text: &str, caret: usize, ops: &[Edit]| {
            let (mut t, mut c) = (text.to_string(), caret);
            for op in ops {
                edit(&mut t, &mut c, *op);
            }
            (t, c)
        };
        // 中文一個字三個位元組，游標以字算。
        assert_eq!(run("你好世界", 4, &[Edit::Left, Edit::Left, Edit::Backspace]), ("你世界".into(), 1));
        assert_eq!(run("你好世界", 0, &[Edit::Delete, Edit::End]), ("好世界".into(), 3));
        // 頭尾按過頭不會壞。
        assert_eq!(run("ab", 0, &[Edit::Left, Edit::Backspace]), ("ab".into(), 0));
        assert_eq!(run("ab", 2, &[Edit::Right, Edit::Delete]), ("ab".into(), 2));
        // 詞：以空白分隔。
        assert_eq!(run("hello big world", 15, &[Edit::WordLeft]), ("hello big world".into(), 10));
        assert_eq!(run("hello big world", 15, &[Edit::DeleteWord]), ("hello big ".into(), 10));
        assert_eq!(run("hello big ", 10, &[Edit::DeleteWord]), ("hello ".into(), 6));
        assert_eq!(run("hello big world", 0, &[Edit::WordRight, Edit::WordRight]), ("hello big world".into(), 9));
        assert_eq!(run("hello world", 5, &[Edit::DeleteToStart]), (" world".into(), 0));
        assert_eq!(run("hello world", 5, &[Edit::DeleteToEnd]), ("hello".into(), 5));
        // 插入在游標處。
        let (mut t, mut c) = ("你世界".to_string(), 1);
        insert_at(&mut t, &mut c, "好");
        assert_eq!((t.as_str(), c), ("你好世界", 2));
    }

    #[test]
    fn input_window_keeps_caret_visible() {
        // 放得下：全部顯示，游標寬度照實算（中文兩格）。
        assert_eq!(input_window("你好", 1, 20), ("你好".into(), 2));
        // 放不下、游標在最後：顯示尾巴（跟以前一樣）。
        let (s, w) = input_window("abcdefghij", 10, 4);
        assert_eq!((s.as_str(), w), ("ghij", 4));
        // 游標在中間：游標前後都看得到。
        let (s, w) = input_window("abcdefghij", 5, 6);
        assert!(s.contains('e') && s.contains('f'), "{s}");
        assert!(w <= 6);
        // 換行顯示成 ⏎。
        assert_eq!(input_window("a\nb", 3, 10).0, "a⏎b");
    }
}
