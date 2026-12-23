# English

## What's changed

<!-- app-update-notes:en:start -->
### Added

- Add a **Cursor** account by signing in with your browser. Token Monitor renews that sign-in automatically while the desktop app is running. (#2229)

### Improved

- Usage updates use less CPU on a device that **hosts the Hub** from the desktop app. (#2230)

### Fixed

- An expired or older sign-in left in the **Cursor** desktop app no longer replaces a saved session that is still valid for the same account. (#2229)
- **Muse** web quota loads again after recent changes to muse.ai. (#2236)
- An expired **Muse** web cookie now prompts you to sign in again instead of showing the quota as unavailable. (#2236)
- The **Windows tray popover** no longer grows each time it opens on displays with fractional scaling. (#2228)
<!-- app-update-notes:en:end -->
## Download

> [!NOTE]
> **Windows:** this release is temporarily not code-signed. Updating from within the app works as usual. For a new install, Microsoft Defender SmartScreen may show "Windows protected your PC". Select **More info**, then **Run anyway**.

- **macOS Apple Silicon** — [Token-Monitor-0.113.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-0.113.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.113.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-0.113.0-x64.dmg)
- **Windows Installer** — [Token-Monitor-Setup-0.113.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-Setup-0.113.0.exe)
- **Linux x64** — [Token-Monitor-0.113.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-0.113.0.AppImage)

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

- 添加 **Cursor** 账号时，可以直接通过浏览器登录。桌面应用运行期间，Token Monitor 会自动续期。 （#2229）

### 改进

- 在桌面应用中**托管 Hub** 的设备，更新用量时占用的 CPU 更少。 （#2230）

### 修复

- **Cursor** 桌面版中残留的过期或较旧登录信息，不会再覆盖同一账号仍然有效的已保存会话。 （#2229）
- muse.ai 近期改版后，**Muse** 网页额度可重新正常读取。 （#2236）
- **Muse** 网页 Cookie 过期后会提示重新登录，不再显示为额度暂不可用。 （#2236）
- 在使用非整数缩放的屏幕上，**Windows 托盘弹窗**不会再越开越大。 （#2228）
<!-- app-update-notes:zh:end -->

## 下载

> [!NOTE]
> **Windows：** 本版本暂未进行代码签名。应用内更新不受影响。新安装时，Microsoft Defender SmartScreen 可能显示“Windows 已保护你的电脑”，请点击**更多信息**，再点击**仍要运行**。

- **macOS Apple Silicon** — [Token-Monitor-0.113.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-0.113.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.113.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-0.113.0-x64.dmg)
- **Windows 安装版** — [Token-Monitor-Setup-0.113.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-Setup-0.113.0.exe)
- **Linux x64** — [Token-Monitor-0.113.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-0.113.0.AppImage)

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

- 新增 **Cursor** 帳號時，可以直接透過瀏覽器登入。桌面應用程式執行期間，Token Monitor 會自動續期。 （#2229）

### 改進

- 在桌面應用程式中**架設 Hub** 的裝置，更新用量時占用的 CPU 更少。 （#2230）

### 修復

- **Cursor** 桌面版中殘留的過期或較舊登入資料，不會再覆蓋同一帳號仍然有效的已儲存工作階段。 （#2229）
- muse.ai 近期改版後，**Muse** 網頁額度可重新正常讀取。 （#2236）
- **Muse** 網頁 Cookie 過期後會提示重新登入，不再顯示為額度暫不可用。 （#2236）
- 在使用非整數縮放的螢幕上，**Windows 系統匣彈出視窗**不會再越開越大。 （#2228）
<!-- app-update-notes:zh-TW:end -->

## 下載

> **Windows：** 本版本暫未進行程式碼簽章。應用程式內更新不受影響。新安裝時，Microsoft Defender SmartScreen 可能顯示「Windows 已保護您的電腦」，請點選**其他資訊**，再點選**仍要執行**。

- **macOS Apple Silicon** — [Token-Monitor-0.113.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-0.113.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.113.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-0.113.0-x64.dmg)
- **Windows 安裝版** — [Token-Monitor-Setup-0.113.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-Setup-0.113.0.exe)
- **Linux x64** — [Token-Monitor-0.113.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-0.113.0.AppImage)

</details>

<details>
<summary><strong>한국어</strong></summary>

## 한국어

## 업데이트 내용

<!-- app-update-notes:ko:start -->
### 추가

- **Cursor** 계정을 추가할 때 브라우저로 로그인할 수 있습니다. 데스크톱 앱이 실행 중이면 Token Monitor가 로그인을 자동으로 갱신합니다. (#2229)

### 개선

- 데스크톱 앱에서 **Hub를 호스팅**하는 기기의 사용량 업데이트 시 CPU 사용량을 줄였습니다. (#2230)

### 수정

- **Cursor** 데스크톱 앱에 남아 있는 만료되었거나 오래된 로그인 정보가 같은 계정의 유효한 저장된 세션을 덮어쓰지 않습니다. (#2229)
- 최근 muse.ai 변경 이후 불러오지 못하던 **Muse** 웹 한도를 다시 표시합니다. (#2236)
- **Muse** 웹 쿠키가 만료되면 한도를 사용 불가로 표시하는 대신 다시 로그인하도록 안내합니다. (#2236)
- 배율이 정수가 아닌 디스플레이에서 **Windows 트레이 팝오버**를 열 때마다 크기가 커지지 않습니다. (#2228)
<!-- app-update-notes:ko:end -->

## 다운로드

> **Windows:** 이번 버전은 일시적으로 코드 서명 없이 제공됩니다. 앱 내 업데이트는 평소처럼 작동합니다. 새로 설치할 때 Microsoft Defender SmartScreen의 "Windows의 PC 보호" 화면이 나타나면 **추가 정보**를 누른 뒤 **실행**을 누르세요.

- **macOS Apple Silicon** — [Token-Monitor-0.113.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-0.113.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.113.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-0.113.0-x64.dmg)
- **Windows 설치 버전** — [Token-Monitor-Setup-0.113.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-Setup-0.113.0.exe)
- **Linux x64** — [Token-Monitor-0.113.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-0.113.0.AppImage)

</details>

<details>
<summary><strong>日本語</strong></summary>

## 日本語

## 更新内容

<!-- app-update-notes:ja:start -->
### 追加

- **Cursor** アカウントをブラウザでのログインから追加できます。デスクトップアプリの起動中は、Token Monitor がログインを自動で更新します。 (#2229)

### 改善

- デスクトップアプリで **Hub をホスト**しているデバイスで、使用量の更新にかかる CPU 負荷を減らしました。 (#2230)

### 修正

- **Cursor** デスクトップアプリに残った期限切れや古いログイン情報が、同じアカウントの有効な保存済みセッションを上書きしなくなりました。 (#2229)
- 最近の muse.ai の変更後に取得できなくなっていた **Muse** のウェブ利用枠を、再び表示できるようになりました。 (#2236)
- **Muse** のウェブ Cookie が期限切れになると、利用不可と表示する代わりに再サインインを案内します。 (#2236)
- 表示倍率が整数ではない画面で、**Windows のトレイポップオーバー**が開くたびに大きくなることがなくなりました。 (#2228)
<!-- app-update-notes:ja:end -->

## ダウンロード

> **Windows:** このリリースは一時的にコード署名なしで提供しています。アプリ内アップデートは通常どおり利用できます。新規インストール時に Microsoft Defender SmartScreen の「Windows によって PC が保護されました」が表示された場合は、**詳細情報**を選び、**実行**を選んでください。

- **macOS Apple Silicon** — [Token-Monitor-0.113.0-arm64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-0.113.0-arm64.dmg)
- **macOS Intel** — [Token-Monitor-0.113.0-x64.dmg](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-0.113.0-x64.dmg)
- **Windows インストーラー** — [Token-Monitor-Setup-0.113.0.exe](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-Setup-0.113.0.exe)
- **Linux x64** — [Token-Monitor-0.113.0.AppImage](https://github.com/Javis603/token-monitor/releases/download/v0.113.0/Token-Monitor-0.113.0.AppImage)

</details>

</details>

<details>
<summary><strong>Full Changelog:</strong> <a href="https://github.com/Javis603/token-monitor/compare/v0.112.0...v0.113.0">v0.112.0...v0.113.0</a></summary>

<!-- github-generated-release-notes -->

</details>
