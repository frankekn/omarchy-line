//! 聊天室分類：存在 daemon（categories.json），面板、網頁、TUI 看到的是同一份。
//!
//! 清單分區順序：★ 釘選 → 自己建的分類（依 daemon 給的順序）→ 群組 → 一對一 → 官方帳號。
//! 釘選的聊天室（state.json 列上的 `pinned`）放在釘選區，不管有沒有分類；
//! 官方帳號區只收沒分類、沒釘選的官方聊天室（列上的 `official`）。
//!
//! 分類名稱的順序是 state.json 頂層的 `categories`，聊天室屬於哪個分類是列上的 `category`。
//! 改分類走 daemon 的 `setCategory`（見 client::set_category）。
//!
//! TUI 自己的目錄（store::dir()，不分帳號）只剩：
//!   collapsed   一行一個收合起來的分區名稱
//! 舊版的 `categories`（一行一筆「mid<Tab>分類」）只在啟動時搬進 daemon，見 migrate。

use crate::client::CallError;
use crate::model::Chat;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

pub const PINNED: &str = "★ 釘選";
pub const GROUPS: &str = "群組";
pub const DIRECT: &str = "一對一";
pub const OFFICIAL: &str = "官方帳號";

/// daemon 不收的分類名稱（daemon/modules/categories.ts 的 RESERVED_CATEGORY_NAMES）：
/// LINE 的預設分類、TUI 的自動分區與釘選區，拿來當分類名稱清單上會有兩個同名的區。
const RESERVED: [&str; 9] = ["全部", "好友", "群組", "社群", "AI", "官方帳號", "一對一", "釘選", PINNED];

pub fn reserved(name: &str) -> bool {
    RESERVED.contains(&name.trim())
}

#[derive(Default)]
pub struct Categories {
    /// 分類名稱，daemon 的顯示順序。
    pub names: Vec<String>,
    pub collapsed: HashSet<String>,
    dir: PathBuf,
}

impl Categories {
    pub fn load(dir: &Path) -> Categories {
        let collapsed = std::fs::read_to_string(dir.join("collapsed"))
            .unwrap_or_default()
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(String::from)
            .collect();
        Categories { names: Vec::new(), collapsed, dir: dir.to_path_buf() }
    }

    fn save(&self) -> std::io::Result<()> {
        let mut collapsed: Vec<&str> = self.collapsed.iter().map(String::as_str).collect();
        collapsed.sort();
        crate::store::write_atomic(&self.dir.join("collapsed"), collapsed.iter().map(|c| format!("{c}\n")).collect::<String>().as_bytes())
    }

    pub fn toggle_collapsed(&mut self, section: &str) -> std::io::Result<()> {
        if !self.collapsed.remove(section) {
            self.collapsed.insert(section.to_string());
        }
        self.save()
    }

    pub fn expand(&mut self, section: &str) -> std::io::Result<()> {
        if self.collapsed.remove(section) { self.save() } else { Ok(()) }
    }

    /// 這個聊天室在哪一區，以及那一區的排序（數字小的在上面）。
    /// 列上的分類 daemon 還沒列在 `categories` 裡（推送比 state.json 先到）：先當沒分類，
    /// 不然不同的未知分類會在同一個排序上交錯，分區就不連續了。
    pub fn section(&self, chat: &Chat) -> (String, usize) {
        if chat.pinned {
            return (PINNED.into(), 0);
        }
        if let Some((rank, name)) = chat.category.as_deref().and_then(|c| self.names.iter().position(|n| n == c).map(|i| (i, c))) {
            return (name.to_string(), 1 + rank);
        }
        if chat.official {
            return (OFFICIAL.into(), usize::MAX);
        }
        // mid 開頭：u 是人（一對一），c 是群組，r 是舊式的多人聊天室。
        if chat.mid.starts_with('u') { (DIRECT.into(), usize::MAX - 1) } else { (GROUPS.into(), usize::MAX - 2) }
    }
}

/// 舊版 TUI 存的分類：（mid, 分類），依檔案順序。檔案不存在就是 None。
fn legacy_entries(dir: &Path) -> Option<Vec<(String, String)>> {
    let raw = std::fs::read_to_string(dir.join("categories")).ok()?;
    Some(
        raw.lines()
            .filter_map(|l| {
                let (mid, cat) = l.split_once('\t')?;
                let (mid, cat) = (mid.trim(), cat.trim());
                (!mid.is_empty() && !cat.is_empty() && !reserved(cat)).then(|| (mid.to_string(), cat.to_string()))
            })
            .collect(),
    )
}

/// 一次性搬家：舊的 `categories` 檔還在、而 daemon 還沒有任何分類，就逐筆 setCategory 送過去。
/// daemon 明確拒絕（Refused：舊版允許的保留名稱、超過上限）的那筆重試也不會成功，略過並計數；
/// 連不上或結果不明就停下來、留著檔案，下次啟動再來。其餘都處理完（失敗的只有被拒絕的）就刪檔。
/// daemon 已經有分類就不匯入，直接刪檔。回傳（搬了幾筆，略過幾筆）。
/// `daemon_count` 問 daemon 現有幾個分類，`set` 送一筆。
pub fn migrate(
    dir: &Path,
    daemon_count: impl FnOnce() -> Result<usize, String>,
    mut set: impl FnMut(&str, &str) -> Result<(), CallError>,
) -> Result<(usize, usize), String> {
    let Some(entries) = legacy_entries(dir) else { return Ok((0, 0)) };
    let remove = || std::fs::remove_file(dir.join("categories")).map_err(|e| format!("舊的分類檔刪不掉：{e}"));
    if daemon_count()? > 0 {
        remove()?;
        return Ok((0, 0));
    }
    let mut skipped = 0;
    for (mid, cat) in &entries {
        match set(mid, cat) {
            Ok(()) => {}
            Err(CallError::Refused(_)) => skipped += 1,
            Err(e) => return Err(format!("分類搬到 daemon 失敗：{e}")),
        }
    }
    remove()?;
    Ok((entries.len() - skipped, skipped))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("enil-cats-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn chat(mid: &str, pinned: bool, category: Option<&str>) -> Chat {
        Chat {
            mid: mid.into(),
            name: mid.into(),
            unread: 0,
            last_text: String::new(),
            last_from: String::new(),
            last_time: 0,
            avatar_path: None,
            hidden: false,
            muted: false,
            pinned,
            category: category.map(String::from),
            official: false,
        }
    }

    fn official(mid: &str, pinned: bool, category: Option<&str>) -> Chat {
        Chat { official: true, ..chat(mid, pinned, category) }
    }

    #[test]
    fn official_section_placement() {
        let dir = temp("official");
        let mut c = Categories::load(&dir);
        // 沒分類沒釘選：進官方帳號區，排在一對一之後。
        assert_eq!(c.section(&official("uO", false, None)).0, OFFICIAL);
        assert!(c.section(&official("uO", false, None)).1 > c.section(&chat("uA", false, None)).1);
        assert!(c.section(&chat("cG", false, None)).1 < c.section(&chat("uA", false, None)).1);
        // 釘選、分類優先。
        c.names = vec!["家人".into()];
        assert_eq!(c.section(&official("uO", true, None)), (PINNED.into(), 0));
        assert_eq!(c.section(&official("uO", true, Some("家人"))), (PINNED.into(), 0));
        assert_eq!(c.section(&official("uO", false, Some("家人"))), ("家人".into(), 1));
        // 分類還不在 categories 裡：先當沒分類，仍是官方帳號。
        assert_eq!(c.section(&official("uO", false, Some("新的"))).0, OFFICIAL);
        // 官方帳號區跟其他自動分區一樣可以收合。
        c.toggle_collapsed(OFFICIAL).unwrap();
        assert!(c.collapsed.contains(OFFICIAL));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sections_and_order() {
        let dir = temp("sections");
        let mut c = Categories::load(&dir);
        // 沒分類：依 mid 自動分；釘選的永遠最上面。
        assert_eq!(c.section(&chat("uA", false, None)).0, DIRECT);
        assert_eq!(c.section(&chat("cG", false, None)).0, GROUPS);
        assert_eq!(c.section(&chat("uA", true, None)), (PINNED.into(), 0));
        assert!(c.section(&chat("cG", false, None)).1 < c.section(&chat("uA", false, None)).1); // 群組在一對一上面

        // 順序照 daemon 給的。
        c.names = vec!["家人".into(), "工作".into()];
        assert_eq!(c.section(&chat("uB", false, Some("家人"))), ("家人".into(), 1));
        assert_eq!(c.section(&chat("cG", false, Some("工作"))), ("工作".into(), 2));
        assert!(c.section(&chat("cG", false, Some("工作"))).1 < c.section(&chat("uZ", false, None)).1);
        // 釘選的有分類也在釘選區。
        assert_eq!(c.section(&chat("uB", true, Some("家人"))), (PINNED.into(), 0));
        // 還不在 categories 裡的分類：先當沒分類。
        assert_eq!(c.section(&chat("uC", false, Some("新的"))).0, DIRECT);

        // 保留名稱照 daemon 的規則（含「AI」「好友」，前後空白不算）。
        for r in ["全部", "好友", "群組", "社群", "AI", "官方帳號", "一對一", "釘選", "★ 釘選", " 群組 "] {
            assert!(reserved(r), "{r}");
        }
        assert!(!reserved("工作"));

        // 收合狀態存檔讀回來一樣。
        c.toggle_collapsed("工作").unwrap();
        assert!(Categories::load(&dir).collapsed.contains("工作"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn migrates_once_and_deletes_only_after_every_set_worked() {
        let dir = temp("migrate");
        let file = dir.join("categories");

        // 沒有舊檔：什麼都不做，也不問 daemon。
        assert_eq!(migrate(&dir, || panic!("不該問"), |_, _| panic!("不該送")), Ok((0, 0)));

        // daemon 還沒有分類：照檔案順序逐筆送，全成功才刪檔。
        std::fs::write(&file, "uA\t家人\nbad line\ncG\t工作\nuB\t群組\nuC\t家人\n").unwrap();
        let mut sent = Vec::new();
        let done = migrate(&dir, || Ok(0), |m, c| {
            sent.push((m.to_string(), c.to_string()));
            Ok(())
        });
        assert_eq!(done, Ok((3, 0)));
        assert_eq!(sent, [("uA".into(), "家人".into()), ("cG".into(), "工作".into()), ("uC".into(), "家人".into())]);
        assert!(!file.exists());

        // 被 daemon 拒絕的（保留名稱、超過上限）略過並計數；只有拒絕就刪檔。
        std::fs::write(&file, "uA\t家人\ncG\t工作\n").unwrap();
        let done = migrate(&dir, || Ok(0), |_, c| if c == "家人" { Err(CallError::Refused("最多 10 個分類".into())) } else { Ok(()) });
        assert_eq!(done, Ok((1, 1)));
        assert!(!file.exists());

        // 結果不明（或連不上）：檔案留著，下次再來。
        std::fs::write(&file, "uA\t家人\ncG\t工作\n").unwrap();
        let mut n = 0;
        let failed = migrate(&dir, || Ok(0), |_, _| {
            n += 1;
            if n == 2 { Err(CallError::Unconfirmed("daemon 沒有回應就斷線了".into())) } else { Ok(()) }
        });
        assert!(failed.is_err());
        assert!(file.exists());

        // daemon 連不上：問不到就不動檔案。
        assert!(migrate(&dir, || Err("daemon 沒在跑".into()), |_, _| panic!("不該送")).is_err());
        assert!(file.exists());

        // daemon 已經有分類：不匯入，直接刪檔。
        assert_eq!(migrate(&dir, || Ok(2), |_, _| panic!("不該送")), Ok((0, 0)));
        assert!(!file.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
