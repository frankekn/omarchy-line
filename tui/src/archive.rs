//! 搜尋訊息：daemon 的 `search` 指令（docs/protocol.md 的 Search 一節）。
//!
//! daemon 只找它存著的訊息（它跑著的時候收到的、面板開過的歷史），而且只比對純文字訊息，
//! 整段關鍵字當一個子字串、不分大小寫。這裡只負責把回覆變成畫面要的形狀。

use serde_json::Value;

#[derive(Clone, Debug)]
pub struct Hit {
    pub chat: String,
    pub from_name: String,
    /// 關鍵字附近的一段（daemon 切好的，約 120 個 UTF-16 單位，換行已壓平）。
    pub text: String,
    pub time: i64,
}

/// 一次搜尋的結果。
#[derive(Clone, Debug, Default)]
pub struct Found {
    /// 新到舊。
    pub hits: Vec<Hit>,
    /// 超過 daemon 的時間預算，只掃了一部分。
    pub partial: bool,
    /// 還有更舊的符合（這裡不翻頁，只說一聲）。
    pub more: bool,
}

pub fn parse(v: &Value) -> Found {
    let hits = v
        .get("results")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .map(|h| {
                    let chat = s(h, "chat");
                    // fromName 可能沒有：退回 mid。
                    let from_name = Some(s(h, "fromName")).filter(|n| !n.is_empty()).unwrap_or_else(|| s(h, "from"));
                    Hit { chat, from_name, text: s(h, "snippet"), time: h.get("time").and_then(Value::as_i64).unwrap_or(0) }
                })
                .collect()
        })
        .unwrap_or_default();
    let flag = |k: &str| v.get(k).and_then(Value::as_bool) == Some(true);
    Found { hits, partial: flag("partial"), more: flag("more") }
}

fn s(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_results() {
        let found = parse(&json!({
            "results": [
                {"chat":"cA","id":"2","time":200,"from":"u1","fromName":"Alice","snippet":"明天開會 記得帶筆電","match":[0,2]},
                {"chat":"cB","id":"1","time":100,"from":"u2","snippet":"MEETING moved","match":[0,7]}
            ],
            "partial": true, "more": false, "scanned": 3
        }));
        assert_eq!(found.hits.len(), 2);
        assert_eq!((found.hits[0].chat.as_str(), found.hits[0].from_name.as_str()), ("cA", "Alice"));
        assert_eq!(found.hits[0].text, "明天開會 記得帶筆電");
        // 沒有 fromName：用 mid。
        assert_eq!(found.hits[1].from_name, "u2");
        assert!(found.partial && !found.more);
        assert!(parse(&json!(null)).hits.is_empty());
    }
}
