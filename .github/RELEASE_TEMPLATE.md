# English

## What's changed

<!-- app-update-notes:en:start -->
### Added

- Track local usage from **Raven** and completed Auggie CLI turns from **Augment Code**. (#2203)
- In Settings → Collection → Codex, enable **Collect Codex cloud usage** to record live usage from cloud tasks started in this computer’s ChatGPT desktop app. This experimental option is off by default and does not backfill earlier usage. (#2111)

### Changed

- Fresh installs on **Windows and Linux** show the Token Monitor icon in the system tray by default. (#2209)
- Preferences such as **interface language, currency and Start at login** no longer show reset arrows. (#2211)

### Improved

- Supported versions of **Antigravity CLI** show the signed-in Google account and keep quota history by account. Earlier history without an account stays separate. (#2195)
- When only one **Third-party APIs** account is visible, quota displays such as the Dashboard and macOS widget show its custom name or custom balance profile name. (#2215)
- Full scans can recover **Antigravity** usage from conversation transcripts when database and synced usage are unavailable. (#2210)

### Fixed

- The standalone **Dashboard** follows the Text size and Zoom settings and supports zoom shortcuts. (#2196)
- The collapsed **floating bubble** keeps its size when dragged on a display with fractional scaling. (#2194)
- On **Windows and Linux**, closing the last app window exits the app when only auxiliary surfaces such as Edge Dock are left open. (#2200)
- Completed **Antigravity** `/btw` sessions stop showing as running once completion is detected. (#2208)
- Usage from **MiniMax Code** advisor calls counts under the advisor’s model in the session that made the call. (#2210)
- The **Windows tray popover** opens at full size and stays closed after you dismiss it by clicking the tray icon. (#2213)
<!-- app-update-notes:en:end -->
## Download

> [!NOTE]
> **Windows:** this release is temporarily not code-signed. Updating from within the app works as usual. For a new install, Microsoft Defender SmartScreen may show "Windows protected your PC". Select **More info**, then **Run anyway**.

- **macOS Apple Silicon** — [Token-Monitor-0.112.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-0.112.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.112.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-0.112.0-x64.dmg)
- **Windows Installer** — [Token-Monitor-Setup-0.112.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-Setup-0.112.0.exe)
- **Linux x64** — [Token-Monitor-0.112.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-0.112.0.AppImage)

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

Tokscale is bundled with this app and updated through Token Monitor releases. See **Settings → General → Advanced → Tokscale** for the version and fork build identifier. Tokscale is MIT, open-source: https://github.com/junhoyeo/tokscale

</details>

---

# 中文

## 更新内容

<!-- app-update-notes:zh:start -->
### 新增

- 支持追踪 **Raven** 的本机用量和 **Augment Code** 的 Auggie CLI 已完成轮次的用量。 （#2203）
- 在设置的采集页面中展开 Codex，开启**收集 Codex 云端用量**，即可记录在本机 ChatGPT 桌面应用中发起的云端任务运行时产生的用量。此实验功能默认关闭，不补录此前的用量。 （#2111）

### 变更

- 在 **Windows 和 Linux** 上全新安装时，系统托盘默认显示 Token Monitor 图标。 （#2209）
- **界面语言、货币和登录时启动**等偏好设置不再显示重置箭头。 （#2211）

### 改进

- 受支持的 **Antigravity CLI** 版本会显示当前登录的 Google 账号，并按账号分别记录额度历史。原先未关联账号的历史单独保留。 （#2195）
- 只显示一个**第三方 API** 账号时，仪表板、macOS 小组件等额度界面会显示自定义账号名称或自定义余额配置的名称。 （#2215）
- 缺少可用的数据库记录和同步用量时，全量扫描可从对话记录中补充 **Antigravity** 用量。 （#2210）

### 修复

- **独立仪表板**会应用文字大小和缩放设置，也支持缩放快捷键。 （#2196）
- 在使用非整数缩放的屏幕上拖动折叠后的**浮动气泡**时，气泡不会再越拖越大。 （#2194）
- 在 **Windows 和 Linux** 上关闭最后一个应用窗口后，如果只剩侧边栏等辅助界面，应用会正常退出。 （#2200）
- 检测到 **Antigravity** 的 `/btw` 会话完成后，便会结束运行中状态。 （#2208）
- **MiniMax Code** 顾问调用的用量会按顾问模型计入发起调用的会话。 （#2210）
- **Windows 托盘弹窗**打开时直接显示为完整尺寸，点击托盘图标关闭后不会立即重开。 （#2213）
<!-- app-update-notes:zh:end -->

## 下载

> [!NOTE]
> **Windows：** 本版本暂未进行代码签名。应用内更新不受影响。新安装时，Microsoft Defender SmartScreen 可能显示“Windows 已保护你的电脑”，请点击**更多信息**，再点击**仍要运行**。

- **macOS Apple Silicon** — [Token-Monitor-0.112.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-0.112.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.112.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-0.112.0-x64.dmg)
- **Windows 安装版** — [Token-Monitor-Setup-0.112.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-Setup-0.112.0.exe)
- **Linux x64** — [Token-Monitor-0.112.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-0.112.0.AppImage)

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

Tokscale 已随应用内置，并通过 Token Monitor 发布版本更新。你可以在 **设置 → 常规 → 高级 → Tokscale** 查看版本和 fork 构建标识。Tokscale 是 MIT 开源项目：https://github.com/junhoyeo/tokscale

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

- 支援追蹤 **Raven** 的本機用量，以及 **Augment Code** 的 Auggie CLI 已完成輪次的用量。 （#2203）
- 在設定的採集頁面展開 Codex，開啟**收集 Codex 雲端用量**，即可記錄在本機 ChatGPT 桌面應用程式中發起的雲端任務執行時產生的用量。此實驗功能預設關閉，不補錄先前的用量。 （#2111）

### 變更

- 在 **Windows 與 Linux** 上全新安裝時，系統匣預設顯示 Token Monitor 圖示。 （#2209）
- **介面語言、貨幣和登入時啟動**等偏好設定不再顯示重設箭頭。 （#2211）

### 改進

- 支援的 **Antigravity CLI** 版本會顯示已登入的 Google 帳號，並依帳號分開記錄額度歷史。先前未連結帳號的歷史會獨立保留。 （#2195）
- 只顯示一個**第三方 API** 帳號時，儀表板、macOS 小工具等額度介面會顯示自訂帳號名稱或自訂餘額設定檔的名稱。 （#2215）
- 缺少可用的資料庫記錄及同步用量時，完整掃描可從對話記錄補充 **Antigravity** 用量。 （#2210）

### 修復

- **獨立儀表板**會套用文字大小與縮放設定，也支援縮放快速鍵。 （#2196）
- 在使用非整數縮放的螢幕上拖曳收合的**懸浮氣泡**時，氣泡不會越拖越大。 （#2194）
- 在 **Windows 與 Linux** 上關閉最後一個應用程式視窗後，若只剩側邊欄等輔助介面，應用程式會正常結束。 （#2200）
- 偵測到 **Antigravity** 的 `/btw` 會話完成後，就會結束執行中狀態。 （#2208）
- **MiniMax Code** 顧問呼叫的用量會依顧問模型計入發出呼叫的會話。 （#2210）
- **Windows 系統匣彈出視窗**開啟時直接以完整尺寸顯示，點選系統匣圖示關閉後不會立即重開。 （#2213）
<!-- app-update-notes:zh-TW:end -->

## 下載

> **Windows：** 本版本暫未進行程式碼簽章。應用程式內更新不受影響。新安裝時，Microsoft Defender SmartScreen 可能顯示「Windows 已保護您的電腦」，請點選**其他資訊**，再點選**仍要執行**。

- **macOS Apple Silicon** — [Token-Monitor-0.112.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-0.112.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.112.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-0.112.0-x64.dmg)
- **Windows 安裝版** — [Token-Monitor-Setup-0.112.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-Setup-0.112.0.exe)
- **Linux x64** — [Token-Monitor-0.112.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-0.112.0.AppImage)

</details>

<details>
<summary><strong>한국어</strong></summary>

## 한국어

## 업데이트 내용

<!-- app-update-notes:ko:start -->
### 추가

- **Raven**의 로컬 사용량과 **Augment Code**의 Auggie CLI에서 완료된 턴의 사용량을 추적합니다. (#2203)
- 설정의 수집 항목에서 Codex를 펼치고 **Codex 클라우드 사용량 수집**을 켜면 이 컴퓨터의 ChatGPT 데스크톱 앱에서 시작한 클라우드 작업의 사용량을 실행 중에 기록합니다. 실험 기능으로 기본값은 꺼짐이며 이전 사용량은 소급 집계하지 않습니다. (#2111)

### 변경

- **Windows 및 Linux**에서 새로 설치하면 트레이에 Token Monitor 아이콘이 기본으로 표시됩니다. (#2209)
- **인터페이스 언어, 통화, 로그인 시 시작** 등의 환경설정에서 재설정 화살표를 제거했습니다. (#2211)

### 개선

- 지원되는 **Antigravity CLI** 버전에서는 로그인한 Google 계정을 표시하고 계정별로 한도 기록을 구분합니다. 계정에 연결되지 않은 이전 기록은 별도로 유지됩니다. (#2195)
- **타사 API** 계정이 하나만 표시될 때 대시보드와 macOS 위젯 등의 한도 화면에 사용자가 지정한 계정 이름 또는 맞춤 잔액 프로필 이름이 표시됩니다. (#2215)
- 데이터베이스 기록과 동기화된 사용량을 사용할 수 없을 때 전체 스캔에서 대화 기록에 있는 **Antigravity** 사용량을 반영합니다. (#2210)

### 수정

- 별도의 **대시보드** 창에 텍스트 크기와 확대/축소 설정을 적용하고 확대/축소 단축키를 지원합니다. (#2196)
- 배율이 정수가 아닌 디스플레이에서 접힌 **플로팅 버블**을 끌어도 크기가 커지지 않습니다. (#2194)
- **Windows 및 Linux**에서 마지막 앱 창을 닫았을 때 가장자리 도크 같은 보조 화면만 남아 있으면 앱이 종료됩니다. (#2200)
- **Antigravity**의 `/btw` 세션이 완료된 것으로 확인되면 실행 중 표시가 사라집니다. (#2208)
- **MiniMax Code**의 어드바이저 호출 사용량을 해당 어드바이저 모델로 분류해 호출한 세션에 집계합니다. (#2210)
- **Windows 트레이 팝오버**는 처음부터 제 크기로 열리며, 트레이 아이콘을 눌러 닫았을 때 바로 다시 열리지 않습니다. (#2213)
<!-- app-update-notes:ko:end -->

## 다운로드

> **Windows:** 이번 버전은 일시적으로 코드 서명 없이 제공됩니다. 앱 내 업데이트는 평소처럼 작동합니다. 새로 설치할 때 Microsoft Defender SmartScreen의 "Windows의 PC 보호" 화면이 나타나면 **추가 정보**를 누른 뒤 **실행**을 누르세요.

- **macOS Apple Silicon** — [Token-Monitor-0.112.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-0.112.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.112.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-0.112.0-x64.dmg)
- **Windows 설치 버전** — [Token-Monitor-Setup-0.112.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-Setup-0.112.0.exe)
- **Linux x64** — [Token-Monitor-0.112.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-0.112.0.AppImage)

</details>

<details>
<summary><strong>日本語</strong></summary>

## 日本語

## 更新内容

<!-- app-update-notes:ja:start -->
### 追加

- **Raven** のローカル使用量と、**Augment Code** の Auggie CLI で完了したターンの使用量を集計します。 (#2203)
- 設定の収集セクションで Codex を開き、**Codex クラウドの使用量を収集**を有効にすると、この端末の ChatGPT デスクトップアプリで開始したクラウドタスクの実行中の使用量を記録できます。実験的な機能で、初期設定ではオフです。過去の使用量はさかのぼって集計しません。 (#2111)

### 変更

- **Windows と Linux** に新規インストールすると、初期設定ではトレイに Token Monitor のアイコンが表示されます。 (#2209)
- **表示言語、通貨、ログイン時に起動**などの設定からリセット矢印を削除しました。 (#2211)

### 改善

- 対応する **Antigravity CLI** では、ログイン中の Google アカウントを表示し、アカウントごとに上限履歴を記録します。アカウントにひも付いていない過去の履歴は別に保持されます。 (#2195)
- **サードパーティ API** の表示対象が 1 アカウントの場合、ダッシュボードや macOS ウィジェットなどの上限表示に、設定したアカウント名またはカスタム残高のプロファイル名を表示します。 (#2215)
- データベースの記録と同期済みの使用量がない場合、全体スキャンで会話ログから **Antigravity** の使用量を取得できます。 (#2210)

### 修正

- 独立した **ダッシュボード** ウィンドウにも文字サイズとズームの設定が反映され、ズームのショートカットが使えます。 (#2196)
- 表示倍率が整数ではない画面でも、折りたたんだ**フローティングバブル**をドラッグしたときに大きくなりません。 (#2194)
- **Windows と Linux** で最後のアプリウィンドウを閉じたとき、エッジドックなどの補助画面だけが残っている場合はアプリが終了します。 (#2200)
- **Antigravity** の `/btw` セッションの完了を検出すると、実行中の表示が消えます。 (#2208)
- **MiniMax Code** のアドバイザー使用量は、呼び出したセッションにアドバイザー側のモデルの使用量として計上します。 (#2210)
- **Windows のトレイポップオーバー**は最初から通常の大きさで開き、トレイアイコンで閉じた直後に開き直すことがなくなりました。 (#2213)
<!-- app-update-notes:ja:end -->

## ダウンロード

> **Windows:** このリリースは一時的にコード署名なしで提供しています。アプリ内アップデートは通常どおり利用できます。新規インストール時に Microsoft Defender SmartScreen の「Windows によって PC が保護されました」が表示された場合は、**詳細情報**を選び、**実行**を選んでください。

- **macOS Apple Silicon** — [Token-Monitor-0.112.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-0.112.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.112.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-0.112.0-x64.dmg)
- **Windows インストーラー** — [Token-Monitor-Setup-0.112.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-Setup-0.112.0.exe)
- **Linux x64** — [Token-Monitor-0.112.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.112.0/Token-Monitor-0.112.0.AppImage)

</details>

</details>

<details>
<summary><strong>Full Changelog:</strong> <a href="https://github.com/Javis603/token-monitor/compare/v0.111.0...v0.112.0">v0.111.0...v0.112.0</a></summary>

<!-- github-generated-release-notes -->

</details>
