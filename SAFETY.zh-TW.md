# 安全：你的帳號與你的資料

[English](SAFETY.md)

這一頁列出 omarchy-line 會拿你的 LINE 帳號做什麼，以及它在你電腦上存了哪些資料。
使用非官方 client 本身的風險，請先看[免責聲明](README.zh-TW.md#免責聲明)。要回報
安全問題，請照 [SECURITY.zh-TW.md](SECURITY.zh-TW.md) 的步驟。

## 目前的程式碼不做的事

下面這些描述的是 `main` 上現在的程式碼。任何改動只要讓其中一條不再成立，就必須在同
一個 commit 裡更新這一頁。

- **不轉移你的帳號。** daemon 以次要裝置的身分用 QR 碼登入。它從不啟動 LINE 的帳號
  轉移流程，因為那個流程可能讓你的手機被登出。你的手機一直是主要裝置。
- **不自己送東西。** 訊息、檔案、貼圖、表情回應或收回，只有你在面板、
  [網頁版](docs/web.zh-TW.md)，或在未設 `ENIL_READONLY=1`／`ENIL_AGENT_DRAFT_ONLY=1`
  時透過明確的 CLI／MCP 指令操作，才會送到 LINE。你在網頁版確認轉傳圖片、影片或檔案，或 agent 轉傳後，daemon
  若沒有原檔會先向 LINE 下載再送出，中途關閉網頁也會繼續；上傳開始前登出或帳號受限制則會取消。
  已讀預設只送給你正在看的那個聊天室，
  你在網頁版聊天列表標記已讀的聊天室，或 agent 用 MCP 工具 `mark_read` 標記已讀的聊天室，
  也可透過 `ENIL_READ_RECEIPT_MODE` 在所有 Client 統一切為 `manual` 或 `off`。在 `Center of screen` 和
  `App window` 位置，按 Esc 回到清單後，聊天室還會留在右欄，但在你再次看它之前，
  它不會送出已讀。點進回覆框可回到對話。往上翻閱歷史或開啟圖片檢視器時，面板會
  暫緩已讀。`App window` 模式還要求視窗有焦點。回到最新訊息時，面板會再確認
  目前的聊天室，並為這段期間進來的訊息補送一次已讀。
  網頁版批次顯示即時訊息時，會等訊息清單更新後再檢查目前的聊天室、已讀設定與捲動位置，
  確認符合條件才會送出這一批的已讀。
- **不會自己更改你的 LINE 帳號設定。** 它唯一能改的設定，是次要裝置連線時 LINE 要不要
  通知你的手機。只有你執行 `enil-ctl phone-notifications on` 或 `off`，或自己對 daemon 的
  socket 送出同一個指令時才會更改。網頁版和 MCP server 沒有這個指令；設了
  `ENIL_READONLY=1`、`ENIL_AGENT_DRAFT_ONLY=1` 或 `ENIL_ALLOW_CHATS` 時，`enil-ctl` 會拒絕
  更改。讀取這個設定時，daemon 會取得你的 LINE 帳號設定，只回傳這一個值，不儲存也不寫進日誌。
- 前景網頁與 daemon 斷線後可立即重連，每四秒最多立即重試一次。若仍失敗，會逐次加倍等待時間。
  前景分頁會對新連線發出一次帶編號的 ping，由 Web bridge 在本機回應，不會聯絡 LINE。
  重連耗時只留在分頁的效能時間軸，不含帳號識別碼或訊息內容。
- **每個登入中的帳號只執行一個推播迴圈。** 重試前會先取消上一個請求。只有收到推播資料，
  才會確認連線已恢復。daemon 每五分鐘在本機系統日誌記錄程序的記憶體用量（位元組）、
  追蹤中的推播連線數、累計連線嘗試次數及待回應的推播請求數。這些紀錄不含帳號識別碼或訊息內容。
- **不繞過限制重試。** LINE 對任何請求回 `ABUSE_BLOCK`、`BANNED` 或
  `EXCESSIVE_ACCESS` 時，在你操作之前，daemon 不會自己發出任何 LINE 請求。它會
  結束推播迴圈，阻止已開啟的推播連線再送出封包，也會攔下已排隊推播事件的金鑰查詢。
  daemon 會取消等待中的刷新重試、推播重連、背景名稱確認與自動媒體下載。
  若其他呼叫者仍需要同一份下載，
  共用傳輸會繼續。解除限制不會重新啟動已取消的工作。若已儲存的名稱在確認時中斷，
  下次顯示該名稱時才可重新確認。若登入時取得個人資料遭到限制，
  daemon 會保留已儲存的憑證並維持暫停，不會自動登出。面板會顯示
  `LINE 限制了這個帳號（<代碼>），已暫停連線`，旁邊有**重試**按鈕。只有你手動同步（按
  「重試」就是）或重新登入，自動流量才會恢復。MCP 工具 `sync`、`log_in` 和 `log_out` 在暫停期間會被拒絕，所以 agent 不能解除暫停。重新啟動不會解除暫停：daemon 把暫停記在
  `restriction.json`，下次啟動時不會自己登入。這時登入畫面會顯示
  `LINE 限制了這個帳號，稍後再登入`，登入成功或登出就會解除。登入或恢復登入被 LINE 以
  這些代碼拒絕時，也會這樣記下來；登入失敗不會解除暫停。限制期間仍可讀取本地快取中的歷史訊息與媒體，
  但未快取的歷史紀錄拉取、未快取媒體的下載／預覽，以及已讀回條都會暫停，直到你手動同步
  或重新登入。重新啟動後暫停仍在時，daemon 沒有 LINE session，所以在你登入前，不論有沒有
  快取，面板和網頁都不能透過 daemon 列出或搜尋歷史訊息，也不能透過它打開媒體。之前留下的副本還在。
  已快取的媒體檔還在磁碟上，網頁伺服器仍會把檔案送給用位址要它的頁面。瀏覽器自己的快取
  也可能留著抓過的檔案；伺服器允許瀏覽器重用它最多一週。網頁在瀏覽器裡的離線副本（最近的
  聊天、歷史訊息和圖片）會留到你登出 LINE 後網頁開著的時候，或那個裝置上的網頁
  發現它的網頁登入已結束為止（你在那裡登出網頁，或它之後連線時登入已過期或被撤銷），網頁仍可能顯示它們。一直離線或不再打開的裝置會一直留著。換另一個 LINE 帳號登入後，那個裝置上的網頁打開並看到新帳號時，也會清掉舊帳號的副本。要刪掉瀏覽器裡的全部副本，請在該裝置的瀏覽器清除網站資料與瀏覽器快取。你自己傳的訊息還是會送到 LINE，LINE 拒絕
  的話，面板會顯示 LINE 的錯誤。若 Talk 同步回覆任何非限流且非永久失效的錯誤
  （例如 `MAINTENANCE_ERROR` 或 `MUST_REFRESH_V3_TOKEN`），程式會關閉該推播連線。
  遇到 `MUST_REFRESH_V3_TOKEN` 時，推播迴圈會在重連前先嘗試刷新一次 V3 token；
  若遇永久驗證失敗（`NOT_AUTHORIZED_DEVICE`、`AUTHENTICATION_FAILED`、
  `V3_TOKEN_CLIENT_LOGGED_OUT`）、缺少 refresh 憑證（`RefreshError`）或
  refresh token 被拒（`INVALID_REQUEST`），則清除過期 token 並停止重試，
  等待重新登入；若為暫時性刷新失敗（如 `RETRY_REQUIRED`），則保留 token
  並依退避等待後重試。仍處於可重試狀態且帳號未受限制時，推播迴圈以四秒起跳重試、每次連續失敗
  等待時間加倍，最長 60 秒；Talk 同步成功後重設等待時間。細節見
  [LINE 限制帳號的時候](docs/architecture.zh-TW.md#line-限制帳號的時候)。
- **群組傳送需要相容的現用金鑰。** 傳送文字、回覆、核准的草稿、貼圖或附件時，daemon
  向 LINE 查詢現用金鑰。缺少金鑰或格式不相容時會拒絕傳送，不會註冊金鑰或改送明文。
  貼圖保留原生中繼資料格式。附件在上傳前及送出前都會檢查，金鑰輪替時可能在 LINE
  留下已加密的物件，但聊天室沒有對應訊息。讀取歷史仍支援兩種舊有加密方式。
  聊天室狀態只附加警告，不揭露金鑰或金鑰識別碼。
- **你確認過從未加密的群組。** 列在 `plain-groups.json` 的群組，每次傳送都會
  重新向 LINE 查詢，直到出現加密跡象為止。只有 LINE 回覆該群組沒有金鑰（`NOT_FOUND`），而且本機沒有任何加密跡象時，
  daemon 才送明文，也不會註冊金鑰。LINE 或本機有金鑰、收到加密訊息、解出金鑰，或出現金鑰世代訊號，
  都會讓該群組改回嚴格規則；收到加密訊息的紀錄存在 `storage.json`，重新啟動後仍有效。其他回覆
  一律取消這次傳送。文字、回覆、草稿和貼圖會以明文送出；傳給名單內群組的附件（媒體）仍會被拒絕。預設沒有這個檔案（名單為空），登入時讀取。
- **聯絡人和舊型多人聊天室。** daemon 記住聯絡人的 Letter Sealing 能力和公鑰。
  沒有紀錄時先協商，LINE 明確以 E2EE 錯誤拒收時，可依要求改用其他模式，最多嘗試三次。
  已知啟用加密的舊型多人聊天室（room）適用群組規則，沒有金鑰或加密紀錄時可能先送明文。
- **其他聊天室的媒體依 LINE 的加密協商結果傳送。** 圖片、影片與檔案在支援時使用端對端加密。
  只有 LINE 明確回覆 `E2EE_RETRY_PLAIN`，或表示收件者不支援 E2EE 時，daemon 才改用
  LINE 的一般 HTTPS 上傳，不使用端對端加密。網路、金鑰與驗證錯誤不會觸發這個備援。
  傳送端對端加密影片時，為了讓官方 LINE 客戶端能串流並驗證播放，OBS 上傳中繼資料會一併帶上影片檔名、容器
  MIME 類型以及分塊雜湊 sidecar（影片內容本身仍維持端對端加密）。
- **daemon 請求公開圖片時不會送出 LINE token。** daemon 用 token 跟 LINE 溝通，並把
  訊息和檔案送到 LINE。網頁版會先把操作和上傳檔案傳給 daemon。在你自己的電腦上，
  桌面通知會把聊天室名稱、傳送者和訊息預覽交給你的通知程式，通知程式可能會把它們
  留在通知紀錄裡。
- **沒開網頁版，就不會把訊息提供給網路。** 網頁版要設定 `ENIL_WEB_ADDR` 才會開啟。開啟
  之後，任何連得到那個位址、又有 web key 或有效瀏覽器 cookie 的人，都能讀你的訊息、
  替你傳訊息。位址是 Tailscale 位址時，擁有這台機器的 Tailscale 帳號名下、沒有 tag
  的裝置也能免 key 進入；設定 `ENIL_WEB_TAILSCALE_LOGIN=off` 可要求所有裝置都輸入 key。請綁在 Tailscale 位址上，不要用 `0.0.0.0`，也不要在同一 IP 上執行
  其他 HTTP 服務：瀏覽器會在不同 port 共用 cookie。登入連結也可能留在瀏覽器歷史紀錄，
  一般 HTTP 上的跨站登入檢查也不可靠。設定 `ENIL_WEB_PUBLIC_ORIGIN` 後，穿透通道可以
  用公開的 https 網址提供網頁：這時 web key 是任何知道網址的人面前唯一的門，
  Tailscale 免 key 登入會關閉，陌生人輸錯 key 也能讓登入暫時鎖住。替通道終止 TLS
  的一方看得到你的訊息、web key 和登入 cookie；通道也必須拒絕一般 HTTP，因為
  daemon 分不出它和 https。再設定 `ENIL_WEB_ACCESS_TEAM` 和 `ENIL_WEB_ACCESS_AUD`，
  你的 Cloudflare Access 規則放行的人就不用 web key，這時那條規則是唯一的門。
  能用網頁的人也能用同一個網址的 `/mcp`，讓 AI agent 有同樣的權限。它不用問你，就能
  讀你的訊息、圖片、檔案和群組成員名單、傳送文字、貼圖和檔案、提及別人、在聊天室之間轉傳圖片、
  影片和檔案、按表情、標記已讀、對所有人收回你的訊息，以及刪除 daemon 裡的訊息和聊天。它也能
  釘選、靜音、隱藏聊天、整理分類、修改和送出草稿、同步、新增和移除 profile，以及登入或登出 LINE。登入仍要你掃 QR 碼。讀到的內容會送到營運它的
  公司。檔案的內容直接放在它的請求和回覆裡，它不能指定 daemon 主機上的檔案。
  細節見
  [docs/web.zh-TW.md](docs/web.zh-TW.md)。
- **不把憑證放進 repo。** LINE session token 與金鑰存在
  `~/.local/state/enil/storage.json`（或 `$XDG_STATE_HOME/enil/` 下）。瀏覽器
  另外持有網頁版 cookie。

## daemon 被允許做的事

Deno 用 `daemon/enil-flags.sh` 裡一份固定的權限清單執行 daemon，清單以外的事一律
拒絕。`deno run` 和編譯好的執行檔用的是同一份清單。

| 權限 | 允許的範圍 | 原因 |
|---|---|---|
| 網路 | 任何主機 | FLEX 訊息和連結預覽可以指向任何 HTTPS 主機上的圖片，事先不知道會是哪些主機。 |
| 讀檔 | 任何路徑 | 你可以傳送任何你選的檔案，縮圖程式直接在原位置讀它。 |
| 寫檔 | 只有 state 目錄 | daemon 寫的所有東西，包括暫存檔，都在 `~/.local/state/enil/` 裡。 |
| 執行程式 | `dbus-monitor`、`wl-paste`、`ffmpegthumbnailer`、`ffmpeg`、`vips`、`omarchy-shell`、`notify-send`、`tailscale`（macOS 上含 `/Applications/Tailscale.app/Contents/MacOS/Tailscale`）、`deno`、`enil`，以及由 `enil-build.sh`／`enil-run.sh` 解析出的目前 daemon 執行檔路徑（`ENIL_RUN_SELF`） | 偵測睡醒、剪貼簿圖片、影片縮圖、把 HEIC 照片、網頁要顯示縮圖的超過 150 KB 圖片，以及 agent 要看的超過 1 MB 圖片轉成 JPEG、通知、Tailscale 擁有者驗證與 HTTPS 憑證申請／續期、原始碼模式前端打包，以及在 `enil` 或 `deno` 不在 `PATH` 時仍能啟動多帳號子 daemon。 |
| 環境變數 | `HOME`、`PATH`、`XDG_STATE_HOME`、`ENIL_*` 變數、`Q_DEBUG` 和 `NODE_DEBUG` | daemon 的設定、子程序搜尋路徑，加上兩個相依套件啟動時會讀的名稱。 |
| 系統資訊 | 無 | |

用 `deno run` 啟動的子行程只能寫入自己的 profile 目錄。編譯版的子行程與主行程使用同一份權限，
可以寫入整個狀態目錄。不同 profile 之間沒有獨立的檔案權限隔離。

`enil-ctl history <chat> --before <id> --refresh` 即使已有快取，也會向 LINE 補查一頁舊訊息並更新本機紀錄。
這項操作不會傳送已讀，也無法解除帳號限制。

## 其他網路請求

- 貼圖、大頭貼和媒體來自 LINE 的主機，或 LINE 交給 daemon 的網址。
- 群組成員名單使用各 client 共用的記憶體快取。快取命中時直接回覆；同一群組與 session
  的同時查詢共用一次網路請求。快取未命中時，使用獨立的佇列，最多同時查詢兩筆、
  排隊 16 筆，不占用媒體名額。Session 檢查與帳號限制處理仍然有效。
- 開啟 Cloudflare Access 登入時，daemon 會從 `<team>.cloudflareaccess.com` 取得你的
  team 的公開簽章金鑰，最多每小時一次，除非憑證指向未知的金鑰或取得失敗。不會送出
  帳號資料。
- FLEX 訊息可以指向任何公開 HTTPS 主機上的圖片，daemon 會把它們下載下來給面板顯示。
  那台主機看得到你的 IP 位址，也大致知道圖片是什麼時候被抓的。這個請求是單純的
  `GET`，不帶 cookie，也不帶 LINE token。daemon 拒絕 `http:` 網址，也拒絕解析到私有
  位址的主機。
- 可用來按表情的 LINE 表情貼清單來自 LINE 的貼圖小舖，每一組的內容則從 LINE 的公開 CDN
  下載，不帶 LINE token。只有在你打開那份清單，或用自己擁有的表情貼按表情時，daemon 才會查詢，
  結果保留一小時。查詢失敗後一分鐘內，按表情不會再查。清單過期時，按表情會先沿用舊清單，
  再於背景更新；帳號受限期間不會更新。
- 網頁版直接從 HTTPS 網址載入貼圖和貼圖包的小圖、訊息、表情回應與表情選擇器裡的
  LINE 表情貼、FLEX 圖片，以及
  官方帳號圖文訊息的圖片。那些主機看得到瀏覽器的 IP 位址和請求的網址；瀏覽器本身的第三方
  cookie 設定也會生效。播放貼圖音效時，也會以同樣方式從 LINE 的貼圖 CDN 載入，而且只在你
  點貼圖時才載入。
- 從群組點進一個人的聊天室，而本機沒有存過你們的訊息時，會向 LINE 查詢你和對方最新的
  訊息，對方不在聊天列表裡也一樣。每次登入期間每個人只查一次，查到空的也不再查。這和開啟
  聊天室是同一種讀取，依照已讀設定處理；帳號受限期間不會送出。連結和 Agent 不會觸發這個
  查詢。重新連線時，只有那個人的聊天室還開著、而且 LINE 還沒回覆過，才會再查。
- 群組事件（邀請、移出）會提到其他人。daemon 沒有的名字會和那一頁的發訊者一起，每批最多
  100 人向 LINE 查詢。被邀請或被移出的成員不會逐人查；整批查不到名字的發訊者或事件發起人，
  仍會逐人補查。每則事件最多查五個成員；其他人，以及 LINE 沒給名字的人，只顯示人數。帳號
  受限期間不會查。
- 在網頁版「設定」啟用 Web Push 後，daemon 會將加密後的 HTTP `POST` 推播內容（依 RFC 8291
  使用 `aes128gcm` 與 VAPID 驗證）傳送給瀏覽器的推播中繼服務（FCM、APNs、Mozilla、WNS 或
  Samsung）。除非啟用「隱藏預覽」，否則內容包含聊天室名稱、傳送者與訊息預覽。
- 當網頁版以 HTTPS 模式綁定在 Tailscale IP 上時，daemon 會呼叫 `tailscale cert`，向 Let's Encrypt
  申請並定期續期該機器的 tailnet 網域 TLS 憑證。
- `daemon/install.sh` 會以 git submodule 的方式從 GitHub 下載 linejs fork。
- daemon 第一次從原始碼啟動時，Deno 會從 JSR 和 npm 下載 `daemon/deno.json` 列出的
  相依套件，版本以 `daemon/deno.lock` 鎖定的為準，存進 Deno 的快取（預設是
  `~/.cache/deno`）。`install.sh` 最後會啟動 daemon，所以這一步發生在安裝的最後。
  之後再啟動都用快取。外掛更新後，Deno 只下載快取裡還沒有的版本。
  `deno task build` 會在建置時下載，編譯出來的 `enil` 執行檔已經包含這些套件，所以
  執行檔啟動時不會下載任何東西。
- 由原始碼啟動（`enil-run.sh`）或執行 `deno task build` 時，`daemon/enil-bundle.sh`
  會將前端腳本打包並寫入外掛目錄內不進版控的
  `daemon/web/public/js/app-bundle.js` 與 `daemon/web/public/js/app-bundle.js.map`。
  在冷 Deno 快取下，首次執行 `deno bundle` 會從 npm（`registry.npmjs.org`）
  下載對應平台的 `@esbuild` 執行檔至 Deno 快取（`--no-config` 不經由
  `daemon/deno.lock` 鎖定版號，版本依本機 Deno 而定）；之後啟動會重用快取，
  冷快取且離線由原始碼啟動則會退回 unbundled 模組。編譯後的 `enil` 執行檔在建置時即完成打包，
  執行期不下載任何套件。

## 存在磁碟上的資料

下列 daemon 檔案都在 `~/.local/state/enil/`（或 `$XDG_STATE_HOME/enil/`）。daemon
以 `0700` 建立這個目錄，每次啟動時都把目錄設回 `0700`、把 `storage.json` 設回
`0600`。這些權限能擋住這台電腦上的其他使用者，但擋不住以你的身分執行的程式。

QR 登入期間的憑證與金鑰變更先留在記憶體。認證及首次 profile 請求成功後，才連同
access token 原子發布完整的新 session。提交前登入失敗，原本的 session 存檔不變；
提交後的 token 輪替仍使用同一個即時儲存層。每次設定或刪除登入鍵（access token
`.auth`、`refreshToken`，或 access token 的到期時間 `expire`）或清空 session 檔的
寫入、每次發布 QR 登入，以及 `restriction.json` 的寫入或刪除，也會同步 state 目錄，
所以斷電不會讓登出刪掉的 token 回來。QR 登入發布之後，先前 session 的 client
（token 被保留的那種，例如 resume 因網路失敗）就不能再設定或刪除登入鍵、清空這個
檔案，或寫入它的請求計數，所以晚到的 token 更新不會把舊帳號的 refresh token 寫到
新登入旁邊。

| 路徑 | 內容 |
|---|---|
| `storage.json` | 你的登入 token、refresh token、E2EE 金鑰、登入憑證、聯絡人的 E2EE 公鑰，以及哪些聊天室使用 Letter Sealing。**這個檔案就是你的 LINE 帳號。** |
| `storage.json.corrupt-<時間>` | 不是有效 JSON、或內容不是 JSON 物件，而被移到一旁的 session 檔，裡面可能還有你的金鑰。daemon 在移動前先把它設為 `0600`；設不了時（例如檔案屬於別的使用者）會記一行 log，並照樣移走。daemon 不會刪除它，每次啟動都會把它設回 `0600`，設不了時會在 log 記下檔名。移動本身失敗時，daemon 會記一行 log，`storage.json` 維持原樣：恢復登入與登入會回報錯誤，之後每次嘗試都會再移一次。 |
| `storage.json.<pid>.<n>.tmp`（舊版為 `storage.json.<pid>.tmp`） | 寫入 session 時在改名前因當機中斷留下的檔案，內有整份 session，包括 token。daemon 每次啟動都會刪除這些檔案；刪不掉的會在 log 記下檔名並留著，下次啟動再試。 |
| `messages/<你的-mid>/<聊天室-mid>.jsonl` | daemon 看過的每一則訊息，一個聊天室一個檔案。釋放記憶體索引會保留磁碟上的歷史紀錄，壓縮時也會保留有效訊息和刪除標記。刪除聊天室時會終止舊封存工作，避免先前失敗的寫入在新檔案中恢復舊標記。 |
| `index.db`（`index.db-wal`、`index.db-shm`） | 從 `messages/` 建立的 SQLite 歷史分頁與 FTS5 搜尋索引，可從 JSONL 重建。資料庫也保存完整訊息、表情回應、收回與刪除標記、二進位訊息欄位以及快取的 Letter Sealing 解密明文。權限為 `0600`，不另加密。 |
| `eventlog.db`（`eventlog.db-wal`、`eventlog.db-shm`） | 持久化的單調遞增事件流（`seq` 水位線與近期事件），供各 Client 在 daemon 重啟後增量補齊，權限 `0600`。 |
| `eventlog.db.clear-pending` | 清除帳號事件期間使用的空白標記檔，權限 `0600`。清除完成前暫停事件回放與寫入。新 QR 登入必須先清除舊事件，才能儲存憑證。 |
| `media/` | 已歸檔的圖片、檔案、語音與影片原檔（預設自動下載所有收到的圖片、檔案、語音，以及標示大小大於零且不超過 50 MiB 的影片。大小未知或無效的影片仍可手動下載。`ENIL_MEDIA_AUTO_DOWNLOAD=all` 或 `ENIL_MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_MB=0` 可取消大小限制。`ENIL_MEDIA_MAX_AGE_DAYS` 和 `ENIL_MEDIA_MAX_MB` 控制保留期限與容量）、縮圖、依使用者需求擷取的 `albums/` 相簿檔案，以及等著送出的 `clipboard-*` 圖片。 |
| `media/albums/` | 使用者檢視相簿或相簿預覽時透過 LINE Moa（`channelId: 1375220249`）即時下載的相簿照片／影片，以權限 `0600` 原子儲存在 `media/albums/<chatMid>/<albumId>/<oid>`，並受 `ENIL_MEDIA_MAX_AGE_DAYS`／`ENIL_MEDIA_MAX_MB` 保留策略控管（遇限流／封鎖訊號同規立即停止）。 |
| `media/avatars/` | 大頭貼。 |
| `media/web-uploads/` | 從網頁版上傳，或經由 `/mcp` 傳來的檔案。daemon 回覆傳送結果後，bridge 會嘗試刪除；網頁不會再送出的上傳檔，也會由網頁要求刪除。殘留檔案超過 24 小時後，會在啟動時或之後每小時清掃。daemon 停止或刪除失敗時可能留得更久。 |
| `media/public-images/` | 貼圖與 FLEX 圖片。 |
| `state.json` | 聊天列表，以及每個聊天室最後一則訊息的預覽。閒置時每 90 秒原子替換一次快照。 |
| `events.json` | 最新 200 筆即時事件，包含最近訊息的完整內容。 |
| `drafts.json` | daemon 共用的聊天室草稿與 Agent 建議草稿佇列，會綁定目前登入帳號（`ownerMid`）並在登出或切換帳號時清除，權限 `0600`。 |
| `agent-rate-limit.json` | 記錄 Agent 外發送訊的時間戳記，供 CLI（`enil-ctl`）與 MCP（`enil-mcp`）共同執行 `ENIL_AGENT_RATE_LIMIT`，權限 `0600`。 |
| `sent-requests.json` | 哪一則 LINE 訊息對應你的哪一次傳送：只有訊息 id 與面板或網頁的傳送代號，沒有文字也沒有聊天室 id，權限 `0600`。項目 30 天後刪除，最多保留 2000 筆。傳送代號只留在本機，不會送到 LINE。 |
| `panel-drafts.json` | 打了但還沒送出的文字。 |
| `panel-stickers.json` | 最近用過的貼圖。 |
| `avatars.json` | 哪些版本的大頭貼已經下載過。 |
| `restriction.json` | 只在 LINE 限制帳號期間存在：限制代碼與開始時間，讓重新啟動後 daemon 不會自己登入。你同步、登入或登出時刪除；登入失敗、或登出時沒能刪掉 token，則保留。權限 `0600`。 |
| `names.json` | daemon 查過的聯絡人和聊天室顯示名稱，包括你替別人設的暱稱，讓 daemon 重新啟動後聊天室一打開就有名字，以及每個人是不是官方帳號。只有存它的那個帳號會讀它。daemon 每次啟動後，存下來的名字第一次被顯示時會在背景跟 LINE 確認一次；90 天都沒有聊天室顯示過的名字會被刪掉。 |
| `hidden.json` | 你隱藏的聊天室。 |
| `plain-groups.json` | 選用，只由你自己寫入：你確認過從未使用 Letter Sealing 的群組 mid（JSON 陣列）。登入時讀取，不存在或格式錯誤視為空（無法讀取或格式錯誤時會記一行 log，不含檔案內容），不是群組 mid 的項目會被忽略。刪除後重新登入即恢復嚴格的群組傳送規則。 |
| `categories.json` | 你的聊天室分類（你取的名稱和每個分類裡的聊天室），權限 `0600`。只存在這台電腦：不會送給 LINE，也不會讀取或更動你手機或 LINE 電腦版上 LINE 本身的聊天室分類。 |
| `deleted.json` | 僅限本機的刪除標記（依帳號記錄已刪除聊天室的截斷水位與已刪除單則訊息 id，權限 `0600`）。本機刪除只會清除本機 JSONL、`index.db`、草稿與媒體快取，不會影響 LINE 伺服器或其他裝置（與「收回」不同）。切換工作階段後會停止後續清理和事件發布，舊帳號已開始的操作仍可能完成。若刪除標記無法寫入，刪除會失敗，且不會清除任何資料。若刪除中斷，聊天室可能已隱藏，JSONL 與 SQLite 明文和媒體仍可能留在本機，刪除標記會記下這件事。daemon 下次啟動時，會在用戶端連線前清除這些資料，並保留刪除之後的新訊息；若訊息檔仍無法讀取或刪除，之後每次啟動都會再試。讀不到的訊息檔會保留，只有它記得的那些媒體快取也一起保留。舊版沒有這項紀錄，當時中斷的刪除不會重試。無法刪除的媒體快取檔會回報錯誤，之後依媒體快取上限清理。中斷的刪除可能留下草稿、釘選、分類等本機資料。索引搜尋、JSONL 備援搜尋和收回查詢都會排除已儲存的刪除標記涵蓋的紀錄。 |
| `sock` | 面板連線用的 socket。 |
| `lock` | 空檔案，防止第二個 daemon 啟動。 |
| `qr-<時間>.png` | 登入用的 QR 碼，只在畫面上顯示期間存在。登入結束時刪除；daemon 先停了的話，下次啟動時刪除。 |
| `web-push.json` | Web Push 的 VAPID 金鑰對與瀏覽器推播訂閱憑證，權限 `0600`。 |
| `tls/cert.pem`、`tls/key.pem` | Tailscale HTTPS 憑證與私鑰（`key.pem` 權限 `0600`）。 |
| `profiles/<名稱>/notices.json` | 子帳號寫入的通知標題與預覽，由主網頁伺服器的多帳號 Web Push 監看。該帳號登出 LINE 時清空（登出後立刻停止 daemon 也一樣），沒有已存 session 的啟動也會清空。 |
| `logs/debug.jsonl`（`logs/debug.1.jsonl`、`logs/debug.2.jsonl`） | 去識別化後的結構化本機除錯日誌（位於 `0700` 目錄下、檔案權限 `0600`，單檔 4 MiB × 3 份共 12 MiB 上限輪轉），彙整 daemon 與已驗證網頁／PWA 的除錯與錯誤事件（`ENIL_LOG_LEVEL`，預設 `info`）。自動遮罩 LINE `mid`、token、cookie、web key、PIN、QR 網址、家目錄路徑與訊息內文，絕不對外上報 telemetry。 |

每個瀏覽器也會存網頁登入 cookie、本機草稿、回覆目標、mention 和未確認的傳送，
為每個帳號保留從這個瀏覽器最近送出的 16 張貼圖編號，以及最近用來按表情的 16 個 LINE 表情貼編號，
在 IndexedDB 保留最近聊天和歷史訊息的離線副本，並可能在媒體快取裡保留縮圖和大頭貼。
確認持久回放有缺口時，瀏覽器會清除目前設定檔中該帳號所有聊天室的歷史快取，包含未開啟的聊天室，
並保留草稿和待送訊息。清除失敗時，分頁會阻止讀取舊歷史，並在下次存取快取時重試。
`localStorage` 的鍵包含設定檔和帳號識別碼。待清除標記含隨機值，若已知回放位置，
也會記錄啟動識別碼、事件串流識別碼及序號，供多個分頁辨識同一個缺口。標記不含訊息內容。
IndexedDB 交易成功後移除標記，清除本機快取成功後也會移除對應標記。帳號的歷史快取中繼資料
會保留清除版本，避免其他分頁寫回舊資料。這些分頁仍能將收回與刪除事件直接套用到儲存的紀錄。
同一筆交易會更新快取版本。每個設定檔中的各帳號最多保留最近 1,000 筆收回或刪除的事件位置及
變更前後的版本，不含訊息內文。新歷史快取也可記錄該聊天室已完成刪除或帳號快取清除時的
事件位置，用來辨識聊天室重新出現後的資料。
漏接事件的分頁無法藉由處理後續事件跳過缺漏。首次寫入歷史前，
即使快取為空，也會用獨立交易預留版本。IndexedDB 套用收回或刪除失敗時會重試一次，
再次失敗就將該帳號的離線歷史標為待清除。
若瀏覽器阻止儲存標記，重試保護只在目前頁面有效。
每個聊天室的草稿和每筆未確認的傳送各自儲存，讓各分頁獨立更新。
連線期間，網頁版會在輸入法組字完成後將確認的文字同步到 daemon 的 `drafts.json`，並可檢視、
編輯、忽略或核准送出 Agent 的建議草稿。「離開網頁」會清除 cookie，但不會清除那些草稿和貼圖編號，
也不會撤銷已複製的 cookie。網頁收到 LINE 登出狀態時，會清除瀏覽器裡該帳號的草稿和貼圖編號。請在每個裝置的瀏覽器清除該網站資料與瀏覽器快取，才能移除本機資料；要撤銷
已複製的 cookie，請更換 web key 並重啟 daemon。

選用的終端機前端（`tui/`）透過 `sock` 跟 daemon 溝通，不會寫進 daemon 的 state 目錄。
它自己的檔案放在 `~/.local/state/enil-tui/`（或 `$XDG_STATE_HOME/enil-tui/`，目錄 `0700`、
檔案 `0600`）：收合的清單分區、最近用過的貼圖。聊天室分類放在 daemon 的 `categories.json`，
跟面板、網頁共用；改版後第一次啟動時，TUI 會把舊的 `enil-tui/categories` 搬進 daemon
再刪掉。它自己不對 LINE 發請求，一切都經過 daemon。刪掉那個目錄就清掉它的檔案。

訊息怎麼存：

- daemon 執行期間收到的訊息會以解密後的內容儲存，開啟 Letter Sealing（端對端加密）
  的聊天室也一樣。
- 你打開聊天室或往回捲時，daemon 從 LINE 抓回來的舊訊息照 LINE 傳來的樣子儲存。
  開啟 Letter Sealing 的聊天室存的是密文。daemon 解開這樣的訊息之後，會把解密後的
  內容存在旁邊，下次打開就不必再解一次。不論哪一種，能解開它的金鑰都在同一個目錄的
  `storage.json` 裡。
- 訊息檔只會往尾端追加。訊息被編輯後，daemon 之後讀到的都是新版本，但舊版本和它
  解密後的內容會留在檔案裡，直到 daemon 下一次重寫這個檔案（檔案行數大約達到實際
  用到的兩倍時才會重寫）。
- 有人收回訊息時，daemon 會把它標成已收回，原本的內容還留在磁碟上（`index.db`
  將 `recalled_text` 排除在一般搜尋與歷史畫面外，僅能透過明確啟用的 `recalled`
  指令查閱）。收回後才完成解密的內容也遵守這項規則。對既有的第 2、3 版索引，
  daemon 會標記含有收回訊息的聊天室，與本機 JSONL 核對一次，包含已有過期原文的紀錄。
  接受新寫入前，daemon 會在同一筆交易中先把既有收回原文暫存到 `index.db` 的
  `unverified_recalls`，並在 `index_repairs` 記錄修復標記。搜尋、歷史與收回查詢都不會讀取
  暫存副本。核對時若 JSONL 提供原文，或密文版本與索引原文相符，就會移除副本。
  若稍後才完成解密，必須等版本相符的明文寫入 JSONL 後才移除副本。無法核對的副本會
  跨重建保留，刪除訊息或聊天室時一併移除。若結構驗證通過後修復失敗，
  SQLite 會回滾交易，daemon 在下次開啟時重試。若 SQLite 確認資料庫損壞或格式無效，仍會
  重建索引。索引在替換密文前保留原本已核對的原文與版本，供追加失敗時復原。修復只用本機資料。
- Agent 介面（`enil-ctl`、`enil-mcp`）提供 fail-closed 護欄：
  `ENIL_LOCK_PROFILE`、`ENIL_READONLY=1`、`ENIL_AGENT_DRAFT_ONLY=1`、
  `ENIL_ALLOW_CHATS`、`ENIL_AGENT_RATE_LIMIT`，以及僅限本機迴路的 `--webhook`
  位址（`127.0.0.1`、`localhost`、`[::1]`）。`ENIL_ALLOW_CHATS` 限制 agent 能寫到哪裡，不限制
  它能讀什麼：它仍然可以把在其他聊天室讀到的內容轉傳或引用到允許的聊天室。這些護欄不限制
  網頁位址上的 `/mcp`。

`media/`（包含 `media/albums/`）預設永久保留已歸檔的媒體（`ENIL_MEDIA_MAX_AGE_DAYS=0`、
`ENIL_MEDIA_MAX_MB=0`），已存在磁碟上的檔案即使超過 LINE 伺服器的 7 天保留期
仍可開啟；設定大於 0 的天數或容量上限即可恢復自動從最舊檔案開始清理。
除了即時推播與打開過的聊天室外，daemon 也會在登入後於背景低速補抓
`messages/` 裡尚未超過 7 天有效期的歷史媒體原檔與縮圖（每次登入執行一輪、
逐筆節流，遇到限流或停權訊號即刻停止）。
`media/public-images/` 仍會清理超過 14 天或超過 500 MB 的快取；
`media/avatars/` 沒有天數限制，上限 20 MB。`clipboard-*` 圖片在送出之後就會被
daemon 刪掉，不管送出成功或失敗。

外掛不加密這些檔案。任何能以你的身分讀這個目錄的人，都讀得到你的訊息。請把它排除在
備份與檔案同步之外。

在本機保留歷史紀錄是刻意的取捨。面板的行為跟桌面版 client 一樣：重開之後歷史紀錄還在，
媒體也不必再跟 LINE 要一次。代價是訊息內容跟能拿到這些訊息的 session 金鑰放在同一顆
磁碟上。

## 移除你的資料

- **在面板或網頁登出 LINE** 就會結束 session。daemon 會請 LINE 結束 session，並從
  `storage.json` 刪掉登入 token 相關的欄位（`.auth`、`refreshToken`、`expire`）。
  E2EE 金鑰、登入憑證、訊息歷史、存下來的名字和媒體都還留在磁碟上。欄位刪不掉時
  （例如檔案不能寫入），登出會回報錯誤，token 會留在 `storage.json`。送出登出的面板或
  網頁會把這個錯誤顯示在登入畫面上，並提供再登出一次和略過的按鈕。只有那個面板或網頁會
  留著它，而且只在記憶體裡：網頁關掉或重新載入就沒了，面板要重新啟動才會消失。之後從同一個
  面板或網頁登出成功，或是登入成功，也會清掉它。排除原因後再登出一次，或停掉
  daemon，再從 state 目錄手動刪掉 `storage.json`。這樣也會刪掉 E2EE 金鑰和
  登入憑證，下次登入會重新產生。daemon 關閉時，會等登出完成最多 2 秒（關閉期間才送來的
  登出也算），並拒絕新的登入；被截斷的登出會把 token 留在 `storage.json`。登出一開始，
  該 session 只會送出登出請求本身，登出完成後就不再送出任何請求；已開啟的 push 連線
  也會停止送出。daemon 關閉時，已登入的 session 也只能送出登出請求。這適用於所有帶
  session token 的請求。大頭貼和貼圖資訊是從 LINE 的公開 CDN 下載，不帶 token；面板顯示的
  貼圖和 FLEX 圖片也一樣，從各自的網址下載。登出或關閉開始後，甚至登出結束後，這類下載
  仍可能送出。其中包括已經排定的下載；登出或關閉開始時已在進行的工作所要求的下載，例如
  聊天列表更新、一頁歷史訊息，或被登出取消的登入；以及關閉期間你打開的聊天或貼圖選擇器
  所要求的下載。
- **要移除一個額外 profile 和它的資料**，執行 `enil-ctl profiles remove <name> --purge`。
  daemon 會先停掉該 profile 的 daemon（送 SIGTERM，5 秒後再送 SIGKILL），等它結束後
  才刪除 `profiles/<name>/`，因為它在關閉時還會寫入狀態和訊息。如果它沒有結束，或目錄
  刪不掉，profile 仍會從清單移除，指令會回報錯誤，目錄（包括 session 金鑰）會留在磁碟上；
  等該 process 結束後再手動刪除。在目錄刪掉之前，用同一個名稱新增 profile 時會先刪掉這個
  目錄，刪不掉就拒絕新增。daemon 只在重新啟動前記得這件事；重新啟動後，同名的新 profile
  會沿用這個目錄和裡面的 session 金鑰。如果 profile 清單本身存不進磁碟，移除和刪除資料
  照樣進行，指令會回報這個錯誤；刪除資料也失敗時，兩個錯誤一起回報。排在它之前的存檔可能
  已經記下這次移除；沒有的話，磁碟上的清單原本列著這個 profile，在下一次會存下清單的變更
  成功之前，它都還列在上面。daemon 若在那之前重新啟動，這個 profile 可能會回到清單；除非
  磁碟上的清單已記下它被停止，它的 daemon 也會再啟動。這時如果原本的 session 金鑰還在
  磁碟上，它會沿用這些金鑰。要結束它的 LINE session，請先讓該 profile 登出。
- **停止 profile**（`enil-ctl profiles stop <name>`）和不加 `--purge` 的移除，也用同樣
  方式停掉它的 daemon：送 SIGTERM，5 秒後再送 SIGKILL。停止指令不等它結束就回覆；不加
  `--purge` 的移除會等它結束，並把 `profiles/<name>/` 留在磁碟上。停止之後如果 profile
  清單存不進磁碟，profile 照樣會停止，指令會回報錯誤；除非排在它之前的存檔已經記下這次
  停止，在下一次會存下清單的變更成功之前，磁碟上的清單仍記著它是啟用的；主 daemon 若在
  那之前重新啟動，這個 profile 可能會再啟動。啟動 profile 時清單存不進磁碟，profile 照樣
  會啟動，指令會回報錯誤；但如果它的 daemon 無法啟動，或在這次啟動完成之前有停止、移除或
  主 daemon 的關閉，profile 就不會啟動，錯誤訊息會說明這點。已啟動的 profile 在下一次存檔
  成功之前若重新啟動主 daemon，它可能不會啟動。daemon 無法啟動的 profile 仍是啟用的：下一次會
  存下清單的變更會把它記成啟用，之後重新啟動主 daemon 就會啟動它。新增
  profile 時清單存不進磁碟，則不會新增，也不會啟動它的 daemon；但如果排在它之前的存檔已經
  記下這次新增，在下一次存檔成功之前重新啟動主 daemon，清單上可能會有這個 profile，並啟動
  它的 daemon。`profiles/<name>/` 會留在磁碟上。
  主 daemon 自己關閉時，關閉本身只對各 profile 的 daemon 送 SIGTERM；幾秒前才被停止的
  profile 仍可能收到那次停止送出的 SIGKILL。用 `enil.service` 執行時，`systemctl stop`
  的時候，以及主 daemon 每次自己結束時（當掉或正常結束），systemd 都會對這個 service
  還留著的每個 process 送 SIGTERM，超過停止逾時仍在跑的會收到 SIGKILL
  （`KillMode=control-group`，也就是預設值）。systemd 預設的逾時是 90 秒；Omarchy 把 user
  service 的逾時設成 2 秒，和 daemon 自己關閉的時間上限相同。主 daemon 自己結束後，
  `Restart=always` 會再啟動它，它會啟動磁碟上的清單裡所有啟用的 profile。
- **要全部移除**，先登出。在 Omarchy 上照[解除安裝](README.zh-TW.md#解除安裝)的步驟
  停掉 daemon 並刪掉 state 目錄。在 Mac 上依 [docs/web.zh-TW.md](docs/web.zh-TW.md#在-mac-上執行)
  停掉 launchd agent，再刪除 `~/Library/LaunchAgents/io.github.frankekn.enil.plist`、
  `~/Library/Logs/enil/` 和它的 state 目錄。請清除各裝置的網站資料和瀏覽器快取、在瀏覽器「設定」關閉 Web Push（或清除網站權限）以撤銷推播訂閱，
  並在手機 LINE 的已登入裝置清單裡移除這台裝置。刪除 state 目錄也會一併移除 `web-push.json` 與 `tls/` 金鑰。
- **只想清掉訊息歷史**，要先停掉 daemon。daemon 會把最近的聊天室留在記憶體裡，可能會
  再寫回去。在 Omarchy 使用預設 state 目錄時（若之前曾本機刪除聊天室或訊息，一併移除 `deleted.json` 才能重新向 LINE 拉回歷史紀錄）：

  ```bash
  systemctl --user stop enil
  rm -rf ~/.local/state/enil/messages ~/.local/state/enil/index.db* ~/.local/state/enil/eventlog.db* ~/.local/state/enil/deleted.json
  systemctl --user start enil
  ```

  在 Mac 上，先依 [docs/web.zh-TW.md](docs/web.zh-TW.md#在-mac-上執行) 停止
  launchd agent，刪除它的 state 目錄中的 `messages/`、`index.db*`、`eventlog.db*` 和
  `deleted.json`，再重新執行 bootstrap 和 kickstart。daemon 會重新跟 LINE
  抓歷史紀錄，從頭建立新的本機副本。
