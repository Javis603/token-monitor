# English

## What's changed

<!-- app-update-notes:en:start -->
### Added
- **Follow system.** Match the desktop’s light or dark appearance on macOS, Windows and Linux as it changes. Each mode remembers its own custom colors. (#1601, #1758)
- **macOS desktop widgets.** Choose Automatic, Light or Dark for each widget in Edit Widget. (#1601)
- **Model search.** Filter the Models list by name while keeping the totals for the selected period in view. (#1750)
- **Codex account switching.** Switch between enabled local accounts directly in Codex settings and see which account this device is using. (#1744)

### Changed
- **Interface themes.** Neutral Light and Dark replace Porcelain and Obsidian in the picker. Existing custom colors are preserved, and color resets restore the selected theme’s colors. (#1758)
- **Glass defaults.** Widgets on new installations start with zero glass depth. Default glass opacity is lower on macOS and Windows. (#1758)

### Improved
- **Widget graphics.** Reduce GPU work while animations play in the widget and its collapsed bubble. (#1756)
- **History refresh.** Routine refreshes update today’s usage. Earlier days are refreshed on startup, at day rollover, periodically and on manual refresh. (#1748)
- **Session status.** Running sessions show a spinning ring that closes into a check mark when the turn finishes. (#1749)

### Fixed
- **Mistral Vibe usage.** Restore token tracking for Vibe 3.x unified sessions, including cached input. (#1757)
- **New API spend.** Give slower Today, Week and Month requests up to 10 seconds to return their totals. (#1181)
- **Edge Dock spend details.** Long Third-party APIs spend details open in a popup when they would be clipped by the card. (#1747)
- **Live Neural Flow.** Device-to-workspace connections show the colors of every active tool in that workspace. (#1745)
- **Claude Desktop session status.** Local slash commands and interrupted turns no longer leave sessions showing as running. (#1457)
- **GitHub Copilot sign-in.** Keep the device code visible and copyable while waiting for GitHub authorization. (#1656)
- **Edge Dock provider status.** Keep the provider name and account status visible when none of its accounts report limits. (#1742)
<!-- app-update-notes:en:end -->
## Download

- **macOS Apple Silicon** — [Token-Monitor-0.102.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.102.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0-x64.dmg)
- **Windows Installer** — [Token-Monitor-Setup-0.102.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-Setup-0.102.0.exe) (recommended)
- **Windows Portable** — [Token-Monitor-0.102.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0.exe) (no install required)
- **Linux x64** — [Token-Monitor-0.102.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0.AppImage)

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
- **跟随系统。** macOS、Windows 和 Linux 上的桌面界面随系统切换浅色和深色，两种模式分别记住自定义配色。 （#1601、#1758）
- **macOS 桌面小组件。** 在编辑小组件时，可为每个小组件单独选择自动、浅色或深色。 （#1601）
- **模型搜索。** 按名称筛选模型列表，顶部总量仍显示所选时段的完整统计。 （#1750）
- **Codex 账号切换。** 可在 Codex 设置中直接切换已启用的本机账号，并查看本机正在使用的账号。 （#1744）

### 变更
- **界面主题。** 中性色的浅色和深色主题取代原有的「瓷白」和「黑曜」主题。已保存的自定义配色会保留，重置颜色时会恢复所选主题的配色。 （#1758）
- **玻璃效果默认值。** 全新安装时，小组件的玻璃深度默认为 0，macOS 和 Windows 上的玻璃不透明度默认值也有所降低。 （#1758）

### 改进
- **Widget 渲染。** 降低 Widget 及其收起后的悬浮气泡播放动画时的 GPU 开销。 （#1756）
- **历史记录刷新。** 日常刷新只更新当天用量。启动、跨日、定期刷新及手动刷新时会重新统计往日数据。 （#1748）
- **会话状态。** 运行中的会话显示旋转圆环，本轮结束时圆环收拢并显示对勾。 （#1749）

### 修复
- **Mistral Vibe 用量。** 恢复 Vibe 3.x 统一会话的 Token 统计，包括缓存输入。 （#1757）
- **New API 费用。** 今日、本周和本月的费用请求最多等待 10 秒，以便较慢的响应也能返回统计。 （#1181）
- **Edge Dock 费用明细。** 第三方 API 的费用明细放不下时，会在卡片外的弹窗中完整显示。 （#1747）
- **实时流向拓扑。** 设备与工作区之间的连线会显示该工作区内每个活跃工具的颜色。 （#1745）
- **Claude Desktop 会话状态。** 执行本地斜杠命令或中断本轮后，会话不再一直显示为运行中。 （#1457）
- **GitHub Copilot 登录。** 等待 GitHub 授权期间，设备验证码会一直显示并可复制。 （#1656）
- **Edge Dock 提供商状态。** 提供商的账号均无法报告额度时，仍会显示提供商名称和账号状态。 （#1742）
<!-- app-update-notes:zh:end -->

## 下载

- **macOS Apple Silicon** — [Token-Monitor-0.102.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.102.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0-x64.dmg)
- **Windows 安装版** — [Token-Monitor-Setup-0.102.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-Setup-0.102.0.exe)（推荐）
- **Windows 便携版** — [Token-Monitor-0.102.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0.exe)（免安装）
- **Linux x64** — [Token-Monitor-0.102.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0.AppImage)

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
<summary><strong>Full Changelog:</strong> <a href="https://github.com/Javis603/token-monitor/compare/v0.101.0...v0.102.0">v0.101.0...v0.102.0</a></summary>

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
- **跟隨系統。** macOS、Windows 和 Linux 的桌面介面可隨系統切換淺色與深色，兩種模式各自記住自訂配色。 （#1601、#1758）
- **macOS 桌面小工具。** 編輯小工具時，可為每個小工具個別選擇自動、淺色或深色。 （#1601）
- **模型搜尋。** 按名稱篩選模型清單，頂端總計仍涵蓋所選期間。 （#1750）
- **Codex 帳號切換。** 在 Codex 設定直接切換已啟用的本機帳號，並查看本機正在使用的帳號。 （#1744）

### 變更
- **介面主題。** 淺色與深色主題改用中性配色，取代原有的「瓷白」與「黑曜」。已儲存的自訂配色會保留，重設顏色時會還原所選主題的配色。 （#1758）
- **玻璃效果預設值。** 全新安裝時，Widget 的玻璃深度預設為 0，macOS 和 Windows 上的玻璃不透明度預設值也調低了。 （#1758）

### 改進
- **Widget 渲染。** 減少 Widget及其收合後的浮動氣泡播放動畫時的 GPU 負載。 （#1756）
- **歷史記錄重新整理。** 平時只更新當日用量，啟動、跨日、定期及手動重新整理時會重新統計以往的用量。 （#1748）
- **工作階段狀態。** 執行中的工作階段以旋轉圓環表示，這一輪結束時圓環會閉合並顯示勾號。 （#1749）

### 修復
- **Mistral Vibe 用量。** 恢復 Vibe 3.x 統一工作階段的 Token 統計，包括快取輸入。 （#1757）
- **New API 費用。** 今日、本週和本月的費用查詢最多等待 10 秒，讓較慢的回應也能顯示統計。 （#1181）
- **Edge Dock 費用明細。** 第三方 API 的費用明細若超出卡片範圍，會在彈出視窗完整顯示。 （#1747）
- **即時流向拓撲。** 裝置與工作區之間的連線會顯示該工作區內每個活躍工具的顏色。 （#1745）
- **Claude Desktop 工作階段狀態。** 執行本機斜線指令或中斷這一輪後，工作階段不會再一直顯示為執行中。 （#1457）
- **GitHub Copilot 登入。** 等待 GitHub 授權期間，裝置驗證碼會持續顯示，亦可複製。 （#1656）
- **Edge Dock 提供者狀態。** 提供者的帳號都無法回報額度時，仍會顯示提供者名稱與帳號狀態。 （#1742）
<!-- app-update-notes:zh-TW:end -->

## 下載

- **macOS Apple Silicon** — [Token-Monitor-0.102.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.102.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0-x64.dmg)
- **Windows 安裝版** — [Token-Monitor-Setup-0.102.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-Setup-0.102.0.exe)（推薦）
- **Windows 便攜版** — [Token-Monitor-0.102.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0.exe)（免安裝）
- **Linux x64** — [Token-Monitor-0.102.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0.AppImage)

</details>

<details>
<summary><strong>한국어</strong></summary>

## 한국어

## 업데이트 내용

<!-- app-update-notes:ko:start -->
### 추가
- **시스템 설정 따르기.** macOS, Windows, Linux의 시스템 설정에 맞춰 데스크톱 화면을 라이트와 다크 모드로 전환합니다. 사용자 지정 색상은 모드별로 저장됩니다. (#1601, #1758)
- **macOS 데스크톱 위젯.** 위젯 편집에서 위젯마다 자동, 라이트, 다크 중 하나를 선택할 수 있습니다. (#1601)
- **모델 검색.** 이름으로 모델 목록을 좁힐 수 있습니다. 상단 합계에는 선택한 기간 전체의 사용량이 표시됩니다. (#1750)
- **Codex 계정 전환.** Codex 설정에서 이 기기가 사용 중인 계정을 확인하고 활성화된 다른 로컬 계정으로 전환할 수 있습니다. (#1744)

### 변경
- **인터페이스 테마.** 기존 도자기와 흑요석을 중성 색조의 라이트와 다크로 바꿨습니다. 저장한 사용자 지정 색상은 유지되며, 색상을 초기화하면 선택한 테마의 색으로 돌아갑니다. (#1758)
- **글래스 기본값.** 새로 설치하면 위젯의 글래스 깊이가 0으로 설정됩니다. macOS와 Windows에서는 기본 불투명도도 낮아졌습니다. (#1758)

### 개선
- **위젯 렌더링.** 위젯과 접힌 상태의 플로팅 버블에서 애니메이션이 재생될 때 GPU 부하를 줄였습니다. (#1756)
- **기록 새로 고침.** 평소에는 오늘 사용량만 갱신합니다. 시작 시, 날짜가 바뀔 때, 정기 갱신 시, 수동으로 새로 고칠 때는 이전 날짜도 다시 집계합니다. (#1748)
- **세션 상태.** 실행 중에는 열린 원이 회전하고, 응답이 끝나면 원이 닫히며 체크 표시가 나타납니다. (#1749)

### 수정
- **Mistral Vibe 사용량.** Vibe 3.x의 통합 세션에서 캐시 입력을 포함한 토큰 사용량을 다시 집계합니다. (#1757)
- **New API 비용.** 오늘, 이번 주, 이번 달의 비용 요청을 최대 10초까지 기다려 느린 응답도 표시할 수 있습니다. (#1181)
- **Edge Dock 비용 상세 정보.** 서드파티 API의 비용 상세 정보가 카드에 다 들어가지 않으면 팝업으로 표시합니다. (#1747)
- **실시간 플로우.** 기기와 작업 공간 사이 연결선에 해당 작업 공간에서 실행 중인 모든 도구의 색을 표시합니다. (#1745)
- **Claude Desktop 세션 상태.** 로컬 슬래시 명령을 실행하거나 응답을 중단한 뒤에도 세션이 실행 중으로 남던 문제를 수정했습니다. (#1457)
- **GitHub Copilot 로그인.** GitHub 승인을 기다리는 동안 기기 코드를 계속 확인하고 복사할 수 있습니다. (#1656)
- **Edge Dock 제공자 상태.** 한도를 보고하는 계정이 없어도 제공자 이름과 계정 상태를 표시합니다. (#1742)
<!-- app-update-notes:ko:end -->

## 다운로드

- **macOS Apple Silicon** — [Token-Monitor-0.102.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.102.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0-x64.dmg)
- **Windows 설치 버전** — [Token-Monitor-Setup-0.102.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-Setup-0.102.0.exe) (권장)
- **Windows 포터블 버전** — [Token-Monitor-0.102.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0.exe) (설치 필요 없음)
- **Linux x64** — [Token-Monitor-0.102.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0.AppImage)

</details>

<details>
<summary><strong>日本語</strong></summary>

## 日本語

## 更新内容

<!-- app-update-notes:ja:start -->
### 追加
- **システムに合わせる。** macOS、Windows、Linux の外観に合わせてデスクトップ画面をライトとダークに切り替えます。カスタム配色はモードごとに保存されます。 （#1601、#1758）
- **macOS デスクトップウィジェット。** ウィジェットの編集画面で、ウィジェットごとに自動、ライト、ダークを選べます。 （#1601）
- **モデル検索。** モデル一覧を名前で絞り込めます。上部の合計には、選択した期間全体の使用量が表示されます。 （#1750）
- **Codex アカウント切替。** Codex の設定でこの端末が使用中のアカウントを確認し、有効な別のローカルアカウントに切り替えられます。 （#1744）

### 変更
- **インターフェーステーマ。** 磁器と黒曜石を、色味を抑えたライトとダークに置き換えました。保存したカスタム配色は維持され、色をリセットすると選択したテーマの配色に戻ります。 （#1758）
- **ガラス効果の初期値。** 新規インストールではウィジェットのガラスの深さが 0 になります。macOS と Windows では不透明度の初期値も下がります。 （#1758）

### 改善
- **ウィジェットの描画。** ウィジェットと折りたたみ時のフローティングバブルで、アニメーション再生中の GPU 負荷を減らしました。 （#1756）
- **履歴の更新。** 通常は当日の使用量だけを更新します。起動時、日付が変わったとき、定期更新時、手動更新時には過去の分も再集計します。 （#1748）
- **セッションの状態表示。** 実行中は開いたリングが回転し、ターンが終わるとリングが閉じてチェックマークが表示されます。 （#1749）

### 修正
- **Mistral Vibe の使用量。** Vibe 3.x の統合セッションで、キャッシュ入力を含むトークン使用量を再び集計します。 （#1757）
- **New API の費用。** 今日、今週、今月の費用取得は最大 10 秒まで待つため、応答の遅い環境でも集計を表示できます。 （#1181）
- **Edge Dock の費用明細。** サードパーティ API の費用明細がカードに収まらない場合は、ポップアップで表示します。 （#1747）
- **ライブトポロジー。** デバイスからワークスペースへの接続線に、そのワークスペースで稼働中のすべてのツールの色を表示します。 （#1745）
- **Claude Desktop のセッション状態。** ローカルのスラッシュコマンドを実行したりターンを中断したりした後も、実行中と表示され続ける問題を修正しました。 （#1457）
- **GitHub Copilot のサインイン。** GitHub の認証を待つ間も、デバイスコードを確認してコピーできます。 （#1656）
- **Edge Dock のプロバイダー状態。** 上限データを取得できるアカウントがなくても、プロバイダー名とアカウントの状態を表示します。 （#1742）
<!-- app-update-notes:ja:end -->

## ダウンロード

- **macOS Apple Silicon** — [Token-Monitor-0.102.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.102.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0-x64.dmg)
- **Windows インストーラー** — [Token-Monitor-Setup-0.102.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-Setup-0.102.0.exe)（推奨）
- **Windows ポータブル版** — [Token-Monitor-0.102.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0.exe)（インストール不要）
- **Linux x64** — [Token-Monitor-0.102.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.102.0/Token-Monitor-0.102.0.AppImage)

</details>

</details>
