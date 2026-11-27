//! TUI 自己的檔案：最近用過的貼圖、收合狀態（分類在 daemon，舊檔只在啟動時搬過去）。
//!
//! 放在 `$XDG_STATE_HOME/enil-tui/`，不放 daemon 的 `enil/`：那個目錄是 daemon 的
//! （檔案表在 docs/protocol.md，`media/` 會被清），daemon 之後新增同名檔就會撞。
//! 這份目錄不分帳號 —— 換帳號登入時收合狀態還是同一份。

use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

pub fn dir() -> PathBuf {
    crate::client::state_home().join("enil-tui")
}

/// 整檔換掉：先寫同目錄的暫存檔再改名，寫到一半當掉也不會留下半個檔案。
/// 目錄只給自己（0700），檔案 0600。
pub fn write_atomic(path: &Path, body: &[u8]) -> io::Result<()> {
    let parent = path.parent().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "沒有上層目錄"))?;
    fs::DirBuilder::new().recursive(true).mode(0o700).create(parent)?;
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = parent.join(format!(".{name}.tmp-{}", std::process::id()));
    let written = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)
        .and_then(|mut f| f.write_all(body).and_then(|()| f.sync_all()))
        .and_then(|()| fs::rename(&tmp, path));
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn atomic_write_replaces_whole_file_privately() {
        let dir = std::env::temp_dir().join(format!("enil-tui-store-{}", std::process::id())).join("nested");
        let path = dir.join("categories");
        write_atomic(&path, b"first\n").unwrap();
        write_atomic(&path, b"second\n").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "second\n");
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        // 暫存檔不會留下來。
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(dir.parent().unwrap()).unwrap();
    }
}
