import { useEffect, useLayoutEffect, useRef, useState } from "react";
import NotchGeo from "../../../src/electron/notch/geometry.js";
import NotchBlur from "../../../src/electron/notch/blur.js";
import Shapes from "../../../src/electron/renderer/edgeDock/shapes.js";
import { useSiteLang } from "../telemetryStore.js";
import { prefersReducedMotion } from "../sharedUi.jsx";

// The App's Notch Panel, live: the App's own edgeDock/index.html?surface=notch
// page in one frame, the way the App shows it in one window. This component
// stands in for src/electron/notch/controller.js — it lays the outline out with
// the App's notch geometry, springs it open on hover, and hands the page each
// motion frame — while the page itself renders the panel from the App's code.
var PAGE = "app/src/electron/renderer/edgeDock/index.";
var NM = NotchGeo.NOTCH_METRICS;
// The open native panel and its shoulders fit on this logical desktop.
export const NOTCH_STAGE_MIN_WIDTH = 700;
var SCREEN_HEIGHT = 420;
// The panel caps its height at 38% of the display, as on a real screen; the
// stage shows the top of a MacBook-sized display.
var DISPLAY_HEIGHT = 680;
var MENU_BAR = 37;
var CAMERA_GAP = 190;
var CLOSE_DELAY_MS = 380;

// A MacBook display as AppKit reports it: bottom-up frame, menu-bar auxiliary
// areas either side of the camera housing, and the safe-area top inset.
function nativeScreen(width) {
  var side = (width - CAMERA_GAP) / 2;
  return {
    frame: { origin: { x: 0, y: 0 }, size: { width: width, height: DISPLAY_HEIGHT } },
    left: { origin: { x: 0, y: DISPLAY_HEIGHT - MENU_BAR }, size: { width: side, height: MENU_BAR } },
    right: { origin: { x: side + CAMERA_GAP, y: DISPLAY_HEIGHT - MENU_BAR }, size: { width: side, height: MENU_BAR } },
    safeTop: MENU_BAR
  };
}

// The controller's open spring, sampled: fast rise with a small overshoot.
function spring(t) {
  if (t >= 1) return 1;
  return 1 - Math.exp(-7 * t) * Math.cos(8.5 * t);
}

function layoutFor(width, shape, contentHeight, slots) {
  var display = { id: 1, scaleFactor: 2, bounds: { x: 0, y: 0, width: width, height: DISPLAY_HEIGHT }, workArea: { x: 0, y: MENU_BAR, width: width, height: DISPLAY_HEIGHT - MENU_BAR } };
  var geometry = NotchGeo.notchGeometry(display, nativeScreen(width), shape);
  geometry.summaryZoom = Math.min(1, (geometry.height - 8) / 20);
  geometry.summaryRingSize = 0;
  var compact = geometry.gapWidth === 0;
  var maxWidth = Math.floor(2 * Math.min(geometry.centerX, width - geometry.centerX));
  var summaryBudget = Math.max(0, Math.floor(compact ? maxWidth - 2 * ((geometry.notched ? NM.restingFlare : 0) + 8)
    : (maxWidth - geometry.gapWidth) / 2 - 8 - NM.cameraClearance - NM.restingFlare));
  var bounded = slots && !compact ? { left: Math.min(slots.left, summaryBudget), right: Math.min(slots.right, summaryBudget) } : slots;
  var closed = NotchGeo.notchBounds(display, geometry, false, contentHeight, bounded, 1, maxWidth);
  var open = NotchGeo.notchBounds(display, geometry, true, contentHeight, bounded, 1);
  var canvas = NotchGeo.notchCanvasBounds(open, closed, 1);
  var endpoints = [false, true].map(function (isOpen) {
    var b = isOpen ? open : closed;
    return NotchGeo.translateCommands(NotchGeo.notchCommands(b.width, b.height, geometry.notched, isOpen, geometry.height, 1), b.x - canvas.x);
  });
  return { geometry: geometry, summaryBudget: summaryBudget, closed: closed, open: open, canvas: canvas, endpoints: endpoints };
}

function framePayload(current, progress, expanded, slots) {
  var commands = NotchGeo.interpolateCommands(current.endpoints[0], current.endpoints[1], progress);
  var height = current.closed.height + (current.open.height - current.closed.height) * progress;
  var g = current.geometry;
  var headerHeight = g.gapWidth > 0 ? g.height : g.height * Math.max(0, 1 - progress);
  var xs = commands.flatMap(function (command) { return command.slice(1).filter(function (_value, index) { return index % 2 === 0; }); });
  var contentScale = current.open.width > 0 ? (Math.max.apply(null, xs) - Math.min.apply(null, xs)) / current.open.width : 1;
  var shoulder = g.notched ? NM.restingFlare : 0;
  var shape = { key: "notch:" + progress.toFixed(4), width: current.canvas.width, height: current.canvas.height, d: Shapes.toSvgPath(commands) };
  return {
    shape: shape,
    expanded: expanded,
    visible: expanded,
    motion: {
      shape: shape,
      progress: progress,
      contentScale: contentScale,
      bodyHeight: Math.max(0, height - headerHeight),
      headerHeight: headerHeight,
      summaryHeight: g.height,
      summaryScale: 1,
      summaryIconInset: (slots && slots.iconInset) || 0,
      summaryEdges: { left: current.closed.x + shoulder + 8 - current.canvas.x, right: current.closed.x + current.closed.width - shoulder - 8 - current.canvas.x },
      bodyBox: { x: current.open.x - current.canvas.x, width: current.open.width }
    },
    geometry: Object.assign({}, g, {
      summaryBudget: current.summaryBudget,
      headerX: current.closed.x - current.canvas.x,
      headerWidth: current.closed.width,
      flare: g.notched ? NM.openFlare : 0,
      gapOffset: g.centerX - g.gapWidth / 2 - current.closed.x,
      shoulder: g.notched ? NM.restingFlare : 0
    })
  };
}

// `embedded` puts the notch on a desktop the caller draws (LiveDesktop.jsx):
// the caller owns the wallpaper and menu bar; the panel opens once to show
// itself, then waits for the pointer.
export default function RealNotch({ embedded = false, compact = false, initialWidth = 1100, onFirstRender }) {
  var { t, lang } = useSiteLang();
  var stageRef = useRef(null);
  var frameRef = useRef(null);
  var shellRef = useRef(null);
  var glassRef = useRef(null);
  var featherRef = useRef(null);
  var animRef = useRef(0);
  // Compact opens directly on the captured endpoint. Running the spring here
  // would replay the entrance and re-render the App on every animation frame.
  var progressRef = useRef(compact ? 1 : 0);
  var closeTimer = useRef(0);
  var [width, setWidth] = useState(compact ? NOTCH_STAGE_MIN_WIDTH : initialWidth);
  var [shape, setShape] = useState("auto");
  var [expanded, setExpanded] = useState(compact);
  var [ready, setReady] = useState(false);
  var reportedFirstRender = useRef(false);
  var [content, setContent] = useState({ height: 180, slots: { left: 17, right: 42 } });
  var [clock, setClock] = useState("");
  var [src] = useState(function () {
    var language = (typeof document !== "undefined" && document.documentElement.lang) || "en";
    return PAGE + language + ".html?surface=notch&lang=" + language;
  });

  var current = layoutFor(width, shape, content.height, content.slots);

  useEffect(function trackWidth() {
    var el = stageRef.current;
    if (!el || typeof ResizeObserver !== "function") return undefined;
    var observer = new ResizeObserver(function () {
      if (el.clientWidth) setWidth(Math.max(NOTCH_STAGE_MIN_WIDTH, el.clientWidth));
    });
    observer.observe(el);
    return function () { observer.disconnect(); };
  }, []);

  useEffect(function menuClock() {
    if (embedded) return undefined;
    function paint() {
      try { setClock(new Intl.DateTimeFormat(lang, { weekday: "short", hour: "numeric", minute: "2-digit" }).format(new Date())); } catch (_error) { setClock(""); }
    }
    paint();
    var timer = window.setInterval(paint, 15000);
    return function () { window.clearInterval(timer); };
  }, [embedded, lang]);

  // The standalone showcase opens on arrival. The desktop notch follows the pointer.
  useEffect(function openWhenSeen() {
    var el = stageRef.current;
    if (embedded || !el || !ready || typeof IntersectionObserver !== "function") return undefined;
    var observer = new IntersectionObserver(function (entries) {
      if (!entries[0] || !entries[0].isIntersecting) return;
      observer.disconnect();
      setExpanded(true);
    }, { threshold: 0.5 });
    observer.observe(el);
    return function () { observer.disconnect(); };
  }, [ready, embedded]);

  useLayoutEffect(function animate() {
    if (!ready) return undefined;
    var sentLayout = false;
    function send(progress, done) {
      var frame = frameRef.current;
      var shell = shellRef.current;
      if (!frame || !frame.contentWindow) return;
      var layout = framePayload(current, progress, expanded, content.slots);
      if (shell) shell.style.clipPath = "path('" + layout.motion.shape.d + "')";
      // Some compositors filter the bounding rectangle of a clipped path.
      // Size the glass itself to the body, excluding the opaque shoulders
      // and spring canvas. The iframe still draws the exact native outline.
      var glass = glassRef.current;
      var attached = current.geometry.notched;
      if (glass) {
        glass.hidden = attached && progress === 0;
        if (!glass.hidden) {
          var flare = attached ? NM.restingFlare + (NM.openFlare - NM.restingFlare) * progress : 0;
          var resting = attached ? NM.restingRadius : current.closed.height / 2;
          var radius = resting + (NM.openRadius - resting) * progress + "px";
          glass.style.width = layout.motion.contentScale * current.open.width - 2 * flare + "px";
          glass.style.height = layout.motion.headerHeight + layout.motion.bodyHeight + "px";
          glass.style.borderRadius = attached ? "0 0 " + radius + " " + radius : radius;
        }
      }
      if (featherRef.current) featherRef.current.style.opacity = String(Math.min(1, progress));
      // Opening, reversing or resizing starts a new layout. The App's motion
      // channel updates the outline between layouts and flushes pending rows
      // when the spring settles.
      if (sentLayout) {
        frame.contentWindow.postMessage({ type: "tm-demo-notch-motion", motion: { ...layout.motion, done } }, window.location.origin);
      } else {
        frame.contentWindow.postMessage({ type: "tm-demo-layout", layout }, window.location.origin);
        sentLayout = true;
      }
    }
    var target = expanded ? 1 : 0;
    var from = progressRef.current;
    cancelAnimationFrame(animRef.current);
    if (prefersReducedMotion() || from === target) {
      progressRef.current = target;
      send(target);
      return undefined;
    }
    var started = performance.now();
    // The opening spring reaches its endpoint at 1×. Stop scheduling frames there.
    var duration = expanded ? 620 / 1.2 : 380;
    function step(now) {
      var raw = Math.max(0, Math.min(1, (now - started) / duration));
      var eased = expanded ? spring(raw) : 1 - Math.pow(1 - raw, 3);
      var value = from + (target - from) * (raw >= 1 ? 1 : eased);
      progressRef.current = value;
      send(Math.max(0, value), raw >= 1);
      if (raw < 1) animRef.current = requestAnimationFrame(step);
    }
    animRef.current = requestAnimationFrame(step);
    return function () { cancelAnimationFrame(animRef.current); };
  }, [ready, expanded, width, shape, content.height, content.slots.left, content.slots.right, content.slots.iconInset]);

  useEffect(function listen() {
    function cancelClose() { window.clearTimeout(closeTimer.current); }
    function onMessage(event) {
      var frame = frameRef.current;
      if (event.origin !== window.location.origin || !event.data || event.data.type !== "tm-demo-event" || !frame || event.source !== frame.contentWindow) return;
      var message = event.data;
      if (message.event === "ready") {
        if (compact && message.height > 0) setContent(previous => ({ ...previous, height: message.height }));
        setReady(true);
      } else if (message.event === "notchSize" && Number.isFinite(message.height)) {
        setContent(function (previous) {
          var slots = message.slots || previous.slots;
          var height = message.height > 0 ? Math.round(message.height) : previous.height;
          if (previous.height === height && JSON.stringify(previous.slots) === JSON.stringify(slots)) return previous;
          return { height, slots };
        });
        if (onFirstRender && message.slots && !reportedFirstRender.current) {
          reportedFirstRender.current = true;
          onFirstRender();
        }
      } else if (!compact && message.event === "pointer") {
        var bounds = progressRef.current > 0.5 ? current.open : current.closed;
        var x = message.x + current.canvas.x;
        var y = message.y + current.canvas.y;
        var inside = x >= bounds.x - 6 && x <= bounds.x + bounds.width + 6 && y >= bounds.y && y <= bounds.y + bounds.height + 6;
        if (inside) { cancelClose(); setExpanded(true); }
        else { cancelClose(); closeTimer.current = window.setTimeout(function () { setExpanded(false); }, CLOSE_DELAY_MS); }
      } else if (!compact && message.event === "leave") {
        cancelClose();
        closeTimer.current = window.setTimeout(function () { setExpanded(false); }, CLOSE_DELAY_MS);
      } else if (message.event === "press") {
        cancelClose();
        setExpanded(true);
      } else if (message.event === "dismiss") {
        setExpanded(false);
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [compact, onFirstRender, current.open.x, current.open.y, current.open.width, current.open.height, current.closed.x, current.closed.y, current.closed.width, current.closed.height, current.canvas.x, current.canvas.y]);

  useEffect(function disposeCloseTimer() {
    return () => window.clearTimeout(closeTimer.current);
  }, []);

  useEffect(function followLanguage() {
    var frame = frameRef.current;
    if (frame && frame.contentWindow) frame.contentWindow.postMessage({ type: "token-monitor-demo-language", language: lang }, window.location.origin);
  }, [lang, ready]);

  var camera = shape === "auto" ? <span className="mac-camera" aria-hidden="true" style={{ width: CAMERA_GAP, height: MENU_BAR }} /> : null;
  var feather = NotchBlur.NOTCH_BLUR_FEATHER;
  var flare = current.geometry.notched ? NM.openFlare : 0;
  var canvasStyle = { left: current.canvas.x, top: current.canvas.y, width: current.canvas.width, height: current.canvas.height };
  var frame = (
    <>
      <span ref={featherRef} className="notch-feather" aria-hidden="true" style={{
        left: current.open.x + flare - feather,
        top: current.open.y,
        width: current.open.width + 2 * (feather - flare),
        height: current.open.height + feather,
        "--feather": feather + "px"
      }} />
      <span ref={glassRef} className="notch-glass" aria-hidden="true" style={{ top: current.canvas.y }} />
      <div
        ref={shellRef}
        className="notch-frame-shell"
        style={canvasStyle}
      >
        <iframe
          ref={frameRef}
          className="notch-frame"
          title={t("notch.frameTitle", "Token Monitor Notch Panel")}
          src={src}
        />
      </div>
    </>
  );

  if (embedded) return <div className="desktop-layer" ref={stageRef}>{camera}{frame}</div>;

  return (
    <div className="notch-showcase">
      <div className="dock-controls">
        <div className="pill-switch" role="group" aria-label={t("notch.ctrl.shape", "Display")}>
          <button type="button" className={shape === "auto" ? "is-active" : ""} aria-pressed={shape === "auto"} onClick={function () { setShape("auto"); }}>{t("notch.ctrl.macNotch", "MacBook notch")}</button>
          <button type="button" className={shape === "pill" ? "is-active" : ""} aria-pressed={shape === "pill"} onClick={function () { setShape("pill"); }}>{t("notch.ctrl.pill", "Display without a notch")}</button>
        </div>
        <div className="pill-switch" role="group" aria-label={t("notch.ctrl.state", "Panel")}>
          <button type="button" className={expanded ? "is-active" : ""} aria-pressed={expanded} onClick={function () { setExpanded(true); }}>{t("notch.ctrl.expanded", "Open")}</button>
          <button type="button" className={!expanded ? "is-active" : ""} aria-pressed={!expanded} onClick={function () { setExpanded(false); }}>{t("notch.ctrl.collapsed", "Closed")}</button>
        </div>
        <span className="dock-controls-hint">{t("notch.hint", "Hover the notch to open it.")}</span>
      </div>
      <div className="notch-stage" ref={stageRef} style={{ height: SCREEN_HEIGHT + "px" }}>
        <div className="dock-wallpaper" aria-hidden="true" />
        <div className="mac-menubar" aria-hidden="true">
          <span className="mac-menubar-left">
            <img src="assets/icons/os-apple.svg" alt="" width="13" height="13" />
            <strong>Token Monitor</strong>
            <span>{t("menubar.file", "File")}</span>
            <span>{t("menubar.edit", "Edit")}</span>
            <span>{t("menubar.view", "View")}</span>
            <span>{t("menubar.window", "Window")}</span>
          </span>
          <span className="mac-menubar-right"><span>{clock}</span></span>
        </div>
        {camera}
        {frame}
      </div>
    </div>
  );
}
