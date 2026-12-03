import { useMediaQuery } from "../sharedUi.jsx";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSiteLang } from "../telemetryStore.js";

var DASHBOARD = { width: 1180, height: 760 };
var WIDGET = { width: 340, height: 650 };

function initialFrameWidth() {
  if (typeof window === "undefined") return DASHBOARD.width;
  return Math.max(280, Math.min(DASHBOARD.width, window.innerWidth - 48));
}

function useDemoFrame(page, embed, titleKey) {
  var { lang, t } = useSiteLang();
  var frameRef = useRef(null);
  var [src] = useState(function () {
    var language = (typeof document !== "undefined" && document.documentElement.lang) || "en";
    return page + "?lang=" + encodeURIComponent(language) + (embed ? "&embed=" + encodeURIComponent(embed) : "");
  });
  function syncLanguage() {
    var frame = frameRef.current;
    if (frame && frame.contentWindow) frame.contentWindow.postMessage({ type: "token-monitor-demo-language", language: lang }, window.location.origin);
  }
  useEffect(syncLanguage, [lang]);
  function onLoad(event) {
    syncLanguage();
    var frame = event.currentTarget;
    if (frame.contentDocument?.querySelector(embed === "hero" ? ".dash-stage" : "#totalTokens")) {
      frame.dataset.loaded = "";
    }
  }
  return { ref: frameRef, src, loading: "lazy", onLoad, title: t(titleKey) };
}

function DashboardView({ frameWidth }) {
  var frameProps = useDemoFrame("app/src/electron/renderer/dashboard/dashboard.html", "hero", "desktop.dashboardTitle");
  var scale = Math.min(1, frameWidth / DASHBOARD.width);
  return (
    <div
      className="app-window app-window--dashboard hero-view-dash"
      style={{
        "--app-scale": String(scale),
        width: Math.round(DASHBOARD.width * scale) + "px",
        height: Math.round(DASHBOARD.height * scale) + "px"
      }}
    >
      <iframe {...frameProps} width={DASHBOARD.width} height={DASHBOARD.height} />
    </div>
  );
}

function MainWindowView({ frameWidth }) {
  var frameProps = useDemoFrame("app/src/electron/renderer/index.html", "hero-widget", "desktop.widgetTitle");
  var scale = Math.min(1, Math.max(0, frameWidth - 24) / WIDGET.width);
  return (
    <div
      className="app-window app-window--widget hero-view-widget"
      style={{
        "--widget-scale": String(scale),
        width: Math.round(WIDGET.width * scale) + "px",
        height: Math.round(WIDGET.height * scale) + "px"
      }}
    >
      <iframe {...frameProps} width={WIDGET.width} height={WIDGET.height} />
    </div>
  );
}

export default function HeroStage() {
  var compact = useMediaQuery("(max-width: 759px)");
  var reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  var [frameWidth, setFrameWidth] = useState(initialFrameWidth);
  var frameRef = useRef(null);

  useLayoutEffect(function trackFrameWidth() {
    var frame = frameRef.current;
    if (!frame) return undefined;
    function measure() { setFrameWidth(Math.max(1, frame.clientWidth)); }
    measure();
    if (typeof ResizeObserver !== "function") {
      window.addEventListener("resize", measure);
      return function cleanup() { window.removeEventListener("resize", measure); };
    }
    var observer = new ResizeObserver(measure);
    observer.observe(frame);
    return function cleanup() { observer.disconnect(); };
  }, []);

  useLayoutEffect(function followPageScroll() {
    var frame = frameRef.current;
    if (compact || reducedMotion) return;
    function scrollTilt() {
      var top = frame.getBoundingClientRect().top + window.scrollY;
      var duration = Math.max(1, top - window.innerHeight * 0.14);
      var remaining = 1 - Math.min(1, Math.max(0, window.scrollY / duration));
      return remaining * remaining * (3 - 2 * remaining);
    }
    var amount = scrollTilt();
    var target = amount;
    var pending = 0;
    var lastFrame = null;
    var needsMeasurement = false;
    function paint() {
      frame.style.setProperty("--dashboard-tilt-amount", amount.toFixed(4));
    }
    function update(now) {
      pending = 0;
      if (needsMeasurement) {
        target = scrollTilt();
        needsMeasurement = false;
      }
      // A long frame should pause the motion, not advance it by a large angle.
      var elapsed = lastFrame === null ? 1000 / 60 : Math.min(now - lastFrame, 24);
      amount += (target - amount) * (1 - Math.exp(-elapsed / 70));
      if (Math.abs(target - amount) < 0.005) {
        amount = target;
        lastFrame = null;
      } else {
        lastFrame = now;
        pending = requestAnimationFrame(update);
      }
      paint();
    }
    function schedule() {
      needsMeasurement = true;
      if (!pending) pending = requestAnimationFrame(update);
    }
    paint();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return function cleanup() {
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      cancelAnimationFrame(pending);
      frame.style.removeProperty("--dashboard-tilt-amount");
    };
  }, [compact, reducedMotion]);

  var dashboardScale = Math.min(1, frameWidth / DASHBOARD.width);
  var widgetScale = Math.min(1, Math.max(0, frameWidth - 24) / WIDGET.width);
  var viewWidth = compact ? WIDGET.width * widgetScale : DASHBOARD.width * dashboardScale;
  var viewHeight = compact ? WIDGET.height * widgetScale : DASHBOARD.height * dashboardScale;

  return (
    <div className="hero-stage">
      <div className="hero-stage-body">
        <div className="hero-stage-frame" ref={frameRef} style={{ height: viewHeight + "px" }}>
          <div
            className={"hero-stage-window-shell " + (compact ? "hero-stage-shell-widget" : "hero-stage-shell-dashboard")}
            style={{ width: Math.round(viewWidth) + "px", height: Math.round(viewHeight) + "px" }}
          >
            {compact ? <MainWindowView frameWidth={frameWidth} /> : <DashboardView frameWidth={frameWidth} />}
            <span className="hero-stage-halo" aria-hidden="true">
              <span className="hero-stage-halo-bloom"><span className="hero-stage-halo-bloom-ring" /></span>
              <span className="hero-stage-halo-line" />
              <span className="hero-stage-halo-spot" />
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
