# English

## What's changed

<!-- app-update-notes:en:start -->
### Added

- **Codex** shows the available top-up credit balance when reported by the account. Hide the Credits row under **Visible usage items**. (#1876)
- Session counts appear next to tool names in the **Dashboard** breakdown when session data is complete. Live Neural Flow shows run counts for automated groups. (#1874)

### Changed

- The floating **Widget** on Windows 10 returns to standard window dragging with Accent Blur enabled. (#1882)

### Improved

- **Live Velocity** shows how many sessions are running and indicates when they are awaiting output. Hover over a model running on multiple devices to see the rate for each device. (#1874)
- **Live Neural Flow** cards slide into place when reordered, and their links follow the movement. (#1879)
- Slim **floating scrollbars** in desktop menus, popovers, and lists fade when idle and leave more room for content. (#1878)
- **Usage updates** process retained session history faster when large local archives are present. (#1858)

### Fixed

- **Codex** reasoning effort stays up to date when a session log is replaced on Windows. (#1881)
- **Antigravity** shows an empty five-hour quota meter in Limits and Edge Dock when the weekly cap blocks that allowance. (#1888)
- **Antigravity 2.38** continues syncing usage from available sessions when a past session is missing. (#1892)
- **Antigravity** usage collection on Windows starts helper processes without opening console windows. (#1890)
- **Devin Desktop** cache reads are capped at the reported input tokens. Desktop records containing only cache data no longer replace CLI usage. (#1890)
<!-- app-update-notes:en:end -->
## Download

- **macOS Apple Silicon** — [Token-Monitor-0.108.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.108.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0-x64.dmg)
- **Windows Installer** — [Token-Monitor-Setup-0.108.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-Setup-0.108.0.exe) (recommended)
- **Windows Portable** — [Token-Monitor-0.108.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0.exe) (no install required)
- **Linux x64** — [Token-Monitor-0.108.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0.AppImage)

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

- **Codex** 账户提供加购点数余额时会显示该余额。可在**可见用量项目**中隐藏 Credits。 （#1876）
- 会话数据完整时，**仪表板**的工具用量明细会在工具名称旁显示会话数。实时流向拓扑会显示自动运行分组的运行次数。 （#1874）

### 变更

- Windows 10 上启用 Accent Blur 的**悬浮主窗口**恢复使用系统默认的拖动方式。 （#1882）

### 改进

- 仪表板的**实时速率**显示正在运行的会话数，并提示是否正在等待输出。将鼠标悬停在跨设备运行的模型上，可查看各设备的速率。 （#1874）
- 仪表板的**实时流向拓扑**卡片在重新排序时平滑移动，连线随卡片一起移动。 （#1879）
- 桌面菜单、弹出面板和列表采用更细的**浮动滚动条**，不操作时会淡出，为内容留出更多空间。 （#1878）
- 本地保留大量历史记录时，**用量更新**能更快地处理已归档的会话。 （#1858）

### 修复

- Windows 上替换 **Codex** 会话日志后，推理强度可正常更新。 （#1881）
- **Antigravity** 的每周额度用尽并阻止使用 5 小时额度时，额度页面和侧边栏会显示空的 5 小时额度条。 （#1888）
- **Antigravity 2.38** 缺少历史会话时，仍可继续同步其他会话的用量。 （#1892）
- Windows 上采集 **Antigravity** 用量时，辅助进程不再打开控制台窗口。 （#1890）
- **Devin Desktop** 的缓存读取量不会超过报告的输入 Token。仅含缓存的桌面用量记录也不再覆盖 CLI 用量。 （#1890）
<!-- app-update-notes:zh:end -->

## 下载

- **macOS Apple Silicon** — [Token-Monitor-0.108.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.108.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0-x64.dmg)
- **Windows 安装版** — [Token-Monitor-Setup-0.108.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-Setup-0.108.0.exe)（推荐）
- **Windows 便携版** — [Token-Monitor-0.108.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0.exe)（免安装）
- **Linux x64** — [Token-Monitor-0.108.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0.AppImage)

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
<summary><strong>Full Changelog:</strong> <a href="https://github.com/Javis603/token-monitor/compare/v0.107.0...v0.108.0">v0.107.0...v0.108.0</a></summary>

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

- **Codex** 帳號有回報加購點數餘額時會顯示該餘額，可在**可見用量項目**中隱藏 Credits。 （#1876）
- 會話資料完整時，**儀表板**的工具用量明細會在工具名稱旁顯示會話數。即時流向拓撲會顯示自動執行群組的執行次數。 （#1874）

### 變更

- Windows 10 上啟用 Accent Blur 的**浮動主視窗**恢復使用系統預設的拖曳方式。 （#1882）

### 改進

- 儀表板的**即時速度**會顯示執行中的會話數，並提示是否正在等待輸出。將游標移到跨裝置執行的模型上，即可查看各裝置的速度。 （#1874）
- 儀表板的**即時流向拓撲**卡片在重新排序時會平順移動，連線也會跟著卡片移動。 （#1879）
- 桌面選單、彈出面板和清單採用較細的**浮動捲軸**，閒置時會淡出，為內容留出更多空間。 （#1878）
- 本機保留大量歷史紀錄時，**用量更新**能更快處理已封存的會話。 （#1858）

### 修復

- Windows 上替換 **Codex** 會話記錄後，推理強度會正常更新。 （#1881）
- **Antigravity** 的每週額度用盡並停用 5 小時額度時，額度頁面和側邊欄會顯示空的 5 小時額度條。 （#1888）
- **Antigravity 2.38** 缺少歷史會話時，仍可繼續同步其他會話的用量。 （#1892）
- Windows 上收集 **Antigravity** 用量時，輔助程序不再開啟主控台視窗。 （#1890）
- **Devin Desktop** 的快取讀取量不會超過回報的輸入 Token。只有快取資料的桌面用量紀錄也不再覆蓋 CLI 用量。 （#1890）
<!-- app-update-notes:zh-TW:end -->

## 下載

- **macOS Apple Silicon** — [Token-Monitor-0.108.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.108.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0-x64.dmg)
- **Windows 安裝版** — [Token-Monitor-Setup-0.108.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-Setup-0.108.0.exe)（推薦）
- **Windows 便攜版** — [Token-Monitor-0.108.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0.exe)（免安裝）
- **Linux x64** — [Token-Monitor-0.108.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0.AppImage)

</details>

<details>
<summary><strong>한국어</strong></summary>

## 한국어

## 업데이트 내용

<!-- app-update-notes:ko:start -->
### 추가

- **Codex** 계정에서 제공하는 충전 크레딧 잔액을 표시합니다. **표시할 사용량 항목**에서 Credits를 숨길 수 있습니다. (#1876)
- 세션 데이터가 완전할 때 **대시보드**의 도구별 사용량 내역에서 도구 이름 옆에 세션 수가 표시됩니다. 실시간 플로우에는 자동 실행 그룹의 실행 횟수가 표시됩니다. (#1874)

### 변경

- Windows 10에서 Accent Blur를 켠 **플로팅 위젯**은 다시 Windows 기본 방식으로 이동할 수 있습니다. (#1882)

### 개선

- 대시보드의 **실시간 속도**에 실행 중인 세션 수와 출력 대기 상태가 표시됩니다. 여러 기기에서 실행 중인 모델에 마우스를 올리면 기기별 속도를 확인할 수 있습니다. (#1874)
- **실시간 플로우** 카드가 재정렬될 때 부드럽게 이동하고 연결선도 함께 움직입니다. (#1879)
- 데스크톱 메뉴, 팝오버, 목록에 얇은 **플로팅 스크롤바**를 적용했습니다. 사용하지 않을 때는 서서히 사라져 콘텐츠 공간이 넓어집니다. (#1878)
- 로컬에 보관한 세션이 많을 때도 **사용량 갱신** 중 보관된 기록을 더 빠르게 처리합니다. (#1858)

### 수정

- Windows에서 **Codex** 세션 로그가 교체된 뒤에도 추론 강도가 정상적으로 갱신됩니다. (#1881)
- **Antigravity** 주간 한도 소진으로 5시간 한도를 쓸 수 없으면 한도 화면과 가장자리 도크에서 5시간 한도 막대가 비어 있는 상태로 표시됩니다. (#1888)
- 이전 세션을 찾을 수 없는 경우에도 **Antigravity 2.38**의 다른 세션 사용량은 계속 동기화됩니다. (#1892)
- Windows에서 **Antigravity** 사용량을 수집할 때 보조 프로세스가 콘솔 창을 띄우지 않습니다. (#1890)
- 보고된 입력 토큰 수를 기준으로 **Devin Desktop**의 캐시 읽기 토큰 수를 제한합니다. 캐시 데이터만 있는 데스크톱 기록도 CLI 사용량을 덮어쓰지 않습니다. (#1890)
<!-- app-update-notes:ko:end -->

## 다운로드

- **macOS Apple Silicon** — [Token-Monitor-0.108.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.108.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0-x64.dmg)
- **Windows 설치 버전** — [Token-Monitor-Setup-0.108.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-Setup-0.108.0.exe) (권장)
- **Windows 포터블 버전** — [Token-Monitor-0.108.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0.exe) (설치 필요 없음)
- **Linux x64** — [Token-Monitor-0.108.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0.AppImage)

</details>

<details>
<summary><strong>日本語</strong></summary>

## 日本語

## 更新内容

<!-- app-update-notes:ja:start -->
### 追加

- **Codex** アカウントから取得できる追加購入クレジットの残高を表示します。**表示する使用量項目**で Credits を非表示にできます。 (#1876)
- セッションデータがそろっている場合、**ダッシュボード**のツール別内訳でツール名の横にセッション数を表示します。ライブトポロジーでは自動実行グループの実行回数を確認できます。 (#1874)

### 変更

- Windows 10 で Accent Blur を有効にした**フローティングウィジェット**のドラッグを、Windows 標準の動作に戻しました。 (#1882)

### 改善

- ダッシュボードの**ライブ速度**に実行中のセッション数と出力待ちの状態を表示します。複数のデバイスで動作しているモデルにカーソルを合わせると、デバイスごとの速度を確認できます。 (#1874)
- ダッシュボードの**ライブトポロジー**で並び順が変わると、カードが滑らかに移動し、接続線も追従します。 (#1879)
- デスクトップ版のメニュー、ポップオーバー、一覧に細い**フローティングスクロールバー**を採用しました。操作していない間は徐々に消え、内容を表示するスペースが広がります。 (#1878)
- ローカルに多数のセッションを保存している場合、**使用量の更新**時に保存済みの履歴をより速く処理します。 (#1858)

### 修正

- Windows で **Codex** のセッションログが置き換わった後も、推論強度が正しく更新されます。 (#1881)
- **Antigravity** の週次上限に達して 5 時間枠が使えない場合、上限画面とエッジドックで 5 時間枠のバーを空の状態で表示します。 (#1888)
- **Antigravity 2.38** で過去のセッションが見つからない場合も、ほかのセッションの使用量を引き続き同期します。 (#1892)
- Windows で **Antigravity** の使用量を収集する際に、補助プロセスのコンソールウィンドウが開かなくなりました。 (#1890)
- **Devin Desktop** のキャッシュ読み取りトークン数が、報告された入力トークン数を超えなくなりました。キャッシュ情報だけのデスクトップ記録で CLI の使用量が上書きされる問題も修正しました。 (#1890)
<!-- app-update-notes:ja:end -->

## ダウンロード

- **macOS Apple Silicon** — [Token-Monitor-0.108.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.108.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0-x64.dmg)
- **Windows インストーラー** — [Token-Monitor-Setup-0.108.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-Setup-0.108.0.exe)（推奨）
- **Windows ポータブル版** — [Token-Monitor-0.108.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0.exe)（インストール不要）
- **Linux x64** — [Token-Monitor-0.108.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.108.0/Token-Monitor-0.108.0.AppImage)

</details>

</details>
