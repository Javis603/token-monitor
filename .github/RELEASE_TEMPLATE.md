# English

## What's changed

<!-- app-update-notes:en:start -->
### Added

- **Antigravity CLI plan label:** Choose **Edit plan label** in the CLI row’s menu under Settings → AI Tool Limits → Antigravity. To keep account names and order syncing across devices, update the Hub or Worker and every connected desktop before saving a label. (#1800)
- **Devin usage:** Collects token counts from newer Devin CLI session logs and from Devin Desktop agents that record tokens locally in per-session databases. (#1794)

### Changed

- **Antigravity model names:** Usage and History group Gemini 4 sessions under their model names. (#1794)

### Fixed

- **Antigravity CLI quota:** Allows up to 20 seconds for slower responses and uses the dedicated quota command on CLI 1.5.22 and later. (#1799)
- **WorkBuddy browser sign-in:** Fixes a failure to open the login page when WorkBuddy CN returns its own domain. (#1791)
- **Mistral Vibe reasoning tokens:** Includes reasoning tokens in usage totals. (#1794)
- **Mistral Vibe daily History:** Keeps Vibe 3.x tokens out of daily totals until their date is known, preventing late updates from shifting or double-counting usage. (#1794)
<!-- app-update-notes:en:end -->
## Download

- **macOS Apple Silicon** — [Token-Monitor-0.104.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.104.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0-x64.dmg)
- **Windows Installer** — [Token-Monitor-Setup-0.104.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-Setup-0.104.0.exe) (recommended)
- **Windows Portable** — [Token-Monitor-0.104.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0.exe) (no install required)
- **Linux x64** — [Token-Monitor-0.104.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0.AppImage)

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

- **Antigravity CLI 套餐名称：** 前往「设置 → AI 工具额度 → Antigravity」，在 CLI 条目的菜单中选择「编辑套餐名称」。如需跨设备同步，请先更新 Hub 或 Worker 及所有已连接的桌面端，再保存名称，以免账号名称和排序停止同步。 （#1800）
- **Devin 用量：** 支持读取新版 Devin CLI 会话日志中的 Tokens，以及 Devin Desktop 中会在本地会话数据库记录 Tokens 的代理用量。 （#1794）

### 变更

- **Antigravity 模型名称：** 用量和历史记录按 Gemini 4 的模型名称归类。 （#1794）

### 修复

- **Antigravity CLI 额度：** 额度查询最多等待 20 秒，减少响应较慢时的超时。CLI 1.5.22 及以上版本改用专用额度命令。 （#1799）
- **WorkBuddy 浏览器登录：** 修复 WorkBuddy CN 返回自有域名时无法打开登录页面的问题。 （#1791）
- **Mistral Vibe 推理用量：** 将推理 Tokens 纳入用量统计。 （#1794）
- **Mistral Vibe 每日历史：** Vibe 3.x 用量在日期确定后才计入对应日期，避免后续更新挪动或重复计算已记录的用量。 （#1794）
<!-- app-update-notes:zh:end -->

## 下载

- **macOS Apple Silicon** — [Token-Monitor-0.104.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.104.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0-x64.dmg)
- **Windows 安装版** — [Token-Monitor-Setup-0.104.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-Setup-0.104.0.exe)（推荐）
- **Windows 便携版** — [Token-Monitor-0.104.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0.exe)（免安装）
- **Linux x64** — [Token-Monitor-0.104.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0.AppImage)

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
<summary><strong>Full Changelog:</strong> <a href="https://github.com/Javis603/token-monitor/compare/v0.103.0...v0.104.0">v0.103.0...v0.104.0</a></summary>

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

- **Antigravity CLI 方案名稱：** 到「設定 → AI 工具額度 → Antigravity」，在 CLI 項目的選單選擇「編輯方案名稱」。若有跨裝置同步，請先更新 Hub 或 Worker 及所有已連線的桌面端，再儲存名稱，以免帳號名稱及排序中斷同步。 （#1800）
- **Devin 用量：** 支援讀取新版 Devin CLI 工作階段記錄，以及 Devin Desktop 代理程式儲存在本機工作階段資料庫的 Token 用量。 （#1794）

### 變更

- **Antigravity 模型名稱：** 用量及歷史記錄按 Gemini 4 的模型名稱歸類。 （#1794）

### 修復

- **Antigravity CLI 額度：** 查詢最多等候 20 秒，減少回應較慢時的逾時。CLI 1.5.22 或更新版本改用專用額度指令。 （#1799）
- **WorkBuddy 瀏覽器登入：** 修復 WorkBuddy CN 傳回自家網域時無法開啟登入頁面的問題。 （#1791）
- **Mistral Vibe 推理用量：** 將推理 Token 納入用量統計。 （#1794）
- **Mistral Vibe 每日歷史：** Vibe 3.x 用量在確認日期後才計入每日統計，避免後續更新改動已記錄用量的日期或重複計算。 （#1794）
<!-- app-update-notes:zh-TW:end -->

## 下載

- **macOS Apple Silicon** — [Token-Monitor-0.104.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.104.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0-x64.dmg)
- **Windows 安裝版** — [Token-Monitor-Setup-0.104.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-Setup-0.104.0.exe)（推薦）
- **Windows 便攜版** — [Token-Monitor-0.104.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0.exe)（免安裝）
- **Linux x64** — [Token-Monitor-0.104.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0.AppImage)

</details>

<details>
<summary><strong>한국어</strong></summary>

## 한국어

## 업데이트 내용

<!-- app-update-notes:ko:start -->
### 추가

- **Antigravity CLI 요금제 이름:** 설정 → AI 도구 한도 → Antigravity에서 CLI 항목의 메뉴를 열고 ‘요금제 이름 편집’을 선택하세요. 기기 간 계정 이름과 순서 동기화를 유지하려면 이름을 저장하기 전에 Hub 또는 Worker와 연결된 데스크톱 앱을 모두 업데이트하세요. (#1800)
- **Devin 사용량:** 최신 Devin CLI의 세션 로그와 Devin Desktop 에이전트가 로컬 세션 데이터베이스에 기록한 토큰 사용량을 읽습니다. (#1794)

### 변경

- **Antigravity 모델 이름:** 사용량과 기록에서 Gemini 4 세션을 모델 이름별로 묶습니다. (#1794)

### 수정

- **Antigravity CLI 할당량:** 응답이 느릴 때 최대 20초까지 기다립니다. CLI 1.5.22 이상에서는 할당량 전용 명령을 사용합니다. (#1799)
- **WorkBuddy 브라우저 로그인:** WorkBuddy CN에서 자체 도메인을 반환할 때 로그인 화면이 열리지 않던 문제를 수정했습니다. (#1791)
- **Mistral Vibe 추론 토큰:** 사용량 합계에 추론 토큰을 포함합니다. (#1794)
- **Mistral Vibe 일별 기록:** Vibe 3.x 사용량은 날짜가 확인된 뒤 일별 집계에 반영합니다. 뒤늦게 들어온 기록으로 사용량이 다른 날로 옮겨지거나 중복 집계되는 문제를 방지합니다. (#1794)
<!-- app-update-notes:ko:end -->

## 다운로드

- **macOS Apple Silicon** — [Token-Monitor-0.104.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.104.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0-x64.dmg)
- **Windows 설치 버전** — [Token-Monitor-Setup-0.104.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-Setup-0.104.0.exe) (권장)
- **Windows 포터블 버전** — [Token-Monitor-0.104.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0.exe) (설치 필요 없음)
- **Linux x64** — [Token-Monitor-0.104.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0.AppImage)

</details>

<details>
<summary><strong>日本語</strong></summary>

## 日本語

## 更新内容

<!-- app-update-notes:ja:start -->
### 追加

- **Antigravity CLI のプラン名:** 設定 → AIツール制限 → Antigravity で CLI の行のメニューを開き、「プラン名を編集」を選びます。端末間でアカウント名と表示順の同期を続けるには、プラン名を保存する前に Hub または Worker と接続先のデスクトップアプリをすべて更新してください。 (#1800)
- **Devin の使用量:** 新しい Devin CLI のセッションログと、Devin Desktop のエージェントがローカルのセッションデータベースに保存したトークン使用量を読み取ります。 (#1794)

### 変更

- **Antigravity のモデル名:** 使用量と履歴で Gemini 4 のセッションをモデル名ごとに集計します。 (#1794)

### 修正

- **Antigravity CLI の使用量上限:** 応答が遅い場合は最大 20 秒待ちます。CLI 1.5.22 以降では上限の取得に専用コマンドを使います。 (#1799)
- **WorkBuddy のブラウザーログイン:** WorkBuddy CN が独自のドメインを返したときに、ログイン画面が開かない問題を修正しました。 (#1791)
- **Mistral Vibe の推論トークン:** 推論トークンを使用量の合計に含めます。 (#1794)
- **Mistral Vibe の日別履歴:** Vibe 3.x の使用量は日付が確定してから日別集計に反映します。後から記録が追加されたときに、集計済みの使用量が別の日に移ったり二重に計上されたりする問題を防ぎます。 (#1794)
<!-- app-update-notes:ja:end -->

## ダウンロード

- **macOS Apple Silicon** — [Token-Monitor-0.104.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.104.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0-x64.dmg)
- **Windows インストーラー** — [Token-Monitor-Setup-0.104.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-Setup-0.104.0.exe)（推奨）
- **Windows ポータブル版** — [Token-Monitor-0.104.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0.exe)（インストール不要）
- **Linux x64** — [Token-Monitor-0.104.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.104.0/Token-Monitor-0.104.0.AppImage)

</details>

</details>
