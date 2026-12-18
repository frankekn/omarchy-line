# enil-tui

在終端機用 LINE。ratatui + crossterm。omarchy-line 的 daemon 的另一個前端：面板之外，
也可以在終端機裡讀、回訊息。

```
╭ LINE · 未讀 3 ─────────────────╮╭ 週末爬山團 ───────────────────────────────────╮
│▌ 週末爬山團               05:52││            ──────  10/02 週五  ──────         │
│▌ 小安：那就約七點捷運站見      ││▎ 小安  05:04                                  │
│  Alice                   05:14││▎ 七星山？路線在這 https://example.com/trail ↗ │
│  水餃在冰箱                  3 ││▎ 東峰主峰都走                                 │
│  阿哲                     09/29││                                               │
│  好喔                          ││▎ 我  05:09                                    │
│                                ││▎ 好，我可以                                   │
│                                │╰───────────────────────────────────────────────╯
│                                │╭───────────────────────────────────────────────╮
│                                ││› 傳訊息給 週末爬山團…                         │
╰────────────────────────────────╯╰───────────────────────────────────────────────╯
 對話  週末爬山團  Enter 送出   Tab 選附件 ↗   Esc 返回                  ● 已連線
```

排法參考 [slk](https://github.com/gammons/slk)：訊息全部靠左，靠名字的顏色分人；
同一個人五分鐘內連續發的只顯示一次名字；最底下一條狀態列。

每組訊息前面有發話者的大頭貼（4×2 格，daemon 抓好放在 `media/avatars/`）。
對方沒設照片時畫名字的第一個字。清單也有：一對一是對方的照片，群組是群組圖；
收窄（Ctrl-B）時不畫。

視窗寬度在 50 欄以內時改成單欄：沒開聊天室顯示清單，開了就只顯示對話，Esc 回清單。
拉寬回來會自動變回兩欄。門檻是 `main.rs` 裡的 `NARROW_COLS`。

## 主題

`Ctrl-Y` 換主題：游標移到哪個，整個畫面就先換成那個（預覽），Enter 套用、Esc 還原。
選擇存在 `~/.config/enil/theme`，下次開還是同一個。

| 主題 | 說明 |
|---|---|
| Omarchy（預設） | 讀 `~/.local/state/omarchy/current/theme/colors.toml`：背景、文字、強調色、選取色、次要文字都用系統主題的，換主題時一秒內跟著換。不是 omarchy 就跟「終端機」一樣 |
| 終端機 | 不畫背景，顏色全用終端機調色盤的色號，跟終端機自己的配色走 |
| 內建 | 從 slk 移植的 15 個：Catppuccin Mocha／Latte、Tokyo Night、Dracula、Gruvbox Dark、Nord、One Dark、Rosé Pine、Solarized Dark／Light、Everforest Dark、Kanagawa、GitHub Dark、Monokai、Cyberpunk Neon |
| 自訂 | `~/.config/enil/themes/*.toml`，也會讀 `~/.config/slk/themes/*.toml` —— 格式跟 slk 一樣，slk 的自訂主題可以直接用 |

自訂主題範例（`name`、`primary`、`background` 必填，其餘可省）：

```toml
name = "My Theme"

[colors]
primary            = "#BD93F9"   # 強調色
accent             = "#50FA7B"   # 連線狀態等「正常」的顏色
warning            = "#FFB86C"
error              = "#FF5555"
background         = "#282A36"
surface            = "#343746"   # 選取列的底色（沒寫 selection_background 時）
sidebar_background = "#14151C"   # 左邊清單的底色
text               = "#F8F8F2"
text_muted         = "#6272A4"   # 時間、預覽、提示
border             = "#44475A"   # 沒有焦點的面板外框
```

發話者名字的顏色固定用終端機調色盤的八個色號（每個人一個顏色），不跟主題變。

## 分類

清單分區：★ 釘選 → 自己建的分類（依 daemon 的順序）→ 群組 → 一對一 → 官方帳號。釘選的聊天室在釘選區，
不管有沒有分類。分區標題顯示未讀總數，收合起來也看得到有沒有人找你。

官方帳號（LINE bot：商店、銀行、LINE AI 等）是 daemon 判斷的：`state.json` 的列（和推送的單列）
帶 `official: true`，沒有就不帶。「官方帳號」區只收沒分類、沒釘選的官方聊天室；釘選或已分類的
官方聊天室仍在釘選區或它的分類裡。這區跟群組、一對一一樣是自動分區：不能改名、搬動或刪除，
可以用空白鍵／滑鼠點標題收合。官方狀態會在 daemon 查到名字後才出現或消失，聊天室會自己換區。

分類存在 daemon（`categories.json`，`state.json` 頂層的 `categories` 是名稱與順序，每一列的
`category` 是它屬於哪個分類），跟面板、網頁是同一份：在哪邊分的，三邊都看得到。改分類走
`setCategory`（沒有這個分類就建立；「不分類」是不帶分類名稱）。上限 10 個分類、每個 100 個聊天室。
分類不會同步到 LINE（協定沒有對應的 API）。

釘選用的是 daemon 的 `pin`／`unpin`（`pinned.json`，`state.json` 每一列的 `pinned`），
跟面板、網頁是同一份：在哪邊釘的，三邊都看得到。釘選的聊天室有未讀時，狀態列一直顯示。

```
c            （清單）幫選中的聊天室選分類：選既有的、打字新增、或「不分類」回到自動區
Ctrl-T       （聊天室裡）同上，對象是開著或正在預覽的那個
Ctrl-P       釘選／取消釘選畫面上的那個聊天室（開著的、正在預覽的，或清單選中的）
空白鍵        收合／展開游標所在的分區；↑↓ 也會停在分區標題上，標題上按 Enter 一樣
滑鼠點標題    收合／展開
```

TUI 自己的目錄 `$XDG_STATE_HOME/enil-tui/`（預設 `~/.local/state/enil-tui/`，`0700`，
不分帳號）只剩 `collapsed`（一行一個收合的分區）與 `stickers`（最近用過的貼圖），
都是整檔原子寫入（暫存檔改名）。daemon 的 `enil/` 目錄 TUI 只讀不寫。
「全部」「好友」「群組」「社群」「AI」「官方帳號」「一對一」「釘選」「★ 釘選」是保留名稱，不能拿來當分類。

舊版把分類存在 `enil-tui/categories`。啟動時如果這個檔還在：daemon 還沒有任何分類就逐筆
`setCategory` 搬過去，daemon 明確拒絕的（舊版允許的保留名稱、超過上限）略過並在狀態列說略過幾筆，其餘都處理完就刪檔；連不上或結果不明則留著檔案，下次啟動再試；daemon 已經有分類就不匯入，直接刪檔。

## 這支程式不碰 LINE

它只是 omarchy-line 的 daemon（`daemon/`）的消費者，跟面板走同一個契約
（[docs/protocol.md](../docs/protocol.md)）：讀 `state.json` 拿登入狀態與聊天室清單，
走 unix socket 收發一行一個 JSON。登入、E2EE、輪詢都在 daemon 那側，TUI 不改 daemon 任何東西。

daemon 還沒登入時，TUI 會先顯示登入畫面：按 Enter 送 `login`，畫出 `state.json` 裡的 QR，
掃完在手機上輸入畫面上的 PIN，登入後自動進主畫面。QR 用圖片協定畫，半格字元也掃得到。

所以需要 daemon 在跑：

```bash
systemctl --user status enil
```

## 建置與執行

```bash
cd tui
cargo build --release
./target/release/enil-tui
```

不想碰真的帳號，可以對著 `daemon/stub.py` 跑（假資料，不連 LINE）。state 目錄一定要另外給，
stub 不給 `XDG_STATE_HOME` 會拒絕啟動。unix socket 的路徑上限是 108 bytes，目錄太深時用相對路徑：

```bash
mkdir -p /tmp/enil-stub && cd /tmp/enil-stub
XDG_STATE_HOME=xdg python3 ~/path/to/omarchy-line/daemon/stub.py &
XDG_STATE_HOME=xdg ~/path/to/omarchy-line/tui/target/release/enil-tui
```

## 操作

```
j/k 或 ↑↓   選聊天室（右邊直接預覽它的訊息，不標已讀；Enter 才是進入）
             聊天室開著時用 ↑↓ 或滾輪也一樣：右邊預覽選中的那個，輸入框暫停收字
             （免得以為在跟它說話卻送到原本的聊天室），Enter 進入，Esc 回到原本的
Enter        開啟聊天室；聊天室開著且輸入框有字時＝送出
Tab / Shift-Tab  選一則訊息（Tab 從最新的開始），Esc 取消選取。選中之後：
               R 回覆：輸入框上面出現一行引言「回覆 名字：內文」，Enter 送出（daemon 的 `reply`）。
                 輸入框裡已經有字也可以按，引言接在那段字上；收回的與系統事件不能回
               r 表情回應（1 👍 2 ❤️ 3 😆 4 😮 5 😢 6 😱，0 取消自己的回應）
               d 收回（自己的訊息；按兩下才送，LINE 只能收回 24 小時內的）
               x 只從這台電腦刪除（daemon 的 `deleteMessage`）：刪的是 daemon 存的本機歷史與快取的檔案，
                 **不是收回**，LINE 上還在，對方和你的手機都看得到。會先開確認框，按 Enter 才刪，其他鍵取消
               f 轉傳到別的聊天室（文字、圖片、影片、語音、檔案、自己擁有的貼圖；卡片還不行）
               s 選中的是貼圖：送一張一樣的到這個聊天室（跟著貼）。只有自己擁有的貼圖組裡的才送得出去
                 （訊息只帶貼圖 id，要拿 Ctrl-G 那份擁有的貼圖清單對；daemon 也不收別的）
               Enter 開附件或連結（標 ↗ 的）；沒有附件或連結的回覆，跳到被回覆的那則（在這一頁裡才找得到）；
                 圖片在 TUI 裡全螢幕看（←→ 上一張／下一張、o 外部程式開、Esc 關）；語音會在背景播，再按一次停
@            群組裡打 @ 挑人提及（打字篩選，Enter 選，Esc 就只留一個 @）
Ctrl-S       搜尋訊息內容：daemon 的 `search`，只找它存著的純文字訊息（它跑著時收到的、開過的歷史），
             整段關鍵字當一個子字串比對；停止打字 0.3 秒才送出去搜
滑鼠點訊息   直接開啟（滑到點得開的東西上，指標會變成手指）
Ctrl-X       （清單）隱藏選中的聊天室：不在清單上、不跳通知。（/ 的結果裡）隱藏／取消隱藏選中的那個
/            搜尋 state.json 裡的全部聊天室（隱藏的排在最後，標「已隱藏」）；
             daemon 沒有好友清單，還沒聊過的人搜不到。聊天室開著時要輸入框是空的
? 或 F1      按鍵說明（? 只在清單模式；聊天時 ? 是要打的字，用 F1）
             螢幕放不下整份說明時 j/k、方向鍵、PgUp/PgDn、滾輪捲動；Esc／q／Enter 關閉
← → Home End  移動輸入框的游標（Ctrl-← → 跳一個詞，Ctrl-A／E 到開頭結尾）
Ctrl-W/U/K   刪前一個詞／刪到開頭／刪到結尾
Ctrl-V       貼上：剪貼簿裡的圖片、或在檔案管理員複製的檔案，會變成附件；文字進輸入框
Ctrl-F       附加檔案：輸入路徑，Tab 補完
拖檔案進終端機  附加那個檔案（終端機貼進來的是路徑，TUI 認得）
n／Ctrl-N    打開下一個有未讀的聊天室（收合的分區也找，會自動展開）
Ctrl-R       手動同步：daemon 重建推送連線、重抓聊天室清單（`sync`）。成功時狀態列寫「已同步 時間，N 個聊天室」，
             開著的聊天室跟著重讀（標不標已讀照「正在看」決定，跟網頁一樣）；失敗時顯示 daemon 的原因。
             上一次還沒回來時不再送
Ctrl-D       刪除畫面上那個聊天室（開著的、正在預覽的，或清單選中的）在這台電腦的紀錄（`deleteChat`）。
             只刪本機的歷史、草稿、快取的檔案與相簿，並從清單拿掉；它的釘選、靜音、隱藏與分類也會一起清掉。
             LINE 上的聊天室與訊息都還在，對方不會收到通知，有新訊息時它會再出現。會先開確認框，
             按 Enter 才刪，其他鍵取消；開著的就回到清單。輸入框有字時 Ctrl-D 照 readline 刪游標後一個字，不開確認框
Ctrl-O       相簿（見下面）
L            （清單）登出 LINE（`logout`）。會先開確認框，按 Enter 才登出，其他鍵取消；之後回到登入畫面，要重新掃 QR。
             在網頁或面板上登出也一樣：TUI 丟掉上一個帳號的清單、草稿與未確認的送出，回到登入畫面
             （daemon 重啟中不算登出，這些會留著）
Ctrl-G       貼圖選單：第一頁是最近用過的，後面每頁是你擁有的一組貼圖（Tab 換一組），方向鍵選、Enter 送出
Ctrl-B       清單：展開 → 只有名稱 → 隱藏（對話最大化）
Ctrl-Y       換主題（見下面）
c／Ctrl-T    分類（見下面）
g            往前載入更舊的訊息（輸入框空的時候）
r            重整聊天室清單
滾輪／PageUp Down  捲動訊息（往上＝回溯較舊的）
Esc          一次退一層：取消選取 → 拿掉回覆的引言（打到一半的字留著）→ 拿掉附件 → 回到清單
             （輸入框打到一半的字會留給那個聊天室，回來時還在）
Ctrl-C       離開
```

附件會以標籤顯示在輸入框最前面，Enter 送出（有打字的話，附件先送、文字後送），
Esc 或在空的輸入框按 Backspace 取消。切到別的聊天室時附件會被丟掉，免得送錯人。
剪貼簿的圖片由 daemon 讀（`probeClipboardImage` 存一份快照，Enter 時 `sendClipboardImage`），
TUI 自己不寫任何圖檔；取消附件時送 `discardClipboardImage` 放掉快照。daemon 讀剪貼簿也靠
`wl-paste`，所以 `Ctrl-V` 貼圖只有 Wayland 能用；拖放與 `Ctrl-F` 不受限。
貼上多行文字時，輸入框裡換行顯示成 `⏎`，送出去是真的換行。

新訊息由 daemon 推送：一條常駐連線送 `subscribe`（帶 `includeChats`），收
`{"event": …}`（新訊息、已讀、表情、收回、編輯、刪除）與 `{"chat": …, "chatsRevision": N}`
（某一列聊天室變了）。清單另外看 `state.json`：每秒 stat 一次，改過就重讀。比推送來的列舊的
`chatsRevision` 不會蓋過去；`bootId` 變了（daemon 重啟）或推送連線重新接上，就把清單與開著的
聊天室整個重讀。

標已讀（對方會看到「已讀」）的時候：

- 按 Enter（或 `n`、搜尋結果按 Enter）進入聊天室。這是明確的動作，一定標。
- 使用者正在看開著的聊天室時，重讀它的最新一頁都會順便標：進來新訊息、自己送出之後、
  推送連線重新接上或 daemon 重啟之後、重新登入之後、對方讀了／回應了／編輯了的推送觸發的重讀。
- 欠著已讀、使用者回來看的那一下（見下面）。

「正在看」要同時成立：終端機有焦點、右邊顯示的是開著的這個（不是用 ↑↓ 在預覽清單上的別的）、
沒有浮層蓋著（說明、搜尋、貼圖／主題／分類選單、表情選單、@ 選單、附檔路徑、看圖、相簿、確認框）、
訊息捲在最底下。

不是在看的時候，上面那些重讀照樣做、畫面照樣更新，只是不標已讀，清單上的未讀數也會留著，
並記下「欠一次已讀」。等回來看（焦點回來、浮層關掉、預覽結束、捲回底部）的那一刻才標。
標已讀的請求失敗時也記成欠著，但不會一直重送：等下一次回來看、或下一個會重讀的事件。
焦點靠終端機的 focus 事件（`?1004`）；在 tmux 裡要 `set -g focus-events on`，否則 TUI
收不到焦點變化，一律當作有焦點。

daemon 只要有面板連著就不發 notify-send 桌面通知（`daemon/modules/notify.ts`，
`panelConnections === 0` 才發），TUI 的推送連線也算一個面板。所以 TUI 開著時，新訊息的通知
**只有** TUI 自己送的 OSC 9：視窗沒有焦點、或訊息不在開著的聊天室時送（ghostty、WezTerm、
iTerm2 認得）。不認得 OSC 9 的終端機（foot、kitty，或沒開 passthrough 的 tmux）上，TUI 開著
期間完全沒有新訊息通知。靜音（`muted`）與隱藏（`hidden`）的聊天室不通知，跟 daemon 一樣。

每一次送出（文字、回覆、附件、貼圖、轉傳）都帶一個新的 `requestId`。結果分兩種：

- **確定沒送出**（daemon 沒在跑、daemon 回 `ok:false`）：沒送出的文字、挑過的 @ 與附件放回輸入框；
  如果這段時間已經換了聊天室或又打了新的字，就不蓋掉，只在狀態列說沒送出去。附件先送成功、
  文字才失敗的話，只放回文字。剪貼簿的圖片失敗時 daemon 會刪掉快照，要重送得再按一次 `Ctrl-V`。
- **結果不明**（請求寫出去之後才斷線，或 daemon 30 秒沒回；傳檔與下載是 300 秒）：daemon 可能已經
  交給 LINE，所以**不**放回輸入框，狀態列寫「送出未確認」，右下角顯示「未確認 N」。之後
  `history` 或 `message` 推送帶回同一個 `requestId`，就算送到了。附件結果不明時，後面的文字
  還沒送，放回輸入框。

LINE 限制帳號時（`state.json` 的 `link.reason` 是 `restricted`），daemon 會停掉所有自動連線；
TUI 在狀態列一直顯示「⛔ LINE 限制了這個帳號（代碼）」，跟面板的限制通知一樣。

回覆別人的訊息上面多一行引言（`▎名字：內文`）。daemon 查不到原文時只有 id，引言寫「訊息」。

開一個有未讀的聊天室時，第一則未讀的上面畫一條「未讀訊息」分隔線。位置跟面板一樣算：
daemon 只給未讀數，所以從最新一則往回數別人的訊息（自己的、系統事件不算），這一頁數不滿就不畫。
聊天室開著時分隔線不動（後來進來的訊息不會把它往下推），回清單再開就照當時的未讀數重算。

自己發的訊息右側顯示已讀（一對一「已讀」、群組「已讀 3」）；別人的訊息 @ 了你就標「@你」；
有表情回應的在下方統計（`👍 2  ❤️`）。對方讀了、回應了、編輯了，開著的聊天室會在一兩秒後
自己重讀（往上捲著的時候不重讀，免得把載入的舊訊息丟掉）；收回則是立刻換成「[已收回]」。
daemon 在背景重新驗證過一頁時（`history` 事件），照訊息 id 換掉或補上，不重讀；本機刪掉
一則（`deleteMessage` 事件）時直接從畫面上拿掉；本機刪掉整個聊天室（`deleteChat` 事件）時，
從清單拿掉，開著的就回到清單。在網頁或面板上刪的也一樣。

## 相簿

`Ctrl-O` 開畫面上那個聊天室的相簿（daemon 的 `albumsList`）：每本列出標題、張數與最後更新的日期。
Enter 開一本，列它的照片與影片（`albumPhotos`，拍攝時間與誰放的）；照片再按 Enter 在 TUI 裡全螢幕看
（`albumPhoto` 下載到 daemon 的 `media/albums/`，跟圖片訊息同一個看圖畫面，←→ 上一張／下一張），
影片或按 `o` 交給系統的程式開。游標走到最後一筆、還有下一頁時自動往下載入。`r` 重新整理
（相簿清單不用 daemon 30 秒的快取），Esc 從照片回到相簿清單、再按一次關掉。
多人聊天室（room）或不支援的聊天室拿不到相簿時，框裡直接顯示 daemon 的錯誤。

## 訊息型別

| 型別 | 顯示 | 開啟（↗） |
|---|---|---|
| 圖片 | 縮圖 | 下載原圖 |
| 貼圖 | 小圖 | — |
| FLEX | 第一張圖＋altText | — |
| RICH | altText | — |
| 檔案 | `[檔案] 檔名（大小）` | 下載 |
| 影片 | 預覽圖（daemon 說有獨立縮圖時）＋`[影片]（大小）` | 下載 |
| 語音 | `[語音] 1:12` | 下載 |
| 通話 | daemon 寫好的文字（`未接來電`、`語音通話 3:25`…） | — |
| 文字裡有網址 | 原文 | 第一個網址 |

開啟一律交給 `xdg-open`（macOS 是 `open`），只開 `http(s)` 連結。

## 圖片

訊息裡的圖片會直接畫在終端機裡（`ratatui-image`）。協定自動偵測：

| 終端機 | 用什麼 |
|---|---|
| ghostty、kitty、WezTerm | Kitty graphics protocol |
| foot、xterm | Sixel |
| 其他 | 半格字元（`▀`，粗但看得出是什麼） |

圖檔來自 daemon。`history` 不帶縮圖，TUI 在背景跟 daemon 要：圖片與影片送 `preview`，
貼圖與 FLEX 的圖送 `image`（公開網址，daemon 抓好快取）。四條背景執行緒排隊要，跟 daemon
媒體佇列同時跑的上限一樣；拿到的路徑記著，重讀歷史時直接放回去。

動態貼圖（APNG）：對話裡進聊天室時播一輪，點一下（或選中按 Enter）再播；貼圖選單裡一直循環。最多取 120 格。

偵測會向終端機送查詢並等回應。**沒有回應者的環境（某些 pty、測試腳本）會把輸入
狀態弄壞**，用 `ENIL_TUI_HALFBLOCKS=1` 略過查詢：

```bash
ENIL_TUI_HALFBLOCKS=1 ./target/release/enil-tui
```

## 測試

```bash
cd tui
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
```

`tests/stub_protocol.rs` 會起一個 `daemon/stub.py`（需要 `python3`，state 目錄是 `/tmp` 底下的暫存目錄，
不連 LINE），用 TUI 的 `client` 對它送 `subscribe`、`send`、`history`、`pin`、`sync`、`albumsList`、
`deleteMessage`、`deleteChat`、`logout` 等指令，確認
`requestId` 帶得回來、拒絕與斷線分得開。CI 的 `tui` workflow（`.github/workflows/tui.yml`）
由 `ci.yml` 在每個 PR 和每次推送到 `main` 時呼叫。測試使用 `Cargo.toml` 的 `rust-version`（1.90），結果納入合併必要的 `checks`。

## 設計筆記

- **每個請求開一條新連線**。daemon 支援並行連線，這樣就不必自己管單一連線上的
  請求／回應配對。daemon 對每一條連線都會推送，回覆之前可能先來幾行推送：沒有 `ok`
  欄位的行跳過。
- **網路請求都在背景執行緒**。daemon 抓歷史要跟 LINE 來回一趟，同步做會把 UI 卡住。
- **有日期分隔**。只顯示 `HH:MM` 的話，昨天 19:30 排在今天 15:01 前面會看起來像亂序。
- **訊息區是逐則排版，不是單一 Paragraph**。圖片需要自己的 `Rect`，塞不進一個
  可捲動的文字區塊。由下往上堆（聊天看的是最新的），捲動＝從底往上跳過幾則。
- 時間換算沒有拉進 chrono —— 只需要台北時區的 HH:MM 與 MM/DD，自己算比多一個依賴划算。

## 跟 omarchy-line daemon 的對應

這份 TUI 原本是寫給另一版 daemon 的。搬進來時只改 TUI，daemon 照舊；daemon 沒有的功能就拿掉：

| 原本 | 現在 |
|---|---|
| `state`、`chats` 指令 | 讀 `state.json`（`login`、`me`、`chats`、`chatsRevision`、`bootId`） |
| `contacts`（好友清單、開新對話） | 拿掉，`/` 只搜已有的聊天室 |
| `stickerPacks`／`stickerImage` | `stickers`＋`image` |
| 訊息的 `sticker`（貼圖組與版本） | 訊息只有 `stickerUrl`；跟著貼與轉傳改查擁有的貼圖組，看過的貼圖不再自動收進「最近」 |
| `download`／`react`／`unsend` 只帶 `messageId` | 加帶 `chat` |
| 推送 `{event: "名稱", data}` | `{event: {seq, kind, chat, …}, boot}` 與 `{chat, chatsRevision, boot}` |
| 歷史裡的 `mediaPath`／`thumbPath` | `preview`／`image` 在背景要 |
| `readCount`、`duration`、`reactions[].from` | `readBy.count`、`audioMs`、`reactions[].count` |
| `flexLinks`、`flexText`、影片長度 | daemon 不給，拿掉（FLEX 顯示 altText，沒有可開的連結） |
| 開聊天室時回報 `viewing`、VIP 大卡片通知、`open-request` | 拿掉（daemon 沒有） |
| 自己存的 `vip` 名單 | daemon 的 `pin`／`unpin`（跟面板、網頁同一份） |
| `archive.jsonl` 本機搜尋 | daemon 的 `search` |
