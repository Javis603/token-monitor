import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { silhouetteMask } from "../sharedUi.jsx";
import Geometry from "../../../src/electron/edgeDock/geometry.js";
import Shapes from "../../../src/electron/renderer/edgeDock/shapes.js";
import { useSiteLang } from "../telemetryStore.js";

// The App's Edge Dock, live: the rail and its hover card are the App's own
// edgeDock/index.html pages in separate frames, as they are separate windows in
// the App. This component does what the main process does there
// (src/electron/edgeDock/controller.js): places the windows with the App's
// geometry, derives their silhouettes with the App's shapes, and turns the
// pointer into a focused cell.
var PAGE = "app/src/electron/renderer/edgeDock/index.html";
var M = Geometry.EDGE_DOCK_METRICS;
var STAGE_HEIGHT = 600;
var CLOSE_DELAY_MS = 260;

function railShape(rail, side, floatingProgress) {
  var options = { width: rail.width, height: rail.height, side: side, floatingProgress, shoulder: M.shoulder, radius: M.railRadius };
  return {
    key: "rail:" + floatingProgress + ":" + side + ":" + rail.width + "x" + rail.height,
    width: rail.width,
    height: rail.height,
    d: Shapes.toSvgPath(Shapes.railCommands(options)),
    outline: Shapes.toSvgPath(Shapes.railCommands(Object.assign({}, options, { open: true })))
  };
}

function bubbleShape(bounds, side) {
  var path = Shapes.toSvgPath(Shapes.bubbleCommands({
    width: bounds.width,
    height: bounds.height,
    side: side,
    tail: M.bubbleTail,
    tailY: bounds.tailY,
    neck: M.bubbleNeck,
    radius: M.bubbleRadius
  }));
  return {
    key: "bubble:" + side + ":" + bounds.width + "x" + bounds.height + ":" + bounds.tailY,
    width: bounds.width,
    height: bounds.height,
    d: path,
    outline: path,
    contentBounds: { y: 0, height: bounds.height },
    contentTarget: { y: 0, height: bounds.height }
  };
}

// The native rail morphs its shoulders and horizontal position together over
// 160 ms on attach/detach. Ordinary pointer motion updates the target directly.
function useRailMotion(x, floating) {
  var target = Number(floating);
  var painted = useRef({ x, progress: target });
  var destination = useRef(x);
  var lastMode = useRef(floating);
  var [frame, setFrame] = useState(null);
  useLayoutEffect(() => { destination.current = x; }, [x]);
  useLayoutEffect(() => {
    if (lastMode.current === floating) return;
    lastMode.current = floating;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setFrame(null);
      return;
    }
    var from = painted.current;
    var start = performance.now();
    var raf;
    function paint(now) {
      var t = Math.min(1, (now - start) / 160);
      var ease = 1 - (1 - t) ** 3;
      setFrame(t === 1 ? null : {
        x: Math.round(from.x + (destination.current - from.x) * ease),
        progress: from.progress + (target - from.progress) * ease
      });
      if (t < 1) raf = requestAnimationFrame(paint);
    }
    paint(start);
    return () => cancelAnimationFrame(raf);
  }, [floating, target]);
  useLayoutEffect(() => { painted.current = frame || { x, progress: target }; }, [frame, x, target]);
  return frame || { x, progress: target };
}

// `embedded` places the dock on a desktop the caller draws (LiveDesktop.jsx):
// no wallpaper or controls, and the work area is the caller's size below its
// menu bar.
export default function RealEdgeDock({ embedded = false, menuBar = 0, onCardOpen }) {
  var { t, lang } = useSiteLang();
  var stageRef = useRef(null);
  var railRef = useRef(null);
  var bubbleRef = useRef(null);
  var closeTimer = useRef(0);
  var [width, setWidth] = useState(960);
  var [stageHeight, setStageHeight] = useState(STAGE_HEIGHT);
  var [placement, setPlacement] = useState({
    side: embedded ? "left" : "right", offset: Geometry.EDGE_DOCK_DEFAULT_OFFSET, floatingX: null
  });
  var drag = useRef(null);
  var { side, floatingX } = placement;
  var floating = floatingX !== null;
  var [kinds, setKinds] = useState(null);
  var [cells, setCells] = useState([]);
  var [focus, setFocus] = useState(null);
  var [measured, setMeasured] = useState(null);
  var reveal = useRef(0);
  var activeCell = useRef(null);
  function selectCell(index) {
    if (activeCell.current === null && index !== null) reveal.current++;
    activeCell.current = index;
    if (index === null) setMeasured(null);
    setFocus(index);
  }
  var [ready, setReady] = useState({ rail: false, bubble: false });
  var [src] = useState(function () {
    var language = (typeof document !== "undefined" && document.documentElement.lang) || "en";
    return { rail: PAGE + "?surface=rail&lang=" + language, bubble: PAGE + "?surface=bubble&lang=" + language };
  });

  var workArea = { x: 0, y: menuBar, width: width, height: stageHeight - menuBar };
  var rail = Geometry.edgeDockRailBounds({ workArea: workArea, ...placement, cellKinds: kinds || undefined, cellCount: kinds ? kinds.length : 6, metrics: M });
  var railMotion = useRailMotion(rail.x, floating);
  // Keep the last placed card onscreen while the renderer measures the next one.
  var placedIndex = cells.findIndex(cell => cell.id === measured?.cellId);
  var bubble = focus !== null && placedIndex >= 0 ? Geometry.edgeDockBubbleBounds({ railBounds: rail, cellIndex: placedIndex, height: measured.height, workArea: workArea, side: side, metrics: M }) : null;

  useEffect(function trackWidth() {
    var el = stageRef.current;
    if (!el || typeof ResizeObserver !== "function") return undefined;
    var observer = new ResizeObserver(function () {
      setWidth(Math.max(360, Math.round(el.clientWidth)));
      if (embedded) setStageHeight(Math.max(420, Math.round(el.clientHeight)));
    });
    observer.observe(el);
    return function () { observer.disconnect(); };
  }, []);

  useEffect(() => { if (focus !== null) onCardOpen?.(); }, [focus, onCardOpen]);

  var post = useCallback(function (frame, layout) {
    if (frame && frame.contentWindow) frame.contentWindow.postMessage({ type: "tm-demo-layout", layout: layout }, window.location.origin);
  }, []);

  // Rail render: silhouette, cell layout and the focused cell.
  useEffect(function renderRail() {
    if (!ready.rail) return;
    post(railRef.current, {
      side: side,
      shape: railShape(rail, side, railMotion.progress),
      cellLayout: rail.cells,
      focusCellId: focus !== null && cells[focus] ? cells[focus].id : null,
      always: true,
      reveal: 1
    });
  }, [ready.rail, side, railMotion.progress, rail.height, rail.width, focus, cells, post]);

  // Card render: the focused cell, placed once the page has measured it.
  useEffect(function renderBubble() {
    if (!ready.bubble) return;
    var placed = bubble && measured && cells[focus] && measured.cellId === cells[focus].id ? measured : null;
    post(bubbleRef.current, {
      side: side,
      shape: bubble ? bubbleShape(bubble, side) : null,
      cellIndex: focus,
      placed: placed,
      reveal: reveal.current,
      cardWidth: M.bubbleWidth,
      maxCardHeight: stageHeight - menuBar - M.screenMargin * 2
    });
  }, [ready.bubble, side, focus, measured, reveal, bubble && bubble.height, bubble && bubble.tailY, post]);

  useEffect(function listen() {
    function cancelClose() { window.clearTimeout(closeTimer.current); }
    function scheduleClose() {
      cancelClose();
      closeTimer.current = window.setTimeout(function () { selectCell(null); }, CLOSE_DELAY_MS);
    }
    function followDrag(message) {
      var moving = drag.current;
      moving.dx = message.dx ?? moving.dx;
      moving.dy = message.dy ?? moving.dy;
      setPlacement(Geometry.edgeDockPlacementForDrop({
        workArea, cellKinds: kinds, cellCount: cells.length,
        grabOffsetX: moving.grabOffsetX, grabOffsetY: moving.grabOffsetY,
        pointer: { x: moving.originX + moving.grabOffsetX + moving.dx,
          y: moving.originY + moving.grabOffsetY + moving.dy }
      }));
    }
    function onMessage(event) {
      if (event.origin !== window.location.origin || !event.data || event.data.type !== "tm-demo-event") return;
      var fromRail = railRef.current && event.source === railRef.current.contentWindow;
      var fromBubble = bubbleRef.current && event.source === bubbleRef.current.contentWindow;
      if (!fromRail && !fromBubble) return;
      var message = event.data;
      if (message.event === "ready") {
        setReady(function (previous) { return Object.assign({}, previous, fromRail ? { rail: true } : { bubble: true }); });
      } else if (fromRail && message.event === "cells") {
        var nextKinds = message.cells.map(function (cell) { return cell.kind; });
        setKinds(function (previous) { return previous && previous.join() === nextKinds.join() ? previous : nextKinds; });
        setCells(function (previous) { return JSON.stringify(previous) === JSON.stringify(message.cells) ? previous : message.cells; });
      } else if (fromRail && message.event === "dragStart") {
        cancelClose();
        selectCell(null);
        drag.current = { start: placement, originX: railRef.current.parentElement.offsetLeft, originY: rail.y, dx: 0, dy: 0,
          grabOffsetX: message.grabOffsetX, grabOffsetY: message.grabOffsetY };
      } else if (fromRail && (message.event === "dragEnd" || message.event === "dragCancel")) {
        if (!drag.current) return;
        if (message.event === "dragEnd") followDrag(message);
        else setPlacement(drag.current.start);
        drag.current = null;
      } else if (fromRail && message.event === "pointer") {
        if (drag.current) {
          followDrag(message);
          return;
        }
        var index = Geometry.edgeDockCellAt({ x: railRef.current.offsetLeft + message.x, y: railRef.current.offsetTop + message.y }, Object.assign({}, rail, { x: railRef.current.offsetLeft, y: railRef.current.offsetTop }), (kinds || []).length, M);
        if (index === null) { scheduleClose(); return; }
        cancelClose();
        selectCell(index);
      } else if (fromBubble && message.event === "pointer") {
        cancelClose();
      } else if (message.event === "leave") {
        scheduleClose();
      } else if (fromRail && message.event === "click" && Number.isInteger(message.cellIndex)) {
        cancelClose();
        selectCell(message.cellIndex);
      } else if (fromBubble && message.event === "bubbleSize") {
        setMeasured({ cellId: message.cellId, height: Math.round(message.height) });
      } else if (fromBubble && message.event === "dismiss") {
        selectCell(null);
      }
    }
    window.addEventListener("message", onMessage);
    return function () { window.removeEventListener("message", onMessage); cancelClose(); };
  }, [rail.height, kinds, placement, width, stageHeight, menuBar, cells.length]);

  useEffect(function followLanguage() {
    [railRef.current, bubbleRef.current].forEach(function (frame) {
      if (frame && frame.contentWindow) frame.contentWindow.postMessage({ type: "token-monitor-demo-language", language: lang }, window.location.origin);
    });
  }, [lang, ready.rail, ready.bubble]);

  var railOutline = railShape(rail, side, railMotion.progress);
  var bubbleOutline = bubble && bubbleShape(bubble, side);
  var railBox = { left: railMotion.x, top: rail.y, width: rail.width, height: rail.height };
  var bubbleBox = bubble && { left: bubble.x, top: bubble.y, width: bubble.width, height: bubble.height };
  var frames = (
    <>
      <div
        className="dock-frame-shell dock-material dock-frame-shell--rail"
        style={{ ...railBox, ...silhouetteMask(railOutline), clipPath: "path('" + railOutline.d + "')" }}
      >
        <iframe
          ref={railRef}
          className="dock-frame"
          title={t("edgeDock.railTitle", "Token Monitor Edge Dock")}
          src={src.rail}
        />
      </div>
      <div
        className={"dock-frame-shell dock-material dock-frame-shell--bubble" + (bubble ? " is-open" : "")}
        style={bubble
          ? { ...bubbleBox, ...silhouetteMask(bubbleOutline), clipPath: "path('" + bubbleOutline.d + "')" }
          : { left: (side === "right" ? rail.x - M.bubbleGap - M.bubbleWidth - M.bubbleTail : rail.x + rail.width + M.bubbleGap) + "px", top: rail.y + "px", width: M.bubbleWidth + M.bubbleTail + "px", height: "220px" }}
      >
        <iframe
          ref={bubbleRef}
          className="dock-frame"
          title={t("edgeDock.cardTitle", "Edge Dock card")}
          src={src.bubble}
          tabIndex={bubble ? 0 : -1}
        />
      </div>
    </>
  );

  if (embedded) return <div className="desktop-layer" ref={stageRef}>{frames}</div>;

  return (
    <div className="dock-showcase">
      <div className="dock-controls" role="group" aria-label={t("edgeDock.ctrl.edge", "Screen edge")}>
        <span className="dock-controls-label">{t("edgeDock.ctrl.edge", "Screen edge")}</span>
        <div className="pill-switch">
          {["left", "right"].map(function (value) {
            return (
              <button key={value} type="button" className={!floating && side === value ? "is-active" : ""} aria-pressed={!floating && side === value} onClick={function () { setPlacement({ ...placement, side: value, floatingX: null }); selectCell(null); }}>
                {value === "left" ? t("edgeDock.ctrl.left", "Left") : t("edgeDock.ctrl.right", "Right")}
              </button>
            );
          })}
        </div>
        <span className="dock-controls-hint">{t("edgeDock.hint", "Hover a ring to open its card.")}</span>
      </div>
      <div className="dock-stage" ref={stageRef} style={{ height: STAGE_HEIGHT + "px" }}>
        <div className="dock-wallpaper" aria-hidden="true" />
        {frames}
      </div>
    </div>
  );
}
