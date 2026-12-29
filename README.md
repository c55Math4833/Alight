# Alight

**繁體中文** | [简体中文](README.zh-CN.md) | [English](README.en.md)

自架遠端瀏覽器：在伺服器端執行 Chromium (Ruffle) 與 Firefox 84 (NPAPI Flash)，透過手機或電腦瀏覽器遠端操作網頁。

> [!WARNING]
> 基於授權因素，本專案與公開映像檔**不包含** Adobe Flash Player 專有二進位檔，需由使用者自行準備外掛檔。啟用原生 Flash（Firefox 84 相容環境）時，**請勿直接將服務暴露於公網**，建議部署於專用 VPN 或具備身分驗證的反向代理後方。

---

## 畫面預覽

| 登入畫面 | 設定選單 |
| :---: | :---: |
| <img src="docs/0.avif" alt="Alight 登入畫面" width="320"> | <img src="docs/2.avif" alt="Alight 設定選單" width="320"> |

| 電腦版原生 Flash | 行動版觸控板模式 | 行動版中文輸入列 |
| :---: | :---: | :---: |
| <img src="docs/3.avif" alt="電腦版原生 Flash 畫面" width="260"> | <img src="docs/4.avif" alt="行動版原生 Flash 觸控板模式" width="220"> | <img src="docs/5.avif" alt="行動版原生 Flash 中文輸入列" width="220"> |

---

## 系統需求

- **硬體架構**：x86_64（Flash 相容環境僅支援 x86_64）
- **容器環境**：Podman 或 Docker
- **記憶體配置**：需配置至少 1 GB 共享記憶體（`--shm-size=1g`）

---

## 原生 Flash 事前準備

基於授權因素，**本專案不包含** Adobe Flash Player 專有二進位檔。若要使用本專案主打的**原生 Flash**功能，請先自行準備外掛檔案：

1. 取得相容的 **Linux x86_64 NPAPI `libflashplayer.so`**（建議 `32.0.0.371`，最後一版無 2021-01-12 停用機制）。  
   **參考校驗資訊（`32.0.0.371` Linux x86_64 NPAPI）**：
     - `libflashplayer.so`  
       SHA-256：`4c56d694fd6d3c4b66e88cdb6504882348a0e14bf939d90362da2902347db538`
     - `flashplayer32_0r0_371_linux.x86_64.tar.gz`  
       SHA-256：`62c1a22af9d3e8cf3f3a219100482d8e274343641bf575cfb312ba1ee50389fd`
2. 將該檔案存放在伺服器本機路徑（例如 `/path/to/libflashplayer.so`），於下方部署步驟掛載至容器內的 `/data/flash/libflashplayer.so` 即可自動啟用。
3. 若尚未準備外掛檔，仍可直接先啟動容器測試，系統會自動使用內建的開源 Ruffle 模擬器。

---

## 快速開始

### 步驟 1：啟動容器（二選一）

#### 方式一：容器指令直接執行

先以預設設定啟動服務（若使用 Docker，將 `podman` 換成 `docker` 即可）：

```sh
# 預設僅啟動 Chromium + Ruffle；
# 若要啟用原生 Flash，請於啟動指令補上下方被註解的 -v 掛載參數（並替換為實際檔案路徑）：
#   -v /path/to/libflashplayer.so:/data/flash/libflashplayer.so:ro \

podman run -d \
  --name alight \
  --init \
  --shm-size=1g \
  -p 127.0.0.1:8848:8848 \
  -v alight-data:/data \
  -e ALIGHT_PASSWORD=請在此輸入自訂密碼 \
  ghcr.io/c55math4833/alight:latest
```

#### 方式二：使用 Docker Compose

1. 建立 `compose.yaml`：

```yaml
services:
  alight:
    image: ghcr.io/c55math4833/alight:latest
    container_name: alight
    init: true
    restart: unless-stopped
    shm_size: 1gb
    ports:
      - "127.0.0.1:8848:8848"
    environment:
      - ALIGHT_PASSWORD=請在此輸入自訂密碼
      - ALIGHT_TRUST_PROXY=0
    volumes:
      - alight-data:/data
      # 若要啟用原生 Flash，請取消下方註解並改為本機 libflashplayer.so 的實際路徑：
      # - /path/to/libflashplayer.so:/data/flash/libflashplayer.so:ro

volumes:
  alight-data:
```

2. 啟動服務：

```sh
podman compose up -d
# 或使用 docker
docker compose up -d
```

---

### 步驟 2：登入並設定原生 Flash

1. 在瀏覽器開啟 `http://127.0.0.1:8848`（或透過下方 HTTPS 遠端連線網址），輸入設定的密碼登入。
2. 點擊右上角 `⋮` 選單，進入 **Flash** 區塊：
   - **模式切換**：可選擇「原生 Flash / Ruffle / 不使用」，亦可隨時點選「用原生 Flash 開啟」。
   - **信任網站清單**：為避免不可信網頁自動或意外啟動原生 Flash，系統預設僅允許清單內的網域開啟原生 Flash（可在選單管理，或於開啟未信任網站時依提示確認加入）。
   - **記住此站**：原生 Flash 預設用完即清除暫存檔；若要保留特定遊戲網站的登入、快取與存檔，可點選工具列的「記住此站」或在選單加入網域。

---

## 主要功能

- **原生 Flash 支援（核心）**：內建 Firefox 84 + Xvfb + noVNC + SOCKS5 隔離環境，完整支援 AS3 與 TCP Socket 的大型 Flash 遊戲，搭配「信任網站清單」與「記住此站」，同時提供開源 Ruffle 模擬器可切換。
- **電腦版／行動版鍵盤模式**：選單可切換「自動／電腦版／行動版」；電腦版直接傳送實體按鍵並隱藏鍵盤圖示，行動版於串流與原生 Flash 顯示可見輸入列，完整相容手機中文輸入法。
- **雙觀看模式**：鏡像模式（無網站 JS、支援省流量圖片壓縮）與串流模式（即時畫面串流＋觸控板手勢）。

---

## 密碼設定

Alight 提供三種登入密碼驗證方式：

1. **自訂密碼**：啟動時設定環境變數 `ALIGHT_PASSWORD=你的密碼`。
2. **安全雜湊密碼**：設定 `ALIGHT_PASSWORD_HASH`（scrypt 雜湊格式），設定後優先於明文密碼，日誌中不會顯示密碼資訊。
3. **隨機產生密碼**：若未指定密碼變數，系統會在啟動時自動產生隨機密碼，可由容器日誌取得：
   ```sh
   podman logs alight | grep "login password"
   ```

---

## 環境變數

| 變數名稱 | 預設值 | 說明 |
| :--- | :--- | :--- |
| `ALIGHT_PASSWORD` | 留空 | 登入明文密碼。若未提供則自動隨機產生。 |
| `ALIGHT_PASSWORD_HASH` | 留空 | 密碼的 scrypt 雜湊值（優先權高於明文密碼）。 |
| `ALIGHT_TRUST_PROXY` | `0` | 前方有反向代理且傳送 `X-Forwarded-For` 標頭（如 `tailscale serve`、Nginx、Caddy）時請設為 `1`，登入限速功能才能正確識別客戶端真實 IP。 |
| `ALIGHT_PORT` | `8848` | 容器內部服務監聽埠。 |
| `ALIGHT_HOST` | `0.0.0.0` | 容器內部服務監聽位址。 |
| `ALIGHT_DATA_DIR` | `/data` | 容器內部資料存放路徑。 |
| `ALIGHT_STREAM_QUALITY` | `70` | 畫面串流 JPEG 畫質（範圍 0-100）。 |

---

## 資料保存

- 所有設定檔、書籤、歷史紀錄、原生 Flash 外掛（`/data/flash/`）、信任清單與記憶資料、Session 金鑰與下載檔案皆儲存於容器內的 `/data` 目錄。
- 建議使用具名磁碟卷（`-v alight-data:/data`），容器重建或更新時能完整保留所有資料與登入狀態。

---

## 遠端連線（HTTPS / PWA）

預設僅監聽本機 `127.0.0.1:8848`。若需從手機或其它電腦遠端連線，非本機連線必須使用 **HTTPS**（登入 Cookie 強制啟用 `Secure` 屬性，PWA 安裝與剪貼簿存取亦需要 HTTPS）：

- **透過反向代理**：將服務置於 Nginx、Caddy 等具備 TLS 憑證的反向代理後方，並建議設定 `ALIGHT_TRUST_PROXY=1`。
- **透過 Tailscale Serve（範例）**：
  ```sh
  tailscale serve --bg --https=8848 http://127.0.0.1:8848
  ```
  同時建議在容器環境變數設定 `ALIGHT_TRUST_PROXY=1`。
