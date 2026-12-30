# English

## What's changed

<!-- app-update-notes:en:start -->
### Added

- **System monitor** shows live CPU, memory, GPU, network and disk activity in the Dashboard, along with the apps using the most resources. This experimental feature is off by default. Turn it on in **Settings → General → Experimental features**. (#2118)
- You can also **check the system status of your other computers** from the same Dashboard. Update the Hub and each device first, then turn on **Share totals with Hub** on the computers you want to see. Process names stay on the device. (#2118, #2435)
- **System monitor** readings can also be added to **Home** and **Edge Dock**. (#2118)
- You can now save your **yearly recap** as a video in portrait, square or landscape. (#2398)
- **Rank trends** replays how up to 50 people on the monthly or all-time leaderboard moved over the last 14 days. (#2441, #2446)
- On Linux, **Hide taskbar icon** is now available in X11 and XWayland sessions. (#2425)

### Changed

- In **Live Flow**, a main session's card lists only the models used in its own conversation. Context usage has moved to the hover details. (#2415)
- The **macOS** installer window has a new design. (#2430)

### Improved

- **Live Flow** keeps more running subagents and devices visible before grouping them. (#2412)
- Cards in the **Dashboard** move smoothly when you switch between Live Flow, 2D and 3D. (#2428)
- File watching and the **Hub** use less memory, and large session histories load faster. (#2251, #2374, #2377, #2378, #2379)
- The **community leaderboard** makes fewer requests when you browse and refresh rankings. (#2411, #2419)

### Fixed

- Ended sessions in **Live Flow** no longer swap places when late usage arrives. (#2432)
- Partial history at startup or newly filled missing days no longer cause a **leaderboard** account to be held for review by mistake. (#2361, #2416)
- On **Linux**, the Dashboard, quota history and setup windows no longer lose their transparent background or rounded corners. (#2421)
<!-- app-update-notes:en:end -->
## Download

> [!NOTE]
> **Windows:** this release is temporarily not code-signed. Updating from within the app works as usual. For a new install, Microsoft Defender SmartScreen may show "Windows protected your PC". Select **More info**, then **Run anyway**.

- **macOS Apple Silicon** — [Token-Monitor-0.117.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-0.117.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.117.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-0.117.0-x64.dmg)
- **Windows Installer** — [Token-Monitor-Setup-0.117.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-Setup-0.117.0.exe)
- **Linux x64** — [Token-Monitor-0.117.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-0.117.0.AppImage)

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

- **系统监控**可在仪表板中实时显示 CPU、内存、GPU、网络和磁盘活动，以及占用资源最多的应用。此实验性功能默认关闭，可在**设置 → 常规 → 实验性功能**中开启。 （#2118）
- 你也可以在同一个仪表板**查看其他电脑的系统状态**。请先更新 Hub 和各台设备，再在要查看的电脑上开启**分享总读数到 Hub**。进程名称仅保留在本机。 （#2118、#2435）
- **系统监控**的读数也可以添加到**主页**和**侧边栏**。 （#2118）
- **年度回顾**现在可以保存为竖屏、方形或横屏视频。 （#2398）
- **名次走势**可回放本月或累计排行榜中最多 50 人在最近 14 天的排名变化。 （#2441、#2446）
- Linux 的 X11 和 XWayland 会话现在支持**隐藏任务栏图标**。 （#2425）

### 变更

- **实时流向**的主会话卡片只列出主对话使用的模型，上下文用量改为在悬停详情中显示。 （#2415）
- **macOS** 安装窗口换上了新设计。 （#2430）

### 改进

- **实时流向**会尽量显示更多运行中的子代理和设备，放不下时才合并。 （#2412）
- 在**仪表板**中切换实时流向、2D 和 3D 时，下方卡片会平滑移动。 （#2428）
- 文件监视和 **Hub** 占用的内存更少，大量会话历史的加载速度也更快。 （#2251、#2374、#2377、#2378、#2379）
- 浏览和刷新**社区排行榜**时，发出的请求更少。 （#2411、#2419）

### 修复

- **实时流向**中已结束的会话不再因用量延迟更新而互换位置。 （#2432）
- 启动时历史记录尚未完整，或补上缺少的日期时，**排行榜**账号不会再因此被误判为需要审核。 （#2361、#2416）
- 在 **Linux** 上，仪表板、额度历史和引导窗口不再丢失透明背景或圆角。 （#2421）
<!-- app-update-notes:zh:end -->

## 下载

> [!NOTE]
> **Windows：** 本版本暂未进行代码签名。应用内更新不受影响。新安装时，Microsoft Defender SmartScreen 可能显示“Windows 已保护你的电脑”，请点击**更多信息**，再点击**仍要运行**。

- **macOS Apple Silicon** — [Token-Monitor-0.117.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-0.117.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.117.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-0.117.0-x64.dmg)
- **Windows 安装版** — [Token-Monitor-Setup-0.117.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-Setup-0.117.0.exe)
- **Linux x64** — [Token-Monitor-0.117.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-0.117.0.AppImage)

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

- **系統監控**可在儀表板即時顯示 CPU、記憶體、GPU、網路與磁碟活動，以及占用最多資源的應用程式。這項實驗性功能預設關閉，可在**設定 → 一般 → 實驗性功能**開啟。 （#2118）
- 你也可以在同一個儀表板**查看其他電腦的系統狀態**。請先更新 Hub 與各台裝置，再在要查看的電腦上開啟**分享總讀數到 Hub**。程序名稱只保留在本機。 （#2118、#2435）
- **系統監控**的讀數也可以加到**主頁**與**側邊欄**。 （#2118）
- **年度回顧**現在可以儲存為直式、方形或橫式影片。 （#2398）
- **名次走勢**可重播本月或累計排行榜中最多 50 人在最近 14 天的排名變化。 （#2441、#2446）
- Linux 的 X11 與 XWayland 工作階段現在支援**隱藏工作列圖示**。 （#2425）

### 變更

- **即時流向**的主會話卡片只列出主對話使用的模型，上下文用量改在懸停詳情中顯示。 （#2415）
- **macOS** 安裝視窗換上新設計。 （#2430）

### 改進

- **即時流向**會盡量顯示更多執行中的子代理與裝置，放不下時才合併。 （#2412）
- 在**儀表板**切換即時流向、2D 與 3D 時，下方卡片會平滑移動。 （#2428）
- 檔案監看與 **Hub** 占用的記憶體更少，大量會話歷史的載入速度也更快。 （#2251、#2374、#2377、#2378、#2379）
- 瀏覽與重新整理**社群排行榜**時，發出的請求更少。 （#2411、#2419）

### 修復

- **即時流向**中已結束的會話不再因用量延遲更新而互換位置。 （#2432）
- 啟動時歷史紀錄尚未完整，或補上缺少的日期時，**排行榜**帳號不會再因此被誤判為需要審核。 （#2361、#2416）
- 在 **Linux** 上，儀表板、額度歷史與引導視窗不再失去透明背景或圓角。 （#2421）
<!-- app-update-notes:zh-TW:end -->

## 下載

> **Windows：** 本版本暫未進行程式碼簽章。應用程式內更新不受影響。新安裝時，Microsoft Defender SmartScreen 可能顯示「Windows 已保護您的電腦」，請點選**其他資訊**，再點選**仍要執行**。

- **macOS Apple Silicon** — [Token-Monitor-0.117.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-0.117.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.117.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-0.117.0-x64.dmg)
- **Windows 安裝版** — [Token-Monitor-Setup-0.117.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-Setup-0.117.0.exe)
- **Linux x64** — [Token-Monitor-0.117.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-0.117.0.AppImage)

</details>

<details>
<summary><strong>한국어</strong></summary>

## 한국어

## 업데이트 내용

<!-- app-update-notes:ko:start -->
### 추가

- **시스템 모니터**를 켜면 대시보드에서 CPU, 메모리, GPU, 네트워크, 디스크 활동과 리소스를 많이 쓰는 앱을 실시간으로 볼 수 있습니다. 이 실험적 기능은 기본적으로 꺼져 있으며 **설정 → 일반 → 실험적 기능**에서 켤 수 있습니다. (#2118)
- 같은 대시보드에서 **다른 컴퓨터의 시스템 상태**도 확인할 수 있습니다. 먼저 Hub와 각 기기를 업데이트한 뒤, 확인할 컴퓨터에서 **Hub에 합계 공유**를 켜세요. 프로세스 이름은 해당 기기에만 남습니다. (#2118, #2435)
- **시스템 모니터**의 수치를 **홈**과 **가장자리 도크**에도 추가할 수 있습니다. (#2118)
- **연간 회고**를 세로, 정사각형, 가로 영상으로 저장할 수 있습니다. (#2398)
- **순위 추이**에서 월간 또는 전체 기간 순위표에 오른 최대 50명의 최근 14일 순위 변화를 재생할 수 있습니다. (#2441, #2446)
- Linux의 X11 및 XWayland 세션에서도 **작업 표시줄 아이콘 숨기기**를 사용할 수 있습니다. (#2425)

### 변경

- **실시간 흐름**의 상위 세션 카드에는 해당 대화에서 사용한 모델만 표시됩니다. 컨텍스트 사용량은 마우스 오버 정보에서 확인할 수 있습니다. (#2415)
- **macOS** 설치 창의 디자인이 새로워졌습니다. (#2430)

### 개선

- **실시간 흐름**에서 실행 중인 하위 에이전트와 기기를 더 많이 표시하고, 공간이 부족할 때만 묶습니다. (#2412)
- **대시보드**에서 실시간 흐름, 2D, 3D를 전환할 때 아래 카드가 부드럽게 움직입니다. (#2428)
- 파일 감시와 **Hub**의 메모리 사용량이 줄고, 많은 세션 기록을 더 빠르게 불러옵니다. (#2251, #2374, #2377, #2378, #2379)
- **커뮤니티 순위표**를 둘러보거나 새로 고칠 때 보내는 요청이 줄었습니다. (#2411, #2419)

### 수정

- **실시간 흐름**에서 종료된 세션의 순서가 뒤늦게 반영된 사용량 때문에 바뀌지 않습니다. (#2432)
- 시작할 때 기록이 아직 완전하지 않거나 빠진 날짜를 채웠다는 이유로 **순위표** 계정이 검토 대상으로 잘못 보류되던 문제를 수정했습니다. (#2361, #2416)
- **Linux**에서 대시보드, 한도 기록, 설정 안내 창의 투명 배경이나 둥근 모서리가 사라지던 문제를 수정했습니다. (#2421)
<!-- app-update-notes:ko:end -->

## 다운로드

> **Windows:** 이번 버전은 일시적으로 코드 서명 없이 제공됩니다. 앱 내 업데이트는 평소처럼 작동합니다. 새로 설치할 때 Microsoft Defender SmartScreen의 "Windows의 PC 보호" 화면이 나타나면 **추가 정보**를 누른 뒤 **실행**을 누르세요.

- **macOS Apple Silicon** — [Token-Monitor-0.117.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-0.117.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.117.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-0.117.0-x64.dmg)
- **Windows 설치 버전** — [Token-Monitor-Setup-0.117.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-Setup-0.117.0.exe)
- **Linux x64** — [Token-Monitor-0.117.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-0.117.0.AppImage)

</details>

<details>
<summary><strong>日本語</strong></summary>

## 日本語

## 更新内容

<!-- app-update-notes:ja:start -->
### 追加

- **システムモニター**を使うと、CPU、メモリ、GPU、ネットワーク、ディスクの状況と、リソースを多く使っているアプリをダッシュボードでリアルタイムに確認できます。この実験的な機能は初期設定ではオフです。**設定 → 一般 → 実験的な機能**でオンにできます。 (#2118)
- 同じダッシュボードで**ほかのコンピューターのシステム状況**も確認できます。先に Hub と各デバイスを更新してから、確認したいコンピューターで**合計を Hub に共有**をオンにしてください。プロセス名は各デバイスの外に送信されません。 (#2118, #2435)
- **システムモニター**の数値は**ホーム**と**エッジドック**にも追加できます。 (#2118)
- **年間の振り返り**を縦長、正方形、横長の動画として保存できるようになりました。 (#2398)
- **順位の推移**で、月間または全期間ランキングの最大50人について、直近14日間の順位の動きを再生できます。 (#2441, #2446)
- Linux の X11 と XWayland のセッションでも**タスクバーアイコンを非表示**を使えるようになりました。 (#2425)

### 変更

- **ライブフロー**の親セッションのカードには、その会話で使ったモデルだけが表示されます。コンテキスト使用量はホバー詳細で確認できます。 (#2415)
- **macOS** のインストール画面を新しいデザインにしました。 (#2430)

### 改善

- **ライブフロー**で、実行中のサブエージェントとデバイスをより多く表示し、収まらない分だけをまとめるようになりました。 (#2412)
- **ダッシュボード**でライブフロー、2D、3D を切り替えると、下のカードが滑らかに動きます。 (#2428)
- ファイル監視と **Hub** のメモリ使用量を減らし、大量のセッション履歴をより速く読み込めるようにしました。 (#2251, #2374, #2377, #2378, #2379)
- **コミュニティランキング**の閲覧時と更新時のリクエストを減らしました。 (#2411, #2419)

### 修正

- **ライブフロー**で、使用量が遅れて反映されたときに終了済みセッションの並び順が入れ替わる問題を修正しました。 (#2432)
- 起動時に履歴が揃っていない場合や、欠けていた日付を補った場合に、**ランキング**のアカウントが誤って審査待ちになる問題を修正しました。 (#2361, #2416)
- **Linux** で、ダッシュボード、上限の履歴、初期設定の各ウィンドウの透明な背景や角丸が失われる問題を修正しました。 (#2421)
<!-- app-update-notes:ja:end -->

## ダウンロード

> **Windows:** このリリースは一時的にコード署名なしで提供しています。アプリ内アップデートは通常どおり利用できます。新規インストール時に Microsoft Defender SmartScreen の「Windows によって PC が保護されました」が表示された場合は、**詳細情報**を選び、**実行**を選んでください。

- **macOS Apple Silicon** — [Token-Monitor-0.117.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-0.117.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.117.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-0.117.0-x64.dmg)
- **Windows インストーラー** — [Token-Monitor-Setup-0.117.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-Setup-0.117.0.exe)
- **Linux x64** — [Token-Monitor-0.117.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.117.0/Token-Monitor-0.117.0.AppImage)

</details>

</details>

<details>
<summary><strong>Full Changelog:</strong> <a href="https://github.com/Javis603/token-monitor/compare/v0.116.0...v0.117.0">v0.116.0...v0.117.0</a></summary>

<!-- github-generated-release-notes -->

</details>
