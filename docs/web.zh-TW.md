# 網頁版

[English](web.md)

daemon 也可以用網頁提供 LINE。一台機器執行 daemon、持有 LINE session，tailnet
裡的任何瀏覽器都可以使用它。這些瀏覽器共用 daemon 的那一個 LINE 登入，不會在你的
LINE 帳號裡多出裝置。

![打開群組聊天室的網頁版](images/web-zh.png)

網頁版預設關閉，設定 `ENIL_WEB_ADDR` 才會啟動。

| 變數 | 作用 |
|---|---|
| `ENIL_WEB_ADDR` | 要監聽的 `host:port`。請用這台機器的 Tailscale IP，例如 `100.64.0.1:3440`。不要用 `0.0.0.0`：對機器實際 IP 的請求會被拒絕。 |
| `ENIL_WEB_KEY` | 登入用的 key：16 個以上的 `A-Z a-z 0-9 - . _ ~`。沒設定或格式不對時，每次啟動都會產生新的 key。 |
| `ENIL_WEB_TAILSCALE_LOGIN` | 哪個 Tailscale 帳號的裝置可以免 key 使用網頁。不設定：擁有這台機器的帳號。完整 `LoginName`（例如 `owner@example.com` 或 `owner@github`）：該帳號。`off`：不開放，所有裝置都要輸入 key。 |
| `ENIL_WEB_PUBLIC_ORIGIN` | 穿透通道對外提供網頁的 `https://host[:port]`。見[走自己的穿透通道](#走自己的穿透通道)。不設定：只接受 `ENIL_WEB_ADDR`。 |
| `ENIL_WEB_ACCESS_TEAM` | Cloudflare Access 的 team 名稱：`example.cloudflareaccess.com` 就填 `example`。見[用 Cloudflare Access 登入](#用-cloudflare-access-登入)。不設定：公開網址上的每個瀏覽器都要輸入 key。 |
| `ENIL_WEB_ACCESS_AUD` | 網頁前面那個 Access 應用的 64 位 Application Audience（AUD）tag。多個值用逗號分開，例如要加上[agent](#讓-ai-agent-進來)時。要和 `ENIL_WEB_ACCESS_TEAM` 一起設定。 |
| `ENIL_WEB_MCP_CLIENT_ID` | agent 登入 `/mcp` 用的 OAuth 用戶端編號。設定後，「設定」裡會出現**連接 AI**。見[讓 AI agent 進來](#讓-ai-agent-進來)。不設定：不顯示按鈕。 |

設定有效的 `ENIL_WEB_KEY` 時，daemon 啟動會記錄
`[web] sign in: http://100.64.0.1:3440/`，不會顯示 key。daemon 自行產生新 key 時，
這行會包含帶有該 key 的連結。在每個瀏覽器開啟位址後，輸入 key。之後瀏覽器最多保留
cookie 400 天。
能連到位址且持有 key 或有效 cookie 的人都能讀取和傳送訊息。換掉 key 並重啟
daemon，會讓所有瀏覽器登出。「離開網頁」只清除該瀏覽器的 cookie，不會撤銷已複製的
cookie，也不會登出 LINE。如果 cookie 或 key 可能外洩，請更換 key。網頁使用
HTTP，因此 cookie 沒有 `Secure` 屬性。請使用可信任的 Tailscale 網路，並保護登入
連結。

連結登入和表單登入各有獨立的鎖定，適用於整個 web server。任一方式在十分鐘內收到
十次錯誤 key，就會暫時阻止該方式登入，正確 key 也受阻，直到其中一次錯誤超過十分鐘。
若只有連結被鎖定，請在登入頁面輸入 key；若只有表單被鎖定，仍可使用登入連結。
兩種方式合計最多允許十分鐘內輸入 20 次錯誤 key。
`Host` 與 `ENIL_WEB_ADDR` 不符的請求會回 421，`ENIL_WEB_PUBLIC_ORIGIN` 指定的網域除外
（見[走自己的穿透通道](#走自己的穿透通道)）。帶有
`Sec-Fetch-Site: cross-site` 或 `same-site` 的登入請求會回 403，且不計入鎖定次數。
帶有 `Origin` 的 POST 和 WebSocket 請求必須與網頁同源；沒有 `Origin` 的請求也會允許，以支援非
瀏覽器 client。這項檢查不取代身分驗證。伺服器最多同時接受 32 條 WebSocket 連線。

瀏覽器的 local storage 會存草稿、回覆目標、mention、未確認的傳送和最近送出的貼圖編號，
也可能快取媒體。「離開網頁」不會清除這些資料。要刪除它們，請清除瀏覽器的網站資料與快取；
這也會清除 cookie。網頁收到 LINE 登出狀態時，會清除該帳號的草稿和最近使用的貼圖。

如果位址還不存在（Tailscale 還在啟動），daemon 每 10 秒重試一次，LINE 本身照常運作。

## 在自己的 Tailscale 裝置上自動登入

`ENIL_WEB_ADDR` 是 Tailscale 位址時，這個功能預設開啟。伺服器會向本機 Tailscale
查詢這台機器自己的位址屬於哪個帳號（`tailscale whois --json <ENIL_WEB_ADDR 的 IP>`），
讓該帳號的裝置免 key 進入。每五分鐘重新查詢一次；Tailscale 沒有回應，或還沒列出這台
機器（已停止或還在啟動）時，下一個請求就會再查，所以 daemon 比 Tailscale 先啟動也
沒關係。這台機器帶 tag 或是共用裝置時
沒有擁有者，所有裝置都要輸入 key。要指定其他帳號，把 `ENIL_WEB_TAILSCALE_LOGIN`
設為該帳號的完整 `UserProfile.LoginName`；要關閉，設為 `off`。macOS 的 App Store 版 CLI
位於 `/Applications/Tailscale.app/Contents/MacOS/Tailscale`；Linux 的 `tailscale`
必須在 daemon 的 `PATH` 裡。不需要額外的服務或代理，繼續開啟原本的
`http://<Tailscale-IP>:3440/` 即可。

伺服器會向本機 Tailscale 查詢實際 TCP 來源 IP 的擁有者，不採信 HTTP 標頭裡的帳號。
只有原生 tailnet IP、屬於擁有者帳號且沒有 tag 的裝置可以自動登入。其他帳號或帶 tag
的裝置仍須輸入 web key。Tailscale 沒有回應時，伺服器回 503 而不是 401：網頁會顯示
「正在連線到你的 LINE」並持續重試，不會要求輸入 key，也不會清掉已快取的聊天。
這個畫面也有「改用 web key 登入」。確定無法判斷時不會等待：CLI 不存在或無法執行，
或 Tailscale 不認得來源位址時，伺服器回 `signedIn:false`，網頁會要求輸入 key。
daemon 會記錄一次實際生效的設定，例如 `[web] tailscale keyless sign-in: owner <login>`
或 `off (<原因>)`。請保留固定 `ENIL_WEB_KEY`，以便 CLI 無法使用時
登入。指定帳號擁有的所有裝置都會取得權限，因此只應填入自己的帳號。請直接連線；
反向代理或 subnet router 可能隱藏瀏覽器的來源身分，帶有代理標頭的請求不會自動登入。

身分查詢結果最多快取 15 秒。Tailscale 自動登入不會產生長期瀏覽器 cookie。已建立的
WebSocket 會保持授權直到斷線；新的 HTTP 請求與 WebSocket 握手會再次查驗身分，並可能
使用快取。更換 web key 只會撤銷以 key 登入的 cookie。要停用自動登入，請設定
`ENIL_WEB_TAILSCALE_LOGIN=off` 並重啟 daemon；重啟也會關閉既有 WebSocket。「離開網頁」
會清除以 key 登入的 cookie，但已獲准的 Tailscale 裝置仍可立即免 key 再次進入。

## 網頁版能做和不能做的事

網頁送出的指令和 panel 相同，透過 WebSocket 轉到 daemon 自己的 socket。和 panel
不同的地方：

- 檔案要先從瀏覽器上傳，再傳送。上傳的檔案放在 `media/web-uploads/`；daemon 回覆
  傳送結果後，bridge 會嘗試刪除，不論成功或失敗。殘留的上傳檔（包括未送出或回覆
  遺失的檔案）超過 24 小時後，會在啟動時或之後每小時的清掃中刪除；daemon 停止或
  刪除失敗時可能留得更久。上傳檔共用 1 GiB 儲存上限，最多同時進行四個上傳。上傳
  連續 30 秒沒有資料，或總時間超過一小時，就會停止。無法上傳的檔案會留在聊天室，
  顯示為傳送失敗並提供「重送」。如果已經上傳完成，只是送出前斷線，重送會直接使用
  已上傳的檔案；不再需要或關閉頁面時，網頁會要求伺服器刪除它。重新載入頁面後，
  重送會請你重新選擇檔案。daemon 更新後，網頁通常會自動重新載入；還有未送出的檔案時，
  會改為顯示附有「重新載入」的提示。
- 剪貼簿指令一律拒絕，因為它們讀的是 daemon 那台機器的剪貼簿，不是瀏覽器的。
  要傳圖片，請直接貼到網頁裡，送出前會先讓你確認。剪貼簿同時有格式化文字時（例如複製的試算表儲存格），
  只會貼上文字，不會送出圖片。
- WebSocket 只轉送網頁本身會送出的指令，其他 daemon 指令一律拒絕。
- 網頁只能讀 media 快取和登入 QR。這個邊界假設 state 目錄沒有被不可信任的本機程式
  更動。以 daemon 使用者身分執行的程式本來就能直接讀取 `storage.json`。
- 伺服器可透過 `/api/file` 直接顯示 JPEG、PNG、GIF、WebP 和有 ISO-BMFF `ftyp`
  標記的檔案；其他檔案預設下載。透過 `/api/open`（`?open=1`）開啟檔案時，會先以
  magic bytes 驗證安全白名單（圖片、MP4／WebM／QuickTime／音訊、PDF、Office
  `.docx`／`.xlsx`／`.pptx`／`.doc`／`.xls`／`.ppt`，以及不含 NUL 的純文字
  `.txt`／`.md`／`.csv`／`.json`／`.log`——絕不內嵌 HTML、SVG 或可執行內容），並拒絕
  跨站 `Sec-Fetch-Site` 請求。通過 magic bytes 驗證的 PDF 在 `open=1` 時刻意省略
  CSP `sandbox`，讓瀏覽器內建 PDF 檢視器能正常繪製；這個同源 PDF 文件取捨以 `%PDF-`
  檔頭驗證、`nosniff`、`default-src 'none'; object-src 'self'; frame-ancestors 'none'; base-uri 'none'`
  以及檢視器隔離機制緩解。是否能直接預覽或播放取決於瀏覽器與系統。
- 圖片和 GIF 上限為 20 MiB，影片和檔案上限為 1 GiB；網頁會在上傳前檢查內容和檔名。
- 瀏覽器直接從 HTTPS 網址載入貼圖和 FLEX 圖片。那些主機看得到瀏覽器的 IP 位址與
  請求的網址。
- FLEX 卡片會顯示圖片、文字和 `https://` 連結，不重現原本的版面。其他用途的按鈕只顯示文字。
- 官方帳號的圖文訊息會顯示圖片，點各個區域會開啟對應的 `https://` 網頁。圖片載入失敗時，
  改為顯示文字和連結。

### 對話中的操作

- 在群組裡點發訊者的頭像，會開啟你和對方的一對一聊天室，對方不在聊天列表裡也可以。
  按「返回」會回到群組原來的位置。點發訊者的名字會提及對方。
- 在觸控螢幕上長按訊息，或用滑鼠按右鍵，會開啟訊息的動作：一列表情、回覆、複製、轉傳等。
  使用滑鼠時，連結、圖片和選取的文字保留瀏覽器自己的選單；按住 Shift 可以在任何地方開啟它。
  觸控時不能選取文字，請用這個選單的「複製」。
- 訊息往左滑可以回覆，回覆內容可以是文字或貼圖。檔案和照片不能帶引言，送出後會結束這次回覆；
  如果已經開始輸入文字，回覆會保留。
- 表情會立刻顯示。如果 LINE 拒絕，表情會消失並顯示錯誤。點一下表情可以查看誰按了；
  要新增、更換或取消自己的表情，請使用訊息選單。daemon 只保留近期訊息的這份名單。
- 訊息選單的六個表情後面有「更多表情」，列出可以用來回應的 LINE 表情貼：這個瀏覽器最近用過的
  16 個、LINE 官方的表情貼，以及你擁有的表情貼。再點一次已選的表情貼就會取消。
- 點一下貼圖，會在 LINE STORE 開啟該貼圖組。單獨傳送一到三個 LINE 表情貼時會放大顯示。
- 有小喇叭標示的貼圖有聲音。點一下會播放聲音並重播動畫，不會自動播放。要看它的貼圖組，
  請用訊息選單的「在 LINE STORE 開啟」。在觸控螢幕上，選擇器的預覽也會播放聲音。
- 聊天室選項的「照片和影片」依月份列出你的主機已儲存的圖片和影片。點開圖片後可以一路翻看全部。
  圖片檢視器會顯示發訊者和日期，點日期會前往那則訊息；點影片會直接前往它的訊息。
- 貼上圖片或拖放檔案時，會先開啟對話框，顯示聊天室名稱和檔案。可以移除不要的檔案，
  也可以繼續貼上或拖放加入，再按「送出」或 Enter。按「取消」或 Esc 不會上傳任何內容；
  切換聊天室或帳號會關閉對話框，不會送出。
- 影片可以直接在對話中播放。按下播放前不會下載，一次只播放一部影片或一則語音訊息。
  影片載入失敗時可以再按一次播放；仍然無法播放，才會改為檔案卡片，提供「開啟」和「下載」。
- 未讀訊息超過一個畫面時，聊天室從第一則未讀開始顯示。從某個人的一對一聊天室回來時，
  群組停在你離開的位置。
- 一起傳的照片會合成一塊。
- 貼圖選擇器中，每個貼圖包有一個分頁，「最近使用」列出這個瀏覽器最近送出的 16 張貼圖。
  左右滑動可以換到下一個貼圖包；焦點在分頁上時，也可以用方向鍵、Home 和 End。
  使用滑鼠時，點一下就會送出貼圖並關閉選擇器。
- 在觸控螢幕上，選擇器會在原本鍵盤的位置打開。點一下貼圖會先顯示預覽，動態貼圖會在預覽中播放；
  再點一下才會送出。送出後選擇器不會關閉，可以接著選下一張。點貼圖按鈕或輸入框會回到鍵盤，
  點訊息區會關閉選擇器。
- 在手機上長按訊息、回覆或加表情時，鍵盤不會收起。鍵盤打開或收起時，畫面上最後一則訊息
  仍然看得到。
- 在 Android 手機上按返回鍵，會先關閉已開啟的面板、選單或搜尋，之後才離開聊天室或列表。

在聊天列表長按或用右鍵點一個聊天室，不必打開就能釘選、靜音、標記已讀、分類、隱藏或刪除。
已讀設定為 `manual` 時，「標記已讀」也會送出已讀；設定為 `off` 時不會。

對話框或圖片檢視器蓋住聊天室時，會等到關閉後才自動送出已讀。

側欄標題列顯示目前可見的聊天數，並提供「同步」，可更新聊天清單和目前的聊天室。
LINE 連線中斷與帳號受限提示也提供重試。搜尋會比對聊天名稱、發話者和訊息預覽。
要取消隱藏，請搜尋並開啟標示「已隱藏」的結果，再按「取消隱藏」。已載入的歷史中若能
辨識第一則未讀訊息，就會在它前面顯示分隔線。引用回覆會顯示原發訊者名稱（若有）和
最多兩行引文。點引言可跳到原訊息；還沒載入時會自動往前載入，最多 20 頁。原訊息收回或刪除後，引言裡的發訊者和文字
也會一併移除。圖片檢視器
可用箭頭切換圖片，並用滾輪、雙擊、雙指或按鈕縮放。

停在底部跟著新訊息時，頁面可能移除較舊的已載入訊息，保留約 500 則已確認訊息；
往上捲可以嘗試再次載入，請留意下方的稀疏快取限制。往上閱讀時會保留已載入的歷史；
若移除會影響選取、焦點或媒體，頁面會延後移除。未讀分隔線會隨它標示的訊息一起移除。
捲離底部後，可用「回到最新訊息」返回最新的已載入訊息並恢復跟隨。離頂端約兩個畫面時，
頁面會先讀取較舊的訊息，等你捲到頂端或停下來才加入，閱讀位置不會移動。瀏覽歷史訊息時，捲動停下後，
聊天室標頭會顯示畫面上第一則訊息的日期，回到底部時隱藏。閱讀舊訊息時收到新訊息，
按鈕會顯示「新訊息」，並保留你的閱讀位置。這個提示只會出現在目前的聊天室，
回到底部後就會消失。

同作者、五分鐘內的相鄰訊息會形成連續段落。日期、未讀分隔線、回覆、系統事件、收回、
排隊中、上傳中、失敗或結果未知的傳送，以及解密失敗會中斷段落。每則訊息仍保留時間及已讀狀態。日期標題會依情況顯示「今天」或
「昨天」；無障礙名稱及滑鼠提示仍包含完整日期。

送出的訊息會立刻顯示，聊天室也會馬上移到清單前面，不等 LINE 回應。LINE 超過一秒還沒回應時，
時間旁邊才會出現時鐘。送出期間開啟其他聊天室不必等待。等待連線的文字在開始傳送前有「取消」按鈕；
取消後，如果輸入框是空的，文字會回到輸入框。

未確認的傳送會保留，讓你查看或手動重試。如果結果未知，重試可能會送出兩次。最近已
確認的傳送會留在畫面上等待對應的 echo；重新載入頁面會清除這份暫存。

圖片檢視器關閉、焦點在聊天清單或訊息區時，`/` 會回到清單並聚焦搜尋框，`r`
會同步，`j`／`k` 可以選擇聊天或捲動訊息。這些單字元快捷鍵在其他控制項上不會
作用。工作區首次顯示時，若 viewport 寬於 700 px、主要指標不是 coarse，且沒有其他
焦點，就會聚焦聊天清單；只有用鍵盤把焦點移到清單時才會顯示焦點框。沒有開啟聊天時，對話區會
顯示「切換聊天室」按鈕。有未靜音的未讀聊天時，也會顯示「開啟未讀聊天」按鈕。
兩個按鈕都會標示對應的快捷鍵。點擊空白處可能讓焦點回到頁面 body；這些快捷鍵
會停止，直到重新聚焦清單或訊息區。

焦點不在輸入欄時，也可用上下鍵導航；在清單導航時，焦點在清單、聊天列或頁面 body，
Enter 可開啟選中的聊天。Esc 會先關閉訊息或聊天室的動作選單，訊息輸入框也適用。
焦點不在輸入欄時，之後會依序關閉貼圖或 mention 選單、取消回覆、回到清單或清空搜尋。訊息輸入框內的
Esc 也可以關閉 mention 選單。這些快捷鍵只在聊天工作區開啟時作用，並忽略 Ctrl、
Alt、Command 及輸入法組字；上下鍵、`j`／`k`、`/` 和 `r` 不要搭配 Shift。

Ctrl+K（Mac 上是 Command+K）可以在工作區任何位置開啟「切換聊天室」，包括訊息
輸入框。清單上方的「切換聊天室」按鈕也可以開啟。使用滑鼠時，清單上方的按鈕
（「切換聊天室」「下一個未讀」「搜尋訊息」）在指標移到清單上或焦點在清單裡時才
顯示。輸入聊天室名稱的一部分：完全符合排最前，接著是前綴、子字串和依序字元符合。
同一級中，有未讀和最近活動的聊天室排在前面。已隱藏的聊天室也會列出，並標示
「已隱藏」。上下鍵選擇，Enter 開啟，Esc 關閉並讓焦點回到原處。

清單上方的「搜尋訊息」，或在聊天搜尋框按 Enter，會開啟訊息搜尋。它只搜尋已同步到
你主機的訊息，不是整個 LINE 歷史。搜尋失敗時會顯示原因和重試按鈕；逾時則會說明
只列出部分結果。輸入文字後按 Enter，結果依新到舊列出
聊天室、時間和標出命中處的片段。上下鍵選擇；查詢沒改時按 Enter 開啟選到的訊息；
Esc 關閉並讓焦點回到原處。開啟的方式和點擊聊天室相同，已讀行為也一樣，並會往前
載入舊訊息直到那則訊息出現。聊天室標頭的「搜尋」只搜尋目前的聊天室，「搜尋全部
聊天室」可以放寬範圍。已隱藏的聊天室不列入，除非從它自己的標頭搜尋。哪些訊息
比對得到見[搜尋](protocol.zh-TW.md#搜尋)。

有未讀的聊天室時，清單上方會顯示「下一個未讀」。它會依清單順序開啟目前聊天室之後
的下一個未讀聊天室，到底後從頭開始。焦點不在文字欄位時，Alt+下鍵也有相同作用；
焦點在聊天清單或訊息區時，可以按 `]`。用這種方式開啟的聊天，已讀行為和點擊相同。
在手機的聊天清單上，剛才開啟的聊天室若有未讀也會列入；沒有其他未讀聊天室時會顯示提示。

分頁標題會顯示未隱藏聊天室的未讀總數，例如 `(3) Line Web`，超過 99 顯示 `99+`。
有未讀時 favicon 會加一個小圓點。連線中斷時標題會加上「離線」，網頁 session
需要重新輸入 key 時會加上「需要登入」。

訊息輸入框有 mention 選項時，Enter 會選擇該選項。否則只有在 viewport 寬至少
701px 且主要指標精細時，Enter 才會送出；其他情況會換行。Shift+Enter 換行。
圖片檢視器用左右鍵切換圖片、`+`／`=` 和 `-` 縮放、Shift 加方向鍵平移，Esc 關閉。
放大的圖片也可以拖曳。

重連時若發現網頁 cookie 已失效，會停止重連並顯示提示及登入連結。頁面和輸入框會
保留，你可以先複製草稿再登入。已存入瀏覽器儲存空間的草稿，重新登入後仍可使用。

前景分頁失去已建立的連線時，會立即重試一次，之後依序等待 0.5、1、2 秒，最多 4 秒。
每 4 秒最多立即重試一次。首次連線失敗或分頁在背景時，從 1 秒開始等待，背景最長等 15 秒。
網路恢復或回到分頁時可提前重試。前景分頁依最近一次往返時間，等待 300 毫秒到 2 秒確認連線。
收到第一份快照後，網頁會向 Web bridge 發出一次帶編號的 ping，量測新連線。即使伺服器回應 ping，
網頁也會限制等待第一份聊天狀態的時間。

短暫斷線後，若 daemon 確認事件位置相同，且帳號與聊天列表仍一致，網頁可沿用 30 秒內載入的歷史與草稿。
有待同步的草稿、未讀訊息或需要補載的群組成員時，仍會重新查詢相關資料。
收到共用草稿更新後，重連時也會重新取得清單，因為 daemon 可能已淘汰其他聊天室的草稿。
網頁送出待寫入的草稿時，若收到遠端草稿事件，以隨後查詢的清單為準。本機編輯和發出清單
請求後收到的事件優先於清單回覆。如果清單確認草稿在離線期間已清除，取消輸入法組字時
就不會恢復舊文字。

若事件回放有缺口，即使帳號受限而無法立即重新載入，網頁也會捨棄缺口前的歷史，保留待送訊息
和後續新事件。若 IndexedDB 清除失敗，分頁會在下次使用該帳號的歷史快取前重試。
若瀏覽器允許使用 `localStorage`，重新載入頁面後也會依待清除標記重試。其他分頁清除快取後，
已載入舊歷史的分頁仍可讀取新資料，但會暫停寫入歷史快照，直到重新載入或自行處理回放缺口。
收回和刪除事件仍會直接套用到最新的歷史快取。首次寫入失敗後可在原版本重試；若其他分頁已更新版本，
舊快照就無法覆蓋新資料。各分頁先後處理同一批事件時，會按順序套用相同的版本變更。
瀏覽器會記住最近 1,000 筆收回與刪除的事件位置。重播這些刪除事件時，會保留聊天室重新出現後的
新訊息。超出範圍時，若新快取記錄的聊天室刪除或帳號清除位置能證明聊天室已重新出現，
仍會保留快取。缺乏證據時會刪除離線副本。若因帳號限制而延後補載缺漏的歷史，其他用戶端
解除限制後，網頁會沿用原連線補載。落後超過此範圍的分頁可能要重新載入才能恢復寫入歷史快取。
只要兩頁清理時的啟動識別碼、串流及最新序號都相同，
即使先後重連，也都能寫入新歷史。最新序號不同時仍維持隔離。其他設定檔與帳號不受影響。

瀏覽器的效能時間軸只保留 `enil.ws.*` 各階段最近一次的耗時，包括等待、握手、首份狀態、
連線探測與重連總時間。這些資料只留在分頁內，不含聊天或帳號資料。

瀏覽器支援時，網頁的 HTML、CSS 和
JavaScript 會用 Brotli 或 gzip 壓縮傳送。`/api/file` 的媒體本身已經壓縮，會照原樣
傳送。已登入瀏覽器在初次載入頁面時，也會透過 HTTP `Link` 預載 `GET /api/bootstrap`，
並在 WebSocket 握手期間以唯讀 `GET /api/history` 提前載入訊息，512 bytes 以上的
JSON 回應同樣套用 Brotli 或 gzip 壓縮。

### 群組加密警告

聊天室標題下方出現警告時，代表 enil 偵測到舊版群組金鑰、兩種不相容的加密方式，或無法取得金鑰。
請用官方 LINE 確認對話。仍可閱讀歷史、編輯草稿。手動傳送會重新檢查現用金鑰，輪替後可能恢復傳送。
enil 無法改變其他裝置解讀已送出訊息的方式。

### 設定

網頁沒有頂端標題列。左下角你的名稱和連線狀態旁邊的齒輪按鈕「設定」會開啟設定
面板，有四個選項。連線狀態是一個圓點加文字，中斷時改用警示色。手機上按鈕在聊天
清單底部；開啟聊天室時只顯示該聊天室自己的標頭。LINE 登入畫面的按鈕和連線狀態
在左下角。設定存在每個瀏覽器的 local storage，不會存到伺服器。

- **介面字體**控制按鈕、選單、設定、發話者名稱、時間與狀態的大小。可選 85%、100%、
  115%、130% 或 150%，100% 是 14 px。
- **閱讀字體**獨立控制聊天室名稱、訊息泡泡與輸入框的大小，提供相同的五種尺寸，
  預設為 14 px。左側預覽與引言會跟著縮放，並保持比聊天室名稱小的比例。手機輸入框
  至少維持 16 px，避免聚焦時頁面自動放大。原本儲存的「訊息字體」尺寸會繼續沿用。
- **主題配色**：預設是「跟隨系統」，依系統設定使用中性的明亮或深色配色（見
  [DESIGN.zh-TW.md](../DESIGN.zh-TW.md)）。其他主題的顏色取自 Omarchy 主題：
  Catppuccin、Catppuccin Latte、Everforest、Flexoki Light、Gruvbox、Kanagawa、
  Matte Black、Nord、Rosé Pine 和 Tokyo Night。部分文字顏色經過調整，讓所有文字
  都符合 WCAG AA 對比。
- **新訊息提示音**：預設關閉。開啟後，收到別人的新訊息會播放一個短音效。自己傳的
  訊息、已隱藏的聊天室，以及視窗在前景時正在看的聊天室都不會播放。同一個聊天室
  2 秒內最多播放一次。

變更會立即套用。兩種字體大小都存在目前瀏覽器，重新載入時會在第一個畫面顯示前套用。
若你先前只儲存一種字體大小，兩個控制項都會以原有尺寸作為初始值。
按 Esc 或關閉按鈕會關閉面板，焦點回到「設定」。

### 釘選和靜音

開啟聊天室標題列的「聊天室選項」（三點按鈕），即可使用「釘選」、「靜音」與「隱藏」。
按 Escape 可關閉選單，焦點會回到按鈕。「釘選」和「靜音」可開關目前聊天室的設定。
daemon 把它們存在 state 目錄的 `pinned.json` 和 `muted.json`，所以每個開啟網頁的
裝置看到的釘選和靜音都一樣。

- 釘選的聊天室固定排在清單最上面，彼此之間依最近活動排序，並有一個小的圖釘標記。
  快速切換會把它們排在每一組符合結果的最前面，「下一個未讀」也依照同樣的順序。
- 靜音的聊天室仍然留在清單中。未讀數用較淡的標記顯示，旁邊有靜音的鈴鐺標記，也不會
  移到未讀那一組。它不播放新訊息提示音、不計入分頁標題的未讀數，「下一個未讀」也會
  跳過它。daemon 也不會為它發桌面通知。
- 官方帳號有未讀，而且沒有釘選、靜音或分類時，會跟其他未讀的聊天室排在一起。讀過並開啟
  另一個聊天室後，才回到「官方帳號」。
- 螢幕閱讀器會把「已釘選」或「已靜音」當成聊天室列名稱的一部分念出來。

面板（QML 外掛）也會顯示並可更改同一份設定，見
[usage.zh-TW.md](usage.zh-TW.md#釘選或靜音聊天室)。

### daemon 狀態

設定下方有唯讀的「狀態」區塊，顯示開啟面板當下 daemon 在 `state.json` 裡回報的
資訊。面板開著時不會更新：

- **LINE 登入**：已登入（附上你的 LINE 名稱）、未登入、登入中或登入失敗。
- **推播連線**：已連線或已中斷，以及從什麼時候開始；因 LINE 限制暫停時會附上代碼。
- **上次同步**：聊天清單最後一次是最新的時間。
- **連續同步失敗**：次數，有原因時附上原因。
- **狀態更新**：daemon 最後一次寫入狀態的時間。

今天的時間只顯示時刻；更早的時間加上日期，不是今年時再加上年份。

daemon 沒有寫的欄位就不顯示。`state.json` 沒有 daemon 版本或 commit，所以不顯示。
這個區塊沒有重啟或其他操作。

### 除錯日誌

在「狀態」下方，**除錯日誌**管理本機 daemon 與瀏覽器的整合診斷紀錄：

- **暫時開啟詳細除錯（30 分鐘）**：透過 `POST /api/logs/config` 將目前設定檔暫時切換至
  `debug` 等級，30 分鐘後自動恢復（關閉開關可立即恢復）。
- **查看日誌**：開啟可即時篩選的日誌視窗（`GET /api/logs`），依來源（全部／Daemon／Web）、
  最低等級（`Debug+`～`Error`）與關鍵字搜尋，並可切換 2.5 秒自動輪詢；按下 Esc 或關閉鈕只會關閉日誌視窗、保留設定面板。登入期間瀏覽器會將前端未捕捉例外、WebSocket 重連、傳送／媒體／上傳錯誤批次送到 `POST /api/logs`，離線時則於視窗顯示瀏覽器本機暫存。
- **下載診斷檔**：由 `GET /api/logs/export` 下載已去識別化的 `enil-debug-v1` JSON 報告（離線時改下載瀏覽器暫存）。所有日誌皆留在本機或你的 tailnet 內，絕不傳給第三方；你透過自己的通道（`ENIL_WEB_PUBLIC_ORIGIN`）開網頁時，下載會經過該通道。

### 帳號

設定面板最下方的「帳號」區塊有兩個按鈕，各附一句說明：

- **離開網頁**：只登出這個瀏覽器，LINE 保持登入。
- **登出 LINE**：確認後讓 daemon 登出 LINE。面板和所有瀏覽器都要重新掃描 QR code
  才能使用。只在 LINE 已登入時顯示。

### 資料用量

第一次連線時，網頁不會收到舊的事件，只會收到最新的事件編號。重連時只會收到它最後
套用的事件之後的部分；daemon 重啟過時則收到整份最近事件。見
[protocol.zh-TW.md](protocol.zh-TW.md#增量補齊事件)。聊天清單的預覽最多 200 個字，
所以清單搜尋只比對長訊息的這一段。

### 記事本預覽

網頁會顯示 LINE 提供的文字摘要和第一張預覽圖。預覽無法顯示時，如果 LINE 有提供支援的連結，
仍可按「在 LINE 開啟」查看原文。預覽區會保留原本的高度，避免上下訊息跳動。預覽請求失敗後，
網頁會等五分鐘，之後再次開啟聊天室才重試該則記事本預覽。

### 訊息動作、語音和位置

訊息有可用動作時，泡泡旁會提供一個「訊息動作」按鈕。使用滑鼠時，移到訊息上即可顯示；鍵盤
聚焦時也會顯示。觸控螢幕上會持續顯示，並保留 44px 點擊範圍。選單使用文字標籤，
支援上下鍵、Home、End 和 Esc，且不超出畫面。捲動讓訊息移位時，選單會關閉，
閱讀位置不會跳回去。

在選單選擇「回覆」或「表情」。開啟「表情」後，焦點會移到第一個選項，且選項保持
在輸入區上方；選取或取消後，焦點會回到「訊息動作」。如果訊息更新移除這些動作，
焦點會回到訊息區。選單也會視情況提供以下動作：

- **複製**：複製文字、FLEX 等有文字的訊息。在安全來源（HTTPS 或 `localhost`）
  上，網頁使用瀏覽器的剪貼簿 API。純 HTTP 位址（例如 Tailscale IP）沒有剪貼簿
  API，網頁會把文字放進隱藏欄位、選取後用瀏覽器的複製指令複製。如果兩種方式都被
  瀏覽器拒絕，會開一個對話框，文字已經選取好，可以手動複製。成功時會短暫顯示
  「已複製」。
- **另存**：透過 WS `download` → `/api/file?download=1` 下載圖片、影片、檔案或語音
  （與圖片檢視器的「下載原圖」共用同一路徑），和其他媒體一樣經過 session cookie
  和 Host 檢查。檔名使用 LINE 的檔名；沒有檔名時使用像 `line-image-<id>.png` 的名稱，
  副檔名依檔案內容決定。檔案泡泡會透過 `/api/open` 提供主要「開啟」連結（支援格式可在
  iOS Quick Look 或瀏覽器分頁直接預覽，已快取時顯示「已下載」，旁附獨立
  `/api/open?download=1` 下載圖示鈕）；若瀏覽器支援 Web Share Files，25 MB 以內的
  已快取附件會在訊息選單提供「分享」，於開啟選單時預先抓取檔案以便在點擊手勢內同步呼叫
  `navigator.share`（若遇 `NotAllowedError` 則改走下載）。
- **轉傳**：文字訊息、圖片、影片和檔案都有。它會開啟聊天室選擇器，排序方式和「切換聊天室」相同；
  確認後把相同的內容當成新訊息送到選定的聊天室。圖片、影片和檔案由 daemon 直接送出原檔，
  不經過瀏覽器，關閉網頁也不會取消。無法確認 LINE 是否收到時，網頁會明確告知，不會自動重送。
  已隱藏的聊天室不會列出；多人聊天室（room）只有轉傳文字時才會列出。每一列會顯示聊天室頭像，
  群組另有「群組」標示。

語音訊息會顯示 LINE `AUDLEN` metadata 提供的長度，以及「播放語音」按鈕。按下後，
網頁透過一般的下載和 E2EE 解密路徑取得音檔，並換成瀏覽器的音訊播放器。LINE 沒有
提供長度時，播放器讀到音檔後才會顯示長度。音檔從 `blob:` URL 播放，所以播放器不
需要 range request。

位置訊息會顯示地點名稱、地址，以及「在地圖中開啟」連結，連到
`https://www.google.com/maps?q=<lat>,<lng>`，在新分頁開啟且不帶 referrer。網頁
不嵌入地圖，也不載入地圖圖片。

## 給 App 的通知串流

`GET /api/notices` 是給手機通知 App 用的 server-sent events 串流（見
frankekn/omarchy-line-android，private repo），登入方式和網頁相同。每則會被考慮
發桌面通知的訊息都送一個帶 LINE 訊息 ID 的 `notice`，包括桌面因面板開著或 2 秒視窗而略過的；
在任何裝置讀過聊天室時送 `clear`，已被 clear 涵蓋的訊息不再送 notice。事件 ID 是
`<bootId>.<seq>`，帶 `Last-Event-ID` 重連會補到漏掉的事件；daemon 重開前的 ID 會
拿到重開後的全部事件，所以用戶端要以訊息 ID 去重。1:1 來電也會送一筆 `notice`，
訊息 ID 的位置放的是 `call-<毫秒>`。用戶端每個聊天室只留一則通知，所以同一間的下一筆
notice 會取代它，`clear` 會取消它。不是數字的 ID 不要拿去跟 `upTo` 比。
落後超過最近 500 筆時，會先收到
`event: reset`。LINE 登出會清空這些事件，下一個帳號不會拿到前一個帳號的 notice
和已讀；事件 ID 繼續往上數，登出前還有沒收到的事件的用戶端會先收到 `event: reset`。`?kind=notice` 或 `?kind=clear` 只送那一種；網頁用
`?kind=clear` 關掉在別處讀過的聊天室的推播通知。`?hb=` 可設 15-600
秒的心跳，預設 120 秒。每個事件在 journal 留一行 `[notices]`，只有訊息 ID，沒有
聊天室 ID。

用 `?chat=<聊天室 ID>` 開網頁，登入後會直接打開那個聊天室；通知 App 點擊時用這個。

App 在另一個 repo，CI 也是分開的，這裡改了以下任何一項都不會有測試失敗。要改的話，
App 那邊要一起改：

- `/api/notices` 的事件格式：事件名稱、data 欄位、ID 形式、`reset` 事件和
  `Last-Event-ID`。
- `?hb=` 和它的 15-600 秒範圍。
- `?chat=` 的聊天室 ID 規則 `^[A-Za-z0-9_-]{1,128}$`（`web/public/js/app.js`）。
  App 的 `Links.kt` 組網址前會檢查同一條規則。
- `[notices]` 的 journal 格式，App 的對帳腳本會讀它。
- `/api/file?download=1` 的 `Content-Disposition`。App 存檔時用 `filename*=` 的檔名。
- 沒有 `Origin` 標頭時靠 Tailscale 登入（App 自己發的請求）。設定
  `ENIL_WEB_PUBLIC_ORIGIN` 會關閉 Tailscale 登入，這些請求就需要 web key。

## 已知限制

- 網頁只能透過 `ENIL_WEB_ADDR` 設定的位址連到 daemon。請用該 IP 開啟，不要用
  MagicDNS 或其他主機名稱；使用其他主機名稱的請求會被拒絕。唯一的例外是
  `ENIL_WEB_PUBLIC_ORIGIN` 指定的網域。
- 不要在同一個 IP 位址上執行其他 HTTP 服務。瀏覽器不按 port 區分 cookie，所以同一
  位址上其他 port 提供的網頁可以讀取並送出 enil 登入 cookie。cookie 有 `HttpOnly`
  屬性：這裡的「讀取」是指其他服務會從 HTTP 請求收到它；頁面的 script 無法透過
  `document.cookie` 直接讀取。
- 帶有 `?key=` 的登入連結會留在瀏覽器歷史紀錄。建議在登入頁面輸入 key。若使用登入
  連結，請從網址列或終端機直接開啟。瀏覽器送出 `Sec-Fetch-Site: cross-site` 或
  `same-site` 時，從其他網站開啟的連結會被拒絕。瀏覽器在一般 HTTP 上（包括
  Tailscale IP）可能不送這個標頭，此時登入可能成功，錯誤 key 會計入連結登入鎖定。
  不要依賴這項檢查阻擋其他網站的連結。表單有獨立的鎖定。
- HTTP cookie 沒有 `Secure` 屬性。瀏覽器通知通常需要 HTTPS 或其他安全來源，而這個
  網頁目前沒有實作瀏覽器通知。daemon 的桌面通知是另一項功能。
- 每個十次錯誤 key 造成的登入鎖定都適用於該 web server 的所有瀏覽器。鎖定期間，
  正確 key 也不能使用被鎖定的方式登入，直到錯誤次數過期。
- cookie 不能逐一撤銷。換 key 並重啟 daemon，會使所有 cookie 失效。
- `/api/file` 的媒體可能在瀏覽器快取保留最多 24 小時。換 web key 會讓所有瀏覽器
  登出，但不會刪除瀏覽器已快取的媒體。登入 QR 回應有相同的快取時效；過期副本仍可能
  留在瀏覽器儲存空間，直到被清除或淘汰。
- 從快取載入歷史首頁時，如果 LINE 的 history 回覆較慢，可能暫時顯示編輯前的舊內容。
  背景重新驗證也可能失敗。
- 無法向聊天室 ID 以 `r` 開頭的多人聊天室傳檔案。
- 瀏覽器的頁面搜尋（包括 Ctrl+F）只搜尋目前已載入的訊息。
- daemon 的本地訊息快取若有缺口，從頁面視窗裁掉的訊息可能無法往上載回。例如 daemon
  在待寫入的快取資料 flush 前中斷，就可能發生這個情況。
- 已登入的瀏覽器可以送出最大約 64 MiB 的 WebSocket frame，伺服器會先把整個 frame
  收進記憶體，之後 1 MiB 的檢查才會拒絕它。
- 透過 HTTPS 正在查看某個聊天室時，伺服器不會把該聊天室的 Web Push 送到這台裝置。
  分頁必須可見、視窗有焦點，而且 30 秒內有操作；否則照常通知。
- Web Push 不會把已讀狀態送到裝置。在別處（例如 LINE App 或 panel）讀過的聊天室，
  它的推播通知要等網頁收到 daemon 對它的 `clear` 才會關掉：網頁開著時立刻關，否則
  在下次打開網頁或網頁回到前景時關。在那之前通知會留著，而在 Android 上，只要還有
  通知，App 圖示就會顯示紅點。網頁只處理預設帳號。daemon 只把 clear 放在記憶體，
  所以 daemon 重開前的已讀，或比最近 500 筆事件還舊的已讀，不會關掉通知。來電通知會
  留到同一聊天室的下一則通知取代它，或你打開那個聊天室。

## 在 Mac 上執行

同一個 LINE session 只能由一個 daemon 持有。先停掉另一台的 daemon
（`systemctl --user disable --now enil`）。另一個裝置上的官方 LINE 可以保持登入。

安裝 Deno 和 FFmpeg，並 clone repo 與 linejs：

```sh
brew install deno ffmpeg
git clone --recurse-submodules \
  https://github.com/frankekn/omarchy-line.git "$HOME/omarchy-line"
```

如果 checkout 已經存在，請先更新它並跳過 clone。若舊 agent 已載入，替換 plist 前
請先執行下方的 `launchctl bootout` 指令。下方指令會產生新的 web key，因此原有的
瀏覽器都需要重新登入。

先把下方的 `100.64.0.1` 換成這台 Mac 的 Tailscale IPv4 位址，再在 Mac 的終端機
執行這些指令。指令會產生新的隨機 web key，並填入 plist 的四個佔位值。log 目錄和
plist 都設為私人權限，因為兩者都可能包含 web key。plist 的 `NumberOfFiles` 軟、
硬限制都設為 8192。

```sh
checkout="$HOME/omarchy-line"
plist="$HOME/Library/LaunchAgents/io.github.frankekn.enil.plist"
tailscale_ip=100.64.0.1
web_key="$(openssl rand -hex 32)"
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs/enil"
chmod 700 "$HOME/Library/Logs/enil"
cp "$checkout/daemon/enil.plist" "$plist"
chmod 600 "$plist"
plutil -remove ProgramArguments.1 "$plist"
plutil -insert ProgramArguments.1 \
  -string "$checkout/daemon/enil-run.sh" "$plist"
plutil -replace WorkingDirectory -string "$checkout/daemon" "$plist"
plutil -replace EnvironmentVariables.HOME -string "$HOME" "$plist"
plutil -replace EnvironmentVariables.ENIL_WEB_ADDR \
  -string "${tailscale_ip}:3440" "$plist"
plutil -replace EnvironmentVariables.ENIL_WEB_KEY -string "$web_key" "$plist"
plutil -replace StandardOutPath \
  -string "$HOME/Library/Logs/enil/enil.log" "$plist"
plutil -replace StandardErrorPath \
  -string "$HOME/Library/Logs/enil/enil.log" "$plist"
plutil -lint "$plist"
launchctl bootstrap "gui/$(id -u)" "$plist"
launchctl kickstart "gui/$(id -u)/io.github.frankekn.enil"
```

log 不會顯示這個 key。可在同一個終端機用 `echo "$web_key"` 印出，或用
`plutil -extract EnvironmentVariables.ENIL_WEB_KEY raw "$plist"` 從 plist 讀出。
在 tailnet 裡的裝置開啟 `http://<Tailscale-IP>:3440/` 並輸入 key，再用 QR 登入
LINE：

```sh
tail -f "$HOME/Library/Logs/enil/enil.log"
```

要在這次登入期間停止 agent：

```sh
launchctl bootout "gui/$(id -u)" \
  "$HOME/Library/LaunchAgents/io.github.frankekn.enil.plist"
```

下次登入時 plist 會再載入。要提早啟動，請執行上面的 bootstrap 和 kickstart
指令。

Linux systemd unit 設有 `LimitNOFILE=8192`。更新已安裝的 plugin 後，執行它的
`daemon/install.sh`，安裝更新過的 unit 並重啟服務。檔案描述符耗盡時 daemon 會繼續
運作，listener 會重試；描述符可用後就能再接受連線。

launchd 設定沒有 macOS 原生通知或休眠整合。daemon 只在 Linux 上透過 logind
接收休眠事件，通知則需要 `notify-send`；在 macOS 上，watchdog 仍然會重建停滯的
push 連線。

## 走自己的穿透通道

要在 tailnet 以外使用網頁，請在 daemon 前面放一條會終止 TLS 的穿透通道，並把
`ENIL_WEB_PUBLIC_ORIGIN` 設成通道的網址，寫成 `https://host[:port]`，後面不加任何
東西。`http` 網址、帶路徑或其他寫法都會被忽略，並記錄一次；因為你表明了要走通道，
Tailscale 免 key 登入仍然會關閉。

```sh
ENIL_WEB_ADDR=127.0.0.1:3440
ENIL_WEB_KEY=<openssl rand -hex 32 的輸出>
ENIL_WEB_PUBLIC_ORIGIN=https://line.example.com
```

- 把 `ENIL_WEB_ADDR` 綁在 `127.0.0.1`，讓通道指向它。daemon 自己不開任何對外的
  port。
- 通道必須把瀏覽器送出的 `Host`（公開網域）原樣交給 daemon。daemon 的 scheme 來自
  這個設定，不會來自 `X-Forwarded-*` 標頭。如果通道把 `Host` 改寫成 daemon 自己的
  位址，daemon 會回 421，並在日誌記一次原因。它靠代理加上的 `Forwarded` 或
  `X-Forwarded-*` 標頭認出這種請求，所以設定期間，會加這些標頭的代理都不能用
  `ENIL_WEB_ADDR` 開網頁。改寫 `Host` 又不加這些標頭的通道看起來就像本機用戶端：
  頁面打得開，登入表單和即時連線會回 403，而 `?key=` 連結登得進去，但 cookie 不帶
  `Secure`。請修正通道，不要改用連結。
- 通道必須用一般的 HTTP/1.1 連 daemon，或用標明 `http` scheme 的 HTTP/2。在一般
  監聽埠上標明 `https` 的請求會回 421。
- 通道必須拒絕公開網域的 `http://` 請求，或把它轉到 https。daemon 分不出兩者，
  用一般 HTTP 輸入或帶在連結裡的 key 會以明文經過網路。公開來源沒有寫 port 時，
  頁面也會送出 `Strict-Transport-Security`（一年，只限這個網域），瀏覽器開過一次
  頁面之後，對這個網域的所有 port 都改用 HTTPS。第一次造訪不在保護範圍內，所以
  通道本身的規則仍然需要。
- 公開網域的請求會和 `ENIL_WEB_ADDR` 的請求一樣被接受。其他網域仍然回 421。
  `Origin` 不是這個公開來源的 POST 和 WebSocket 仍然回 403。
- 透過公開網域設定的 cookie 帶有 `Secure`。
- 設定期間 Tailscale 免 key 登入一律關閉，不論 `ENIL_WEB_TAILSCALE_LOGIN` 的值。
  在通道後面，來源位址是通道的，不是瀏覽器的，所以每個瀏覽器都要輸入 web key，
  除非由 [Cloudflare Access](#用-cloudflare-access-登入) 登入。
  遠端面板（`ENIL_REMOTE_KEY`）也一樣；手機 App 自己發的請求沒有 key 會回 401。

替通道終止 TLS 的一方看得到所有經過的內容：訊息、上傳的檔案、web key 和登入
cookie。請使用你信任的通道，並在登入頁面輸入 key，不要開 `?key=` 連結，連結可能
留在服務商的紀錄裡。

沒有用 Cloudflare Access 登入時，web key 是公開網址上唯一的門，請用夠長的隨機 key。十分鐘內輸錯十次會讓所有人
都無法登入，正確 key 也一樣，所以知道網址的人可以讓你暫時登不進去。在意這一點的話，
請在前面加上通道服務自己的存取控制。

### 用 Cloudflare Access 登入

如果通道是 Cloudflare Tunnel，前面又有 Cloudflare Access 應用，daemon 可以直接接受
Access 放行的人，不再另外要求 web key。在 `ENIL_WEB_PUBLIC_ORIGIN` 旁邊設定這兩個值：

```sh
ENIL_WEB_ACCESS_TEAM=example
ENIL_WEB_ACCESS_AUD=<該應用的 AUD tag>
```

**這時 Access 是唯一的門。** 它的規則放行的每個人都能讀取和傳送你的訊息。請只放行
指定的信箱，絕對不要放行所有人。

- daemon 會用 team 的公開金鑰驗證 `Cf-Access-Jwt-Assertion` 標頭的簽章，金鑰從
  `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` 取得；也會檢查 team、
  應用、到期時間，以及憑證是否有使用者信箱。沒有憑證、憑證無效或使用 service token
  時，仍然需要 web key。
- 只對公開來源的請求有效。
- 拿不到新金鑰時，daemon 回 503，網頁會重試。已經取得的金鑰在下次成功更新前仍然
  有效。
- 少了任一個值、格式不對，或沒有可用的 `ENIL_WEB_PUBLIC_ORIGIN` 時，這個功能保持
  關閉，仍然需要 key。daemon 啟動時會記錄 `[web] cloudflare access sign-in: on` 或
  `off`。
- web key 仍然有效，可當作備用。
- 「離開網頁」不會結束 Access 登入，所以不用 key 就能再打開網頁。要結束登入，請在
  公開網址開啟 `/cdn-cgi/access/logout`。
- `ENIL_WEB_ADDR` 請綁 `127.0.0.1`，或只有 `cloudflared` 連得到的位址。能直接連到
  daemon 的人，即使你已在 Cloudflare 撤銷他的登入，仍可使用 Access 憑證直到到期。
  把 session duration 設短，可以縮短這段時間。Access 規則（policy）上的設定會蓋過應用的
  設定，所以兩個都要設短。
- Access 登入到期時，已開啟的網頁會保持連線。斷線之後，網頁才會要求重新登入。按
  「重新登入」或重新載入，就會開啟 Access 的登入頁；如果你在 Cloudflare 的整體登入仍
  有效，會直接放行。
- Access 要保護整個主機名稱，不要只保護 `/api`，否則重新載入時到不了 Access 的登入頁，
  畫面會停在「需要登入」。
- 從 Access 規則移除某人之後：
  1. 在 Cloudflare 撤銷該使用者的登入。
  2. 停止 daemon。已開啟的 WebSocket 在斷線之前仍然有效。
  3. 刪除 `<stateDir>/web-push.json`。否則對方的瀏覽器會繼續收到背景通知，裡面可能有
     訊息內容。
  4. 如果對方曾經拿到 web key，也要換掉。
  5. 啟動 daemon。留下來的人要在設定裡重新打開背景通知。
- 加 DNS 紀錄之前，先建立 Access 應用，並在 `cloudflared` 設定檔設好
  `originRequest.access`（`required`、`teamName`、`audTag`）。DNS 紀錄出現後的頭幾秒，
  請求可能穿過 Cloudflare 邊緣，這時由 `cloudflared` 拒絕。
- 重建 Access 應用會產生新的 AUD tag，兩個地方都要更新。

### 讓 AI agent 進來

同一個網址的 `/mcp` 是 MCP 伺服器（Streamable HTTP）。它接受和網頁相同的登入，所以
另一台機器上的 agent 不用經過網頁，就能像你一樣使用 LINE。

**你在網頁上能做的事，你放行的 agent 都能做，不會先問你。** 它能讀你的訊息、圖片、檔案和
群組成員名單，傳送文字、貼圖和檔案，提及別人、轉傳、按表情、標記已讀、對所有人收回你的訊息，
以及刪除 daemon 裡的訊息和聊天。它也能釘選、靜音、隱藏聊天、整理分類、修改和送出草稿、同步、
新增和移除 profile，以及登入或登出 LINE。登入仍要你掃 QR 碼；LINE 限制帳號後的暫停也只有你能解除。LINE 已經沒有的內容，刪除後救不回來。它讀到的內容會送到營運它的公司。任何人傳來的訊息
也可能夾帶想指揮 agent 的文字。`ENIL_READONLY` 和 `enil-mcp` 的其他限制在這裡不適用。

雲端 agent 用 OAuth 登入，Cloudflare Access 可以提供：

1. 為 `<你的主機>/mcp` 另外建一個 Access 應用，規則和網頁相同。在裡面打開
   **Managed OAuth**，並允許該 agent 的 redirect URL。
2. 把它的 AUD tag 用逗號加到 `ENIL_WEB_ACCESS_AUD`，也加到 `cloudflared` 設定的
   `audTag`，然後重新啟動兩者。
3. 把 `https://<你的主機>/mcp` 交給 agent。它會開啟 Access 登入頁，你用規則允許的信箱登入。

有些 agent 不會自己註冊，而是要你填用戶端編號。先替它們註冊一個公開用戶端，網頁就能提供
登入資訊：

1. 在 `/mcp` 應用允許每個 agent 的 redirect URL，再用相同的網址註冊用戶端。team 名稱和
   網址請換成你自己的：

   ```bash
   curl https://example.cloudflareaccess.com/cdn-cgi/access/oauth/registration \
     -H 'content-type: application/json' \
     -d '{"client_name":"LINE agents","redirect_uris":["https://agent.example.com/callback"],"grant_types":["authorization_code","refresh_token"],"response_types":["code"],"token_endpoint_auth_method":"none"}'
   ```

2. 把回應裡的 `client_id` 填到 `ENIL_WEB_MCP_CLIENT_ID`，然後重新啟動 daemon。這個編號不是
   祕密，使用它的人仍然要通過 Access 登入。
3. 在「設定」按**連接 AI**，把複製的內容貼給 agent，接著在 Access 顯示的頁面登入。如果目前
   不是預設 profile，內容也會告訴 agent 要用哪個 profile。
   如果 agent 的表單一定要填用戶端密碼，就填 `none`。用假的授權碼測試時，不論有沒有帶
   隨便填的密碼，權杖端點都回 `invalid_grant`，不是 `invalid_client`。還沒有測過帶這種密碼的
   完整登入。

有另一個應用保護 `/` 時，Access 會用登入頁回應網頁的標準 metadata 路徑，去那裡找的 agent
什麼都找不到。要讓這些路徑有回應，請為這個主機加一條 Transform Rule（**Rewrite URL**），把
`/.well-known/oauth-protected-resource` 和 `/.well-known/oauth-protected-resource/mcp`
改寫成 `/.well-known/cloudflare-access-protected-resource/mcp`。那份文件只有網址和登入
伺服器。

不要在網頁自己的應用打開 Managed OAuth。否則 Access 會對網頁的背景請求回 401，而不是導向
登入頁；登入到期時，網頁就會顯示 web key 表單，並清掉快取的聊天。

要停用 agent，請在 Cloudflare 撤銷 `/mcp` 應用現有的 token。要連新的登入也擋掉，就刪除這個
應用，或把自己從它的規則移除。

工具和 `enil-mcp` 相同。其中三個工具在 `enil-mcp` 用檔案路徑，在這裡則直接傳檔案內容，所以
別處的 agent 不能指定 daemon 主機上的檔案：

- `send_file` 要檔名，加上 `text` 或 `data`（base64）其中一個。一個請求最多 8 MB，換算成
  base64 檔案約 6 MB。超過 256 KiB 的請求要帶 `Content-Length` 標頭，沒帶會得到 413。
  AI 模型必須自己寫出 `data`，所以這樣只能傳小檔案。`.csv` 這類文字檔沒有這個問題。
- `download_media` 和 `download_album_photo` 直接回傳圖片或檔案。超過 1 MB 的圖片會變成最長
  2048 像素的 JPEG。其他檔案最多 5 MB，更大的請在網頁開啟。`thumbnail` 會回傳圖片或影片的
  縮圖。agent 能不能把圖片給模型看，由 agent 決定。

## 純 Client 代理模式（讓 QML Panel / CLI 連遠端 Host Daemon）

如果 LINE session 只想集中在單一主機（例如 Mac mini），另一台桌面機（例如
Omarchy Linux）不需要再登入第二份 LINE daemon，也**不需要手動設定環境變數**：

### 方式一：直接在 QML UI 貼上遠端 Tailscale 連結（推薦）
1. 確認本機與遠端 Host（例如 Mac mini）都已開啟 Tailscale，且遠端 Host 已啟用
   `ENIL_WEB_TAILSCALE_LOGIN`（免 key 登入）。
2. 打開 QML LINE 面板：
   - **尚未登入本機時**：直接在登入畫面下方的「遠端主機連結」欄貼上
     `http://100.64.0.1:3440`（或 `http://100.64.0.1:3440/?profile=stella`）按「連線」。
   - **已登入狀態或要切換**：點清單上方工具列的「遠端」按鈕貼上連結（或點「本機」切回本機 daemon），也可以在 Omarchy 外掛設定的 **Remote host URL** 欄位填寫。
3. 面板會自動寫入 `~/.local/state/enil/remote.json` 並重啟 `enil.service` 切換成輕量代理模式。
   如果檔案存在但無法讀取或解析，面板會拒絕覆寫。請修正內容或權限後再試。
   若接著修改設定卻儲存失敗，最後一次成功儲存的設定仍會生效。

### 方式二：透過環境變數覆寫（無 UI / CLI 環境選用）

| 變數 | 作用 |
|---|---|
| `ENIL_REMOTE_URL` | 遠端 Host Daemon 的網頁位址，例如 `http://100.64.0.1:3440`（會覆寫 `remote.json`）。 |
| `ENIL_REMOTE_KEY` | 選填，遠端主機的 `ENIL_WEB_KEY`（搭配 `ENIL_REMOTE_URL` 或 `remote.json` 皆有效）。若已啟用 `ENIL_WEB_TAILSCALE_LOGIN` 且本機屬於同一 Tailscale 擁有者，可留空免 key；遠端主機設定了 `ENIL_WEB_PUBLIC_ORIGIN` 時一律要填。 |
| `ENIL_PROFILE` | 選填，要鏡像的遠端帳號 profile 名稱（預設 `default`）。 |

在無 UI 的 Linux 環境可用 systemd drop-in 設定（`systemctl --user edit enil.service`）：

```ini
[Service]
Environment=ENIL_REMOTE_URL=http://100.64.0.1:3440
# 若未使用 Tailscale 自動登入，再補這行：
# Environment=ENIL_REMOTE_KEY=你的web-key
```

套用後執行 `systemctl --user restart enil.service`。

代理程式會在本機維持標準的 `state.json`、`events.json` 與 `sock`，並自動快取遠端
頭像／圖片與代傳本機檔案／Wayland 剪貼簿圖片；QML Panel、`DaemonSupervisor.qml`、
`enil-ctl` 與 `enil-mcp` 都無須修改即可直接使用。例外是 `enil-ctl phone-notifications`，
請在 daemon 主機上執行。
