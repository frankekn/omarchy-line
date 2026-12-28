# 架構

[English](architecture.md)

omarchy-line 分成兩半，各自是獨立的 process。這一頁說明兩半怎麼分工，以及睡眠或
斷網之後怎麼恢復。檔案格式與 socket 指令的細節在 [protocol.zh-TW.md](protocol.zh-TW.md)。

## 兩半

- **外掛**是 Omarchy shell 的 QML bar widget：`Panel.qml`、`LinePanel.qml`、
  `LineWindow.qml`、`DraftWriter.qml`、`manifest.json`，以及 `EventLog.js`、
  `PanelKit.js`、`DraftStore.js`、`DraftController.js`、`Strings.js` 這幾個
  `.pragma library` 檔。它從不直接跟 LINE 溝通，只讀本機的 JSON 檔，並連一個本機
  unix socket。`EventLog.js` 合併事件與訊息，`PanelKit.js` 放純 UI 輔助函式，
  `DraftStore.js` 管草稿，`DraftController.js` 負責不確定送出的持久對帳，
  `Strings.js` 放兩種語言的介面文字。`Panel.qml` 負責狀態機、socket 與
  `FileView` 的接線，也管理草稿與焦點。切換視窗時，`LinePanel` 和 `LineWindow`
  共用同一棵內容樹，保留輸入框和捲動位置。`qml/` 包含 `LoginPane`、
  `MessageDelegate`、`StickerPicker`、`StickerCell`、`Lightbox`，以及大頭貼、
  圖片和滾輪共用元件。面板會把自己明確傳給各元件。訊息列透過固定的列鍵，
  從 `RowModel` 取得最新訊息。
- **daemon**（`enil`）是真正登入 LINE 的那一半。它是 Deno 程式：
  `daemon/daemon.ts` 是組裝根，`daemon/modules/` 放應用程式與領域模組（含純組態與
  服務組裝 `config.ts` / `services.ts`、正規化儲存基礎 `jsonl.ts` / `sqlite.ts`、
  `media-rules.ts`、`media-backfill.ts`、`history.ts`、`mediacommands.ts`、集中
  錯誤分類與文字輔助的 `text.ts` 與拆分的 `*commands.ts` socket 指令處理
  模組）；根目錄的 leaf 模組提供共用基礎設施、結構化線纜錯誤碼
  （`wire-errors.ts`）、Agent 工具函式庫（`ctl-core.ts`）與遠端 proxy
  （`proxy.ts`、`proxy-config.ts`、`proxy-media.ts`、`proxy-mirror.ts`、
  `proxy-commands.ts`）；而 `daemon/web/` 是自成一體的 Web adapter（`server.ts`、
  `assets.ts`、`https.ts`、`bridge.ts`、`state-feed.ts`、`event-replay.ts`、
  `files.ts`、`media-sniff.ts`、
  `transcode.ts`、`uploads.ts`、`push.ts`、`push-store.ts`、`push-watchers.ts`、
  `auth.ts`、`tailscale.ts`、`cloudflare-access.ts`、`mcp.ts`、`tls.ts`、`notices.ts`、`http.ts`、`shared.ts`，
  以及包含 `message-node.js` 與 `view-messages.js` 的 `public/js/*`）。
- **TUI**（`enil-tui`，位於 `tui/src/`）透過同一個 unix socket 與 `state.json`
  契約運作（`lib.rs` 匯出 `client` 與 `model`，搭配 `main.rs`、
  `app/{mod,sidebar,chat,composer,updates}.rs`、`keymap.rs`、`mouse.rs`
  及 `ui/{mod,sidebar,chat,composer,overlays}.rs`）。依賴方向一律寫成「importer →
  dependency」，不使用目錄上下來描述。
  `daemon/bridge-contract.ts` 放 daemon in-process bus 與 Web adapter 之間、沒有依賴的
  bridge 契約，也放共用的指令 admission policy。LINE 的 refresh token 每次登入都會換，
  所以同一時間只能有一個 process 持有 session。daemon 啟動時會對
  `~/.local/state/enil/lock` 透過 Deno 的
  `FsFile.tryLock` 取得 advisory lock，同一個 state 目錄上的第二個 daemon 會直接
  結束，不會共用 session。這不需要 `flock` 指令。

`enil` 這個名字就是把「LINE」倒過來拼。

daemon 透過 [linejs](https://github.com/evex-dev/linejs) 跟 LINE 溝通，linejs 以
git submodule 的方式放在本專案裡。[vendoring.zh-TW.md](vendoring.zh-TW.md) 說明這個
fork。

## 模組依賴邊界

箭頭表示部分正式程式的匯入方向。`daemon.ts` 負責組裝兩端。Socket 和 Web 介面共用
兩個無依賴模組，處理指令准入、通訊型別與錯誤。瀏覽器程式有自己的模組依賴圖。

```mermaid
flowchart LR
  root[daemon.ts] --> socket[modules/socket.ts]
  root --> server[web/server.ts]
  server --> bridge[web/bridge.ts]
  socket --> contract[bridge-contract.ts]
  bridge --> contract
  socket --> errors[wire-errors.ts]
  bridge --> errors
  bridge --> feed[web/state-feed.ts]
  bridge --> replay[web/event-replay.ts]
  replay --> contract
  services[modules/services.ts] --> store[modules/store.ts]
  services --> index[modules/index.ts]
  index --> lifecycle[modules/index-lifecycle.ts]
```

修改這些邊界後，在 `daemon/` 執行 `deno task lint:architecture`。
需要實際執行的故障案例見[開發文件](development.zh-TW.md)。

## 兩半怎麼溝通

daemon 在 `~/.local/state/enil/`（或 `$XDG_STATE_HOME/enil/`）保存四項 state artifact，
面板讀取其中相關的檔案與 socket：

- `state.json` 存登入狀態、聊天列表和未讀數。daemon 每 30 秒檢查是否有尚未發布的清單或
  更新狀態變化，閒置時每 90 秒寫一次完整快照。即使剛更新過聊天清單，Web bridge 也會轉送
  每次新的 `heartbeatSeq`。
- 歷史訊息快取未命中時，daemon 優先從 SQLite 分頁或查詢單則訊息。`history_rows` 保存
  合併後的訊息及十進位排序鍵，`history_sources` 保存來源檔案的大小、時間戳記與 inode。
  JSONL 追加成功後，同一批分頁資料與檔案進度在同一筆 SQLite 交易內更新，搜尋仍即時可見。
  舊搜尋索引會在下次帳號掃描時補建分頁。預期外的檔案異動會觸發該聊天室完整重讀。
  掃描會跳過仍有待寫入資料的聊天室，避免舊資料蓋掉剛收到的收回標記。每個帳號最多快取
  兩頁 SQLite 查詢結果，每頁最多 100 筆、131,072 個 UTF-16 碼元。索引寫入時清除此快取。
- JSONL 仍是復原來源。尚有待寫入訊息、索引失效、編號格式不支援或本機隱藏規則需要補足頁面時，
  程式可回退至檔案，超過 64 KiB 的檔案分段讀取，依序套用編輯、收回及刪除。
  每個 store 最多保留 64 間聊天室，每間最多索引 8,000 筆有序訊息。
  快取以有效紀錄序列化後的大小加上每筆 96 位元組估算，預算 24 MiB。超額時先釋放最久未用的
  閒置聊天室。待寫入或壓縮中的資料可暫時超出預算。單間超額時，處理完成後就釋放該間索引。
- `events.json` 是最新 200 筆即時事件的環狀緩衝：新訊息、已讀、表情回應、收回、
  編輯。
- `eventlog.db` 是持久的 SQLite 事件記錄。daemon 會從它恢復事件序號與最近的事件
  環；JSON 環仍是 QML 面板、獨立 Web server 和遠端 proxy 使用的檔案回補投影。
  內嵌 Web bus 則可以用 stream cursor 從 SQLite 回補。
- `sock` 是 unix socket。面板每行送一個 JSON 請求，每行收一個 JSON 回應。面板連著
  的時候，daemon 也會把每一筆新事件直接推過 socket，所以新訊息一秒內就會出現。
  socket 斷掉之後，面板靠 `events.json` 補齊。

`captureSession()` 把指令綁定到當時的 client 和世代。只有這兩者仍有效時，`commit` 才執行
同步發布。每次等待後須在下一次發布前重新確認。已送出的訊息即使登出也保留結果，但不能
在新帳號恢復聊天室或核准草稿。查詢也會在取得名稱前再次檢查。自動工作還須保留原本的取消訊號。

`eventlog-clear.ts` 在切換帳號時保護事件回放。清除前先建立空白的
`eventlog.db.clear-pending` 標記檔，清除交易使用 SQLite 的 `FULL` 同步模式。
移除標記並同步目錄後，才接受新事件。若失敗，下次存取時重試。即使上次磁碟故障使標記和
資料庫都無法寫入，重啟後的新 QR 登入也會在儲存憑證前再次確認已清除舊事件。啟動時若讀不到
序號，仍可即時傳遞事件。資料庫恢復後，daemon 從原本持久化的序號往後保留缺口，再繼續寫入。

`index-lifecycle.ts` 依帳號和聊天室追蹤待寫資料與修復進度。搜尋索引的交易回滾時，
不會推進檔案進度。JSONL 追加失敗會使記憶體快取失效，搜尋也會暫時隱藏受影響的資料，
直到重新核對完成。記憶體只保留必要的收回與刪除標記，等下次追加或明確要求寫入時重試。
其他寫入失敗的訊息需要重新取得。讀取中斷時，下次仍會再讀取檔案。

主程序共用 Web gateway 和瀏覽器推播服務。各帳號的 LINE 連線、金鑰、限制狀態、事件序號、
媒體與訊息快取仍各自使用獨立程序與狀態目錄。合併程序需要先隔離所有模組層級快取，也會
擴大程序崩潰時的影響範圍。變更這些邊界前，先比較各帳號的 `[resources]` 取樣與快取未命中次數。

`state.json` 的 `updatedAt` 超過 3 分鐘沒動，面板就顯示 `DAEMON 離線`。遠端代理模式則
顯示 `遠端主機離線` 和**重試**按鈕。

網頁版（[web.zh-TW.md](web.zh-TW.md)）是 daemon 的另一個 client，不是第三個
session 擁有者。有設 `ENIL_WEB_ADDR` 時，daemon 會同時提供 `daemon/web/`。
default profile 使用 in-process bridge bus；獨立 server 和 named child profile 則使用
各自 profile 的 unix socket。兩條路共用指令、回應、session 擷取時機與 queue admission
契約。v2 事件游標使用 SQLite 事件紀錄。內嵌模式直接讀取，socket bridge 另開短期連線，
向該帳號的 daemon 發出 `events` 查詢，原連線保留即時推送。事件有缺口時重新載入歷史。
舊版仍使用 `events.json`。daemon 原子寫入 `state.json` 後，內嵌模式會立刻通知共用的 feed；
獨立 server 則每 500 毫秒輪詢外部檔案變動。中間的快照可能略過。協商 state-delta
子協定的網頁，對大型聊天清單會在 patch 較小時使用帶版本的聊天列差異；舊版網頁
仍收到完整快照。每條連線先收到完整快照，patch 沒有對應基礎時重新連線。bridge
會在轉送前套用 Web 自己的 allowlist、上傳 ownership 和剪貼簿限制。
`bridge.ts` 管理連線、指令准入與上傳檔案的歸屬。`state-feed.ts` 讓訂閱者共用快照讀取結果，
追蹤增量更新的基準版本，並在回放前重新確認帳號。`event-replay.ts` 解析客戶端提供的游標，
先驗證回傳的事件序號再建立資料幀。回放資料無效時，客戶端會重新同步。

每個網頁的連線和控制器共用一個 `sync-engine.js` 實例。它追蹤每條連線的首份快照、
驗證事件游標，並決定恢復連線後要重新查詢哪些資料。游標確認一致時，歷史與草稿最長可沿用
30 秒。中斷的群組成員查詢可以單獨補載。`connection.js` 管理計時器、探測與等待回覆的指令。
控制器執行同步決策，並在沿用草稿前檢查本機是否還有待同步的編輯。

`draft-sync.js` 管理待寫入的草稿、辨認自己送出的更新，並核對共用草稿。計時器到期、
分頁隱藏與重連都使用相同的寫入流程。若建議清單延遲送達，會依序套用期間收到的即時變更。
`controller-composer.js` 負責編輯器、提及與建議操作。`preview-loader.js` 負責預覽請求、
快取失效與重試。它會忽略聊天室關閉前發出的舊請求回覆，並保留待重新下載的預覽，直到連線就緒。

bridge 最多同時接受 32 條 WebSocket，拒絕 daemon 主機的剪貼簿指令，`sendFile`
也只接受網頁上傳的路徑。每個瀏覽器把自己的草稿和未確認傳送存在 local storage。
網頁用 key 對齊聊天列和訊息列，更新時保留沒有變動的 DOM 節點。
web server 會檢查 `Host` 是否符合 `ENIL_WEB_ADDR`，並拒絕 `Sec-Fetch-Site` 標為
`cross-site` 或 `same-site` 的瀏覽器登入；HTTP 的限制見
[web.zh-TW.md](web.zh-TW.md#已知限制)。檔案描述符耗盡
導致 web listener 停止時會重試，daemon socket 接受連線失敗時也會重試；描述符釋出後
服務可以恢復。

## 聊天列表分區

daemon 持有共用的聊天室偏好資料（`pinned`、`muted` 與 `categories.json`），各互動
端則依各自版面需求刻意採用不同的分區順序：

- **QML 面板**：分類 → 未分類 → 官方帳號（忽略 `pinned`，在精簡下拉選單中由分類
  負責頂部固定順序）。
- **網頁版**：釘選 → 分類 → 未分類 → 官方帳號。
- **TUI（`enil-tui`）**：釘選 → 分類 → 群組 → 私訊 → 官方帳號。

## 讓 daemon 一直在跑

systemd user unit `daemon/enil.service` 設了 `Restart=always`，所以不管 daemon 怎麼
結束，5 秒後都會再起來。面板離線時也每 15 秒檢查一次，但會等 `state.json` 重讀完成，
結果仍離線才要求恢復。state 目錄稍晚出現時，不必重啟正常的 daemon。systemd unit
設有 `LimitNOFILE=8192`；macOS launchd plist 要求 `NumberOfFiles` 的軟、硬限制
都為 8192。

`DaemonSupervisor.qml` 是所有面板與螢幕共用的 singleton。它合併恢復要求，自動路徑
冷卻 45 秒，手動路徑防連點 3 秒。先送本機 socket `ping`，收到對應回覆就取消恢復，
包括舊 daemon 不認得 `ping` 時的拒絕回覆；這不會向 LINE 發出請求。探測失敗才查
systemd：inactive 或 failed 的 unit 用 `start`，不用 `restart`。同一個 active PID
必須連續至少 10 秒無法回覆，才執行一次 `restart`。PID 換了，或 systemd 正在轉換
狀態，就重新計算寬限。查詢失敗不會授權任何服務操作，每次恢復最多操作一次。

面板開著時，自己的 socket 仍每 1.5 秒重連一次，七次失敗後要求共用恢復。關掉其中一個
面板不會取消其他面板的恢復，也不會取得另一份獨立冷卻。

`daemon/enil-run.sh` 是 unit 的 `ExecStart`。它依序做這些事：

1. 用 `git submodule status` 檢查 linejs submodule。submodule 從沒 checkout 過，或
   checkout 在這份 checkout 釘住的 commit 以外，腳本就印出能修好它的兩行
   `git submodule` 指令，並以結束碼 78 結束。不是 git checkout 的話，改成檢查
   `daemon/vendor/linejs` 裡有沒有檔案，空的就以結束碼 78 結束。
2. `enil.rev` 符合來源指紋及執行檔雜湊時，才執行編譯好的 `enil`。來源指紋涵蓋
   `daemon/` 下的檔名與內容，包括模組、vendored 原始碼、設定與 lockfile。戳記缺少、
   格式過舊、比對失敗或計算失敗時，都改跑原始碼。
3. 否則先在 `PATH` 上找 `deno`，再找 `~/.deno/bin/deno`。user unit 拿到的是 systemd
   的 `PATH`，不是你登入 shell 的 `PATH`，所以第二個位置是給 Deno 官方安裝程式裝的
   版本用的。兩個都找不到就以結束碼 127 結束。
4. 用 `deno run` 和 `daemon/enil-flags.sh` 裡的權限執行 `daemon.ts`。

啟動失敗不會讓 unit 停下來。`Restart=always` 每 5 秒會再啟動一次，所以在你修好原因
之前，journal 會一直重複同一段訊息。這些檢查是為了避免另一種結果：在一個指向
`vendor/` 裡某個檔案的 import 錯誤上無限重啟。

在 macOS 上，`daemon/enil.plist` 讓 launchd agent 執行同一個啟動腳本。
`KeepAlive` 和 5 秒的 `ThrottleInterval` 會重啟已結束的 daemon；agent 的 `PATH`
包含 Apple Silicon Homebrew，輸出寫入 `~/Library/Logs/enil/enil.log`。設定和停止
方式見 [web.zh-TW.md](web.zh-TW.md#在-mac-上執行)。

## Deno 權限

`daemon/enil-flags.sh` 把 daemon 的 Deno 權限集中在一個地方。`enil-run.sh` 用它跑
`deno run`，`deno task build` 用它跑 `deno compile`，所以原始碼執行和執行檔不會
對不上。`permissions_test.ts` 會用一模一樣的這組權限啟動 `daemon.ts`。只有開發用的
`deno task test`、`deno task no-any` 和效能測試還在用 `-A`。

- `--allow-net` 沒有限定主機。talk 和 push 只要 LINE 的主機就夠，但 FLEX 訊息和
  連結預覽會從訊息帶的任何 HTTPS 網址抓圖片（`imagecache.ts`），事先不知道會是哪些
  主機。
- `--allow-read` 沒有限定路徑。「傳送檔案」接受你在面板上選的任何路徑，縮圖程式也
  直接在原位置讀檔。
- `--allow-write` 只涵蓋 state 目錄：`state.json`、socket、lock、session 存檔、解密
  後的媒體和大頭貼。daemon 產生的暫存檔也都在這裡，所以沒有 `/tmp` 這一項。
- `--allow-run` 列出 daemon 會啟動的程式：`dbus-monitor`（睡眠與喚醒，
  `watchdog.ts`）、`wl-paste`（`clipboard.ts`）、`ffmpegthumbnailer`、`ffmpeg` 和 `vips`
  （`video.ts` 與 `web/files.ts`；`vips` 負責解 FFmpeg 8.1 以前解不了的分塊 HEIC 照片）、
  `omarchy-shell` 和 `notify-send`（`notify.ts`）、驗證選填擁有者登入的
  Tailscale CLI（`web/tailscale.ts`；macOS 上位於 `Tailscale.app` 裡），以及
  `deno`、`enil` 和由 `enil-build.sh`／`enil-run.sh` 解析出的 daemon 執行檔實體路徑
  （`ENIL_RUN_SELF`），供多帳號模式在 `enil` 或 `deno` 不在 `PATH` 時仍能啟動子 daemon。
- `--allow-env` 列出 `modules/env.ts` 會讀的變數：`HOME`、`XDG_STATE_HOME`、
  `ENIL_DEVICE`、`ENIL_LEGY`、`ENIL_INCREMENTAL`、`ENIL_CHAT_LIMIT`、`ENIL_PUSH_STALE_MS`、
  `ENIL_REQUEST_TIMEOUT_MS`、`ENIL_LINE_IPV4`、`ENIL_MEDIA_MAX_AGE_DAYS`、`ENIL_MEDIA_MAX_MB`、
  `ENIL_MEDIA_AUTO_DOWNLOAD`、`ENIL_MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_MB`、
  `ENIL_READ_RECEIPT_MODE`、`ENIL_WEB_ADDR`、`ENIL_WEB_KEY`、
  `ENIL_WEB_TAILSCALE_LOGIN`、`ENIL_WEB_PUBLIC_ORIGIN`、`ENIL_WEB_ACCESS_TEAM`、
  `ENIL_WEB_ACCESS_AUD` 和 `ENIL_WEB_MCP_CLIENT_ID`。另外還有 `Q_DEBUG`
  和 `NODE_DEBUG`：兩個 npm 相依套件
  透過 Node 的 `process.env` 讀它們，沒列出的名稱會直接丟錯誤，而少了 `Q_DEBUG`
  daemon 根本啟動不了。
- 沒有 `--allow-sys`。哪天某個相依套件需要系統 API，`permissions_test.ts` 會失敗並
  指出是哪一個。

`enil-flags.sh` 用跟 `modules/env.ts` 一樣的方式，從 `XDG_STATE_HOME` 算出 state
目錄。編譯好的執行檔會記住跑 `deno task build` 那個環境的 state 目錄與解析後
的執行檔實體路徑（由 `enil-build.sh` 傳入 `ENIL_RUN_SELF`，供多帳號模式啟動子
daemon）。建好之後才搬動 `XDG_STATE_HOME` 或移動外掛／程式庫目錄的話，執行檔
會因路徑權限不符而無法寫入或啟動子 daemon，必須重新編譯。`enil-run.sh` 只在
`enil.rev` 過期時才退回 `deno run`，目錄搬了它不會發現。

state 與執行檔路徑可以包含空格，但不能包含換行或逗號：shell 和 Deno 分別用它
們分隔參數與權限路徑。啟動腳本會在執行 Deno 前拒絕這類路徑。

## LINE 限制帳號的時候

`ABUSE_BLOCK`、`BANNED` 和 `EXCESSIVE_ACCESS` 代表 LINE 拒絕的是整個帳號，不是某一個
請求。daemon 自己再怎麼重試都改變不了這個答案，而重試正是把一次流量限制變成停權的
原因。任何一個 LINE 呼叫以這些代碼失敗時，`daemon/modules/restriction.ts` 裡的
`haltForRestriction` 會停掉每一條自動路徑：輪詢、重新整理的重試、watchdog 重連、
睡醒後的重連，以及 push 迴圈。它在 journal 寫一行，並把 `state.json` 裡的 link
寫成 `push: "down"`，帶上 `reason: "restricted"` 和代碼（見
[protocol.zh-TW.md](protocol.zh-TW.md)）。

`session.ts` 讓目前 client 和登入代次的背景工作共用一個 `AbortSignal`。帳號受限時，
daemon 會同步取消訊號。手動解除限制後，新工作可取得新訊號，先前的刷新無法再發布舊快照
或發起金鑰查詢。刷新計時器和推播重連等待共用這個訊號。媒體補載會停止掃描並取消下載訂閱。
同一份下載的最後一個訂閱者離開時，傳輸才會停止。即使已手動解除限制，同一帳號稍後收到的
限制回覆仍會生效。更換 client 或登入代次也會取消舊工作。daemon 開始關閉後，新工作無法
再取得有效訊號。

面板把 link 顯示成提示列，旁邊有**重試**按鈕：

- 英文：`LINE restricted this account (EXCESSIVE_ACCESS); connection paused`
- 繁體中文：`LINE 限制了這個帳號（EXCESSIVE_ACCESS），已暫停連線`

登入時碰到這些代碼，登入畫面會顯示 `LINE 限制了這個帳號，稍後再登入`，daemon 保留
已存的憑證並等待。

只有你能解除暫停。「重試」會執行一次手動同步，登入也會解除。等待期間 daemon 保留
session：不撤銷 token，聊天列表和草稿都還在。結束 session 的話，可能只是一小時的
流量限制，卻要你重新掃一次 QR 碼。

暫停在重新啟動後仍然有效。`haltForRestriction` 在返回前、不經過任何 await 就寫入
`restriction.json`（代碼與時間），所以緊接著發生的 unhandled rejection 致命退出或停止
都不會讓它遺失。只有解除暫停會刪掉這個檔案：登入成功、手動同步，或使用者登出（在登出的
清理清掉 token 之後）。登入失敗的清理跑同一段清理，但保留這個檔案；登出時沒能從
`storage.json` 刪掉 token 也保留，否則下次啟動會用那個 token 恢復登入受限的帳號。下次啟動時，`restoreRestriction` 會在
socket 開始接受連線前讀回它，之後的恢復登入直接回 `error`、`reason: "restricted"`，
不送出任何請求：登入畫面顯示同樣的「稍後再登入」文字，不會自動重試，重新登入就是
解除的方法。讀不到或解析不了的檔案也當作受限。登入或恢復登入被 LINE 以這些代碼拒絕時，
也會在失敗的清理第一次 await 之前同樣記下來，清理途中停止也不會遺失，下次啟動就不會再送
一次。

暫停會結束 linejs 的 push 迴圈，不只是不再接收事件。只要 client 還有 token，linejs
就會一直跑這個迴圈，而 daemon 會保留 token。所以暫停時，daemon 把 client 的 push
連線步驟換成一個直接丟出同一個拒絕錯誤的版本，並關掉目前的連線。迴圈下一次連線會在
碰到網路之前就失敗，然後結束。手動同步或登入會把原本的連線步驟放回去，再開一個新的
迴圈。

LINE 拒絕這個帳號的期間，daemon 不會自己發出任何 LINE 請求。你在面板上的操作還是會
送到 LINE，例如傳訊息或打開聊天室。LINE 拒絕那個請求的話，面板會顯示 LINE 的錯誤。

若 Talk 同步回覆永久驗證失效代碼（`NOT_AUTHORIZED_DEVICE`、`AUTHENTICATION_FAILED`、
`V3_TOKEN_CLIENT_LOGGED_OUT`），會清除過期 token 並直接結束推播迴圈、不做退避重試。
其他非限流且非永久失效的 Talk 同步拒絕（例如 `MAINTENANCE_ERROR` 或
`MUST_REFRESH_V3_TOKEN`），即使仍收到 ping，也不會有下一筆同步請求：daemon 會把連線
標為中斷，linejs 會關閉該串流（遇 `MUST_REFRESH_V3_TOKEN` 時會在重連前先刷新一次
token），原本的推播迴圈從保留的同步進度重試，依序等 4、8、16、32 秒，之後每次等
60 秒。等待重試期間，ping 只會更新最近收到資料的時間。Talk 同步成功後才會恢復
連線狀態並重設等待時間。`NOT_AVAILABLE_USER` 可能來自某一個請求的對象，例如傳訊息給已刪除的
帳號。`ACCOUNT_NOT_MATCHED` 屬於登入流程。這兩個都只讓收到它的那個請求失敗。

## 睡醒與斷線

筆電睡著時 LINE 的 push 連線會半開，核心那邊還是 ESTAB，daemon 卻再也收不到訊息。
在 Linux 上，主行程會監聽 logind 的 `PrepareForSleep`。睡醒三秒後，主行程會重新連線，
並以 `SIGUSR2` 通知子 profile。Deno 保留 `SIGUSR1` 供偵錯器使用。子行程共用主行程的監聽器。
若網頁伺服器監聽非 loopback 位址、沒有電池、機殼不是可攜式，且沒有 Wayland 工作階段，
主行程會略過 `dbus-monitor`。

每個 daemon 每分鐘檢查 push 有沒有超過三分鐘沒動靜，有就自己重建連線，失敗則以 1 秒起跳、最多 60 秒的
間隔一直重試。聊天列表從網路失敗中恢復時，代表網路已經回來了，這時 push 若已超過
45 秒沒動靜，就立刻重建，不等上面那個檢查。另外聊天列表也有保底重抓機制：push 或重抓異常、或仍有待協調項目時每五分鐘輪詢一次，健康穩定時放寬為每三十分鐘一次。push 連線自己丟出、沒人接的錯誤
會記成 `[unhandled]`：判定是網路問題就當成斷線交給上面的重連流程，daemon 不會因此
被 systemd 重啟；其他錯誤同樣記一行，但照樣讓 daemon 結束、由 systemd 重啟。那是
程式自己的 bug，繼續跑下去只會端出過期的狀態。

**linejs 的 pusher 迴圈整個死掉是另一條路**：它連不上的時候會把兩條共用的 stream 一起
error 掉，`listen()` 內部那個 `for await` 就此結束，之後再也不會有事件進來，除非有人
再呼叫一次 `listen()`（上游 v3.4.1 明講這是呼叫端的事）。daemon 從 `log` 頻道的
`LegyPusherError` 認出這一次，判準是 `poll.islisten`：linejs 在 `finally` 裡把它清掉，
所以只有「迴圈真的結束了」那一次讀到 false。單則訊息解密失敗、或 `InitAndRead` 那種
它自己睡 4 秒再重試的失敗，回報的型別一模一樣但迴圈還活著，跟著重建連線只會去搶
`conns[0]`，所以那兩種只記一行、不動連線。真的死了就把 push 的時鐘歸零，交給上面同一套
watchdog（沒有第二套退避）。同一次失敗會寫兩行 `LegyPusherError`（pusher 自己一行，
stream 被 error 掉之後 `for await` 再一行），兩行走同一個退避閘門，加起來只重連一次。
以前這條只能等三分鐘的沒動靜檢查才會被發現。

另外，每一個對 LINE 的請求都有「等回應標頭」的時間上限：一般 30 秒，上傳走的 obs
主機 180 秒（上傳要整包送完才會有回應標頭）。QR 或 PIN 登入輪詢帶 `x-lst`，也就是
伺服器等手機時把請求開著的時間，這種請求的上限是 `x-lst` 加 15 秒。實際觀察到的
2 × 150 秒登入，在舊版 30 秒上限下會於 60 秒後失敗。只有 library 的 QR/PIN 輪詢
耗盡時才產生 `QR_POLLING_EXPIRED`，對應面板的 `qr_expired` 提示；掃碼後取得 profile
等其他階段的網路逾時仍算網路錯誤。

上限只管標頭，不管內容，所以 push 連線和媒體下載那種一開好幾個小時的 body 不會被
這個計時器砍掉。這是額外的一層保護，目前釘住的 linejs 也會傳遞呼叫端的 abort signal。
較舊的加密傳輸層會把請求重建一次而漏掉那個 signal，等於沒設；
筆電睡醒後那條連線早就死了但核心不知道，一個抓聊天列表的請求就這樣卡了十幾分鐘，
順帶把後面每一次刷新都擋住。現在最多卡 30 秒就會失敗，並在 15 秒後自己重抓一次，
不用等退避期間五分鐘一次的保底輪詢。上限可以用 `ENIL_REQUEST_TIMEOUT_MS`（毫秒）調整。
請求逾時後，它用的那條連線也會淘汰，下一個請求會開新連線。以前網路短暫中斷、主機位址又換掉時，
所有請求會一直卡在那條死掉的連線上，直到核心放棄它：發送會連續失敗好幾分鐘，而 push 如果剛好
在另一條連線上，可能還收得到訊息。只有在收到回應標頭之前逾時才會淘汰連線；如果是內容傳到一半
卡住，可能要再有一個請求逾時才會換。逾時的請求本身絕不重送，淘汰的連線上已經開著的請求和串流會
繼續跑完。大頭貼和貼圖清單用另一條連線，規則相同，所以圖片主機變慢不會淘汰收發訊息的那條。逾時本身
（`TimeoutError`／`AbortError`）算網路問題，跟連線被砍走同一條路：以前它被歸成不明
錯誤，一個逾時的請求沒人接就足以讓 daemon 整個結束、由 systemd 重啟。

上面那兩層都是自動的，但都要等：watchdog 一分鐘才看一次，保底輪詢在異常或待協調時是五分鐘、健康時為三十分鐘。不想等就
按清單搜尋框旁控制列裡的**「同步」**；清單較窄時控制列會移到搜尋框下方。也可以按
鍵盤 `r`，或點標題下那行「LINE 連線中斷，重連中」。
它會重建 push 連線並立刻重抓聊天列表，正在看的那間對話也會一起重讀。按下去按鈕會變成
「同步中…」，通常幾秒內變成「已同步 HH:MM」（剛好有一輪重抓在飛的話會多等它一輪，
按鈕會一直維持在「同步中…」）；失敗的話寫的是原因（`同步失敗：連不上 LINE，
稍後重試` 之類），不會默默沒反應。重抓清單和推播重連各自進行。如果推播迴圈還在執行，
daemon 會保留原本的讀取端，讓解密中的事件依序送達。若帳號限制已移除讀取端，即使還在
八秒恢復期內，手動同步也會接回讀取端。新讀取端立即接收事件，等舊讀取端完成解密並依序處理
已排隊的事件後才交付，避免編輯先於原訊息送達。恢復期結束時，只有在舊迴圈
已經結束的情況下，`listen()` 才會啟動新迴圈。每次連線結束時會取消串流並清掉待回應的
請求。只有收到推播資料才會把連線標記為正常。

`[resources]` 每五分鐘記錄程序的記憶體用量（`rss`、`heapUsed`、`external`，單位為位元組）、
追蹤中的推播連線數、這次登入以來累計的連線嘗試次數及待回應的推播請求數。比較同一個 PID、
同一次登入的紀錄，就能追蹤多次重連後的資源用量。

重連紀錄看這裡：

```bash
journalctl --user -u enil | grep '\[push\]'
```

手動同步在 journal 裡是 `[sync] requested`。

平時推播到來的刷新也不再整份重抓：push 本身就指明了哪些聊天室有動，daemon 會把這幾間
記下來，去抖後那一輪只對它們各打一次「取最近訊息」的請求、原列就地更新，不再為了幾列
去掃整份所有的 box。登入、重連、手動同步、已讀回執、改名、一輪爆量（超過 8 間）或
增量輪自己失敗時，才退回完整的 `getMessageBoxes` 重抓。未讀數唯一的伺服端來源在那裡，
所以全量輪一律是校正的依據。這條路可以用環境變數 `ENIL_INCREMENTAL=0` 整條關掉（預設開啟），
關掉之後每一輪都走原本的完整重抓。

push 活著的時候不需要等這些：新訊息、已讀、表情和收回都會在一秒內進到事件環，
面板開著時 daemon 從已連線的 socket 直接推過來（見 [protocol.zh-TW.md](protocol.zh-TW.md#推播幀)），連檔案
寫入節流都不用等；socket 斷線時照舊靠 FileView 讀 `events.json` 補上。斷線
期間發生的事只會留在 LINE 那邊，重連之後靠重抓聊天列表和歷史補回來。`events` 只有最近 200 筆，而且 daemon
一重啟就從頭算（`bootId` 會換），所以它是「快」的那條路，不是唯一的那條路。


## 公開圖片

面板的貼圖、貼圖選單和 FLEX 圖片（含燈箱）都由 daemon 下載到
`~/.local/state/enil/media/public-images/`。QML 只讀本機檔案，所以這些圖片請求不會
進到 shell 的 Qt TLS。同一個網址的下載會合併，最多同時 4 個，每個上限 10 MiB、逾時
20 秒。這個快取跟 `media/` 用同一套清理規則。下載失敗不會退回用 QML 走 HTTPS。

daemon 只接受 `https://` 圖片網址，並拒絕解析到私有位址的主機。請求不帶 cookie，
也不帶 LINE token。

網頁版的貼圖和 FLEX 圖片則由瀏覽器直接載入；見
[web.zh-TW.md](web.zh-TW.md#網頁版能做和不能做的事)。

## 媒體流程

history 先回文字與媒體欄位；畫面上實際出現的圖片列再向 daemon 要縮圖。影片只有在
LINE 提供真正的 preview URL，或不是加密 chunks 的路徑時才抓縮圖；加密影片不會為了
一張預覽退化成下載整支影片，會維持 📎 附件列。

**大頭貼另外一個快取**：`media/avatars/`，檔名是 `sha1(mid + 那一版的 picture token)`。
帶上 picture token 是因為換了照片就得換檔名，不然舊的會一直留在畫面上。抓的時候
**最多同時四個**（一次冷啟動要一百多張，全部一起打 CDN 就是一場 fetch storm），其餘
排隊；抓不到就是沒有這個欄位，不會擋住聊天列表或訊息，因為圖是後來才補進 `state.json`
的。哪一個 CDN 主機、要不要加 `/preview`，daemon 第一次抓的時候自己試出來並記在
`avatars.json` 裡，之後就不用再試。只有對方回答了、但沒有圖，才會記成「沒有大頭貼」；
下載失敗（逾時、傳到一半斷線、429 或 5xx）則在五分鐘後，下次用到那張圖時再試。
這個快取**不看時間**（一個月沒聯絡的人，正是需要
看臉才認得出來的那個），只有 20 MB 上限，滿了先掃最舊的。

**圖片點下去在面板裡放大**（燈箱）：先用縮圖立刻開起來，同時去要原圖，回來再換掉；
原圖抓失敗就繼續顯示縮圖並在上面跳一行提示。滾輪以游標為中心縮放 1×–4×，放大後可以
拖曳平移，雙擊在 1× 和 2× 之間切換；←/→（或 h/l）在同一間聊天室的圖之間走，標題會顯示
「第幾張 / 共幾張」；`o` 用外部程式開這張，Esc 或點圖外的空白處關掉。FLEX（carousel）
的圖是公開 CDN 網址，點下去一樣進燈箱，不必先 `download` 原檔。那條路是給 LINE 的
加密媒體走的，公開網址交給 `image` 抓進快取就好。

**影片和檔案類（📎 那一行）點下去則是先關面板再開外部程式**：面板送一次 `download`，
daemon 回原檔路徑，面板 `close()` 之後才 `xdg-open`。順序不能反，因為面板是整片的
`WlrLayer.Overlay`，外部視窗只是普通視窗，會被壓在面板底下，看起來像按了沒反應。
開檔走 `Quickshell.execDetached`（argv，不經過 shell），所以第一個檢視器還開著時
再點第二個檔案照樣開得起來。下載中途換到別間聊天室也沒關係，檔案照樣會開起來。

`App window` 模式（見 [usage.zh-TW.md](usage.zh-TW.md#設定)）不會關：那是一般視窗，不是 overlay，檢視器自己就疊在
上面。所以在那個模式下開影片、開檔案、燈箱按 `o`，LINE 都留在原地。

傳檔有兩條路：輸入框打 `/file <路徑>`，或按 `📎` 開系統檔案選擇器。選擇器用的是
**zenity**，Omarchy 不會預裝。沒裝的時候按 `📎` 會跳
「找不到 zenity，請 sudo pacman -S zenity」，裝完立刻可用，不必重啟 shell。
選了檔案又按取消不會有任何提示，這是刻意的。

多人聊天室（`r…` 開頭的 room）不能傳檔，送出前就會被擋下並給訊息。

**送出去的圖片是圖片、影片是影片**，不是一律當附件。daemon 先看檔頭的 magic bytes，
認不出來才看副檔名，然後挑 linejs 的 ObjType：`image`／`gif` 是 IMAGE、`video` 是
VIDEO，其餘 `file`。所以手機那種 `.jpg` 其實是 mp4 的檔案照樣會以影片送出（LINE 只看
我們送的 contentType，根本不看檔名），`.gif` 一樣走 `gif`（帶 `cat=original`，不然收到
的是靜止的那一格），HEIC 與 mp4 都是 ISO 容器、靠 `ftyp` 的 brand 分。**聲音檔一律當
檔案**：LINE 的語音訊息要有長度，而 daemon 沒有 demuxer 量不出來，送成語音就是一則
0:00 的波形。

**太大的檔案在讀進來之前就會被擋**：圖片（含 gif）**20 MB**、影片和檔案**1 GB**，
拒絕的話是「圖片太大（超過 20 MB）」／「影片太大（超過 1 GB）」／「檔案太大（超過
1 GB）」。訊息會寫出上限，因為檔案是使用者自己挑的，只有他挑得出小一點的那個。
上限是我們自己的：LINE 那邊要整包傳完才會拒絕，家用上傳頻寬等於白等好幾分鐘，然後
換來一句沒人能處理的話。圖片的上限跟剪貼簿同一個數字，因為那條路最吃記憶體（整包讀
進來、加密一份，沒給縮圖時 linejs 還會把原檔再上傳一次當 `__ud-preview`）；影片和檔案
只上傳一次，所以放寬到 LINE 自己都不會收的程度。判型要看檔頭，所以 daemon 是先
`Deno.stat` 拿大小、只讀開頭 16 個位元組判 ObjType、擋掉之後才真的把整個檔案讀進來。
**送出的影片會帶預覽圖和長度。** 沒給 preview 的時候 linejs 會把加密後的原檔再上傳
一份當 `__ud-preview`（`base/obs/mod.ts:389`）。圖片這樣剛好（它自己就是圖），影片
在對方那邊就是一格空白：客戶端拿 mp4 當 JPEG 畫。所以影片多做兩件事：

- **長度**直接從容器的檔頭讀：ISO base media 的 `moov/mvhd`（version 0 是 32 bit、
  version 1 是 64 bit）、Matroska 的 `Segment/Info/Duration`（乘上
  `TimestampScale`）。只讀走到的那幾個 box 的檔頭。手機常把 `moov` 寫在幾 GB 的
  `mdat` **後面**，所以是照 box 宣告的大小跳過去，不是掃過去。讀不出來（例如 AVI）
  就是沒有長度，不影響送出。
- **預覽圖**要有 `ffmpegthumbnailer` 或 `ffmpeg`（照這個順序挑 PATH 上第一個有的，
  Omarchy 兩個都不預裝）：抓第 1 秒的一格，存成寬 640 的 JPEG。不到兩秒的短片改抓
  正中間，因為抓的位置超過長度的話，兩個工具都不會產生任何一格。**兩個都沒裝就跟以前一樣送出**，
  只是沒有預覽圖；`journalctl --user -u enil | grep 'preview skipped'` 會說是哪一種
  情形（沒裝、跑失敗、或是產出的不是完整的 JPEG）。整個縮圖步驟最多等 10 秒，
  失敗絕不會讓送出失敗。

長度是加在訊息 contentMetadata 的 `DURATION`（毫秒）：那份 metadata 是
`uploadMediaByE2EE` 自己組的，所以 fork 給它多開了一個 `durationMs` 參數（pin
`4d6aa18`），daemon 量到長度就一起交下去、量不到就整個不帶。走 E2EE 的時候 obs 只
看得到加密後的 blob，容器裡的長度它自己讀不出來（一般的 `uploadObjTalk` 是自己讀的），
所以非得由呼叫端給不可。

**剪貼簿裡的圖片可以直接送**：`probeClipboardImage {chat}` 一進來，daemon 就用
`wl-paste --list-types` 看有沒有 `image/png`／`image/jpeg`／`image/webp`／`image/gif`
（有多個就照這個順序挑），再 `wl-paste --no-newline --type <mime>` 把位元組讀進來。
`--no-newline` 不能省，wl-paste 預設會在結尾補一個換行，PNG 後面多一個位元組就是壞檔。
上限 **20 MB**（讀進記憶體、加密一份、還會被 linejs 上傳兩次），成功時把這一份快照
暫存在 `media/` 並回傳受限的 `stage` 名稱；面板接著才送
`sendClipboardImage {chat, stage, requestId}`，daemon 走跟 `sendFile` 同一支函式並在成功或
失敗後刪掉暫存檔。貼上的截圖和選檔案送出的圖片，判型、命名、拒絕全部同一套。

失敗都有話說，不會只是「送出失敗」：沒有 wl-clipboard 是
「找不到 wl-paste，請 sudo pacman -S wl-clipboard」；剪貼簿裡是文字是「剪貼簿裡沒有
圖片」；是我們送不出去的圖片格式會寫出格式（「剪貼簿的圖片格式不支援:
image/tiff」）；太大是「剪貼簿的圖片太大（超過 20 MB）」。daemon 是 systemd user
unit，**如果它比 compositor 早起來就沒有 `WAYLAND_DISPLAY`**，那時 wl-paste 連不上
顯示，回的是「連不上 Wayland，請 systemctl --user restart enil」。這跟剪貼簿是空的
不是同一件事，所以話也不一樣。wl-paste 卡住最多等 5 秒，之後回「讀不到剪貼簿」，
原因寫進 journal。

**面板這一邊就是輸入框裡的 `Ctrl+V`。** 剪貼簿在 daemon 那一頭（`wl-paste` 在那裡跑），
面板自己讀不到，所以按下去先送不會產生訊息的 `probeClipboardImage`。它會在 daemon 端
一次讀完並固定成暫存快照；回來剛好是「剪貼簿裡沒有圖片」那一句，才知道剪貼簿裡是文字、
改讓輸入框自己貼。只有探測成功後才送帶 `requestId` 的 `sendClipboardImage`，因此探測
失敗或斷線不會留下沒有歷史訊息可對帳的 token，也不會在兩階段間重讀已改變的剪貼簿。
所以複製一段文字按 Ctrl+V 照樣是貼字，只是慢了一次 socket 來回；
複製一張圖按 Ctrl+V 就直接送出去，輸入框裡打到一半的字原封不動。上傳那幾秒橫幅寫
「傳送中…」，跟按 `📎` 一樣；泡泡不先畫，因為按下去的那一刻還不知道剪貼簿裡是不是圖片；
先畫一顆再為了一次貼字收回來，等於每貼一段文字都閃一顆泡泡。真的那則等 LINE 推回來
（跟 `📎` 送出的檔案同一條路）。其餘每一句拒絕都留在橫幅上，不會變成一次貼字：沒裝
wl-clipboard、連不上 Wayland、太大、格式送不出去、room 傳不了檔，看到的都是上面那幾句
原話。按下去到探測回話前若換了聊天室，圖片仍送往按下 `Ctrl+V` 時捕捉的原聊天室；若
剪貼簿是文字則不會貼進另一間的輸入框，錯誤也不會跳到那一間去。第二階段請求若無法排入
socket，面板才送 `discardClipboardImage` 釋放暫存。**還在等回話的時候按第二次不算數**
（按住 Ctrl+V 會自動重複，而上傳要好幾秒）：那一下會被收下來、什麼都不做，跟 `📎` 的
選檔器還開著時再按一次一樣。送第二次就是送出兩張一模一樣的圖，剪貼簿裡是文字的話
就是同一段字貼兩次。回話一到（不管是送成功或拒絕），Ctrl+V 立刻又能按。

**打不開的附件會說原因，不再一律「下載失敗」**。對方收回的訊息 LINE 還是照送，
contentType 仍是 `FILE`／`IMAGE`，只是沒有內容。daemon 把它標成 `mediaState:
"unsent"`、`hasMedia: false`，`text` 換成「已收回訊息」（清單預覽也是），點下去回
「訊息已收回」，完全不會去要檔案。聊天室的檔案 LINE 只保留 **7 天**（metadata 的
`FILE_EXPIRE_TIMESTAMP`，寫進 `expiresAt`），過期的是 `mediaState: "expired"`，點下去回
「檔案已過期（LINE 只保留 7 天）」，一樣不打網路。真的去要了才失敗的分三種：物件已經
不在（HTTP 404／410 的 `ObsError`，或空內容解密時的 `encrypted data too short (0 bytes)`）回
「檔案已過期或已被刪除」，並記成過期；`HMAC verification failed` 代表內容拿到了，但
跟金鑰對不上，回「無法解密這個檔案」，不記成過期；其他才是「下載失敗」。面板照著這兩個欄位畫：收回的那則是一行灰斜體「已收回訊息」，
貼圖、FLEX 圖、縮圖、📎 全部收掉；過期的檔案 📎 那行的檔名後面接「（已過期）」，
兩種都點不下去，燈箱的 ←/→ 也不會停在上面。

每一個回 `{ok:false}` 的指令都會在 journal 留一行
`[cmd] <cmd> failed: <錯誤類別>: <訊息>`（訊息截到 120 字，mid 換成 `<mid>`，請求內容
一律不寫）。`journalctl --user -u enil | grep '\[cmd\]'` 就是失敗紀錄。訊息裡夾著路徑的
拒絕**只回給面板、不進 journal**：`sendFile` 找不到檔案時面板看到
`找不到檔案: <路徑>`（路徑是使用者自己選的），journal 只有「找不到檔案」。
