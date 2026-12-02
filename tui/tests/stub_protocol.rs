//! TUI 的 client 對著 daemon/stub.py 跑一遍：daemon 的協定改了，這裡會先紅。
//! 不連 LINE；stub 的資料是假的，state 目錄是這個測試自己的暫存目錄。

use enil_tui::client::{self, CallError};
use enil_tui::model;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::mpsc;
use std::time::{Duration, Instant};

struct Stub {
    child: Child,
    dir: PathBuf,
}

impl Drop for Stub {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn wait_for(what: &str, mut ok: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while !ok() {
        assert!(Instant::now() < deadline, "等不到：{what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn set_state_home(dir: &Path) {
    // 這個測試檔只有一個測試函式，改環境變數時沒有別的執行緒在讀。
    unsafe { std::env::set_var("XDG_STATE_HOME", dir) };
}

fn short_test_dir(tag: &str) -> PathBuf {
    // unix socket 路徑上限 108 bytes：優先用 XDG_RUNTIME_DIR 下的短目錄。
    let base = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(std::env::temp_dir);
    base.join(format!("enil-tui-it-{}-{tag}", std::process::id()))
}

fn start_stub(fixture: &str) -> Stub {
    let dir = short_test_dir("main");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../daemon/stub.py");
    let child = Command::new("python3").arg(script).args(["--fixture", fixture]).env("XDG_STATE_HOME", &dir).spawn().expect("python3 跑不起來");
    set_state_home(&dir);
    let stub = Stub { child, dir };
    wait_for("stub 的 socket", || client::request(json!({ "cmd": "ping" })).is_ok());
    wait_for("stub 寫出 state.json", || client::read_state().is_ok_and(|s| s.pointer("/me/mid").is_some()));
    stub
}

fn chat_row(mid: &str) -> Value {
    let state = client::read_state().unwrap();
    let rows = state.get("chats").and_then(Value::as_array).cloned().unwrap_or_default();
    rows.into_iter().find(|c| c.get("mid").and_then(Value::as_str) == Some(mid)).unwrap_or(Value::Null)
}

/// 等推送帶來某個 kind 的事件，而且它的 key 欄位是 want。中間的其他推送跳過。
fn wait_event(rx: &mpsc::Receiver<Value>, kind: &str, key: &str, want: &str) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let frame = rx.recv_timeout(deadline.saturating_duration_since(Instant::now())).unwrap_or_else(|_| panic!("推送沒有帶來 {kind} 事件"));
        let Some(ev) = frame.get("event") else { continue };
        if ev.get("kind").and_then(Value::as_str) == Some(kind) && ev.get(key).and_then(Value::as_str) == Some(want) {
            return;
        }
    }
}

#[test]
fn client_speaks_the_daemon_protocol() {
    let stub = start_stub("default");
    let state = client::read_state().unwrap();
    let me = state.pointer("/me/mid").and_then(Value::as_str).unwrap().to_string();
    let chats = model::parse_chats(state.get("chats").unwrap());
    let chat = chats.iter().find(|c| c.mid.starts_with('u')).expect("stub 沒有一對一的聊天室").mid.clone();

    // subscribe：送出的訊息會從推送帶著同一個 requestId 回來。
    let (tx, rx) = mpsc::channel::<Value>();
    std::thread::spawn(move || {
        let _ = client::subscribe(|| {}, |frame| {
            let _ = tx.send(frame);
        });
    });
    std::thread::sleep(Duration::from_millis(300));

    let rid = client::new_request_id();
    assert_ne!(rid, client::new_request_id(), "每次送出的 requestId 都要不一樣");
    client::send(&chat, "協定測試", json!([]), &rid).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    let echoed = loop {
        let frame = rx.recv_timeout(deadline.saturating_duration_since(Instant::now())).expect("推送沒有帶回送出的訊息");
        let Some(ev) = frame.get("event") else { continue };
        if ev.get("kind").and_then(Value::as_str) == Some("message") {
            let msg = model::parse_msgs(&Value::Array(vec![ev["message"].clone()]), &me).pop().unwrap();
            if msg.request_id.as_deref() == Some(rid.as_str()) {
                break msg;
            }
        }
    };
    assert!(echoed.mine);
    assert_eq!(echoed.text, "協定測試");

    // history 也帶回 requestId（斷線後靠它確認送到了沒）。
    let page = model::parse_msgs(&client::history(&chat, 30, None, false).unwrap(), &me);
    assert!(page.iter().any(|m| m.request_id.as_deref() == Some(rid.as_str())));

    // daemon 拒絕的就是 Refused：可以安全重送。
    let refused = client::send("unope-not-a-chat", "x", json!([]), &client::new_request_id());
    assert!(matches!(refused, Err(CallError::Refused(_))), "{refused:?}");

    // 釘選走 daemon 的 pin：state.json 的列帶 pinned，面板、網頁、TUI 同一份。
    client::set_pinned(&chat, true).unwrap();
    wait_for("state.json 的 pinned", || chat_row(&chat).get("pinned") == Some(&Value::Bool(true)));
    assert!(model::parse_chats(&Value::Array(vec![chat_row(&chat)]))[0].pinned);
    client::set_pinned(&chat, false).unwrap();
    wait_for("取消 pinned", || chat_row(&chat).get("pinned").is_none());

    // 分類走 daemon 的 setCategory（沒有就建立）：state.json 頂層的 categories 是名稱的順序，
    // 列上的 category 是它屬於哪個分類；一個分類都沒有時兩個欄位都不存在。
    let state = client::read_state().unwrap();
    assert!(state.get("categories").is_none(), "一開始不該有分類");
    assert_eq!(model::parse_chats(&Value::Array(vec![chat_row(&chat)]))[0].category, None);
    client::set_category(&chat, Some("工作")).unwrap();
    wait_for("state.json 的 category", || chat_row(&chat).get("category") == Some(&json!("工作")));
    let state = client::read_state().unwrap();
    assert_eq!(model::parse_categories(state.get("categories").unwrap_or(&Value::Null)), ["工作"]);
    assert_eq!(model::parse_chats(&Value::Array(vec![chat_row(&chat)]))[0].category.as_deref(), Some("工作"));
    let listed = client::categories().unwrap();
    assert_eq!(listed.pointer("/categories/0/name"), Some(&json!("工作")));
    assert_eq!(listed.pointer("/categories/0/chats/0"), Some(&json!(chat)));
    // 再開一個分類：順序是建立的順序；同一個分類再送一次沒事。
    let other = chats.iter().find(|c| c.mid != chat).expect("stub 只有一個聊天室").mid.clone();
    client::set_category(&other, Some("家人")).unwrap();
    client::set_category(&other, Some("家人")).unwrap();
    wait_for("第二個分類", || {
        model::parse_categories(client::read_state().unwrap().get("categories").unwrap_or(&Value::Null)) == ["工作", "家人"]
    });
    // 保留名稱 daemon 擋掉：確定沒做（Refused 的錯誤字串原樣顯示）。
    let reserved = client::set_category(&chat, Some("群組")).unwrap_err();
    assert!(reserved.contains("保留"), "{reserved}");
    assert_eq!(chat_row(&chat).get("category"), Some(&json!("工作")));
    // 不帶分類 = 不分類；分類留著（空的）直到刪除。
    client::set_category(&chat, None).unwrap();
    wait_for("取消 category", || chat_row(&chat).get("category").is_none());
    let state = client::read_state().unwrap();
    assert_eq!(model::parse_categories(state.get("categories").unwrap_or(&Value::Null)), ["工作", "家人"]);
    client::set_category(&other, None).unwrap();
    for name in ["工作", "家人"] {
        client::request(json!({ "cmd": "deleteCategory", "name": name })).unwrap();
    }
    wait_for("分類都刪了", || client::read_state().is_ok_and(|s| s.get("categories").is_none()));

    // lastFrom 是顯示名稱（自己是「我」），不是 mid。
    assert_eq!(chat_row(&chat).get("lastFrom").and_then(Value::as_str), Some("我"));

    // 手動同步：{ chats, link, at }，chats 是抓到的聊天室數。
    let synced = client::sync().unwrap();
    let rows = client::read_state().unwrap().get("chats").and_then(Value::as_array).map_or(0, Vec::len);
    assert_eq!(synced.get("chats").and_then(Value::as_u64), Some(rows as u64));
    assert!(matches!(synced.get("link").and_then(Value::as_str), Some("up" | "down")), "{synced}");
    assert!(synced.get("at").and_then(Value::as_i64).is_some_and(|t| t > 0), "{synced}");

    // 相簿：清單 → 一本的照片 → 一張的本機檔案。
    let group = "cstub-family";
    let (albums, more) = model::parse_albums(&client::albums_list(group, false, None).unwrap());
    assert!(!albums.is_empty(), "stub 的家庭群組應該有相簿");
    assert_eq!(more, None);
    assert_eq!(model::parse_albums(&client::albums_list(group, true, None).unwrap()).0, albums);
    let (photos, _) = model::parse_album_photos(&client::album_photos(group, &albums[0].id, None).unwrap());
    let photo = photos.first().expect("相簿裡沒有照片");
    let got = client::album_photo(group, &albums[0].id, &photo.oid, &photo.sid).unwrap();
    assert!(Path::new(got["path"].as_str().unwrap()).is_file(), "{got}");
    // 不合法的相簿 id：daemon 拒絕，錯誤字串原樣給畫面。
    assert!(client::album_photos(group, "../x", None).is_err());

    // 本機刪除一則：history 不再有它，推送帶一個 deleteMessage 事件。
    let page = model::parse_msgs(&client::history(group, 50, None, false).unwrap(), &me);
    let target = page.first().expect("家庭群組沒有訊息").id.clone();
    assert!(client::delete_message(group, "../bad").is_err());
    client::delete_message(group, &target).unwrap();
    let after = model::parse_msgs(&client::history(group, 50, None, false).unwrap(), &me);
    assert!(!after.iter().any(|m| m.id == target));
    wait_event(&rx, "deleteMessage", "messageId", &target);

    // 本機刪除整個聊天室：推送帶 deleteChat 事件，state.json 的清單拿掉它。
    client::delete_chat(group).unwrap();
    wait_event(&rx, "deleteChat", "chat", group);
    wait_for("state.json 拿掉刪掉的聊天室", || chat_row(group).is_null());

    // 登出：state.json 沒有自己的 mid、不是 ok；之後要登入的指令 daemon 原樣拒絕。
    client::logout().unwrap();
    wait_for("登出後的 state.json", || {
        client::read_state().is_ok_and(|s| s.pointer("/me/mid").is_none() && s.pointer("/login/status").and_then(Value::as_str) != Some("ok"))
    });
    assert_eq!(client::sync().unwrap_err(), "尚未登入");

    drop(stub);

    // official fixture：官方帳號的列帶 official，其餘不帶；解析後沿用 model::Chat 的 official。
    let stub = start_stub("official");
    let rows = client::read_state().unwrap();
    let rows = rows.get("chats").and_then(Value::as_array).cloned().unwrap_or_default();
    assert!(rows.iter().any(|r| r.get("official") == Some(&Value::Bool(true))), "official fixture 沒有官方聊天室");
    assert!(rows.iter().all(|r| r.get("official").is_none() || r.get("official") == Some(&Value::Bool(true))), "official 只會是 true 或不存在");
    let chats = model::parse_chats(&Value::Array(rows));
    assert!(chats.iter().any(|c| c.official && c.mid.starts_with('u')));
    assert!(chats.iter().any(|c| !c.official));
    drop(stub);

    // 請求寫出去之後才斷線：結果不明，不能當成失敗讓人重送。
    let dir = short_test_dir("drop");
    std::fs::create_dir_all(dir.join("enil")).unwrap();
    let listener = UnixListener::bind(dir.join("enil/sock")).unwrap();
    set_state_home(&dir);
    std::thread::spawn(move || {
        if let Ok((conn, _)) = listener.accept() {
            let mut line = String::new();
            let _ = BufReader::new(&conn).read_line(&mut line);
        }
    });
    let lost = client::send("ufoo", "x", json!([]), "r1");
    assert!(matches!(lost, Err(CallError::Unconfirmed(_))), "{lost:?}");
    std::fs::remove_dir_all(&dir).unwrap();

    // 連不上 daemon：確定沒送出去。
    let refused = client::send("ufoo", "x", json!([]), "r2");
    assert!(matches!(refused, Err(CallError::Refused(_))), "{refused:?}");
}
