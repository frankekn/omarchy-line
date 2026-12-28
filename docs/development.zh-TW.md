# 開發

[English](development.md)

這一頁寫給要改程式的人。兩半怎麼搭在一起請看 [architecture.zh-TW.md](architecture.zh-TW.md)，
兩半之間的契約請看 [protocol.zh-TW.md](protocol.zh-TW.md)。pull request 的規則在
[CONTRIBUTING.zh-TW.md](../CONTRIBUTING.zh-TW.md)。

## 準備 checkout

```bash
git clone https://github.com/frankekn/omarchy-line.git
cd omarchy-line
git submodule sync -- daemon/vendor/linejs
git submodule update --init
```

daemon 需要 [Deno](https://deno.com) 2。面板的測試需要 Node.js。按鍵測試需要
`qt6-declarative` 裡的 `qmltestrunner`，沒裝的話會直接跳過。如果 Qt 工具放在
`/usr/lib/qt6/bin`，請將該目錄加入 `PATH`，讓按鍵測試和 `qmllint` 找到工具。

## 跑檢查

開 pull request 之前，在 repo 根目錄跑下面這些。每一個都必須以 0 結束。

```bash
(cd daemon && deno task check && deno task no-any && deno task lint && deno task lint:architecture && deno task lint:docs && deno task fmt && deno task test)
node tests/qml/run.js
python3 tests/qml/supervisor_test.py
tests/qml/keytest/run.sh
python3 daemon/stub_test.py
omarchy plugin validate .
qml_imports="$(mktemp -d)"
ln -s /usr/share/omarchy/shell "$qml_imports/qs"
qmllint -I "$qml_imports" Panel.qml LinePanel.qml LineWindow.qml qml/*.qml
rm -rf -- "$qml_imports"
```

- `deno task check` 做 daemon 的型別檢查。`deno task no-any` 和 `deno task lint`
  不允許 `any`。`deno task fmt` 檢查格式。`deno task test` 跑 daemon 的測試：它
  import `panelserver.ts` 測 socket 分派，還留在 daemon 程式碼裡的純函式則用
  `// enil:*` 標記切出來單獨測。
- `deno task lint:architecture` 檢查正式程式的模組依賴、受限制的函式呼叫與測試隔離。
  在 `daemon/` 先執行這項檢查，再跑完整套件。檢查使用 Deno 內建的 lint API 和模組依賴圖，
  `deno task test` 也會執行同一組測試。`architecture_test.ts` 檢查模組依賴，
  `ownership_test.ts` 檢查常見呼叫方式、明寫的 RPC 名稱與 SQL 寫入。
  `test_isolation_test.ts` 檢查已知會寫入狀態的匯入項目，以及 `deno.json` 和 workflow 的指令。
  靜態檢查無法驗證所有執行期的間接呼叫，也無法攔截在終端機手動輸入的指令。
- `deno task lint:docs` 預設比對工作目錄和 `HEAD`，包含尚未追蹤的 Markdown。
  也會獨立檢查暫存區，避免翻譯只改在工作目錄時仍能通過單語提交。若要包含分支上已提交的變更，在 `daemon/` 執行
  `deno task lint:docs "$(git merge-base HEAD origin/main)"`。CI 會比對 PR 合併結果與基底提交，
  或比對推送前後的提交。找不到基底時檢查會失敗。手動執行及初次推送會檢查現有文件配對。範圍見
  [CONTRIBUTING.zh-TW.md](../CONTRIBUTING.zh-TW.md)。
- `node tests/qml/run.js` 從 `Panel.qml` 切出函式本體來跑，也檢查 `qml/` 的綁定。
  不需要 daemon、socket 或 state 目錄。
- `python3 tests/qml/supervisor_test.py` 用離屏 Quickshell、假的 systemctl、socket 與
  state 測試恢復流程；沒裝 Quickshell 就略過，不會操作真實服務或 LINE 帳號。
- `tests/qml/keytest/run.sh` 在 offscreen 的 `qmltestrunner` 下跑面板的 QML 測試：
  登出按鍵路徑、連結提示的 binding loop、工具列塞得進窗格、分類區段、row model、
  焦點規則、燈箱攔截滑鼠事件、圖片註冊與滾輪事件轉送。最後三項直接載入外掛的
  QML 元件。
- `python3 daemon/stub_test.py` 拿 stub 對照協定，在自己的暫存 `XDG_STATE_HOME` 裡跑。
- `omarchy plugin validate .` 和 `qmllint` 需要本機的 Omarchy shell。暫時建立的
  `qs` 連結讓 `qmllint` 能找到 QML import 的正確根目錄。

這些都證明不了畫面是對的。改完之後要在實機上確認：

```bash
omarchy restart shell                 # 改了 QML 之後
systemctl --user restart enil         # 改了 daemon 之後
```

`omarchy plugin validate` 不接受外掛資料夾裡有任何 symlink。有兩個決定讓 submodule
放進來之後它仍然能通過：`daemon/deno.json` 把 `nodeModulesDir` 設成 `"none"`，所以
不會出現 `daemon/node_modules/` 的 symlink；fork 根目錄的 `README.md` 是真正的檔案，
不是 symlink。要動其中任何一個之前先想到這一點。

## 測試隔離與故障案例

測試要寫入 daemon 狀態時，請使用一次性的目錄。先匯入 `statehome_helper.ts`，
再匯入執行期模組，讓設定讀到隔離的 `XDG_STATE_HOME`。也可以在獨立子程序匯入模組前
設定自己的狀態目錄，並將寫入權限限制在該目錄。不要用 `deno test --parallel` 跑 daemon
套件。工作執行緒共用程序環境變數，其中一個還原舊值時，另一個可能寫入真實帳號目錄。
使用合成資料測試故障，在 `finally` 還原替換過的 API。

| 修改範圍 | 驗證案例 | 相關測試 |
|---|---|---|
| 登入與背景工作 | 請求中登出、切換帳號、受限後手動解除 | `stoplogin_test.ts`、`modules/session_lifecycle_test.ts`、`refreshsession_test.ts` |
| 封存與索引 | 部分讀取、寫入失敗、鎖定或交易回滾、重啟、重建後的收回和本機刪除 | `store_test.ts`、`index_test.ts`、`modules/deletecleanup_test.ts` |
| 事件回放 | 缺口、損毀資料、登出中斷、帳號隔離 | `eventlog_test.ts`、`modules/eventlog_clear_test.ts`、`web/bridge_replay_test.ts` |
| 媒體 | 最後一個訂閱者取消、過期回覆、重連後重試 | `mediacache_test.ts`、`media_archive_test.ts`、`web/controller_recovery_test.ts` |
| 瀏覽器 | 延遲回覆、靜默重連、慢速連線、輸入法、多分頁與捲動位置 | `web/sync_engine_test.ts`、`web/ui_test.ts`、兩種瀏覽器的 `tests/web/run.js` |
| QML | 離屏鍵盤操作、supervisor 恢復、stub 互動 | 上面的面板指令 |

表內測試除 `tests/web/` 外都以 `daemon/` 為基準。優先直接匯入模組測試。若修改由測試
切出原始碼的函式，請檢查所有擷取該函式並提供依賴的測試環境，並保留重現故障的行為測試。

## 用 stub 跑面板


只要有東西照這個契約寫檔案與監聽 socket，這個外掛就能用，不一定要是這個 daemon。
`daemon/stub.py` 就是這樣一個東西：純標準庫的假 daemon，餵假資料給面板，讓人不用真的
LINE session 也能改 UI。

```bash
XDG_STATE_HOME=/tmp/enil-stub daemon/stub.py              # 已登入
# 未登入，可以試 QR 流程
XDG_STATE_HOME=/tmp/enil-stub daemon/stub.py --logged-out
XDG_STATE_HOME=/tmp/enil-stub daemon/stub.py --fixture busy
```

`--fixture` 有八個：`default`（`u`／`c`／`r` 各一個以上的聊天室，訊息涵蓋純文字、
多行、E2EE 解密失敗、圖片、影片、檔案、貼圖、FLEX、系統事件、自己發的、收回的、
過期的檔案）、`empty`（空清單）、`busy`（200 個聊天室，看清單捲動與搜尋）、
`notify`（就是 `default`，但開起來就已經有一筆 `wanted`，直接看「從通知點進來」
長什麼樣）、`official`（`default` 加上兩個官方帳號的 1:1 聊天室 `ustub-oa-shop`、
`ustub-oa-bank`，這兩列帶 `official: true`，可以看到「官方帳號」區段；沒放進 `default`，
是因為沒釘選也沒分類的官方帳號聊天室會落進那個區段，而 `tests/web/categories.js`
這類測試釘的是 `default` 那份沒有任何區段的清單；stub 只在這兩個 mid 上掛 `official`，
而且都是 `u…` mid）、`media`（`default` 加上群組 `cstub-photos`，裡面有橫跨約 75 天的
150 則圖片和影片，用來看照片和影片頁），以及 `demo-en` 和 `demo-zh`（README 的截圖，見[截圖](#截圖)）。`history`
會照 `before` 翻頁，`markRead` 會清未讀，`send` 會回一則 echo（`mentions` 照 daemon
那套驗過再掛回去），`sendFile` 對 `r…` 回跟 daemon 一樣的中文錯誤，`download` 對收回／
過期的訊息也是。`members` 對群組回假名單、對 1:1 和 room 回跟 daemon 一樣的中文拒絕；
`default` 裡有一則帶 @全部和 @某人的訊息，前面還放了一個表情符號，位移才會真的踩到
UTF-16 那個單位。

兩階段剪貼簿指令也在：stub 沒有剪貼簿，所以 `probeClipboardImage` 一律回一張畫出來的
假 PNG 的 `stage`，再交給 `sendClipboardImage` 送出（IMAGE，縮圖走 `preview`）；
探測時多加一個真 daemon **沒有**的 `empty: true` 才回「剪貼簿裡沒有圖片」，
不然面板那條「沒東西可以貼」的路只能靠清空真的剪貼簿才走得到。`sendFile` 的
`contentType` 也照 daemon 那套從副檔名判（IMAGE／VIDEO／FILE），影片不給 `mediaPath`，
太大的那三句拒絕也一模一樣。這是唯一不用真的準備一個 1 GB 檔案就能看到那句話的地方
（測試用的是 sparse 檔）。

`reply`／`react`／`unsend` 三個指令也都在，而且會照樣寫 `events`：`send` 和 `reply`
會補一筆 `message` 事件（真的 daemon 是 LINE 把自己送出的訊息推回來），兩秒後再補一筆
`read` 並把 `readBy` 掛上去。沒有這個「假的對方」，面板的「已讀」根本沒東西可以測。
`react` 換的是整串 `reactions`（不是差異），`unsend` 只肯收回 `ME` 送的那幾則。
fixture 裡本來就有帶 `replyTo`（含一則只有 `id`、引不到原文的）、`reactions` 和
`readBy` 的訊息。

貼圖也在：`stickers` 回兩個假的貼圖包（一包靜態、一包動態，`url` 是真的 CDN 路徑），
`sendSticker` 的兩句拒絕跟 daemon 一模一樣，送出去會是一則 `contentType: "STICKER"`、
帶 `stickerUrl` 的訊息事件。

`image` 也在，而且非有不可：面板只讀本機檔，少了它貼圖格、貼圖選單、FLEX 預覽和燈箱
在 stub 底下全是破圖。stub 沒有網路，所以圖是畫出來的。一個網址一個檔（sha256 命名、
跟 daemon 同樣放 `media/public-images/`、不帶副檔名），問幾次都是同一條路徑，`#` 後面
那半跟 daemon 一樣先丟掉。不是 `https://`、帶帳號密碼、或解析不出來的網址，回的是跟
daemon 一字不差的 `圖片下載失敗`。

大頭貼也在：一部分聊天室和送出者有 `avatarPath`／`fromAvatar`（`media/avatars/` 底下
畫出來的假圖），一部分故意沒有，因為沒有大頭貼的那一列面板一樣要畫得出來。

`hide`／`unhide` 也在（跟 daemon 一樣不看有沒有登入），被隱藏的那幾間會在寫 state 的
當下帶上 `hidden: true`：沒有它，右鍵選單、搜尋才找得回來、以及「隱藏之後不算未讀」
這幾條路在沒有 LINE session 的時候一條都走不完。stub 記在記憶體裡（它跟著暫存的
state 目錄一起丟掉），不寫 `hidden.json`。

stub 多一個真 daemon **沒有**的指令 `poke`：`{"cmd":"poke","chat":"<mid>"}` 會寫一筆
`state.wanted`，等同於「使用者點了那間聊天室的通知」。真的 daemon 是從 `notify-send`
的 action 走到這一步的，需要通知伺服器、一則通知和一個人去點它，開發時驅動不了。

`python3 daemon/stub_test.py` 把這些形狀釘在 [protocol.zh-TW.md](protocol.zh-TW.md) 的契約上（純標準庫，跑在自己的暫存
`XDG_STATE_HOME` 裡）。

**別讓 stub 指到真的 state 目錄**，它會蓋掉 `state.json`。

## 開發網頁版

網頁版的程式在 `daemon/web/`：

| 路徑 | 內容 |
|---|---|
| `server.ts` | 路由，以及 `daemon.ts` 呼叫的 `startWeb`。 |
| `auth.ts` | web key、cookie 和同源規則。 |
| `bridge.ts` | 一條瀏覽器 WebSocket 對應一條 daemon socket 連線，並推送 `state.json` 的變動。 |
| `files.ts` | `/api/file`（媒體快取和登入 QR）和 `/api/upload`。 |
| `http.ts` | 安全標頭和簡單的回應。 |
| `public/` | 網頁本身：`index.html`、`app.css`，以及 `public/js/` 裡的原生 ES module，沒有建置步驟。 |

`public/js/` 裡的 `protocol.js`、`text.js`、`drafts.js`、`connection.js` 和
`i18n.js` 等輔助模組可由 `ui_test.ts` 在 Deno 裡直接 import 測試，不需要瀏覽器。
`controller-*.js` 負責改共用的 model，`view-*.js` 負責畫面，
`app.js` 把它們組起來。伺服器只提供 `public/js/<name>.js` 這一層，不支援子目錄。

伺服器啟動時會將網頁資源與依內容計算的 ETag 存成快照。修改 HTML、CSS 或 JavaScript
後請重啟 web server；瀏覽器重新載入時會重新驗證快取。API 回應使用
`Cache-Control: no-store`；只有登入後由 `/api/file` 取得的媒體和登入 QR，瀏覽器
可以私下保留一天。
HTML 回應（包括 304）會在載入模組時預載 `/api/session`，session 仍是 `no-store`。
啟動時網頁只在 session 確認 cookie 後才開 WebSocket；session 檢查失敗時，登入畫面
會顯示連線錯誤。如果 socket 在第一個 frame 前關閉，網頁會在重連時再檢查 session。
確認 session 已失效時會停止重連，保留原頁並顯示登入連結。使用者可在點擊連結前複製
輸入框草稿；已存入瀏覽器的草稿在重新登入後仍可使用。網路錯誤則維持原本的重連間隔。

不用 LINE 帳號，接 stub 跑網頁：

```bash
cd daemon
stub_state="$(mktemp -d)"
set -m
XDG_STATE_HOME="$stub_state" ./stub.py &
stub_pid=$!
XDG_STATE_HOME="$stub_state" ENIL_WEB_ADDR=127.0.0.1:18470 \
  ENIL_WEB_KEY=devkey-0123456789abcdef deno run --frozen -A web/server.ts &
web_pid=$!
```

然後開 `http://127.0.0.1:18470/?key=devkey-0123456789abcdef`。
用完後停止兩個 process group，並刪除它們的暫存 state：

```bash
kill -- "-$web_pid" "-$stub_pid"
wait "$web_pid" "$stub_pid" 2>/dev/null || true
rm -rf -- "$stub_state"
```

`deno task test` 會連同 `web/server_test.ts` 和 `web/ui_test.ts` 一起跑。

stub 的 socket 也接受 `{"cmd":"poke","chat":"cstub-family","text":"hello"}`，
用來加入一則收到的文字訊息。不帶 `text` 時，`poke` 維持上面說的通知交接行為。

瀏覽器測試會各自啟動 stub 和 web server，並使用暫存的 state 目錄。stub 的外部貼圖和
FLEX 圖片網址會以本機 fixture 回覆。在 repo 根目錄安裝 Playwright 的 Chromium 後，
可以執行全部測試，或只指定要跑的 suite：

```bash
npx --yes playwright@1.64.1 install --with-deps chromium
deno run -A tests/web/run.js
deno run -A tests/web/run.js media mentions
```

設定 `CHROMIUM=/usr/bin/chromium` 可以改用本機 Chromium。harness 預設選一個空的
port；設定 `ENIL_WEB_TEST_PORT` 可以指定 port。成功時會刪除暫存 state，失敗時會留下
截圖和 log。非預期的 console error 和所有 page error 都會讓測試失敗；少數符合條件的
預期瀏覽器訊息除外。
設定 `ENIL_WEB_TEST_TMPDIR` 為現有目錄，可以把暫存 state 放在該處，而不是系統的
暫存目錄。請使用短路徑，讓測試目錄內的 Unix socket 路徑不超過系統上限。
啟動認證的獨立測試使用相同設定：

```bash
deno run --frozen -A tests/web/boot-rtt.js
```

`run.js` 沒有參數時會執行所有已註冊的套件。要比照 CI，請安裝相同版本 Playwright 的
WebKit，並執行瀏覽器套件和啟動測試。

```bash
npx --yes playwright@1.64.1 install webkit
ENIL_WEB_BROWSER=webkit deno run --frozen -A tests/web/run.js
ENIL_WEB_BROWSER=webkit deno run --frozen -A tests/web/boot-rtt.js
```

預設是 Chromium；`CHROMIUM` 只會改變 Chromium 的執行檔。WebKit 的手機 context
使用 iPhone 13 設定和各 suite 指定的 viewport。兩種瀏覽器都透過 IPv4-mapped IPv6
loopback 位址連接 IPv4 listener，因此機器必須支援該位址。在受支援的 Linux 發行版，
Playwright 的 `install --with-deps webkit` 可以安裝所需的系統套件。

真 daemon 的 smoke test 也使用空的暫存 state 目錄，不含 LINE 帳號。它用
`enil-run.sh` 啟動原始碼，並在暫存副本中編譯執行檔。編譯後會移除副本的網頁檔案，
再檢查執行檔內的頁面、session、socket 和上傳，不會啟動 LINE 登入：

```bash
deno run -A tests/web/realboot.js
```

同樣可以設定 `CHROMIUM`、`ENIL_WEB_TEST_PORT` 和 `ENIL_WEB_TEST_TMPDIR`。
原始碼測試要求 `enil-run.sh` 會選用 Deno，而不是現有且符合目前版本的 `daemon/enil`
執行檔。成功時會刪除暫存 state；失敗時會保留 state 和 log。

要檢查 daemon 將 state 立即送到瀏覽器，可執行以下獨立測試。它使用空的暫存
state，並且不登入 LINE：

```bash
deno run --frozen -A tests/web/state-notify.js
```

要檢查檔案描述符耗盡後 daemon 與 listener 的復原：

```bash
ENIL_WEB_TEST_PORT=18475 deno run --frozen -A tests/web/fd-exhaustion.js
```

測試會以空的暫存 state 啟動另一個 daemon，將描述符上限設為 256，開啟閒置連線直到
達到上限，再關閉連線並檢查 web 和 daemon socket。不會登入 LINE。安裝用的 launchd
和 systemd 設定將上限設為 8192。

要以手機大小的 viewport 對 stub 量測網頁載入：

```bash
CHROMIUM=/usr/bin/chromium ENIL_WEB_TEST_PORT=18470 \
  deno run --frozen -A tests/web/loadperf.js
```

腳本用 Chromium 模擬 150 和 300 毫秒延遲、5 Mbps 頻寬，量測冷、熱快取載入並
開啟 stub 聊天室，回報回應數量、傳輸位元組和 runtime import 圖的深度。腳本會量測
未登入的首次載入，其餘計時在登入後開始；回應位元組不含 WebSocket 流量。它也會在
HTML 已快取時檢查登出和重新登入。這是本機模擬，不是 Tailscale relay 的實測。
`ENIL_WEB_TEST_TMPDIR` 可指定隔離暫存 state 的上層目錄。

要確認編譯後 daemon 的內容 ETag 和 304 回應，並從暫存副本移除原始網頁資源：

```bash
ENIL_WEB_TEST_PORT=18474 deno run --frozen -A tests/web/compiled-assets.js
```

此測試使用空的暫存 state，不會啟動 LINE 登入。CI 會跑 compiled-assets 測試；
載入量測不屬於 CI 必跑項目。

## 截圖

文件用的截圖一律對著 stub 拍，不要用真的帳號。真實截圖會拍到沒同意公開的人的名字、
大頭貼和訊息。

README 的截圖來自 `demo-en` 和 `demo-zh` 這兩個 fixture。每一個都是六個看起來像真實
帳號的聊天室，涵蓋面板會畫的東西：未讀徽章、提及、表情回應、已讀人數、引用回覆、
貼圖、FLEX 卡片、照片、檔案、收回的訊息和過期的檔案。`daemon/stub.py` 裡同一個函式
從兩張表建出這兩個 fixture，所以一種語言不會少掉另一種語言有的功能。要自己看其中
一個：

```bash
XDG_STATE_HOME=/tmp/enil-stub daemon/stub.py --fixture demo-en
```

`tools/demo_assets.py` 把這些 fixture 用到的圖畫到 `docs/images/demo/`：`DEMO_PEOPLE`
裡每個人和每個聊天室的縮寫大頭貼、三張像照片的風景、一組兩張卡片的 FLEX 輪播，以及
一張貼圖。它用 ImageMagick（`magick`）和 Noto Sans CJK TC 字型，從形狀和漸層畫出這些
圖，所以沒有授權問題。每次跑出來的結果都一樣。改了 `DEMO_PEOPLE` 之後要再跑一次。

`tools/demo-screenshots.sh` 會寫出 `docs/images/panel-en.png`、
`docs/images/panel-zh.png` 和 `docs/images/bar-badge.png`：

```bash
tools/demo-screenshots.sh       # 兩種語言
tools/demo-screenshots.sh zh    # 只拍一種語言
```

這個腳本需要一個正在跑的 Hyprland 0.56 或更新版本的 session，因為它用到 Lua
dispatcher。另外還需要 `omarchy-shell`、`quickshell`、`grim`、`hyprctl`、`jq`、
`magick` 和 `python3`。每一種語言，它都做這些步驟：

1. 用 `--fixture demo-<語言>` 在一個暫時的 state 目錄裡啟動 stub。
2. 在你的 shell 旁邊，用一個暫時的 `HOME` 啟動第二個暫時的 shell。那個 shell 的 bar
   上只有這個外掛，從你的 checkout 連過去，設成 `App window`。它有自己的
   `OMARCHY_PATH`，裡面沒有全域快捷鍵檔，所以不會搶你 shell 的 IPC socket 或快捷鍵。
   一個什麼都不做的 `systemctl` 讓它不會去重啟你真正的 daemon。
3. 只在第一種語言時，拍下帶未讀數的 bar 圖示。
4. 把面板開成浮動視窗（en 是 1040×860，zh 是 1040×884），打開示範聊天室，等 4 秒讓圖片載入，再拍下視窗。
5. 停掉 stub 和第二個 shell，刪掉暫時目錄。有步驟失敗的話，會留下目錄方便看 log。

第二個 shell 的 bar 會在它執行的那幾秒出現在你的 bar 下方。你的設定、state 和 daemon
都不會被動到。超過 400 KB 的截圖會改存成 256 色。`DEMO_OUT`、`DEMO_WIDTH`、
`DEMO_HEIGHT` 和 `DEMO_SETTLE` 可以改輸出目錄、視窗大小和等待時間。

## CI

`.github/workflows/ci.yml` 的對象是推到 `main` 的 commit，以及每一個 pull request。
每個 job 都在 GitHub 代管 runner 的全新機器執行。對 repo 只開放唯讀權限，workflow 不放 secret。
PR 更新會取消舊版的執行。每次推送到 `main` 都會獨立執行。

`guardrails` 逐檔檢查 Shell 語法、驗證 manifest，再執行架構、文件、型別、lint 與格式檢查。
通過後平行執行五個 job。

| Job | 驗證範圍 |
|---|---|
| `daemon` | 依序執行 daemon 測試，包含儲存與工作階段故障案例 |
| `panel` | 在 Arch Linux 容器跑 Node 測試、Quickshell supervisor、Qt 鍵盤與 Python stub 測試。缺少測試工具即失敗。 |
| `chromium` | 瀏覽器套件、真實 daemon 啟動、啟動延遲、編譯資源、狀態通知與描述符耗盡測試 |
| `webkit` | 瀏覽器套件與啟動測試 |
| `tui` | 呼叫共用的 `tui.yml`，用最低支援的 Rust 版本及鎖定的依賴執行 Clippy 與 Cargo 測試 |

`panel` 使用固定日期的 Arch Linux Archive 快照。更新容器映像摘要時，請選用日期不早於
映像建置日的快照，並一起驗證套件簽章、Quickshell 和 Qt 測試。

合併必要的 `checks` 會核對包含 `guardrails` 在內的六項結果。失敗、取消、跳過、缺少或多出
任何結果都無法通過。修改時請同步維護 `needs` 和必要 job 名稱。`omarchy plugin validate` 和 `qmllint`
仍需本機 Omarchy shell。

## 調校用的環境變數

daemon 會讀下面這些環境變數。要替 systemd unit 設定，執行 `systemctl --user edit enil`
並加一行 `Environment=`。數字不合法時會被忽略，journal 會留一行 `[env] <名稱> ignored`。

| 變數 | 預設 | 作用 |
|---|---|---|
| `ENIL_REQUEST_TIMEOUT_MS` | `30000` | 等 LINE 回應標頭的時間。上傳用 180 秒。登入輪詢用它的 `x-lst` 加 15 秒。 |
| `ENIL_LINE_IPV4` | 關 | 設成 `1` 會只用 IPv4 連 LINE，適合斷網後 IPv6 位址會換掉的主機。訊息、媒體、大頭貼和貼圖清單都適用。貼圖圖片、表情貼和 Flex 圖片仍照系統的順序。 |
| `ENIL_PUSH_STALE_MS` | `180000` | push 連線安靜多久之後，watchdog 會重建它。 |
| `ENIL_CHAT_LIMIT` | `500` | 一次聊天列表請求要幾個聊天室。 |
| `ENIL_INCREMENTAL` | 開 | 設成 `0` 會讓每一次重新整理都整份重抓聊天列表。 |

`ENIL_DEVICE` 會覆寫 daemon 註冊時用的裝置類型，預設是 `ANDROIDSECONDARY`。這是開發
用的參數，不在支援範圍內：換成別的裝置類型會改變 LINE 允許的事，有些類型還會少掉
功能，例如查詢聯絡人名稱。

`ENIL_LEGY` 決定 talk 呼叫怎麼送到 LINE。預設 `false` 走一般端點，因為 LINE 對
LEGY 加密閘道（`legy.line-apps.com/enc`）回 404。`auto` 會還原 linejs 自己的路由，
用在 LINE 重新開放那個閘道、或不再接受一般端點的時候。其他值一律忽略。不論哪一種，
連線都是 HTTPS，訊息也都維持端對端加密。

`ENIL_WEB_ADDR` 和 `ENIL_WEB_KEY` 會開啟網頁版，見 [web.zh-TW.md](web.zh-TW.md)。

## 編譯執行檔

編譯 daemon 是選用的：

```bash
cd daemon
deno task web:bundle   # 產生不進版控的 web/public/js/app-bundle.js{,.map}
deno task build        # 先打包網頁前端，再產生 ./enil 和 ./enil.rev
```

`enil-bundle.sh` 會在 `web/public/js/` 同層暫存檔建立最小化前端 ESM bundle 與 linked
sourcemap，並在 `enil-build.sh` 計算指紋與編譯前分別原子重新命名（先 `.map` 後
`.js`）。`deno bundle` 目前仍屬 experimental：打包失敗時 `enil-build.sh` 會立即中止並撤銷
`enil.rev`；由原始碼啟動時，`enil-run.sh` 會執行 `enil-bundle.sh --if-stale`，失敗時自動退回
unbundled 模組。因 `--if-stale` 僅比對檔案 `mtime`，若以 `cp -p`、`rsync -a` 或解壓保留舊時間戳複製檔案，請手動執行
`deno task web:bundle` 或刪除 `app-bundle.js`；若 `deno` 不在 `PATH` 或 `~/.deno/bin`，呼叫
`enil-bundle.sh` 時可加 `--deno <path>`。

`enil-build.sh` 會先移除舊戳記，只有編譯成功且前後來源指紋一致，才發布新的
`enil.rev`；戳記也包含執行檔的雜湊。`enil-run.sh` 使用 `./enil` 前會重算並比對兩者。
模組、vendored 原始碼、設定、lockfile、來源檔新增或刪除，以及執行檔被修改，都會使
戳記失效；舊的 HEAD 戳記也不接受。指紋計算失敗時改跑 Deno 原始碼，不會信任舊
執行檔。測試檔也保守納入指紋。編譯時不要同時修改來源：這些檢查不是檔案系統快照。

## 效能測試

```bash
cd daemon
deno task bench:startup
deno task bench:thrift
```

狀態與歷史訊息的基準測試從 `daemon/` 執行，依賴套件須已快取。比較兩個版本時請使用
同一個 Deno 版本與檔案系統。

```bash
export TMPDIR="$HOME/.local/state/enil-bench"
mkdir -p "$TMPDIR"
deno run --cached-only --frozen --v8-flags=--expose-gc --allow-env=TMPDIR \
  --allow-read="$TMPDIR" --allow-write="$TMPDIR" bench/state_store_bench.ts
```

在腳本名稱後加上 `--sqlite`，可用同一批資料建立 `index.db`，分開量測首次建立與分頁讀取。
資料庫大小只計入主檔，峰值 RSS 包含首次建立的成本。測試 JSONL 時可在指令最後加上索引預算（MiB）。測試使用 65,536 筆合成訊息，每頁 50 筆。
輸出的 JSON 含 CPU 時間、經過時間、JSONL 邏輯讀取量、垃圾回收後的 heap 和程序峰值 RSS。
冷讀時索引是空的，作業系統仍有檔案快取。峰值 RSS 包含產生測試資料的成本。
心跳估算只模擬單一 156 間聊天室的快照，未計入其他寫入。建議每個版本啟動多次獨立程序，
比較中位數，調低預算時也要檢查反向重訪是否增加檔案讀取。
