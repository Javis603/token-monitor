import { MacStatusIcons, renderMenuQuotas } from "./MacMenuBar.jsx";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  formatCompact,
  formatCurrency,
  useSiteLang,
  useTelemetry
} from "../telemetryStore.js";
import WidgetGallery from "./WidgetGallery.jsx";
import { demoLiveRateSample } from "../../app-demo/demoFleet.js";
import { BrandIcon } from "../sharedUi.jsx";

function secondsSinceLaunch() {
  return Math.max(0, Math.floor((Date.now() - Date.UTC(2026, 4, 19)) / 1000));
}

function SessionPreview({ sessions, title }) {
  var [selected, setSelected] = useState("");
  var session = sessions.find(entry => entry.sessionId === selected) || sessions[0];
  if (!session) return null;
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
  var telemetry = useTelemetry();
  var { t, locale, lang } = useSiteLang();

  // Menu bar composer state
  var [preset, setPreset] = useState("pct");
  var [localClock, setLocalClock] = useState("");

  // Floating bubble state
  var [bubbleMode, setBubbleMode] = useState("bars");
  var previewHost = useRef(null);
  var previewRef = useRef(null);
  var [loadRenderer, setLoadRenderer] = useState(false);
  useEffect(function loadPreviewOnApproach() {
    if (!window.IntersectionObserver) { setLoadRenderer(true); return; }
    var observer = new IntersectionObserver(function (entries) {
      if (entries.some(entry => entry.isIntersecting)) {
        setLoadRenderer(true);
        observer.disconnect();
      }
    }, { rootMargin: "600px" });
    observer.observe(previewHost.current);
    return () => observer.disconnect();
  }, []);
  var [frameReady, setFrameReady] = useState(0);
  var [trayImage, setTrayImage] = useState("");
  var [activity, setActivity] = useState(null);
  var sample = useMemo(() => demoLiveRateSample(new Date()), [telemetry.liveTick]);

  // Render the menu bar bitmap with the App’s tray composer and demo stats.
  useEffect(function refreshSurfacePreviews() {
    if (!frameReady) return;
    var app = previewRef.current?.contentWindow;
    if (!app?.renderCustomTrayLayout) return;
    var stats = app.statsForTrayComposer();
    setTrayImage(renderMenuQuotas(app, stats, preset));
    var today = stats.periods.today;
    var top = Object.keys(today.clients).sort((a, b) => today.clients[b] - today.clients[a])[0];
    var quota = stats.limits.providers.find(account => account.provider === "claude");
    var snapshot = app.demoWidgetSnapshot();
    var sessions = Object.values(today.sessions || {}).sort((a, b) => b.totalTokens - a.totalTokens)
      .map(entry => ({ ...entry, toolLabel: snapshot.periods.day.tools.find(tool => tool.id === entry.client)?.displayName || entry.client }));
    for (var period of Object.values(snapshot.periods)) {
      for (var model of period.models) model.vendor = app.TokenMonitorUsageCharts.modelVendorFor(model.displayName) || "token-monitor";
    }
    setActivity({ top, topName: snapshot.periods.day.tools[0]?.displayName || top, sessions, snapshot, tokens: today.totalTokens, cost: today.costUsd, windows: quota?.windows || [] });
  }, [frameReady, preset, sample]);

  // Discord elapsed seconds
  var [elapsedSec, setElapsedSec] = useState(secondsSinceLaunch);

  useEffect(function runClocks() {
    function updateClock() {
      try {
        setLocalClock(new Intl.DateTimeFormat(locale, { weekday: "short", hour: "numeric", minute: "2-digit" }).format(new Date()));
      } catch (_err) {
        setLocalClock(new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
      }
    }
    updateClock();
    var cTimer = window.setInterval(updateClock, 15000);
    var dTimer = window.setInterval(function () { setElapsedSec(secondsSinceLaunch()); }, 1000);
    return function () {
      window.clearInterval(cTimer);
      window.clearInterval(dTimer);
    };
  }, [locale]);

  function fmtElapsed(totalSec) {
    var h = Math.floor(totalSec / 3600);
    var m = Math.floor((totalSec % 3600) / 60);
    var s = totalSec % 60;
    var pad = function (n) { return n < 10 ? "0" + n : String(n); };
    return `${pad(h)}:${pad(m)}:${pad(s)}`;
  }

  return (
    <div className="surfaces-bento-stack" ref={previewHost}>
      {/* Row 1: Menu Bar Composer (wide) + Floating Bubble */}
      <div className="surfaces-bento-row-top">
        <article className="bento-card bento-menubar">
          <div className="bento-card-head">
            <div>
              <h3>{t("surfaces.menubar.title", "Menu bar & tray composer")}</h3>
              <p>{t("surfaces.menubar.body", "Check the remaining quota and reset times for Codex and Claude at a glance.")}</p>
            </div>

          </div>

          {loadRenderer && <iframe hidden aria-hidden="true" tabIndex={-1} ref={previewRef}
            src={"app/src/electron/renderer/index.html?lang=" + encodeURIComponent(lang)}
            onLoad={() => setFrameReady(n => n + 1)} title="Menu bar renderer" />}
          <div className="surface-mock mb">
            <div className="mac-desktop">
              <div className="mac-menu-bar">
                <span className="mac-menu-left"><img className="mac-apple" src="assets/icons/os-apple.svg" alt="" /><strong>Token Monitor</strong>
                  {["file", "edit", "view"].map(key => <span key={key} className="mac-menu-label">{t("menubar." + key, key)}</span>)}
                </span>
                <span className="mac-menu-right">
                  {trayImage && <img className="native-tray-image" src={trayImage} alt={t("surfaces.menubar.title", "Menu bar")} />}
                  <MacStatusIcons />
                  <time className="mac-clock">{localClock}</time>
                </span>
              </div>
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

        <article className="bento-card bento-bubble">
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
                {activity?.windows.slice(0, 2).map(w => <span key={w.kind} className="bub-bar"><i style={{ "--w": (100 - w.usedPercent) + "%" }} /></span>)}
              </span> : <span>{bubbleMode === "rate" ? sample.speed + " tok/s" : activity && (bubbleMode === "tokens" ? formatCompact(activity.tokens) : formatCurrency(activity.cost))}</span>}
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

      <WidgetGallery snapshot={activity?.snapshot} />

      {/* Row 3: Discord Rich Presence + active sessions */}
      <div className="surfaces-bento-row-bottom">
        <article className="bento-card bento-discord">
          <div className="surface-mock discord">
            <div className="d-status"><span>{t("surfaces.discord.playing", "Playing")}</span><span className="d-dots">···</span></div>
            <div className="d-body">
              <div className="d-icon">
                <img className="d-logo" src="assets/app.png" alt="" width="54" height="54" />
                <span className="d-badge">{activity && <img src={`assets/icons/tray-${activity.top}.svg`} alt="" />}</span>
              </div>
              <div className="d-text">
                <span className="d-app">Token Monitor</span>
                <span className="d-detail">{activity && activity.topName + " · " + formatCompact(activity.tokens) + " tokens"}</span>
                <small>{activity && formatCurrency(activity.cost) + " today"}</small>
                <span className="d-time"><svg className="d-pad" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="6" x2="10" y1="11" y2="11"></line><line x1="8" x2="8" y1="9" y2="13"></line><line x1="15" x2="15.01" y1="12" y2="12"></line><line x1="18" x2="18.01" y1="10" y2="10"></line><path d="M17.32 5H6.68a4 4 0 0 0-3.978 3.59c-.006.052-.01.101-.017.152C2.604 9.416 2 14.456 2 16a3 3 0 0 0 3 3c1 0 1.5-.5 2-1l1.414-1.414A2 2 0 0 1 9.828 16h4.344a2 2 0 0 1 1.414.586L17 18c.5.5 1 1 2 1a3 3 0 0 0 3-3c0-1.544-.604-6.584-.685-7.258-.007-.05-.011-.1-.017-.151A4 4 0 0 0 17.32 5z"></path></svg>{fmtElapsed(elapsedSec)}</span>
              </div>
            </div>
          </div>
          <div>
            <h3>{t("surfaces.discord.title", "Discord Rich Presence")}</h3>
            <p>{t("surfaces.discord.body", "Broadcast today's tokens, cost, and top tool to your profile. Opt-in.")}</p>
          </div>
        </article>

        <article className="bento-card bento-sessions">
          <SessionPreview sessions={activity?.sessions || []} title={t("surfaces.sessions.title", "Active sessions")} />
          <div>
            <h3>{t("surfaces.sessions.title", "Active sessions")}</h3>
            <p>{t("surfaces.sessions.body", "See which model is working on each task across your devices.")}</p>
          </div>
        </article>
      </div>
    </div>
  );
}
