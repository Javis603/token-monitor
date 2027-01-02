# English

## What's changed

<!-- app-update-notes:en:start -->
### Added

- The **All devices** card in **Edge Dock** now opens in **Compact** view. Switch to **Detailed** from the card header to see usage bars, capacity and separate network and disk transfer rates. (#2512)
- On **Windows**, turn on **Use Cursor desktop sign-in** in **AI Tool Limits** to connect an account from the encrypted sign-in already on this device. This option is off by default. (#2520)
- Token Monitor now tracks **Pi Roam** sessions under **Pi**. (#2494)
- The **Community leaderboard** now shows weekly rank trends in the desktop app, with charts and replay once there are enough daily results. (#2533)

### Changed

- Token Monitor now ships **tm-engine** to collect usage in the desktop app and the standalone CLI. (#2484)
- The old usage engine card has been removed from Settings. (#2535)
- The **Antigravity** quota source options are now called **CLI (Recommended)**, **Hybrid (RPC & OAuth)** and **Linked accounts only (OAuth)**. CLI remains the default. (#2523)

### Improved

- **Edge Dock** cards resize smoothly when you switch between tools and models or expand and collapse subagent sessions. These transitions respect the reduced-motion setting. (#2527)
- The desktop app does less work at startup and uses less memory by loading settings and other features as needed. (#2510, #2515)
- Dashboard charts use less graphics memory after you leave the 3D activity view or **Live Neural Flow**. (#2507)
- When a remote device stops sending system readings, the Dashboard shows the last update time and keeps the last readings available in the device details. (#2512)
- Large, actively growing **Codex** sessions refresh faster. If a scan still times out repeatedly, Token Monitor catches up in the background while other tools keep updating. (#2493, #2501)

### Fixed

- The Dashboard's 2D activity heatmap now appears when you turn off system monitoring while the Dashboard is in the background. (#2514)
- **Cursor** and **OpenCode** accounts stay visible during automatic quota refreshes. (#2466)
- When only one account is shown in **AI Tool Limits** or **Edge Dock**, **Codex** no longer offers to switch to the account already in use, and **Antigravity** lets you switch to a different saved account. (#2483)
- After two failed or empty **Antigravity CLI** quota checks, automatic checks wait ten minutes before retrying the active login. You can still refresh manually. (#2458)
- Quota checks with **Antigravity CLI** 1.5.22 or newer no longer leave a log file on each refresh or trigger related antivirus warnings on Windows. (#2517)
- Usage from the **CodeBuddy** extension for VS Code now shows the actual model when its name is available in the request's message history. (#2497)
- **Codex** forks no longer count tasks copied from the parent as new usage when the parent's session metadata is missing. (#2506)
- **Codex** usage now refreshes when a compressed session archive is rewritten with the same size and modification time. (#2494, #2511)
- **Copilot Chat** in VS Code now includes usage from replies whose token counts were previously missed. (#2494, #2518)
- Usage totals and cost estimates are more accurate for affected sessions, including cached prompts in **Claude Desktop**, partial histories in **Goose** and reported costs in **Crush**, **Mux** and **Trae**. (#2491)
- **Fx** usage now includes reasoning tokens reported separately and retains usage that could not be matched to a turn. (#2494)
- Live usage can now refresh for **OpenClaw** sessions in older data folders and **Hermes** sessions in additional default locations. Live tracking also follows a redirected home directory on Windows for affected tools. (#2502)
<!-- app-update-notes:en:end -->
## Download

> [!NOTE]
> **Windows:** this release is temporarily not code-signed. Updating from within the app works as usual. For a new install, Microsoft Defender SmartScreen may show "Windows protected your PC". Select **More info**, then **Run anyway**.

- **macOS Apple Silicon** — [Token-Monitor-0.119.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-0.119.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.119.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-0.119.0-x64.dmg)
- **Windows Installer** — [Token-Monitor-Setup-0.119.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-Setup-0.119.0.exe)
- **Linux x64** — [Token-Monitor-0.119.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-0.119.0.AppImage)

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

For other platforms, run from source per the [README](https://github.com/Javis603/token-monitor#readme). The macOS `.zip` is the same app repackaged; ignore it unless you specifically need it.

</details>

---

# 中文

## 更新内容

<!-- app-update-notes:zh:start -->
### 新增

- **侧边栏**的**所有设备**卡片默认使用**精简**视图。可在卡片顶部切换到**详细**，查看用量条、容量，以及单独列出的网络和磁盘传输速率。 （#2512）
- 在 **Windows** 上，可在 **AI 工具额度**中开启**使用 Cursor 桌面版登录**，使用本机已加密保存的登录信息连接账号。此选项默认关闭。 （#2520）
- Token Monitor 现在会将 **Pi Roam** 会话计入 **Pi** 用量。 （#2494）
- **社区排行榜**现在支持在桌面应用中查看每周名次走势。每日排名数据足够后，即可查看走势图和回放。 （#2533）

### 变更

- 桌面应用和独立 CLI 现在使用随附的 **tm-engine** 采集用量。 （#2484）
- 设置中已移除旧的用量采集引擎卡片。 （#2535）
- **Antigravity** 的额度来源现称为**CLI（推荐）**、**混合模式（RPC / OAuth）**和**仅使用已关联账号（OAuth）**，默认仍使用 CLI。 （#2523）

### 改进

- 在**侧边栏**卡片内切换工具与模型，或展开和收起子代理会话时，卡片大小会平滑变化。动效会遵循减少动态效果的设置。 （#2527）
- 设置和其他功能按需加载，减少桌面应用启动时的开销和内存占用。 （#2510、#2515）
- 离开仪表板的 3D 活动视图或**实时流向拓扑**后，图表占用的显存更少。 （#2507）
- 远程设备停止发送系统监控数据后，仪表板会显示最后更新时间，设备详情也会保留最后一次读数。 （#2512）
- 持续增长的大型 **Codex** 会话刷新更快。扫描如果反复超时，Token Monitor 会在后台补扫，其他工具的用量可继续更新。 （#2493、#2501）

### 修复

- 仪表板位于后台时，关闭系统监控后，二维活动热图也能正常显示。 （#2514）
- **Cursor** 和 **OpenCode** 账号在自动刷新额度时不会消失。 （#2466）
- **AI 工具额度**或**侧边栏**只显示一个账号时，**Codex** 不再提供切换到当前账号的操作，**Antigravity** 则可以切换到其他已保存的账号。 （#2483）
- **Antigravity CLI** 连续两次未能取得额度后，会等待十分钟再自动检查当前账号。仍可手动刷新。 （#2458）
- 使用 1.5.22 或更新版本的 **Antigravity CLI** 时，额度刷新不再生成单次日志，也不会因此触发 Windows 安全软件的误报。 （#2517）
- 当请求的消息记录中包含实际模型时，VS Code 的 **CodeBuddy** 扩展用量会归到对应模型。 （#2497）
- **Codex** 分支会话缺少父会话元数据时，从父会话复制的任务不会再算作新增用量。 （#2506）
- **Codex** 压缩会话存档被重写后，即使文件大小和修改时间相同，用量也会更新。 （#2494、#2511）
- VS Code 的 **Copilot Chat** 现在会计入此前漏读 Token 数量的回复。 （#2494、#2518）
- 修正部分会话的用量和费用，包括 **Claude Desktop** 的缓存输入、**Goose** 的不完整用量记录，以及 **Crush**、**Mux** 和 **Trae** 报告的费用。 （#2491）
- **Fx** 现在会计入单独报告的推理 Tokens，并保留未能匹配到对话轮次的用量。 （#2494）
- **OpenClaw** 旧数据目录和 **Hermes** 其他默认目录中的会话也能实时更新用量。Windows 上的相关工具也会随重定向后的主目录更新。 （#2502）
<!-- app-update-notes:zh:end -->

## 下载

> [!NOTE]
> **Windows：** 本版本暂未进行代码签名。应用内更新不受影响。新安装时，Microsoft Defender SmartScreen 可能显示“Windows 已保护你的电脑”，请点击**更多信息**，再点击**仍要运行**。

- **macOS Apple Silicon** — [Token-Monitor-0.119.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-0.119.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.119.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-0.119.0-x64.dmg)
- **Windows 安装版** — [Token-Monitor-Setup-0.119.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-Setup-0.119.0.exe)
- **Linux x64** — [Token-Monitor-0.119.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-0.119.0.AppImage)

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

- **側邊欄**的**所有裝置**卡片預設以**精簡**呈現。從卡片頂端切換到**詳細**，即可查看使用量長條、容量，以及分開列出的網路與磁碟傳輸速率。 （#2512）
- 在 **Windows** 上，可到 **AI 工具額度**開啟**使用 Cursor 桌面版登入**，用這部裝置上已加密儲存的登入資料連結帳號。此選項預設關閉。 （#2520）
- Token Monitor 現在會將 **Pi Roam** 會話納入 **Pi** 用量。 （#2494）
- 現在可在桌面應用程式的**社群排行榜**查看每週名次走勢。累積足夠的每日排名後，即可查看圖表與重播。 （#2533）

### 變更

- 桌面應用程式與獨立 CLI 現在使用隨附的 **tm-engine** 收集用量。 （#2484）
- 設定中已移除舊的用量收集引擎卡片。 （#2535）
- **Antigravity** 的額度來源現稱為**CLI（推薦）**、**混合模式（RPC／OAuth）**和**只用已連結帳戶（OAuth）**，預設仍使用 CLI。 （#2523）

### 改進

- 在**側邊欄**卡片中切換工具與模型，或展開、收合子代理會話時，卡片會平順地調整大小。動態效果會依照減少動態效果的設定調整。 （#2527）
- 需要時才載入設定和其他功能，減少桌面應用程式啟動時的工作量與記憶體用量。 （#2510、#2515）
- 離開儀表板的 3D 活動檢視或**即時流向拓撲**後，圖表會釋放繪圖記憶體。 （#2507）
- 遠端裝置停止傳送系統監控資料後，儀表板會顯示最後更新時間，裝置詳細資料仍可查看最後一次讀數。 （#2512）
- 持續增加的大型 **Codex** 會話更新得更快。掃描若多次逾時，Token Monitor 會在背景補掃，其他工具的用量仍會繼續更新。 （#2493、#2501）

### 修復

- 儀表板在背景時，關閉系統監控後，2D 活動熱圖也會正常顯示。 （#2514）
- **Cursor** 和 **OpenCode** 帳號在自動更新額度時會維持顯示。 （#2466）
- **AI 工具額度**或**側邊欄**只有一個帳號時，**Codex** 不會再顯示切換至目前帳號的操作，**Antigravity** 則可以切換到其他已儲存的帳號。 （#2483）
- **Antigravity CLI** 連續兩次未取得額度時，會等十分鐘後再自動檢查目前帳號。你仍可手動重新整理。 （#2458）
- 使用 1.5.22 或更新版本的 **Antigravity CLI** 時，更新額度不再逐次產生日誌，也不會因此觸發 Windows 防毒軟體誤報。 （#2517）
- 若請求的訊息紀錄有提供實際模型，VS Code 的 **CodeBuddy** 擴充功能用量會歸入該模型。 （#2497）
- **Codex** 分支會話缺少父會話的中繼資料時，從父會話複製的工作不會再被計為新增用量。 （#2506）
- **Codex** 壓縮會話封存檔被改寫後，即使檔案大小與修改時間相同，用量也會更新。 （#2494、#2511）
- VS Code 的 **Copilot Chat** 現在會計入先前漏讀 Token 數量的回覆。 （#2494、#2518）
- 修正部分會話的用量與費用，包括 **Claude Desktop** 的快取輸入、**Goose** 的不完整用量紀錄，以及 **Crush**、**Mux** 和 **Trae** 回報的費用。 （#2491）
- **Fx** 現在會計入另外回報的推理 Token，並保留無法配對至對話輪次的用量。 （#2494）
- **OpenClaw** 舊資料夾和 **Hermes** 其他預設資料夾中的會話可以即時更新用量。Windows 上的相關工具也會跟隨重新導向後的家目錄。 （#2502）
<!-- app-update-notes:zh-TW:end -->

## 下載

> **Windows：** 本版本暫未進行程式碼簽章。應用程式內更新不受影響。新安裝時，Microsoft Defender SmartScreen 可能顯示「Windows 已保護您的電腦」，請點選**其他資訊**，再點選**仍要執行**。

- **macOS Apple Silicon** — [Token-Monitor-0.119.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-0.119.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.119.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-0.119.0-x64.dmg)
- **Windows 安裝版** — [Token-Monitor-Setup-0.119.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-Setup-0.119.0.exe)
- **Linux x64** — [Token-Monitor-0.119.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-0.119.0.AppImage)

</details>

<details>
<summary><strong>한국어</strong></summary>

## 한국어

## 업데이트 내용

<!-- app-update-notes:ko:start -->
### 추가

- **가장자리 도크**의 **모든 기기** 카드는 **간략** 보기로 열립니다. 카드 상단에서 **상세**로 바꾸면 사용량 막대와 용량을 확인하고 네트워크와 디스크의 전송 속도를 따로 볼 수 있습니다. (#2512)
- **Windows**의 **AI 도구 한도**에서 **Cursor 데스크톱 로그인 사용**을 켜면 이 기기에 암호화되어 저장된 로그인으로 계정을 연결할 수 있습니다. 기본값은 꺼짐입니다. (#2520)
- 이제 **Pi Roam** 세션의 사용량도 **Pi**에 포함됩니다. (#2494)
- 데스크톱 앱의 **커뮤니티 순위표**에서 주간 순위 추이를 확인할 수 있습니다. 일별 순위가 충분히 쌓이면 그래프와 다시 보기를 이용할 수 있습니다. (#2533)

### 변경

- 데스크톱 앱과 독립 실행형 CLI는 이제 함께 제공되는 **tm-engine**으로 사용량을 수집합니다. (#2484)
- 설정에서 기존 사용량 엔진 카드를 제거했습니다. (#2535)
- **Antigravity**의 한도 소스 이름이 **CLI (권장)**, **하이브리드 (RPC 및 OAuth)**, **연결된 계정만 사용 (OAuth)**으로 바뀌었습니다. 기본값은 그대로 CLI입니다. (#2523)

### 개선

- **가장자리 도크** 카드에서 도구와 모델 보기를 전환하거나 하위 에이전트 세션을 접고 펼 때 카드 크기가 부드럽게 바뀝니다. 동작 줄이기 설정도 적용됩니다. (#2527)
- 설정과 일부 기능은 필요할 때 불러와 데스크톱 앱의 시작 부담과 메모리 사용량을 줄였습니다. (#2510, #2515)
- 대시보드에서 3D 활동 보기나 **실시간 플로우**를 벗어나면 차트가 차지하는 그래픽 메모리가 줄어듭니다. (#2507)
- 원격 기기의 시스템 측정값 수신이 끊기면 대시보드에 마지막 업데이트 시간이 표시됩니다. 마지막 측정값은 기기 상세 화면에서 확인할 수 있습니다. (#2512)
- 기록이 계속 쌓이는 대용량 **Codex** 세션의 사용량이 더 빠르게 갱신됩니다. 스캔 시간이 연달아 초과되면 백그라운드에서 다시 수집하는 동안에도 다른 도구의 사용량은 계속 갱신됩니다. (#2493, #2501)

### 수정

- 대시보드가 백그라운드에 있을 때 시스템 모니터를 꺼도 2D 활동 히트맵이 표시됩니다. (#2514)
- 자동 한도 갱신 중에도 **Cursor**와 **OpenCode** 계정이 목록에 계속 표시됩니다. (#2466)
- **AI 도구 한도**나 **가장자리 도크**에 계정이 하나만 표시될 때, **Codex**는 이미 사용 중인 계정으로의 전환을 표시하지 않고 **Antigravity**는 다른 저장 계정으로 전환할 수 있습니다. (#2483)
- **Antigravity CLI**에서 한도를 두 번 연속 가져오지 못하면 10분 뒤에 현재 로그인 계정을 자동으로 다시 확인합니다. 수동 새로고침은 계속 사용할 수 있습니다. (#2458)
- **Antigravity CLI** 1.5.22 이상에서는 한도를 갱신할 때마다 로그 파일이 쌓이거나 이로 인해 Windows 백신이 오탐하는 문제가 해결됐습니다. (#2517)
- 요청의 메시지 기록에 실제 모델 정보가 있으면 VS Code **CodeBuddy** 확장 프로그램의 사용량이 해당 모델에 집계됩니다. (#2497)
- 상위 세션의 메타데이터가 없는 **Codex** 포크에서 상위 세션의 작업을 새 사용량으로 중복 집계하던 문제를 수정했습니다. (#2506)
- **Codex** 압축 세션 보관 파일을 덮어쓴 뒤 파일 크기와 수정 시간이 같아도 사용량이 갱신됩니다. (#2494, #2511)
- VS Code의 **Copilot Chat**이 이전에 토큰 수를 읽지 못했던 응답도 사용량에 집계합니다. (#2494, #2518)
- **Claude Desktop**의 캐시된 입력, **Goose**의 일부 사용 기록, **Crush**, **Mux**, **Trae**가 보고한 비용 등 일부 세션의 사용량과 비용 집계를 바로잡았습니다. (#2491)
- **Fx**는 별도로 보고된 추론 토큰을 집계하고 대화 차례와 연결되지 않은 사용량도 유지합니다. (#2494)
- **OpenClaw**의 이전 데이터 폴더와 **Hermes**의 추가 기본 폴더에 있는 세션도 사용량을 실시간으로 갱신합니다. Windows에서 홈 폴더를 옮긴 경우에도 해당 도구의 사용량을 추적합니다. (#2502)
<!-- app-update-notes:ko:end -->

## 다운로드

> **Windows:** 이번 버전은 일시적으로 코드 서명 없이 제공됩니다. 앱 내 업데이트는 평소처럼 작동합니다. 새로 설치할 때 Microsoft Defender SmartScreen의 "Windows의 PC 보호" 화면이 나타나면 **추가 정보**를 누른 뒤 **실행**을 누르세요.

- **macOS Apple Silicon** — [Token-Monitor-0.119.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-0.119.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.119.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-0.119.0-x64.dmg)
- **Windows 설치 버전** — [Token-Monitor-Setup-0.119.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-Setup-0.119.0.exe)
- **Linux x64** — [Token-Monitor-0.119.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-0.119.0.AppImage)

</details>

<details>
<summary><strong>日本語</strong></summary>

## 日本語

## 更新内容

<!-- app-update-notes:ja:start -->
### 追加

- **エッジドック**の**すべてのデバイス**カードは、初期状態で**コンパクト**表示になります。カード上部で**詳細**に切り替えると、使用量バーや容量のほか、ネットワークとディスクの転送速度を個別に確認できます。 (#2512)
- **Windows** では、**AIツール制限**で**Cursor デスクトップのログインを使用**をオンにすると、このデバイスに暗号化して保存されたログイン情報でアカウントを連携できます。初期状態ではオフです。 (#2520)
- **Pi Roam** のセッションを **Pi** の使用量として集計できるようになりました。 (#2494)
- デスクトップアプリの**コミュニティランキング**で週間の順位の推移を確認できるようになりました。日別の順位データがそろうと、グラフとリプレイを利用できます。 (#2533)

### 変更

- デスクトップアプリと単体 CLI は、同梱の **tm-engine** で使用量を収集するようになりました。 (#2484)
- 設定から従来の使用量収集エンジンのカードを削除しました。 (#2535)
- **Antigravity** の使用量上限の取得元は、**CLI（推奨）**、**ハイブリッド（RPC / OAuth）**、**連携済みアカウントのみ（OAuth）**という名前になりました。既定値は引き続き CLI です。 (#2523)

### 改善

- **エッジドック**のカードでツールとモデルの表示を切り替えたり、サブエージェントのセッションを展開・折りたたみしたりすると、カードの大きさが滑らかに変わります。視差効果を減らす設定にも対応しています。 (#2527)
- 設定や一部の機能を必要になったときに読み込み、デスクトップアプリの起動時の処理とメモリ使用量を減らしました。 (#2510, #2515)
- ダッシュボードの 3D アクティビティ表示や**ライブトポロジー**から別の画面に移ると、グラフィックスメモリの使用量が減ります。 (#2507)
- リモートデバイスからシステム情報が届かなくなると、ダッシュボードに最終更新時刻が表示されます。デバイスの詳細では最後に受信した値を確認できます。 (#2512)
- ログが増え続けている大きな **Codex** セッションでも、使用量の更新が速くなりました。スキャンが繰り返しタイムアウトした場合は、ほかのツールの更新を続けながらバックグラウンドで再スキャンします。 (#2493, #2501)

### 修正

- ダッシュボードが背面にあるときにシステムモニターをオフにしても、2D アクティビティのヒートマップが表示されるようになりました。 (#2514)
- 使用量上限の自動更新中に **Cursor** や **OpenCode** のアカウントが一覧から消える問題を修正しました。 (#2466)
- **AIツール制限**や**エッジドック**にアカウントが1件だけ表示される場合、**Codex** では使用中のアカウントへの切り替えが表示されなくなり、**Antigravity** では別の保存済みアカウントに切り替えられるようになりました。 (#2483)
- **Antigravity CLI** の使用量上限を2回続けて取得できない場合、10分待ってからログイン中のアカウントを自動で再確認します。手動更新は引き続き利用できます。 (#2458)
- **Antigravity CLI** 1.5.22 以降では、上限を確認するたびにログが増えたり、それが原因で Windows のウイルス対策ソフトが誤検知したりする問題を修正しました。 (#2517)
- リクエストのメッセージ履歴に実際のモデル名がある場合、VS Code の **CodeBuddy** 拡張機能の使用量をそのモデルに集計するようになりました。 (#2497)
- 親セッションのメタデータがない **Codex** のフォークで、親からコピーしたタスクの使用量を重複計上する問題を修正しました。 (#2506)
- **Codex** の圧縮済みセッションアーカイブを上書きした場合、ファイルのサイズと更新時刻が同じでも使用量が更新されるようになりました。 (#2494, #2511)
- VS Code の **Copilot Chat** で、これまでトークン数を読み取れなかった応答も集計するようになりました。 (#2494, #2518)
- **Claude Desktop** のキャッシュ済み入力、**Goose** の一部の使用履歴、**Crush**、**Mux**、**Trae** が報告したコストなど、一部のセッションの集計を修正しました。 (#2491)
- **Fx** では個別に報告された推論トークンを集計し、会話のターンと照合できなかった使用量も保持します。 (#2494)
- **OpenClaw** の旧データフォルダーや **Hermes** の追加の既定フォルダーにあるセッションも、使用量がリアルタイムで更新されるようになりました。Windows でホームフォルダーの場所を変更した場合も、対象ツールの使用量を追跡できます。 (#2502)
<!-- app-update-notes:ja:end -->

## ダウンロード

> **Windows:** このリリースは一時的にコード署名なしで提供しています。アプリ内アップデートは通常どおり利用できます。新規インストール時に Microsoft Defender SmartScreen の「Windows によって PC が保護されました」が表示された場合は、**詳細情報**を選び、**実行**を選んでください。

- **macOS Apple Silicon** — [Token-Monitor-0.119.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-0.119.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.119.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-0.119.0-x64.dmg)
- **Windows インストーラー** — [Token-Monitor-Setup-0.119.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-Setup-0.119.0.exe)
- **Linux x64** — [Token-Monitor-0.119.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.119.0/Token-Monitor-0.119.0.AppImage)

</details>

</details>

<details>
<summary><strong>Full Changelog:</strong> <a href="https://github.com/Javis603/token-monitor/compare/v0.118.0...v0.119.0">v0.118.0...v0.119.0</a></summary>

<!-- github-generated-release-notes -->

</details>
