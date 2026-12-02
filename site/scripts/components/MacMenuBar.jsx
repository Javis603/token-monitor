import { useEffect, useState } from "react";
import { useSiteLang } from "../telemetryStore.js";

export function renderMenuQuotas(app, stats, preset = "pct") {
  var items = [];
  var api = app.TokenMonitorTrayLayout;
  function add(style, provider) {
    var item = api.createTrayLayoutItem(style);
    if (style === "spacer") item.size = "wide";
    if (provider && item.source) item.source.provider = provider;
    if (item.rows) {
      item.rows.forEach(row => { row.provider = provider; });
      item.icon = "none";
    }
    items.push(item);
  }
  for (var provider of ["codex", "claude"]) {
    if (items.length) add("spacer");
    add("providerIcon", provider);
    var multipleWindows = (stats.limits?.providers.find(account => account.provider === provider)?.windows.length || 0) > 1;
    if (preset === "bars") add(multipleWindows ? "doubleBar" : "singleBar", provider);
    else if (preset === "reset" && !multipleWindows) add("percentReset", provider);
    else {
      add(multipleWindows ? "doublePercent" : "percent", provider);
      if (preset === "reset") add("doubleReset", provider);
    }
  }
  var colors = { text: "#fff", fill: "#fff", track: "rgba(255,255,255,.3)" };
  return app.renderCustomTrayLayout(stats, { version: api.VERSION, items }, 44, colors,
    { templateIconColor: colors.text });
}

function MacStatusIcons() {
  return <span className="mac-status-icons" aria-hidden="true">
    <svg viewBox="0 0 24 18" fill="currentColor">
      <path d="M.6 4.8a18 18 0 0 1 22.8 0l-2.1 2.5a14.7 14.7 0 0 0-18.6 0Zm4 4.8a11.7 11.7 0 0 1 14.8 0l-2.2 2.5a8.3 8.3 0 0 0-10.4 0Zm4.2 4.8a5.1 5.1 0 0 1 6.4 0l-2.6 3a.8.8 0 0 1-1.2 0Z" />
    </svg>
    <svg viewBox="0 0 20 20" fill="currentColor">
      <rect x="1" y="1" width="18" height="7.5" rx="3.75" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="5.1" cy="4.75" r="2.45" />
      <path fillRule="evenodd" d="M4.75 11h10.5a4 4 0 0 1 0 8H4.75a4 4 0 0 1 0-8ZM15 12.4a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 0 0 0-5.2Z" />
    </svg>
  </span>;
}
export function MacMenuBar({ tray, hidden }) {
  const { t, lang } = useSiteLang();
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const tick = window.setInterval(() => setNow(new Date()), 15000);
    return () => window.clearInterval(tick);
  }, []);

  const time = { hour: "numeric", minute: "2-digit" };
  const full = { weekday: "short", month: "short", day: "numeric", ...time };
  return <div className="desktop-menubar" hidden={hidden}>
    <span className="desktop-menubar-left">
      <img src="assets/icons/os-apple.svg" alt="" width="14" height="14" />
      <strong>Token Monitor</strong>
      <span className="desktop-menu-labels">
        {["file", "edit", "view", "window"].map(key => <span key={key}>{t("menubar." + key)}</span>)}
      </span>
    </span>
    <span className="desktop-menubar-right">
      {tray}
      <MacStatusIcons />
      <time className="desktop-menu-clock" dateTime={now.toISOString()}>
        <span className="desktop-menu-clock-full">{now.toLocaleString(lang, full)}</span>
        <span className="desktop-menu-clock-short">{now.toLocaleString(lang, time)}</span>
      </time>
    </span>
  </div>;
}
