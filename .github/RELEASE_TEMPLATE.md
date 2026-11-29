# English

## What's changed

<!-- app-update-notes:en:start -->
### Added
- **Edge Dock Yesterday.** Add a usage item for yesterday’s tokens and estimated cost. (#1725)
- **Session tool subtotal.** Select a tool in Sessions to see its tokens, estimated cost and share of the period’s tokens above the list. (#1710, #1739)
- **Hermes Agent session grouping.** Show delegated sessions under their parent when the parent is visible. (#1731)

### Improved
- **Live Flow animation.** Connection pulses move smoothly and reach each card in sync with its highlight, with less work to animate the cards. (#1729, #1732)
- **Desktop list dividers.** Softer row separators in the widget, Dashboard and Edge Dock make dense lists easier to scan. (#1738)
- **Hermes Agent activity.** Use the latest recorded activity for session recency and calculate timing and estimated costs per request when request logs are available. (#1731)

### Fixed
- **Widget loading.** Keep the view layout while usage or session details load. Uncollected usage shows a dash until its total is known. (#1727, #1737, #1740)
- **Edge Dock usage periods.** This week, Last 7 days and Last 30 days show usage with History turned off when matching local or synced totals are available. (#1728)
- **Synced project breakdown.** Keep all-time project details available when an upload is too large to include them in the main snapshot on Node Hub or Cloudflare Worker. (#1726)
- **Synced model speeds.** Keep per-model live speeds visible when large sync uploads reach the size limit. (#1726)
- **Dashboard reasoning effort.** Show the recorded effort beside the model in Live Flow and Sessions. (#1730)
- **Antigravity on Windows.** Fix timeouts during automatic detection of the locally signed-in account. (#1690)
- **Home activity heatmap.** Keep the latest weeks in view when resizing if the heatmap is already following recent activity. (#1705)
- **Tokscale collection.** Continue collecting usage for supported tools when the scanner rejects a saved tool and its compatibility check fails. (#1202)
<!-- app-update-notes:en:end -->
## Download

- **macOS Apple Silicon** — [Token-Monitor-0.101.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.101.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0-x64.dmg)
- **Windows Installer** — [Token-Monitor-Setup-0.101.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-Setup-0.101.0.exe) (recommended)
- **Windows Portable** — [Token-Monitor-0.101.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0.exe) (no install required)
- **Linux x64** — [Token-Monitor-0.101.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0.AppImage)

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
- **Edge Dock 昨日用量。** 可添加「昨日」用量项目，查看 Token 和预估费用。 （#1725）
- **会话工具小计。** 在会话中选中工具后，列表上方会显示该工具的 Token、预估费用及其占本期 Token 总数的比例。 （#1710、#1739）
- **Hermes Agent 会话分组。** 父会话可见时，受委派的子会话归入父会话下。 （#1731）

### 改进
- **实时流向动画。** 连线光效更连贯，与卡片高亮同步，卡片动画的开销也更低。 （#1729、#1732）
- **桌面列表分隔线。** Widget、仪表板和 Edge Dock 的行分隔线更柔和，密集列表更易浏览。 （#1738）
- **Hermes Agent 活动。** 按最近一次记录的活动确定会话时间。有请求日志时，按每次请求计算耗时和预估费用。 （#1731）

### 修复
- **Widget 加载。** 加载用量或会话详情时保留原有布局，尚未收集到的用量以短横线显示。 （#1727、#1737、#1740）
- **Edge Dock 用量范围。** 有对应的本地或同步统计时，关闭历史记录也能查看本周、最近 7 天和最近 30 天的用量。 （#1728）
- **同步项目明细。** Node Hub 或 Cloudflare Worker 的同步数据达到上传大小限制时，仍可查看总计范围内的项目明细。 （#1726）
- **同步模型速率。** 同步数据达到上传大小限制时，仍可查看各模型的实时速率。 （#1726）
- **仪表板推理强度。** 实时流向和会话会在模型名称旁显示已记录的推理强度。 （#1730）
- **Windows 上的 Antigravity。** 修复自动检测本机已登录账号时的超时问题。 （#1690）
- **主页活动热图。** 正在查看最近几周时，调整窗口大小后仍会停留在最近几周。 （#1705）
- **Tokscale 用量收集。** 扫描器不接受已保存的工具且兼容性检查失败时，仍会收集受支持工具的用量。 （#1202）
<!-- app-update-notes:zh:end -->

## 下载

- **macOS Apple Silicon** — [Token-Monitor-0.101.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.101.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0-x64.dmg)
- **Windows 安装版** — [Token-Monitor-Setup-0.101.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-Setup-0.101.0.exe)（推荐）
- **Windows 便携版** — [Token-Monitor-0.101.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0.exe)（免安装）
- **Linux x64** — [Token-Monitor-0.101.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0.AppImage)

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
<summary><strong>Full Changelog:</strong> <a href="https://github.com/Javis603/token-monitor/compare/v0.100.1...v0.101.0">v0.100.1...v0.101.0</a></summary>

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
- **Edge Dock 昨日用量。** 可加入「昨日」用量項目，查看 Token 和預估費用。 （#1725）
- **會話工具小計。** 在會話中選擇工具後，清單上方會顯示該工具的 Token、預估費用，以及佔該期間 Token 總數的比例。 （#1710、#1739）
- **Hermes Agent 會話分組。** 父會話可見時，受委派的子會話會歸在父會話下。 （#1731）

### 改進
- **即時流向動畫。** 連線光效更流暢，與卡片高亮同步，卡片動畫的負擔也更低。 （#1729、#1732）
- **桌面清單分隔線。** Widget、儀表板和 Edge Dock 的行分隔線更柔和，密集清單更易瀏覽。 （#1738）
- **Hermes Agent 活動。** 會話採用最近一次記錄的活動時間。有請求記錄時，按個別請求計算耗時和預估費用。 （#1731）

### 修復
- **Widget 載入。** 載入用量或會話詳情時保留版面，尚未收集到的用量會以短橫線顯示。 （#1727、#1737、#1740）
- **Edge Dock 用量範圍。** 有相符的本機或同步統計時，即使關閉歷史記錄，仍可查看本星期、最近 7 日和最近 30 日的用量。 （#1728）
- **同步專案明細。** Node Hub 或 Cloudflare Worker 的同步資料達到上傳大小限制時，仍可查看總計範圍內的專案明細。 （#1726）
- **同步模型速度。** 同步資料達到上傳大小限制時，仍可查看各模型的即時速度。 （#1726）
- **儀表板推理強度。** 即時流向和會話會在模型名稱旁顯示已記錄的推理強度。 （#1730）
- **Windows 上的 Antigravity。** 修復自動偵測本機已登入帳號時的逾時問題。 （#1690）
- **主頁活動熱圖。** 正在查看最近幾週時，調整視窗大小後仍會停留在最近幾週。 （#1705）
- **Tokscale 用量收集。** 掃描器不接受已儲存的工具且相容性檢查失敗時，仍會收集受支援工具的用量。 （#1202）
<!-- app-update-notes:zh-TW:end -->

## 下載

- **macOS Apple Silicon** — [Token-Monitor-0.101.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.101.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0-x64.dmg)
- **Windows 安裝版** — [Token-Monitor-Setup-0.101.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-Setup-0.101.0.exe)（推薦）
- **Windows 便攜版** — [Token-Monitor-0.101.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0.exe)（免安裝）
- **Linux x64** — [Token-Monitor-0.101.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0.AppImage)

</details>

<details>
<summary><strong>한국어</strong></summary>

## 한국어

## 업데이트 내용

<!-- app-update-notes:ko:start -->
### 추가
- **Edge Dock 어제 사용량.** ‘어제’ 항목을 추가해 토큰과 예상 비용을 확인할 수 있습니다. (#1725)
- **세션 도구별 소계.** 세션에서 도구를 선택하면 목록 위에 해당 도구의 토큰, 예상 비용, 기간 전체 토큰 중 차지하는 비중이 표시됩니다. (#1710, #1739)
- **Hermes Agent 세션 그룹화.** 상위 세션이 표시되면 위임된 하위 세션을 그 아래에 모아 보여 줍니다. (#1731)

### 개선
- **실시간 흐름 애니메이션.** 연결선의 빛이 부드럽게 이동하고 카드 강조 효과와 맞물립니다. 카드 애니메이션의 처리 부하도 줄였습니다. (#1729, #1732)
- **데스크톱 목록 구분선.** 위젯, 대시보드, Edge Dock의 구분선을 옅게 조정해 항목이 많은 목록을 읽기 쉽게 했습니다. (#1738)
- **Hermes Agent 활동.** 세션에 가장 최근에 기록된 활동 시각을 반영합니다. 요청 로그가 있으면 요청별로 소요 시간과 예상 비용을 계산합니다. (#1731)

### 수정
- **위젯 로딩.** 사용량이나 세션 세부 정보를 불러오는 동안에도 화면 구성을 유지합니다. 아직 수집하지 않은 사용량은 대시로 표시합니다. (#1727, #1737, #1740)
- **Edge Dock 사용량 기간.** 해당 기간의 로컬 또는 동기화 집계가 있으면 기록을 꺼도 이번 주, 최근 7일, 최근 30일의 사용량을 볼 수 있습니다. (#1728)
- **동기화된 프로젝트 내역.** Node Hub 또는 Cloudflare Worker의 동기화 데이터가 업로드 크기 한도에 도달해도 전체 기간의 프로젝트 내역을 볼 수 있습니다. (#1726)
- **동기화된 모델 속도.** 동기화 데이터가 업로드 크기 한도에 도달해도 모델별 실시간 속도가 표시됩니다. (#1726)
- **대시보드 추론 강도.** 실시간 흐름과 세션에서 모델 이름 옆에 기록된 추론 강도를 표시합니다. (#1730)
- **Windows의 Antigravity.** 이 PC에서 로그인한 계정을 자동 감지할 때 시간이 초과되던 문제를 해결했습니다. (#1690)
- **홈 활동 히트맵.** 최근 주를 보고 있는 상태에서 창 크기를 바꿔도 해당 위치를 유지합니다. (#1705)
- **Tokscale 사용량 수집.** 스캐너가 저장된 도구를 거부하고 호환성 확인에 실패해도 지원되는 도구의 사용량은 계속 수집합니다. (#1202)
<!-- app-update-notes:ko:end -->

## 다운로드

- **macOS Apple Silicon** — [Token-Monitor-0.101.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.101.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0-x64.dmg)
- **Windows 설치 버전** — [Token-Monitor-Setup-0.101.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-Setup-0.101.0.exe) (권장)
- **Windows 포터블 버전** — [Token-Monitor-0.101.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0.exe) (설치 필요 없음)
- **Linux x64** — [Token-Monitor-0.101.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0.AppImage)

</details>

<details>
<summary><strong>日本語</strong></summary>

## 日本語

## 更新内容

<!-- app-update-notes:ja:start -->
### 追加
- **Edge Dock の昨日の使用量。** 「昨日」の項目を追加して、トークン数と推定コストを確認できます。 （#1725）
- **セッションのツール別小計。** ツールを選ぶと、該当するトークン数、推定コスト、期間全体のトークン数に占める割合が一覧の上に表示されます。 （#1710、#1739）
- **Hermes Agent のセッショングループ化。** 親セッションが表示されている場合、委任先の子セッションをその下にまとめます。 （#1731）

### 改善
- **ライブフローのアニメーション。** 接続線の光がなめらかに流れ、カードのハイライトと同期します。カードのアニメーション処理も軽くしました。 （#1729、#1732）
- **デスクトップの一覧の区切り線。** ウィジェット、ダッシュボード、Edge Dock の区切り線を控えめにし、項目の多い一覧を見やすくしました。 （#1738）
- **Hermes Agent のアクティビティ。** セッションに最後に記録されたアクティビティ時刻を反映します。ログがある場合はリクエストごとに所要時間と推定コストを計算します。 （#1731）

### 修正
- **ウィジェットの読み込み。** 使用量やセッションの詳細を読み込んでいる間も画面のレイアウトを保ちます。未収集の使用量はダッシュで表示します。 （#1727、#1737、#1740）
- **Edge Dock の使用量の期間。** 対応するローカルまたは同期済みの集計があれば、履歴をオフにしていても今週、過去 7 日、過去 30 日の使用量を確認できます。 （#1728）
- **同期したプロジェクトの内訳。** Node Hub や Cloudflare Worker への同期データがアップロードのサイズ上限に達しても、全期間のプロジェクト内訳を確認できます。 （#1726）
- **同期したモデルの速度。** 同期データがアップロードのサイズ上限に達しても、モデルごとのライブ速度が表示されます。 （#1726）
- **ダッシュボードの推論強度。** ライブフローとセッションで、モデル名の横に記録済みの推論強度を表示します。 （#1730）
- **Windows の Antigravity。** この PC でログイン中のアカウントを自動検出する際にタイムアウトする問題を修正しました。 （#1690）
- **ホームのアクティビティヒートマップ。** 最近の週を表示している状態でウィンドウをリサイズしても、表示位置を保ちます。 （#1705）
- **Tokscale の使用量収集。** 保存済みのツールをスキャナーが受け付けず、互換性の確認にも失敗した場合でも、対応ツールの使用量を引き続き収集します。 （#1202）
<!-- app-update-notes:ja:end -->

## ダウンロード

- **macOS Apple Silicon** — [Token-Monitor-0.101.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.101.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0-x64.dmg)
- **Windows インストーラー** — [Token-Monitor-Setup-0.101.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-Setup-0.101.0.exe)（推奨）
- **Windows ポータブル版** — [Token-Monitor-0.101.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0.exe)（インストール不要）
- **Linux x64** — [Token-Monitor-0.101.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.101.0/Token-Monitor-0.101.0.AppImage)

</details>

</details>
