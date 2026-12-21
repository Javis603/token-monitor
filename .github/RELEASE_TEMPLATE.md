# English

## What's changed

<!-- app-update-notes:en:start -->
### Added

- **HTTPS Hub pairing:** Optionally publish a Hub through an HTTPS reverse proxy while keeping the Hub bound to localhost. Leaving the address blank keeps direct LAN hosting. (#2147)
- **CLI loopback Hub secrets:** `tm setup` and `tm settings` can protect a Hub that listens only on localhost with an optional shared secret, with controls to replace or remove it. (#2169)
- **Tray Dashboard entry:** Open or bring the Dashboard to the front from the tray menu, including tray-only mode. (#2190)

### Improved

- **Usage tracking:** Detects activity from additional Grok, Copilot, Antigravity and OpenCode locations and refreshes it promptly. (#2189, #2192)
- **Live scans on Windows:** Use fewer Rayon threads on Windows x64 systems with more than four CPUs. (#2177)
- **Collection performance:** Avoid repeated project and OpenCode metadata work during repeated scans. (#2183, #2184)
- **Update notes:** Update cards now show the selected translated release notes even when a release has a long generated changelog. (#2168)
- **Cost display:** Usage costs now follow the currency's precision consistently across Dashboard, tray, Edge Dock and widget views. (#2167)

### Fixed

- **Antigravity limits:** The blocked five-hour lane keeps its percentage, meter and reset time when the weekly quota is exhausted. (#2193)
- **Muse limits:** Provider and account names stay aligned, and empty Muse Code placeholders no longer hide a working Muse Web reading. (#2182)
- **Usage range settings:** Tooltips close when buttons are toggled or moved. (#2180)
- **Hub settings layout:** Connection cards no longer wrap unnecessarily. (#2187)
<!-- app-update-notes:en:end -->
## Download

> [!NOTE]
> **Windows:** this release is temporarily not code-signed. Updating from within the app works as usual. For a new install, Microsoft Defender SmartScreen may show "Windows protected your PC". Select **More info**, then **Run anyway**.

- **macOS Apple Silicon** — [Token-Monitor-0.111.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-0.111.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.111.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-0.111.0-x64.dmg)
- **Windows Installer** — [Token-Monitor-Setup-0.111.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-Setup-0.111.0.exe)
- **Linux x64** — [Token-Monitor-0.111.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-0.111.0.AppImage)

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

- **HTTPS Hub 配对：** 可选通过 HTTPS 反向代理发布 Hub，同时让 Hub 只绑定本机。留空地址则继续直接通过局域网连接。 （#2147）
- **CLI 回环 Hub 共享密钥：** `tm setup` 和 `tm settings` 可为只在本机监听的 Hub 设置共享密钥，并可替换或移除密钥。 （#2169）
- **托盘仪表板入口：** 可从托盘菜单打开仪表板或将其置于前台，托盘模式下也可用。 （#2190）

### 改进

- **用量追踪：** 支持从更多 Grok、Copilot、Antigravity 和 OpenCode 位置识别活动，并及时刷新。 （#2189、#2192）
- **Windows 实时扫描：** 在 CPU 超过四个核心的 Windows x64 系统上减少 Rayon 线程数。 （#2177）
- **采集性能：** 重复扫描时减少重复处理项目和 OpenCode 会话元数据。 （#2183、#2184）
- **更新说明：** 即使发布说明包含较长的自动生成变更记录，更新卡片也会显示所选语言的说明。 （#2168）
- **费用显示：** 仪表板、托盘、侧边栏和小组件中的用量费用会统一遵循货币精度。 （#2167）

### 修复

- **Antigravity 额度：** 每周额度耗尽后，被阻止的五小时额度仍会显示百分比、进度条和重置时间。 （#2193）
- **Muse 额度：** 服务商和账号名称保持一致，Muse Web 已有读数时也不会显示空的 Muse Code 占位行。 （#2182）
- **用量范围设置：** 切换或移动按钮时会关闭工具提示。 （#2180）
- **Hub 设置布局：** 连接卡片不再出现不必要的换行。 （#2187）
<!-- app-update-notes:zh:end -->

## 下载

> [!NOTE]
> **Windows：** 本版本暂未进行代码签名。应用内更新不受影响。新安装时，Microsoft Defender SmartScreen 可能显示“Windows 已保护你的电脑”，请点击**更多信息**，再点击**仍要运行**。

- **macOS Apple Silicon** — [Token-Monitor-0.111.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-0.111.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.111.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-0.111.0-x64.dmg)
- **Windows 安装版** — [Token-Monitor-Setup-0.111.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-Setup-0.111.0.exe)
- **Linux x64** — [Token-Monitor-0.111.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-0.111.0.AppImage)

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

- **HTTPS Hub 配對：** 可選擇透過 HTTPS 反向代理發布 Hub，同時讓 Hub 只繫結本機。留空位址則繼續直接透過區域網路連線。 （#2147）
- **CLI 回環 Hub 共用密鑰：** `tm setup` 與 `tm settings` 可為只在本機監聽的 Hub 設定共用密鑰，並可替換或移除密鑰。 （#2169）
- **選單列儀表板入口：** 可從選單列選單開啟儀表板或將其帶到最前方，僅選單列模式也能使用。 （#2190）

### 改進

- **用量追蹤：** 支援從更多 Grok、Copilot、Antigravity 與 OpenCode 位置識別活動，並及時更新。 （#2189、#2192）
- **Windows 即時掃描：** 在 CPU 超過四個核心的 Windows x64 系統上減少 Rayon 執行緒數。 （#2177）
- **採集效能：** 重複掃描時減少重複處理專案與 OpenCode 會話中繼資料。 （#2183、#2184）
- **更新說明：** 即使發布說明包含較長的自動產生變更紀錄，更新卡片也會顯示所選語言的說明。 （#2168）
- **費用顯示：** 儀表板、選單列、側邊欄與小工具中的用量費用會統一遵循貨幣精度。 （#2167）

### 修復

- **Antigravity 額度：** 每週額度耗盡後，被阻止的五小時額度仍會顯示百分比、進度條與重設時間。 （#2193）
- **Muse 額度：** 服務商與帳號名稱保持一致，Muse Web 已有讀數時也不會顯示空的 Muse Code 佔位列。 （#2182）
- **用量範圍設定：** 切換或移動按鈕時會關閉工具提示。 （#2180）
- **Hub 設定版面：** 連線卡片不再出現不必要的換行。 （#2187）
<!-- app-update-notes:zh-TW:end -->

## 下載

> **Windows：** 本版本暫未進行程式碼簽章。應用程式內更新不受影響。新安裝時，Microsoft Defender SmartScreen 可能顯示「Windows 已保護您的電腦」，請點選**其他資訊**，再點選**仍要執行**。

- **macOS Apple Silicon** — [Token-Monitor-0.111.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-0.111.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.111.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-0.111.0-x64.dmg)
- **Windows 安裝版** — [Token-Monitor-Setup-0.111.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-Setup-0.111.0.exe)
- **Linux x64** — [Token-Monitor-0.111.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-0.111.0.AppImage)

</details>

<details>
<summary><strong>한국어</strong></summary>

## 한국어

## 업데이트 내용

<!-- app-update-notes:ko:start -->
### 추가

- **HTTPS Hub 페어링:** HTTPS 역방향 프록시를 통해 Hub를 게시하면서 Hub는 로컬호스트에만 바인딩할 수 있습니다. 주소를 비워 두면 직접 LAN 연결을 유지합니다. (#2147)
- **CLI 루프백 Hub 공유 비밀:** `tm setup` 및 `tm settings`에서 localhost에만 바인딩된 Hub에 선택적 공유 비밀을 설정하고, 비밀을 교체하거나 삭제할 수 있습니다. (#2169)
- **트레이 대시보드 항목:** 트레이 메뉴에서 대시보드를 열거나 앞으로 가져올 수 있으며, 트레이 전용 모드에서도 사용할 수 있습니다. (#2190)

### 개선

- **사용량 추적:** 추가 Grok, Copilot, Antigravity 및 OpenCode 위치의 활동을 감지하고 빠르게 반영합니다. (#2189, #2192)
- **Windows 실시간 스캔:** CPU가 4개를 넘는 Windows x64 시스템에서 Rayon 스레드 수를 줄입니다. (#2177)
- **수집 성능:** 반복 스캔에서 프로젝트와 OpenCode 세션 메타데이터를 중복 처리하지 않습니다. (#2183, #2184)
- **업데이트 안내:** 자동 생성 변경 기록이 긴 릴리스에서도 업데이트 카드에 선택한 언어의 안내를 표시합니다. (#2168)
- **비용 표시:** 대시보드, 트레이, 가장자리 도크와 위젯의 사용 비용이 통화 정밀도를 일관되게 따릅니다. (#2167)

### 수정

- **Antigravity 한도:** 주간 한도가 소진되어 차단된 5시간 한도에도 백분율, 미터와 재설정 시간이 표시됩니다. (#2193)
- **Muse 한도:** 공급자와 계정 이름이 일치하며, Muse Web에 읽기 값이 있으면 빈 Muse Code 자리 표시 행을 표시하지 않습니다. (#2182)
- **사용량 범위 설정:** 버튼을 전환하거나 이동하면 툴팁이 닫힙니다. (#2180)
- **Hub 설정 레이아웃:** 연결 카드가 불필요하게 줄바꿈되지 않습니다. (#2187)
<!-- app-update-notes:ko:end -->

## 다운로드

> **Windows:** 이번 버전은 일시적으로 코드 서명 없이 제공됩니다. 앱 내 업데이트는 평소처럼 작동합니다. 새로 설치할 때 Microsoft Defender SmartScreen의 "Windows의 PC 보호" 화면이 나타나면 **추가 정보**를 누른 뒤 **실행**을 누르세요.

- **macOS Apple Silicon** — [Token-Monitor-0.111.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-0.111.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.111.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-0.111.0-x64.dmg)
- **Windows 설치 버전** — [Token-Monitor-Setup-0.111.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-Setup-0.111.0.exe)
- **Linux x64** — [Token-Monitor-0.111.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-0.111.0.AppImage)

</details>

<details>
<summary><strong>日本語</strong></summary>

## 日本語

## 更新内容

<!-- app-update-notes:ja:start -->
### 追加

- **HTTPS Hub ペアリング:** HTTPS リバースプロキシ経由で Hub を公開しながら、Hub は localhost にだけバインドできます。アドレスを空欄にすると、直接 LAN 接続を使い続けます。 (#2147)
- **CLI のループバック Hub 共有シークレット:** `tm setup` と `tm settings` で localhost にだけバインドされた Hub に任意の共有シークレットを設定し、交換や削除もできます。 (#2169)
- **トレイのダッシュボード項目:** トレイメニューからダッシュボードを開くか前面に表示できます。トレイ専用モードでも利用できます。 (#2190)

### 改善

- **使用量の追跡:** Grok、Copilot、Antigravity、OpenCode の追加の場所でのアクティビティを検出し、すばやく反映します。 (#2189, #2192)
- **Windows のリアルタイムスキャン:** CPU が 4 個を超える Windows x64 システムでは Rayon スレッド数を減らします。 (#2177)
- **収集パフォーマンス:** 繰り返しのスキャンでプロジェクトと OpenCode セッションメタデータを重複処理しません。 (#2183, #2184)
- **アップデート案内:** 自動生成された変更履歴が長いリリースでも、アップデートカードに選択した言語の案内を表示します。 (#2168)
- **費用の表示:** ダッシュボード、トレイ、エッジドック、ウィジェットの使用料金が通貨の精度に従って一貫して表示されます。 (#2167)

### 修正

- **Antigravity の上限:** 週ごとの上限でブロックされた 5 時間の上限にも、割合、メーター、リセット時刻を表示します。 (#2193)
- **Muse の上限:** プロバイダーとアカウント名が一致し、Muse Web に読み取り値がある場合は空の Muse Code プレースホルダー行を表示しません。 (#2182)
- **使用量範囲の設定:** ボタンを切り替えたり移動したりするとツールチップを閉じます。 (#2180)
- **Hub 設定のレイアウト:** 接続カードが不必要に折り返されなくなりました。 (#2187)
<!-- app-update-notes:ja:end -->

## ダウンロード

> **Windows:** このリリースは一時的にコード署名なしで提供しています。アプリ内アップデートは通常どおり利用できます。新規インストール時に Microsoft Defender SmartScreen の「Windows によって PC が保護されました」が表示された場合は、**詳細情報**を選び、**実行**を選んでください。

- **macOS Apple Silicon** — [Token-Monitor-0.111.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-0.111.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.111.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-0.111.0-x64.dmg)
- **Windows インストーラー** — [Token-Monitor-Setup-0.111.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-Setup-0.111.0.exe)
- **Linux x64** — [Token-Monitor-0.111.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.111.0/Token-Monitor-0.111.0.AppImage)

</details>

</details>

<details>
<summary><strong>Full Changelog:</strong> <a href="https://github.com/Javis603/token-monitor/compare/v0.110.0...v0.111.0">v0.110.0...v0.111.0</a></summary>

<!-- github-generated-release-notes -->

</details>
