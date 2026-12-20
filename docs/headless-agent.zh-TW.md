<p align="right">
   <a href="./headless-agent.md">EN</a> | <a href="./headless-agent.zh-CN.md">简</a> | <strong>繁</strong>
</p>

# Headless Agent

Headless agent 可以獨立於桌面小工具執行採集。它掃描本機上的 AI 工具，把用量摘要傳送到 hub，讓這台機器在所有已連線的小工具裡顯示為一台裝置。

使用 `npm install -g token-monitor-cli` 安裝 CLI。執行 `tm setup` 選擇 **Agent**、**Hub** 或 **Agent + Hub**，再執行 `tm` 啟動已儲存的角色。合併模式會將用量同步到本機 Hub。按 Tab 切換儀表板，按 q 同時停止兩者。

用 `tm settings` 修改設定，選擇 **Save changes** 後重新啟動。角色、指令及更新方式見 [CLI 指南](cli-npm.md)。請妥善保管 `cli-config.json`，其中會以明文儲存 Hub 密鑰。

原始碼版使用 `npm run tm`、`npm run tm -- setup` 或 `npm run tm -- settings`，會讀取根目錄的 `.env`，Hub 預設使用 `data/devices.sqlite`。npm 安裝版不讀取工作目錄的 `.env`。原始碼版可用 `npm run hub` 單獨啟動 Hub（加上 `-- --plain` 可輸出純文字日誌）。

### 從 Git 版本切換到 npm 版

先停止舊程序。Agent 請沿用原本的作業系統使用者、Hub 網址、裝置 ID 與狀態目錄（含自訂的 `TOKEN_MONITOR_SHARED_DIR`），再將原本的環境設定傳給 npm 版，或重新執行 `tm setup`。

#### 沿用 Hub 資料檔

首次啟動前請先備份資料庫，並沿用原本的 Hub 標題同步設定。關閉標題同步啟動 Hub 會清除已儲存的標題。使用 **Agent + Hub** 時，請另外保留本機 Agent 的標題分享設定。如果兩者不同，請勿設定 `TOKEN_MONITOR_SYNC_SESSION_TITLES`。

在 `tm setup` 選擇 **Hub** 或 **Agent + Hub** 後，開啟 `tm settings` 並將 **Hub database** 設為原 SQLite 檔案的絕對路徑後儲存。若使用舊版 JSON 資料檔，請在啟動環境將 `TOKEN_MONITOR_DATA_FILE` 設為原 `.json` 檔案的絕對路徑。只啟動一次獨立 Hub 時，可用 `tm hub --dataFile "/absolute/path/to/devices.sqlite"`。

沿用原本的連接埠、監聽位址和密鑰，包括所有[啟動覆寫設定](configuration.md#headless-agent--hub-env)。**This machine only** 監聽 `127.0.0.1`，密鑰選填。修改連接埠時預設會保留已儲存的密鑰。**Other devices** 監聽所有 IPv4 介面，密鑰必填。若獨立 Hub 綁定至特定介面，請保留原本的 `TOKEN_MONITOR_HOST` 設定。

## 什麼時候需要

- 伺服器、SSH 主機等會用 AI 工具、但不執行桌面小工具的機器。
- 在 WSL 內採集 Windows 小工具無法可靠讀取的 SQLite 工具。請依照 [WSL SQLite 用量設定指南](wsl-sqlite-setup.zh-TW.md)操作，它在本指南之上補充了 WSL 專屬步驟。

已經執行小工具的機器不需要 agent：開啟多裝置同步後，小工具會自動回報本機用量。iCloud Drive 同步僅供小工具使用，不接受 agent。

**同一用戶環境一次只能執行一個採集器。** 啟動 Agent 前請完全退出桌面小工具。要改用小工具，請先停止 Agent 服務及排程。`once`、`preview` 和 `--dry-run` 都會啟動掃描，亦受此限制。`setup`、`doctor` 和獨立 Hub 可以同時執行。沿用同一資料目錄即可保留歷史資料。舊版無法保證互斥，請先停止舊版並更新兩端。

### 透過 SSH 連接桌面小工具

若在遠端伺服器上使用 AI 工具，可在該處採集用量，再透過手動建立的 SSH 通道連接桌面小工具。請使用可信任的桌面電腦和伺服器。小工具也會上傳桌面端的用量。

1. 在伺服器上停止現有採集器，以執行 AI 工具的使用者身分執行 `tm setup`。選擇 **Agent + Hub** → **This machine only**，使用連接埠 `17321` 並設定共享密鑰。分別選擇是否允許 Hub 接收標題及是否由本機 Agent 分享標題，兩者預設關閉。確認儲存。
2. 若要採用已儲存的設定，請從啟動環境和原始碼目錄的 `.env` 移除 `TOKEN_MONITOR_HOST`、`TOKEN_MONITOR_PORT`、`TOKEN_MONITOR_SECRET` 和 `TOKEN_MONITOR_SYNC_SESSION_TITLES`。覆寫監聽位址可能讓 Hub 對網路開放，空密鑰會停用驗證，標題覆寫會同時控制兩個開關。啟動 `tm`，確認 Hub 只監聽 `127.0.0.1:17321`，並在伺服器上[確認 Hub 驗證](#確認-hub-驗證)。
3. 在桌面電腦上把 `dev-host` 換成你的 SSH 目的地，執行並保持下列指令運作：

   ```sh
   ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:17322:127.0.0.1:17321 dev-host
   ```

4. 確認 SSH 正在監聽桌面連接埠後，在小工具開啟 **設定 → 多裝置同步 → 連接到 Hub**。如果已設定其他 Hub，從 Hub 選單選擇 **新增 Hub…**。在 **Hub URL** 輸入 `http://127.0.0.1:17322`，在 **密鑰** 輸入共享密鑰，再選擇 **儲存**。

#### 暫停與恢復 SSH 通道

關閉 SSH 或停止 Hub 前，請選擇 **結束 Token Monitor** 並停止其他透過通道連線的用戶端。在 macOS 上只關閉視窗仍會繼續同步。如果 SSH 或 Hub 意外停止，請立即停止用戶端並關閉仍在運作的轉送。兩端一旦有連接埠空出來，其他程序可能接手並收到密鑰與用量資料。若可能外洩，請[更換密鑰](#更換-hub-密鑰)。恢復同步前，先確認 Hub，再重新建立轉送。

#### 確認 Hub 驗證

在伺服器上（Worker 則用已部署的 HTTPS 網址）確認連到正確的 Hub。向 `GET /api/sync/content` 送出請求，不帶憑證應回傳 `401`，透過[驗證標頭](API.md#authentication)提供目前密鑰應回傳 `200`。更換後若仍有舊密鑰，也應確認用它會得到 `401`。若驗證失敗，請保持用戶端中斷連線，並先停止或修正 Hub 再重試。[`ExitOnForwardFailure`](https://man.openbsd.org/ssh_config#ExitOnForwardFailure) 只檢查 SSH 轉送能否建立。Hub 停止後 SSH 仍可能連線。

## 前置需求

- Node.js 22.22.0 或更新版本及 npm。只有從原始碼安裝才需要 Git。
- 一個 agent 連得到的 Hub，可用小工具內建 Hub、Node Hub 或 Cloudflare Worker（見[多裝置同步](../README.zh-TW.md#多裝置同步)）。準備好 Hub URL，若有設定共享密鑰，也請一併準備。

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

### 更換 Hub 密鑰

懷疑密鑰外洩時，請[停止透過 SSH 通道連線的用戶端](#暫停與恢復-ssh-通道)，並立即更換密鑰。若是計畫性更換，請趁舊密鑰仍有效，在各已連線小工具的 **額外同步** 關閉 **會話標題** 並等候移除，[完成 Agent 標題清理](#標題同步狀態與遷移)，再[暫停透過 SSH 通道連線的用戶端](#暫停與恢復-ssh-通道)，然後才停止 Hub。

- **CLI Hub** · 停止 Hub，在 `tm settings` 編輯 **Hub connection** 並選擇 **Save changes**。若 **This machine only** 已有密鑰，選擇 **Replace saved secret**。更新或取消設定 `--secret`、`TOKEN_MONITOR_SECRET` 等啟動覆寫。若只用環境變數設定密鑰，請在啟動環境設定新的非空密鑰。使用更新後的設定重新啟動 Hub。
- **小工具 Hub** · 在主機的 **設定 → 多裝置同步** 下，選擇 **共享密鑰** 旁的 **重新產生**。
- **Cloudflare Worker** · 參照 [Worker 部署指南](../worker/README.md#deploy)更新已部署的 Worker 密鑰。使用原本的帳戶和環境，並[確認流量已切換到新版](https://developers.cloudflare.com/workers/configuration/secrets/#secrets-on-deployed-workers)。

重新連線前先在 Hub 端[確認 Hub 驗證](#確認-hub-驗證)，如有使用 SSH，再重新建立轉送後更新用戶端。先停止獨立 Agent 並確認實際 Hub 網址（包括啟動覆寫）。若設定了 `--secret` 或 `TOKEN_MONITOR_SECRET`，請更新或取消該覆寫。若 Hub 網址覆寫與已儲存網址不同，請在啟動環境更新密鑰，而不是在 `tm settings` 中修改。否則，輸入新密鑰前請先確認 **Hub connection** 中顯示的 URL 與目標 Hub 一致，再選擇 **Save changes**。用同一啟動設定執行 `tm doctor`。在小工具選取受影響的 Hub，選擇 **更改連線**，確認 **Hub URL**，輸入新 **密鑰** 後選擇 **儲存**。更換小工具的密鑰會清除 **額外同步** 的選項。重新連線後請確認這些選項，並等候待處理的標題移除完成，再重新開啟標題同步。

### 標題同步狀態與遷移

標題同步預設關閉，需要 Hub 允許及 Agent 同意。小工具的標題顯示設定獨立。撤銷及舊版 Agent 的清理方式見[標題同步 API](API.md#put-apisynctitlesdeviceid)。

- **Agent + Hub** · [暫停透過 SSH 通道連線的用戶端](#暫停與恢復-ssh-通道)。停止 `tm`，在 `tm settings` 關閉本機 Agent 的 **Share session titles**。若要保留其他裝置的標題，請維持 **Allow title sync** 開啟。選擇 **Save changes**，移除 `TOKEN_MONITOR_SYNC_SESSION_TITLES` 的覆寫設定，再重新啟動已儲存的角色。
- **獨立 Agent** · 停止 Agent 或其服務，沿用原本的 Hub 網址、密鑰、裝置 ID 和狀態目錄，執行 `tm once --sync-session-titles=false`（原始碼版：`npm run agent:once -- --sync-session-titles=false`）。這會一併上傳不含標題的用量。若要略過上傳，可刪除 Hub 上的舊裝置並保持原 Agent 停止。刪除裝置也會清除該裝置的用量紀錄。

請保留原本的狀態目錄，直到 Hub 確認移除。待處理的請求可能仍需要舊密鑰，並會阻止相同 Hub 網址及裝置 ID 分享標題。若更換密鑰後仍待清理，請保持該裝置的標題分享關閉。撤銷無法移除匯出的副本或備份。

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

- **找不到裝置** · 使用 Agent 的啟動設定執行 `tm doctor`（原始碼版：`npm run agent -- doctor`）。確認實際 Hub 網址、憑證、網路連線與[代理設定](configuration.md#headless-agent--hub-env)。
- **找不到 SQLite 模組** · 確認終端機或服務採用 Node.js 22.22.0 或更新版本。
- **總量不符** · 每台機器使用不同的裝置 ID，避免重複採集，包括 Windows 與 WSL。Hub 會加總各裝置的用量。
- **工具缺少用量** · 檢查 `tm preview` 的輸出、已選擇的工具和擁有該工具資料的使用者。
