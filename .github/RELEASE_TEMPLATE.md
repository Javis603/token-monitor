# English

## What's changed

<!-- app-update-notes:en:start -->
### Added

- **Antigravity CLI quota:** Read quota from the signed-in Antigravity CLI. (#1767)

### Changed

- **Antigravity quota source:** New installs and upgrades default to **CLI only**, which pauses quota updates for linked Google accounts. To resume them, choose **Auto** or **Linked accounts only** in Settings → AI Tool Limits → Antigravity → Connection. (#1788)

### Fixed

- **Antigravity Limits:** Empty Weekly bars are gone when no quota is reported. Updating the Hub or Cloudflare Worker also combines duplicate signed-out statuses from synced devices. (#1784)
<!-- app-update-notes:en:end -->
## Download

- **macOS Apple Silicon** — [Token-Monitor-0.103.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.103.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0-x64.dmg)
- **Windows Installer** — [Token-Monitor-Setup-0.103.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-Setup-0.103.0.exe) (recommended)
- **Windows Portable** — [Token-Monitor-0.103.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0.exe) (no install required)
- **Linux x64** — [Token-Monitor-0.103.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0.AppImage)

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

- **Antigravity CLI 额度：** 支持从已登录的 Antigravity CLI 读取额度。 （#1767）

### 变更

- **Antigravity 额度来源：** 首次安装和升级后默认「仅使用 CLI」，已关联的 Google 账号会暂停更新额度。可前往「设置 → AI 工具额度 → Antigravity → 连接方式」，选择「自动」或「仅使用已关联账号」恢复更新。 （#1788）

### 修复

- **Antigravity 额度显示：** 未取得额度时，不再显示空白的每周额度条。更新 Hub 或 Cloudflare Worker 后，多台同步设备重复报告的未登录状态也会合并。 （#1784）
<!-- app-update-notes:zh:end -->

## 下载

- **macOS Apple Silicon** — [Token-Monitor-0.103.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.103.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0-x64.dmg)
- **Windows 安装版** — [Token-Monitor-Setup-0.103.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-Setup-0.103.0.exe)（推荐）
- **Windows 便携版** — [Token-Monitor-0.103.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0.exe)（免安装）
- **Linux x64** — [Token-Monitor-0.103.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0.AppImage)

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
<summary><strong>Full Changelog:</strong> <a href="https://github.com/Javis603/token-monitor/compare/v0.102.1...v0.103.0">v0.102.1...v0.103.0</a></summary>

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

- **Antigravity CLI 額度：** 支援從已登入的 Antigravity CLI 讀取額度。 （#1767）

### 變更

- **Antigravity 額度來源：** 首次安裝及升級後預設「只用 CLI」，並暫停更新已連結 Google 帳戶的額度。要恢復更新，可到「設定 → AI 工具額度 → Antigravity → 連線方式」選擇「自動」或「只用已連結帳戶」。 （#1788）

### 修復

- **Antigravity 額度顯示：** 未取得額度時，不再顯示空白的每週額度條。更新 Hub 或 Cloudflare Worker 後，也會合併多部同步裝置重複回報的未登入狀態。 （#1784）
<!-- app-update-notes:zh-TW:end -->

## 下載

- **macOS Apple Silicon** — [Token-Monitor-0.103.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.103.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0-x64.dmg)
- **Windows 安裝版** — [Token-Monitor-Setup-0.103.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-Setup-0.103.0.exe)（推薦）
- **Windows 便攜版** — [Token-Monitor-0.103.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0.exe)（免安裝）
- **Linux x64** — [Token-Monitor-0.103.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0.AppImage)

</details>

<details>
<summary><strong>한국어</strong></summary>

## 한국어

## 업데이트 내용

<!-- app-update-notes:ko:start -->
### 추가

- **Antigravity CLI 할당량:** 로그인한 Antigravity CLI에서 할당량을 조회할 수 있습니다. (#1767)

### 변경

- **Antigravity 할당량 출처:** 새로 설치하거나 업그레이드하면 기본값이 ‘CLI만 사용’으로 설정되어 연결된 Google 계정의 할당량 갱신이 일시 중지됩니다. 갱신을 재개하려면 설정 → AI 도구 한도 → Antigravity → 연결 방식에서 ‘자동’ 또는 ‘연결된 계정만 사용’을 선택하세요. (#1788)

### 수정

- **Antigravity 할당량 표시:** 할당량을 가져오지 못했을 때 빈 주간 할당량 막대가 표시되던 문제를 수정했습니다. Hub 또는 Cloudflare Worker를 업데이트하면 여러 동기화 기기의 중복 로그아웃 상태도 하나로 표시됩니다. (#1784)
<!-- app-update-notes:ko:end -->

## 다운로드

- **macOS Apple Silicon** — [Token-Monitor-0.103.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.103.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0-x64.dmg)
- **Windows 설치 버전** — [Token-Monitor-Setup-0.103.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-Setup-0.103.0.exe) (권장)
- **Windows 포터블 버전** — [Token-Monitor-0.103.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0.exe) (설치 필요 없음)
- **Linux x64** — [Token-Monitor-0.103.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0.AppImage)

</details>

<details>
<summary><strong>日本語</strong></summary>

## 日本語

## 更新内容

<!-- app-update-notes:ja:start -->
### 追加

- **Antigravity CLI の使用量上限:** ログイン中の Antigravity CLI から使用量上限を取得できるようになりました。 (#1767)

### 変更

- **Antigravity の取得元:** 新規インストール時とアップグレード時の既定値が「CLI のみ」になり、連携済みの Google アカウントの使用量上限の更新は一時停止します。再開するには、設定 → AIツール制限 → Antigravity → 接続方法で「自動」または「連携済みアカウントのみ」を選択してください。 (#1788)

### 修正

- **Antigravity の上限表示:** 使用量上限を取得できないときに、空の週間上限バーが表示される問題を修正しました。Hub または Cloudflare Worker を更新すると、複数の同期デバイスから届く未ログイン状態も 1 件にまとまります。 (#1784)
<!-- app-update-notes:ja:end -->

## ダウンロード

- **macOS Apple Silicon** — [Token-Monitor-0.103.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.103.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0-x64.dmg)
- **Windows インストーラー** — [Token-Monitor-Setup-0.103.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-Setup-0.103.0.exe)（推奨）
- **Windows ポータブル版** — [Token-Monitor-0.103.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0.exe)（インストール不要）
- **Linux x64** — [Token-Monitor-0.103.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.103.0/Token-Monitor-0.103.0.AppImage)

</details>

</details>
