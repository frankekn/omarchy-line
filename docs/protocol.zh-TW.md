# daemon 與面板的協定

[English](protocol.md)

這一頁是 daemon（`enil`）與面板之間契約的參考資料：state 目錄裡的檔案、socket
指令、推播幀，以及訊息的格式。想先了解兩半怎麼搭在一起，請先看
[architecture.zh-TW.md](architecture.zh-TW.md)。

任何程式只要照這份契約寫檔案、提供這個 socket，就能驅動面板。
[`daemon/stub.py`](development.zh-TW.md#用-stub-跑面板) 就是這樣的程式。

## State 目錄

兩邊都在 `~/.local/state/enil/`（或 `$XDG_STATE_HOME/enil`）：

| 路徑 | 用途 |
|---|---|
| `state.json` | 登入狀態、聊天室清單、未讀數（原子寫入，外掛用 `FileView` 監看） |
| `events.json` | 即時事件環（原子寫入，外掛用 `FileView` 監看），見下 |
| `sock` | unix socket，一行一個 JSON 請求／回應；連線中的面板也從這裡收推播幀 |
| `storage.json` | LINE 憑證與 E2EE 金鑰（`chmod 600`，daemon 專用） |
| `lock` | 單一實例鎖：執行中的 daemon 對它持有 `flock`，第二個 daemon 會直接退出、不共用同一個 session（空檔，daemon 專用） |
| `media/` | 下載過的圖片／影片縮圖快取（14 天或 500 MB 到就掃掉舊的） |
| `media/avatars/` | 大頭貼快取（**不看時間**，只有 20 MB 上限，滿了先掃最舊的） |
| `media/public-images/` | 貼圖與 FLEX 圖片快取（公開 CDN 網址，掃法跟 `media/` 同一套） |
| `avatars.json` | 哪個 mid 的哪一版大頭貼已經處理過，重開不用重抓（daemon 專用） |
| `names.json` | 這個帳號查過的顯示名稱，`{"v":1,"owner":"<我的 mid>","names":{"<mid>":["<名稱>",<存入時間 ms>,"<大頭貼 token>"?,"official"?]}}`（token 是跟著查名字一起拿到的，重開後名字從這裡讀，大頭貼才不會不見；`"official"` 代表官方帳號，這時沒有 token 的那格寫 `""`）；只有同一個帳號會讀；存下來的名字直接拿來用，每次啟動後第一次被顯示時在背景跟 LINE 確認一次（一批 getContactsV2／getChats），90 天沒被顯示過的會被刪掉（原子寫入，`chmod 600`，daemon 專用，上限 5000） |
| `hidden.json` | 被隱藏的聊天室 mid，`{"mids":[…]}`（原子寫入，daemon 專用，上限 1000） |
| `pinned.json` | 釘選的聊天室 mid，格式和規則同 `hidden.json` |
| `muted.json` | 靜音的聊天室 mid，格式和規則同 `hidden.json` |
| `categories.json` | 聊天室分類，`{"v":1,"categories":[{"name":"…","chats":["<mid>",…]}]}`，照顯示順序（原子寫入，`chmod 600`，daemon 專用；最多 10 個分類、每個 100 間，一間聊天室最多在一個分類裡） |
| `panel-stickers.json` | 最近用過的貼圖，照帳號分（**外掛**寫的，原子寫入；daemon 不讀） |
| `qr-<ts>.png` | 登入 QR；每次產生都換檔名（同名檔 QML `Image` 不會重載） |

`state.json`（整份每次重寫，沒有增量更新）：

```jsonc
{
  "updatedAt": 1735000000000,          // 閒置時每 90 秒心跳，超過 180 秒算 offline
  "heartbeatSeq": 1,                   // 選填，每次啟動重新計數，獨立於 chatsRevision
  "bootId": "…",                       // 這次 daemon 啟動的 id，重啟就換
  "me": { "mid": "u…", "displayName": "…" },   // 未登入時是 {}
  "login": {
    "status": "idle",                  // idle|starting|qr|pin|ok|error
    "qrPng": "…/qr-<ts>.png",          // 只有 status=qr
    "pin": "…",                        // 只有 status=pin
    "error": "…",                      // 只有 status=error，給人看的訊息
    "reason": "…",                     // 選用，status=error 時的分類：
    // network|token_expired|restricted|qr_expired|unknown
    // 選用；logout|resume|manual，這次狀態屬於哪一種嘗試
    "attempt": "logout",
    "settled": true                     // 選用；true 代表登入／登出收尾已完成
  },
  "chats": [                           // 未讀在前，其次照 lastTime
    { "mid": "u…", "name": "…", "unread": 0,
      // lastFrom：最後一則的發話者顯示名稱，自己發的是「我」
      "lastText": "…", "lastTime": 1735000000000, "lastFrom": "…",
      "avatarPath": "…/media/avatars/<sha1>.jpg",    // 選用，沒有就是沒設大頭貼
      // 選用，只有被隱藏的那幾間才有
      "hidden": true,
      // 選用，只有釘選／靜音的那幾間才有
      "pinned": true, "muted": true,
      // 選用，只有放進分類的那幾間才有
      "category": "工作",
      // 選用，只有跟官方帳號的一對一聊天室才有
      "official": true }
  ],
  // 選用；分類名稱，照顯示順序，沒有分類時整個欄位不存在
  "categories": ["工作", "家人"],
  "chatsRevision": 12,                 // chats／chatList 有變才遞增；心跳不動
  // 選用；false 代表伺服器還有下一頁
  "chatList": { "complete": true, "loaded": 80 },
  "timings": {                         // 選用；最近 64 次的 daemon 延遲統計
    "chats.refresh": { "samples": 18, "lastMs": 241.3,
                       "p50Ms": 205.1, "p95Ms": 390.8, "maxMs": 411.2 },
    "cmd.history": { "samples": 6, "lastMs": 92.4,
                     "p50Ms": 88.0, "p95Ms": 131.7, "maxMs": 131.7 }
  },
  // 選用；state.json 最近 64 次寫入的大小統計
  "stateBytes": {
    "samples": 64, "last": 253412,
    "p50": 251190, "p95": 258871, "max": 260112,
    "chats": 80                        // 這份檔案序列化時的 chats 列數
  },
  // 選用，push 連線狀態；reason 和 code 只在因限制暫停時才有
  "link": { "push": "up", "since": 1735000000000 },
  "refresh": { "at": 1735000000000, "failures": 0,   // 選用，聊天室清單的新鮮度
               // reason 只在 failures > 0 才有
               "reason": "network" },
  "wanted": { "chat": "u…", "at": 1735000000000, "seq": 1 },  // 選用，見下
  "call": { "chat": "u…", "at": 1735000000000 }  // 選用，見下
}
```

`lastText` 是單行預覽：daemon 把它截到 200 個 code point，並加上 `…`。完整的文字
仍在 `history` 裡。

`login.reason`、`login.attempt`、`login.settled`、`link`、`refresh`、`wanted` 和 `call` 都是選用的：舊的 daemon 不會寫，面板
缺了它們也要照樣畫得出來（`link.push` 是 `"up"` 或 `"down"`，`since` 是這個狀態
從哪一刻開始的毫秒時間戳）。daemon 因為 LINE 拒絕帳號而停掉自動流量的期間，`link` 是
`{ "push": "down", "since": <暫停的時間>, "reason": "restricted", "code": "BANNED" }`。
`code` 是造成暫停的 LINE 代碼（`ABUSE_BLOCK`、`BANNED` 或 `EXCESSIVE_ACCESS`；錯誤裡
沒有代碼名稱時是 `RESTRICTED`）。面板把它畫成限制提示，沒有 `code` 時顯示 `?`。見
[architecture.zh-TW.md](architecture.zh-TW.md#line-限制帳號的時候)。`login.settled: true` 只在登入或登出的 teardown 已完成時
出現；啟動／resume 中途的暫態不帶它，consumer 不可把暫態當成 session 已結束。
`login.attempt` 是 `logout`（使用者按登出後的收尾）、`resume`（開機從 storage 恢復
失敗）或 `manual`（按「登入 LINE」的 QR 嘗試失敗）。凡是 `settled: true` 的終局
teardown，包括登出、任何走到底的 resume（不論失敗原因是 `token_expired`，還是開機時
storage 裡根本沒有 token）、或已建立又失敗的 manual，面板都會清掉上個帳號的
durable 草稿；可重試的暫態失敗（`network`／未分類，或還沒建立就失敗的 manual）則
保留草稿，等下一次登入接續。

`refresh` 說的是**聊天室清單那條路**（talk 請求），跟 `link`（push 連線）是兩件事，
兩者可以一好一壞，所以不併進 `link`，不然又看不出來。`at` 是最後一次
`getMessageBoxes` 成功、`chats` 寫進檔案的毫秒時間戳；`failures` 是從那之後連續
失敗的次數，成功就歸 0；`reason` 只在 `failures > 0` 時存在，分類跟 `login.reason`
同一套（`network`／`token_expired`／`restricted`／`unknown`）。失敗只在進入連錯的那一刻寫進檔案一次
（跟 `link` 的邊寫同一個形狀），之後每 30 秒檢查計數是否有變化；面板在
`failures >= 2` 時把「LINE 清單可能過期」印在清單標題下那一行（一次 30 秒的 timeout
手機熱點下就會發生，單次不跳字），未讀徽章不受影響。登入前沒有這個欄位，登出
會拿掉。stub 每次寫檔都算一次成功，另有一個真 daemon 沒有的 `fail-refresh` 指令
（跟 `poke` 同一個性質）把 `failures` 推上去，讓面板那句話不用等真的斷網也看得到。

`chatsRevision` 只在 `chats` 內容或清單完整性改變時遞增，90 秒心跳不會動它。
`chatList.complete === false` 代表 LINE 回覆 `hasNext`，但目前版本尚未確認
`minChatId`／`maxChatId` 的安全翻頁語意；面板會明確說明只顯示及搜尋已載入的
`loaded` 間聊天室。清單尚未完整載入時，`loaded` 會隨本機刪除及新聊天室加入而更新。
只有完整刷新才能確認清單已載入完畢。

`timings` 是 daemon 記憶體裡的滾動診斷資料，每個項目最多保留最近 64 次，單位都是
毫秒。`chats.refresh` 是完整聊天室刷新，`state.write` 是 state.json 的原子寫入，
`cmd.<name>` 是 socket 指令從讀到完整一行、等候前一條一般指令或共享媒體佇列，到回覆
寫回的總時間。統計在 state 真正寫到磁碟時才取樣，只搭下一次原本就會發生的寫入，
不會為了量測額外喚醒面板；daemon 重啟後重新累積。

`stateBytes` 是同一個滾動視窗量在**序列化後的 byte 數**上：單位是 UTF-8 位元組，
不是毫秒，所以欄位名不帶 `Ms`。取樣在 state 真正寫到磁碟、整份 JSON 文字產生的
那一刻，一次寫入只取樣一次（心跳、刷新、推播摘要全走同一個 `writeState`，不會為了
量測多序列化一份）；跟 `timings` 同一拍，這次寫入自己的大小要等下一次寫入才會
上榜，daemon 重啟後重新累積，剛啟動、視窗還空時整個區塊不存在。`chats` 則是**這份
檔案自己**序列化當下的 chats 列數（含被隱藏的那幾間，它們仍留在檔案裡），跟
滾動統計不同拍，讀的時候當「這份檔案的現況」。要對寫入做任何減量（欄位 diff、
分檔）之前，部署端直接讀這一區塊，拿到的就是實際數字。

`timings` 和 `stateBytes` 都是**選用欄位**：舊 daemon 不會寫，面板對 state.json 的
契約本來就是只讀自己認得的鍵、未知欄位忽略，所以舊面板不受影響。

聊天室那一列的 `hidden` 同理：**只有被隱藏的那幾間才有這個鍵**，沒隱藏的整個不存在
（不是 `false`），舊的面板照樣畫得出來。被隱藏的聊天**仍然留在 `chats` 裡**，因為面板
要靠它做搜尋，只是平常不畫。daemon 在每次寫 state 的當下才蓋上這個鍵，來源是
`hidden.json`；聊天摘要本身的快取不帶它，不然隱藏之後那份快取會一直說著舊答案。

`pinned` 和 `muted` 規則相同，來源是 `pinned.json` 和 `muted.json`：只在為 true 時
出現，在寫 state 和推送單一列時蓋上。它們放在列上，而不是在最上層放一份 id 清單，
因為網頁的 `state-delta` 每次都會重送所有最上層欄位，但只帶有變動的列。靜音的聊天室
不發桌面通知，列本身和 `unread` 都不變。

`category` 規則也一樣，來源是 `categories.json`：只有放進分類的聊天室才有，在寫 state
和推送單一列時蓋上。最上層的 `categories` 照顯示順序列出所有分類名稱，空的分類也算；
它很小（最多 10 個名稱），所以跟著每個 `state-delta` 一起送。分類是 daemon 的偏好設定，
不是 LINE 本身的「聊天室分類」：協定裡沒有那個功能的呼叫，所以不會跟手機或 LINE
電腦版同步。名稱去掉頭尾空白後 1–20 個字；`全部`、`好友`、`群組`、`社群`、`AI`、
`官方帳號`、`一對一`、`釘選`、`★ 釘選` 保留給 client 的自動分區。

`official` 規則也一樣：只有跟官方帳號（LINE 機器人：店家、銀行、LINE 自己的 AI）的一對一
聊天室才有，在寫 state 和推送單一列時蓋上。daemon 從本來就為了名字在做的聯絡人查詢得知
（getContactV3 的 `userType` 是 BOT、getContactsV2 的 `capableBuddy`），不會為此另外發
請求，並跟名字一起存在 `names.json`。daemon 執行中它可能出現或消失，每次變動都會遞增
`chatsRevision`。client 會把沒有分類的官方帳號放進排在最後的自動分區 `官方帳號`。
面板和網頁版會把有未讀、沒靜音的官方帳號跟其他未讀的聊天室排在一起，讀過才放回去。

## `wanted`：從通知點進來的聊天室

點桌面通知的時候，daemon 會先寫一筆 `wanted`，再叫 shell 把面板打開。shell 的
IPC 只會 open／close／toggle，沒辦法帶參數，所以「要開哪一間」是走面板本來就在監看的
`state.json`。

- `chat` 是聊天室 mid，`at` 是點下去的毫秒時間戳。
- `seq` 跟 `events` 的一樣，**在同一個 daemon 行程裡嚴格遞增**：面板記住自己處理過的
  那一個，只認比它大的。同一間聊天室連點兩次也是兩筆（`seq` 不同），不會被當成重複。
  `bootId` 換了就代表計數從頭開始。
- 登出會把整個欄位拿掉：指向一間已經開不起來的聊天室，只會讓面板跳到空的對話。
- 欄位不會自己消失，所以面板不能只看「有沒有」，要看 `seq`。

## `call`：正在響的來電

LINE 的 op 50（`NOTIFIED_RECEIVED_CALL`）會把 1:1 來電寫進這裡，op 超過 60 秒的除外
（daemon 重開時可能拿到漏掉的 op）。`chat` 是來電者的
聊天室 mid，`at` 是 daemon 收到 op 的時間。網頁版在欄位還在的時候顯示「某某 來電中」。
對方掛斷時 LINE 不會送取消的 op，所以欄位會在三種情況下拿掉：那間聊天室的通話紀錄
（`CALL` 訊息）到了、過了 60 秒、或登出。群組通話不會寫這個欄位。

手機的通知串流會收到同一通電話的一筆 `notice`，`msg` 是
`"call-<op 的 createdTime>"`。這不是 message id，已讀游標不會把它丟掉。手機每個聊天室
只留一則通知：接著來的通話紀錄（同一間的一般 notice）會取代它，那間的 `clear` 會取消它。
見 `docs/web.zh-TW.md`。

通話紀錄的原始文字在 1:1 是 `Call History : 0 millisecs, Result: 77`，在群組是空的。
所以 `history`、`lastText` 和通知都改從它的 metadata 產生文字：

- 未接來電／未接視訊來電：別人打來，沒人接。
- 語音通話 3:25／視訊通話 3:25：有接通。
- 語音通話已取消／對方未接聽：自己打出去，沒人接。
- 語音通話／視訊通話：其他結果，不說原因。
- 群組語音通話開始／群組語音通話結束 12:34：群組通話。

## `events.json`：即時事件

`events.json` 是一個環狀緩衝，**只留最近 200 筆**，跟 `state.json` 分檔寫入。
事件爆量的時候重寫的是這份小檔，`state.json` 不必跟著長大或一直被重讀。
面板記住自己處理到哪個 `seq`，之後只吃比它大的，就不用為了一則新訊息重抓
整頁歷史。

```jsonc
{
  "updatedAt": 1735000000000,
  "bootId": "…",                       // 跟 state.json 的同一個，重啟就換
  "events": [                          // seq 由小到大
    { "seq": 1, "at": 1735000000000, "kind": "message", "chat": "u…",
      "message": { /* 跟 history 回傳的同一個形狀 */ } }
  ]
}
```

- `seq` 在**同一個 daemon 行程裡**嚴格遞增，不重複也不回頭。重啟會從 1 重來，
  所以 `bootId` 換了就代表「這是新的一輪」，面板要把 watermark 歸零。
- `at` 是毫秒時間戳，`chat` 是聊天室 mid（每一種 `kind` 都有，面板可以先照它篩掉
  不是現在這間的事件，不必看 payload）。
- 事件寫檔會**合併**：最密 250 毫秒一次（每秒 ≤ 4 次），一次進來一整串（相簿、
  被拆開的長句）不會讓面板重讀 20 次 events.json。
- 登出會把 `events` 清空（`seq` 不歸零，因為同一個 `bootId` 裡倒退的 seq 是面板唯一
  沒辦法解釋的情況）。
- 檔案只是**補齊**用的慢路：面板連著 socket 的時候，每筆事件先以 `{"event":…,"boot":…}`
  推播幀直接送達（見下），檔案隨後才寫入；斷線期間漏掉的，重連後靠讀檔
  補齊。

| `kind` | 欄位 | 什麼時候發 |
|---|---|---|
| `message` | `message`（跟 `history` 一則訊息完全同一個形狀，已解密、含 mentions／mediaState） | 收到新訊息，或自己送出（LINE 會把自己送出的也推回來，別的裝置送的一樣） |
| `read` | `by`（讀的人 mid）、`upTo`（他讀到的最新訊息 id） | 對方已讀，或自己在別的裝置上讀了 |
| `reaction` | `messageId`、`reactions`（**整串新的**，不是差異） | 有人加、換或收回表情 |
| `unsend` | `messageId` | 有人收回訊息（自己或對方） |
| `deleteChat` | `chat` | 在本機刪除該聊天室紀錄並自清單移除 |
| `deleteMessage` | `chat`, `messageId` | 在本機刪除單則訊息 |
| `edit` | `message`（編輯後的完整訊息） | 訊息被編輯 |
| `history` | `messages`（重新驗證過的那一頁裡，新出現或有變動的訊息） | 本機的訊息庫先回了舊頁、對帳後發現不同。依 id 合併，沒提到的訊息保留。每一筆都是環裡獨立的一筆，有自己的 seq |

`reaction` 給的是整串而不是差異，因為 LINE 的 op 一次只講一個人的新選擇；daemon 自己
留一份「這則訊息誰選了什麼」，從歷史載入時的 `raw.reactions` 起算，再照 op 移動。
沒被載入過的訊息只能從空的開始算（面板下次載入歷史就會校正回來）。

## Socket 指令

socket 指令（請求一行 JSON，回應一行 `{ok, data?, error?, code?, params?}`；
已收錄的拒絕原因會在 `error` 旁附上穩定的機器可讀錯誤碼 `code` 與選用的插值參數
`params`，供各端做本地化顯示）：

| cmd | 參數 | 成功時的 `data` |
|---|---|---|
| `history` | `chat`, `count`（1–200，超界夾住、非數字當 30）, `before?`（往前翻頁的訊息 id）, `refresh?`, `markRead?`, `recent?` | 訊息陣列，舊的在前 |
| `search` | `q`（1–100 個字）, `chat?`（一個聊天室 id）, `limit?`（1–100，預設 30）, `before?`（毫秒時間，只回比它舊的） | `{results, partial, more, scanned}`；見[搜尋](#搜尋) |
| `chatMedia` | `chat`, `before?`（上一頁的 `nextCursor`）, `limit?`（1–100，預設 60） | `{ items, nextCursor }`；見[照片和影片](#照片和影片) |
| `markRead` | `chat`, `upTo`（已讀到最新訊息 id 的十進位字串）, `force?` | `{ "marked": bool }`。若已讀位置已涵蓋 `upTo`、該列已是 0 未讀且沒有尚未計入的訊息，或 LINE 拒絕標記，就會是 `false`。`force: true` 表示這是人或 agent 明確要求的；daemon 沒有這則訊息，或訊息屬於別的聊天室時會拒絕 |
| `send` | `chat`, `text`, `mentions?`, `requestId?` | 無 |
| `reply` | `chat`, `text`, `replyTo`（要回覆的訊息 id）, `mentions?`, `requestId?` | 無 |
| `react` | `chat`, `messageId`, `type` | 無 |
| `reactions` | `chat`, `messageId` | `[{ "mid": "u…", "name": "…", "type": "LOVE", "url"?: "…", "mine": bool, "avatarPath"?: "…" }]`，順序和訊息的 `reactions` 相同 |
| `unsend` | `chat`, `messageId` | 無 |
| `deleteChat` | `chat` | 無（僅本機：清除本機 JSONL／`index.db`／草稿／媒體快取並自清單移除，直到收到新訊息）。`DELETE_NOT_SAVED`：什麼都沒刪。`DELETE_FILES_LEFT`：聊天室已刪除，也送出了 `deleteChat` 事件，但有些本機檔案還在；留下的訊息檔會在下次啟動時再刪 |
| `deleteMessage` | `chat`, `messageId` | 無（僅本機：從本機 JSONL／`index.db`／媒體快取移除，不會在 LINE 收回）。`DELETE_NOT_SAVED`：什麼都沒刪。`DELETE_MEDIA_LEFT`：訊息已刪除，也送出了 `deleteMessage` 事件，但有些媒體快取檔還在，之後依媒體快取上限清理 |
| `members` | `chat` | `[{ "mid": "u…", "name": "…" }]`，照名字排序 |
| `sendFile` | `chat`, `path`, `requestId?`, `original?` | 無（檔案太大或聊天室不支援時回拒絕訊息，見 [usage.zh-TW.md](usage.zh-TW.md#傳檔案與圖片)） |
| `probeClipboardImage` | `chat` | `{ "stage": "clipboard-….png" }`（沒有可送圖片時回中文拒絕） |
| `forwardMedia` | `chat`, `messageId`, `to`, `requestId?` | 無（把 `chat` 裡的一則 `IMAGE`、`VIDEO` 或 `FILE` 轉傳到聊天室 `to`；拒絕條件與 `download`、`sendFile` 相同） |
| `sendClipboardImage` | `chat`, `stage`, `requestId?` | 無 |
| `discardClipboardImage` | `stage` | 無（探測成功、但第二階段請求無法排入 socket 時釋放暫存） |
| `download` | `chat`, `messageId`, `original?` | `{ "path": "…" }`（原檔；`IMAGE` 只快取了縮圖時回傳縮圖，除非 `original` 是 `true`） |
| `preview` | `chat`, `messageId` | `{ "path": "…" }`（畫面上可見圖片的本機縮圖） |
| `albumsList` | `chat`, `refresh?`, `cursor?` | `{ "albums": [ … ], "hasMore"?: true, "nextCursor"?: "…" }`（從 MoaService 取得該聊天室的相簿清單，快取 30 秒） |
| `albumPhotos` | `chat`, `albumId`, `cursor?`, `limit?` | `{ albumId, photos, nextCursor }` |
| `albumPhoto` | `chat`, `albumId`, `oid`, `sid?`（`"a"` \| `"v"`） | `{ "path": "…" }`（存放在 `media/albums/` 的本機快取路徑） |
| `image` | `url`（`https://` 的公開圖片） | `{ "path": "…" }`（本機快取檔） |
| `stickers` | `refresh?` | `{ "packages": [ … ] }`，見下 |
| `sticons` | `refresh?` | `{ "packages": [ … ] }`，`react` 可用的 LINE 表情貼，見 [LINE 表情貼](#line-表情貼) |
| `sendSticker` | `chat`, `packageId`, `stickerId`, `version?`, `replyTo?`（要回覆的訊息 id）, `requestId?` | 無 |
| `hide` | `chat` | 無（把那一間從清單上拿掉，記在 `hidden.json`） |
| `unhide` | `chat` | 無 |
| `pin` | `chat` | 無（網頁上把這一列排到最前面，記在 `pinned.json`） |
| `unpin` | `chat` | 無 |
| `mute` | `chat` | 無（不發桌面通知，記在 `muted.json`） |
| `unmute` | `chat` | 無 |
| `categories` | 無 | `{ "categories": [{ "name": "…", "chats": ["<mid>", …] }] }`，照顯示順序 |
| `setCategory` | `chat`, `category?` | 無（把聊天室移進 `category`，沒有就新建；沒給或空白的 `category` 代表移出分類） |
| `renameCategory` | `name`, `to` | 無 |
| `deleteCategory` | `name` | 無（裡面的聊天室變成未分類） |
| `moveCategory` | `name`, `index`（整數，超出範圍會夾回清單內） | 無 |
| `phoneNotifications` | 無 | `{ "silencedWhileConnected": bool }`，從 LINE 讀取。`true` 代表次要裝置連線時，LINE 不通知手機。只能從 socket 使用，web bridge 會拒絕 |
| `setPhoneNotifications` | `silencedWhileConnected`（布林值） | `{ "silencedWhileConnected": bool }`，更改後重新向 LINE 讀取的值。值已經相同時不寫入。LINE 沒有保留更改時會失敗。更改已送出但讀不到結果時，錯誤會說明這一點：先重新讀取，再決定要不要再改。只能從 socket 使用，web bridge 會拒絕 |
| `ping` | 無 | 無（只查本機事件迴圈是否回應，不向 LINE 發請求） |
| `login` | `keepRestriction?` | 無 |
| `logout` | `keepRestriction?` | 無 |
| `sync` | `keepRestriction?` | `{ chats, link, at }` |
| `events` | `sinceSeq?`（預設 0）, `limit?`（1–1000，預設 200）, `chat?`, `kinds?`（事件 kind 名稱） | `{ streamId, lastSeq, oldestSeq, truncated, events, bootId }`：`sinceSeq` 之後的事件 |
| `subscribe` | 同 `events`，再加 `includeChats?` | 同 `events`。之後這條連線不關，收到依 `chat`／`kinds` 過濾的[推播幀](#推播幀)；聊天室列的推播只在 `includeChats: true` 時才送 |
| `logsQuery` | `level?`, `source?`（`"all"` \| `"daemon"` \| `"web"`）, `scope?`, `query?`, `sinceSeq?`, `sinceTs?`, `limit?`（1–500，預設 200） | `{ config, headSeq, truncated, entries }`：去識別化的本機除錯日誌（LINE 登入前即可呼叫） |
| `logsConfig` | `level?`, `ttlMs?`, `reset?` | `{ level, baseLevel, debugUntil, maxBytes, maxFiles, headSeq, droppedWebEvents }` |
| `logsIngest` | `entries`（最多 30 筆紀錄陣列）、選填 `source`（預設 `"web"`，或限本地受信任診斷使用的 `"daemon"`） | `{ accepted, dropped, level }`（`"web"` 來源每 60 秒最多收錄 120 筆） |

`ping` 不需要 LINE session，不做網路呼叫，直接回 `{ok:true}`。恢復流程也接受舊
daemon 對未知指令的拒絕，只要是這個請求的對應回覆。它檢查本機是否回應，不代表
LINE 連線正常。`login.reason: "qr_expired"` 只代表 QR/PIN 輪詢額度已耗盡；掃碼後
載入 profile 等一般請求逾時仍是 `network`。

web server 會檢查請求的 `Host` 是否符合 `ENIL_WEB_ADDR`（有設定時也接受
`ENIL_WEB_PUBLIC_ORIGIN`），不符時回 421。請求 URL 的 scheme 與監聽埠不同時也回 421。比較前會將
URL 主機格式正規化，包括 IPv4-mapped IPv6 位址。登入請求帶有
`Sec-Fetch-Site: cross-site` 或 `same-site` 時會回 403，不計入錯誤 key 次數。
帶有 `Origin` 的 POST 和 WebSocket 請求也必須與網頁同源。登入需要 web key。即使
沒有這些標頭，受保護的 API 路由仍需要有效 cookie，或使用[免 key 登入](web.zh-TW.md)：
Tailscale 擁有者的裝置，或在公開網址上通過驗證的 Cloudflare Access 憑證。

`POST /mcp` 需要同樣的登入，每次接受一則 `application/json` 的 JSON-RPC 訊息，上限
256 KiB。`Content-Length` 超過這個大小的訊息可以帶檔案，上限 8 MiB，最多同時 4 個，再多就回
503。回傳檔案的回覆最多同時產生 4 個，其餘排隊。
request 會得到 JSON 回覆；notification 或 response 得到 202。其他方法回 405，因為伺服器不開事件串流，也不保存 MCP session。批次訊息和不支援的 `MCP-Protocol-Version` 回
400。同時超過 32 個請求時回 503。

`version` 幀標示 `probeIds: true` 時，bridge 會在 `pong` 原樣帶回 `ping` 的 `probe` 編號，
編號須為 JavaScript 可精確表示的正整數。使用 `{"web":"ping","probe":23}` 或 `{"web":"ping"}`
可略過指令佇列。其他 JSON 排版會照常排隊。`stream` 幀的選用欄位 `current: true` 表示啟動識別碼、
持久事件串流和事件序號都與瀏覽器提供的游標一致。缺少確認時照常同步。即時事件序號與 SQLite
最新序號不同時，`events` 與 `subscribe` 會回傳 `truncated: true`。游標超前持久化進度時也要重新核對。
只有已提交的 SQLite 寫入才會取得持久的 `(streamId, seq)`。寫入失敗仍可即時傳送，
此時不帶串流識別碼，序號只適用於這次啟動，重啟後可能重用。已持久化的事件不可覆寫，
只允許補上保留範圍內的缺口。游標後的事件序號有缺口時，
即使重啟或套用篩選也會回傳此標記。當頁資料損毀時亦同。回放時會核對事件的序號、時間戳記、類型與聊天室是否和 SQLite 資料列相符。缺少操作資料的事件會被略過，該頁也會標記為需要重新同步。
游標為零時從最早保留的事件開始。單純篩選或達到分頁上限不會觸發此標記。

網頁 bridge 每個 WebSocket 文字幀送一個指令，並轉送 daemon 的回覆和推播。daemon
原子寫入 `state.json` 後，會通知其內建 web server 的共用 feed。網頁連線時，feed 也
每 500 毫秒檢查一次檔案，作為獨立 server 和外部變動的後備；中間的寫入可能略過。
瀏覽器提出
`enil-state-delta-v1` WebSocket 子協定後，會收到帶版本的 state 幀：

- `{ "web": "state", "generation": "…", "version": N, "state": … }`
  是完整快照。新連線先檢查檔案再送出完整快照；檔案不存在或無效時會等待。
- `{ "web": "state-delta", "generation": "…", "base": N,
  "version": N+1, "state": …, "remove": [ … ], "put": [ … ] }` 更新大型
  快照。`state` 取代除了 `chats` 以外的所有頂層欄位；已移除的欄位不會保留。
  `remove` 列出刪除的聊天 mid。每筆 `put` 是 `{ "index": I, "chat": … }`：
  先從舊清單移除這些 mid，再按 index 遞增順序插入其聊天列。index 以最後的清單為準。
  完整快照幀小於 20 KiB、帳號或 boot 變更、清單不相容，或 patch 沒有比較小時，
  bridge 會改送完整快照。時間戳記（包括心跳）仍留在 `state` 中。

Web bridge 會立即送出新的 `heartbeatSeq`。後續快照保留這個計數，即使合併多次檔案通知也能收到心跳。
只改到 `timings`、`stateBytes`、`updatedAt` 或 `refresh.at` 的寫入不會立刻送出，
要等它的 `updatedAt` 比上次送出的晚 90 秒才送。網頁不顯示這些欄位，這樣也仍能讓
網頁 180 秒的 offline 判斷持續收到心跳。下一個送出的幀會帶最新的值；其他變更都會
立刻送出。

每個 `state` 和 `state-delta` 幀都附有 `ageMs`：以伺服器時鐘計算，daemon 寫入這份狀態
到送出之間經過的時間。網頁從這個值繼續往上計時，不會拿 `updatedAt` 和自己可能不準的
時鐘比較。缺少 `ageMs` 時視為 0。

沒有該子協定時，bridge 只送完整的 `{ "web": "state", "ageMs": N, "state": … }` 快照，
供已開啟的舊版網頁使用。

`generation` 識別共用 feed，`version` 隨每次偵測到的變更遞增。網頁將快照與即時
聊天推播分開保存，忽略舊幀；delta 的 base 或 generation 缺失或不相容時會立即重新
連線，取得完整快照。該連線失敗時套用一般重連退避。daemon 的 `bootId` 與
`chatsRevision` 仍決定快照能否取代較新的聊天
推播。連線時 bridge 也會送出存在的 `{ "web": "events", "events": … }`。
指令的 `id` 必須是安全整數或最多 128 個 UTF-16 code unit 的字串；重複使用尚未
完成的 id，或超過 256 筆未完成指令，會關閉連線。這個用來對應回覆的 `id` 和下方
傳送用的 `requestId` 不同。bridge 拒絕剪貼簿指令，`sendFile` 只接受 web server
持有的上傳檔。

### 增量補齊事件

有持久游標的客戶端會提供 `enil-events-v2.<streamId>.<seq>`，優先於 v1。bridge 在初始
狀態之前傳送目前的串流識別碼，並補回 `seq` 之後最多 1,000 筆連續事件。同一個串流可跨重啟
補讀。若串流已更換、事件有缺口或頁尾尚未到達最新序號，bridge 會設置 `truncated` 並送出
空清單，讓客戶端重新載入歷史。socket 查詢上限兩秒，逾時會改為重新載入，不會重播無法確認
歸屬的檔案。查詢期間如果切換帳號，連線會關閉。

內建 bridge 會暫存即時事件，等初始快照與回放送出後再傳送。若即時事件缺少持久串流識別碼，
瀏覽器會從尚未寫入的第一筆事件之前要求回放，讓重啟後已重用這些序號的事件也能送達。
若 daemon 重啟後，同一持久串流的空白回放帶有 `truncated` 且最新序號較低，Web 會採用該序號
並重新載入歷史。若完整空白回放確認了要求的持久游標，也會捨棄上次啟動時未寫入的尾端序號。

兩種 bridge 都會在持久回放截斷時提供 `events.reason`。`query-failed` 表示查詢失敗，
瀏覽器會重新載入，不採用這份回覆的啟動識別碼、串流或序號。`head-regressed` 表示同一串流
重啟後的最新序號低於用戶端提出的游標。`gap` 表示回放不完整或串流已變更。同次啟動的回覆
不能降低游標。Web 只接受正的安全整數事件序號。比對收回或刪除事件時，以串流和序號為準；
僅即時送達的事件改用啟動識別碼和序號，較舊的訊框可用時間戳記和序號。
沒有可用位置時仍套用刪除，但無法證明另一個分頁已處理同一事件。

舊版 bridge 省略 `reason` 時，缺少串流識別碼且帶有 `truncated` 的空白回覆
仍表示查詢失敗。遇到未知原因時，瀏覽器會重新核對資料，保留原游標。

沒有持久游標的網頁仍可透過 v1 子協定提供事件位置。bridge 只讀取它，不會選用它，
所以 `/api/ws` 的 URL 不變：

- `enil-events-v1.tail`：網頁還沒看過任何事件（第一次連線）。events 幀的
  `events` 是空陣列。網頁開啟聊天室時會載入歷史，所以只需要水位，不需要整個
  200 筆的環。
- `enil-events-v1.<bootId>.<seq>`：網頁最後套用的事件。`bootId` 和
  `events.json` 相同時，幀只包含 `seq` 較大的項目。環已經丟掉的部分會讓第一個
  `seq` 大於 `seq + 1`，網頁照舊重新載入開啟中的聊天室。網頁比檔案新時（推播
  已送達，但合併寫入還沒寫出），不會收到項目，並保留自己的水位；同一個 boot 內
  `seq` 不會倒退。`bootId` 不同代表 daemon 重啟過，`seq` 從 1 重新開始：幀包含
  整個環。

帶 v1 位置時，幀是
`{ "web": "events", "events": { "bootId": …, "updatedAt": …, "events": [ … ],
"seq": N } }`。`seq` 是檔案中最大的 `seq`（環是空的時候為 0）。網頁把水位提高
到這個值，但不會降低。沒有帶位置，或位置格式不對的網頁，照舊收到原封不動的
檔案內容。

## 推播幀

面板連著 socket 的時候，daemon 會主動寫兩種**推播幀**。推播幀沒有 `id`、不對應任何
請求，跟回覆共用同一條序列化寫入通道，所以一行永遠完整：

- `{"event": <event>, "boot": "<bootId>"}`：事件環裡的一筆新事件（`history`
  事件也在裡面）。client 拿 `seq` 對自己的 watermark 去重；`boot` 跟已知的
  `bootId` 不同代表 daemon 重啟過，歸零後從 `events.json` 重新補齊。
- `{"chat": <row>, "chatsRevision": N, "boot": "<bootId>"}`：單一聊天室列
  欄位變動（新訊息的預覽、收回、頭像補上）時整列推過來。要換掉整列：省略的選填
  欄位（例如 `hidden`）代表已清除。`chatsRevision` 跳號時，表示 `state.json` 還有
  一份整列重建沒收到；先顯示這一列，但不能把那份檔案的版本當成已看過。`chatsRevision`
  也是這一列的水位線。同一欄位的檔案寫入如果帶著更舊的 revision 抵達，直接丟掉，不能
  蓋回已推播的新值。整列重建（refresh 輪、登出）不推，照舊由 `state.json` 收口。
  這種幀不進事件環、不帶 `seq`。

不認得推播幀的舊 client 只讀 `id` 對應的回覆，多出的行被忽略，行為不變。推播寫
不出去或對端讀太慢時 daemon 直接關掉這條連線，面板重連後靠 `events.json` 和
`state.json` 補齊。

未登入時除了 `ping`、`login`、`logout`、`hide`、`unhide`、`discardClipboardImage` 以外都回
`{ok:false, error:"尚未登入"}`；認不得的 cmd 回 `unknown cmd: <cmd>`。
`hide`／`unhide` 在門檻之前：它只寫我們自己的檔案、不碰 LINE，沒有理由因為 session
還沒接上就拒絕。兩個都是**冪等**的（已經隱藏的再隱藏一次照樣 `{ok:true}`，只是不寫
檔），`chat` 是空的則回 `{ok:false, error:"沒有指定是哪一間聊天室"}`。

`pin`、`unpin`、`mute`、`unmute` 的規則和 `hide`／`unhide` 相同：未登入也能用、
冪等、`chat` 是空的回同一個錯誤，不是聊天室 id 的則回
`{ok:false, error:"不支援的聊天室"}`。

分類指令的規則也一樣：未登入也能用，重複同一個變更回 `{ok:true}` 但不寫檔（刪除不存在的
分類也算重複）。`setCategory` 的 `chat` 是空的或不是聊天室 id，回上面同樣的錯誤。拒絕時
的錯誤訊息會用中文說明違反哪條規則（保留或過長的名稱、`最多 10 個分類`、分類已滿、名稱
已被使用、`沒有這個分類`），直接顯示即可。`deleteChat` 也會把聊天室移出它的分類。

若舊分頁有缺漏，可用 `enil-ctl history <chat> --before <id> --refresh` 補查。
`refresh: true` 需要本次工作階段中同一聊天室的 `before` 游標。即使本機已有舊訊息，
也會向 LINE 查一頁，仍遵守本機刪除設定與帳號限制，且不會傳送已讀。LINE 可能回傳少於要求的筆數。

`history` 可以直接回傳非空的本機快取頁，即使筆數少於 `count`；短頁不能證明沒有更舊訊息。
首頁的快取會由 daemon 在背景重新驗證。

`history` 先回文字與訊息資訊，不等待圖片下載；ListView 建立到畫面附近的圖片列時才送
`preview`。`image`、`preview`、原檔 `download` 與 `albumPhoto` 共用全 daemon
最多四筆的背景通道，回覆仍靠 `id` 對應，所以可能比後送出的互動指令晚回來。
傳訊息、回覆、收回等會改變狀態的指令仍照
接收順序執行。
`react` 也照接收順序開始，但只有下一個 `react` 會等它：換表情或 `UNDO` 不會跑到前一個表情
前面，查詢表情貼資料時也不會擋住訊息。
`forwardMedia` 也照接收順序開始，但可能要先下載原檔，所以後面的指令不等它完成；緊接著送出的
訊息可能先到。`to` 不支援時，daemon 不下載就直接拒絕。上傳開始前，登出、帳號限制（即使之後已解除），
或原訊息被收回、在本機刪除，都會讓它停止；連線關閉則不會。拿不到原檔時，不會改送縮圖。上傳中斷而
LINE 沒有回答時，回覆 `傳送失敗`（`SEND_FAILED`）：訊息可能已經送出，不要自動重送。
帶 `overtakeSends: true` 的 `history` 不等同一條連線上先前的傳送、草稿更新、`markRead` 與 `reactions`，
所以回傳的頁面可能還沒有正在傳送的訊息；除了 `react`，其他先前的指令仍會等。
沒帶這個欄位時，會等 `react` 以外的全部指令。
背景通道及各連線的佇列都有上限；滿載時，這些指令可能回覆
`媒體請求過多，請稍後再試`，而不繼續等待。

`chatMedia` 和 `sticons` 的回覆同樣不等待一般指令，並和下面的 `members` 共用每條連線的上限。

`members` 的回覆也不等待一般指令。成員名單使用各 client 共用的十分鐘記憶體快取；
快取命中時直接回覆。同一群組與 session 的同時查詢共用一次網路請求。
快取未命中時使用獨立的佇列，最多同時查詢兩筆、排隊 16 筆，不占用媒體名額。
每條連線可有 16 筆尚未回覆的 `members` 請求，與媒體分開計算；成員查詢滿載時回覆
`請求過多，請稍後再試`。關閉其中一個 client 不會取消其他 client 共用的查詢；
沒有 client 等待時，排隊工作會取消，已開始的工作則保留名額直到結束。
登出與帳號限制仍會阻止後續 LINE 請求。

六個傳送指令的 `requestId` 是選用的非空字串。面板和網頁替每次傳送產生唯一值。
每次傳送都要用新的值：最多 128 個、不含空白的可列印 ASCII 字元組成的不透明代號，例如
UUID。其他值的訊息仍會正常送出，但 daemon 不會回傳這個值。
這個值只留在本機，daemon 不會把它放進 LINE 訊息；daemon 在
`$XDG_STATE_HOME/enil/sent-requests.json` 記下哪一則 LINE 訊息對應這次傳送，之後
該訊息的 history 或 message event 就以同名欄位回傳，daemon 重啟後也一樣。socket 在
LINE 已接受訊息後斷線時，可以用相同的值確認結果。

對應關係來自 LINE 對這次傳送回覆的訊息 id。未使用端對端加密的媒體上傳不會拿到訊息
id；自己訊息的推播也可能比回覆先到，或回覆遺失。這些情況下，daemon 會在傳送進行中，
或在 LINE 已接受但沒有給 id、或傳送在 LINE 沒有回答的情況下失敗後 2 分鐘內，把推播到
同一聊天室、第一則內容相同（文字、貼圖 id 或媒體類型）的自己訊息對應到這次傳送。比對
順序是 LINE 已接受的傳送優先，其次是進行中的，最後是失敗的；同一組內先開始的優先。
LINE 拒絕的傳送，或還沒送到 LINE 就失敗的傳送，失敗之後不會再被對應。若在傳送進行中
已經對應到某則訊息，失敗時會收回：之後的 history 不再在那一則回傳這個值，但已經送出的
事件不會更正。若回覆指出的是另一則訊息，以回覆為準：之後的 history 會在那一則回傳這個
值，已經送出的事件同樣不會更正。內容比對只考慮這個 daemon
自己的傳送；client 不以相同文字或時間猜測。這次變更前存下的訊息，metadata 裡可能仍帶
有這個值（`ENIL_REQUEST_ID`），daemon 仍會讀取。client 沒有提供、傳送進行中 daemon
重啟而回覆沒有到達，或沒有訊息 id 的傳送在那 2 分鐘內沒有收到相符的推播時，這個欄位
不存在。登出後，進行中的傳送不再以內容比對；這個欄位只會出現在目前登入帳號自己送出的
訊息上。

## 草稿與未確認的傳送

未送出的文字、提及、回覆目標與游標位置存於
`$XDG_STATE_HOME/enil/panel-drafts.json`，以帳號及聊天室分開；每次編輯立即排入原子寫入，
寫入進行中時只保留後續最新快照，切換聊天室、關面板或重啟 shell 都能還原。斷線後尚未確認的 `requestId` 與樂觀
訊息也存在同一檔案，切換聊天室或重啟面板後仍會顯示並繼續精確核對。收到送出成功的
回覆，或斷線後在 history／message event 看到完全相同的 `requestId`，才刪除該次傳送
對應的草稿；送出失敗或尚未精確確認時仍保留。daemon 重啟期間的 `starting` 與可重試的
網路 `error` 不會被當成登出；明確進入 `idle`，或已結束且無法重試的 session 錯誤，
才會清除該帳號的草稿與未確認傳送。

網頁的草稿和 pending 傳送另存於瀏覽器 local storage，也依帳號和聊天室分開。未確認
的傳送不會自動重送。成功回覆會清除持久的 pending 列；網頁會在記憶體中快取最多
500 個已確認的傳送，直到收到自己的相同 echo 或 history。重新載入頁面會清除這份
記憶體快取。指令仍在執行時，提前收到的內容比對只算暫時匹配。若最後遭到明確拒絕，
即使先前的事件再次回放，失敗提示仍會保留。`LINE_UNREACHABLE`、`SEND_FAILED` 或回覆遺失
代表結果未確認。單靠事件流裡的認領（即時或重播）無法確認未確定的傳送，重新查詢歷史後才依請求識別碼核對。

## 指令細節

回應**一定寫得完整**：daemon 是用 `writeAll` 一路寫到最後一個位元組，不是靠一次
`conn.write`。unix socket 一次只吃得下緩衝區塞得下的量（實測 219264 位元組），
`stickers` 這種十幾萬位元組的回應會被截斷，而且不會有任何錯誤，面板只會等一個永遠
不會來的換行。萬一回應本身編不成 JSON（例如混進 BigInt 或循環參照），daemon 會回
`{ok:false, error:"回覆無法編碼"}` 並在 journal 留一行
`[cmd] <cmd> reply unserializable: <錯誤類別>`，值本身不進 journal。

`sync` 是手動同步：重建 push 連線（不等它完成）並重抓聊天列表。回報的一定是**收到這個
請求之後**才跑完的那一輪，剛好有一輪在飛就先等它結束。`chats` 是抓回來的
聊天室數量、`link` 是**同步開始當下**的 push 狀態（`"up"`／`"down"`；重建一開始就會把
狀態設成 down）、`at` 是完成時間的毫秒時間戳。抓失敗時
回 `{ok:false, error:"同步失敗：…"}`，後半是給人看的原因。手動同步會解除 LINE 限制帳號後的
暫停，登入和登出也會。帶 `keepRestriction: true` 時（MCP 工具會帶），這三個指令在暫停期間
都會被拒絕，不解除暫停。

`sync` 成功後，網頁會重新載入目前作用中的聊天室（如果有），並依是否可見決定
`markRead`。新 history 請求取代進行中的請求時會保留緩衝事件，並忽略舊請求的遲到
回覆。網頁的 history 與 members generation 計數器是本機狀態，不是 socket 協定欄位。

沒有游標也沒有已存訊息的聊天室，例如不在聊天列表裡的群組成員，會直接回空的一頁，不發
請求。帶 `recent: true` 且沒有 `before` 時（網頁點開一個人時會帶），daemon 才用
`getRecentMessagesV2` 問 LINE；每個聊天室每次登入只要 LINE 回覆過一次就不再問，還沒回來
時又收到的請求共用同一次查詢。LINE 回 `NOT_FOUND` 時代表還沒有對話，回空的一頁；其他錯誤
一律回報失敗，下次請求會再問。帳號受限期間不發請求，直接回空的一頁。

`members` 是 @ 用的群組成員名單，只有群組（`c…`）和 room（`r…`）能問；1:1（`u…`）回
`{ok:false, error:"這不是群組，沒有成員名單"}`。名單裡不含自己。daemon 快取十分鐘，
所以同一間聊天室來回開關只會真的抓一次。room 的名單多半拿不到，那時回
`{ok:false, error:"多人聊天室（room）拿不到成員名單"}`。面板不跳橫幅，等使用者真的
打了 `@` 才在選單裡說原因。網頁也會在 mention 選單裡顯示錯誤。

`image` 拿的是一張**公開**圖片的本機檔：daemon 抓進 `media/public-images/`（合併、
上限與清掃見 [architecture.zh-TW.md](architecture.zh-TW.md#公開圖片)），回 `{ "path": "…" }`，面板只讀 `file://`。只收
`https://`、不帶帳號密碼、回應的內容型別要是 `image/`，重導最多五次而且每一跳都得是
`https://`；任何一項不成立或抓不回來都回 `{ok:false, error:"圖片下載失敗"}`。面板
不會改成自己去連 HTTPS，那正是這支指令要避開的那條路。

`send`／`reply` 遵循 SAFETY.zh-TW.md 的群組金鑰規則。群組與已知啟用加密的舊型多人聊天室
每次傳送都會檢查現用金鑰，不相容時拒絕傳送，不會自動改送明文。核准草稿、貼圖及媒體
也適用。`GROUP_KEY_UNSAFE` 代表訊息未送至聊天室。個人聊天與未啟用加密的舊型多人聊天室
保留原有協商及重試規則。

聊天室可附帶 `groupKeyWarning`。`legacy` 表示金鑰格式有相容性風險，`mixed` 表示同一代金鑰
有兩種通過驗證的加密方式，`missing` 表示查詢收到 `NOT_FOUND`。此欄位只反映本次工作階段
的觀察，沒有警告也無法保證相容。即使用戶端讀取舊快取，送出時仍會獨立檢查。

`reply` 就是帶引言的 `send`：一樣的 `mentions` 驗證、一樣的加密、一樣的拒絕，只多一個
`replyTo`。少了它回 `{ok:false, error:"沒有指定要回覆哪一則訊息"}`。不擋的話訊息還是
送得出去，只是變成沒有引言的普通訊息，等於默默吃掉使用者挑的那一則。

`react` 的 `type` 是 LINE 的六個預設表情
`NICE`／`LOVE`／`FUN`／`AMAZING`／`SAD`／`OMG`、寫成 `sticon:<productId>:<emojiId>` 的
LINE 表情貼，或把自己的收回來的 `UNDO`；
其他一律回 `{ok:false, error:"不支援的表情"}`。訊息必須在 `chat` 裡：別的聊天室的回
「訊息不在這個聊天室」，快取和那個聊天室的封存都沒有的回「訊息不在快取裡」。一個人在同一則訊息上只會有一個表情，
再送一次就是換掉，不是疊加。帳號沒有的表情貼會被 daemon 或 LINE 拒絕，代碼是
`STICON_PACK_NOT_OWNED`；`STICON_REFUSED` 表示 LINE 不接受這個表情貼，
`STICONS_LOAD_FAILED` 表示讀不到帳號擁有的清單。失敗的表情 daemon 不會自己重送。

`reactions` 列出一則訊息有誰按了表情，一人一筆，也包含自己（`mine`）。資料來自 daemon
記憶體裡的表情，所以啟動後還沒讀過的訊息，或不認得的訊息，都回空陣列。只有還不知道的
名字才會向 LINE 查詢，帳號受限期間完全不查。查不到名字時 `name` 是空字串；頭像還沒存到
本機時沒有 `avatarPath`。

## 搜尋

`search` 讀本機的訊息庫 `STATE_DIR/messages/<myMid>/<chatMid>.jsonl`，不會去問
LINE，所以只找得到這台 daemon 存下來的訊息：它執行期間收到的訊息，以及面板開過的
歷史頁。沒有索引，每次請求都重新串流讀檔。

比對方式是不分大小寫的子字串比對，只看純文字訊息（`contentType` 為 `NONE`）的
文字，所以中文、日文這類不用空白分詞的文字也找得到。貼圖、圖片、檔案、FLEX 的
`altText` 和引言文字都不比對。後來收回的訊息（`_unsent` 或 `UNSENT`）一律不回；
編輯過或重新抓過的訊息只算一次，以最後一行為準。斷掉或不合法的行會跳過。

Letter Sealing（E2EE）的文字只有在訊息庫存的是解密後內容時才找得到。推播收到的
訊息是解密後才寫入，所以找得到；歷史頁照 LINE 傳來的原樣寫入，所以只透過歷史頁
看過的 E2EE 訊息只有 `chunks`，比對不到。

已隱藏的聊天室預設跳過，除非 `chat` 指定它。聊天室依聊天清單順序讀取。結果新的
在前（先比 `time`，再比 id），每筆是 `{chat, id, time, from, fromName?, snippet,
match}`。`snippet` 是命中處前後約 120 個 UTF-16 單位的文字，換行壓平，截斷處加
`…`。`match` 是命中範圍在 `snippet` 裡的 `[start, end)`，單位是 UTF-16。`more`
為 `true` 表示還有更舊的結果；用最後一筆的 `time` 當 `before` 再問一次（同一毫秒
的訊息在這個邊界可能被跳過）。

同一時間只跑一個掃描。每 2000 行讓出一次事件迴圈，超過 2 秒就停下，回
`partial: true` 和目前找到的結果。`scanned` 是讀過的聊天室檔案數。拒絕訊息：
`沒有搜尋文字`（`q` 是空的）、`搜尋文字太長`（超過 100 個字）、`不支援的聊天室`
（`chat` 不是聊天室 id）和 `before 不對`。只讀帳號目錄底下直接放的一般 `.jsonl`
檔，symlink 會跳過。

在合成資料上（121 個聊天室、100,000 則訊息、98.5 MB，一半是 E2EE chunks）搜尋
約 360–460 ms，事件迴圈最長只被卡住約 6 ms。`deno task bench:search` 可以重跑
這個量測。掃描成本約每 MB 4–5 ms，所以 2 秒的預算大約涵蓋 400 MB 的訊息庫；
更大的訊息庫就需要索引。

## 照片和影片

`chatMedia` 從本機索引和訊息庫列出一個聊天室的 `IMAGE` 與 `VIDEO` 訊息，新的在前（先比
`time`，再比 id）。它不會去問 LINE，所以只有這台 daemon 存下來的訊息。已收回和在本機刪除的
訊息不會列出。每筆是 `{id, time, fromName?, contentType, mediaState, previewable?,
mediaPath?, mediaCached?, fileName?, fileSize?}`，欄位意義和 `history` 相同；還不知道名字時
沒有 `fromName`。過期的項目仍會列出，`mediaState` 為 `"expired"`，除非檔案已在本機。

`nextCursor` 是不透明的字串，最後一頁之後為 `null`。把它當 `before` 送回即可；同一時間的訊息
不會漏掉，也不會重複。一頁可能少於 `limit` 筆，甚至是空的，但仍有 `nextCursor`。拒絕訊息：
`不支援的聊天室` 和 `before 不對`。

列出的訊息都能用 `preview` 和 `download`，即使沒有任何 `history` 頁載入過它。
## 貼圖

`stickers` 是這個帳號**自己擁有**的貼圖包，照貼圖小舖給的順序，最多 100 個：

```jsonc
{ "packages": [
  { "id": "1",                      // 貼圖包編號（十進位）
    "name": "饅頭人&詹姆士",
    "version": 3,                   // STKVER；小舖沒給就是 0
    "stickers": [
      { "id": "4",
        "url": "https://stickershop.line-scdn.net/stickershop/v1/sticker/4/android/sticker.png",
        "animated": false }
    ],
    // LINE 在貼圖包分頁上顯示的小圖
    "iconUrl": "https://stickershop.line-scdn.net/stickershop/v1/product/1/android/tab_on.png" }
] }
```

daemon 不檢查 `iconUrl` 的檔案是否存在；讀不到時，請改用該貼圖包的第一張貼圖。
有聲貼圖包的每張貼圖另有 `soundUrl`，是同一個 CDN 上的 m4a，daemon 同樣不檢查它是否存在。

daemon 快取一小時，`{"cmd":"stickers","refresh":true}` 會重抓（同一刻只會有一輪在跑，
兩個面板同時開不會變成兩倍的請求），但不到 30 秒前抓的清單會直接沿用。清單來自 LINE 貼圖小舖的
`getOwnedProductSummaries`，但**那支 API 不回貼圖 id**，所以每個貼圖包的貼圖是再去抓
公開的 `productInfo.meta`（不需要登入）。抓不到的那個貼圖包 `stickers` 會是**空陣列**。
帳號確實有這個貼圖包，只是這次讀不到，讓它從清單裡消失只會更難解釋。`animated` 是
**整包**的性質不是單張的：LINE 的 JSON 沒有逐張的旗標，收到的貼圖也只有 `STKOPT`。
`url` 跟收到的貼圖走同一條 CDN 路徑，面板兩邊可以共用同一段畫圖的程式。登出會把快取
清掉，因為換一個帳號就是換一批貼圖包。

小舖那邊出事分兩句：請求本身失敗（連不上、Thrift 丟例外）是
`{ok:false, error:"貼圖清單讀不到：<原因>"}`；回來的東西**根本不是一份清單**（該有
list 的欄位不是陣列、或整包不是物件也不是陣列）是
`{ok:false, error:"貼圖清單格式不對"}`，`sendSticker` 也用同樣兩句。分兩句是因為
「讀不到」會讓人去看自己的 Wi-Fi，而那時候封包其實好好地回來了。**欄位不存在不算
出事**：Thrift 沒東西可放的欄位是整個省略的，所以一個貼圖包都沒有的帳號、以及剛好
滿頁之後的下一頁，回來的都是「沒有那個欄位」的物件，那是空的一頁不是壞掉的小舖。
以前這兩種一律當成空清單，結果是選單開起來空的、還被快取一小時，而且哪裡都沒有一句
話。

`sendSticker` 送出一張貼圖。`packageId`／`stickerId` 是十進位編號，`version` 選用
（不給就用清單裡那一包的 `version`）。`replyTo` 選用，帶了就是用貼圖回覆那則訊息。編號形狀不對回
`{ok:false, error:"貼圖編號不對"}`，貼圖包不在自己的清單裡回
`{ok:false, error:"這個貼圖包不在你的貼圖清單裡"}`。LINE 對 metadata 照單全收，
擋不下來的話對方收到的是一顆放不出圖的空泡泡，而且收不回來。**不檢查**那張貼圖在不在
那一包裡：`stickers` 是空的那幾包本來就沒得檢查，擋下來等於把 daemon 讀不到清單這件事
算在使用者頭上。貼圖**不走 E2EE**（內容就是 metadata，而 metadata 本來就不加密），
送出之後跟 `send` 一樣由 LINE 把自己送出的推回來，面板收到的是 `message` 事件。
整包是動態的（`animated`）就多帶一個 `STKOPT: "A"`，有聲的帶 `"S"`，兩者都有帶 `"AS"`，
其他貼圖包整個欄位不帶。
linejs 的 `getStickerURL()` 只有看到 `A` 才給 `sticker_animation.png`，不帶的話連
自己推回來的那則都是不會動的那一格。面板畫的時候再換回靜態網址：APNG 在 Qt 裡只
畫得出第一格，一張卻要幾百 KB。

## LINE 表情貼

`sticons` 列出可以用來按表情的 LINE 表情貼：

```jsonc
{ "packages": [
  { "id": "670e0cce840a8236ddd4ee4c",
    "name": "LINE Basic Emoji",
    "version": 3,
    "animated": false,
    "iconUrl": "https://stickershop.line-scdn.net/sticonshop/v1/product/670e0cce840a8236ddd4ee4c/android/tab_on.png",
    "sticons": [
      { "id": "001",
        "url": "https://stickershop.line-scdn.net/sticonshop/v1/sticon/670e0cce840a8236ddd4ee4c/android/001.png",
        "alt": "heart eyes Moon" }    // LINE 提供的英文說明，可能是空字串
    ] }
] }
```

最前面是 LINE 自己的兩組，接著是帳號擁有的，最多 100 組，保留一小時，登出時清除。`refresh` 只重抓 30 秒以上的清單。讀不到小舖時，
回覆是上次列出的那幾組，沒有的話只有 LINE 自己的兩組，並在 `error` 說明原因（和拒絕一樣附上
`code` 與 `params`）；下一次請求會再問一次小舖。讀不到 `meta.json` 的那一組沿用上次的內容；
從來沒讀到過時 `sticons` 是空陣列，`animated` 不代表任何事，下一次請求會再讀一次。
daemon 不檢查圖片是否存在。

`react` 不等這份清單。LINE 自己的兩組不需要查詢。帳號擁有的，即使清單超過一小時也直接使用，
並在背景更新，帳號受限期間除外。只有這個 session 從沒拿到清單時才會問小舖，而且失敗後一分鐘內
不再問。從沒讀到過內容的那一組，這時只重讀那一組；仍然讀不到就以 `STICON_PACK_UNREADABLE` 拒絕。

`unsend` 只收得回**自己傳的**訊息，別人的回
`{ok:false, error:"只能收回自己傳的訊息"}`；daemon 是從自己的游標表或封存看送出者的，
不必為了拒絕先去問 LINE。訊息必須在 `chat` 裡，拒絕方式和 `react` 相同。收回成功之後 LINE 會把
`DESTROY_MESSAGE` 推回來，面板收到的是 `unsend` 事件，daemon 不會自己補一筆。

`send` 的 `mentions` 是選用的，`[{ start, end, mid }]` 或 `[{ start, end, all: true }]`：

- **`start`／`end` 是 `text` 的 UTF-16 code unit 位移，半開區間 `[start, end)`。**
  一個中日韓字算 1，BMP 以外的表情符號（surrogate pair）算 2，也就是 JavaScript
  `String` 的 `length` 和 `substring` 用的那個單位，兩邊都是 JS，誰都不用換算。
  這是 LINE 自己的單位：linejs 用 `parseInt` 讀 `MENTIONEES` 的 `S`／`E` 再交給
  `String.prototype.substring`。
- `mid` 是 `u` + 32 個小寫十六進位字；`all: true` 是 @全部，不帶 mid。
- daemon 會驗：不是整數、超出 `text` 範圍、頭尾顛倒、mid 形狀不對、或跟前一段重疊的
  **整筆丟掉**，其餘照送。壞掉的 mention 只賠上自己那一個標記，不會害整句話送不出去。
- daemon 把它組成 LINE 的 `contentMetadata.MENTION`。這段 metadata **不加密**（E2EE
  只加密本文），所以位移描述的是對方解密後看到的那串字。

## 訊息格式

`history` 回傳的訊息（欄位沒值時是整個不存在，不是 `null`）：

| 欄位 | 型別 | 何時有 |
|---|---|---|
| `id` | string | 一律 |
| `chat` | string | 一律，就是請求裡的 `chat` |
| `from` | string | 一律，送出者 mid（來源缺漏時是空字串） |
| `fromName` | string | 一律，解不出名字就退回 mid |
| `text` | string | 一律；解不開的 E2EE 是空字串 |
| `time` | number | 一律，毫秒 |
| `contentType` | string | 一律；`NONE`／`IMAGE`／`VIDEO`／`STICKER`／`FLEX`… |
| `decryptFailed` | boolean | 一律；E2EE 沒解開時為 `true` |
| `hasMedia` | boolean | 一律；已收回的訊息一律 `false` |
| `unsent` | boolean | 一律；對方收回的訊息為 `true`，`text` 是「已收回訊息」 |
| `mediaState` | string | 一律；`ok`／`unsent`／`expired`，附件打不開的原因 |
| `expiresAt` | number | `FILE` 的 metadata 有 `FILE_EXPIRE_TIMESTAMP`；毫秒 |
| `previewable` | boolean | 附件可用低成本縮圖；目前是 `IMAGE` 與有獨立縮圖的 `VIDEO`。縮圖不隨 history 走：可預覽的那幾則由面板再送 `preview` 換本機路徑 |
| `chatEvent` | object | 解得出來的 `CHATEVENT`，見[群組事件](#群組事件)；`text` 是中文 fallback |
| `altText` | string | `FLEX` 且拆得出版面；`RICH` 也有，LINE 沒附文字時是空字串 |
| `flexImages` | string[] | `FLEX` 且拆得出版面；只收絕對 `https://` 圖片 |
| `flexText` | string | `FLEX` 卡片裡有文字；每個區塊一行 |
| `flexLinks` | object[] | `FLEX` 卡片會開啟網頁；`{ label, url }`，只收 `https://`，最多 20 個不同網頁。指向同一網頁的按鈕，每種標籤各列一筆，這類額外標籤最多 40 筆；超過上限的按鈕，標籤留在 `flexText` |
| `richImage` | object | `RICH` 且有可讀的 `https://` 圖片；`{ image, width, height, areas }`。每個區域是 `{ label, url, x, y, width, height }`，單位和 `width` × `height` 相同，只收 `https://` 網頁，最多 50 個。`image` 由 client 直接載入，daemon 不快取 |
| `stickerUrl` | string | `STICKER` 且 metadata 有 `STKID` |
| `stickerSoundUrl` | string | `STICKER`，`STKID` 是十進位編號且 `STKOPT` 含有 `S`；`stickershop.line-scdn.net` 上的 m4a，daemon 不檢查檔案是否存在。收回後不帶 |
| `stickerPackageId` | string | `STICKER` 且 metadata 的 `STKPKGID` 是十進位編號；貼圖包的頁面是 `https://store.line.me/stickershop/product/<id>/zh-Hant` |
| `photoGroup` | object | LINE 標記為同一次傳送的 `IMAGE`／`VIDEO`；`{ id, index, total }`，`index` 從 1 起算。`id` 相同的訊息是同一組。不是每個傳送端都會標記 |
| `fileName` | string | metadata 有 `FILE_NAME` |
| `postEvent` | object | 解得出來的 `POSTNOTIFICATION`：`{kind: "album", album, count, albumId?}`（`count` 為 0 表示 LINE 沒給數量，只是更新了相簿）或 `{kind: "note", text}`（`text` 可能是空字串）。從 `contentMetadata` 的 `serviceType` AB／GB／NT 解出；`text` 是中文 fallback。可能帶 `url`：在 LINE app 打開這篇貼文的 `https://line.me/R/…` 連結（`line://` 會改寫成這個形式，其他網址一律丟掉）。記事本貼文的第一張圖在 `privnote/post` 或 `scrap/s` 時會標 `previewable`，`preview` 拿到的是 OBS 的 480 寬縮圖；帶有有效 `albumId` 與 `album/a` 預覽圖的相簿通知也會標為 `previewable` 並改由 MoaService 取得。 |
| `fileSize` | number | metadata 有 `FILE_SIZE` |
| `audioMs` | number | `AUDIO` 且 metadata 有正數的 `AUDLEN` 或 `DURATION`；ms |
| `location` | object | `LOCATION` 且位置有效，含 E2EE；`{ title, address, latitude, longitude }`，沒有的欄位是空字串 |
| `mentions` | object[] | 訊息 metadata 有 `MENTION`；`{ start, end, name, mid? , all? }`，位移單位同上，`all` 的 `name` 是「全部」 |
| `sticons` | object[] | 可讀的 `NONE` 訊息，且 metadata 的 `REPLACE` 有 LINE 表情貼；`{ start, end, url }`，位移單位同上，已排序且不重疊。`text` 保留每個表情貼的替代文字，例如 `(brown)`，所以 client 可以不理這個欄位；`url` 是 `stickershop.line-scdn.net` 上的靜態 PNG |
| `replyTo` | object | 這則是回覆（`messageRelationType` 是 `REPLY`）；`{ id, fromName?, text?, contentType?, stickerUrl? }` |
| `reactions` | object[] | 這則有表情；`[{ type, url?, count, mine }]`。六個預設表情照 LINE 列舉的順序，接著是 LINE 表情貼（`sticon:<productId>:<emojiId>`），數量多的在前，一樣多時先出現的在前。`url` 是 LINE 表情貼的圖片 |
| `readBy` | object | **只有自己傳的**訊息才有；`{ count, all }` |
| `fromAvatar` | string | 送出者有大頭貼而且已經抓下來了；本機檔案路徑 |
| `requestId` | string | 這則訊息對應這個 daemon 一次帶非空 `requestId` 的傳送（見上方傳送約定） |

### 群組事件

`chatEvent` 說明群組裡發生了什麼事。LINE 不附文字，只給 `LOC_KEY` 和 `LOC_ARGS`；
daemon 認不得的事件不會有 `chatEvent`，client 顯示為尚未支援。

| `kind` | 其他欄位 | `LOC_KEY` |
|---|---|---|
| `announcement` | `actor` | `C_MA` |
| `join` | `actor` | `C_MJ`、`A_MJ`、`A_MC` |
| `leave` | `actor` | `C_ML`、`A_ML` |
| `invite` | `actor`、`members`、`count` | `C_MI`、`C_GI`、`A_MI` |
| `cancelInvite` | `actor`、`members`、`count` | `C_IC` |
| `remove` | `actor`、`members`、`count` | `C_MR`、`A_MR` |
| `rename` | `actor`、`name` | `C_PN` |

名字都是顯示名稱，拿不到時是空字串，不會出現 mid。`count` 是這個事件涉及的人數，
`members` 最多列出前五人。

`replyTo` 除了 `id` 以外的欄位都是**盡力而為**：LINE 不會把被引用的那則跟著送過來，
每一則都去補抓等於一個泡泡一趟往返，所以 daemon 只從自己這輪渲染過的訊息裡查
（最近 500 則，`text` 截到 200 字）。查不到就只有 `id`，面板照樣要畫得出來
面板這時會把引言畫成「訊息」。`contentType` 是被引用那則的類型：圖片和貼圖的 `text`
是空的，client 靠它說明引用了什麼；引用的是貼圖時另有 `stickerUrl`。已收回的訊息
兩個都不帶。收到 `unsend` 或 `deleteMessage` 時，client 要把引用那則的引言清到只剩
`id`。

`reactions` 的 `mine` 是「自己有沒有選這一個」。同一則訊息上一個人只算一次，
所以 `count` 加起來就是有多少人按過。

`readBy` 的 `count` 是「除了自己以外，已經讀到這則的人數」，`all` 是「daemon 知道的
人都讀到了」。只有 1:1 會看 `all`：對方讀了就畫成「已讀」。群組和 room 一律畫「已讀 N」，
全員都讀了也一樣，跟 LINE 相同。
分母是 `getMessageReadRange` 回報有 range 的成員（扣掉自己）。什麼都不知道的時候
**整個欄位不存在**，不是 `count: 0`，因為不能把「不知道」畫成「沒人讀」。開聊天室時抓
一次，之後靠 `read` 事件更新。
