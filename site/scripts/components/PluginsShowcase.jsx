import { useEffect, useRef, useState } from "react";
import { useSiteLang } from "../telemetryStore.js";
import { IconMask } from "../sharedUi.jsx";

var PLACEMENTS = [
  { id: "main", labelKey: "plugins.place.main", fallback: "Main Window" },
  { id: "notch", labelKey: "plugins.place.notch", fallback: "Notch Panel" },
  { id: "edgeDock", labelKey: "plugins.place.edgeDock", fallback: "Edge Dock" },
  { id: "menubar", labelKey: "plugins.place.menubar", fallback: "Menu Bar" },
  { id: "bubble", labelKey: "plugins.place.bubble", fallback: "Floating Bubble" }
];

var AGENT_PROMPTS = {
  en: "Help me build a Token Monitor plugin. Read the official guide: https://github.com/Javis603/token-monitor/blob/main/docs/plugins/author-quickstart.md (and the reference it links to).\n\nIf any requirements are unclear, please ask me first. When finished, test the plugin and provide a folder or .tmplugin file I can import, along with installation and activation steps.\n\nMy idea:",
  "zh-TW": "幫我製作一個 Token Monitor 外掛。請閱讀官方指南：https://github.com/Javis603/token-monitor/blob/main/docs/plugins/author-quickstart.md（以及其中連結的參考文件）。\n\n如果需求有不清楚的地方，請先向我確認。完成後，請測試外掛，並提供可匯入的資料夾或 .tmplugin 檔案，以及安裝與啟用步驟。\n\n我的想法：",
  "zh-CN": "帮我制作一个 Token Monitor 插件。请阅读官方指南：https://github.com/Javis603/token-monitor/blob/main/docs/plugins/author-quickstart.md（以及其中链接的参考文档）。\n\n如果需求有不清楚的地方，请先向我确认。完成后，请测试插件，并提供可导入的文件夹或 .tmplugin 文件，以及安装与启用步骤。\n\n我的想法：",
  ko: "Token Monitor 플러그인 만들기를 도와주세요. 공식 가이드를 읽어 주세요: https://github.com/Javis603/token-monitor/blob/main/docs/plugins/author-quickstart.md (및 거기서 링크된 레퍼런스).\n\n요구사항이 불분명하면 먼저 저에게 확인해 주세요. 완성되면 플러그인을 테스트하고, 가져올 수 있는 폴더나 .tmplugin 파일과 설치 및 활성화 방법을 제공해 주세요.\n\n원하는 기능:",
  ja: "Token Monitor プラグインの作成を手伝ってください。公式ガイドを参照してください: https://github.com/Javis603/token-monitor/blob/main/docs/plugins/author-quickstart.md （およびリンクされているリファレンス）。\n\n要件に不明点があれば先に確認してください。完成後はプラグインをテストし、インポートできるフォルダまたは .tmplugin ファイルと、インストール・有効化手順を教えてください。\n\n作りたいプラグイン:",
  "pt-BR": "Ajude-me a criar um plugin do Token Monitor. Leia o guia oficial: https://github.com/Javis603/token-monitor/blob/main/docs/plugins/author-quickstart.md (e as referências indicadas nele).\n\nSe algum requisito não estiver claro, pergunte primeiro. Ao terminar, teste o plugin e forneça uma pasta ou arquivo .tmplugin que eu possa importar, junto com os passos de instalação e ativação.\n\nMinha ideia:"
};

var CATALOG_COPY = {
  en: {
    featured: "Featured plugins", official: "Official", install: "Install", installed: "Installed",
    automation: "Automation", limits: "Limits",
    quotaName: "Quota alerts", quotaDescription: "Desktop alerts when session quota runs low, recovers or becomes full.",
    openaiDescription: "Read actual Platform API credit using manually supplied session credentials."
  },
  "zh-TW": {
    featured: "精選外掛", official: "官方", install: "安裝", installed: "已安裝",
    automation: "自動化", limits: "額度",
    quotaName: "配額提醒", quotaDescription: "工作階段配額不足、恢復或回滿時發送桌面通知。",
    openaiDescription: "使用手動提供的 Platform 登入憑證讀取實際 API 點數餘額。"
  },
  "zh-CN": {
    featured: "精选插件", official: "官方", install: "安装", installed: "已安装",
    automation: "自动化", limits: "额度",
    quotaName: "配额提醒", quotaDescription: "会话配额不足、恢复或回满时发送桌面通知。",
    openaiDescription: "使用手动提供的 Platform 登录凭证读取实际 API 点数余额。"
  },
  ko: {
    featured: "추천 플러그인", official: "공식", install: "설치", installed: "설치됨",
    automation: "자동화", limits: "할당량",
    quotaName: "할당량 알림", quotaDescription: "세션 할당량 부족, 회복 또는 100% 복구 시 데스크톱 알림을 보냅니다.",
    openaiDescription: "직접 입력한 Platform 로그인 자격 증명으로 실제 API 크레딧 잔액을 조회합니다."
  },
  ja: {
    featured: "おすすめプラグイン", official: "公式", install: "インストール", installed: "インストール済み",
    automation: "自動化", limits: "使用枠",
    quotaName: "クォータ通知", quotaDescription: "セッションクォータの不足・回復・全回復をデスクトップ通知でお知らせします。",
    openaiDescription: "手動で入力した Platform のログイン認証情報で、実際の API クレジット残高を取得します。"
  },
  "pt-BR": {
    featured: "Plugins em destaque", official: "Oficial", install: "Instalar", installed: "Instalado",
    automation: "Automação", limits: "Cotas",
    quotaName: "Alertas de cota", quotaDescription: "Alertas no computador quando a cota da sessão está baixa, se recupera ou fica completa.",
    openaiDescription: "Consulte o saldo real de créditos da API com credenciais de sessão do Platform inseridas manualmente.",
  }
};

export default function PluginsShowcase() {
  var { t, lang } = useSiteLang();
  var catalogCopy = CATALOG_COPY[lang] || CATALOG_COPY.en;

  var [placement, setPlacement] = useState("notch");
  var [lowQuotaOn, setLowQuotaOn] = useState(true);
  var [recoveryOn, setRecoveryOn] = useState(true);
  var [threshold, setThreshold] = useState(20);
  var [toastVisible, setToastVisible] = useState(false);
  var [copyStatus, setCopyStatus] = useState("");
  var promptRef = useRef(null);
  var [demoInstalled, setDemoInstalled] = useState(false);

  useEffect(function autoHideToast() {
    if (!toastVisible) return undefined;
    var timer = window.setTimeout(function () { setToastVisible(false); }, 3800);
    return function () { window.clearTimeout(timer); };
  }, [toastVisible]);

  function triggerTestNotification() {
    setToastVisible(true);
  }

  async function copyPrompt() {
    try {
      await navigator.clipboard.writeText(promptRef.current.textContent);
      setCopyStatus("plugins.copied");
    } catch {
      var range = document.createRange();
      range.selectNodeContents(promptRef.current);
      var selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      setCopyStatus("hero.copyFailed");
    }
  }

  useEffect(function clearCopyStatus() {
    if (!copyStatus) return;
    var timer = window.setTimeout(() => setCopyStatus(""), 2500);
    return () => window.clearTimeout(timer);
  }, [copyStatus]);

  var placementHint = {
    main: t("plugins.hint.main", "Dedicated tab or embedded Home module inside the desktop widget."),
    notch: t("plugins.hint.notch", "Plugin page tab beside the MacBook notch + custom left/right ear badge."),
    edgeDock: t("plugins.hint.edgeDock", "Live ring cell on the screen-edge rail with its own hover card."),
    menubar: t("plugins.hint.menubar", "Custom slot rendered inline in the macOS menu bar or Windows tray."),
    bubble: t("plugins.hint.bubble", "Compact capsule readout and expandable popover card.")
  }[placement];

  return (
    <div className="plugins-showcase-grid">
      <div className="plugins-left-stage">
        <div className="plugins-placement-bar" role="tablist" aria-label="Plugin placement surface">
          {PLACEMENTS.map(function (p) {
            var active = placement === p.id;
            return (
              <button
                key={p.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={active ? "is-active" : ""}
                onClick={function () { setPlacement(p.id); }}
              >
                {t(p.labelKey, p.fallback)}
              </button>
            );
          })}
        </div>

        <div className="plugins-live-frame">
          <div className="plugins-frame-meta">
            <div className="plugins-mini-screen" data-target={placement} aria-hidden="true">
              <span className="pms-menubar" />
              <span className="pms-notch" />
              <span className="pms-edge" />
              <span className="pms-main" />
              <span className="pms-bubble" />
            </div>
            <span className="plugins-surface-pill">{t(`plugins.place.${placement}`, placement)}</span>
            <span className="plugins-surface-desc">{placementHint}</span>
          </div>

          <div className="plugins-catalog-demo" aria-label={catalogCopy.featured}>
            <h3>{catalogCopy.featured}</h3>
            <div className="plugins-catalog-grid-demo">
              {[
                { key: "quota", icon: "assets/quota-alerts-icon.svg", name: catalogCopy.quotaName, origin: catalogCopy.official, official: true, description: catalogCopy.quotaDescription, version: "0.1.0", types: [{ key: "automation", label: catalogCopy.automation }], installed: demoInstalled },
                { key: "openai", maskIcon: "assets/icons/codex.svg", name: "OpenAI API Credits", origin: catalogCopy.official, official: true, description: catalogCopy.openaiDescription, version: "0.1.0", types: [{ key: "limits", label: catalogCopy.limits }], installed: true }
              ].map(function (plugin) {
                return (
                  <article className="plugin-explore-card" key={plugin.key}>
                    <div className="plugin-card-head">
                      <div className="plugin-identity">
                        <span className={"plugin-identity-art plugin-art-" + plugin.key} aria-hidden="true">
                          {plugin.icon ? <img src={plugin.icon} alt="" /> : null}
                          {plugin.maskIcon ? <span className="plugin-native-icon" style={{ WebkitMaskImage: "url(" + plugin.maskIcon + ")", maskImage: "url(" + plugin.maskIcon + ")" }} /> : null}
                          {!plugin.icon && !plugin.maskIcon ? plugin.glyph : null}
                        </span>
                        <div className="plugin-card-title">
                          <span className="plugin-name">{plugin.name}</span>
                          <span className={plugin.official ? "plugin-source plugin-source-official" : "plugin-source"}>
                            <span className="plugin-origin-label">
                              {plugin.official ? <span className="plugin-shield" aria-hidden="true" /> : null}
                              Token Monitor {plugin.origin}
                            </span>
                          </span>
                        </div>
                      </div>
                      <div className="settings-actions">
                        {plugin.installed
                          ? <span className="plugin-installed-link plugin-installed-check">{catalogCopy.installed}</span>
                          : <button type="button" onClick={() => setDemoInstalled(true)}>{catalogCopy.install}</button>}
                      </div>
                    </div>
                    <p className="plugin-description">{plugin.description}</p>
                    <div className="plugin-card-meta">
                      <span className="plugin-version">v{plugin.version}</span>
                      <span className="plugin-types">{plugin.types.map(function (type) { return <span key={type.key} className={"plugin-type-" + type.key}>{type.label}</span>; })}</span>
                    </div>
                  </article>
                );
              })}
            </div>
          </div>

          {toastVisible ? (
            <div className="plugins-macos-toast" role="status" aria-live="polite">
              <img src="assets/app.png" alt="" width="28" height="28" />
              <div>
                <strong>Token Monitor · Quota Alert</strong>
                <p>Codex (l***8@gmail.com) session dropped below {threshold}% (18% remaining).</p>
              </div>
              <button type="button" aria-label="Dismiss" onClick={function () { setToastVisible(false); }}>×</button>
            </div>
          ) : null}
        </div>
      </div>

      <aside className="plugins-prompt-aside">
        <div className="plugins-prompt-card">
          <div className="plugins-prompt-head">
            <span className="section-kicker">{t("plugins.build.kicker", "Build with AI")}</span>
            <button type="button" className="plugins-copy-btn" onClick={copyPrompt}>
              {t(copyStatus || "plugins.copyPrompt")}
            </button>
          </div>
          <h3>{t("plugins.build.title", "Ship a .tmplugin in minutes")}</h3>
          <p>{t("plugins.build.body", "Same-page UI + optional local Node backend. Inject cards into Main Window, Notch, Edge Dock, Menu Bar, or Floating Bubble.")}</p>

          <pre className="plugins-prompt-pre"><code ref={promptRef}>{AGENT_PROMPTS[lang] || AGENT_PROMPTS.en}</code></pre>

          <div className="plugins-doc-links">
            <a href="docs/plugins.html">{t("plugins.link.using", "Using plugins")} →</a>
            <a href="docs/plugin-quickstart.html">{t("plugins.link.guide", "Developer quickstart")} →</a>
            <a href="docs/plugin-reference.html">{t("plugins.link.api", "Plugin API reference")} →</a>
          </div>
        </div>
      </aside>
    </div>
  );
}
