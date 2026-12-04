# English

## What's changed

<!-- app-update-notes:en:start -->
### Added

- **Edge Dock quota history:** See an account’s quota trend and 14 days of daily usage below its quota bars. Go to Settings → Window → Edge Dock → Items & indicators → Quota history to choose **On hover** (default), **On click**, or **Off**. (#1810)

### Improved

- **macOS background performance:** Reduces idle processing when the Edge Dock is hidden or the Notch is collapsed. (#1819)
- **Antigravity usage collection:** Reduces unnecessary background refreshes and disk writes. (#1820)

### Fixed

- **Notch on macOS:** Keeps the panel in place when switching Spaces. (#1827)
- **MiniMax (International):** Restores service status in the Status view. (#1822)
- **Limits at startup:** Shows loading placeholders while waiting for the first data, replacing the temporary “Unavailable” message. (#1829)
- **Startup appearance:** The Widget and Dashboard use the system’s light or dark colors until saved appearance settings load. (#1831)
<!-- app-update-notes:en:end -->
## Download

- **macOS Apple Silicon** — [Token-Monitor-0.105.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.105.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0-x64.dmg)
- **Windows Installer** — [Token-Monitor-Setup-0.105.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-Setup-0.105.0.exe) (recommended)
- **Windows Portable** — [Token-Monitor-0.105.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0.exe) (no install required)
- **Linux x64** — [Token-Monitor-0.105.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0.AppImage)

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

- **侧边栏额度历史：** 在账号的额度条下方展开趋势和近 14 天的每日用量。前往「设置 → 窗口 → 侧边栏 → 项目与状态 → 额度历史」，可选择「鼠标悬停」（默认）、「点击打开」或「关闭」。 （#1810）

### 改进

- **macOS 后台性能：** 侧边栏隐藏或刘海面板收起时，减少空闲状态下的资源占用。 （#1819）
- **Antigravity 用量采集：** 减少不必要的后台刷新和磁盘写入。 （#1820）

### 修复

- **macOS 刘海面板：** 切换桌面空间时保持在原位。 （#1827）
- **MiniMax (International)：** 恢复「状态」页面上的服务状态显示。 （#1822）
- **启动时的额度显示：** 等待首批数据时显示加载占位，避免短暂显示「暂不可用」。 （#1829）
- **启动外观：** 主窗口和仪表板在读取已保存的外观设置前，先使用系统的浅色或深色配色。 （#1831）
<!-- app-update-notes:zh:end -->

## 下载

- **macOS Apple Silicon** — [Token-Monitor-0.105.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.105.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0-x64.dmg)
- **Windows 安装版** — [Token-Monitor-Setup-0.105.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-Setup-0.105.0.exe)（推荐）
- **Windows 便携版** — [Token-Monitor-0.105.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0.exe)（免安装）
- **Linux x64** — [Token-Monitor-0.105.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0.AppImage)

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
<summary><strong>Full Changelog:</strong> <a href="https://github.com/Javis603/token-monitor/compare/v0.104.0...v0.105.0">v0.104.0...v0.105.0</a></summary>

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

- **側邊欄額度歷史：** 可在帳號的額度條下方展開趨勢及最近 14 天的每日用量。到「設定 → 視窗 → 側邊欄 → 項目與狀態 → 額度歷史」，可選擇「滑鼠懸停」（預設）、「點擊開啟」或「關閉」。 （#1810）

### 改進

- **macOS 背景效能：** 側邊欄隱藏或瀏海面板收合時，減少閒置時的資源用量。 （#1819）
- **Antigravity 用量收集：** 減少不必要的背景更新與磁碟寫入。 （#1820）

### 修復

- **macOS 瀏海面板：** 切換桌面空間時維持在原位。 （#1827）
- **MiniMax (International)：** 恢復「狀態」頁面的服務狀態顯示。 （#1822）
- **啟動時的額度顯示：** 等候首批資料時顯示載入中的佔位畫面，避免短暫顯示「暫不可用」。 （#1829）
- **啟動外觀：** 主視窗與儀表板在載入已儲存的外觀設定前，先套用系統的淺色或深色配色。 （#1831）
<!-- app-update-notes:zh-TW:end -->

## 下載

- **macOS Apple Silicon** — [Token-Monitor-0.105.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.105.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0-x64.dmg)
- **Windows 安裝版** — [Token-Monitor-Setup-0.105.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-Setup-0.105.0.exe)（推薦）
- **Windows 便攜版** — [Token-Monitor-0.105.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0.exe)（免安裝）
- **Linux x64** — [Token-Monitor-0.105.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0.AppImage)

</details>

<details>
<summary><strong>한국어</strong></summary>

## 한국어

## 업데이트 내용

<!-- app-update-notes:ko:start -->
### 추가

- **가장자리 도크의 한도 기록:** 계정의 한도 막대 아래에서 추이와 최근 14일간의 일별 사용량을 볼 수 있습니다. 설정 → 창 → 가장자리 도크 → 항목 및 상태 → 한도 기록에서 ‘마우스를 올리면’(기본값), ‘클릭 시’, ‘끄기’를 선택할 수 있습니다. (#1810)

### 개선

- **macOS 백그라운드 성능:** 가장자리 도크가 숨겨져 있거나 노치 패널이 접혀 있을 때 리소스 사용량을 줄였습니다. (#1819)
- **Antigravity 사용량 수집:** 불필요한 백그라운드 새로 고침과 디스크 쓰기를 줄였습니다. (#1820)

### 수정

- **macOS 노치 패널:** 스페이스를 전환할 때 제자리에 유지됩니다. (#1827)
- **MiniMax (International):** 상태 화면에서 서비스 상태를 다시 확인할 수 있습니다. (#1822)
- **시작 시 한도 표시:** 첫 데이터가 도착할 때까지 ‘사용 불가’ 메시지 대신 로딩 표시를 보여 줍니다. (#1829)
- **시작 시 화면 색상:** 저장된 모양 설정을 불러올 때까지 위젯과 대시보드에 시스템의 라이트 또는 다크 색상을 적용합니다. (#1831)
<!-- app-update-notes:ko:end -->

## 다운로드

- **macOS Apple Silicon** — [Token-Monitor-0.105.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.105.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0-x64.dmg)
- **Windows 설치 버전** — [Token-Monitor-Setup-0.105.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-Setup-0.105.0.exe) (권장)
- **Windows 포터블 버전** — [Token-Monitor-0.105.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0.exe) (설치 필요 없음)
- **Linux x64** — [Token-Monitor-0.105.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0.AppImage)

</details>

<details>
<summary><strong>日本語</strong></summary>

## 日本語

## 更新内容

<!-- app-update-notes:ja:start -->
### 追加

- **エッジドックの上限の履歴:** アカウントの上限バーの下に、推移と直近 14 日間の日別使用量を表示できます。設定 → ウィンドウ → エッジドック → 項目と状態 → 上限の履歴で「ホバー時」（既定）、「クリック時」、「オフ」を選べます。 (#1810)

### 改善

- **macOS のバックグラウンド負荷:** エッジドックを非表示にしているときや、ノッチパネルを折りたたんでいるときの負荷を抑えました。 (#1819)
- **Antigravity の使用量収集:** 不要なバックグラウンド更新とディスクへの書き込みを減らしました。 (#1820)

### 修正

- **macOS のノッチパネル:** Spaces を切り替えても同じ位置に表示されます。 (#1827)
- **MiniMax (International):** ステータス画面でサービスの稼働状況を再び確認できます。 (#1822)
- **起動時の上限表示:** 最初のデータが届くまで「利用不可」ではなく、読み込み中の表示にしました。 (#1829)
- **起動時の配色:** 保存済みの外観設定を読み込むまで、ウィジェットとダッシュボードにシステムのライトまたはダークの配色を適用します。 (#1831)
<!-- app-update-notes:ja:end -->

## ダウンロード

- **macOS Apple Silicon** — [Token-Monitor-0.105.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.105.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0-x64.dmg)
- **Windows インストーラー** — [Token-Monitor-Setup-0.105.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-Setup-0.105.0.exe)（推奨）
- **Windows ポータブル版** — [Token-Monitor-0.105.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0.exe)（インストール不要）
- **Linux x64** — [Token-Monitor-0.105.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.105.0/Token-Monitor-0.105.0.AppImage)

</details>

</details>
