# English

## What's changed

<!-- app-update-notes:en:start -->
### Added

- The Dashboard now has a **yearly recap** that plays your year of AI usage as one continuous animation, from tokens and cost to your top tools, models and projects. It ends with a card you can save or copy as a PNG. (#2197, #2275)
- From December 15 to January 31, the widget invites you to watch your **yearly recap** once there is enough usage to show. Choose **Later** to keep it as a card on Home, or open it from the tray menu. (#2272)
- **LongCat** models now have their own icon and color. (#2226)

### Improved

- On **macOS**, Token Monitor uses less CPU in the background when your AI tools have thousands of session folders. (#2238)
- On **Windows**, keeping up with session changes uses less CPU, especially with many **Antigravity CLI** conversations. (#2263)
- Session information updates faster when **Claude Code** or **Codex** transcripts, or the **OpenCode** database, are very large. (#2249, #2250, #2252)
- The running and waiting indicators in **Edge Dock** use less CPU and GPU. (#2260)
- The **Gemini CLI** icon matches the style of other tools, and its usage bars are easier to see on dark themes. (#2242)

### Fixed

- On **Windows** displays with fractional scaling, the widget, Dashboard and tray popover no longer grow after being reopened or after restarting the app. (#2277)
- With Hub sync, sessions and projects for **This week**, **Last 7 days** and **Last 30 days** stay available after midnight while another device is asleep. (#2267)
- Syncing a device with a very large number of sessions this month now keeps its daily input, cache and output breakdown for the last 30 days. (#2256)
- **WorkBuddy** quotas count used-up credit packages until they expire, so the remaining percentage no longer jumps up when a package runs out. (#2273)
- **WorkBuddy** and **CodeBuddy** sessions stay marked as running between tool steps, and finished subagents no longer appear to be running for up to 10 minutes. (#2274)
- **Volcengine** shows as linked in Settings when either Coding Plan or Agent Plan works with the same access key. (#2262)
<!-- app-update-notes:en:end -->
## Download

> [!NOTE]
> **Windows:** this release is temporarily not code-signed. Updating from within the app works as usual. For a new install, Microsoft Defender SmartScreen may show "Windows protected your PC". Select **More info**, then **Run anyway**.

- **macOS Apple Silicon** — [Token-Monitor-0.114.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-0.114.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.114.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-0.114.0-x64.dmg)
- **Windows Installer** — [Token-Monitor-Setup-0.114.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-Setup-0.114.0.exe)
- **Linux x64** — [Token-Monitor-0.114.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-0.114.0.AppImage)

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

- 仪表板新增**年度回顾**，用一段连贯的动画带你看完一年的 AI 用量，从 Token 和费用，到最常用的工具、模型和项目。最后会生成一张卡片，可保存或复制为 PNG。 （#2197、#2275）
- 12 月 15 日至 1 月 31 日期间，只要用量记录足够，主窗口就会邀请你观看**年度回顾**。选择**稍后**会在主页保留一张卡片，也可以从托盘菜单打开。 （#2272）
- **LongCat** 模型现在有专属的图标和颜色。 （#2226）

### 改进

- 在 **macOS** 上，AI 工具积累了数千个会话文件夹时，Token Monitor 在后台占用的 CPU 更少。 （#2238）
- 在 **Windows** 上，跟踪会话变化时占用的 CPU 更少，**Antigravity CLI** 对话较多时尤其明显。 （#2263）
- **Claude Code**、**Codex** 的会话记录或 **OpenCode** 的数据库很大时，会话信息更新得更快。 （#2249、#2250、#2252）
- **侧边栏**的运行中和等待中指示动画占用的 CPU 和 GPU 更少。 （#2260）
- **Gemini CLI** 的图标与其他工具风格一致，用量条在深色主题下也更清楚。 （#2242）

### 修复

- 在使用非整数缩放的 **Windows** 屏幕上，重新打开窗口或重启应用后，主窗口、仪表板和托盘弹窗不会再越变越大。 （#2277）
- 使用 Hub 同步时，即使有设备在休眠，过了午夜仍可查看**本周**、**最近 7 天**和**最近 30 天**的会话与项目。 （#2267）
- 本月会话数量很多的设备在同步后，会保留最近 30 天每日的输入、缓存和输出明细。 （#2256）
- **WorkBuddy** 额度会计入已用完但尚未过期的积分包，某个积分包用完时，剩余百分比不会再突然回升。 （#2273）
- **WorkBuddy** 和 **CodeBuddy** 会话在工具步骤之间会保持运行中状态，已结束的子代理也不会再继续显示为运行中长达 10 分钟。 （#2274）
- Coding Plan 和 Agent Plan 使用同一访问密钥时，只要其中一个可用，**Volcengine** 就会在设置中显示为已连接。 （#2262）
<!-- app-update-notes:zh:end -->

## 下载

> [!NOTE]
> **Windows：** 本版本暂未进行代码签名。应用内更新不受影响。新安装时，Microsoft Defender SmartScreen 可能显示“Windows 已保护你的电脑”，请点击**更多信息**，再点击**仍要运行**。

- **macOS Apple Silicon** — [Token-Monitor-0.114.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-0.114.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.114.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-0.114.0-x64.dmg)
- **Windows 安装版** — [Token-Monitor-Setup-0.114.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-Setup-0.114.0.exe)
- **Linux x64** — [Token-Monitor-0.114.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-0.114.0.AppImage)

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

- 儀表板新增**年度回顧**，用一段連貫的動畫帶你看完一年的 AI 用量，從 Token 與費用，到最常用的工具、模型與專案。最後會產生一張卡片，可儲存或複製為 PNG。 （#2197、#2275）
- 12 月 15 日至 1 月 31 日期間，只要用量紀錄足夠，主視窗就會邀請你觀看**年度回顧**。選擇**稍後**會在主頁保留一張卡片，也可以從系統匣或選單列的選單開啟。 （#2272）
- **LongCat** 模型現在有專屬的圖示與顏色。 （#2226）

### 改進

- 在 **macOS** 上，AI 工具累積了數千個會話資料夾時，Token Monitor 在背景占用的 CPU 更少。 （#2238）
- 在 **Windows** 上，追蹤會話變化時占用的 CPU 更少，**Antigravity CLI** 對話較多時尤其明顯。 （#2263）
- **Claude Code**、**Codex** 的會話紀錄或 **OpenCode** 的資料庫很大時，會話資訊更新得更快。 （#2249、#2250、#2252）
- **側邊欄**的執行中與等待中指示動畫占用的 CPU 與 GPU 更少。 （#2260）
- **Gemini CLI** 的圖示與其他工具風格一致，用量條在深色主題下也更清楚。 （#2242）

### 修復

- 在使用非整數縮放的 **Windows** 螢幕上，重新開啟視窗或重新啟動應用程式後，主視窗、儀表板與系統匣彈出視窗不會再越變越大。 （#2277）
- 使用 Hub 同步時，即使有裝置正在休眠，過了午夜仍可查看**本星期**、**最近 7 日**與**最近 30 日**的會話與專案。 （#2267）
- 本月會話數量很多的裝置在同步後，會保留最近 30 日每日的輸入、快取與輸出明細。 （#2256）
- **WorkBuddy** 額度會計入已用完但尚未到期的點數包，某個點數包用完時，剩餘百分比不會再突然回升。 （#2273）
- **WorkBuddy** 與 **CodeBuddy** 會話在工具步驟之間會保持執行中狀態，已結束的子代理也不會再持續顯示為執行中長達 10 分鐘。 （#2274）
- Coding Plan 與 Agent Plan 使用同一組存取金鑰時，只要其中一個可用，**Volcengine** 就會在設定中顯示為已連線。 （#2262）
<!-- app-update-notes:zh-TW:end -->

## 下載

> **Windows：** 本版本暫未進行程式碼簽章。應用程式內更新不受影響。新安裝時，Microsoft Defender SmartScreen 可能顯示「Windows 已保護您的電腦」，請點選**其他資訊**，再點選**仍要執行**。

- **macOS Apple Silicon** — [Token-Monitor-0.114.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-0.114.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.114.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-0.114.0-x64.dmg)
- **Windows 安裝版** — [Token-Monitor-Setup-0.114.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-Setup-0.114.0.exe)
- **Linux x64** — [Token-Monitor-0.114.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-0.114.0.AppImage)

</details>

<details>
<summary><strong>한국어</strong></summary>

## 한국어

## 업데이트 내용

<!-- app-update-notes:ko:start -->
### 추가

- 대시보드에 한 해의 AI 사용량을 하나로 이어지는 애니메이션으로 돌아보는 **연간 회고**를 추가했습니다. 토큰과 비용부터 가장 많이 쓴 도구, 모델, 프로젝트까지 보여 주며, 마지막 카드는 PNG로 저장하거나 복사할 수 있습니다. (#2197, #2275)
- 12월 15일부터 1월 31일까지 사용 기록이 충분하면 위젯에서 **연간 회고**를 안내합니다. **나중에**를 선택하면 홈에 카드로 남고, 트레이 메뉴에서도 열 수 있습니다. (#2272)
- **LongCat** 모델에 전용 아이콘과 색상이 표시됩니다. (#2226)

### 개선

- **macOS**에서 AI 도구의 세션 폴더가 수천 개일 때 Token Monitor의 백그라운드 CPU 사용량을 줄였습니다. (#2238)
- **Windows**에서 세션 변경을 추적할 때의 CPU 사용량을 줄였습니다. **Antigravity CLI** 대화가 많을수록 효과가 큽니다. (#2263)
- **Claude Code**와 **Codex**의 대화 기록이나 **OpenCode** 데이터베이스가 매우 클 때 세션 정보가 더 빠르게 업데이트됩니다. (#2249, #2250, #2252)
- **가장자리 도크**의 실행 중 및 대기 중 표시기가 CPU와 GPU를 덜 사용합니다. (#2260)
- **Gemini CLI** 아이콘을 다른 도구와 같은 스타일로 맞췄으며, 어두운 테마에서 사용량 막대가 더 잘 보입니다. (#2242)

### 수정

- 배율이 정수가 아닌 **Windows** 디스플레이에서 창을 다시 열거나 앱을 재시작해도 위젯, 대시보드, 트레이 팝오버가 점점 커지지 않습니다. (#2277)
- Hub 동기화를 사용할 때 다른 기기가 절전 상태여도 자정 이후 **이번 주**, **최근 7일**, **최근 30일**의 세션과 프로젝트를 계속 볼 수 있습니다. (#2267)
- 이번 달 세션이 매우 많은 기기를 동기화해도 최근 30일의 일별 입력, 캐시, 출력 내역이 유지됩니다. (#2256)
- **WorkBuddy** 한도에 모두 사용했지만 아직 만료되지 않은 크레딧 패키지를 포함하여, 패키지를 다 써도 남은 비율이 갑자기 올라가지 않습니다. (#2273)
- **WorkBuddy**와 **CodeBuddy** 세션이 도구 단계 사이에도 실행 중으로 유지되고, 완료된 하위 에이전트가 최대 10분 동안 실행 중으로 표시되던 문제를 수정했습니다. (#2274)
- 같은 액세스 키를 사용하는 Coding Plan과 Agent Plan 중 하나라도 작동하면 설정에서 **Volcengine**이 연결됨으로 표시됩니다. (#2262)
<!-- app-update-notes:ko:end -->

## 다운로드

> **Windows:** 이번 버전은 일시적으로 코드 서명 없이 제공됩니다. 앱 내 업데이트는 평소처럼 작동합니다. 새로 설치할 때 Microsoft Defender SmartScreen의 "Windows의 PC 보호" 화면이 나타나면 **추가 정보**를 누른 뒤 **실행**을 누르세요.

- **macOS Apple Silicon** — [Token-Monitor-0.114.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-0.114.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.114.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-0.114.0-x64.dmg)
- **Windows 설치 버전** — [Token-Monitor-Setup-0.114.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-Setup-0.114.0.exe)
- **Linux x64** — [Token-Monitor-0.114.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-0.114.0.AppImage)

</details>

<details>
<summary><strong>日本語</strong></summary>

## 日本語

## 更新内容

<!-- app-update-notes:ja:start -->
### 追加

- ダッシュボードに**年間の振り返り**を追加しました。トークン数や費用から、よく使ったツール、モデル、プロジェクトまで、1 年間の AI 利用をひと続きのアニメーションで振り返れます。最後に表示されるカードは PNG として保存またはコピーできます。 (#2197, #2275)
- 12 月 15 日から 1 月 31 日まで、十分な使用記録があると、ウィジェットが**年間の振り返り**を案内します。**あとで**を選ぶとホームにカードとして残り、トレイメニューからも開けます。 (#2272)
- **LongCat** のモデルに専用のアイコンと色が付きました。 (#2226)

### 改善

- **macOS** で、AI ツールのセッションフォルダーが数千個ある場合のバックグラウンドの CPU 負荷を減らしました。 (#2238)
- **Windows** で、セッションの変更を追跡する際の CPU 負荷を減らしました。**Antigravity CLI** の会話が多い場合に特に効果があります。 (#2263)
- **Claude Code** や **Codex** の会話記録、**OpenCode** のデータベースが非常に大きい場合に、セッション情報の更新が速くなりました。 (#2249, #2250, #2252)
- **エッジドック**の実行中と待機中のインジケーターが使う CPU と GPU を減らしました。 (#2260)
- **Gemini CLI** のアイコンをほかのツールと同じスタイルにそろえ、ダークテーマで使用量バーを見やすくしました。 (#2242)

### 修正

- 表示倍率が整数ではない **Windows** の画面で、ウィンドウを開き直したりアプリを再起動したりしても、ウィジェット、ダッシュボード、トレイポップオーバーが大きくなっていくことがなくなりました。 (#2277)
- Hub 同期の利用時、ほかのデバイスがスリープ中でも、午前 0 時を過ぎたあとに**今週**、**過去7日間**、**過去30日間**のセッションとプロジェクトを引き続き表示できます。 (#2267)
- 今月のセッションが非常に多いデバイスを同期しても、過去 30 日間の日ごとの入力、キャッシュ、出力の内訳が保持されます。 (#2256)
- **WorkBuddy** の利用枠に、使い切ったものの期限が残っているクレジットパッケージも含めるようにしました。パッケージを使い切ったときに残りの割合が急に増えることはありません。 (#2273)
- **WorkBuddy** と **CodeBuddy** のセッションは、ツールの処理の合間も実行中のまま表示されます。完了したサブエージェントが最大 10 分間実行中と表示される問題も修正しました。 (#2274)
- 同じアクセスキーを使う Coding Plan と Agent Plan のどちらかが利用できれば、設定で **Volcengine** が連携済みと表示されます。 (#2262)
<!-- app-update-notes:ja:end -->

## ダウンロード

> **Windows:** このリリースは一時的にコード署名なしで提供しています。アプリ内アップデートは通常どおり利用できます。新規インストール時に Microsoft Defender SmartScreen の「Windows によって PC が保護されました」が表示された場合は、**詳細情報**を選び、**実行**を選んでください。

- **macOS Apple Silicon** — [Token-Monitor-0.114.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-0.114.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.114.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-0.114.0-x64.dmg)
- **Windows インストーラー** — [Token-Monitor-Setup-0.114.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-Setup-0.114.0.exe)
- **Linux x64** — [Token-Monitor-0.114.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.114.0/Token-Monitor-0.114.0.AppImage)

</details>

</details>

<details>
<summary><strong>Full Changelog:</strong> <a href="https://github.com/Javis603/token-monitor/compare/v0.113.0...v0.114.0">v0.113.0...v0.114.0</a></summary>

<!-- github-generated-release-notes -->

</details>
