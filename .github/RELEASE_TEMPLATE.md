# English

## What's changed

<!-- app-update-notes:en:start -->
### Added

- **Redesigned Subscriptions** in the Widget and Dashboard. Manage subscriptions by service, edit them in place, and track plan changes, custom services, and the amounts paid and credited for top-ups. (#1889)
- Open local **Antigravity** conversations from Sessions to see prompts, replies, and per-response token usage when available. (#1895)
- Automatically collect **Antigravity ACP** usage from Orca profiles. (#1915)
- Read **OpenCode Go** quota from the local OpenCode Console sign-in when no Go API key is detected. (#1908)
- Use **Turkish lira (TRY)** for the display currency and for subscription prices. (#1898)

### Changed

- With **Hub sync**, update the Hub or Cloudflare Worker and the apps that edit subscriptions before saving subscription changes. With **iCloud sync**, update the Macs that edit subscriptions. (#1889)
- The app uses **Claude** as the display name for Claude Code and Claude Desktop usage. (#1930)

### Improved

- **Dashboard Trends** keeps the chart and daily ledger layout when there is no usage. (#1917)
- The **Cloudflare Worker** uses fewer writes against its daily allowance when only part of a fixed-range upload changes. (#1905)

### Fixed

- **OpenCode 2.x** uses the current Go API key after you sign in again. (#1887)
- **Codex** sign-in completes in Settings as soon as the account is saved. (#1886)
- **Live Velocity** keeps the secondary rate visible while active sessions are waiting for output, when a rate is available. (#1900)
- The Widget's **Tools** and **Models** show a single empty-state line after loading a period with no usage. (#1894)
- An offline device’s last **quota** reading stays visible and is marked Stale when another device is signed out of the provider or has it disabled. (#1926)
- **Oh My Pi** sessions show live token rates when request timing is available. (#1927)
<!-- app-update-notes:en:end -->
## Download

- **macOS Apple Silicon** — [Token-Monitor-0.109.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.109.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0-x64.dmg)
- **Windows Installer** — [Token-Monitor-Setup-0.109.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-Setup-0.109.0.exe) (recommended)
- **Windows Portable** — [Token-Monitor-0.109.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0.exe) (no install required)
- **Linux x64** — [Token-Monitor-0.109.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0.AppImage)

<details>
<summary><strong>First launch and other notes</strong></summary>

### First launch

**macOS:** the app is Developer ID-signed and notarized by Apple. Open the `.dmg`, then drag Token Monitor to Applications.

**Windows:** both executables are signed ([how to verify](https://github.com/Javis603/token-monitor/blob/main/docs/code-signing.md#verify-a-download)).

**Linux:** mark the AppImage executable, then run it:

```bash
chmod +x Token-Monitor-*.AppImage
./Token-Monitor-*.AppImage
```

### Other notes

Other platforms are not pre-built — run from source per the [README](https://github.com/Javis603/token-monitor#readme). The macOS `.zip` is the same app repackaged; ignore it unless you specifically need it.

### tokscale dependency

Tokscale is bundled with this app and updated through Token Monitor releases. See **Settings → General → Advanced → Tokscale** for the version and fork build identifier. Tokscale is MIT, open-source: https://github.com/junhoyeo/tokscale

</details>

---

# 中文

## 更新内容

<!-- app-update-notes:zh:start -->
### 新增

- 主窗口和仪表板采用**全新设计的订阅界面**，可按服务管理订阅、直接编辑，并记录方案变更、自定义服务以及充值的实付金额与到账额度。 （#1889）
- 从会话列表打开本地 **Antigravity** 对话，查看提示词、回复，以及可取得的逐条回复 Token 用量。 （#1895）
- 自动采集 Orca 配置中的 **Antigravity ACP** 用量。 （#1915）
- 未检测到 Go API 密钥时，通过本机已登录的 OpenCode Console 账户读取 **OpenCode Go** 额度。 （#1908）
- 显示货币和订阅价格支持**土耳其里拉（TRY）**。 （#1898）

### 变更

- 使用 **Hub 同步**时，请更新 Hub 或 Cloudflare Worker，以及用于编辑订阅的客户端，再保存订阅变更。使用 **iCloud 同步**时，请更新用于编辑订阅的 Mac。 （#1889）
- 应用统一以 **Claude** 显示 Claude Code 和 Claude Desktop 的用量。 （#1930）

### 改进

- 没有用量时，**仪表板趋势**仍保留图表和每日明细的布局。 （#1917）
- 固定时段的上传只有部分内容变更时，**Cloudflare Worker** 会减少写入，节省每日写入额度。 （#1905）

### 修复

- 重新登录后，**OpenCode 2.x** 会使用当前的 Go API 密钥。 （#1887）
- **Codex** 账户保存后，设置界面会立即完成登录流程。 （#1886）
- 会话等待输出时，**实时速率**会继续显示可用的次要速率读数。 （#1900）
- 时段加载完成且没有用量时，主窗口的**工具**和**模型**各显示一行提示。 （#1894）
- 其他设备未登录或禁用同一服务时，离线设备上次读取的**额度**仍会显示，并标为“数据过期”。 （#1926）
- **Oh My Pi** 会话有请求耗时记录时，会显示实时 Token 速率。 （#1927）
<!-- app-update-notes:zh:end -->

## 下载

- **macOS Apple Silicon** — [Token-Monitor-0.109.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.109.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0-x64.dmg)
- **Windows 安装版** — [Token-Monitor-Setup-0.109.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-Setup-0.109.0.exe)（推荐）
- **Windows 便携版** — [Token-Monitor-0.109.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0.exe)（免安装）
- **Linux x64** — [Token-Monitor-0.109.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0.AppImage)

<details>
<summary><strong>首次启动与其他说明</strong></summary>

### 首次启动

**macOS：** 应用已使用 Developer ID 签名并通过 Apple 公证。打开 `.dmg`，然后把 Token Monitor 拖到 Applications。

**Windows：** 两个可执行文件均已签名（[查看验证方法](https://github.com/Javis603/token-monitor/blob/main/docs/code-signing.md#verify-a-download)）。

**Linux：** 先给 AppImage 执行权限，然后运行：

```bash
chmod +x Token-Monitor-*.AppImage
./Token-Monitor-*.AppImage
```

### 其他说明

其他平台暂不提供预构建版本，请参考 [README](https://github.com/Javis603/token-monitor#readme) 从源码运行。macOS 的 `.zip` 只是同一个 app 的重新打包版本，除非你明确需要，否则可以忽略。

### tokscale 依赖

Tokscale 已随应用内置，并通过 Token Monitor 发布版本更新。你可以在 **设置 → 常规 → 高级 → Tokscale** 查看版本和 fork 构建标识。Tokscale 是 MIT 开源项目：https://github.com/junhoyeo/tokscale

</details>

---

<details>
<summary><strong>Full Changelog:</strong> <a href="https://github.com/Javis603/token-monitor/compare/v0.108.0...v0.109.0">v0.108.0...v0.109.0</a></summary>

<!-- github-generated-release-notes -->

</details>

<details>
<summary>繁體中文 · 한국어 · 日本語</summary>

<details>
<summary><strong>繁體中文</strong></summary>

## 繁體中文

## 更新內容

<!-- app-update-notes:zh-TW:start -->
### 新增

- 主視窗與儀表板採用**全新設計的訂閱介面**，可按服務管理訂閱、直接編輯，並記錄方案變更、自訂服務及儲值的實付金額與到帳額度。 （#1889）
- 從會話清單開啟本機 **Antigravity** 對話，查看提示詞、回覆，以及可取得的逐則回覆 Token 用量。 （#1895）
- 自動收集 Orca 設定檔中的 **Antigravity ACP** 用量。 （#1915）
- 未偵測到 Go API 金鑰時，可透過本機已登入的 OpenCode Console 帳號讀取 **OpenCode Go** 額度。 （#1908）
- 顯示貨幣與訂閱價格支援**土耳其里拉（TRY）**。 （#1898）

### 變更

- 使用 **Hub 同步**時，請更新 Hub 或 Cloudflare Worker，以及用來編輯訂閱的應用程式，再儲存訂閱變更。使用 **iCloud 同步**時，請更新用來編輯訂閱的 Mac。 （#1889）
- 應用程式統一以 **Claude** 顯示 Claude Code 和 Claude Desktop 的用量。 （#1930）

### 改進

- 沒有用量時，**儀表板趨勢**仍保留圖表及每日明細的版面。 （#1917）
- 固定時段的上傳只有部分內容變更時，**Cloudflare Worker** 會減少寫入，節省每日寫入額度。 （#1905）

### 修復

- 重新登入後，**OpenCode 2.x** 會使用目前的 Go API 金鑰。 （#1887）
- **Codex** 帳號儲存後，設定畫面會立即完成登入流程。 （#1886）
- 會話等待輸出時，**即時速度**會繼續顯示可用的次要速率讀數。 （#1900）
- 時段載入完成且沒有用量時，主視窗的**工具**和**模型**各顯示一行提示。 （#1894）
- 其他裝置未登入或停用同一服務時，離線裝置上次讀取的**額度**仍會顯示，並標為「資料過期」。 （#1926）
- **Oh My Pi** 會話有請求耗時紀錄時，會顯示即時 Token 速率。 （#1927）
<!-- app-update-notes:zh-TW:end -->

## 下載

- **macOS Apple Silicon** — [Token-Monitor-0.109.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.109.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0-x64.dmg)
- **Windows 安裝版** — [Token-Monitor-Setup-0.109.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-Setup-0.109.0.exe)（推薦）
- **Windows 便攜版** — [Token-Monitor-0.109.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0.exe)（免安裝）
- **Linux x64** — [Token-Monitor-0.109.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0.AppImage)

</details>

<details>
<summary><strong>한국어</strong></summary>

## 한국어

## 업데이트 내용

<!-- app-update-notes:ko:start -->
### 추가

- 위젯과 대시보드의 **구독 화면을 새롭게 디자인했습니다**. 서비스별로 구독을 관리하고 바로 편집할 수 있으며, 요금제 변경 이력과 맞춤 서비스, 충전 시 결제 금액과 적립액도 기록할 수 있습니다. (#1889)
- 세션 목록에서 로컬 **Antigravity** 대화를 열어 프롬프트와 응답, 확인 가능한 응답별 토큰 사용량을 볼 수 있습니다. (#1895)
- Orca 프로필의 **Antigravity ACP** 사용량을 자동으로 수집합니다. (#1915)
- Go API 키가 감지되지 않으면 이 기기에 로그인된 OpenCode Console 계정에서 **OpenCode Go** 한도를 불러옵니다. (#1908)
- 표시 통화와 구독 결제 통화에 **튀르키예 리라(TRY)**를 사용할 수 있습니다. (#1898)

### 변경

- 구독 변경 사항을 저장하려면 **Hub 동기화**에 사용하는 Hub 또는 Cloudflare Worker와 구독을 편집하는 앱을 업데이트하세요. **iCloud 동기화**를 사용하는 경우 구독을 편집하는 Mac의 앱을 업데이트하세요. (#1889)
- 앱에서 Claude Code와 Claude Desktop의 사용량을 모두 **Claude**라는 이름으로 표시합니다. (#1930)

### 개선

- 사용량이 없어도 **대시보드의 추이** 화면은 차트와 일별 내역의 레이아웃을 유지합니다. (#1917)
- 고정 기간 업로드에서 일부만 바뀌면 **Cloudflare Worker**의 일일 한도에 반영되는 쓰기 횟수가 줄어듭니다. (#1905)

### 수정

- 다시 로그인하면 **OpenCode 2.x**에서 현재 Go API 키를 사용합니다. (#1887)
- **Codex** 계정이 저장되는 즉시 설정 화면에서 로그인이 완료됩니다. (#1886)
- 세션이 출력을 기다리는 동안에도 **실시간 속도**에 사용 가능한 보조 속도가 표시됩니다. (#1900)
- 사용량이 없는 기간의 로딩이 끝나면 위젯의 **도구**와 **모델**에 안내 문구를 한 줄씩 표시합니다. (#1894)
- 다른 기기에서 같은 서비스에 로그인하지 않았거나 서비스를 꺼도, 오프라인 기기의 마지막 **한도** 값은 ‘오래된 데이터’로 표시됩니다. (#1926)
- 요청 소요 시간이 기록된 **Oh My Pi** 세션에 실시간 토큰 속도를 표시합니다. (#1927)
<!-- app-update-notes:ko:end -->

## 다운로드

- **macOS Apple Silicon** — [Token-Monitor-0.109.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.109.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0-x64.dmg)
- **Windows 설치 버전** — [Token-Monitor-Setup-0.109.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-Setup-0.109.0.exe) (권장)
- **Windows 포터블 버전** — [Token-Monitor-0.109.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0.exe) (설치 필요 없음)
- **Linux x64** — [Token-Monitor-0.109.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0.AppImage)

</details>

<details>
<summary><strong>日本語</strong></summary>

## 日本語

## 更新内容

<!-- app-update-notes:ja:start -->
### 追加

- ウィジェットとダッシュボードの**サブスクリプション画面を一新しました**。サービスごとに管理してその場で編集し、プランの変更履歴、カスタムサービス、チャージの支払額と付与額を記録できます。 (#1889)
- セッション一覧からローカルの **Antigravity** の会話を開き、プロンプト、応答、取得できる応答ごとのトークン使用量を確認できます。 (#1895)
- Orca のプロファイルから **Antigravity ACP** の使用量を自動で収集します。 (#1915)
- Go API キーが検出されない場合、この端末でログイン済みの OpenCode Console アカウントから **OpenCode Go** の利用枠を取得します。 (#1908)
- 表示通貨とサブスクリプションの料金に**トルコリラ（TRY）**を指定できます。 (#1898)

### 変更

- **Hub 同期** でサブスクリプションの変更を保存するには、Hub または Cloudflare Worker と、編集に使うアプリを更新してください。**iCloud 同期**では、編集に使う Mac のアプリを更新してください。 (#1889)
- アプリでは Claude Code と Claude Desktop の使用量を、いずれも **Claude** の名前で表示します。 (#1930)

### 改善

- 使用量がない場合も、**ダッシュボードのトレンド**ではグラフと日別明細のレイアウトを維持します。 (#1917)
- 固定期間のアップロードで一部だけが変わった場合、**Cloudflare Worker** の日次上限にカウントされる書き込み回数が減ります。 (#1905)

### 修正

- 再ログイン後、**OpenCode 2.x** で現在の Go API キーが使われます。 (#1887)
- **Codex** のアカウントが保存されると、設定画面でログインがすぐに完了します。 (#1886)
- セッションが出力を待っている間も、取得できる場合は**ライブ速度**に補助レートが表示されます。 (#1900)
- 使用量のない期間の読み込みが終わると、ウィジェットの**ツール**と**モデル**に案内を1行ずつ表示します。 (#1894)
- 別の端末で同じサービスにログインしていないか無効にしている場合も、オフライン端末の最後の**利用枠**に「データが古い」と表示します。 (#1926)
- リクエストの所要時間が記録された **Oh My Pi** セッションに、リアルタイムのトークン速度を表示します。 (#1927)
<!-- app-update-notes:ja:end -->

## ダウンロード

- **macOS Apple Silicon** — [Token-Monitor-0.109.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.109.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0-x64.dmg)
- **Windows インストーラー** — [Token-Monitor-Setup-0.109.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-Setup-0.109.0.exe)（推奨）
- **Windows ポータブル版** — [Token-Monitor-0.109.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0.exe)（インストール不要）
- **Linux x64** — [Token-Monitor-0.109.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.109.0/Token-Monitor-0.109.0.AppImage)

</details>

</details>
