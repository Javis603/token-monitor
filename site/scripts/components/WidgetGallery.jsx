import { memo, useEffect, useRef, useState } from "react";
import { formatCompact, formatCurrency, useSiteLang } from "../telemetryStore.js";
import { BrandIcon } from "../sharedUi.jsx";

var WDG_LAYOUTS = {
  cluster: {
    sceneW: 1140,
    sceneH: 382,
    pos: {
      dash: [0, 0, 364, 382],
      activity: [388, 0, 364, 170],
      quota: [388, 194, 364, 170],
      breakdown: [776, 0, 364, 170],
      "small-a": [776, 194, 170, 170],
      "small-b": [970, 194, 170, 170]
    }
  },
  stack: {
    sceneW: 364,
    sceneH: 1142,
    pos: {
      dash: [0, 0, 364, 382],
      activity: [0, 398, 364, 170],
      quota: [0, 584, 364, 170],
      breakdown: [0, 770, 364, 170],
      "small-a": [0, 956, 170, 170],
      "small-b": [194, 956, 170, 170]
    }
  }
};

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
  var [wdgScale, setWdgScale] = useState({ scale: 1, stack: false, wallH: 430 });
  var wdgWallRef = useRef(null);

  useEffect(function layoutWidgets() {
    var wall = wdgWallRef.current;
    if (!wall) return undefined;
    function sync() {
      var pad = wall.clientWidth < 620 ? 14 : 24;
      var availW = Math.max(240, wall.clientWidth - pad * 2);
      var stack = availW < 760;
      var def = stack ? WDG_LAYOUTS.stack : WDG_LAYOUTS.cluster;
      var scale = Math.min(1, availW / def.sceneW);
      setWdgScale({
        scale: scale,
        stack: stack,
        wallH: Math.ceil(def.sceneH * scale + pad * 2)
      });
    }
    sync();
    var ro = typeof ResizeObserver === "function" ? new ResizeObserver(sync) : null;
    if (ro) ro.observe(wall);
    return function () { if (ro) ro.disconnect(); };
  }, []);

  var def = wdgScale.stack ? WDG_LAYOUTS.stack : WDG_LAYOUTS.cluster;
  var period = snapshot?.periods[widgetPeriod];
  var points = period?.trend.points || [];
  var first = points.find(point => point.totalTokens > 0)?.totalTokens;
  var change = first && Math.round((points.at(-1).totalTokens / first - 1) * 100);
  function periodLabel(key) {
    return key === "day" ? t("widgets.demo.today") : t("widgets.demo.month");
  }
  function place(id) {
    var [left, top, width, height] = def.pos[id];
    return { left, top, width, height };
  }
  return <article className="bento-card bento-widgets-panel">
    <div className="bento-card-head">
      <div><h3>{t("widgets.title")}</h3><p>{t("widgets.lede")}</p></div>
      <div className="bento-presets" role="group" aria-label={t("widgets.title")}>
        {["day", "month"].map(key => <button key={key} type="button" aria-pressed={widgetPeriod === key}
          className={widgetPeriod === key ? "is-active" : ""} onClick={() => setWidgetPeriod(key)}>{periodLabel(key)}</button>)}
      </div>
    </div>
    <div className={"wdg-wall" + (wdgScale.stack ? " is-stack" : "")} ref={wdgWallRef} style={{ height: wdgScale.wallH }}>
      {period && <div className="wdg-scene" style={{ width: def.sceneW, height: def.sceneH, transform: "scale(" + wdgScale.scale + ")" }}>
        <div className="wdg wdg-dash" style={place("dash")}>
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
        <div className="wdg wdg-activity" style={place("activity")}><Heatmap activity={period.activity} locale={locale} t={t} /></div>
        <div className="wdg wdg-breakdown" style={place("breakdown")}><Breakdown rows={period.tools} snapshot={snapshot} /></div>
        <div className="wdg wdg-quota" style={place("quota")}><Quotas snapshot={snapshot} t={t} locale={locale} /></div>
        {["day", "month"].map(key => {
          var data = snapshot.periods[key];
          return <div key={key} className="wdg wdg-small" style={place(key === "day" ? "small-a" : "small-b")}>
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
