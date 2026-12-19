# English

## What's changed

<!-- app-update-notes:en:start -->
### Added

- **First-launch setup** guides new installs through language, detected tools, appearance and collection frequency. Existing installs skip it. Open it again from Settings → General → Advanced → Replay setup. (#2144, #2148, #2156)
- **Gemini** limits show the 5-hour and weekly Gemini app limits from a pasted browser cookie, with support for multiple Google accounts. (#2115)
- **Hermes Agent** limits show Nous Portal plan allowances and credit balance using the existing Hermes sign-in. (#2135)
- **Dashboard plugins** can add cards to Overview and pages to the top-level tab bar. Confirm each placement, then reorder cards and pages or set a card to half or full width. (#2022)
- **Model Intelligence** is an optional official Dashboard plugin. Compare model scores and API prices, filter by budget, and estimate costs for your own token mix. (#2079)
- **Plugin UI kit** gives plugin authors app-styled controls, model and provider icons, and usage queries for every Dashboard period. (#2043, #2069, #2072)
- **Token Monitor CLI** runs the Agent, the Hub or both from the `token-monitor-cli` npm package, with an interactive terminal dashboard. From a checkout, use `npm run tm`. (#1995, #2017, #2033)

### Changed

- **Windows signing:** Windows builds are temporarily not code-signed because our code-signing quota has run out. In-app updates still check the signed update information before installing. Signing will resume once the quota is available again.
- **Agent and desktop app** on the same computer share one collector. Quit one before starting the other. (#1995)
- **Cursor** asks for macOS Keychain access only after you turn on its switch, which is off by default. When the desktop sign-in is encrypted, settings explain how to add the account with a browser cookie. (#1971, #2067)

### Improved

- **Live rate charts** in the Dashboard, the widget hover card and Edge Dock move smoothly between readings and fit the time axis to recent activity. (#2009, #2024, #2035)
- Lower CPU use for the macOS menu bar live rate and Live scans on Apple silicon. Lower memory use for Codex history scans, Edge Dock, Notch and the idle widget. (#1998, #2082, #2092, #2107, #2114, #2116, #2124, #2133, #2139)
- The **Cloudflare Worker** writes fewer rows for each live update after you redeploy it. (#2100)
- Usage costs use digit grouping everywhere they appear, such as `$1,234.50`. (#2161)

### Fixed

- **Claude Code** sessions stay running while a background subagent is still working. (#2159)
- **Claude** limits show the even-pace tick on Home and the Dashboard. (#2138)
- **Claude Code** usage from compressed transcripts is counted. (#2049)
- **Claude Code** sessions from a custom scan path, such as a second config folder, show their titles and open in Session Detail. (#2163)
- **Codex** Work usage includes tasks run from the ChatGPT desktop Chat and Work tabs when local Work collection is on. (#2109)
- **Codex** accounts can be added on Windows when only the standalone `codex.exe` is installed. (#2158)
- **GitHub Copilot** sign-in uses the network proxy setting. (#2150)
- **MiMo** Console accounts work again after the Console moved to mimo.mi.com. Paste a new cookie to sign in again. (#2106)
- **Cursor** usage includes Billing V2 history since October 1, 2026 when Cursor provides it. (#2067)
- **Muse** and **Antigravity** limits on Home match the Limits card instead of showing notes as reset times. (#2105)
- **Limits** accounts can be renamed to an email address. With **Mask account emails** on, the name is masked like other account emails. (#2165)
- **Zed** Agent threads count new usage on the day it happens. **Qoder** requests no longer count cached input twice. (#2049)
- **Smart collection** keeps the saved collection frequency and no longer skips activity after another tool refreshes. Usage written while the app starts appears without waiting for the hourly scan. (#2027, #2031, #2036)
- **Subscriptions** keep local records when two devices first connect to the same Hub. An invalid Hub reply no longer clears the list. (#2071, #2073, #2076)
- On the **Hub**, Today and Month usage for a tool that a device stops tracking roll over at that device's local midnight. (#2003)
- **Plugins** stay on Home and other main pages after closing Settings, and plugin artwork is centered in Settings. (#2078, #2136, #2140)
- The **Floating Bubble** no longer shakes while being dragged on Windows. (#1997)
- The **Activity** heatmap on Home returns to the selected week after resizing. (#2030)
- **Live Flow** in the Dashboard keeps status icons aligned beside long session titles. (#2012)
- Local **Reasonix** sessions no longer keep a stale running indicator. (#2045)
- Home modules in Settings no longer jump after being dropped into place. (#2129)
<!-- app-update-notes:en:end -->
## Download

> [!NOTE]
> **Windows:** this release is temporarily not code-signed. Updating from within the app works as usual. For a new install, Microsoft Defender SmartScreen may show "Windows protected your PC". Select **More info**, then **Run anyway**.

- **macOS Apple Silicon** — [Token-Monitor-0.110.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-0.110.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.110.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-0.110.0-x64.dmg)
- **Windows Installer** — [Token-Monitor-Setup-0.110.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-Setup-0.110.0.exe)
- **Linux x64** — [Token-Monitor-0.110.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-0.110.0.AppImage)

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

- **首次启动引导：** 新安装时依次设置语言、识别本机工具、选择外观和采集频率。已有安装不会显示，可在“设置 → 常规 → 高级 → 重新启动引导”中再次打开。 （#2144、#2148、#2156）
- **Gemini 额度：** 粘贴浏览器 Cookie 后显示 Gemini 应用的 5 小时和每周额度，并支持多个 Google 账户。 （#2115）
- **Hermes Agent 额度：** 沿用 Hermes 已有的登录，显示 Nous Portal 方案额度和余额。 （#2135）
- **仪表板插件：** 插件可在“总览”中添加卡片，也可在顶部标签栏添加独立页面。逐一确认位置后，可调整卡片和页面顺序，并把卡片设为半宽或全宽。 （#2022）
- **模型评测：** 新增可选的官方仪表板插件，可比较模型评分和 API 价格、按预算筛选，并按自己的 Token 构成估算费用。 （#2079）
- **插件 UI 组件：** 为插件作者提供与应用一致的控件、模型和服务商图标，并支持按任意仪表板时间范围查询用量。 （#2043、#2069、#2072）
- **Token Monitor CLI：** 通过 npm 包 `token-monitor-cli` 运行 Agent、Hub 或两者，并提供交互式终端仪表板。从源码运行时使用 `npm run tm`。 （#1995、#2017、#2033）

### 变更

- **Windows 签名：** 由于代码签名额度已用完，Windows 版本暂时不进行代码签名。应用内更新仍会在安装前校验已签名的更新信息。额度恢复后会重新签名。
- **Agent 与桌面应用：** 同一台电脑上共用一个采集器，启动其中一个前请先退出另一个。 （#1995）
- **Cursor：** 只有打开对应开关后才会请求 macOS 钥匙串权限，该开关默认关闭。桌面登录信息已加密时，设置中会说明如何改用浏览器 Cookie 添加账户。 （#1971、#2067）

### 改进

- **实时速率图表：** 仪表板、主窗口悬停卡片和侧边栏中的图表会在读数之间平滑移动，时间轴也会按近期活动自动调整。 （#2009、#2024、#2035）
- **资源占用：** 降低 macOS 菜单栏实时速率和 Apple 芯片上实时追踪扫描的 CPU 占用，并降低 Codex 历史扫描、侧边栏、刘海和闲置主窗口的内存占用。 （#1998、#2082、#2092、#2107、#2114、#2116、#2124、#2133、#2139）
- **Cloudflare Worker：** 重新部署后，每次实时更新写入的行数更少。 （#2100）
- **费用显示：** 各处显示的用量费用都会使用千位分隔符，例如 `$1,234.50`。 （#2161）

### 修复

- **Claude Code 会话：** 后台子代理仍在运行时，会话会继续显示为进行中。 （#2159）
- **Claude 额度：** 主页和仪表板会显示匀速使用刻度。 （#2138）
- **Claude Code 用量：** 压缩的对话记录也会计入用量。 （#2049）
- **Claude Code 自定义路径：** 来自自定义扫描路径（例如第二个配置文件夹）的会话会显示标题，并可打开会话详情。 （#2163）
- **Codex Work 用量：** 开启本地 Work 采集后，会包含从 ChatGPT 桌面版“聊天”和“Work”标签页运行的任务。 （#2109）
- **Codex 账户：** 在 Windows 上只安装独立版 `codex.exe` 时也能添加账户。 （#2158）
- **GitHub Copilot 登录：** 登录时会使用网络代理设置。 （#2150）
- **MiMo：** Console 迁移到 mimo.mi.com 后，账户可重新使用。粘贴新的 Cookie 即可重新登录。 （#2106）
- **Cursor 用量：** 在 Cursor 提供数据时，会包含 2026 年 10 月 1 日以来的 Billing V2 历史用量。 （#2067）
- **Muse 和 Antigravity 额度：** 主页的显示与额度卡片一致，不再把说明文字当作重置时间。 （#2105）
- **额度账号：** 账号名称可以改为邮箱地址。开启**遮罩账号 Email** 后，该名称会和其他账号邮箱一样被遮罩。 （#2165）
- **Zed 与 Qoder 用量：** Zed Agent 对话的新用量计入实际发生的日期。Qoder 请求不再重复计算缓存输入。 （#2049）
- **智能采集：** 会保留已保存的采集频率，其他工具刷新后也不再漏掉活动。应用启动期间写入的用量无需等到每小时扫描即可显示。 （#2027、#2031、#2036）
- **订阅：** 两台设备首次连接同一个 Hub 时会保留本地记录，Hub 返回无效内容时也不会清空列表。 （#2071、#2073、#2076）
- **Hub：** 设备停止追踪某个工具后，该工具的今日和本月用量会按该设备的本地午夜切换。 （#2003）
- **插件：** 关闭设置后，插件会继续显示在主页和其他主页面中，设置中的插件图标也已居中。 （#2078、#2136、#2140）
- **悬浮小窗：** 在 Windows 上拖动时不再抖动。 （#1997）
- **活动热力图：** 调整主页宽度后会回到所选的那一周。 （#2030）
- **实时流向：** 会话标题较长时，状态图标仍保持对齐。 （#2012）
- **Reasonix 会话：** 本地会话不再残留过期的运行中标记。 （#2045）
- **主页模块设置：** 在设置中拖放主页模块后不再跳动。 （#2129）
<!-- app-update-notes:zh:end -->

## 下载

> [!NOTE]
> **Windows：** 本版本暂未进行代码签名。应用内更新不受影响。新安装时，Microsoft Defender SmartScreen 可能显示“Windows 已保护你的电脑”，请点击**更多信息**，再点击**仍要运行**。

- **macOS Apple Silicon** — [Token-Monitor-0.110.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-0.110.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.110.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-0.110.0-x64.dmg)
- **Windows 安装版** — [Token-Monitor-Setup-0.110.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-Setup-0.110.0.exe)
- **Linux x64** — [Token-Monitor-0.110.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-0.110.0.AppImage)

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

- **首次啟動引導：** 新安裝時依序設定語言、偵測本機工具、選擇外觀與採集頻率。既有安裝不會顯示，可在「設定 → 一般 → 進階 → 重新啟動引導」再次開啟。 （#2144、#2148、#2156）
- **Gemini 額度：** 貼上瀏覽器 Cookie 後顯示 Gemini 應用程式的 5 小時與每週額度，並支援多個 Google 帳號。 （#2115）
- **Hermes Agent 額度：** 沿用 Hermes 既有的登入，顯示 Nous Portal 方案額度與餘額。 （#2135）
- **儀表板外掛：** 外掛可在「總覽」加入卡片，也可在頂部分頁列加入獨立頁面。逐一確認位置後，可調整卡片與頁面順序，並將卡片設為半寬或全寬。 （#2022）
- **模型評測：** 新增可選的官方儀表板外掛，可比較模型評分與 API 價格、依預算篩選，並依自己的 Token 組成估算費用。 （#2079）
- **外掛 UI 元件：** 為外掛作者提供與應用程式一致的控制項、模型與服務商圖示，並支援依任何儀表板時間範圍查詢用量。 （#2043、#2069、#2072）
- **Token Monitor CLI：** 透過 npm 套件 `token-monitor-cli` 執行 Agent、Hub 或兩者，並提供互動式終端機儀表板。從原始碼執行時使用 `npm run tm`。 （#1995、#2017、#2033）

### 變更

- **Windows 簽章：** 由於程式碼簽章額度已用完，Windows 版本暫時不進行程式碼簽章。應用程式內更新仍會在安裝前驗證已簽署的更新資訊。額度恢復後會重新簽章。
- **Agent 與桌面應用程式：** 同一台電腦上共用一個採集器，啟動其中一個前請先結束另一個。 （#1995）
- **Cursor：** 只有開啟對應開關後才會要求 macOS 鑰匙圈權限，此開關預設關閉。桌面登入資訊已加密時，設定中會說明如何改用瀏覽器 Cookie 加入帳號。 （#1971、#2067）

### 改進

- **即時速度圖表：** 儀表板、主視窗懸停卡片與側邊欄中的圖表會在讀數之間平順移動，時間軸也會依近期活動自動調整。 （#2009、#2024、#2035）
- **資源使用：** 降低 macOS 選單列即時速度與 Apple 晶片上即時追蹤掃描的 CPU 使用量，並降低 Codex 歷史掃描、側邊欄、瀏海與閒置主視窗的記憶體用量。 （#1998、#2082、#2092、#2107、#2114、#2116、#2124、#2133、#2139）
- **Cloudflare Worker：** 重新部署後，每次即時更新寫入的列數更少。 （#2100）
- **費用顯示：** 各處顯示的用量費用都會使用千位分隔符號，例如 `$1,234.50`。 （#2161）

### 修復

- **Claude Code 會話：** 背景子代理仍在執行時，會話會繼續顯示為進行中。 （#2159）
- **Claude 額度：** 主頁與儀表板會顯示均速使用刻度。 （#2138）
- **Claude Code 用量：** 壓縮的對話紀錄也會計入用量。 （#2049）
- **Claude Code 自訂路徑：** 來自自訂掃描路徑（例如第二個設定資料夾）的會話會顯示標題，並可開啟會話詳情。 （#2163）
- **Codex Work 用量：** 開啟本機 Work 採集後，會包含從 ChatGPT 桌面版「聊天」與「Work」分頁執行的任務。 （#2109）
- **Codex 帳號：** 在 Windows 上只安裝獨立版 `codex.exe` 時也能加入帳號。 （#2158）
- **GitHub Copilot 登入：** 登入時會使用網路代理設定。 （#2150）
- **MiMo：** Console 遷移至 mimo.mi.com 後，帳號可重新使用。貼上新的 Cookie 即可重新登入。 （#2106）
- **Cursor 用量：** 在 Cursor 提供資料時，會包含 2026 年 10 月 1 日以來的 Billing V2 歷史用量。 （#2067）
- **Muse 與 Antigravity 額度：** 主頁的顯示與額度卡片一致，不再把說明文字當成重設時間。 （#2105）
- **額度帳號：** 帳號名稱可以改為 Email 地址。開啟**遮罩帳號 Email** 後，此名稱會和其他帳號 Email 一樣被遮罩。 （#2165）
- **Zed 與 Qoder 用量：** Zed Agent 對話的新用量會計入實際發生的日期。Qoder 請求不再重複計算快取輸入。 （#2049）
- **智慧採集：** 會保留已儲存的採集頻率，其他工具重新整理後也不再漏掉活動。應用程式啟動期間寫入的用量不必等到每小時掃描即可顯示。 （#2027、#2031、#2036）
- **訂閱：** 兩台裝置首次連接同一個 Hub 時會保留本機紀錄，Hub 回傳無效內容時也不會清空清單。 （#2071、#2073、#2076）
- **Hub：** 裝置停止追蹤某個工具後，該工具的今日與本月用量會依該裝置的本地午夜切換。 （#2003）
- **外掛：** 關閉設定後，外掛會繼續顯示在主頁與其他主要頁面，設定中的外掛圖示也已置中。 （#2078、#2136、#2140）
- **懸浮小窗：** 在 Windows 上拖曳時不再抖動。 （#1997）
- **活動熱力圖：** 調整主頁寬度後會回到所選的那一週。 （#2030）
- **即時流向：** 會話標題較長時，狀態圖示仍保持對齊。 （#2012）
- **Reasonix 會話：** 本機會話不再殘留過期的執行中標記。 （#2045）
- **主頁模組設定：** 在設定中拖放主頁模組後不再跳動。 （#2129）
<!-- app-update-notes:zh-TW:end -->

## 下載

> **Windows：** 本版本暫未進行程式碼簽章。應用程式內更新不受影響。新安裝時，Microsoft Defender SmartScreen 可能顯示「Windows 已保護您的電腦」，請點選**其他資訊**，再點選**仍要執行**。

- **macOS Apple Silicon** — [Token-Monitor-0.110.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-0.110.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.110.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-0.110.0-x64.dmg)
- **Windows 安裝版** — [Token-Monitor-Setup-0.110.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-Setup-0.110.0.exe)
- **Linux x64** — [Token-Monitor-0.110.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-0.110.0.AppImage)

</details>

<details>
<summary><strong>한국어</strong></summary>

## 한국어

## 업데이트 내용

<!-- app-update-notes:ko:start -->
### 추가

- **첫 실행 설정:** 새로 설치하면 언어, 감지된 도구, 외관, 수집 빈도를 차례로 설정합니다. 기존 설치에는 표시되지 않으며 설정 → 일반 → 고급 → 설정 다시 보기에서 다시 열 수 있습니다. (#2144, #2148, #2156)
- **Gemini 한도:** 브라우저 쿠키를 붙여 넣으면 Gemini 앱의 5시간 및 주간 한도를 표시하며, 여러 Google 계정을 지원합니다. (#2115)
- **Hermes Agent 한도:** Hermes에 이미 로그인된 계정으로 Nous Portal 요금제 한도와 크레딧 잔액을 표시합니다. (#2135)
- **대시보드 플러그인:** 플러그인이 개요에 카드를, 상단 탭 막대에 페이지를 추가할 수 있습니다. 위치를 하나씩 확인한 뒤 카드와 페이지 순서를 바꾸고 카드 너비를 절반 또는 전체로 정할 수 있습니다. (#2022)
- **모델 평가:** 선택 설치하는 공식 대시보드 플러그인입니다. 모델 점수와 API 가격을 비교하고, 예산으로 거르고, 내 토큰 구성으로 비용을 추정할 수 있습니다. (#2079)
- **플러그인 UI 키트:** 플러그인 작성자가 앱과 같은 스타일의 컨트롤, 모델 및 공급자 아이콘을 쓰고, 모든 대시보드 기간으로 사용량을 조회할 수 있습니다. (#2043, #2069, #2072)
- **Token Monitor CLI:** npm 패키지 `token-monitor-cli`로 Agent, Hub 또는 둘 다를 실행하고 대화형 터미널 대시보드를 볼 수 있습니다. 소스 체크아웃에서는 `npm run tm`을 사용하세요. (#1995, #2017, #2033)

### 변경

- **Windows 서명:** 코드 서명 한도를 모두 사용해 Windows 버전은 당분간 코드 서명 없이 제공됩니다. 앱 내 업데이트는 설치 전에 서명된 업데이트 정보를 계속 확인합니다. 한도가 다시 확보되면 서명을 재개합니다.
- **Agent와 데스크톱 앱:** 같은 컴퓨터에서 하나의 수집기를 함께 씁니다. 하나를 시작하기 전에 다른 하나를 종료하세요. (#1995)
- **Cursor:** 스위치를 켠 경우에만 macOS 키체인 접근을 요청하며, 이 스위치는 기본적으로 꺼져 있습니다. 데스크톱 로그인 정보가 암호화되어 있으면 설정에서 브라우저 쿠키로 계정을 추가하는 방법을 안내합니다. (#1971, #2067)

### 개선

- **실시간 속도 차트:** 대시보드, 위젯 호버 카드, 가장자리 도크의 차트가 측정값 사이를 부드럽게 이동하고 최근 활동에 맞춰 시간 축을 조정합니다. (#2009, #2024, #2035)
- **리소스 사용:** macOS 메뉴 막대의 실시간 속도와 Apple 실리콘의 실시간 감시 스캔에서 CPU 사용량을 줄였습니다. Codex 기록 스캔, 가장자리 도크, 노치, 유휴 위젯의 메모리 사용량도 줄였습니다. (#1998, #2082, #2092, #2107, #2114, #2116, #2124, #2133, #2139)
- **Cloudflare Worker:** 다시 배포하면 실시간 업데이트마다 쓰는 행 수가 줄어듭니다. (#2100)
- **비용 표시:** 사용 비용이 표시되는 모든 곳에 `$1,234.50`처럼 천 단위 구분 기호를 표시합니다. (#2161)

### 수정

- **Claude Code 세션:** 백그라운드 하위 에이전트가 작업 중이면 세션이 계속 진행 중으로 표시됩니다. (#2159)
- **Claude 한도:** 홈과 대시보드에 균등 사용 눈금을 표시합니다. (#2138)
- **Claude Code 사용량:** 압축된 대화 기록의 사용량도 집계합니다. (#2049)
- **Claude Code 사용자 지정 경로:** 사용자 지정 스캔 경로(예: 두 번째 설정 폴더)의 세션에 제목이 표시되고 세션 상세를 열 수 있습니다. (#2163)
- **Codex Work 사용량:** 로컬 Work 수집을 켜면 ChatGPT 데스크톱의 채팅 및 Work 탭에서 실행한 작업도 포함합니다. (#2109)
- **Codex 계정:** Windows에 독립 실행형 `codex.exe`만 설치되어 있어도 계정을 추가할 수 있습니다. (#2158)
- **GitHub Copilot 로그인:** 로그인할 때 네트워크 프록시 설정을 사용합니다. (#2150)
- **MiMo:** Console이 mimo.mi.com으로 옮겨진 뒤에도 계정을 다시 사용할 수 있습니다. 새 쿠키를 붙여 넣어 다시 로그인하세요. (#2106)
- **Cursor 사용량:** Cursor가 데이터를 제공하면 2026년 10월 1일 이후의 Billing V2 기록을 포함합니다. (#2067)
- **Muse와 Antigravity 한도:** 홈 표시가 한도 카드와 같아져 안내 문구를 초기화 시간으로 보여 주지 않습니다. (#2105)
- **한도 계정:** 계정 이름을 이메일 주소로 바꿀 수 있습니다. **계정 이메일 가리기**를 켜면 다른 계정 이메일처럼 이 이름도 가려집니다. (#2165)
- **Zed와 Qoder 사용량:** Zed Agent 대화의 새 사용량은 실제로 사용한 날짜에 집계됩니다. Qoder 요청은 캐시 입력을 두 번 세지 않습니다. (#2049)
- **스마트 수집:** 저장한 수집 빈도를 유지하고, 다른 도구를 새로 고친 뒤에도 활동을 놓치지 않습니다. 앱이 시작되는 동안 기록된 사용량은 매시간 스캔을 기다리지 않고 표시됩니다. (#2027, #2031, #2036)
- **구독:** 두 기기가 처음으로 같은 Hub에 연결해도 로컬 기록을 유지합니다. Hub가 잘못된 응답을 보내도 목록이 비워지지 않습니다. (#2071, #2073, #2076)
- **Hub:** 기기가 추적을 중단한 도구의 오늘 및 이번 달 사용량은 해당 기기의 현지 자정에 넘어갑니다. (#2003)
- **플러그인:** 설정을 닫은 뒤에도 홈과 다른 주요 화면에 계속 표시되며, 설정의 플러그인 아이콘이 가운데에 정렬됩니다. (#2078, #2136, #2140)
- **플로팅 버블:** Windows에서 드래그할 때 더 이상 흔들리지 않습니다. (#1997)
- **활동 히트맵:** 홈 너비를 바꾼 뒤에도 선택한 주로 돌아갑니다. (#2030)
- **실시간 흐름:** 세션 제목이 길어도 상태 아이콘이 정렬된 상태를 유지합니다. (#2012)
- **Reasonix 세션:** 로컬 세션에 오래된 실행 중 표시가 남지 않습니다. (#2045)
- **홈 모듈 설정:** 설정에서 홈 모듈을 끌어다 놓은 뒤 더 이상 튀지 않습니다. (#2129)
<!-- app-update-notes:ko:end -->

## 다운로드

> **Windows:** 이번 버전은 일시적으로 코드 서명 없이 제공됩니다. 앱 내 업데이트는 평소처럼 작동합니다. 새로 설치할 때 Microsoft Defender SmartScreen의 "Windows의 PC 보호" 화면이 나타나면 **추가 정보**를 누른 뒤 **실행**을 누르세요.

- **macOS Apple Silicon** — [Token-Monitor-0.110.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-0.110.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.110.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-0.110.0-x64.dmg)
- **Windows 설치 버전** — [Token-Monitor-Setup-0.110.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-Setup-0.110.0.exe)
- **Linux x64** — [Token-Monitor-0.110.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-0.110.0.AppImage)

</details>

<details>
<summary><strong>日本語</strong></summary>

## 日本語

## 更新内容

<!-- app-update-notes:ja:start -->
### 追加

- **初回セットアップ:** 新規インストール時に、言語、検出したツール、外観、収集頻度を順に設定できます。既存のインストールでは表示されず、設定 → 一般 → 詳細 → ガイドを再表示から開き直せます。 (#2144, #2148, #2156)
- **Gemini の上限:** ブラウザの Cookie を貼り付けると、Gemini アプリの 5 時間と週ごとの上限を表示します。複数の Google アカウントに対応しています。 (#2115)
- **Hermes Agent の上限:** Hermes のログインをそのまま使い、Nous Portal のプラン上限とクレジット残高を表示します。 (#2135)
- **ダッシュボードのプラグイン:** プラグインが概要にカードを、上部のタブバーにページを追加できます。配置をひとつずつ確認したあと、カードやページを並べ替え、カードの幅を半分または全幅に設定できます。 (#2022)
- **モデル評価:** 任意で追加できる公式のダッシュボードプラグインです。モデルの評価と API 料金を比較し、予算で絞り込み、自分のトークン構成で費用を見積もれます。 (#2079)
- **プラグイン UI キット:** プラグイン作者は、アプリと同じスタイルのコントロール、モデルとプロバイダーのアイコン、すべてのダッシュボード期間での使用量の取得を利用できます。 (#2043, #2069, #2072)
- **Token Monitor CLI:** npm パッケージ `token-monitor-cli` で Agent、Hub、またはその両方を実行し、対話型のターミナルダッシュボードで確認できます。ソースから実行する場合は `npm run tm` を使います。 (#1995, #2017, #2033)

### 変更

- **Windows の署名:** コード署名の利用枠を使い切ったため、Windows 版は当面コード署名なしで提供します。アプリ内アップデートでは、インストール前に署名済みの更新情報を引き続き検証します。利用枠が戻り次第、署名を再開します。
- **Agent とデスクトップアプリ:** 同じコンピューターでは収集機能を共有します。一方を起動する前に、もう一方を終了してください。 (#1995)
- **Cursor:** macOS キーチェーンへのアクセスは、専用のスイッチをオンにした場合にのみ求めます。スイッチは既定でオフです。デスクトップのログイン情報が暗号化されている場合は、ブラウザの Cookie でアカウントを追加する方法を設定に表示します。 (#1971, #2067)

### 改善

- **リアルタイム速度のグラフ:** ダッシュボード、ウィジェットのホバーカード、エッジドックのグラフが読み取り値の間をなめらかに動き、最近のアクティビティに合わせて時間軸を調整します。 (#2009, #2024, #2035)
- **リソース使用量:** macOS メニューバーのリアルタイム速度と、Apple シリコンでのリアルタイム監視スキャンの CPU 使用量を減らしました。Codex の履歴スキャン、エッジドック、ノッチ、アイドル時のウィジェットのメモリ使用量も減らしました。 (#1998, #2082, #2092, #2107, #2114, #2116, #2124, #2133, #2139)
- **Cloudflare Worker:** 再デプロイ後は、リアルタイム更新ごとの書き込み行数が少なくなります。 (#2100)
- **費用の表示:** 使用料金は、表示されるすべての場所で `$1,234.50` のように桁区切りで表示されます。 (#2161)

### 修正

- **Claude Code のセッション:** バックグラウンドのサブエージェントが作業中の間は、セッションを実行中として表示し続けます。 (#2159)
- **Claude の上限:** ホームとダッシュボードに均等ペースの目盛りを表示します。 (#2138)
- **Claude Code の使用量:** 圧縮された会話記録の使用量も集計します。 (#2049)
- **Claude Code のカスタムパス:** カスタムスキャンパス（2 つ目の設定フォルダなど）のセッションにタイトルが表示され、セッション詳細を開けます。 (#2163)
- **Codex Work の使用量:** ローカルの Work 収集がオンの場合、ChatGPT デスクトップの「チャット」と「Work」タブで実行したタスクも含めます。 (#2109)
- **Codex のアカウント:** Windows でスタンドアロンの `codex.exe` だけがインストールされている場合も、アカウントを追加できます。 (#2158)
- **GitHub Copilot のログイン:** ログイン時にネットワークのプロキシ設定を使います。 (#2150)
- **MiMo:** Console が mimo.mi.com に移転した後もアカウントを使えるようになりました。新しい Cookie を貼り付けて再ログインしてください。 (#2106)
- **Cursor の使用量:** Cursor がデータを提供している場合、2026 年 10 月 1 日以降の Billing V2 の履歴を含めます。 (#2067)
- **Muse と Antigravity の上限:** ホームの表示が上限カードと一致し、説明文をリセット時刻として表示しなくなりました。 (#2105)
- **上限のアカウント:** アカウント名をメールアドレスに変更できます。**アカウントメールをマスク**をオンにすると、ほかのアカウントのメールと同じようにマスクされます。 (#2165)
- **Zed と Qoder の使用量:** Zed Agent の会話の新しい使用量は、実際に使った日に集計されます。Qoder のリクエストでキャッシュ入力を二重に数えなくなりました。 (#2049)
- **スマート収集:** 保存した収集頻度を保ち、ほかのツールの更新後もアクティビティを見落とさなくなりました。アプリの起動中に書き込まれた使用量は、1 時間ごとのスキャンを待たずに表示されます。 (#2027, #2031, #2036)
- **サブスクリプション:** 2 台の端末が同じ Hub に初めて接続しても、ローカルの記録を保持します。Hub から無効な応答が返っても一覧は消えません。 (#2071, #2073, #2076)
- **Hub:** 端末が追跡をやめたツールの今日と今月の使用量は、その端末の現地時刻の午前 0 時に切り替わります。 (#2003)
- **プラグイン:** 設定を閉じた後もホームやほかの主要な画面に表示され続け、設定のプラグインアイコンも中央に配置されます。 (#2078, #2136, #2140)
- **フローティングバブル:** Windows でドラッグ中に揺れなくなりました。 (#1997)
- **アクティビティのヒートマップ:** ホームの幅を変えた後も、選択していた週に戻ります。 (#2030)
- **ライブフロー:** セッション名が長くても、状態アイコンの位置がずれません。 (#2012)
- **Reasonix のセッション:** ローカルセッションに古い実行中の表示が残らなくなりました。 (#2045)
- **ホームモジュールの設定:** 設定でホームモジュールをドロップした後に表示が跳ねなくなりました。 (#2129)
<!-- app-update-notes:ja:end -->

## ダウンロード

> **Windows:** このリリースは一時的にコード署名なしで提供しています。アプリ内アップデートは通常どおり利用できます。新規インストール時に Microsoft Defender SmartScreen の「Windows によって PC が保護されました」が表示された場合は、**詳細情報**を選び、**実行**を選んでください。

- **macOS Apple Silicon** — [Token-Monitor-0.110.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-0.110.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.110.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-0.110.0-x64.dmg)
- **Windows インストーラー** — [Token-Monitor-Setup-0.110.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-Setup-0.110.0.exe)
- **Linux x64** — [Token-Monitor-0.110.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.110.0/Token-Monitor-0.110.0.AppImage)

</details>

</details>

<details>
<summary><strong>Full Changelog:</strong> <a href="https://github.com/Javis603/token-monitor/compare/v0.109.0...v0.110.0">v0.109.0...v0.110.0</a></summary>

<!-- github-generated-release-notes -->

</details>
