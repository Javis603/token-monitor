# English

## What's changed

<!-- app-update-notes:en:start -->
### Added

- Hover over or focus the **live rate** in the Widget footer to see the recent trend and per-model rates. Switch between tokens per second and tokens per minute from the card. (#1839, #1853, #1856)

### Improved

- **Quota history** remembers the last period selected for each provider and shares that choice between Limits and Edge Dock. (#1803, #1844)
- The **Widget period indicator** settles with a slight spring, and the backdrop fades in as the **Dashboard session drawer** opens. (#1855)
- Collecting **Antigravity** usage involves fewer repeated scans and disk writes while sessions are idle. (#1834, #1840)
- The **macOS Notch** activity wave uses less CPU at rest. (#1849)

### Fixed

- The always-visible **Edge Dock** opens smoothly at launch without flashing a stub. (#1833)
- The **Edge Dock** and **Notch** play their opening animations when you unlock your Mac. (#1843)
- The **Edge Dock** stays in place when switching macOS Spaces. (#1836)
- On macOS, the **Edge Dock** lands where you release it during a drag, even if you move the pointer again immediately. (#1837)
- Desktop **AI Tool Limits** checks follow the app’s proxy settings, fixing timeouts such as the Antigravity CLI check on macOS. (#1809)
- Restored **Volcengine** personal-plan quota readings for signed-in arkcli users and fixed Ark API key checks for the Coding Plan. (#1825)
- For **Alibaba Token Plan Team** accounts linked via Cookie, the countdown uses the current credit cycle’s reset time when available. (#1841)
<!-- app-update-notes:en:end -->
## Download

- **macOS Apple Silicon** — [Token-Monitor-0.106.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.106.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0-x64.dmg)
- **Windows Installer** — [Token-Monitor-Setup-0.106.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-Setup-0.106.0.exe) (recommended)
- **Windows Portable** — [Token-Monitor-0.106.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0.exe) (no install required)
- **Linux x64** — [Token-Monitor-0.106.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0.AppImage)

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

- 将鼠标悬停在主窗口底栏的**实时速率**上，或用键盘聚焦，即可查看近期趋势和各模型的速率，并在卡片内切换每秒或每分钟的 token 数。 （#1839、#1853、#1856）

### 改进

- 在额度页面和侧边栏打开**额度历史**时，会沿用上次为该供应商选择的周期。 （#1803、#1844）
- 在**主窗口**切换周期时，选中指示条会轻微回弹。打开**仪表板**的会话详情时，背景会逐渐变暗。 （#1855）
- 收集 **Antigravity** 用量时，减少空闲会话的重复扫描和磁盘写入。 （#1834、#1840）
- 空闲时，**macOS 刘海面板**的活动波形占用更少的 CPU。 （#1849）

### 修复

- 设为「始终显示」的**侧边栏**会在启动时平滑展开，避免先闪出一小截。 （#1833）
- 解锁 Mac 后，**侧边栏**和**刘海面板**会播放展开动画。 （#1843）
- 在 macOS 上切换桌面空间时，**侧边栏**会留在原位。 （#1836）
- 在 macOS 上拖动**侧边栏**时，即使松手后马上移动鼠标，也会停在松手的位置。 （#1837）
- 桌面版的 **AI 工具额度**检查会遵循应用的代理设置，修复 macOS 上 Antigravity CLI 等额度检查超时的问题。 （#1809）
- 恢复使用已登录的 arkcli 读取 **Volcengine** 个人套餐额度，并修复 Coding Plan 的 Ark API 密钥检查。 （#1825）
- 使用 Cookie 连接的**阿里云 Token Plan 团队版**账号，在有数据时会按当前额度周期显示重置倒计时。 （#1841）
<!-- app-update-notes:zh:end -->

## 下载

- **macOS Apple Silicon** — [Token-Monitor-0.106.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.106.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0-x64.dmg)
- **Windows 安装版** — [Token-Monitor-Setup-0.106.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-Setup-0.106.0.exe)（推荐）
- **Windows 便携版** — [Token-Monitor-0.106.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0.exe)（免安装）
- **Linux x64** — [Token-Monitor-0.106.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0.AppImage)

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
<summary><strong>Full Changelog:</strong> <a href="https://github.com/Javis603/token-monitor/compare/v0.105.0...v0.106.0">v0.105.0...v0.106.0</a></summary>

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

- 將游標移到主視窗底欄的**即時速度**上，或用鍵盤聚焦，即可查看近期趨勢和各模型的速度，並在卡片內切換每秒或每分鐘的 token 數。 （#1839、#1853、#1856）

### 改進

- 在額度頁面或側邊欄開啟**額度歷史**時，會沿用上次為該供應商選擇的週期。 （#1803、#1844）
- 在**主視窗**切換週期時，選取指示條會輕微回彈。開啟**儀表板**的工作階段詳情時，背景會逐漸變暗。 （#1855）
- 收集 **Antigravity** 用量時，減少閒置工作階段的重複掃描與磁碟寫入。 （#1834、#1840）
- 閒置時，**macOS 瀏海面板**的活動波形使用較少 CPU。 （#1849）

### 修復

- 設為「永遠顯示」的**側邊欄**在啟動時會平滑展開，避免先閃出一小截。 （#1833）
- 解鎖 Mac 後，**側邊欄**和**瀏海面板**會播放展開動畫。 （#1843）
- 在 macOS 切換桌面空間時，**側邊欄**會維持在原位。 （#1836）
- 在 macOS 拖曳**側邊欄**時，即使放開後馬上移動游標，也會停在放開的位置。 （#1837）
- 桌面版的 **AI 工具額度**檢查會遵循應用程式的代理伺服器設定，修復 macOS 上 Antigravity CLI 等額度檢查逾時的問題。 （#1809）
- 恢復以已登入的 arkcli 讀取 **Volcengine** 個人方案額度，並修復 Coding Plan 的 Ark API 金鑰檢查。 （#1825）
- 透過 Cookie 連結的**阿里雲 Token Plan 團隊版**帳號，有資料時會按目前的額度週期顯示重設倒數。 （#1841）
<!-- app-update-notes:zh-TW:end -->

## 下載

- **macOS Apple Silicon** — [Token-Monitor-0.106.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.106.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0-x64.dmg)
- **Windows 安裝版** — [Token-Monitor-Setup-0.106.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-Setup-0.106.0.exe)（推薦）
- **Windows 便攜版** — [Token-Monitor-0.106.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0.exe)（免安裝）
- **Linux x64** — [Token-Monitor-0.106.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0.AppImage)

</details>

<details>
<summary><strong>한국어</strong></summary>

## 한국어

## 업데이트 내용

<!-- app-update-notes:ko:start -->
### 추가

- 위젯 하단의 **실시간 속도**에 마우스를 올리거나 키보드로 초점을 맞추면 최근 추이와 모델별 속도를 확인할 수 있습니다. 카드에서 초당 토큰과 분당 토큰을 전환할 수 있습니다. (#1839, #1853, #1856)

### 개선

- 한도 화면이나 가장자리 도크에서 **한도 기록**을 열면 해당 제공업체에서 마지막으로 선택한 기간이 표시됩니다. (#1803, #1844)
- 기간을 바꾸면 **위젯**의 선택 표시가 가볍게 튕기며 자리 잡습니다. **대시보드**에서 세션 상세를 열면 배경이 서서히 어두워집니다. (#1855)
- **Antigravity** 사용량을 수집할 때 유휴 세션에 대한 반복 스캔과 디스크 쓰기를 줄였습니다. (#1834, #1840)
- 유휴 상태에서 **macOS 노치 패널**의 활동 파형이 CPU를 덜 사용합니다. (#1849)

### 수정

- ‘항상 표시’로 설정한 **가장자리 도크**가 시작 시 짧게 깜박이는 현상 없이 부드럽게 펼쳐집니다. (#1833)
- Mac의 잠금을 해제하면 **가장자리 도크**와 **노치 패널**의 펼침 애니메이션이 재생됩니다. (#1843)
- macOS에서 스페이스를 전환할 때 **가장자리 도크**가 제자리에 유지됩니다. (#1836)
- macOS에서 **가장자리 도크**를 드래그하면 포인터를 곧바로 움직여도 버튼을 놓은 위치에 도크가 놓입니다. (#1837)
- 데스크톱 **AI 도구 한도** 확인이 앱의 프록시 설정을 따릅니다. macOS에서 Antigravity CLI 등의 한도 확인이 시간 초과되는 문제를 수정했습니다. (#1809)
- 로그인한 arkcli로 **Volcengine** 개인 요금제 한도를 다시 조회할 수 있습니다. Coding Plan의 Ark API 키 확인도 수정했습니다. (#1825)
- 쿠키로 연결한 **Alibaba Token Plan Team** 계정은 초기화 시간이 확인되면 현재 크레딧 주기가 끝날 때까지 남은 시간을 표시합니다. (#1841)
<!-- app-update-notes:ko:end -->

## 다운로드

- **macOS Apple Silicon** — [Token-Monitor-0.106.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.106.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0-x64.dmg)
- **Windows 설치 버전** — [Token-Monitor-Setup-0.106.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-Setup-0.106.0.exe) (권장)
- **Windows 포터블 버전** — [Token-Monitor-0.106.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0.exe) (설치 필요 없음)
- **Linux x64** — [Token-Monitor-0.106.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0.AppImage)

</details>

<details>
<summary><strong>日本語</strong></summary>

## 日本語

## 更新内容

<!-- app-update-notes:ja:start -->
### 追加

- ウィジェット下部の**リアルタイム速度**にカーソルを合わせるか、キーボードでフォーカスすると、直近の推移やモデルごとの速度を確認できます。カード内で秒あたりと分あたりを切り替えられます。 (#1839, #1853, #1856)

### 改善

- AIツール制限やエッジドックで**上限の履歴**を開くと、そのプロバイダーで最後に選んだ期間が表示されます。 (#1803, #1844)
- 期間を切り替えると、**ウィジェット**の選択インジケーターが軽く弾みます。**ダッシュボード**でセッションの詳細を開くと、背景が徐々に暗くなります。 (#1855)
- **Antigravity** の使用量収集時に、アイドル状態のセッションを繰り返しスキャンしたり、ディスクに書き込んだりする処理を減らしました。 (#1834, #1840)
- アイドル時に**macOS のノッチパネル**のアクティビティ波形が使う CPU リソースを削減しました。 (#1849)

### 修正

- 「常に表示」に設定した**エッジドック**が、起動時に一瞬ちらつくことなく滑らかに展開します。 (#1833)
- Mac のロックを解除すると、**エッジドック**と**ノッチパネル**がアニメーション付きで展開します。 (#1843)
- macOS で Spaces を切り替えても、**エッジドック**が同じ位置に留まります。 (#1836)
- macOS で**エッジドック**をドラッグした直後にカーソルを動かしても、ドックはボタンを離した位置に留まります。 (#1837)
- デスクトップ版の **AIツール制限**の照会にアプリのプロキシ設定が適用され、macOS で Antigravity CLI などの上限確認がタイムアウトする問題を修正しました。 (#1809)
- ログイン済みの arkcli で **Volcengine** の個人プランの上限を再び取得できます。Coding Plan の Ark API キーの確認も修正しました。 (#1825)
- Cookie で連携した **Alibaba Token Plan Team** アカウントでは、リセット時刻を取得できる場合、現在のクレジット周期が終わるまでの残り時間を表示します。 (#1841)
<!-- app-update-notes:ja:end -->

## ダウンロード

- **macOS Apple Silicon** — [Token-Monitor-0.106.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.106.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0-x64.dmg)
- **Windows インストーラー** — [Token-Monitor-Setup-0.106.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-Setup-0.106.0.exe)（推奨）
- **Windows ポータブル版** — [Token-Monitor-0.106.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0.exe)（インストール不要）
- **Linux x64** — [Token-Monitor-0.106.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.106.0/Token-Monitor-0.106.0.AppImage)

</details>

</details>
