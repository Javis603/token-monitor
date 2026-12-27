import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMediaQuery, usePreviewStart, useVisibleDemo } from "../sharedUi.jsx";
import { useSiteLang } from "../telemetryStore.js";
import { MacMenuBar, renderMenuQuotas } from "./MacMenuBar.jsx";
import RealNotch, { NOTCH_STAGE_MIN_WIDTH } from "./RealNotch.jsx";
import RealEdgeDock from "./RealEdgeDock.jsx";

// The first screen: a Mac desktop with the App running on it — the Notch at the
// camera, the Edge Dock on the left edge and the widget under its tray item. Every surface is the App's own renderer, reading the
// same demo fleet, so their numbers move together.
var MENU_BAR = 37;
var WIDGET = { width: 340, height: 650 };
var CARD_MOVE_MS = 650;
var CARD_SPRING = { response: 0.5, damping: 0.86 };
var CARD_FADE_IN_MS = 150;
var CARD_FADE_OUT_MS = 120;
var FRAME_KEYS = ["x", "y", "width", "height"];

function advanceCardFrame(motion, elapsed, done) {
  var seconds = elapsed / 1000;
  var omega = 2 * Math.PI / CARD_SPRING.response;
  var decayRate = CARD_SPRING.damping * omega;
  var frequency = omega * Math.sqrt(1 - CARD_SPRING.damping ** 2);
  var decay = Math.exp(-decayRate * seconds);
  var cosine = Math.cos(frequency * seconds);
  var sine = Math.sin(frequency * seconds);
  motion.frame = {};
  FRAME_KEYS.forEach(function (key) {
    var speed = motion.initialVelocity[key] || 0;
    var displacement = motion.from[key] - motion.to[key];
    var b = (speed + decayRate * displacement) / frequency;
    motion.velocity[key] = done ? 0 : decay * ((frequency * b - decayRate * displacement) * cosine
      - (frequency * displacement + decayRate * b) * sine);
    motion.frame[key] = done ? motion.to[key] : Math.round(motion.to[key] + decay * (displacement * cosine + b * sine));
  });
  return motion.frame;
}

function initialHistoryState() {
  return {
    x: 0, y: MENU_BAR, width: 310, height: 420,
    logicalWidth: 310, logicalHeight: 420,
    key: "", open: false, presented: false, hidden: true, reduce: false
  };
}

function usePreviewRetry(ready) {
  const [retryVisible, setRetryVisible] = useState(false);
  useEffect(() => {
    if (ready) return undefined;
    const timer = window.setTimeout(() => setRetryVisible(true), 12000);
    return () => window.clearTimeout(timer);
  }, [ready]);
  return !ready && retryVisible;
}

function CompactSurface({ name, active, stageRef, started = true }) {
  const { t } = useSiteLang();
  const [width, setWidth] = useState(380);
  const [ready, setReady] = useState(false);
  const onFirstRender = useCallback(() => setReady(true), []);
  const retryVisible = usePreviewRetry(!started || ready);
  const isNotch = name === "notch";
  const desktopWidth = Math.max(isNotch ? NOTCH_STAGE_MIN_WIDTH : 380, width);
  const scale = width / desktopWidth;

  useLayoutEffect(() => {
    // The compact still scales in CSS and needs no synchronous measurement.
    if (!started) return;
    const stage = stageRef.current;
    const measure = () => { if (stage.clientWidth) setWidth(stage.clientWidth); };
    measure();
    if (typeof ResizeObserver !== "function") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [stageRef, started]);

  return (
    <div className="compact-desktop-stage" data-demo-surface={name} ref={stageRef}
      hidden={!active} aria-busy={!ready} data-ready={ready ? "" : undefined}
      style={{ height: isNotch ? undefined : 460 * scale }}>
      {started && <div className="live-desktop" inert={!ready}
        style={{ width: desktopWidth, height: 100 / scale + "%", transform: "scale(" + scale + ")" }}>
        {isNotch ? <RealNotch embedded compact onFirstRender={onFirstRender} />
          : <RealEdgeDock embedded compact onFirstRender={onFirstRender} />}
      </div>}
      {retryVisible && <button type="button" className="btn btn-primary desktop-retry" onClick={() => window.location.reload()}>{t("desktop.retry")}</button>}
    </div>
  );
}

function CompactDesktop() {
  const { t } = useSiteLang();
  const [surface, setSurface] = useState("notch");
  const [dockVisited, setDockVisited] = useState(false);
  const notchRef = useRef(null);
  const dockRef = useRef(null);
  const [notchStarted, startNotch] = usePreviewStart(notchRef);
  function select(name) {
    if (name === "dock") setDockVisited(true);
    else startNotch();
    setSurface(name);
  }

  return (
    <>
      <div className="compact-desktop-controls">
        <div className="pill-switch" role="group" aria-label={t("desktop.compact.notch") + " · " + t("desktop.compact.dock")}>
          {["notch", "dock"].map(name => (
            <button key={name} type="button" aria-pressed={surface === name}
              className={surface === name ? "is-active" : ""}
              onClick={() => select(name)}>{t("desktop.compact." + name)}</button>
          ))}
        </div>
      </div>
      {/* Retain visited frames and their state. The bridge observes each
          surface separately so the hidden panel pauses live updates. */}
      <CompactSurface name="notch" active={surface === "notch"} stageRef={notchRef} started={notchStarted} />
      {dockVisited && <CompactSurface name="dock" active={surface === "dock"} stageRef={dockRef} />}
    </>
  );
}

export default function LiveDesktop() {
  const compact = useMediaQuery("(max-width: 900px)");
  return compact ? <CompactDesktop /> : <FullDesktop />;
}

function FullDesktop() {
  var { t, lang } = useSiteLang();
  var deskRef = useRef(null);
  var trayRef = useRef(null);
  var [trayCenter, setTrayCenter] = useState(null);
  var [trayOpen, setTrayOpen] = useState(true);
  var [trayImage, setTrayImage] = useState("assets/menu-quotas.png");
  var [size, setSize] = useState({ width: 1280, height: 820 });
  var compact = size.width < 880;
  var showTray = compact || trayOpen;
  var [started, start] = usePreviewStart(deskRef);
  var [posterReady, setPosterReady] = useState(false);
  var [widgetReady, setWidgetReady] = useState(false);
  var [trayImageReady, setTrayImageReady] = useState(false);
  var [notchReady, setNotchReady] = useState(false);
  var [dockReady, setDockReady] = useState(false);
  var onNotchReady = useCallback(() => setNotchReady(true), []);
  var onDockReady = useCallback(() => setDockReady(true), []);
  // A second swipe may have started while the two small surfaces loaded.
  // Check visibility and scroll again before parsing the full widget.
  var surfacesReady = notchReady && dockReady;
  var [widgetStarted, launchWidget] = usePreviewStart(deskRef, surfacesReady && showTray);
  var presented = trayImageReady && (posterReady || widgetReady);
  var ready = presented && surfacesReady && widgetReady;
  var loading = (started && !surfacesReady) || (widgetStarted && !widgetReady);
  var retryVisible = usePreviewRetry(presented && !loading);
  function startWidget() {
    start();
    launchWidget();
  }
  var demo = useVisibleDemo(deskRef, widgetReady);
  var widgetRef = useRef(null);
  var historyRef = useRef(null);
  var historyLanguage = useRef(lang);
  var dismissHistoryRef = useRef(null);
  var onDockOpen = useCallback(() => dismissHistoryRef.current?.(), []);
  var historyCloseTimer = useRef(0);
  var historyFadeTimer = useRef(0);
  var historyMotionRef = useRef(null);
  var historyReadyRef = useRef(false);
  var historyPendingRenderRef = useRef(null);
  var historyStateRef = useRef(initialHistoryState());
  var [historyCard, setHistoryCard] = useState(initialHistoryState);
  var [src] = useState(function () {
    var language = (typeof document !== "undefined" && document.documentElement.lang) || "en";
    return "app/src/electron/renderer/index." + language + ".html?presentation=tray&lang=" + encodeURIComponent(language);
  });

  useLayoutEffect(function trackSize() {
    var el = deskRef.current;
    function measure() {
      var width = el.clientWidth;
      var height = el.clientHeight;
      setSize(previous => previous.width === width && previous.height === height ? previous : { width, height });
    }
    measure();
    if (typeof ResizeObserver !== "function") return undefined;
    var observer = new ResizeObserver(measure);
    observer.observe(el);
    return function () { observer.disconnect(); };
  }, []);

  useEffect(function followLanguage() {
    [widgetRef.current, historyRef.current].forEach(function (frame) {
      if (frame && frame.contentWindow) frame.contentWindow.postMessage({ type: "token-monitor-demo-language", language: lang }, window.location.origin);
    });
  }, [lang, widgetReady]);

  var scale = Math.max(0.6, Math.min(1, (size.height - MENU_BAR - 56) / WIDGET.height, (size.width - 24) / WIDGET.width));
  var widgetLeft = compact ? Math.round((size.width - WIDGET.width * scale) / 2)
    : Math.round(Math.max(8, Math.min(size.width - WIDGET.width * scale - 8,
      (trayCenter ?? size.width * .8) - WIDGET.width * scale / 2)));
  var widgetTop = compact ? Math.round((size.height - WIDGET.height * scale) / 2) : MENU_BAR + 5;

  useEffect(() => {
    var app = widgetRef.current?.contentWindow;
    if (demo && app?.renderCustomTrayLayout) setTrayImage(renderMenuQuotas(app, app.statsForTrayComposer()));
  }, [demo]);

  useLayoutEffect(() => {
    if (compact) return;
    var button = trayRef.current;
    setTrayCenter(button.offsetLeft + button.offsetWidth / 2);
  }, [size.width, compact]);

  function closeTray() {
    dismissHistoryRef.current?.();
    setTrayOpen(false);
  }

  // Mirror src/electron/limits/historyController.js: one persistent frameless
  // card window beside the owner. New rows re-render it by message, then its
  // measured resize springs the frame instead of reloading the iframe.
  useEffect(function listenForHistory() {
    function reducedMotion() {
      return historyStateRef.current.reduce || (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    }
    function commit(patch) {
      historyStateRef.current = Object.assign({}, historyStateRef.current, patch);
      setHistoryCard(Object.assign({}, historyStateRef.current));
    }
    function cancelFrameMotion() {
      var motion = historyMotionRef.current;
      if (motion && motion.raf) window.cancelAnimationFrame(motion.raf);
      historyMotionRef.current = null;
    }
    function paintFrame(frame) {
      commit({
        x: frame.x,
        y: frame.y,
        width: frame.width,
        height: frame.height,
        logicalWidth: Math.max(1, frame.width / scale),
        logicalHeight: Math.max(1, frame.height / scale)
      });
    }
    function advanceFrame() {
      var motion = historyMotionRef.current;
      if (!motion || !historyStateRef.current.open) return;
      var elapsed = performance.now() - motion.startedAt;
      var done = elapsed >= CARD_MOVE_MS || reducedMotion();
      var frame = advanceCardFrame(motion, elapsed, done);
      paintFrame({ x: frame.x, y: frame.y, width: Math.max(1, frame.width), height: Math.max(1, frame.height) });
      if (done) cancelFrameMotion();
      else motion.raf = window.requestAnimationFrame(advanceFrame);
    }
    function placeFrame(target, animate) {
      var state = historyStateRef.current;
      var previousMotion = historyMotionRef.current;
      if (previousMotion && !reducedMotion() && FRAME_KEYS.every(function (key) { return previousMotion.to[key] === target[key]; })) return;
      var from = { x: state.x, y: state.y, width: state.width, height: state.height };
      var velocity = previousMotion ? Object.assign({}, previousMotion.velocity) : {};
      var moving = state.presented && (animate || previousMotion) && !reducedMotion()
        && FRAME_KEYS.some(function (key) { return from[key] !== target[key]; });
      cancelFrameMotion();
      if (!moving) {
        paintFrame(target);
        return;
      }
      historyMotionRef.current = {
        from: from,
        to: target,
        velocity: Object.assign({}, velocity),
        initialVelocity: velocity,
        startedAt: performance.now(),
        raf: 0,
        frame: from
      };
      historyMotionRef.current.raf = window.requestAnimationFrame(advanceFrame);
    }
    function cancelClose() { window.clearTimeout(historyCloseTimer.current); }
    function notifyWidgetClosed() {
      var frame = widgetRef.current;
      if (frame && frame.contentWindow) frame.contentWindow.postMessage({ type: "token-monitor-demo-history-closed" }, window.location.origin);
    }
    function finishHide() {
      commit({ hidden: true });
    }
    function closeCard(notifyWidget) {
      cancelClose();
      cancelFrameMotion();
      window.clearTimeout(historyFadeTimer.current);
      var instant = reducedMotion();
      commit({ open: false, presented: false, key: "" });
      historyFadeTimer.current = window.setTimeout(finishHide, instant ? 0 : CARD_FADE_OUT_MS);
      if (notifyWidget !== false) notifyWidgetClosed();
    }
    function scheduleClose() {
      cancelClose();
      historyCloseTimer.current = window.setTimeout(function () { closeCard(true); }, 600);
    }
    function placement(rect, logicalHeight) {
      var workArea = { x: 0, y: MENU_BAR, width: size.width, height: Math.max(1, size.height - MENU_BAR) };
      var logicalWidth = Math.max(240, Math.min(310, (workArea.width - 16) / scale));
      var logicalHeightMax = Math.max(180, (workArea.height - 16) / scale);
      logicalHeight = Math.max(180, Math.min(logicalHeight || 420, logicalHeightMax));
      var width = logicalWidth * scale;
      var height = logicalHeight * scale;
      var owner = { x: widgetLeft, y: widgetTop, width: WIDGET.width * scale, height: WIDGET.height * scale };
      var right = owner.x + owner.width + 8;
      var left = owner.x - width - 8;
      var preferLeft = owner.x + owner.width / 2 >= workArea.x + workArea.width / 2;
      var candidates = preferLeft ? [left, right] : [right, left];
      var x = candidates.find(function (candidate) {
        return candidate >= workArea.x + 8 && candidate + width <= workArea.x + workArea.width - 8;
      });
      if (x == null) x = owner.x + owner.width - width;
      x = Math.round(Math.max(workArea.x + 8, Math.min(x, workArea.x + workArea.width - width - 8)));
      var anchorY = owner.y + (Number(rect.y) || 0) * scale;
      var y = Math.round(Math.max(workArea.y + 8, Math.min(anchorY - 22, workArea.y + workArea.height - height - 8)));
      return { x: x, y: y, width: width, height: height, logicalWidth: logicalWidth, logicalHeight: logicalHeight, anchorY: anchorY };
    }
    function postRender(message) {
      historyPendingRenderRef.current = message;
      var frame = historyRef.current;
      if (historyReadyRef.current && frame && frame.contentWindow) {
        frame.contentWindow.postMessage(message, window.location.origin);
      }
    }
    function openCard(message) {
      cancelClose();
      window.clearTimeout(historyFadeTimer.current);
      var state = historyStateRef.current;
      var key = String(message.key || "");
      var opening = !state.open;
      var rect = message.rect || {};
      var target = placement(rect, 420);
      var token = (Number(state.token) || 0) + 1;
      if (opening) {
        cancelFrameMotion();
        commit(Object.assign({}, target, {
          key: key,
          open: true,
          presented: false,
          hidden: false,
          token: token,
          rowRect: rect,
          animatePlacement: false,
          targetHeight: 420
        }));
      } else {
        commit({ key: key, open: true, hidden: false, token: token, rowRect: rect, animatePlacement: true, targetHeight: 420 });
      }
      postRender({
        type: "tm-demo-history-render",
        key: key,
        opening: opening,
        layoutWidth: target.logicalWidth,
        language: lang,
        renderToken: token
      });
    }
    function resizeCard(message) {
      var state = historyStateRef.current;
      if (!state.open || message.renderToken !== state.token || !Number.isFinite(Number(message.height))) return;
      var reduce = message.reduce === true;
      if (reduce !== state.reduce) commit({ reduce: reduce });
      var logicalHeight = Math.max(250, Number(message.height));
      var target = placement(state.rowRect || {}, logicalHeight);
      var firstPresentation = !historyStateRef.current.presented;
      placeFrame(target, historyStateRef.current.animatePlacement === true || message.animate === true);
      commit({ animatePlacement: false, targetHeight: logicalHeight });
      if (firstPresentation) {
        var presentedToken = message.renderToken;
        window.requestAnimationFrame(function () {
          window.requestAnimationFrame(function () {
            if (historyStateRef.current.open && historyStateRef.current.token === presentedToken) commit({ presented: true, hidden: false });
          });
        });
      }
    }
    function onMessage(event) {
      if (event.origin !== window.location.origin || !event.data) return;
      var fromWidget = widgetRef.current && event.source === widgetRef.current.contentWindow;
      var fromHistory = historyRef.current && event.source === historyRef.current.contentWindow;
      if (fromWidget && event.data.type === "tm-demo-event") {
        if (event.data.event === "trayReady") setWidgetReady(true);
        else if (event.data.event === "limitsHistoryOpen") openCard(event.data);
        else if (event.data.event === "limitsHistoryClose") closeCard(false);
        else if (event.data.event === "limitsHistoryEnter") cancelClose();
        else if (event.data.event === "limitsHistoryLeave") scheduleClose();
        return;
      }
      if (!fromHistory) return;
      if (event.data.type === "tm-demo-history-ready") {
        historyReadyRef.current = true;
        if (historyPendingRenderRef.current && historyRef.current && historyRef.current.contentWindow) {
          historyRef.current.contentWindow.postMessage(historyPendingRenderRef.current, window.location.origin);
        }
      } else if (event.data.type === "tm-demo-history-resize") resizeCard(event.data);
      else if (event.data.type === "tm-demo-history-close") closeCard(true);
      else if (event.data.type === "tm-demo-history-enter") cancelClose();
      else if (event.data.type === "tm-demo-history-leave") scheduleClose();
    }
    var visible = historyStateRef.current;
    if (visible.open) {
      placeFrame(placement(visible.rowRect || {}, visible.targetHeight), false);
      var pending = historyPendingRenderRef.current;
      if (pending && pending.language !== lang) postRender({ ...pending, language: lang });
    }
    dismissHistoryRef.current = () => { if (historyStateRef.current.open) { closeCard(true); finishHide(); } };
    window.addEventListener("message", onMessage);
    return function () {
      dismissHistoryRef.current = null;
      window.removeEventListener("message", onMessage);
      window.clearTimeout(historyCloseTimer.current);
      window.clearTimeout(historyFadeTimer.current);
      cancelFrameMotion();
    };
  }, [scale, widgetLeft, widgetTop, size.width, size.height, lang]);

  var fadeMs = historyCard.presented ? CARD_FADE_IN_MS : CARD_FADE_OUT_MS;
  var motionless = historyCard.reduce;
  var frameLogicalWidth = Math.max(1, Math.round(historyCard.width / scale));
  var frameLogicalHeight = Math.max(1, Math.round(historyCard.height / scale));

  return (
    <div className="live-desktop" ref={deskRef} data-presented={presented ? "" : undefined}
      data-ready={ready ? "" : undefined}>
      <div className="desktop-workspace" inert={!presented} aria-busy={!presented}>
        <div className="desktop-wallpaper" onClick={closeTray} aria-hidden="true" />
        <MacMenuBar hidden={compact} shortClock={size.width < 1100} tray={
          <button type="button" ref={trayRef} className="desktop-tray-item" aria-label="Token Monitor"
            aria-expanded={trayOpen} aria-controls="desktop-tray-window"
            onClick={() => { if (trayOpen) closeTray(); else { startWidget(); setTrayOpen(true); } }}>
            <img className="native-tray-image" src={trayImage} width="198" height="44" onLoad={() => setTrayImageReady(true)} alt="" />
          </button>
        } />
        <div
          id="desktop-tray-window" hidden={!showTray}
          className="desktop-window app-window app-window--widget"
          aria-busy={!widgetReady} onPointerDown={startWidget}
          style={{
            left: widgetLeft, top: widgetTop, transform: "scale(" + scale + ")",
            "--wallpaper-left": -widgetLeft / scale + "px", "--wallpaper-top": -widgetTop / scale + "px",
            "--wallpaper-width": size.width / scale + "px", "--wallpaper-height": size.height / scale + "px"
          }}
        >
          {/* The transparent hero widget sits on the same frosted wallpaper
              as the live tray, without booting a second App during a fling. */}
          {!widgetReady && <img srcSet={window.heroPosterSrcset("widget", lang)}
            width={WIDGET.width} height={WIDGET.height} alt={t("desktop.widgetTitle")}
            onLoad={() => setPosterReady(true)} onError={startWidget} />}
          {widgetStarted && <iframe ref={widgetRef} src={src} inert={!widgetReady}
            title={t("desktop.widgetTitle", "Token Monitor, running live in your browser")}
            width={WIDGET.width} height={WIDGET.height} />}
        </div>
        {!notchReady && <img className="desktop-camera-poster" alt="" width="356" height={MENU_BAR}
          src="assets/desktop-camera.png" onPointerDown={start} onError={start} />}
        {started && <RealNotch embedded initialWidth={size.width} onFirstRender={onNotchReady} />}
        <RealEdgeDock embedded menuBar={MENU_BAR} started={started} onCardOpen={onDockOpen} onFirstRender={onDockReady}
          poster={!dockReady && <img alt="" src={"assets/desktop-rail-" + lang + ".png"} onPointerDown={start} onError={start} />} />
        <div
          className="history-frame-shell"
          aria-hidden={!historyCard.open}
          style={{
            left: historyCard.x + "px",
            top: historyCard.y + "px",
            width: historyCard.width + "px",
            height: historyCard.height + "px",
            borderRadius: 14 * scale + "px",
            opacity: historyCard.presented ? 1 : 0,
            visibility: historyCard.hidden ? "hidden" : "visible",
            pointerEvents: historyCard.open ? "auto" : "none",
            transition: motionless ? "none" : "opacity " + fadeMs + "ms cubic-bezier(0.215, 0.61, 0.355, 1)"
          }}
        >
          {historyCard.token > 0 && <iframe
            ref={historyRef}
            className="history-frame"
            title={t("desktop.historyTitle", "Quota history")}
            src={"app/src/electron/renderer/limits/history." + historyLanguage.current + ".html"}
            width={frameLogicalWidth}
            height={frameLogicalHeight}
            style={{ transform: "scale(" + scale + ")" }}
          />}
        </div>
      </div>
      {retryVisible && <button type="button" className="btn btn-primary desktop-retry" onClick={() => window.location.reload()}>{t("desktop.retry")}</button>}
    </div>
  );
}
