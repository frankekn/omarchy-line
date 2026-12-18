# 開發藍圖（Roadmap）

[English](roadmap.md)

## 架構定位

`enil`（`daemon/`）是整個專案唯一的 Local-first LINE 連線、狀態與資料中樞。
Omarchy Quickshell 面板、網頁版、手機 PWA，以及 AI Agent（`daemon/enil-ctl.ts`、
`daemon/enil-mcp.ts`）都是連接同一個中樞的平等一等 Client。

由於 LINE 每次登入都會輪替 refresh token，且個人帳號在單一安裝上只適合維持
一個次要裝置 session，把協議處理、E2EE 解密、媒體持久化與全文索引集中做在
`enil`，能讓所有人機前端與 Agent 共享極快的本機讀取能力，同時避免重複登入、
互相踢線或誤搶已讀。

## 設計原則

- **Local-first 效能優先**：聊天列表、歷史查詢、跨對話搜尋、媒體存取與增量同步
  應優先由本機磁碟與索引直接回應。
- **帳號安全優先**：絕不使用帳號轉移、絕不偽造裝置識別；限制背景併發，只要
  LINE 回傳 `ABUSE_BLOCK`、`BANNED` 或 `EXCESSIVE_ACCESS` 便立即停止所有自動流量。
- **共用後端原語優先於純 GUI 功能**：資料留存、索引、同步機制與人機協作原語
  一律建置在 `enil` 層，讓 QML、Web、PWA 與 Agent 同時受惠。
- **預設對 Agent 安全**：讀取操作保持無副作用（`markRead: false`），任何寫入與
  發訊能力都必須受明確護欄約束。

---

## 架構重整（Architecture Reset）

工程重整獨立編號。進度代表這份原始碼的實作狀態，部署另行追蹤。

| 階段 | 範圍 | 狀態 |
|---|---|---|
| 0 | Web 自適應重連探測與恢復時間量測 | 已實作 |
| 1 | Web Sync Engine 與同步決策 | 已實作 |
| 2 | 登入工作階段管理與背景工作取消 | 已實作 |
| 3 | JSONL、SQLite、快取與事件回放的一致性 | 已實作 |
| 4 | Web 控制器、狀態推送與橋接回放 | 已實作 |
| 4.5 | 架構檢查、測試隔離與雙語文件配對 | 已實作 |
| 5 | 從 `Panel.qml` 拆出登入、訊息、貼圖、燈箱與共用元件，保留鍵盤與視窗行為 | 已實作 |

## 架構重整 2.0

保留每個帳號的獨立程序、JSONL 封存、SQLite 索引和現有客戶端協定。部署另行追蹤。

| 階段 | 範圍 | 狀態 |
|---|---|---|
| 0 | 刪除期間的帳號切換保護與競態回歸測試 | 已實作 |
| 1 | 統一管理指令發布結果的工作階段權限 | 已實作 |
| 2 | 訊息送達確認與拒絕處理 | 已實作 |
| 3 | 持久事件發布與回放缺口 | 已實作 |
| 4 | Web 歷史快取版本管理 | 已實作 |
| 5 | 系統化競態與故障測試 | 已實作 |

[中斷的刪除操作](https://github.com/frankekn/omarchy-line/pull/211) 需要按帳號補完清理。
搜尋與收回查詢已遵守儲存的刪除標記。恢復實體清理前，仍須區分刪除前的資料與後來的新訊息。

## 分期規劃

以下階段追蹤產品功能。

### Phase 1：媒體與檔案永久本地化 — 已完成

消除「訊息已收進來卻在 7 天後被當成過期」的斷層，讓所有 Client 都能長期讀取
已經收下的圖片、檔案、語音與影片。

- **本機優先判斷與過期繞過**：在訊息轉換、`download` 與 `preview` 指令中先檢查
  本機 `media/` 檔案，有檔即直接提供，僅在「本機無檔且超過
  `FILE_EXPIRE_TIMESTAMP`」時才回報過期（已收回訊息仍維持 `unsent`）。
- **背景歸檔佇列**在收訊及開窗預熱時自動下載 `IMAGE` 原圖、`FILE`、`AUDIO` 與 `VIDEO`，
  限制同時下載數並避免重複下載。預設只下載已知大小大於零且不超過 50 MiB 的影片。
  設定 `ENIL_MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_MB=0` 或 `ENIL_MEDIA_AUTO_DOWNLOAD=all` 可取消大小限制。
  LINE 限制帳號時，佇列會立即停止。
- **可設定的永久保留策略**：以 `ENIL_MEDIA_MAX_AGE_DAYS`（預設 `0`，永久保留）
  與 `ENIL_MEDIA_MAX_MB`（預設 `0`，不限容量）取代寫死的 14 天／500 MB 清理，
  `media/public-images/` 與 `media/avatars/` 維持原有上限。

### Phase 2：SQLite + FTS5 索引與高速查詢層 — 已完成

保留 JSONL（`messages/<myMid>/<chatMid>.jsonl`）作為 append-only 原始歸檔，
並引入可重建的 WAL 模式 SQLite + FTS5 索引（使用 Deno 內建 `node:sqlite`）作為
高速查詢引擎。

- 索引對話摘要、解密後訊息明文、發訊者、時間戳、內容類型、本機媒體路徑與狀態、
  表情回應與收回前原文。
- 歷史頁抓回的 Letter Sealing 加密訊息一經解密即寫入索引，不再出現搜不到的缺口。
- 對 Web、PWA、QML 與 Agent 提供毫秒級跨對話搜尋與條件篩選（`chat`、`from`、
  `contentType`、`since`、`until`、`unread`），大幅降低 Agent context token 消耗。

### Phase 3：持久化事件日誌與統一多 Client 增量同步 — 已完成

以持久化單調遞增的 `seq` 事件流與進程內事件匯流排，取代整份重寫 `state.json`、
僅 200 筆的 `events.json` ring，以及每個 WebSocket 分開開 unix socket 的模式。

- 將單調遞增 `seq` 寫入 SQLite，daemon 重啟或事件突發超過 200 筆後，Client
  醒來或重連仍可用 `sinceSeq` 精準補齊，不必重拉全量狀態。
- 統一推送新訊息、已讀、表情、收回、編輯、媒體就緒、聊天室偏好與草稿更新事件。
- 內嵌 Web bridge 直接訂閱 daemon 進程內事件匯流排，消除輪詢與多餘 socket 連線。

### Phase 4：Agent 一等 Client 與人機協作層 — 已完成

讓 Agent 從單次查詢工具升級為可被動訂閱事件、能與人類安全協作的一等 Client。

- **事件驅動與檔案補遺**：在 `enil-ctl` 與 `enil-mcp` 補齊 `events`、`watch`
  （NDJSON 串流、支援 `--mention-only` 與僅限本機迴路的 `--webhook` 觸發）、
  `get_events` 與 `get_recalled`。
- **人機共享草稿與建議草稿佇列**：在 daemon 層建立 `drafts.json`（權限 `0600`）
  與 `draftsList`／`draftSet`／`draftClear`／`draftSuggest`／`draftDismiss`／
  `draftApprove` 指令，並於 MCP 提供 `list_drafts` 與 `suggest_draft`。
- **細粒度 Agent 護欄**：在 `ENIL_LOCK_PROFILE` 與 `ENIL_READONLY=1` 之上，補上
  `ENIL_ALLOW_CHATS`、`ENIL_AGENT_DRAFT_ONLY=1` 與 `ENIL_AGENT_RATE_LIMIT`。
- **選配後端行為控制**：在 daemon 層提供 `ENIL_READ_RECEIPT_MODE`
  （`default`／`manual`／`off`）統一已讀時機，並提供保留收回原文的 opt-in
  `recalled` 查詢介面。
