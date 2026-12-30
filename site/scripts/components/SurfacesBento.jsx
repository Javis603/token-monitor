import { MacClock, MacStatusIcons, renderMenuQuotas } from "./MacMenuBar.jsx";
import { useEffect, useMemo, useRef, useState } from "react";
import macWidget from "../../../src/shared/macWidgetSnapshot.js";
import vendors from "../../../src/shared/vendorPresentation.js";
import {
  formatCompact,
  formatCurrency,
  useSiteLang
} from "../telemetryStore.js";
import WidgetGallery from "./WidgetGallery.jsx";
import { surfaceActivity } from "../surfaceActivity.js";
import { BrandIcon, usePreviewStart, useVisibleDemo } from "../sharedUi.jsx";

const openingActivity = JSON.parse(__TM_SURFACE_PREVIEW_JSON__);

function secondsSinceLaunch() {
  return Math.max(0, Math.floor((Date.now() - Date.UTC(2026, 4, 19)) / 1000));
}

function DiscordElapsed() {
  var clock = useRef(null);
  var [elapsedSec, setElapsedSec] = useState(secondsSinceLaunch);

  useEffect(function runDiscordClock() {
    var timer;
    var visible = !window.IntersectionObserver;
    function tick() { setElapsedSec(secondsSinceLaunch()); }
    function sync() {
      window.clearInterval(timer);
      if (visible && !document.hidden) {
        tick();
        timer = window.setInterval(tick, 1000);
      }
    }
    var observer = window.IntersectionObserver && new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      sync();
    });
    observer?.observe(clock.current);
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      observer?.disconnect();
      document.removeEventListener("visibilitychange", sync);
      window.clearInterval(timer);
    };
  }, []);

  function fmtElapsed(totalSec) {
    var h = Math.floor(totalSec / 3600);
    var m = Math.floor((totalSec % 3600) / 60);
    var s = totalSec % 60;
    var pad = function (n) { return n < 10 ? "0" + n : String(n); };
    return `${pad(h)}:${pad(m)}:${pad(s)}`;
  }

  return <span ref={clock}>{fmtElapsed(elapsedSec)}</span>;
}

function SessionPreview({ sessions, title }) {
  var [selected, setSelected] = useState("");
  var session = sessions.find(entry => entry.sessionId === selected) || sessions[0];
  if (!session) return <div className="session-preview" aria-busy="true" />;
  return <div className="session-preview">
    <div className="session-preview-tool">
      <BrandIcon src={`assets/icons/${session.client}.svg`} />
      <select aria-label={title} value={session.sessionId} onChange={event => setSelected(event.target.value)}>
        {sessions.map(entry => <option key={entry.sessionId} value={entry.sessionId}>{entry.toolLabel}</option>)}
      </select>
    </div>
    <strong>{session.title}</strong>
    <small>{Object.keys(session.models)[0]}{session.reasoningEffort && " · " + session.reasoningEffort}</small>
    <small>{session.sourceDevice.name} · {formatCompact(session.totalTokens)} tokens</small>
  </div>;
}

export default function SurfacesBento() {
  var { t, lang } = useSiteLang();

  // Menu bar composer state
  var [preset, setPreset] = useState("pct");

  // Floating bubble state
  var [bubbleMode, setBubbleMode] = useState("bars");
  var previewHost = useRef(null);
  var [started, start] = usePreviewStart(previewHost);
  var demo = useVisibleDemo(previewHost, started);
  var previewRef = useRef(null);
  var [needsComposer, setNeedsComposer] = useState(false);
  var [frameReady, setFrameReady] = useState(0);
  var [trayImage, setTrayImage] = useState("assets/menu-quotas.png");

  // Keep the cards live without booting a full hidden widget on scroll.
  var activity = useMemo(() => {
    if (!demo) return openingActivity;
    var snapshot = macWidget.buildMacWidgetSnapshot(demo.stats, { history: demo.history });
    return surfaceActivity(demo.stats, snapshot, vendors.modelVendorFor);
  }, [demo]);

  // The opening percentages are fixed in the demo. For other presets reuse
  // a loaded widget's native composer, passing the current sample even when
  // that widget's own live subscription has paused offscreen.
  useEffect(function refreshTray() {
    if (!demo || preset === "pct") return;
    var widget = previewRef.current || document.querySelector(".app-window--widget iframe:not([inert])");
    var app = widget?.contentWindow;
    if (app?.renderCustomTrayLayout) setTrayImage(renderMenuQuotas(app, demo.stats, preset));
    else setNeedsComposer(true); // Direct links can skip both widget previews.
  }, [preset, demo, frameReady, lang]);

  return (
    <div className="surfaces-bento-stack" ref={previewHost} onClick={start}>
      {/* Row 1: Menu Bar Composer (wide) + Floating Bubble */}
      <div className="surfaces-bento-row-top">
        <article className="bento-card bento-menubar" data-reveal-item="card">
          <div className="bento-card-head">
            <div>
              <h3>{t("surfaces.menubar.title", "Menu bar & tray composer")}</h3>
              <p>{t("surfaces.menubar.body", "Check the remaining quota and reset times for Antigravity and Claude at a glance.")}</p>
            </div>
          </div>

          {needsComposer && <iframe hidden aria-hidden="true" tabIndex={-1} ref={previewRef}
            src={"app/src/electron/renderer/index." + lang + ".html?presentation=composer&lang=" + encodeURIComponent(lang)}
            onLoad={() => setFrameReady(n => n + 1)} title="Menu bar renderer" />}
          <div className="composer-desktop">
            <div className="composer-menubar">
              <span className="composer-menu-left">
                <img src="assets/icons/os-apple.svg" alt="" width="13" height="13" />
                <strong>Token Monitor</strong>
                {["file", "edit", "view"].map(key => <span key={key}>{t("menubar." + key)}</span>)}
              </span>
              <span className="composer-menu-right">
                <img className="native-tray-image" src={preset === "pct" ? "assets/menu-quotas.png" : trayImage} width="198" height="44" alt={t("surfaces.menubar.title")} />
                <MacStatusIcons />
                <MacClock compact />
              </span>
            </div>
          </div>

          <div className="bento-presets" role="group" aria-label={t("surfaces.menubar.title", "Menu bar")}>
            {["pct", "reset", "bars"].map(mode => (
              <button key={mode} type="button" aria-pressed={preset === mode}
                className={preset === mode ? "is-active" : ""} onClick={() => setPreset(mode)}>
                {t("surfaces.mb." + mode)}
              </button>
            ))}
          </div>
        </article>

        <article className="bento-card bento-bubble" data-reveal-item="card">
          <div className="bento-card-head">
            <div>
              <h3>{t("surfaces.bubble.title", "Floating Bubble")}</h3>
              <p>{t("surfaces.bubble.body", "Keep today’s usage in a compact floating window.")}</p>
            </div>
          </div>

          <div className="surface-mock bubble">
            <span className="bub-glass">
              <img className="bub-mark" src="assets/icons/tray-claude.svg" alt="" />
              {bubbleMode === "bars" ? <span className="bub-bars">
                {activity.windows.slice(0, 2).map(w => <span key={w.kind} className="bub-bar"><i style={{ "--w": (100 - w.usedPercent) + "%" }} /></span>)}
              </span> : <span>{bubbleMode === "rate" ? Math.round(demo?.liveRate.speed ?? openingActivity.speed) + " tok/s" : (bubbleMode === "tokens" ? formatCompact(activity.tokens) : formatCurrency(activity.cost))}</span>}
            </span>
          </div>

          <div className="bento-presets" role="group" aria-label={t("surfaces.bub.mode")}>
            {[
              { id: "bars", labelKey: "surfaces.bub.bars", fallback: "Bars" },
              { id: "tokens", labelKey: "surfaces.bub.tokens", fallback: "Today’s tokens" },
              { id: "rate", labelKey: "surfaces.bub.rate", fallback: "Live Rate" },
              { id: "cost", labelKey: "surfaces.bub.cost", fallback: "Spend" }
            ].map(function (m) {
              return (
                <button
                  key={m.id}
                  type="button"
                  aria-pressed={bubbleMode === m.id}
                  className={bubbleMode === m.id ? "is-active" : ""}
                  onClick={function () { setBubbleMode(m.id); }}
                >
                  {t(m.labelKey, m.fallback)}
                </button>
              );
            })}
          </div>
        </article>
      </div>

      <WidgetGallery snapshot={activity.snapshot} />

      {/* Row 3: Discord Rich Presence + active sessions */}
      <div className="surfaces-bento-row-bottom">
        <article className="bento-card bento-discord" data-reveal-item="card">
          <div className="surface-mock discord">
            <div className="d-status"><span>{t("surfaces.discord.playing", "Playing")}</span><span className="d-dots">···</span></div>
            <div className="d-body">
              <div className="d-icon">
                <img className="d-logo" loading="lazy" src="assets/app-small.webp" alt="" width="54" height="54" />
                <span className="d-badge"><img src={`assets/icons/tray-${activity.top}.svg`} alt="" /></span>
              </div>
              <div className="d-text">
                <span className="d-app">Token Monitor</span>
                <span className="d-detail">{activity.topName + " · " + formatCompact(activity.tokens) + " tokens"}</span>
                <small>{t("surfaces.discord.costToday").replace("{cost}", formatCurrency(activity.cost))}</small>
                <span className="d-time"><svg className="d-pad" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="6" x2="10" y1="11" y2="11"></line><line x1="8" x2="8" y1="9" y2="13"></line><line x1="15" x2="15.01" y1="12" y2="12"></line><line x1="18" x2="18.01" y1="10" y2="10"></line><path d="M17.32 5H6.68a4 4 0 0 0-3.978 3.59c-.006.052-.01.101-.017.152C2.604 9.416 2 14.456 2 16a3 3 0 0 0 3 3c1 0 1.5-.5 2-1l1.414-1.414A2 2 0 0 1 9.828 16h4.344a2 2 0 0 1 1.414.586L17 18c.5.5 1 1 2 1a3 3 0 0 0 3-3c0-1.544-.604-6.584-.685-7.258-.007-.05-.011-.1-.017-.151A4 4 0 0 0 17.32 5z"></path></svg><DiscordElapsed /></span>
              </div>
            </div>
          </div>
          <div>
            <h3>{t("surfaces.discord.title", "Discord Rich Presence")}</h3>
            <p>{t("surfaces.discord.body", "Broadcast today's tokens, cost, and top tool to your profile. Opt-in.")}</p>
          </div>
        </article>

        <article className="bento-card bento-sessions" data-reveal-item="card">
          <SessionPreview sessions={activity.sessions} title={t("surfaces.sessions.title", "Active sessions")} />
          <div>
            <h3>{t("surfaces.sessions.title", "Active sessions")}</h3>
            <p>{t("surfaces.sessions.body", "See which model is working on each task across your devices.")}</p>
          </div>
        </article>
      </div>
    </div>
  );
}
