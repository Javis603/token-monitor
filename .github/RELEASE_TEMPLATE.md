# English

## What's changed

<!-- app-update-notes:en:start -->
### Added

- **Edge Dock** can now sit on any of the four screen edges. Drag it past a corner to carry it onto the next edge, or choose **Top** or **Bottom** in Settings or the tray menu. (#2455, #2461)
- **Vercel AI Gateway** limits show your Gateway Credits, Token Pass allowance and 5-hour limit. Add a standard AI Gateway API key in **AI Tool Limits**. (#2234)
- You can now save several **Antigravity CLI** accounts, see the limits of each one and switch between them from Limits. Reopen running CLI sessions after switching. (#2041)
- Saved **Antigravity CLI** accounts can also be switched from **Edge Dock** and the tray menu. (#2453)
- **System monitor** now shows used and available storage in the Dashboard and on Home. You can also add a **Storage** ring to Edge Dock. (#2469)

### Changed

- Unless you have chosen otherwise, **Edge Dock** and the **Notch Panel** now show the **Antigravity** account your CLI is signed in to instead of the one with the lowest remaining quota. (#2453)

### Improved

- On **Windows**, Token Monitor uses less memory after ten minutes in the background with **Tray-only mode** on and the tray set to **Icon only**. (#2330)
- Syncing with the **Hub** uses less CPU on both the Hub and your devices when most of the history is unchanged. (#2375)
- Account names in **AI Tool Limits** settings have more room and stay on one line. (#2459)
- **Tools** and **Models** on Home keep the decimal in shortened token counts, so 60M now reads 60.0M. (#2406)

### Fixed

- The check mark on a finished session no longer flickers on and off while its app or terminal stays open. (#2450)
- **OpenCode** subagents now appear under their parent session instead of as separate sessions. (#2454)
- Settings now count automatically detected **Codex** and **WorkBuddy** accounts as connected. (#2402)
- Text and images in the collapsed **Floating Bubble** are no longer cut off on high-DPI or zoomed displays. (#2456)
- On **Windows 11**, an open **Edge Dock** card no longer blocks clicks on the apps above and below it. (#2471)
- On **Windows 11**, the glass background of **Edge Dock** comes back after a failure and flickers much less when you pull the dock off a screen edge. (#2461)
- On **Windows**, saving settings, credentials or plugin changes now retries when a file is briefly locked instead of failing right away. (#2281)
- On **Linux** with Wayland, the AppImage no longer leaves an extra process and mount running after launch. (#2414)
<!-- app-update-notes:en:end -->
## Download

> [!NOTE]
> **Windows:** this release is temporarily not code-signed. Updating from within the app works as usual. For a new install, Microsoft Defender SmartScreen may show "Windows protected your PC". Select **More info**, then **Run anyway**.

- **macOS Apple Silicon** — [Token-Monitor-0.118.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-0.118.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.118.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-0.118.0-x64.dmg)
- **Windows Installer** — [Token-Monitor-Setup-0.118.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-Setup-0.118.0.exe)
- **Linux x64** — [Token-Monitor-0.118.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-0.118.0.AppImage)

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

- **侧边栏**现在可以停靠在屏幕的任意一边。拖过角落即可移到相邻的一边，也可以在设置或托盘菜单中选择**顶部**或**底部**。 （#2455、#2461）
- 新增 **Vercel AI Gateway** 额度，可查看 Gateway Credits、Token Pass 额度和 5 小时限额。在 **AI 工具额度**中添加标准 AI Gateway API 密钥即可使用。 （#2234）
- 现在可以保存多个 **Antigravity CLI** 账号，在额度页查看各账号的额度并直接切换。切换后请重新打开正在运行的 CLI 会话。 （#2041）
- 已保存的 **Antigravity CLI** 账号也可以从**侧边栏**和托盘菜单切换。 （#2453）
- **系统监控**现在会在仪表板和主页显示已用和可用的存储空间，也可以在侧边栏添加**存储空间**圆环。 （#2469）

### 变更

- 如果你没有另行选择，**侧边栏**和**刘海面板**现在会显示 CLI 当前登录的 **Antigravity** 账号，而不是剩余额度最少的账号。 （#2453）

### 改进

- 在 **Windows** 上开启**仅托盘显示**，并将托盘设为**只显示图标**时，Token Monitor 在后台停留十分钟后会占用更少内存。 （#2330）
- 大部分历史记录没有变化时，与 **Hub** 同步会减少 Hub 和各台设备的 CPU 占用。 （#2375）
- **AI 工具额度**设置中的账号名称有了更多显示空间，并保持在一行内。 （#2459）
- 主页的**工具**和**模型**在缩写 Token 数量时会保留小数，例如 60M 现在显示为 60.0M。 （#2406）

### 修复

- 应用或终端保持打开时，已完成会话的对勾不再反复消失和出现。 （#2450）
- **OpenCode** 的子代理现在会归入主会话，不再显示为单独的会话。 （#2454）
- 设置现在会将自动检测到的 **Codex** 和 **WorkBuddy** 账号计为已连接。 （#2402）
- 在高 DPI 或缩放显示的屏幕上，收起的**悬浮小窗**不再截断文字和图片。 （#2456）
- 在 **Windows 11** 上，打开**侧边栏**卡片时，不再挡住对卡片上方和下方其他应用的点击。 （#2471）
- 在 **Windows 11** 上，**侧边栏**的玻璃背景出错后可以恢复，从屏幕边缘拖离时的闪烁也大幅减少。 （#2461）
- 在 **Windows** 上保存设置、凭据或插件更改时，如果文件被短暂占用，现在会重试，不再立即失败。 （#2281）
- 在使用 Wayland 的 **Linux** 上，AppImage 启动后不再残留多余的进程和挂载。 （#2414）
<!-- app-update-notes:zh:end -->

## 下载

> [!NOTE]
> **Windows：** 本版本暂未进行代码签名。应用内更新不受影响。新安装时，Microsoft Defender SmartScreen 可能显示“Windows 已保护你的电脑”，请点击**更多信息**，再点击**仍要运行**。

- **macOS Apple Silicon** — [Token-Monitor-0.118.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-0.118.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.118.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-0.118.0-x64.dmg)
- **Windows 安装版** — [Token-Monitor-Setup-0.118.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-Setup-0.118.0.exe)
- **Linux x64** — [Token-Monitor-0.118.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-0.118.0.AppImage)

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

- **側邊欄**現在可以停靠在螢幕的任何一邊。拖過角落即可移到相鄰的一邊，也可以在設定或系統匣選單中選擇**頂部**或**底部**。 （#2455、#2461）
- 新增 **Vercel AI Gateway** 額度，可查看 Gateway Credits、Token Pass 額度與 5 小時上限。在 **AI 工具額度**加入標準 AI Gateway API 金鑰即可使用。 （#2234）
- 現在可以儲存多個 **Antigravity CLI** 帳號，在額度頁查看各帳號的額度並直接切換。切換後請重新開啟執行中的 CLI 會話。 （#2041）
- 已儲存的 **Antigravity CLI** 帳號也可以從**側邊欄**與系統匣選單切換。 （#2453）
- **系統監控**現在會在儀表板與主頁顯示已用和可用的儲存空間，也可以在側邊欄加入**儲存空間**圓環。 （#2469）

### 變更

- 如果你沒有另外選擇，**側邊欄**與**瀏海面板**現在會顯示 CLI 目前登入的 **Antigravity** 帳號，而不是剩餘額度最少的帳號。 （#2453）

### 改進

- 在 **Windows** 開啟**僅托盤顯示**，並將系統匣設為**只顯示圖示**時，Token Monitor 在背景停留十分鐘後會占用更少記憶體。 （#2330）
- 大部分歷史紀錄沒有變動時，與 **Hub** 同步會減少 Hub 與各台裝置的 CPU 用量。 （#2375）
- **AI 工具額度**設定中的帳號名稱有了更多顯示空間，並維持在一行內。 （#2459）
- 主頁的**工具**與**模型**在縮寫 Token 數量時會保留小數，例如 60M 現在顯示為 60.0M。 （#2406）

### 修復

- 應用程式或終端機保持開啟時，已完成會話的勾號不再反覆消失又出現。 （#2450）
- **OpenCode** 的子代理現在會歸入主會話，不再顯示為獨立的會話。 （#2454）
- 設定現在會將自動偵測到的 **Codex** 與 **WorkBuddy** 帳號計為已連線。 （#2402）
- 在高 DPI 或縮放顯示的螢幕上，收合的**懸浮小窗**不再截斷文字與圖片。 （#2456）
- 在 **Windows 11** 上，開啟**側邊欄**卡片時，不再擋住對卡片上方與下方其他應用程式的點擊。 （#2471）
- 在 **Windows 11** 上，**側邊欄**的玻璃背景出錯後可以恢復，從螢幕邊緣拖離時的閃爍也大幅減少。 （#2461）
- 在 **Windows** 上儲存設定、憑證或外掛變更時，如果檔案被短暫占用，現在會重試，不再立即失敗。 （#2281）
- 在使用 Wayland 的 **Linux** 上，AppImage 啟動後不再殘留多餘的程序與掛載。 （#2414）
<!-- app-update-notes:zh-TW:end -->

## 下載

> **Windows：** 本版本暫未進行程式碼簽章。應用程式內更新不受影響。新安裝時，Microsoft Defender SmartScreen 可能顯示「Windows 已保護您的電腦」，請點選**其他資訊**，再點選**仍要執行**。

- **macOS Apple Silicon** — [Token-Monitor-0.118.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-0.118.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.118.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-0.118.0-x64.dmg)
- **Windows 安裝版** — [Token-Monitor-Setup-0.118.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-Setup-0.118.0.exe)
- **Linux x64** — [Token-Monitor-0.118.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-0.118.0.AppImage)

</details>

<details>
<summary><strong>한국어</strong></summary>

## 한국어

## 업데이트 내용

<!-- app-update-notes:ko:start -->
### 추가

- **가장자리 도크**를 화면의 네 가장자리 어디에나 둘 수 있습니다. 모서리를 지나 드래그하면 옆 가장자리로 옮겨지며, 설정이나 트레이 메뉴에서 **위쪽** 또는 **아래쪽**을 선택할 수도 있습니다. (#2455, #2461)
- **Vercel AI Gateway** 한도에서 Gateway Credits, Token Pass 한도, 5시간 한도를 볼 수 있습니다. **AI 도구 한도**에서 표준 AI Gateway API 키를 추가하세요. (#2234)
- 여러 **Antigravity CLI** 계정을 저장하고, 한도 화면에서 계정별 한도를 확인하며 바로 전환할 수 있습니다. 전환한 뒤에는 실행 중인 CLI 세션을 다시 여세요. (#2041)
- 저장된 **Antigravity CLI** 계정을 **가장자리 도크**와 트레이 메뉴에서도 전환할 수 있습니다. (#2453)
- **시스템 모니터**가 대시보드와 홈에 사용 중인 저장 공간과 남은 저장 공간을 표시합니다. 가장자리 도크에 **저장 공간** 링을 추가할 수도 있습니다. (#2469)

### 변경

- 따로 선택하지 않았다면 **가장자리 도크**와 **노치 패널**에 남은 한도가 가장 적은 계정 대신 CLI에 로그인된 **Antigravity** 계정이 표시됩니다. (#2453)

### 개선

- **Windows**에서 **트레이 전용 모드**를 켜고 트레이를 **아이콘만**으로 설정하면, 백그라운드에서 10분이 지난 뒤 Token Monitor의 메모리 사용량이 줄어듭니다. (#2330)
- 기록 대부분이 그대로일 때 **Hub** 동기화에 드는 CPU 사용량이 Hub와 각 기기에서 모두 줄었습니다. (#2375)
- **AI 도구 한도** 설정에서 계정 이름이 더 넓게, 한 줄로 표시됩니다. (#2459)
- 홈의 **도구**와 **모델**에서 줄여 쓴 토큰 수에도 소수점이 유지됩니다. 예를 들어 60M은 이제 60.0M으로 표시됩니다. (#2406)

### 수정

- 앱이나 터미널을 열어 둔 동안 완료된 세션의 체크 표시가 사라졌다 나타나기를 반복하던 문제를 수정했습니다. (#2450)
- **OpenCode** 하위 에이전트가 별도 세션이 아니라 상위 세션 아래에 표시됩니다. (#2454)
- 자동으로 감지된 **Codex**와 **WorkBuddy** 계정도 설정에서 연결된 계정으로 집계됩니다. (#2402)
- 고해상도 또는 배율을 조정한 화면에서 접힌 **플로팅 버블**의 텍스트와 이미지가 잘리던 문제를 수정했습니다. (#2456)
- **Windows 11**에서 열린 **가장자리 도크** 카드가 위아래에 있는 다른 앱의 클릭을 막던 문제를 수정했습니다. (#2471)
- **Windows 11**에서 **가장자리 도크**의 유리 배경이 오류 후에도 복구되며, 도크를 화면 가장자리에서 떼어 낼 때의 깜박임이 크게 줄었습니다. (#2461)
- **Windows**에서 설정, 자격 증명, 플러그인 변경 사항을 저장할 때 파일이 잠시 잠겨 있으면 바로 실패하지 않고 다시 시도합니다. (#2281)
- Wayland를 사용하는 **Linux**에서 AppImage를 실행한 뒤 불필요한 프로세스와 마운트가 남던 문제를 수정했습니다. (#2414)
<!-- app-update-notes:ko:end -->

## 다운로드

> **Windows:** 이번 버전은 일시적으로 코드 서명 없이 제공됩니다. 앱 내 업데이트는 평소처럼 작동합니다. 새로 설치할 때 Microsoft Defender SmartScreen의 "Windows의 PC 보호" 화면이 나타나면 **추가 정보**를 누른 뒤 **실행**을 누르세요.

- **macOS Apple Silicon** — [Token-Monitor-0.118.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-0.118.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.118.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-0.118.0-x64.dmg)
- **Windows 설치 버전** — [Token-Monitor-Setup-0.118.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-Setup-0.118.0.exe)
- **Linux x64** — [Token-Monitor-0.118.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-0.118.0.AppImage)

</details>

<details>
<summary><strong>日本語</strong></summary>

## 日本語

## 更新内容

<!-- app-update-notes:ja:start -->
### 追加

- **エッジドック**を画面の四辺のどこにでも置けるようになりました。角を越えてドラッグすると隣の辺に移ります。設定やトレイメニューで**上**または**下**を選ぶこともできます。 (#2455, #2461)
- **Vercel AI Gateway** の上限に対応し、Gateway Credits、Token Pass の利用枠、5時間の上限を確認できるようになりました。**AIツール制限**で標準の AI Gateway API キーを追加してください。 (#2234)
- 複数の **Antigravity CLI** アカウントを保存し、上限の画面でそれぞれの上限を確認して切り替えられるようになりました。切り替えた後は、実行中の CLI セッションを開き直してください。 (#2041)
- 保存した **Antigravity CLI** アカウントは、**エッジドック**とトレイメニューからも切り替えられます。 (#2453)
- **システムモニター**で、ストレージの使用量と空き容量をダッシュボードとホームに表示するようになりました。エッジドックに**ストレージ**のリングを追加することもできます。 (#2469)

### 変更

- 表示するアカウントを選んでいない場合、**エッジドック**と**ノッチパネル**には、残量が最も少ないアカウントではなく、CLI でログイン中の **Antigravity** アカウントが表示されます。 (#2453)

### 改善

- **Windows** で**トレイ専用モード**をオンにし、トレイを**アイコンのみ**に設定している場合、バックグラウンドで10分経過した後のメモリ使用量が減ります。 (#2330)
- 履歴の大部分に変更がないとき、**Hub** との同期にかかる CPU 使用量を Hub と各デバイスの両方で減らしました。 (#2375)
- **AIツール制限**の設定で、アカウント名の表示幅を広げ、1行に収まるようにしました。 (#2459)
- ホームの**ツール**と**モデル**で、短縮表示のトークン数にも小数を残すようにしました。たとえば 60M は 60.0M と表示されます。 (#2406)

### 修正

- アプリやターミナルを開いたままにしていると、完了したセッションのチェックマークが消えたり現れたりする問題を修正しました。 (#2450)
- **OpenCode** のサブエージェントが、独立したセッションではなく親セッションの下に表示されるようになりました。 (#2454)
- 自動検出された **Codex** と **WorkBuddy** のアカウントが、設定で接続済みとして数えられるようになりました。 (#2402)
- 高 DPI または拡大表示の画面で、折りたたんだ**フローティングバブル**の文字や画像が途切れる問題を修正しました。 (#2456)
- **Windows 11** で、開いている**エッジドック**のカードが、その上下にあるほかのアプリへのクリックを妨げる問題を修正しました。 (#2471)
- **Windows 11** で、**エッジドック**のガラス背景がエラー後に復帰するようになり、画面の端から引き離すときのちらつきも大幅に減りました。 (#2461)
- **Windows** で設定、認証情報、プラグインの変更を保存するとき、ファイルが一時的にロックされていても、すぐに失敗せず再試行するようになりました。 (#2281)
- Wayland を使う **Linux** で、AppImage の起動後に余分なプロセスとマウントが残る問題を修正しました。 (#2414)
<!-- app-update-notes:ja:end -->

## ダウンロード

> **Windows:** このリリースは一時的にコード署名なしで提供しています。アプリ内アップデートは通常どおり利用できます。新規インストール時に Microsoft Defender SmartScreen の「Windows によって PC が保護されました」が表示された場合は、**詳細情報**を選び、**実行**を選んでください。

- **macOS Apple Silicon** — [Token-Monitor-0.118.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-0.118.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.118.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-0.118.0-x64.dmg)
- **Windows インストーラー** — [Token-Monitor-Setup-0.118.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-Setup-0.118.0.exe)
- **Linux x64** — [Token-Monitor-0.118.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.118.0/Token-Monitor-0.118.0.AppImage)

</details>

</details>

<details>
<summary><strong>Full Changelog:</strong> <a href="https://github.com/Javis603/token-monitor/compare/v0.117.0...v0.118.0">v0.117.0...v0.118.0</a></summary>

<!-- github-generated-release-notes -->

</details>
