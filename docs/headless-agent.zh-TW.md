<p align="right">
   <a href="./headless-agent.md">EN</a> | <a href="./headless-agent.zh-CN.md">简</a> | <strong>繁</strong>
</p>

# Headless Agent

Headless agent 可以獨立於桌面小工具執行採集。它掃描本機上的 AI 工具，把用量摘要傳送到 hub，讓這台機器在所有已連線的小工具裡顯示為一台裝置。

在原始碼目錄執行 `npm run tm` 可選擇或啟動角色。用 `npm run tm -- setup` 切換角色，`npm run tm -- settings` 修改目前角色的設定。原始碼版會讀取專案的 `.env`，Hub 預設使用 `data/devices.sqlite`。直接執行 `npm run hub` 會直接啟動 Hub 並沿用已儲存的 Hub 設定，在互動式終端機開啟儀表板。可用 `npm run hub -- --plain` 查看純文字日誌，重新導向輸出時也會自動使用純文字。

使用 `npm install -g token-monitor-cli` 安裝 CLI。未儲存角色時，`tm` 和 `npm run tm` 依 Agent 設定或 Hub 網址識別 Agent，依 Hub 監聽位址、連接埠、資料檔路徑或非空的預設資料庫識別 Hub。兩者皆有或皆無時，會在終端機提示選擇。僅有密鑰不足以判斷角色。下方原始碼範例中的 `npm run agent --` 或 `npm run --silent agent --` 可換成 `tm`。安裝版不讀取工作目錄的 `.env`。

用 `tm setup` 選擇 Agent、Hub 或 Agent + Hub，之後執行 `tm` 會啟動已儲存的角色。合併模式會將用量同步至本機 Hub，按 Tab 切換儀表板，按 q 同時停止兩者。

執行 `tm settings` 可逐項修改目前角色的設定，選擇 **Save changes** 後重新啟動即可生效。進階選項包括檔案監聽、額度、用量歷史、專案統計、會話封存、Windows 上的 WSL 掃描及 Hub 資料庫路徑。同步會話標題需要 Hub 允許及裝置同意，兩者預設都關閉。合併模式下，`TOKEN_MONITOR_SYNC_SESSION_TITLES` 會同時覆蓋兩個開關。

透過 npm 全域安裝後，可用 `tm update --check` 查詢版本。先停止 Agent 和 Hub，再執行 `tm update` 一併更新，完成後重新啟動。設定 `TOKEN_MONITOR_UPDATE_CHECK=0` 可停用終端儀表板的自動更新檢查。

### 從 Git 版本切換到 npm 版

更新原本的 Git 目錄後，可以照舊啟動並沿用該目錄的 `.env`。切換到 npm 版時，請先停止舊 Agent，並將原有環境變數傳給新程序，包括自訂的 `TOKEN_MONITOR_SHARED_DIR`。同一使用者、相同資料目錄會共用 Agent 狀態。沿用原本的 Hub 網址和裝置 ID，就能接續同一筆裝置記錄。

npm 版不會自動複製 Hub 資料庫。首次啟動前，請先備份資料檔並保留原本的標題同步設定。關閉標題同步啟動 Hub 會清除已儲存的標題。請先閱讀[完整遷移步驟](headless-agent.md#switching-from-a-git-checkout)。

請先停止舊 Hub，沿用原本的連線和驗證設定，再執行 `tm hub --dataFile "/原本的專案目錄/data/devices.sqlite"`。請換成實際的絕對路徑。若要每次都使用這個檔案，請在服務或終端環境設定 `TOKEN_MONITOR_DATA_FILE`。

## 什麼時候需要

- 伺服器、SSH 主機等會用 AI 工具、但不執行桌面小工具的機器。
- 在 WSL 內採集 Windows 小工具無法可靠讀取的 SQLite 工具。請依照 [WSL SQLite 用量設定指南](wsl-sqlite-setup.zh-TW.md)操作，它在本指南之上補充了 WSL 專屬步驟。

已經執行小工具的機器不需要 agent：開啟多裝置同步後，小工具會自動回報本機用量。iCloud Drive 同步僅供小工具使用，不接受 agent。

**同一用戶環境一次只能執行一個採集器。** 啟動 Agent 前請完全退出桌面小工具。要改用小工具，請先停止 Agent 服務及排程。`once`、`preview` 和 `--dry-run` 都會啟動掃描，亦受此限制。`setup`、`doctor` 和獨立 Hub 可以同時執行。沿用同一資料目錄即可保留歷史資料。舊版無法保證互斥，請先停止舊版並更新兩端。

### 透過 SSH 連接桌面應用程式

在遠端伺服器上，可以執行僅監聽本機的 Hub，再透過手動 SSH 通道連接桌面應用程式（請在可信的電腦與伺服器之間使用；桌面應用程式也會上傳本機用量）。

1. 在伺服器上停止現有採集器，以執行 AI 工具的使用者身分執行 `tm setup`，選擇 **Agent + Hub** → **This machine only**，保留連接埠 `17321` 並設定共享密鑰。
2. 取消可能衝突的 `TOKEN_MONITOR_HOST`、`TOKEN_MONITOR_PORT`、`TOKEN_MONITOR_SECRET` 或 `TOKEN_MONITOR_SYNC_SESSION_TITLES` 環境變數覆寫（原始碼版同時檢查根目錄 `.env`），然後執行 `tm`，確認 Hub 只監聽 `127.0.0.1:17321`。
3. 在電腦上建立連接埠轉送（將 `dev-host` 換成你的 SSH 目的地）：

   ```sh
   ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:17322:127.0.0.1:17321 dev-host
   ```

4. 在桌面應用程式開啟 **設定 → 多裝置同步 → 連接到 Hub**（若已設定其他 Hub，從 Hub 選單選 **新增 Hub…**）。在 **Hub URL** 填入 `http://127.0.0.1:17322`，在 **密鑰** 填入共享密鑰，再點 **儲存**。

停止 Hub 或關閉 SSH 前，請先完全結束桌面應用程式（**結束 Token Monitor**）並停止所有經通道連線的用戶端，先關閉 SSH 轉送再停止 Hub。

## 前置需求

- Node.js 22.22.0 或更新版本及 npm。只有從原始碼安裝才需要 Git。
- 一個 agent 連得到的 hub：小工具內建 hub、Node hub 或 Cloudflare Worker（見[多裝置同步](../README.zh-TW.md#多裝置同步)），並準備好它的 URL 與共享密鑰。

## 從原始碼安裝

```bash
node --version   # 必須是 v22.22.0 或更新
git clone https://github.com/Javis603/token-monitor.git
cd token-monitor
npm ci
```

`npm ci` 會安裝上游 tokscale 套件。第一次採集（包括 `preview` 或 `--dry-run`）時，會把其中的執行檔換成本平台固定版本的 tokscale 並驗證 checksum；之後的執行會跳過下載。沒有固定版本的平台會保留 npm 安裝的執行檔。

## 設定

執行 `npm run agent -- setup`，輸入 Hub 網址、共享密鑰和不重複的裝置 ID，再選擇預設工具或自行勾選。精靈會先驗證 Hub 存取權再儲存。首次在互動式終端機執行 `npm run agent` 時，若尚未設定 Hub，會開啟精靈。儲存後再次執行即可同步。

精靈會將密鑰以**明文**連同設定儲存於 agent 資料目錄的 `agent-config.json`（Unix 權限 `0600`），請妥善保管。可重新執行 setup 修改設定。更換 Hub 網址不會沿用原有密鑰。

設定後，在終端機執行 `npm run agent` 即可開始採集和同步，並在原處顯示主要工具和最近活動。空間足夠時也會顯示 Token 組成、用量前三名的工具與模型，以及有時間紀錄的最近工作階段，不顯示標題或路徑。訊息數與活躍時間取自歷史紀錄，無資料時顯示「—」。按 `1` / `2` / `3` 或 ← / → 切換今天、本月及總計。最近活動始終顯示最新採集和上傳狀態。費用按 API 價格估算，標示 `+ ?` 代表未計入缺少定價的 Token。按 `q` 或 Ctrl+C 會停止 Agent。若只需要文字日誌，請用 `npm run agent -- run`。重新導向輸出及 CI 環境也會使用文字日誌。

- `npm run agent -- doctor` 檢查本機資料來源、已安裝的掃描器與 Hub 存取權，不會上傳用量或下載指定版本的掃描器。
- `npm run --silent agent -- preview` 輸出單次 JSON 摘要，不會上傳。
- `npm run agent -- run` 持續執行且不顯示互動提示。`npm run agent -- once` 上傳一次。`npm run agent -- --help` 列出所有指令。

自動部署可略過精靈，直接設定環境變數，或在專案根目錄將 `.env.example` 複製為 `.env`。這些值會覆蓋精靈儲存的設定。

```env
TOKEN_MONITOR_HUB_URL=https://token-monitor-hub.<your-subdomain>.workers.dev   # 或 http://<hub-ip>:17321
TOKEN_MONITOR_SECRET=你的共享密鑰
TOKEN_MONITOR_DEVICE_ID=build-server
```

- `TOKEN_MONITOR_DEVICE_ID` 預設是主機名稱，必須在所有裝置之間唯一：hub 會把相同 ID 當作同一台裝置，後傳送的紀錄會覆蓋另一台。
- `TOKEN_MONITOR_CLIENTS` 列出要採集的工具（以逗號分隔）。`.env.example` 已列出預設的工具，刪掉不需要的即可。
- 額度所需的服務商憑證、代理設定以及其他所有選項，見 [`.env.example`](../.env.example) 與 [configuration.md](configuration.md#headless-agent--hub-env)。優先順序為 CLI 參數 → 環境變數 → 精靈設定 → 內建預設值。

無論從哪個目錄啟動，agent 都會讀取 checkout 根目錄下的 `.env`。

### 標題同步狀態與遷移

標題同步預設關閉，需分別在 Hub 和 agent 上開啟。agent 使用 `TOKEN_MONITOR_SYNC_SESSION_TITLES=1` 或 `--sync-session-titles`，與小工具的標題顯示設定獨立。協定及舊版 agent 的清理說明見[標題同步 API](API.md#put-apisynctitlesdeviceid)。

**Agent + Hub** · 停止組合程序，開啟 `tm settings`（原始碼版使用 `npm run tm -- settings`），關閉本機 Agent 的 **Share session titles**。要保留其他裝置的標題，請確認 Hub 的 **Allow title sync** 已開啟，即使之前已透過環境變數啟用。先選擇 **Save changes**，再移除環境變數。

從啟動環境移除 `TOKEN_MONITOR_SYNC_SESSION_TITLES`，同時檢查服務設定或原始碼目錄的 `.env`。保留原本的裝置 ID、Hub 連線設定與狀態目錄，用 `tm`（原始碼版使用 `npm run tm`）重新啟動組合模式。Hub 確認撤銷前請保留狀態。若仍有待清理的請求或狀態警告，請保持程序執行以便重試，並排查連線或儲存問題。

**僅適用於獨立 Agent。** 刪除或遷移 agent 的狀態目錄（若設定了 `TOKEN_MONITOR_SHARED_DIR`，則為該目錄）前，先停止 agent 或其服務，再使用原來的 Hub URL、憑證、裝置 ID 和狀態目錄執行 `tm once --sync-session-titles=false`（Git 原始碼：`npm run agent:once -- --sync-session-titles=false`）。確認撤銷成功前不要刪除狀態；仍有清理待處理或狀態警告時，應保留它。這個命令在清理後仍會正常採集並上傳不含標題的用量。

若不想再次上傳用量，可改為在舊 Hub 上刪除舊裝置，並保持原 agent 停止，避免它重新建立裝置。撤銷無法刪除已匯出的副本或備份。刪除裝置也會刪除該裝置的用量紀錄。

## 驗證

**Agent + Hub** · 執行 `tm`（原始碼版使用 `npm run tm`）啟動已儲存的組合模式。在 Hub 儀表板確認本機已出現，即可略過下方獨立 Agent 的驗證步驟。

**獨立 Agent** · `tm preview`、`tm once` 和 `tm run` 使用獨立 Agent 的設定，不會啟動本機 Hub，也不會採用組合模式的連接埠和密鑰。上傳前請用 `tm doctor` 確認目的地。

印出 agent 將要傳送的摘要，但不傳送到 hub：

```bash
tm preview
# Git 原始碼
# npm run agent:once -- --dry-run
```

接著傳送一次真實快照，確認已連線的小工具中出現這台裝置：

```bash
tm once
# Git 原始碼
# npm run agent:once
```

## 持續執行

使用 **Agent + Hub** 時，終端機和服務管理器都應執行 `tm`（原始碼版使用 `npm run tm`）。以下指令僅用於**獨立 Agent**。

```bash
tm run
# Git 原始碼
# npm run agent -- run
```

常駐的 agent 會監看工具資料，幾秒內回報更新，並定期重新掃描作為備援。按 Ctrl-C 停止。

如需無人值守執行，請交給所在平台的服務管理器啟動，例如 systemd 使用者服務、launchd agent 或工作排程器。無論用哪一種：

- 以擁有工具資料的使用者身分執行服務。使用 Git 原始碼時，將工作目錄設為專案根目錄。
- 將 `node` 和 `tm`（全域安裝）或 `npm`（Git 原始碼）所在的目錄加入服務的 `PATH`。在 macOS 和 Linux 上，可用 `command -v node && command -v tm` 查詢全域安裝後的路徑。透過 nvm 等版本管理器升級 Node 後，請重新確認路徑。
- 無論以何種方式結束都要重新啟動。agent 收到 SIGTERM 和 SIGHUP 時以狀態 0 結束，所以只在失敗時重啟的策略（例如 systemd 的 `Restart=on-failure`）會讓它停下；請使用 `Restart=always` 或服務管理器中的對應設定。

在 Windows 桌面上，通常直接用小工具更合適。

如果獨立 Agent 無法常駐執行，可以改為用 cron 等排程器定時執行 `tm once`（Git 原始碼：`npm run agent:once`）。每次都會完整掃描，因此更新頻率取決於排程間隔。

## 更新 Git 原始碼

先停止 agent 或其服務：`npm ci` 會替換 `node_modules`，包括 agent 正在使用的 tokscale 執行檔。

```bash
cd ~/token-monitor
git pull
npm ci
```

然後重新啟動。如果固定的 tokscale 版本有變動，下次啟動時會自動取得。

## 解除安裝

如果這個 agent 曾經同步過標題，刪除狀態目錄前必須完成[標題同步清理](#標題同步狀態與遷移)。只刪除本機狀態檔，不會撤銷舊 Hub 上的標題。

停止並移除服務。刪除專案或狀態目錄前，請先備份 Hub 資料庫和其他所需資料。全域安裝的 CLI 可用 `npm uninstall -g token-monitor-cli` 移除，原始碼版可刪除專案目錄。如果小工具或 Hub 仍在使用狀態目錄，請保留它。npm 版 Hub 的預設資料庫位於該目錄下的 `hub/devices.sqlite`。狀態目錄位置：Linux 為 `$XDG_CONFIG_HOME/Token Monitor/`（預設 `~/.config/Token Monitor/`），macOS 為 `~/Library/Application Support/Token Monitor/`，Windows 為 `%APPDATA%\Token Monitor\`（若設定了 `TOKEN_MONITOR_SHARED_DIR` 則為該目錄）。請保留 Tokscale 目錄，小工具和 Tokscale CLI 可能仍需使用其中的自訂價格與設定。要把裝置從面板中移除，請在已連線小工具的裝置清單中刪除它。

## 疑難排解

- **裝置一直沒有出現**：檢查 `TOKEN_MONITOR_HUB_URL` 與 `TOKEN_MONITOR_SECRET`，以及本機能否連到 hub 連接埠（防火牆、區域網路或 VPN）。啟動時出現 `TOKEN_MONITOR_SECRET` 警告，表示 agent 正在不帶密鑰傳送。
- **`No such built-in module: node:sqlite`**：Node 版本低於需求。升級後重新開啟終端機，確認 `node --version` 顯示新版本。
- **請求經過代理**：把 hub 主機加入 `NO_PROXY` 與 `no_proxy`，或為 agent 取消代理環境變數。
- **兩台裝置互相覆蓋**：為每台機器設定不同的 `TOKEN_MONITOR_DEVICE_ID`。
- **總量翻倍**：有兩個採集器讀取了同一份工具資料，例如 Windows 小工具的 WSL 掃描與 WSL 內的 agent。請在其中一邊縮小 `TOKEN_MONITOR_CLIENTS`；hub 只會相加裝置總量，不會跨裝置去除重複的 session。
- **某個工具沒有用量**：執行 `tm preview`（Git 原始碼：`npm run agent:once -- --dry-run`），看摘要中是否有該工具；如果沒有，確認它在 `TOKEN_MONITOR_CLIENTS` 中（或該變數未設定），並且其資料位於目前使用者的主目錄下。
