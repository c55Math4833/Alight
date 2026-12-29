# Alight 設計文件

自架的遠端瀏覽器：伺服器上的 Chromium 負責執行網頁，手機或其它電腦透過 PWA 觀看並操作清理過的頁面，並支援 Flash。

## 部署

- **單一容器**：以 `debian:bookworm-slim` 為基底，安裝 Node.js 22 LTS、`playwright-core` 1.63.0（Chromium headless shell）以及原生 Flash 執行環境（Firefox 84.0.2 + noVNC，不含 Adobe 專有二進位檔），以 rootless podman 執行於伺服器上。
- **網路**：容器只綁 `127.0.0.1:8848`，由 `tailscale serve` 提供 `https://<主機>.<tailnet>.ts.net:8848`，只限 tailnet。HTTPS 是 PWA 與 Service Worker 的必要條件。
- **常駐**：Quadlet，即 systemd 使用者服務（部署帳號需啟用 linger），開機自動啟動。
- **認證**：單一密碼。
  - 環境變數只存 scrypt 雜湊（`ALIGHT_PASSWORD_HASH`）。
  - 登入後發 HMAC 簽章的 cookie，效期 30 天，`HttpOnly`、`SameSite=Strict`。
  - 登入失敗會限速。
- **資料**：podman volume `alight-data` 掛在 `/data`，存放 Chromium 設定檔、書籤、歷史紀錄與 session 金鑰。
- **開發流程**：本機 repo 經 `scripts/deploy.sh` 同步到伺服器，在伺服器上建置並重啟。連線設定放在環境變數或不進版控的 `.env.deploy`（見 `.env.deploy.example`）。版本控制由使用者自行操作。

## 伺服器端瀏覽器

- 共用一個 Chromium，最多 4 個分頁。分頁與原生 Flash session 都不會因為沒人看而自動關閉，直到使用者自己關閉；沒有自動關閉時，`maxTabs`（4）就是資源上限。只有「完全沒有分頁」超過 15 分鐘時才會關掉 Chromium 釋放記憶體。任何裝置隨時可以重新連上，從選單的「回到原生 Flash」或分頁列接回。伺服器重新啟動後，分頁與原生 session 不會還原。
- 預設持久化（cookie 與登入）。無痕分頁使用獨立且不落地的 browser context。
- 視窗尺寸與 UA 跟隨用戶端裝置，旋轉時同步；可切換「要求桌面版網站」。

## 觀看模式

兩種模式觀看的是同一個伺服器頁面，切換時狀態保留。

### 鏡像模式（預設）

- 以 rrweb 在伺服器頁面的每個 frame（包含跨網域 iframe）錄製 DOM 快照與變化，用戶端在沙箱 iframe 重播。
- 用戶端不執行任何網站 JS，script 與 `on*` 屬性一律移除。
- 傳回伺服器的操作：點擊、輸入、select、表單送出、鍵盤、焦點、捲動（本地捲動後同步）、hover（只在桌機傳送，並節流）。
- 打字時本地先顯示，同時送往伺服器。
- `<video>`：影片網址經代理，交給用戶端原生播放。
- `<canvas>` / WebGL：每秒擷取 2 張畫面。
- DRM 影片：提示改用串流模式。

### 串流模式

- CDP screencast 產生 JPEG 畫面，經 WebSocket 傳送；不傳聲音。
- 輸入經 CDP `Input.dispatch*` 送回。

## 觸控板

Chrome 遠端桌面式的觸控板，用在串流模式與原生 Flash；鏡像模式也有，但預設關閉。

- 一個按鈕切換「直接觸控 / 觸控板」。
- 游標由用戶端繪製，只把座標送往伺服器。

| 手勢 | 動作 |
|---|---|
| 單指滑動 | 移動游標（相對移動，帶加速度） |
| 單指輕點 | 左鍵 |
| 雙指輕點 | 右鍵 |
| 雙指上下滑動 | 滾輪 |
| 輕點兩下後按住拖曳 | 按住左鍵拖曳 |
| 雙指縮放 | 縮放用戶端畫面（伺服器頁面不變） |
| 三指輕點 | 叫出鍵盤 |

- 鍵盤上方有特殊鍵列：Esc、Tab、Ctrl、Alt、方向鍵、F1–F12。
- 速度與加速度可在設定中調整。

## 清理

- 廣告、追蹤器、Cookie 橫幅與訂閱彈窗：使用 `@ghostery/adblocker`，搭配 EasyList、EasyPrivacy、Cookie 與 Annoyances 規則，在伺服器端攔截請求並隱藏元素。
- 資源（CSS、圖片、字型、影片）全部經伺服器代理。
- 省流量模式：圖片轉為 WebP 並縮到螢幕寬度。圖片載入規則：
  - 30 KB 以下自動載入
  - 網域白名單上的網站全部載入
  - 其它先顯示佔位框，點一下才載入
  - 被壓縮的圖片可點一下改看原圖

## Flash

### Ruffle

- 自架，不依賴 CDN。Ruffle 檔案（`/vendor/ruffle/`）不需登入，因為伺服器端 Chromium 沒有 alight 的 cookie。
- 伺服器頁面一律偽裝成裝有「Shockwave Flash 32」，讓 swfobject 這類偵測會插入 `<object>`。
- 同一個 SWF 只在一邊執行：分頁只要有串流觀看者就在伺服器跑，否則在用戶端跑；切換時若頁面有 Flash 就重新載入，避免遊戲重複登入。
- 鏡像模式：伺服器頁面的 `<object>` / `<embed>` 保持不動，用戶端在對應位置疊上 Ruffle 播放器（以 rrweb 節點 ID 對應，重新快照不會重啟遊戲）。SWF 與它載入的所有網址都以 `urlRewriteRules` 改走 `/proxy/raw/<網址>`（不轉檔，可 POST）。
- 鏡像模式下 `allowScriptAccess` 關閉：開啟的話，SWF 可透過 ExternalInterface 在 alight 網域執行任意 JS。依賴 ExternalInterface 的遊戲只能用串流模式。
- 串流模式：以 init script 在伺服器端 Chromium 注入 Ruffle。為了讓 https 網頁載入 `http://127.0.0.1` 的 Ruffle，Chromium 關閉了 Local Network Access 檢查；代價是遠端網頁可以碰到容器內的 loopback 服務（alight 本身除 Ruffle 檔案外都要登入）。
- Socket：Ruffle 的 `socketProxy` 連到伺服器的 `/socket/<host>/<port>` WebSocket↔TCP 轉接。設定裡有「自動允許 Flash 連線」（全伺服器共用，存在 `/data/socket-policy.json`，預設開啟）：
  - 開啟時任何 host:port 都放行，並記進 `/data/socket-allow.json`（Ruffle 的 socketProxy 需要完整清單），不再跳確認；關閉時只放行清單內的組合，缺少時跳出提示，一鍵放行（全部裝置與分頁共用）。
  - 無論開關，`server/netpolicy.js` 的限制都不能解除：不連非公開位址（loopback、私有網段、Tailscale 100.64/10 與 fd7a:115c:a1e0::/48、link-local、多點傳播），解析後每個位址都要是公開的，名稱也不能繞過；不連郵件埠 25、465、587，避免惡意 SWF 以這台伺服器寄垃圾信。
  - 用戶端以 cookie 驗證，伺服器端 Ruffle 以每次啟動產生的 token 驗證。
- 每個 Flash 物件旁都有「用原生 Flash 開啟」按鈕，由使用者手動觸發。
- 設定裡有三選一的 Flash 模式（全伺服器共用，存在 `/data/flash-mode.json`，重啟後保留，預設 Ruffle）：
  - 不使用 Flash：偽外掛仍在，頁面只會得到沒有作用的物件，不會跳出「請安裝 Flash」。
  - Ruffle：如上。
  - 原生 Flash：頁面載入後約 1.5 秒，若有 Flash 物件就自動開原生 session 並通知觀看的裝置打開畫面；已有原生 session 在跑其它網址時絕不取代，只提示。Ruffle 完全不執行。
  - 切換模式時，開著的 Flash 頁面會重新載入一次。

### 原生 Flash（後備）

- 與主服務在同一個映像，以環境變數開關；按下按鈕才啟動。
- 瀏覽器：Firefox 84.0.2，若在現行 glibc 上無法執行則退回 52.9 ESR。
- 外掛：公開映像檔不含 Adobe 專有二進位檔；由使用者自行準備相容的 Linux x86_64 NPAPI `libflashplayer.so`（例如 32.0.0.371）放入 `/data/flash/libflashplayer.so`（或於私有衍生映像放入 `/opt/legacy/flash/libflashplayer.so`），啟動時偵測到即啟用。
- `/etc/adobe/mms.cfg`：`AutoUpdateDisable=1`、`SilentAutoUpdateEnable=0`、`EOLUninstallDisable=1`。
- 記住網站（預設全部用完即丟）：清單內的網站（`61.com.tw` 這類可註冊網域，子網域一併符合）在 session 結束時把 cookie 與 Web 儲存（登入）、HTTP 快取（約 20 MB 的 SWF 不必重抓，上限固定 500 MB）與 Flash 本機儲存（`.macromedia`，遊戲的「記住帳號」）存到 `/data/native/<網站>/`，下次啟動時還原；只帶這幾項，設定檔與擴充套件絕不帶回。結束時先等 Firefox 自己收尾（最多 5 秒）再存，伺服器重啟時也會存；移除網站、按「清除」會刪資料，且那個 session 不會再存回。
- 顯示：Xvfb 與 x11vnc，由 Node 伺服器轉接 WebSocket 給 noVNC 用戶端；不傳聲音，並套用觸控板。
- **鍵盤模式（電腦版／行動版）**：串流模式與原生 Flash 共用「鍵盤模式」設定（自動／電腦版／行動版，預設依 `pointer: coarse` 自動選擇）。電腦版沿用隱藏輸入框直接傳送實體按鍵並隱藏 `⌨` 圖示；行動版於底部展開可見輸入列（無 `SENTINEL`、不干擾原生 IME 組字），按「送出」傳送文字、按 Enter 送出文字並送遠端換行，並附帶退格鍵 `⌫`。
- **原生 Flash 文字輸入**：已確定送出的文字與按鍵透過編譯後的 C 版 `native-typer`（`server/native-typer.c`，X11 XTest + 32 格 LRU keycode 池；本機未編譯開發環境自動退回 `native-typer.py`）循序送入 Xvfb，避免 x11vnc keycode 耗盡與注音重複送字。
- **信任清單**：`/data/native-trust.json`（全伺服器共用，首次升級由既有的 `native-sites.json` 匯入）限制只有信任的網域（含子網域）能啟動原生 Flash；未信任網站在伺服器端直接拒絕啟動，自動偵測到 Flash 時改為送出 `native.untrusted` 詢問使用者是否加入信任。
- 隔離：
  - 實際的隔離：容器本身是 rootless podman 的 `pwuser`（無 setuid），Firefox 與主服務同一個使用者；沒有另外的使用者。每次啟動用全新的暫存設定檔，結束時刪除。
  - Firefox 84 對 Flash 外掛預設要點選才執行，kiosk 模式又沒有提示可按，所以在暫存設定檔預先寫入該網站的 `plugin:flash` 允許權限，並關閉 Mozilla 的外掛封鎖清單（否則 32.0.0.371 會被標為有漏洞）。
  - 以 proxychains-ng 把所有 `connect()`（包含 Flash Socket）強制改走伺服器的 SOCKS5 代理。
  - 代理與 Ruffle 共用同一份放行規則：80 與 443 連到任何公開位址；其它埠在自動允許開啟時全部放行，關閉時只放行清單上的 host:port 與其 843（policy）埠；兩種情況都套用 netpolicy（不連非公開位址與郵件埠）。關閉時被拒絕的 host:port 會回報給用戶端詢問是否放行。
  - 一次只有一個 session，沒有聲音。

## 瀏覽器功能

- 分頁列、上一頁與下一頁、重新整理。
- 網址列兼搜尋列，預設使用 DuckDuckGo，可在設定中更改。
- 書籤（本輪已做；歷史紀錄與無痕分頁延後）：存在伺服器端，各裝置共用；工具列的 ☆／★ 加入或移除目前頁面，選單的「書籤」可開啟、改名、刪除。只收 http 與 https。
- 下載：伺服器上的 Chromium 把檔案存起來，完成後通知用戶端；正在看那個分頁的裝置會自動收到檔案，其它裝置可在選單的「下載」清單取用。單檔上限 2 GB，檔案與清單保留 7 天，每小時清理一次。
- 上傳：網頁開啟檔案選擇器時，用戶端跳出自己的選擇視窗（瀏覽器只允許由點擊開啟系統選擇器），檔案逐一上傳到伺服器後交給網頁。單檔上限 100 MB。網頁可能在稍後（例如送出表單時）才讀檔，所以交給網頁的檔案保留到該分頁關閉或 30 分鐘後；未使用的上傳檔會被清掉，伺服器重新啟動時整個資料夾清空。

### 資料檔與 API

- 資料檔（都在 `/data`）：`bookmarks.json`（書籤清單，原子寫入）、`downloads.json` 與 `downloads/<id>`（下載清單與檔案）、`uploads/<id>/<檔名>`（暫存的上傳檔）。`native-trust.json`（原生 Flash 信任網站清單）、`native-sites.json`（原生 Flash 要記住的網站清單）與 `native/<網站>/`（各網站保留的 Firefox 與 Flash 資料）。
- HTTP（都要登入，未登入回 401）：`GET /api/download/<id>` 以 Content-Disposition 傳回完成的下載，id 不合格或不存在回 404；`POST /api/upload?name=<檔名>` 以原始內容上傳一個檔案，回傳 `{id, name, size}`，超過 100 MB 回 413；檔名會被清成安全的名稱，不能帶路徑。WebSocket 升級（`/ws`、`/vnc` 與 Cookie 驗證的 `/socket/*`）同時驗證 `Origin` 同源。
- WebSocket 伺服器到用戶端：`bookmarks` 與 `downloads`（完整清單，連線時與每次變更時送出）、`filechooser`（`{id, tab, multiple}`，只送給該分頁的主控裝置）、`native.untrusted`（`{tab, url, host, site}`，攔截未信任網站自動開啟原生 Flash）。
- WebSocket 用戶端到伺服器：`bookmark.add`、`bookmark.remove`、`bookmark.rename`、`download.cancel`、`download.remove`、`filechooser.reply`（`{id, files:[上傳 id]}`，空陣列代表取消）。原生 Flash 的信任與記憶：`native.trusted`（`{sites}`，整份信任清單）、`native.trust.add`（`{site}`，加入單一信任網域）、`native.sites`（`{sites}`，整份記憶清單；移除的網站會刪掉資料）、`native.remember`（`{on}`，只在 session 執行時，加入或移除目前網站）、`native.forget`（刪光所有網站的資料，執行中的 session 結束時不會寫回）。`native` 狀態訊息帶 `trusted`、`sites`、`site`（符合的清單項目）與 `candidate`（「記住」會加入的網站）。

## 里程碑

| | 內容 |
|---|---|
| M0 | 容器骨架、密碼登入、PWA 外殼、部署 |
| M1 | 串流模式與觸控板 |
| M2 | 鏡像模式（rrweb）與模式切換 |
| M3 | 清理、圖片代理與壓縮、省流量模式 |
| M4 | Ruffle（含 Socket 轉接） |
| M5 | 原生 Flash |
| M6 | 書籤、歷史紀錄、下載與上傳、無痕分頁 |

## 驗收

- Google、GitHub、YouTube 在兩種模式下都能正常使用。
- 小花仙（`https://hua.61.com.tw/`，AS3 加 TCP Socket）以原生 Flash 為準，要能顯示並操作登入畫面；登入後的部分由使用者自行測試。
- Ruffle 盡力而為，結果記錄在下方。

## 實作筆記

- **Screencast 解析度**：headless Chromium 的 screencast 不理會模擬的 `deviceScaleFactor`，一律以 CSS 像素輸出。因此 Chromium 以 `--force-device-scale-factor=2` 啟動，讓畫面以 2 倍擷取；DPR 較低的用戶端再用 `maxWidth` 縮小。
- **多裝置同看一個分頁**：視窗大小以最近一次 attach 或操作該分頁的裝置為準，被動觀看的裝置不會改動頁面版面。
- **鏡像模式安全性**：重播用 iframe 的 sandbox 只有 `allow-same-origin`。rrweb 的 `UNSAFE_replayCanvas` 會加上 `allow-scripts`，等於讓網頁內容在 alight 的網域執行，所以不使用。`<canvas>` 與 `blob:` 影片改由伺服器每 500 ms 截圖，畫到用戶端對應的元素上。
- **鏡像的操作對應**：兩端字型與排版不同，所以不用座標，而用 rrweb 節點 ID。伺服器找到同一個元素的實際位置，送出真實的 touch 或 mouse 事件。跨網域 iframe 的節點伺服器查不到，改以外層 iframe 元素內的相對位置作為後備。
- **鏡像的回音抑制**：正在輸入的欄位，不套用伺服器傳回的值；剛在本地捲動過的元素，也不套用伺服器傳回的捲動。用戶端會跟隨伺服器的焦點移動，例如 Google 手機版點搜尋框後，焦點會跳到覆蓋層裡的輸入框。
- **rrweb 重建陷阱**：rrweb 用 `document.open()` 重建文件，Document 物件不變，但監聽器會全部被清除。所以「已綁定」的標記放在 `<html>` 元素上。另外，重播 iframe 一旦被導走，就重置並重新取得快照。
- **端對端測試**：使用 `ALIGHT_PASSWORD=... scripts/e2e-remote.sh [phone|desktop|mirror-phone|mirror-desktop|mirror-gboard|mirror-keyboard|mirror-second|mode-switch|clean|mirror-proxy|data-saver|news-clean|proxy-security|proxy-media|hua|flash-stream|flash-mirror|flash-switch|flash-trackpad|flash-modes|flash-hua|socket-security|native-basic|native-security|native-hua|native-touch|native-trackpad|native-keys|native-race|native-remember|native-mole|mirror-image-x|block-images|data-saver-timeline|https-only|https-only-state|fullscreen|native-fullscreen|tabs-busy|tabs-dialog|tabs-multi|tabs-reconnect|zoom-stream|zoom-native|bookmarks|download|upload]`。它在伺服器上以容器內的 Chromium 模擬手機（Pixel 7）與桌機操作 alight，截圖存到 `e2e-out/`。

## 相容性紀錄

| 日期 | 模式 | 網站 | 結果 |
|---|---|---|---|
| 2026-10-09 | 串流（手機，直接觸控） | Google | 點搜尋框自動叫出鍵盤，輸入中文並送出搜尋，滑動捲頁：正常 |
| 2026-10-09 | 串流（手機，觸控板） | Google | 游標移動、雙指捲動：正常 |
| 2026-10-09 | 串流（桌機） | GitHub | 載入、上一頁、`/` 快捷鍵與打字：正常 |
| 2026-10-09 | 串流（桌機） | YouTube | 在第二個分頁載入：正常 |
| 2026-10-09 | 串流（桌機） | 小花仙 | 頁面可載入；Flash 待 M4/M5 |
| 2026-10-10 | 鏡像（手機） | example.com | DOM 重播、無 script、點連結跳轉：正常 |
| 2026-10-10 | 鏡像（手機） | Google | 中文輸入並送出搜尋（含覆蓋層焦點跟隨）、本地捲動同步：正常 |
| 2026-10-10 | 鏡像（手機） | Google | 切到串流後停在同一頁：正常 |
| 2026-10-10 | 鏡像（桌機） | GitHub | 重播、點 Issues 跳轉：正常 |
| 2026-10-10 | 串流（Ruffle） | 小花仙 | 顯示開始畫面（開始、註冊按鈕），載入 Main.swf 與 UI；登入與 Socket 未測 |
| 2026-10-10 | 鏡像（Ruffle） | 小花仙 | 卡在讀取（黑畫面、進度 34）：遊戲依賴 ExternalInterface，鏡像模式為安全起見關閉 |
| 2026-10-10 | 兩種模式（Ruffle） | 測試用 SWF | 顯示、位置對齊、模式切換只在一邊執行：正常 |
| 2026-10-10 | 鏡像（桌機） | YouTube | 首頁重播：正常；影片（MSE）只有截圖，需改用串流 |

## 通用部署（docker / podman，x86_64）

- 一個映像（`Containerfile`），只支援 x86_64：原生 Flash 的 Firefox 84 與 Flash 都是 x86_64 版。
- 全部設定走環境變數，由使用者用 `.env`、compose 或 `-e` 提供：`ALIGHT_PASSWORD`（或 `ALIGHT_PASSWORD_HASH`；都沒設就每次啟動隨機產生密碼。啟動時一律在日誌印出目前密碼，只給雜湊時則註明無法顯示）、`ALIGHT_PORT`（主機埠，預設 8848）、`ALIGHT_BIND`（預設 127.0.0.1）、`ALIGHT_TRUST_PROXY`（預設關）。
- `compose.yaml` + `.env.example`：`cp .env.example .env`、填密碼、`docker compose up -d`（或 `podman compose up -d`），服務在 `127.0.0.1:8848`。Tailscale 或反向代理由使用者自行處理；放在會設定 `X-Forwarded-For` 的代理後面時要設 `ALIGHT_TRUST_PROXY=1`。
- 公開映像檔不含 Adobe 專有二進位檔；若需原生 Flash，可由使用者自行掛載外掛檔，或另行建立私有衍生映像。
- 本專案自己的伺服器仍用 `deploy/alight.container` + `scripts/deploy.sh`；其環境檔需有 `ALIGHT_TRUST_PROXY=1`（`tailscale serve` 在前面）。

## 僅限 HTTPS

- 設定裡的「僅限 HTTPS」是伺服器共用設定（像 Flash 模式，存在 `/data/https-only.json`，所有裝置同步）。
- 開啟後，伺服器端 Chromium 的所有 `http:` 請求（網址列輸入、連結、子資源）都改 307 轉到 `https:`，連不上就失敗，不會退回 http（`server/https-only.js`、`server/browser.js` 的 `page.route`）。
- 例外：不可能有公開憑證的主機（loopback、私有位址、單一標籤名稱、`.local`、`.localhost`、`.lan`、`.internal`、`.home.arpa`），例如路由器設定頁。
- 升級後的 https 連不上時，Chromium 會停在自己的錯誤頁，所以由 `requestfailed` 回報「僅限 HTTPS：…」訊息；鏡像模式不再對錯誤頁注入錄製腳本（原本會讓分頁當掉）。
- 端對端 `https-only` 需要一個受測伺服器信任的 CA：`ALIGHT_E2E_CA_DIR`（伺服器上放 `ca.crt`、`ca.key`）會掛進測試容器，並把 `ca.crt` 匯入受測容器 `pwuser` 的 NSS 資料庫（`~/.pki/nssdb`，需 `certutil`）。沒有設定時該情境會略過。
- 尚未涵蓋：原生 Flash 的 Firefox 與 Flash 外掛自己的連線（SOCKS 代理上的 80 埠）；WebSocket 的 `ws://`。
