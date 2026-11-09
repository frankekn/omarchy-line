# Android 薄殼 APK：修訂計畫

狀態：第 ① 步（daemon 通知串流）已合併並部署（#36）。APK 的實作計畫見第 7 節，待確認。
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

1. **手機是 Samsung，One UI 版本待確認。** Samsung 會在 AOSP 規則之外殺背景程式，但：
   - Samsung 表示「Since One UI 6.0, foreground services of apps targeting Android 14 will be guaranteed to work as intended」，條件是照 Android 14 的前景服務 API 規則寫（宣告類型）。社群還沒驗證。來源：[dontkillmyapp.com/samsung](https://dontkillmyapp.com/samsung)。
   - 這個承諾不涵蓋 Samsung 自己的名單和外掛：「睡眠中／深度睡眠應用程式」、「將未使用的應用程式設為睡眠」、Good Guardians 的 Battery Guardian。這些靠設定解決（第 7 節的手機設定清單），本 App 和 Tailscale 都要設。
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
   - 沒有設定 Tailscale 身分的部署才退回用 `CookieManager.getCookie`。cookie 只送往建置時設定的 origin，不寫 log、不另外儲存。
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
   7. 在 force-idle 中停掉 Mac mini 的 daemon，量手機多久發現斷線並開始重連（看門狗，第 7.3 節）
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
     - 細節以第 7.4 節為準：純 Kotlin 的 JVM 單元測試（不用 Robolectric），加實機手動或 UiAutomator 測試和 Android lint。
   - 建置：以第 7.1 節為準（version catalog 加 `verification-metadata.xml`，取代原本寫的 lockfile）。

## 6. 順序（範圍不變）

1. daemon：拆開判斷、`/api/notices`、`clear`、web 的 `?chat=` 深連結。**現在就做。**
2. web 返回手勢（PWA 問題 1）：開聊天室時推一筆 history，返回時回到列表，不會離開頁面。和第 7.6 節第 2 步一起做。
3. ~~驗證第 2 節未驗證的第 1–3 項~~ 改為：直接用 APK 的通知服務實測（你決定 Samsung 的問題靠設定解決，先做 APK）。原本的做法是不需要 APK，用一個 30 行的 adb 加 curl 腳本，在手機上透過 Termux 或在電腦上透過 adb 反向連線去收 SSE，就能先量省電模式下的網路。
   - 退路的判斷點因此移到第 7.6 節第 4 步：實測發現廠商殺服務，或 Tailscale 在省電模式下停擺，就改走第 4 節的 Web Push 退路，不硬撐。
   - 代價：原本 30 行腳本就能知道的事，現在要做完第 7.6 節第 1–3 步才知道，晚三個 PR。
4. APK：WebView、檔案選擇、返回鍵。
5. 通知服務，跑完第 5 節全部驗證。
6. 分享目標。

## 7. APK 實作計畫

範圍是第 6 節的第 4、5 步：WebView 薄殼加通知服務。分享目標（第 6 步）之後再說。

### 7.1 建置

- 程式放在 repo 的 `android/`，單一模組 `app`，Kotlin。
- `applicationId` 是 `io.github.frankekn.enil`。`targetSdk` 36，這樣才符合 Samsung「targeting Android 14」的條件。`compileSdk` 37，因為 androidx.core 1.19 要求；它只決定能用哪些 API，不改變執行期行為。`minSdk` 等你的 One UI 版本確定再定，預設 29。
- 依賴只用 `androidx.core`（NotificationCompat）、`androidx.activity`（返回鍵）和 Kotlin 標準函式庫。SSE 用 `HttpURLConnection` 自己解析，大約 60 行，不引入 OkHttp。
- 釘住版本：
  - Gradle wrapper 加 `distributionSha256Sum`。
  - 依賴用 `gradle/libs.versions.toml`，加上 `gradle/verification-metadata.xml` 驗證雜湊。
  - 這台機器沒有 Android SDK，所以建置在 Docker 裡跑：`android/Dockerfile` 以 digest 固定 `eclipse-temurin:17-jdk`，下載 cmdline-tools 時驗 sha256，再安裝 `platforms;android-37.0`、`platform-tools` 和 `build-tools;36.0.0`。
  - 本機和 CI 用同一個 `tools/android/build.sh`。
- CI 加一個 `android` job，跑單元測試、`lint` 和 `assembleRelease`（未簽名），APK 當作 artifact。
- 簽名：
  - 正式安裝的 APK 在本機用固定的 keystore 簽，放在 `~/.config/enil/android.keystore`，不進 repo。另外備份一份到 Mac mini 的同一路徑。弄丟的話只能解除安裝重裝，App 存的狀態會一起清掉。
  - CI 每次的 debug key 都不同，簽出來的 APK 不能覆蓋安裝，所以 CI 只負責驗證建置。
- 安裝：`adb install -r`。

### 7.2 WebView 薄殼（第 4 步）

- `MainActivity` 開一個 WebView，載入 origin。
- origin 在建置時決定：Gradle 屬性 `enil.origin`，預設是正式環境的 `http://100.113.231.96:3440`，寫進 `BuildConfig` 和建置時產生的 `network_security_config`。執行期不能改，要換就重新建置。
- 網路安全設定：
  - 只允許對這個 origin 的明文 HTTP。連線本身由 Tailscale 的 WireGuard 加密。
  - 這是 IP，不是網域，第 7.6 節第 2 步要實測 `network_security_config` 的 `domain` 吃不吃 IP。不行的話改成全域允許明文，保護改由程式負責：WebView 只在這個 origin 裡導航，其他網址一律交給瀏覽器（見下方「外部連結」），通知服務也只連這個 origin。
- 登入：WebView 從 tailnet IP 連線，daemon 用 Tailscale whois 就放行，和現在手機瀏覽器一樣。
- 要處理的 WebView 行為：
  - **檔案選擇**：`onShowFileChooser` 接系統選檔器，傳圖片和檔案用。
  - **返回鍵**：`OnBackPressedCallback`。依序是：先關網頁最上層開著的 `<dialog>`（Chrome 用 CloseWatcher 做這件事，WebView 把返回鍵留給 App，所以 App 自己問網頁）；WebView 能後退就後退；否則交給系統。網頁開聊天室時會推一筆 history（第 6 節第 2 步），所以在聊天室按返回會回到列表。
  - **另存**：`DownloadListener` 交給 `DownloadManager`。不設的話，WebView 會默默忽略 `/api/file` 的下載。
  - **外部連結**：其他網域的連結交給瀏覽器開，不在殼裡開。
  - **深連結**：intent 帶 `chat` 時載入 `<origin>/?chat=<id>`，已經開著時用 `onNewIntent` 處理。
- 鍵盤：targetSdk 36 強制 edge-to-edge，`adjustResize` 不會再縮小視窗。所以 WebView 外層依 system bar、瀏海和鍵盤的 insets 加 padding，網頁的可視區就像在瀏覽器裡一樣縮小。網頁的 ResizeObserver（#29）應該不用改，要實測。
- 實作上的補充（第 2 步）：
  - 選檔器：網頁的 `<input multiple>` 會一次選多個，`FileChooserParams.parseResult` 只讀一個，所以自己讀 `ClipData`。
  - 另存的檔名從 `Content-Disposition` 的 `filename*` 解出來。daemon 在 `filename=` 裡把中文換成底線，舊版的 `URLUtil.guessFileName` 只看那一個。
  - `launchMode="singleTask"`：通知點開時走 `onNewIntent`，不會疊出第二個頁面。旋轉、接鍵盤等設定變更不重載頁面；深淺色切換會重載。
  - 外部連結只交出 `http`／`https`，訊息裡的 `intent://` 不會啟動別的 App。
  - Renderer 當掉就重建 Activity。

### 7.3 通知服務（第 5 步）

- `NoticeService`：`foregroundServiceType="remoteMessaging"`，`START_STICKY`。
- 通知頻道有三個：
  - 「訊息」：高重要性，有聲音和橫幅。
  - 「連線中」：低重要性，放前景服務的常駐通知，可以在系統設定把它摺疊起來。
  - 「狀態」：預設重要性，放「通知可能有漏」和「連不上」這類提示。
- 第一次打開 App 時：
  1. 請求 `POST_NOTIFICATIONS` 執行期權限（Android 13 以上需要）。沒有它，前景服務照跑，但訊息通知一則都出不來，對帳會是 100% 漏。
  2. 被拒絕的話，每次打開 App 都用一個原生對話框說明，並提供按鈕直接開系統的通知設定。不會反覆跳權限請求，系統兩次之後也不會再跳。
  3. 請求電池最佳化豁免（見下方）。
- 誰啟動它：
  - App 打開時。
  - `BootReceiver`：收到 `BOOT_COMPLETED` 和 `MY_PACKAGE_REPLACED`。
  - 被系統殺掉後由 `START_STICKY` 重新拉起。這從背景啟動，需要電池最佳化豁免，所以第一次開 App 時用 `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` 請你允許。
  - 這個豁免對省電模式中鬧鐘頻率的影響還沒驗證，由第 5 節第 1 項第 7 點量測。
- 連線：
  - `GET <origin>/api/notices?hb=<hb>`，帶 `Last-Event-ID`，不帶 cookie，由 Tailscale whois 驗證。
  - 斷線時重連，延遲 1 s 起、加倍到 60 s，加隨機抖動。`ConnectivityManager.NetworkCallback` 偵測到網路變化時立刻重連。
  - 收到 401 時不停止：正式環境靠 Tailscale whois，沒有「重新登入」可做，多半是 Mac mini 的 tailscaled 在重啟。改用較長的退避，最長 3 分鐘，持續重試。連續失敗 30 分鐘後，在「狀態」頻道發一則「無法連上 daemon」，連回來時自動取消。
- 省電模式下的計時器：
  - `setReadTimeout`、`Handler` 和 `Thread.sleep` 都用 uptime 時鐘，CPU 深睡時不會走。靠它們偵測斷線，連線無聲死掉時（daemon 當機、Tailscale 停擺）可能要等到維護窗口才發現。
  - 已連線時不持有 wakelock。等待中的 socket read 會因為收到封包而喚醒，這正是第 5 節第 1 項要驗證的。
  - 看門狗：每收到任何一行（含 `:hb`）就把鬧鐘往後排到 2.5 × hb。鬧鐘用 `AlarmManager.setAndAllowWhileIdle`，屬於不精確的鬧鐘，不需要 `SCHEDULE_EXACT_ALARM` 權限。鬧鐘響了代表連線已經死掉：關閉 socket，然後重連。
  - 省電模式中，系統對這類鬧鐘的頻率有限制（targetSdk 31 起是配額制，官方文件說間隔「可能明顯更長，例如 15 分鐘」），所以斷線可能要十幾分鐘才被發現。實際值由第 5 節第 1 項第 7 點量測並記錄在那裡，不先寫死。
  - 連回來後靠 `Last-Event-ID` 補齊，在環的容量內不會漏，但這段期間的訊息會晚到。超過環的容量時會收到 `reset`，顯示「通知可能有漏」，不會沉默漏掉。如果量出來的發現時間貼近環在尖峰時能撐的 10 分鐘，就把 daemon 的環加大。
  - 重連期間持有 partial wakelock，每次最多 30 秒，退避等待 ≤ 30 秒也在這段期間內完成。更長的退避改用同一種鬧鐘。
  - 「連線在 force-idle 中死掉多久才被發現」加進第 5 節第 1 項一起量。
- 狀態存在 SharedPreferences：
  - 最後的事件 id 和 bootId
  - 最近 1,000 個 message id
  - 每個聊天室最新的 `upTo`，最多 300 個聊天室，超過時丟掉最久沒更新的。
- message id 的大小比較：LINE 的 message id 是十進位數字字串，位數可能不同，直接比字串會出錯。只接受不帶前導零的十進位，先比長度再比字串。不合格的 id 不參與 `upTo` 比較，只用 id 集合去重，仍然照發通知。
- 事件處理（依第 3 節）：
  - `notice`：
    - message id 看過，或 ≤ 該聊天室的 `upTo`：丟掉。
    - 否則用聊天室 id 當通知 tag 發出或更新，每個聊天室一則，`MessagingStyle` 累積內容，`setOnlyAlertOnce`。
    - 點擊用 `PendingIntent` 打開 `MainActivity`，帶 `chat`。
  - `clear`：記下 `upTo`，取消該聊天室的通知。
  - `reset`，或第一筆事件的 bootId 和上次不同：發一則「通知可能有漏，點開查看」。
- 系統上限（第 2 節第 7 項）：
  - 發送速率每秒最多 4 次，排隊的同一聊天室只發最新一次。
  - 同時存在的通知超過 40 則時合併成一則摘要。
- 鎖定畫面：`VISIBILITY_PRIVATE` 加上 `publicVersion`「LINE · 新訊息」。
- 對帳用的 log：每則發出的通知在 logcat 印 `posted <id> <msg> <at>`，不含內容和聊天室 id。
- App 在前景時：`MainActivity` 在 resumed 狀態就不發訊息通知，只記下 message id 和 `upTo`，畫面上本來就看得到新訊息。若照常發通知，正在看的聊天室會因為 markRead 的 `clear` 立刻取消通知，下一則又重新響鈴，等於每則都響。

### 7.4 測試

- JVM 單元測試，不用 Robolectric，只測純 Kotlin：
  - SSE 解析：多行 data、註解行、`retry:`、沒有 id 的 `reset`
  - 去重、`upTo` 規則（含位數不同的 message id）、`upTo` 的 300 個聊天室上限、bootId 改變
  - 速率限制和 40 則上限
  - 重連的退避（含 401 的長退避）和看門狗的重新排程，用假時鐘測
  - origin 和深連結網址的組法，含不合法的 chat id
- Android lint 必須乾淨。
- 實機：手動或 UiAutomator 跑三件事：通知出現、點了打開對的聊天室、在別處讀過後消失。
- 第 5 節的實測腳本：`tools/android/doze-check.sh`、`tools/android/reconcile.ts`。

### 7.5 手機設定清單（Samsung）

本 App 和 Tailscale 都要設：
- 電池：不要最佳化，背景使用設成「不受限制」。
- 「永不睡眠的應用程式」加入兩者；確認沒有在「睡眠中／深度睡眠」名單裡。
- 關閉「將未使用的應用程式設為睡眠」。
- 如果有裝 Good Guardians，在 Battery Guardian 排除兩者。

### 7.6 順序

1. 骨架加 Docker 建置加 CI：空的 Activity 能建出 APK，lint 和測試能跑。
2. WebView 薄殼。你裝上試用：登入、傳檔、另存、返回鍵、鍵盤。
3. 通知服務加單元測試。
4. 實機驗證：第 5 節第 1–5 項加 hb 候選值的過夜測試，決定預設 hb，然後跑耗電和原生 LINE 對照。結果寫回第 1 節的表格。
5. 驗收沒過的項目照第 2 節的退路處理：Samsung 實測仍會殺服務，就改走 Web Push，不硬撐。

每一步各開一個 PR，照現在的流程：CI、老審、合併。APK 不經 Mac mini 部署，需要裝到手機時用 adb，請你接上。
