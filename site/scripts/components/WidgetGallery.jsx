import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { formatCompact, formatCurrency, useSiteLang } from "../telemetryStore.js";
import { BrandIcon } from "../sharedUi.jsx";

// The native SmoothTrendShape uses these same cubic control points.
function Trend({ points }) {
  var values = points.map(point => point.totalTokens);
  var low = Math.min(...values);
  var range = Math.max(1, Math.max(...values) - low);
  var xy = values.map((v, i) => [120 * i / Math.max(1, values.length - 1), 2.72 + 28.56 * (1 - (v - low) / range)]);
  var path = xy.length > 1 ? "M" + xy[0].join(" ") : "";
  for (var i = 1; i < xy.length; i++) {
    var a = xy[i - 1], b = xy[i], prev = xy[Math.max(0, i - 2)], next = xy[Math.min(xy.length - 1, i + 1)];
    var c1 = a.map((v, k) => v + (b[k] - prev[k]) / 6);
    var c2 = b.map((v, k) => v - (next[k] - a[k]) / 6);
    path += " C" + c1.join(" ") + " " + c2.join(" ") + " " + b.join(" ");
  }
  return <svg className="wdg-spark" viewBox="0 0 120 34" preserveAspectRatio="none" aria-hidden="true">
    <path d={path} fill="none" stroke="#73bdf5" strokeWidth="1.8" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
  </svg>;
}

function Heatmap({ activity, mini, locale, t }) {
  var weeks = mini ? 16 : 28;
  var byDate = new Map(activity.days.map(day => [day.date, day]));
  var end = activity.days.at(-1)?.date;
  if (!end) return null;
  var date = new Date(end + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() - date.getUTCDay() - (weeks - 1) * 7);
  var cells = [], labels = [];
  var monthFormat = new Intl.DateTimeFormat(locale, { month: "short", timeZone: "UTC" });
  for (var i = 0; i < weeks * 7; i++, date.setUTCDate(date.getUTCDate() + 1)) {
    var key = date.toISOString().slice(0, 10);
    var day = byDate.get(key);
    cells.push(<i key={key} data-l={day?.intensity || 0} data-f={key > end || undefined}
      title={day ? key + " · " + formatCompact(day.totalTokens) + " tokens" : undefined} />);
    if (date.getUTCDate() === 1 && key <= end && i < (weeks - 1) * 7) {
      labels.push(<span key={key} style={{ left: Math.floor(i / 7) * 100 / weeks + "%" }}>{monthFormat.format(date)}</span>);
    }
  }
  var count = t("widgets.demo.activeDays").replace("{count}", activity.activeDays);
  return <>
    <div className={mini ? "wdg-dact-heat" : "wdg-mact-body"}>
      <div className={"wdg-heat " + (mini ? "wdg-heat-mini" : "wdg-heat-lg")}>{cells}</div>
      <div className="wdg-months">{labels}</div>
    </div>
    <span className={mini ? "wdg-dact-sub" : "wdg-mact-sub"}>
      {!mini && formatCompact(activity.days.reduce((sum, d) => sum + d.totalTokens, 0)) + " tokens · "}{count}
    </span>
  </>;
}

function Quotas({ snapshot, compact, t, locale }) {
  var duration = new Intl.RelativeTimeFormat(locale, { numeric: "always", style: "short" });
  return ["claude", "codex"].map(id => {
    var row = snapshot.quota.find(entry => entry.provider === id);
    if (!row) return null;
    var color = snapshot.vendors[id].color;
    return <div key={id} className={compact ? "wdg-dqrow" : "wdg-qblock"}>
      <div className={compact ? "wdg-dq-id" : ""}>
        <div className={compact ? "wdg-dq-name" : "wdg-qblock-head"}><BrandIcon src={"assets/icons/" + id + ".svg"} /><strong>{row.displayName}</strong></div>
        {compact && <span className="wdg-dq-acct">{row.accountLabel}</span>}
      </div>
      <div className={compact ? "wdg-dq-wins" : "wdg-qwins"}>{row.windows.map(w => {
        var mins = (Date.parse(w.resetsAt) - Date.parse(snapshot.generatedAt)) / 60000;
        var unit = mins >= 1440 ? "day" : mins >= 60 ? "hour" : "minute";
        var durationLabel = duration.format(Math.round(mins / (unit === "day" ? 1440 : unit === "hour" ? 60 : 1)), unit);
        return <div key={w.kind} className={compact ? "wdg-dqwin" : "wdg-qwin-lg"}>
          <span className={compact ? "wdg-dqwin-top" : "wdg-qwin-top"}><span>{w.label}</span><span className="wdg-qval">{w.remainingPercent}% {t("widgets.demo.left")}</span></span>
          <span className="wdg-pbar"><i style={{ width: w.remainingPercent + "%", background: color }} /></span>
          <span className={compact ? "wdg-dq-reset" : "wdg-qreset"}>{durationLabel}</span>
        </div>;
      })}</div>
    </div>;
  });
}

function Breakdown({ rows, snapshot, compact }) {
  return rows.slice(0, 4).map(row => {
    var vendor = row.vendor || row.id;
    var style = snapshot.vendors[vendor] || {};
    var icon = (compact && style.modelIcon) || style.icon || vendor;
    var color = style.ink ? "#ededed" : (compact && style.modelColor) || style.color || "#adb9ca";
    return <div key={row.id} className={compact ? "wdg-drow" : "wdg-brow"}>
      <div className={compact ? "wdg-drow-top" : "wdg-brow-top"}>
        <BrandIcon src={"assets/icons/" + icon + ".svg"} /><span className={compact ? "wdg-dname" : "wdg-bname"}>{row.displayName}</span>
        <span className={compact ? "wdg-dval" : "wdg-bval"}>{formatCompact(row.totalTokens)}</span>
        {!compact && <span className="wdg-bpct">{Math.round(row.sharePercent)}%</span>}
      </div>
      <span className="wdg-pbar"><i style={{ background: color, width: (100 * row.totalTokens / rows[0].totalTokens) + "%" }} /></span>
    </div>;
  });
}

function WidgetGallery({ snapshot }) {
  var { t, locale } = useSiteLang();
  // macOS widgets state
  var [widgetPeriod, setWidgetPeriod] = useState("day");
  var wdgWallRef = useRef(null);
  var [showCharts, setShowCharts] = useState(!window.IntersectionObserver);

  // Reserve the full grid height immediately. On phones the two heatmaps
  // are still a screen away when the menu and bubble first mount.
  useEffect(function prepareCharts() {
    if (!window.IntersectionObserver) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      setShowCharts(true);
    }, { rootMargin: "480px 0px" });
    observer.observe(wdgWallRef.current);
    return () => observer.disconnect();
  }, []);

  // Scale the native widget grid without re-rendering its charts on resize.
  useLayoutEffect(function layoutWidgets() {
    var wall = wdgWallRef.current;
    var unit = 170, gap = 24;
    wall.style.setProperty("--wdg-unit", unit + "px");
    wall.style.setProperty("--wdg-gap", gap + "px");
    function span(tracks) { return tracks * (unit + gap) - gap; }
    function sync(width) {
      var pad = width < 620 ? 12 : 20;
      var available = width - pad * 2;
      // One large, three medium and two small widgets occupy 12 square tracks.
      var columns = available >= 920 ? 6 : available >= 570 ? 4 : 2;
      var rows = 12 / columns;
      var scale = Math.min(1, available / span(columns));
      wall.style.setProperty("--wdg-columns", columns);
      wall.style.setProperty("--wdg-scale", scale);
      wall.style.height = Math.ceil(span(rows) * scale + pad * 2) + "px";
    }
    if (!window.ResizeObserver) return sync(wall.clientWidth);
    // Let the browser measure the new grid before paint instead of forcing
    // layout during React's commit. Resume observation after our height write
    // so it cannot trigger another delivery in this same frame.
    let width, pending;
    const observer = new ResizeObserver(([entry]) => {
      if (width === entry.contentRect.width) return;
      width = entry.contentRect.width;
      observer.disconnect();
      sync(width);
      pending = requestAnimationFrame(() => observer.observe(wall));
    });
    observer.observe(wall);
    return () => {
      cancelAnimationFrame(pending);
      observer.disconnect();
    };
  }, []);

  var period = snapshot.periods[widgetPeriod];
  var points = period.trend.points;
  var first = points.find(point => point.totalTokens > 0)?.totalTokens;
  var change = first && Math.round((points.at(-1).totalTokens / first - 1) * 100);
  function periodLabel(key) {
    return key === "day" ? t("widgets.demo.today") : t("widgets.demo.month");
  }
  return <article className="bento-card bento-widgets-panel" data-reveal-item="card">
    <div className="bento-card-head">
      <div><h3>{t("widgets.title")}</h3><p>{t("widgets.lede")}</p></div>
      <div className="bento-presets" role="group" aria-label={t("widgets.title")}>
        {["day", "month"].map(key => <button key={key} type="button" aria-pressed={widgetPeriod === key}
          className={widgetPeriod === key ? "is-active" : ""} onClick={() => setWidgetPeriod(key)}>{periodLabel(key)}</button>)}
      </div>
    </div>
    <div className="wdg-wall" ref={wdgWallRef}>
      {showCharts && <div className="wdg-scene">
        <div className="wdg wdg-dash">
          <div className="wdg-dash-head">
            <div className="wdg-metric"><span className="wdg-period">{periodLabel(widgetPeriod)}</span>
              <strong className="wdg-metric-num">{formatCompact(period.overview.totalTokens)}</strong>
              <span className="wdg-metric-cost">{formatCurrency(period.overview.costUsd)}</span></div>
            <div className="wdg-trend"><span className="wdg-trend-cap">{first ? (change > 0 ? "+" : "") + change + "%" : "—"}</span><Trend points={points} /></div>
          </div>
          <div className="wdg-divider" />
          <div className="wdg-dquota"><span className="wdg-mtitle">{t("widgets.demo.quota")}</span>
            <div className="wdg-dqrows"><Quotas snapshot={snapshot} compact t={t} locale={locale} /></div></div>
          <div className="wdg-divider" />
          <div className="wdg-dash-bottom">
            <div className="wdg-dact"><span className="wdg-mtitle">{t("widgets.demo.activity")}</span><Heatmap activity={period.activity} mini locale={locale} t={t} /></div>
            <div className="wdg-vdivider" />
            <div className="wdg-dbd"><span className="wdg-mtitle">{t("widgets.demo.models")}</span>
              <div className="wdg-dbd-rows"><Breakdown rows={period.models} snapshot={snapshot} compact /></div></div>
          </div>
        </div>
        <div className="wdg wdg-activity"><Heatmap activity={period.activity} locale={locale} t={t} /></div>
        <div className="wdg wdg-breakdown"><Breakdown rows={period.tools} snapshot={snapshot} /></div>
        <div className="wdg wdg-quota"><Quotas snapshot={snapshot} t={t} locale={locale} /></div>
        {["day", "month"].map(key => {
          var data = snapshot.periods[key];
          return <div key={key} className="wdg wdg-small">
            <div className="wdg-small-metric"><span className="wdg-period">{periodLabel(key)}</span>
              <strong className="wdg-small-num">{formatCompact(data.overview.totalTokens)}</strong>
              <span className="wdg-small-cost">{formatCurrency(data.overview.costUsd)}</span></div>
            <Trend points={data.trend.points} />
          </div>;
        })}
      </div>}
    </div>
  </article>;
}

export default memo(WidgetGallery);
