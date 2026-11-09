# Android 薄殼 APK：修訂計畫

狀態：計畫，待確認。第 ① 步（daemon 通知串流）先實作；APK 等計畫通過再動手。
範圍和原計畫相同：WebView 薄殼加一個收通知的前景服務，不加新功能。

## 1. 驗收數字

### 數字的依據（正式環境實測，2026-11-09）

來源是 Mac mini 上 `~/.local/state/enil/messages/*/*.jsonl` 的 `createdTime`（不含自己發的）和 `events.json`。messages 只存開過的聊天室，所以這裡的數字是**下限**。

| 項目 | 數值 |
|---|---|
| 收到的訊息 | 7 天 7,509 則；14 天 11,439 則 |
| 套用桌面的 2 秒視窗後 | 每天約 394–563 則通知，一天最多 1,734 則訊息（11-04） |
| 尖峰 | 10 分鐘內 171 則 |
| 夜間（00–07 時） | 一週共約 78 則，平均**一晚約 11 則** |
| 靜音／隱藏的聊天室 | 0（`muted.json`、`hidden.json` 不存在） |
| LINE → daemon 延遲（`events.json` 的 `at − message.time`，n=134） | p50 46 ms、p95 96 ms、最大 6.8 s |

推論：
- 延遲幾乎全部花在 daemon 到手機這一段，所以驗收量的是「daemon 送出通知 → 手機跳出通知」。
- 一晚只有約 11 則，**單靠過夜測試樣本太少**，證明不了「0 漏」。驗收要加上：
  - 一個上班日：真實流量，≥ 400 則。
  - 人工注入的突發：用 stub 或測試帳號在 10 分鐘內送 200 則，對應實測的 171 則尖峰。

### 驗收標準

| 指標 | 標準 | 量測方式 |
|---|---|---|
| 延遲，螢幕亮著 | p50 ≤ 1 s，p95 ≤ 3 s | daemon 通知的 `at` 對照手機 `dumpsys notification --noredact` 的 post 時間 |
| 延遲，省電模式（Doze）中 | p95 ≤ 5 s | 同上，在 `force-idle` 狀態下 |
| 和原生 LINE 比較 | p50 不慢於原生 LINE 超過 1 s | 同一支手機、同一則訊息 |
| 漏通知 | 過夜＋一個上班日＋突發測試，**0 則** | daemon 通知紀錄和手機紀錄逐筆對帳 |
| 重複通知 | 同上，**0 則**（包括 daemon 重開和網路切換） | 以 LINE message id 對帳 |
| 背景耗電 | 每天 ≤ 2%，而且不高於原生 LINE 自己的數字 | `dumpsys batterystats` 每 UID 的耗電估計，加上 Perfetto 的行動網路喚醒次數 |
| 行動網路喚醒 | 閒置一小時 ≤ 60 次（心跳加通知） | Perfetto `android.network_packets` 和網路 radio 狀態 |

## 2. 前提驗證

### 已驗證（附原始來源）

1. **`remoteMessaging` 前景服務不受 6 小時限制。** Android 15 的限制只針對 `dataSync` 和 `mediaProcessing`。
   來源：[Android 15 behavior changes：dataSync timeout](https://developer.android.com/about/versions/15/behavior-changes-15#datasync-timeout)、[Foreground service timeouts](https://developer.android.com/develop/background-work/services/fgs/timeout)。
2. **`remoteMessaging` 只需要 `FOREGROUND_SERVICE_REMOTE_MESSAGING` 這一個 normal 權限，沒有執行期前置條件。**
   來源：[Foreground service types：remoteMessaging](https://developer.android.com/develop/background-work/services/fgs/service-types#remote-messaging)。
3. **可以從開機和背景啟動。**
   - Android 15 禁止從 `BOOT_COMPLETED` 啟動的類型是 dataSync、camera、mediaPlayback、phoneCall、mediaProjection、microphone，**不包含 remoteMessaging**。來源：[Android 15 behavior changes：BOOT_COMPLETED](https://developer.android.com/about/versions/15/behavior-changes-15#fgs-boot-completed)。
   - 背景啟動限制的豁免條件原文有：「After the device reboots and receives the `ACTION_BOOT_COMPLETED` … `ACTION_MY_PACKAGE_REPLACED`」和「The user turns off battery optimizations for your app」。來源：[Restrictions on starting a foreground service from the background](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start#background-start-restriction-exemptions)。
   - 因此設計是：開機和 App 更新時從 receiver 啟動；被系統殺掉後重新拉起則靠電池最佳化豁免。
4. **跑著前景服務的 App 在省電模式中可以使用網路。**
   - AOSP [`NetworkPolicyManager.java`](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/core/java/android/net/NetworkPolicyManager.java) 的 `isProcStateAllowedWhileIdleOrPowerSaveMode()`：`procState <= FOREGROUND_THRESHOLD_STATE`（= `PROCESS_STATE_BOUND_FOREGROUND_SERVICE`）或帶有 `PROCESS_CAPABILITY_POWER_RESTRICTED_NETWORK` 就放行。`getDefaultProcessNetworkCapabilities` 預設會把這個 capability 給 `FOREGROUND_SERVICE` 狀態。
   - 官方 [Power management resource limits](https://developer.android.com/topic/performance/power/power-details) 的表格：「App process is running a foreground service … Network: No restrictions」。
   - 注意同一頁的裝置狀態表寫「Screen off and doze is active … Network: Restricted during doze」。兩張表要合起來讀，所以第 5 節第 1 項要實測確認。
5. **Android 16 會對跑著前景服務的 App 的 job 加上配額。** 我們不用 job 和 WorkManager，所以不受影響。
   來源：同上頁的 Android 16 段落。
6. **原生程式拿得到 HttpOnly cookie。** Chromium 的 [`android_webview/browser/cookie_manager.cc`](https://chromium.googlesource.com/chromium/src.git/+/master/android_webview/browser/cookie_manager.cc) 讀 cookie 時用 `CookieOptions::MakeAllInclusive()`。不過第 3 節第 4 項的設計讓正式環境根本不需要拿它。
7. **通知數量的系統上限。** AOSP `NotificationManagerService.java` 有 `DEFAULT_MAX_NOTIFICATION_ENQUEUE_RATE = 5f`（每個 App 每秒 5 次）和 `MAX_PACKAGE_NOTIFICATIONS = 50`。
   - 實測一天有約 140 個聊天室有活動，突發時一秒可能好幾則。
   - 超過速率的更新會被系統丟掉，在對帳時就變成「漏」。所以 App 端每秒最多送出 4 次，同時存在的通知 ≤ 40 則，超過就合併成一則摘要。
8. **daemon 端的現況**（重讀程式碼確認）：
   - `notify()`（`daemon/modules/notify.ts`）的判斷順序：
     1. session 是否還有效
     2. `panelConnections > 0 || notifySendMissing` 就 return
     3. 自己發的
     4. hidden
     5. muted
     6. 2 秒視窗
     7. 解析名稱
     8. 等頭像
     9. `notify-send`
   - 正式環境 macOS 沒有 `notify-send`，第一次之後 `notifySendMissing = true`，從此每則都在第 2 步就 return。
   - `login.ts` 的 `c.on("message")` 是唯一的呼叫點。
   - `serve()`（`socket.ts:1359`）每個 socket 連線都會 `notePanelOpened()`，**web bridge 也算**，所以有網頁開著時桌面就不跳 toast。
   - `web/server.ts` 註明「imports nothing from the daemon, so it runs alone」，所以通知串流要由 `daemon.ts` 透過 `WebOptions` 注入，不能讓 web 反過來 import daemon。
   - 「在別處讀過」的訊號已經存在：`push.ts` 的 op 40（`SEND_CHAT_CHECKED`）解析成 `by=自己`，而且只有游標真的前進時才算。本機標記已讀則在 `socket.ts:316` 把 `unread` 歸零。
   - 正式環境有設 `ENIL_WEB_TAILSCALE_LOGIN`。`web/tailscale.ts` 用連線來源的 tailnet IP 向本機 tailscaled 查 whois，確認是擁有者本人、沒有 tag 的節點就放行，**不需要 cookie**。

### 未驗證（要用手機實測或要你提供資料）

1. **你的手機型號、Android 版本、廠商系統（One UI、HyperOS 等）。** 目前 `adb devices` 沒有裝置，請用 USB 或無線偵錯接上，或直接告訴我。這是最大的風險：
   - Samsung、Xiaomi 等廠商有自己的省電機制，會在 AOSP 規則之外殺掉前景服務。
   - 確認的方法是第 5 節的過夜測試，加上看 `dumpsys activity services` 裡服務有沒有被重啟過。
2. **Tailscale Android 在省電模式下會不會讓隧道停擺。**
   - 原始碼證實它的 VPN 服務用 `FOREGROUND_SERVICE_SYSTEM_EXEMPTED`，而且 manifest 沒有申請 `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`。來源：[tailscale-android AndroidManifest.xml](https://github.com/tailscale/tailscale-android/blob/main/android/src/main/AndroidManifest.xml)。
   - [PR #810](https://github.com/tailscale/tailscale-android/pull/810) 承認「Doze, app standby, and OEM battery managers like Samsung's deep sleep」讓背景啟動變得不可靠。
   - 官方沒有文件說明省電模式下的行為，所以要實測：在 force-idle 狀態下，從 Mac mini `tailscale ping` 手機，看多久回應。
3. **省電模式中，「我們的 UID 有網路」加上「Tailscale 的 UID 也有網路」能不能讓封包真的通。** 兩邊都是前景服務，理論上可以，但沒有官方文件證實。用第 5 節第 1 項驗證。
4. **心跳要多長。**
   - 隧道裡的 TCP 是兩個 100.x 位址之間端到端的連線，中間沒有 NAT；路徑上的 NAT 由 WireGuard 和 Tailscale 自己處理，而且 Wi‑Fi 和行動網路切換時 tailnet IP 不變。
   - 推論：連線閒置不會因為 NAT 斷掉，心跳只是用來發現連線已經死掉（例如 daemon 當機）。
   - 這個推論要實測：候選 60、120、300、600 秒，每個都過夜，看連線能活多久、每小時喚醒幾次，然後取「不會無聲斷線的最長間隔」。

## 3. 補上的正確性設計

1. **在別處讀過，通知要消失。**
   - daemon 在自己的已讀游標前進時送出 `clear {chat, upTo}`。本機標記已讀由 `markChatRead` 送出；別的裝置讀過時由 op 40 送出。自己標記已讀時 LINE 回送的 op 40，游標已經到位，不會再送一次，所以每次已讀在環裡只佔一格。
   - notice 在 await 名稱之後才送出，clear 則立刻送出，所以 clear 可能先到。daemon 會丟掉 msg ≤ 該聊天室最新 `upTo` 的 notice，串流裡不會出現已讀過的訊息。App 收到時仍以同一條規則再檢查一次。
   - App 收到就取消那個聊天室的通知。
   - 這和 panel 用的事件環分開，避免「自己的已讀」污染 panel 的事件，`push.ts` 本來就刻意不把它放進事件環。
2. **去重和續傳。**
   - 每筆通知的 id 是 `<bootId>.<seq>`，用在 SSE 的 `id:` 欄位。重連時帶 `Last-Event-ID`：
     - 同一個 boot：只補 `seq` 更大的。
     - 不同 boot（daemon 重開過）或無法解析的 id：補整個環，也就是 LINE 交給重開後 daemon 的訊息。重複的部分由 App 以 message id 去掉。
     - 沒有 id（第一次連線）：不補。
     - App 收到的第一筆 id 的 bootId 和上次不同時，也當成 reset 提示（見下方已知缺口：跨 boot 時沒有 reset 不代表沒漏）。
     - 落後超過環的容量時，先送一個 `event: reset`（不帶 id），App 顯示一則「通知可能有漏，點開查看」。
   - 另外每筆都帶 LINE message id。App 保存最近 1,000 個 id，**以 message id 去重**，處理 daemon 重開後 LINE 重送舊訊息的情況。
   - daemon 在記憶體保留最近 500 筆。網頁開著某個聊天室時，每則訊息會有 notice 加一個 clear，以實測尖峰（171 則／10 分鐘）約 340 筆，可以容納約 10 分鐘的斷線。
   - 已知缺口：手機斷線之後、daemon 停止之前，舊 boot 送出的通知不會補（環在記憶體裡）。發生在部署重啟時，對帳腳本會抓到；要補就得把環寫到磁碟，先不做。
3. **桌面行為完全不變。**
   - 把判斷拆成兩層：
     - 共用判斷：自己發的、hidden、muted、名稱。
     - 桌面專屬：原本的 panel、`notify-send` 檢查和 2 秒視窗，順序不變，在 await 名稱之前同步執行。
   - 手機串流**不套用** 2 秒視窗：每則訊息都送，每個聊天室一則通知、內容逐則更新，只在第一則響鈴。這樣「漏」的定義才清楚：每筆 daemon 通知都要在手機留下紀錄。
   - 手機的 SSE 連線不經過 daemon socket，所以**不算** panel 連線，不會讓桌面 toast 安靜。
4. **心跳：** 由 SSE 送註解行 `:hb`。間隔可以用 `?hb=` 指定，限制在 15–600 秒，方便實驗時不用重新部署；預設值等第 2 節第 4 項量完再定。App 端的讀取逾時是心跳的 2.5 倍，另外在 `ConnectivityManager.NetworkCallback` 偵測到網路變化時主動重連。
5. **憑證的安全邊界。**
   - 正式環境用 Tailscale 身分驗證：通知服務**不帶 cookie**，靠 tailnet IP whois。cookie 不會離開 WebView 的儲存區。
   - 沒有設定 Tailscale 身分的部署才退回用 `CookieManager.getCookie`。cookie 只送往使用者設定的那個 origin，不寫 log、不另外儲存。
   - `/api/notices` 是唯讀 GET。
   - 鎖定畫面上的通知用 `VISIBILITY_PRIVATE` 加上 `publicVersion`：只顯示「LINE · 新訊息」，不顯示內容。

## 4. 不選替代方案的理由

- **TWA（Trusted Web Activity）**：需要 HTTPS 加 Digital Asset Links，而且它本身只是 Chrome 分頁，沒有背景能力，通知還是得靠 Web Push。等於多一層卻沒有解決通知問題。
- **tailscale serve HTTPS 加 Chrome Web Push**：這是最可信的替代方案，也是**APK 前提失敗時的退路**。不選的理由：
  - 訊息要經過 Google 的 FCM，內容有 RFC 8291 加密，但仍依賴 Google。
  - Chrome 要求每次推播都顯示通知（`userVisibleOnly`），所以沒辦法安靜地清掉「在別處讀過」的通知。
  - 開 HTTPS 憑證會讓機器名稱出現在公開的憑證透明度紀錄（Certificate Transparency）。
- **UnifiedPush 加自架 ntfy**：ntfy 的 Android App 在自架模式下自己也要跑一個長連線的前景服務，省電模式和廠商省電的問題一樣存在，只是搬到另一個 App。元件反而多了 ntfy server、ntfy App 和 Web Push 加密。

## 5. 驗證腳本清單

證據來自 Android 系統和 daemon 的紀錄，不是來自我或你。

1. **省電模式網路**（驗證第 2 節未驗證的第 2、3 項）：`tools/android/doze-check.sh`
   1. `adb shell dumpsys battery unplug`
   2. `adb shell dumpsys deviceidle force-idle`
   3. 從 stub 或測試帳號送 20 則
   4. 記錄延遲
   5. `adb shell dumpsys deviceidle unforce`
   6. 再測一次 `am set-standby-bucket <pkg> restricted`
2. **Android 15 計時限制**：`adb shell am compat enable FGS_INTRODUCE_TIME_LIMITS <pkg>`，跑 7 小時以上，logcat 裡不能出現 `onTimeout` 或 `ForegroundServiceStartNotAllowedException`。
3. **網路切換**：Wi‑Fi 和行動網路每 10 分鐘切換一次，持續 2 小時。對帳結果 0 漏、0 重複。
4. **daemon 重開**：測試中途在 Mac mini 上 `launchctl kickstart -k` 兩次，對帳結果 0 重複。
5. **逐筆對帳**：`tools/android/reconcile.ts`
   - daemon 每筆事件記一行 log（`[notices] <id> <kind> <msg 或 upTo> <at>`，不含聊天室 ID）。
   - 手機端取 `adb shell dumpsys notification --noredact`，加上 App 自己在 logcat 的 `posted id msg at`。
   - 輸出漏、重複和延遲的 p50／p95。
6. **耗電**：
   1. `adb shell dumpsys batterystats --reset`，過夜後執行 `dumpsys batterystats --charged <pkg>`。
   2. 錄一段 Perfetto trace（`android.power` 和 `android.network_packets`）一小時，計算喚醒次數。
   3. 用同樣方法量原生 LINE 作為對照。
7. **原生 LINE 對照**：用另一個帳號同時送到兩邊，看 `dumpsys notification` 中兩個 package 的 post 時間差。
8. **自動化測試**：
   - daemon：`deno test`，用假時鐘測通知環、續傳、boot 改變、去重，以及確認桌面判斷順序不變。
   - web：`/api/notices` 的驗證、SSE 格式、心跳間隔的邊界值。
   - APK：
     - Robolectric：intent 和網址解析、去重集合、速率限制器。
     - UiAutomator：實機測通知出現、點了打開對的聊天室、在別處讀過後消失。
     - Android lint 必須乾淨。
   - 建置：Gradle 用 version catalog 加 dependency lockfile；Docker 映像用 digest 固定；CI 從乾淨環境產出 APK。

## 6. 順序（範圍不變）

1. daemon：拆開判斷、`/api/notices`、`clear`、web 的 `?chat=` 深連結。**現在就做。**
2. web 返回手勢（PWA 問題 1）。
3. 驗證第 2 節未驗證的第 1–3 項：你的手機和 Tailscale。**這一步不需要 APK**：用一個 30 行的 adb 加 curl 腳本，在手機上透過 Termux 或在電腦上透過 adb 反向連線去收 SSE，就能先量省電模式下的網路。
   - 若第 3 步失敗（廠商殺服務，或 Tailscale 在省電模式下停擺），就改走第 4 節的 Web Push 退路，不硬做 APK。
4. APK：WebView、檔案選擇、返回鍵。
5. 通知服務，跑完第 5 節全部驗證。
6. 分享目標。
