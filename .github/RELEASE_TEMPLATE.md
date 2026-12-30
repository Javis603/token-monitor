# English

## What's changed

<!-- app-update-notes:en:start -->
### Added

- **Live Flow** shows subagents as branches of their parent session and lists their token usage and the device they run on. (#2384, #2385)
- When **T3 Code** delegates work to another device, the subagent appears under its parent session. Update both the Hub and the device running the subagent to use this feature. (#2385)
- You can now check this week’s **community leaderboard** in the app, too. (#2399)

### Changed

- **Token Monitor** has a new app icon. (#2345)
- Automatic **leaderboard** uploads now send changes about every 5 minutes while the board is visible and every 25 minutes in the background. (#2396)

### Improved

- In **Dashboard Overview**, scroll past the first 12 sessions to see the rest of the selected period. (#2350)
- In **Live Flow**, running sessions keep their order as usage changes. Expand the chart to see more detail. (#2400, #2403, #2407)
- The **leaderboard** keeps your scroll position when rankings refresh. (#2367)
- The **community leaderboard** now transfers less data and makes fewer duplicate requests. (#2367, #2389, #2396)

### Fixed

- **T3 Code** sessions waiting for approval or a reply no longer appear to be running. (#2391)
- Slow **WSL** scans no longer hold up local Windows usage updates. (#2324)
- **DeepSeek** spending history is preserved when the balance reaches zero. (#2316)
- Saving a **custom model price** no longer brings back deleted prices or closes a newer draft. (#2320)
- Finished **Antigravity** subagents no longer appear to be running for up to 10 more minutes. (#2310)
- The **leaderboard** now counts CC Mirror usage under Claude instead of Other tools. (#2366)
<!-- app-update-notes:en:end -->
## Download

> [!NOTE]
> **Windows:** this release is temporarily not code-signed. Updating from within the app works as usual. For a new install, Microsoft Defender SmartScreen may show "Windows protected your PC". Select **More info**, then **Run anyway**.

- **macOS Apple Silicon** — [Token-Monitor-0.116.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-0.116.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.116.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-0.116.0-x64.dmg)
- **Windows Installer** — [Token-Monitor-Setup-0.116.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-Setup-0.116.0.exe)
- **Linux x64** — [Token-Monitor-0.116.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-0.116.0.AppImage)

<details>
<summary><strong>First launch and other notes</strong></summary>

### First launch

**macOS:** the app is Developer ID-signed and notarized by Apple. Open the `.dmg`, then drag Token Monitor to Applications.

**Windows:** run the installer. If "Windows protected your PC" appears, see the note above.

**Linux:** mark the AppImage executable, then run it:

```bash
chmod +x Token-Monitor-*.AppImage
./Token-Monitor-*.AppImage
```

### Other notes

Other platforms are not pre-built — run from source per the [README](https://github.com/Javis603/token-monitor#readme). The macOS `.zip` is the same app repackaged; ignore it unless you specifically need it.

### tokscale dependency

Tokscale is bundled with this app and updated through Token Monitor releases. See **Settings → General → Advanced → Tokscale** for the installed version and bundled build. Tokscale is MIT, open-source: https://github.com/junhoyeo/tokscale

</details>

---

# 中文

## 更新内容

<!-- app-update-notes:zh:start -->
### 新增

- **实时流向**以分支形式显示主会话下的子代理，并标出各自的 Tokens 用量和运行设备。 （#2384、#2385）
- **T3 Code** 分派到其他设备的子代理会归入主会话。请同时更新 Hub 和运行子代理的设备。 （#2385）
- 现在也可以在 App 的**社区排行榜**查看本周排名。 （#2399）

### 变更

- **Token Monitor** 换上了全新图标。 （#2345）
- **排行榜**打开时约每 5 分钟自动上传一次用量变化，转到后台后约每 25 分钟上传一次。 （#2396）

### 改进

- 在仪表板的**总览**中，可滚动查看所选时段的会话，不再限于前 12 条。 （#2350）
- 在**实时流向**中，运行中的会话不再随用量变化重新排序。展开图表即可查看更多详情。 （#2400、#2403、#2407）
- **排行榜**刷新后会保留当前滚动位置。 （#2367）
- **社区排行榜**减少了不必要的数据传输和重复请求。 （#2367、#2389、#2396）

### 修复

- 等待批准或回复的 **T3 Code** 会话不再显示为运行中。 （#2391）
- **WSL** 扫描较慢时，Windows 本机用量也能及时更新。 （#2324）
- **DeepSeek** 余额归零后仍会保留消费记录。 （#2316）
- 保存**自定义模型单价**时，不会再恢复已删除的价格或关闭正在编辑的新草稿。 （#2320）
- **Antigravity** 子代理结束后，不会再继续显示为运行中长达 10 分钟。 （#2310）
- **排行榜**现在将 CC Mirror 用量计入 Claude，不再归入其他工具。 （#2366）
<!-- app-update-notes:zh:end -->

## 下载

> [!NOTE]
> **Windows：** 本版本暂未进行代码签名。应用内更新不受影响。新安装时，Microsoft Defender SmartScreen 可能显示“Windows 已保护你的电脑”，请点击**更多信息**，再点击**仍要运行**。

- **macOS Apple Silicon** — [Token-Monitor-0.116.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-0.116.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.116.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-0.116.0-x64.dmg)
- **Windows 安装版** — [Token-Monitor-Setup-0.116.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-Setup-0.116.0.exe)
- **Linux x64** — [Token-Monitor-0.116.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-0.116.0.AppImage)

<details>
<summary><strong>首次启动与其他说明</strong></summary>

### 首次启动

**macOS：** 应用已使用 Developer ID 签名并通过 Apple 公证。打开 `.dmg`，然后把 Token Monitor 拖到 Applications。

**Windows：** 运行安装程序即可。如出现“Windows 已保护你的电脑”，请参考上方说明。

**Linux：** 先给 AppImage 执行权限，然后运行：

```bash
chmod +x Token-Monitor-*.AppImage
./Token-Monitor-*.AppImage
```

### 其他说明

其他平台暂不提供预构建版本，请参考 [README](https://github.com/Javis603/token-monitor#readme) 从源码运行。macOS 的 `.zip` 只是同一个 app 的重新打包版本，除非你明确需要，否则可以忽略。

### tokscale 依赖

Tokscale 已随应用内置，并通过 Token Monitor 发布版本更新。你可以在 **设置 → 常规 → 高级 → Tokscale** 查看已安装的版本和随附构建信息。Tokscale 是 MIT 开源项目：https://github.com/junhoyeo/tokscale

</details>

---

<details>
<summary>繁體中文 · 한국어 · 日本語</summary>

<details>
<summary><strong>繁體中文</strong></summary>

## 繁體中文

## 更新內容

<!-- app-update-notes:zh-TW:start -->
### 新增

- **即時流向**以分支呈現主會話下的子代理，並標示各自的 Tokens 用量與執行裝置。 （#2384、#2385）
- **T3 Code** 指派到其他裝置的子代理會歸入主會話。請一併更新 Hub 與執行子代理的裝置。 （#2385）
- 現在也可以在 App 的**社群排行榜**查看本週排名。 （#2399）

### 變更

- **Token Monitor** 換上全新圖示。 （#2345）
- **排行榜**顯示時約每 5 分鐘自動上傳一次用量變化，切到背景後約每 25 分鐘上傳一次。 （#2396）

### 改進

- 在儀表板的**總覽**中，可捲動查看所選時段的會話，不再限於前 12 筆。 （#2350）
- **即時流向**中執行中的會話不再隨用量變化重新排序。展開圖表即可查看更多細節。 （#2400、#2403、#2407）
- **排行榜**重新整理後會保留目前的捲動位置。 （#2367）
- **社群排行榜**減少了不必要的資料傳輸與重複請求。 （#2367、#2389、#2396）

### 修復

- 等待核准或回覆的 **T3 Code** 會話不再顯示為執行中。 （#2391）
- **WSL** 掃描較慢時，Windows 本機用量仍可及時更新。 （#2324）
- **DeepSeek** 餘額歸零後仍會保留消費紀錄。 （#2316）
- 儲存**自訂模型單價**時，不會再還原已刪除的價格或關閉正在編輯的新草稿。 （#2320）
- **Antigravity** 子代理結束後，不會再持續顯示為執行中長達 10 分鐘。 （#2310）
- **排行榜**現在將 CC Mirror 用量計入 Claude，不再歸入其他工具。 （#2366）
<!-- app-update-notes:zh-TW:end -->

## 下載

> **Windows：** 本版本暫未進行程式碼簽章。應用程式內更新不受影響。新安裝時，Microsoft Defender SmartScreen 可能顯示「Windows 已保護您的電腦」，請點選**其他資訊**，再點選**仍要執行**。

- **macOS Apple Silicon** — [Token-Monitor-0.116.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-0.116.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.116.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-0.116.0-x64.dmg)
- **Windows 安裝版** — [Token-Monitor-Setup-0.116.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-Setup-0.116.0.exe)
- **Linux x64** — [Token-Monitor-0.116.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-0.116.0.AppImage)

</details>

<details>
<summary><strong>한국어</strong></summary>

## 한국어

## 업데이트 내용

<!-- app-update-notes:ko:start -->
### 추가

- **실시간 흐름**에서 상위 세션에 연결된 하위 에이전트별로 토큰 사용량과 실행 기기를 볼 수 있습니다. (#2384, #2385)
- **T3 Code**가 다른 기기에 맡긴 작업도 상위 세션 아래에 표시됩니다. Hub와 하위 에이전트를 실행하는 기기를 모두 업데이트하세요. (#2385)
- 앱의 **커뮤니티 순위표**에서도 이번 주 순위를 확인할 수 있습니다. (#2399)

### 변경

- **Token Monitor**의 앱 아이콘이 새로워졌습니다. (#2345)
- **순위표**를 보는 동안에는 약 5분마다, 백그라운드에서는 약 25분마다 변경된 사용량을 자동으로 업로드합니다. (#2396)

### 개선

- 대시보드 **개요**에서 세션 목록을 스크롤하면 처음 12개 이후의 세션도 볼 수 있습니다. (#2350)
- **실시간 흐름**에서 사용량이 바뀌어도 실행 중인 세션의 순서가 유지됩니다. 차트를 펼치면 더 자세히 볼 수 있습니다. (#2400, #2403, #2407)
- **순위표**가 갱신되어도 스크롤 위치가 유지됩니다. (#2367)
- **커뮤니티 순위표**에서 불필요한 데이터 전송과 중복 요청을 줄였습니다. (#2367, #2389, #2396)

### 수정

- 승인이나 답변을 기다리는 **T3 Code** 세션이 더 이상 실행 중으로 표시되지 않습니다. (#2391)
- **WSL** 스캔이 느려도 Windows 자체 사용량은 계속 갱신됩니다. (#2324)
- **DeepSeek** 잔액이 0이 되어도 지출 내역이 유지됩니다. (#2316)
- **사용자 지정 모델 가격**을 저장해도 삭제한 가격이 되살아나거나 새로 작성 중인 초안이 닫히지 않습니다. (#2320)
- 종료된 **Antigravity** 하위 에이전트가 최대 10분간 실행 중으로 표시되던 문제를 수정했습니다. (#2310)
- **순위표**에서 CC Mirror 사용량이 기타 도구 대신 Claude로 집계됩니다. (#2366)
<!-- app-update-notes:ko:end -->

## 다운로드

> **Windows:** 이번 버전은 일시적으로 코드 서명 없이 제공됩니다. 앱 내 업데이트는 평소처럼 작동합니다. 새로 설치할 때 Microsoft Defender SmartScreen의 "Windows의 PC 보호" 화면이 나타나면 **추가 정보**를 누른 뒤 **실행**을 누르세요.

- **macOS Apple Silicon** — [Token-Monitor-0.116.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-0.116.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.116.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-0.116.0-x64.dmg)
- **Windows 설치 버전** — [Token-Monitor-Setup-0.116.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-Setup-0.116.0.exe)
- **Linux x64** — [Token-Monitor-0.116.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-0.116.0.AppImage)

</details>

<details>
<summary><strong>日本語</strong></summary>

## 日本語

## 更新内容

<!-- app-update-notes:ja:start -->
### 追加

- **ライブフロー**で親セッションから分岐したサブエージェントごとに、トークン使用量と実行中のデバイスを確認できます。 (#2384, #2385)
- **T3 Code** が別のデバイスに作業を委ねた場合も、サブエージェントが親セッションの下に表示されます。Hub とサブエージェントの実行先を両方更新してください。 (#2385)
- アプリの**コミュニティランキング**でも今週の順位を確認できます。 (#2399)

### 変更

- **Token Monitor** のアプリアイコンが新しくなりました。 (#2345)
- **ランキング**の表示中は約5分ごと、バックグラウンドでは約25分ごとに使用量の変化を自動でアップロードします。 (#2396)

### 改善

- ダッシュボードの**概要**でセッション一覧をスクロールすると、選択期間の13件目以降も確認できます。 (#2350)
- **ライブフロー**で使用量が変わっても、実行中のセッションの並び順が変わらなくなりました。グラフを広げると詳細を確認できます。 (#2400, #2403, #2407)
- **ランキング**が更新されてもスクロール位置が保たれます。 (#2367)
- **コミュニティランキング**で不要なデータ転送と重複するリクエストを減らしました。 (#2367, #2389, #2396)

### 修正

- 承認や回答を待っている **T3 Code** のセッションが実行中と表示される問題を修正しました。 (#2391)
- **WSL** のスキャンに時間がかかっても、Windows 側の使用量は更新されます。 (#2324)
- **DeepSeek** の残高がゼロになっても支出履歴が保持されます。 (#2316)
- **カスタムモデル価格**を保存したときに、削除済みの価格が復活したり、編集中の新しい下書きが閉じたりする問題を修正しました。 (#2320)
- 終了した **Antigravity** のサブエージェントが最長10分間実行中と表示される問題を修正しました。 (#2310)
- **ランキング**で CC Mirror の使用量がその他のツールではなく Claude に集計されます。 (#2366)
<!-- app-update-notes:ja:end -->

## ダウンロード

> **Windows:** このリリースは一時的にコード署名なしで提供しています。アプリ内アップデートは通常どおり利用できます。新規インストール時に Microsoft Defender SmartScreen の「Windows によって PC が保護されました」が表示された場合は、**詳細情報**を選び、**実行**を選んでください。

- **macOS Apple Silicon** — [Token-Monitor-0.116.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-0.116.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.116.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-0.116.0-x64.dmg)
- **Windows インストーラー** — [Token-Monitor-Setup-0.116.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-Setup-0.116.0.exe)
- **Linux x64** — [Token-Monitor-0.116.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.116.0/Token-Monitor-0.116.0.AppImage)

</details>

</details>

<details>
<summary><strong>Full Changelog:</strong> <a href="https://github.com/Javis603/token-monitor/compare/v0.115.0...v0.116.0">v0.115.0...v0.116.0</a></summary>

<!-- github-generated-release-notes -->

</details>
