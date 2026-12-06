# English

## What's changed

<!-- app-update-notes:en:start -->
### Added

- In Dashboard **Trends**, select one or more tools or models to filter the chart and daily breakdown. (#1778)
- In Dashboard settings, group the **usage bar** by AI tool or token type. The overview shows input, cache reads, cache writes, and output separately. (#1864)

### Improved

- Opening the **Dashboard** shows the current live rate and up to five minutes of recent history. (#1863)
- **ERNIE** models show their own icon and color in desktop usage views and the macOS Widget. (#1862)
- Optimized dragging the floating **Widget** with Accent Blur enabled on Windows 10. (#1848)

### Fixed

- **Headless agents** sync daily session and project usage to Hubs that support daily breakdowns. (#1869)
- Long plan names in **Edge Dock** no longer clip quota bars or remaining percentages. (#1871)
- Hovering over the **Codex reset forecast** in Limits or Edge Dock no longer opens quota history. (#1873)
<!-- app-update-notes:en:end -->
## Download

- **macOS Apple Silicon** — [Token-Monitor-0.107.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.107.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0-x64.dmg)
- **Windows Installer** — [Token-Monitor-Setup-0.107.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-Setup-0.107.0.exe) (recommended)
- **Windows Portable** — [Token-Monitor-0.107.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0.exe) (no install required)
- **Linux x64** — [Token-Monitor-0.107.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0.AppImage)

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

- 在仪表板的**趋势**中，可选择一个或多个工具或模型，筛选图表和每日明细。 （#1778）
- 仪表板设置支持按 AI 工具或 Token 类型对**用量条**分段。总览会分别显示输入、缓存读取、缓存写入和输出。 （#1864）

### 改进

- 打开**仪表板**即可看到当前实时速率，以及过去五分钟内已有的记录。 （#1863）
- **ERNIE** 模型在桌面版用量视图和 macOS 小组件中显示专属图标与配色。 （#1862）
- 优化了 Windows 10 上启用 Accent Blur 时拖动**悬浮主窗口**的表现。 （#1848）

### 修复

- **无界面 Agent** 会将每日会话和项目用量同步到支持每日明细的 Hub。 （#1869）
- 套餐名称较长时，**侧边栏**的额度条和剩余百分比不再被裁切。 （#1871）
- 在额度页面或侧边栏将鼠标悬停在 **Codex 重置预测**上时，不再打开额度历史。 （#1873）
<!-- app-update-notes:zh:end -->

## 下载

- **macOS Apple Silicon** — [Token-Monitor-0.107.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.107.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0-x64.dmg)
- **Windows 安装版** — [Token-Monitor-Setup-0.107.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-Setup-0.107.0.exe)（推荐）
- **Windows 便携版** — [Token-Monitor-0.107.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0.exe)（免安装）
- **Linux x64** — [Token-Monitor-0.107.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0.AppImage)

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
<summary><strong>Full Changelog:</strong> <a href="https://github.com/Javis603/token-monitor/compare/v0.106.0...v0.107.0">v0.106.0...v0.107.0</a></summary>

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

- 在儀表板的**趨勢**中，可選取一或多個工具或模型，篩選圖表與每日明細。 （#1778）
- 儀表板設定支援按 AI 工具或 Token 類型將**用量條**分段。總覽會分別顯示輸入、快取讀取、快取寫入與輸出。 （#1864）

### 改進

- 開啟**儀表板**時，即可看到目前的即時速度，以及過去五分鐘內已有的紀錄。 （#1863）
- **ERNIE** 模型在桌面版用量畫面與 macOS 小工具中顯示專屬圖示與配色。 （#1862）
- 改善 Windows 10 啟用 Accent Blur 時拖曳**浮動主視窗**的效能。 （#1848）

### 修復

- **無介面 Agent** 會將每日工作階段與專案用量同步至支援每日明細的 Hub。 （#1869）
- 方案名稱較長時，**側邊欄**的額度條與剩餘百分比不再被裁切。 （#1871）
- 在額度頁面或側邊欄將游標移到 Codex 的**重置預測**上時，不再開啟額度歷史。 （#1873）
<!-- app-update-notes:zh-TW:end -->

## 下載

- **macOS Apple Silicon** — [Token-Monitor-0.107.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.107.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0-x64.dmg)
- **Windows 安裝版** — [Token-Monitor-Setup-0.107.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-Setup-0.107.0.exe)（推薦）
- **Windows 便攜版** — [Token-Monitor-0.107.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0.exe)（免安裝）
- **Linux x64** — [Token-Monitor-0.107.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0.AppImage)

</details>

<details>
<summary><strong>한국어</strong></summary>

## 한국어

## 업데이트 내용

<!-- app-update-notes:ko:start -->
### 추가

- 대시보드 **추이**에서 도구나 모델을 하나 이상 선택해 차트와 일별 내역을 필터링할 수 있습니다. (#1778)
- 대시보드 설정에서 **사용량 막대**를 AI 도구 또는 토큰 유형별로 분류할 수 있습니다. 개요에는 입력, 캐시 읽기, 캐시 쓰기, 출력이 각각 표시됩니다. (#1864)

### 개선

- 대시보드를 열면 현재 **실시간 속도**와 최근 5분 이내의 기록이 바로 표시됩니다. (#1863)
- 데스크톱 사용량 화면과 macOS 위젯에 **ERNIE** 모델 전용 아이콘과 색상이 표시됩니다. (#1862)
- Windows 10에서 Accent Blur를 켠 **플로팅 위젯**을 드래그할 때의 처리 부담을 줄였습니다. (#1848)

### 수정

- 헤드리스 에이전트에서 **일별 세션 및 프로젝트 사용량**을 일별 내역을 지원하는 Hub에 동기화합니다. (#1869)
- 요금제 이름이 길어도 **가장자리 도크**의 한도 막대와 남은 비율이 잘리지 않습니다. (#1871)
- 한도 화면이나 가장자리 도크에서 Codex의 **리셋 예측**에 마우스를 올려도 한도 기록이 열리지 않습니다. (#1873)
<!-- app-update-notes:ko:end -->

## 다운로드

- **macOS Apple Silicon** — [Token-Monitor-0.107.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.107.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0-x64.dmg)
- **Windows 설치 버전** — [Token-Monitor-Setup-0.107.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-Setup-0.107.0.exe) (권장)
- **Windows 포터블 버전** — [Token-Monitor-0.107.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0.exe) (설치 필요 없음)
- **Linux x64** — [Token-Monitor-0.107.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0.AppImage)

</details>

<details>
<summary><strong>日本語</strong></summary>

## 日本語

## 更新内容

<!-- app-update-notes:ja:start -->
### 追加

- ダッシュボードの**トレンド**でツールやモデルを選び、グラフと日別の内訳を絞り込めます。複数選択にも対応しています。 (#1778)
- ダッシュボード設定で、**使用量バー**を AI ツール別またはトークンの種類別に表示できます。概要には入力、キャッシュ読み取り、キャッシュ書き込み、出力が個別に表示されます。 (#1864)

### 改善

- ダッシュボードを開くと、現在の**リアルタイム速度**と直近 5 分以内の履歴がすぐに表示されます。 (#1863)
- デスクトップ版の使用量画面と macOS ウィジェットで、**ERNIE** モデルに専用のアイコンと色が表示されます。 (#1862)
- Windows 10 で Accent Blur を有効にした**フローティングウィジェット**をドラッグする際の処理負荷を軽減しました。 (#1848)

### 修正

- 日別の内訳に対応する Hub に、ヘッドレスエージェントから**セッションとプロジェクトの日別使用量**が同期されます。 (#1869)
- プラン名が長いと**エッジドック**の上限バーや残りの割合が見切れる問題を修正しました。 (#1871)
- AI ツール制限やエッジドックで **Codex のリセット予測**にカーソルを合わせても、上限の履歴が開かなくなりました。 (#1873)
<!-- app-update-notes:ja:end -->

## ダウンロード

- **macOS Apple Silicon** — [Token-Monitor-0.107.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.107.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0-x64.dmg)
- **Windows インストーラー** — [Token-Monitor-Setup-0.107.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-Setup-0.107.0.exe)（推奨）
- **Windows ポータブル版** — [Token-Monitor-0.107.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0.exe)（インストール不要）
- **Linux x64** — [Token-Monitor-0.107.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.107.0/Token-Monitor-0.107.0.AppImage)

</details>

</details>
