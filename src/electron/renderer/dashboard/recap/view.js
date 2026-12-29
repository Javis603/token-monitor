// @ts-check
'use strict';

// The recap tab: one stage, one caption, one bar. The canvas carries the
// picture; every word and figure is real text in the page.
(function exposeRecapView(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const api = factory(isNode ? {
    model: require('./model'), formations: require('./formations'), stage: require('./stage'), story: require('./story'), card: require('./card')
  } : {
    model: win?.TokenMonitorRecapModel, formations: win?.TokenMonitorRecapFormations, stage: win?.TokenMonitorRecapStage,
    story: win?.TokenMonitorRecapStory, card: win?.TokenMonitorRecapCard
  });
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapView = api;
})(typeof window !== 'undefined' ? window : null, /** @param {any} parts */ function createRecapViewApi({ model, formations, stage: stageApi, story, card }) {
  const { DIAL, DISC, beatsOf, clamp } = formations;
  // Seconds a chapter holds during playback, after its last beat begins.
  const HOLD = { open: 5, year: 6.5, agent: 8, tools: 8, models: 8.5, clock: 6.5, peak: 9, projects: 7.5, output: 7, value: 7 };
  // Tighter pacing for video export so the full story lands as a punchy reel.
  const EXPORT_HOLD = { open: 3.6, year: 4.0, agent: 4.0, tools: 4.2, models: 4.6, clock: 4.0, peak: 4.4, projects: 4.0, output: 3.8, value: 4.0, finale: 3.8 };
  const EXPORT_OUTPUT_ASK = 2.4;
  const ASK_SECONDS = { clock: 7, output: 3.6 };
  const VIDEO_MIME_CANDIDATES = [
    'video/mp4;codecs=avc1.640028',
    'video/mp4;codecs=avc1.4d002a',
    'video/mp4;codecs=avc1.42E01E',
    'video/mp4;codecs=avc1',
    'video/mp4;codecs=vp9',
    'video/mp4',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm'
  ];
  const NAMED = new Set(['peak', 'projects']);
  const RATIOS = ['4:5', '1:1', '16:9'];
  // Leader lines scale from this length. A one-pixel base would snap to whole
  // device pixels and miss its end on a fractionally scaled display.
  const LINE_PX = 100;
  // The disc's figures are laid out for this radius and scaled to the real one.
  // A font size that followed the camera would build new fonts on every frame.
  const CORE_PX = 200;
  // Longest particle flight during the opening assembly (delay + flight).
  const OPEN_SETTLE_SECONDS = 3.1;
  const SVG = 'http://www.w3.org/2000/svg';
  const ICONS = {
    prev: ['M10 3.5 5.5 8l4.5 4.5'], next: ['M6 3.5 10.5 8 6 12.5'], play: ['M5.5 3.8v8.4L12 8z'], pause: ['M6 4v8', 'M10 4v8'], replay: ['M12.5 8a4.5 4.5 0 1 1-1.6-3.4', 'M11.2 2.2v2.6H8.6'], check: ['M3.4 8.4l3 3 6.2-6.6'],
    copy: ['M5.5 6.5A1.2 1.2 0 0 1 6.7 5.3h5.6a1.2 1.2 0 0 1 1.2 1.2v5.6a1.2 1.2 0 0 1-1.2 1.2H6.7a1.2 1.2 0 0 1-1.2-1.2z', 'M10.5 5.3V3.9A1.2 1.2 0 0 0 9.3 2.7H3.7A1.2 1.2 0 0 0 2.5 3.9v5.6a1.2 1.2 0 0 0 1.2 1.2h1.8'],
    video: ['M2.2 5a1.5 1.5 0 0 1 1.5-1.5h5.8A1.5 1.5 0 0 1 11 5v6a1.5 1.5 0 0 1-1.5 1.5H3.7A1.5 1.5 0 0 1 2.2 11z', 'M11 6.8 14 5.1v5.8L11 9.2'],
    stop: ['M4.8 4.8h6.4v6.4H4.8z']
  };

  const FORMATION_WORKER_URL = (() => {
    const src = typeof document !== 'undefined' ? /** @type {HTMLScriptElement | null} */ (document.currentScript)?.src : '';
    if (src) {
      try { return new URL('formationWorker.js', src).href; } catch {}
    }
    return 'recap/formationWorker.js';
  })();

  /** Lists all supported video container/codec candidates in preference order. @param {(type: string) => boolean} isSupported @param {string} [preferred] */
  function listVideoMimeTypes(isSupported, preferred = '') {
    /** @type {string[]} */
    const out = [];
    const raw = preferred ? [preferred, ...VIDEO_MIME_CANDIDATES] : VIDEO_MIME_CANDIDATES;
    for (const mimeType of raw) {
      if (!mimeType || out.includes(mimeType)) continue;
      try {
        if (isSupported(mimeType)) out.push(mimeType);
      } catch {}
    }
    return out;
  }

  /** Picks the best supported video container/codec, preferring H.264 MP4. @param {(type: string) => boolean} isSupported */
  function pickVideoMimeType(isSupported) {
    const first = listVideoMimeTypes(isSupported)[0] || '';
    return { mimeType: first, ext: first.startsWith('video/webm') ? 'webm' : 'mp4' };
  }

  /** Strips cost figures and subscription-return chapter when the user hides cost. @param {any} snap @param {boolean} showCost */
  function prepareVideoSnapshot(snap, showCost) {
    if (!snap || showCost) return snap;
    const chapters = Array.isArray(snap.chapterIds) ? snap.chapterIds.filter((/** @type {string} */ id) => id !== 'value') : [];
    return { ...snap, cost: null, value: null, chapterIds: chapters.length ? chapters : snap.chapterIds };
  }

  /** @param {string} tag @param {string} [className] @param {string} [text] */
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  /** @param {string} name */
  function icon(name) {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'recap-icon');
    for (const d of /** @type {any} */ (ICONS)[name]) {
      const path = document.createElementNS(SVG, 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
    return svg;
  }
  /** @param {string} value @returns {number[]} */
  function rgbOf(value) {
    const parts = String(value).match(/[\d.]+/g) || [];
    const scale = String(value).startsWith('color(') ? 1 : 255;
    return [0, 1, 2].map((i) => clamp(Number(parts[i] || 0) / scale));
  }
  /** @param {string} hex */
  function hexRgb(hex) {
    const h = String(hex || '').replace('#', '');
    const full = h.length === 3 ? [...h].map((c) => c + c).join('') : h.padEnd(6, '0');
    return [0, 2, 4].map((i) => (parseInt(full.slice(i, i + 2), 16) || 0) / 255);
  }
  /** @param {number[]} c */
  const luma = (c) => c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;

  /**
   * A brand colour that still reads on this surface: near-black marks turn to
   * ink on a dark one, near-white marks do on a light one.
   * @param {number[]} rgb @param {boolean} light @param {number[]} ink
   */
  function legible(rgb, light, ink) {
    const l = luma(rgb);
    const flat = Math.max(...rgb) - Math.min(...rgb) < 0.08;
    if (flat) return light ? (l > 0.55 ? ink : rgb) : (l < 0.5 ? ink : rgb);
    if (light && l > 0.42) return rgb.map((v) => v * (0.42 / l));
    if (!light && l < 0.3) { const k = (0.3 - l) / (1 - l); return rgb.map((v) => v + (1 - v) * k); }
    return rgb;
  }

  /** How much there is to tell, cheaply. @param {any} props @returns {number[]} */
  function weigh({ history, sessionWeight, values }) {
    /** @param {any[]} rows @param {(row: any) => unknown} pick */
    const sum = (rows, pick) => (rows || []).reduce((acc, row) => acc + (Number(pick(row)) || 0), 0);
    return [
      sum(history?.daily, (row) => row.tokens) + sum(history?.dailyTotals, (row) => row.tokens), sum(history?.daily, (row) => row.cost) + sum(history?.dailyTotals, (row) => row.cost), history?.deviceHistories?.length || 0,
      ...(sessionWeight || [0, 0]), sum(Object.values(values || {}), (row) => row?.multiple)
    ];
  }

  /**
   * Usage arrives every few seconds. A story on screen keeps its figures until
   * they would read differently.
   * @param {number[]} next @param {number[]} last
   */
  function outgrown(next, last) {
    return next.some((v, i) => Math.abs(v - last[i]) > 0.05 * Math.max(v, last[i]));
  }

  /** @param {Map<string, number>} a @param {Map<string, number>} b */
  function sameMap(a, b) {
    if (a.size !== b.size) return false;
    for (const [key, value] of a) if (b.get(key) !== value) return false;
    return true;
  }

  /** True when two snapshots deal the exact same particle field. @param {any} a @param {any} b */
  function sameField(a, b) {
    if (!a?.hasData || !b?.hasData) return false;
    if (a.rangeId !== b.rangeId || a.isYear !== b.isYear || a.startDate !== b.startDate || a.endDate !== b.endDate || a.totalTokens !== b.totalTokens || a.days.length !== b.days.length) return false;
    for (let i = 0; i < a.days.length; i += 1) {
      const x = a.days[i];
      const y = b.days[i];
      if (x.date !== y.date || x.tokens !== y.tokens || x.read !== y.read || x.write !== y.write || x.output !== y.output || x.unclassified !== y.unclassified || !sameMap(x.clients, y.clients) || !sameMap(x.models, y.models)) return false;
    }
    return true;
  }

  /** Points inside big type, denser along its outline. @param {string} text @param {string} font */
  function glyphPoints(text, font) {
    const w = 900;
    const h = 400;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return new Float32Array(0);
    ctx.font = `700 330px ${font}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    const box = ctx.measureText(text);
    const scale = Math.min(1, (w - 20) / box.width);
    ctx.setTransform(scale, 0, 0, scale, w / 2, h / 2 + (box.actualBoundingBoxAscent * scale) / 2);
    ctx.fillText(text, 0, 0);
    const alpha = ctx.getImageData(0, 0, w, h).data;
    /** @type {number[]} */
    const fill = [];
    /** @type {number[]} */
    const edge = [];
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = (y * w + x) * 4 + 3;
        if (alpha[i] <= 127) continue;
        const rim = x < 2 || x >= w - 2 || y < 2 || y >= h - 2
          || alpha[i - 8] <= 127 || alpha[i + 8] <= 127 || alpha[i - 8 * w] <= 127 || alpha[i + 8 * w] <= 127;
        (rim ? edge : fill).push((x / w - 0.5) * 2.5, (0.5 - y / h) * 2.5 * (h / w));
      }
    }
    const copies = edge.length ? Math.max(1, Math.round((fill.length * 0.5) / edge.length)) : 0;
    const out = new Float32Array(fill.length + edge.length * copies);
    out.set(fill);
    for (let i = 0; i < copies; i += 1) out.set(edge, fill.length + i * edge.length);
    return out;
  }

  /** @param {any} snap @param {number} index @param {number} beat @param {Set<string>} seen @param {boolean} still */
  function nextBeat(snap, index, beat, seen, still) {
    const current = snap.chapterIds[index];
    if (beat + 1 < beatsOf(current, snap).length) return { id: current, beat: beat + 1, revealed: seen.has(current) };
    if ((current === 'clock' || current === 'output') && !seen.has(current)) return { id: current, beat, revealed: true };
    const id = snap.chapterIds[index + 1];
    if (!id) return null;
    return { id, beat: still ? beatsOf(id, snap).length - 1 : 0, revealed: id === 'output' ? still : seen.has(id) };
  }

  // Loading worker scripts can overlap the press and the Dashboard render.
  // No usage is sent until the tab opens. A cancelled press expires on its own.
  /** @type {Worker | null} */
  let primed = null;
  function prime() {
    if (primed || typeof Worker === 'undefined') return;
    try {
      const candidate = new Worker(FORMATION_WORKER_URL);
      primed = candidate;
      const release = () => {
        if (primed !== candidate) return;
        primed = null;
        candidate.terminate();
      };
      candidate.onerror = release;
      setTimeout(release, 3000);
    } catch { /* The ordinary opening also works without a worker. */ }
  }

  // Once the opening arrives, always keep one picture ahead. A missed
  // prediction or a failed worker still takes the synchronous path.
  /** @param {(layout: any) => void} [preload] */
  function createLookahead(preload) {
    /** @type {Worker | null} */
    let worker = null;
    /** @type {any} */
    let slot = null;
    let serial = 0;
    let idle = 0;
    let failed = false;

    function discard() {
      slot?.layout?.picture?.close();
      slot = null;
      if (idle) cancelIdleCallback(idle);
      idle = 0;
    }

    function clear() {
      discard();
      worker?.terminate();
      worker = null;
    }

    function fail() {
      const resume = slot?.start;
      failed = true;
      clear();
      resume?.();
    }

    function connect() {
      const current = primed || new Worker(FORMATION_WORKER_URL);
      primed = null;
      worker = current;
      current.onerror = current.onmessageerror = () => { if (worker === current) fail(); };
      current.onmessage = ({ data }) => {
        if (slot?.ticket !== data.ticket) { data.layout.picture?.close(); return; }
        if (slot.start) {
          const { start } = slot;
          slot = null;
          start(data.field, data.layout);
        } else {
          slot.layout = data.layout;
          if (!data.layout.picture && preload) {
            idle = requestIdleCallback(() => {
              idle = 0;
              preload(data.layout);
            });
          }
        }
      };
      return current;
    }

    return {
      clear,
      get opening() { return Boolean(slot?.start); },
      /** Deal while the page measures its font and samples the glyph.
       * @param {any} snap */
      deal(snap) {
        if (failed || typeof Worker === 'undefined') return;
        try { connect().postMessage({ snap }); } catch { fail(); }
      },
      /** @param {any} options @param {(field?: any, layout?: any) => void} start */
      open(options, start) {
        if (!worker) { start(); return; }
        const ticket = ++serial;
        slot = { ticket, start };
        try { worker.postMessage({ ticket, id: 'open', beat: 0, options }); } catch { fail(); }
      },
      /** @param {any} field @param {any} snap @param {{id: string, beat: number} | {preview: HTMLCanvasElement}} target @param {() => any} readOptions */
      prepare(field, snap, target, readOptions) {
        if (failed || typeof Worker === 'undefined') return;
        if (slot && slot.field !== field) clear();
        discard();
        const ticket = ++serial;
        const make = 'preview' in target ? target.preview : beatsOf(target.id, snap)[target.beat];
        const job = 'preview' in target ? { preview: true } : { id: target.id, beat: target.beat };
        slot = { field, make, ticket };
        idle = requestIdleCallback(() => {
          idle = 0;
          try {
            if (!worker) connect().postMessage({ field, snap });
            slot.options = readOptions();
            worker?.postMessage({ ticket, ...job, options: slot.options });
          } catch { fail(); }
        }, { timeout: 300 });
      },
      /** @param {any} field @param {any} make @param {any} options */
      take(field, make, options) {
        const match = slot?.layout && slot.field === field && slot.make === make
          && Object.keys(options).every((key) => slot.options[key] === options[key]);
        return match ? slot.layout : null;
      }
    };
  }

  /** @param {any} deps */
  function createRecapController(deps) {
    const { container, t, reduceMotion, record } = deps;
    /** @type {any} */
    const st = {
      snap: null, field: null, fmt: null, key: '', rangeId: '', index: 0, beat: 0, seen: new Set(), guess: null, hideNames: Boolean(record?.hideNames), playing: false, fromStart: false,
      dwell: 0, wait: 0, light: false, palette: null, glyph: null, shape: null, told: null, ratio: '4:5', ratioPicked: false, cardLight: null, cardCost: true, active: false, last: null, lastTime: 0, still: reduceMotion(),
      videoExporting: false, videoProgress: 0, videoDone: false, videoError: '', recordMaxProgress: 0
    };
    /** @type {any} */
    const ui = {};

    // ---- shell
    const canvas = /** @type {HTMLCanvasElement} */ (el('canvas', 'recap-canvas'));
    canvas.setAttribute('aria-hidden', 'true');
    ui.marks = el('div', 'recap-marks');
    ui.marks.setAttribute('role', 'list');
    ui.core = el('div', 'recap-core');
    ui.core.style.setProperty('--r', `${CORE_PX}px`);
    ui.hand = el('div', 'recap-hand');
    ui.caption = el('div', 'recap-caption');
    ui.bar = el('div', 'recap-bar');
    ui.empty = el('div', 'recap-empty is-off');
    ui.probe = el('i', 'recap-probe');
    ui.pen = /** @type {HTMLCanvasElement} */ (el('canvas')).getContext('2d');
    ui.root = el('div', record ? 'dash-recap-shell is-recording' : 'dash-recap-shell');
    if (record) {
      ui.brand = el('div', 'recap-brand');
      ui.brand.setAttribute('aria-hidden', 'true');
      ui.brand.append(el('span', 'recap-brand-mark', 'Σ'), el('span', 'recap-brand-name', 'Token Monitor'));
      ui.root.append(canvas, ui.marks, ui.core, ui.hand, ui.caption, ui.brand, ui.empty, ui.probe);
    } else {
      ui.root.append(canvas, ui.marks, ui.core, ui.hand, ui.caption, ui.bar, ui.empty, ui.probe);
    }
    container.replaceChildren(ui.root);
    // Playback counts its seconds in frames, so a picture at rest keeps drawing for it.
    const stage = stageApi.createStage({
      canvas,
      reduceMotion,
      onFrame,
      onDrawn,
      busy: () => st.playing,
      fixedQuality: Boolean(record),
      edgePadding: record ? [16, 16] : undefined
    });

    const chapter = () => st.snap?.chapterIds[st.index] || 'open';
    const beats = () => beatsOf(chapter(), st.snap);
    const revealed = () => st.seen.has(chapter());

    function readPalette() {
      const style = getComputedStyle(ui.probe);
      const ink = rgbOf(style.color);
      // Dark text means a light surface, whatever theme or system scheme chose it.
      st.light = luma(ink) < 0.5;
      const accent = rgbOf(style.backgroundColor);
      st.palette = {
        ink, accent,
        tools: st.snap.tools.map((/** @type {any} */ tool) => legible(hexRgb(deps.vendorColor(tool.id)), st.light, ink))
      };
      stage.setLook({ light: st.light, ink });
    }

    /** The room this chapter's longest label takes, in the language and money it is written in. @param {string} id */
    function gutter(id) {
      if (id !== 'tools' && id !== 'value') return 0;
      const { labels } = story.tell(id, { t, fmt: st.fmt, snap: st.snap, field: st.field, revealed: true, guess: null, names });
      const style = getComputedStyle(ui.root);
      ui.pen.font = `600 ${13 * (parseFloat(style.getPropertyValue('--ui-text-scale')) || 1)}px ${style.fontFamily}`;
      return 44 + Math.max(0, .../** @type {any[]} */ (Object.values(labels)).map((label) => ui.pen.measureText(`${label.name} ${label.value} ${label.cost || ''}`).width));
    }

    /** @param {string} id @param {boolean} shown */
    function env(id, shown) {
      const { width, height } = stage.size;
      return { palette: st.palette, width, height, gutter: gutter(id), aspect: width / Math.max(1, height), revealed: shown, still: false };
    }

    const ahead = createLookahead(stage.preload);

    function prepareNext() {
      if (!st.active || !st.shape || !st.snap?.hasData) return;
      const next = nextBeat(st.snap, st.index, st.beat, st.seen, reduceMotion());
      if (!next) return;
      ahead.prepare(st.field, st.snap, next, () => env(next.id, next.revealed));
    }

    // ---- moving through the story
    /** `hold` redraws what is already on; `keepBeat` stays on this beat; `onward` moves on through the story. @param {{ hold?: boolean, keepBeat?: boolean, onward?: boolean, opening?: any }} [o] */
    function show(o = {}) {
      if (!st.snap?.hasData || !stage.size.width) return;
      if (!o.keepBeat && !o.hold) st.beat = reduceMotion() ? beats().length - 1 : 0;
      if (reduceMotion() && chapter() === 'output') st.seen.add('output');
      const make = beats()[Math.min(st.beat, beats().length - 1)];
      const options = env(chapter(), revealed());
      // Only the opening camera depends on window size. It can change
      // while the worker is dealing the particles.
      const ready = o.opening ? { ...o.opening, aspect: options.aspect } : ahead.take(st.field, make, options);
      st.shape = ready ? make.animate(ready) : make(st.field, { ...options, snap: st.snap, glyph: st.glyph });
      // The eclipse moves aside before its words come in.
      const aside = chapter() === 'finale' && o.keepBeat && !o.hold && !reduceMotion() ? 1.1 : 0;
      const wait = stage.show(st.shape, o.hold, o.onward) || aside;
      ui.root.classList.toggle('is-held', Boolean(o.hold));
      // The words come in with their picture.
      if (!o.hold) { st.wait = wait; st.dwell = -wait; ui.root.style.setProperty('--wait', `${wait}s`); }
      tell();
      drawBar();
      prepareNext();
    }

    /** @param {number} index */
    function go(index) {
      const next = clamp(index, 0, st.snap.chapterIds.length - 1);
      if (next === st.index) return;
      const onward = next > st.index;
      st.index = next;
      // Playback ends where the story does, unless recording the finale hold too.
      if (next === st.snap.chapterIds.length - 1 && !record) st.playing = false;
      if (chapter() === 'output') st.seen.delete('output');
      if (record && chapter() === 'clock') st.seen.add('clock');
      show({ onward });
    }

    function reveal() {
      if (revealed()) return;
      st.seen.add(chapter());
      show({ keepBeat: true });
    }

    /** One step on: finish what this chapter is doing before leaving it. */
    function advance() {
      if (chapter() === 'clock' && !revealed()) reveal();
      else if (st.beat < beats().length - 1) { st.beat = beats().length - 1; show({ keepBeat: true }); }
      else go(st.index + 1);
    }

    /** @param {boolean} on */
    function play(on) {
      if (on && st.index === st.snap.chapterIds.length - 1) { st.index = 0; st.seen.clear(); st.guess = null; show(); }
      st.playing = on;
      st.dwell = 0;
      stage.wake();
      keepTime();
      drawBar();
    }

    /** Without motion no frames arrive to count playback's seconds. */
    function keepTime() {
      clearInterval(ui.ticker);
      if (!st.playing || !st.still) return;
      ui.ticker = setInterval(() => {
        if (!st.playing) clearInterval(ui.ticker);
        else if (st.active && !document.hidden) clockwork(0.25);
      }, 250);
    }

    /** @param {number} dt */
    function clockwork(dt) {
      const id = chapter();
      st.dwell += dt;
      const lastBeat = st.beat >= beats().length - 1;
      const hold = record ? (/** @type {any} */ (EXPORT_HOLD)[id] ?? 4) : /** @type {any} */ (HOLD)[id];
      if (record?.onProgress && st.snap?.chapterIds?.length) {
        const total = st.snap.chapterIds.length;
        const beatCount = Math.max(1, beats().length);
        const beatShare = lastBeat
          ? clamp(st.dwell / Math.max(0.5, hold))
          : clamp((stage.time - (st.last?.late || 0)) / Math.max(0.5, st.shape?.seconds || 5));
        const p = Math.min(0.99, Math.max(0, (st.index + (st.beat + beatShare) / beatCount) / total));
        st.recordMaxProgress = Math.max(st.recordMaxProgress, p);
        record.onProgress(st.recordMaxProgress);
      }
      if (!lastBeat) {
        if (stage.time - (st.last?.late || 0) >= (st.shape.seconds || 5)) { st.beat += 1; show({ keepBeat: true }); }
        return;
      }
      const askOutput = record ? EXPORT_OUTPUT_ASK : ASK_SECONDS.output;
      if (id === 'output' && !revealed() && st.dwell > askOutput) { reveal(); return; }
      if (!st.playing) return;
      if (id === 'clock' && !revealed()) { if (st.dwell > ASK_SECONDS.clock) reveal(); return; }
      if (st.dwell > hold) {
        if (st.index === st.snap.chapterIds.length - 1) {
          if (record) {
            st.playing = false;
            record.onProgress?.(1);
            record.onComplete?.();
          }
          return;
        }
        go(st.index + 1);
      }
    }

    // ---- words
    const names = {
      /** @param {string} name @param {number} i */
      project: (name, i) => (st.hideNames ? t('dashboard.recap.maskedProject', { letter: String.fromCharCode(65 + i) }) : name),
      /** @param {string} title @param {number} i */
      session: (title, i) => (st.hideNames ? t('dashboard.recap.maskedSession', { letter: String.fromCharCode(65 + i) }) : title || t('dashboard.recap.untitledSession')),
      /** @param {string} name */
      device: (name) => (st.hideNames ? t('dashboard.recap.maskedDevice', { letter: 'A' }) : name)
    };

    /** @param {string} label @param {() => void} act @param {string} [className] */
    function button(label, act, className = '') {
      const node = /** @type {HTMLButtonElement} */ (el('button', `recap-button ${className}`, label));
      node.type = 'button';
      node.addEventListener('click', act);
      return node;
    }

    function tell() {
      const id = chapter();
      const early = st.beat < beats().length - 1;
      const live = id === 'year' && early;
      // The story ends on its picture; the words come after it.
      const alone = id === 'finale' && early;
      const told = story.tell(id, { t, fmt: st.fmt, snap: st.snap, field: st.field, revealed: revealed(), guess: st.guess, names });
      st.told = told;
      ui.root.dataset.chapter = id;
      ui.root.classList.toggle('is-live', live);
      // The count starts as its final figure, so the room kept clear for it is wide enough.
      const title = el('h2', 'recap-title', live ? st.fmt.int(st.snap.totalTokens) : told.headline);
      // Money sits under the figure it belongs to, never level with it.
      const cost = told.cost ? el('p', 'recap-cost', live ? st.fmt.moneyInFull(st.snap.cost.total, st.snap.cost.total) : told.cost) : null;
      const note = el('p', 'recap-note');
      if (live) note.textContent = ' ';
      else note.append(...told.notes.map((/** @type {string} */ line) => el('span', '', line)));
      ui.liveTitle = live ? title : null;
      ui.liveCost = live ? cost : null;
      ui.liveNote = live ? note : null;
      const copy = cost ? [title, cost, note] : [title, note];
      if (told.list && !live) copy.push(listOf(told.list));
      if (!record && id === 'open') copy.push(actions(button(t('dashboard.recap.start'), () => { play(true); go(1); }, 'is-primary')));
      if (!record && id === 'clock' && !revealed()) copy.push(actions(button(t('dashboard.recap.clock.reveal'), reveal, 'is-primary')));
      if (id === 'finale' && !alone) copy.push(...(told.axes.length ? [axesOf(told.axes)] : []), ...(record ? [] : [cardControls()]));
      ui.caption.replaceChildren(...(alone ? [] : copy));
      // The running figure would otherwise be read out on every frame.
      ui.caption.setAttribute('aria-live', live ? 'off' : 'polite');
      buildCore();
      buildMarks(live ? {} : told.labels);
      measureCopy();
    }

    // The caption box is wider than its lines; only the lines need quiet.
    function measureCopy() {
      let box = null;
      const range = document.createRange();
      for (const node of ui.caption.children) {
        range.selectNodeContents(node);
        const r = range.getBoundingClientRect();
        if (!r.width) continue;
        box = box ? { left: Math.min(box.left, r.left), top: Math.min(box.top, r.top), right: Math.max(box.right, r.right), bottom: Math.max(box.bottom, r.bottom) } : { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      }
      st.copyBox = box;
      stage.setQuiet(box);
    }

    /** @param {...HTMLElement} nodes */
    function actions(...nodes) {
      const row = el('div', 'recap-actions');
      row.append(...nodes);
      return row;
    }

    /** @param {any} list */
    function listOf(list) {
      const box = el('div', 'recap-list');
      box.append(el('h3', '', list.title));
      const ol = el('ol');
      for (const row of list.rows) {
        const li = el('li');
        const mark = el('span', `row-icon ${deps.clientIcon(row.client)}`);
        mark.setAttribute('aria-hidden', 'true');
        const name = el('span', 'recap-list-name', row.name);
        li.append(mark, name, el('span', 'recap-list-value', row.value));
        if (row.cost) li.append(el('span', 'recap-list-value', row.cost));
        ol.append(li);
      }
      box.append(ol);
      return box;
    }

    /** @param {any[]} axes */
    function axesOf(axes) {
      const box = el('dl', 'recap-axes');
      for (const axis of axes) {
        const row = el('div', 'recap-axis');
        const term = el('dt');
        term.append(el('span', axis.leansFirst ? 'is-on' : '', axis.first), el('span', axis.leansFirst ? '' : 'is-on', axis.second));
        const line = el('i', 'recap-axis-line');
        const dot = el('b');
        dot.style.left = `${(axis.position * 100).toFixed(1)}%`;
        line.append(dot);
        row.append(term, line, el('dd', '', axis.basis));
        box.append(row);
      }
      return box;
    }

    // ---- marks: words pinned to places in the picture
    /** @param {any} labels */
    function buildMarks(labels) {
      ui.marks.replaceChildren();
      st.pins = [];
      for (const anchor of st.shape.anchors || []) {
        const label = labels[anchor.id];
        if (!label) continue;
        const node = el('div', `recap-mark${label.strong ? ' is-strong' : ''}`);
        node.setAttribute('role', 'listitem');
        node.dataset.side = anchor.side;
        const text = el('div', 'recap-mark-text');
        if (label.name) text.append(el('span', 'recap-mark-name', label.name));
        text.append(el('span', 'recap-mark-value', label.value));
        if (label.cost) text.append(el('span', 'recap-mark-value', label.cost));
        const line = el('i', 'recap-mark-line');
        node.append(line, text);
        ui.marks.append(node);
        if (label.tool !== undefined) text.style.setProperty('--mark', `rgb(${st.palette.tools[label.tool].map((/** @type {number} */ v) => Math.round(v * 255)).join(' ')})`);
        text.classList.toggle('has-dot', label.tool !== undefined);
        st.pins.push({ node, text, line, at: anchor.at, to: anchor.to, side: anchor.side, main: Boolean(label.strong) && !st.pins.some((/** @type {any} */ p) => p.main), after: anchor.after || 0, rise: 0 });
      }
      for (const tick of st.shape.ticks || []) {
        const node = el('span', 'recap-tick', tick.month ? st.fmt.shortMonth(tick.month) : tick.day ? st.fmt.day(tick.day) : String(tick.hour).padStart(2, '0'));
        node.setAttribute('aria-hidden', 'true');
        ui.marks.append(node);
        st.pins.push({ node, tick: true, at: tick.at, after: tick.after || 0 });
      }
      // Finish inserting every label before measuring any of them.
      for (const pin of st.pins) {
        const label = pin.text || pin.node;
        pin.w = label.offsetWidth;
        pin.h = label.offsetHeight;
      }
      ui.day = null;
    }

    /** Moves the marks with the camera; returns where their words landed. @param {any} view */
    function placeMarks(view) {
      /** @type {any[]} */
      const placed = [];
      const pins = st.pins || [];
      const copy = st.copyBox;
      // Until the camera arrives a tick can still slide under the words, faster than it fades.
      const room = view.t < 2.5 ? 90 : 14;
      for (const pin of pins) {
        const p = view.project(pin.at);
        pin.x = p.x;
        pin.y = p.y;
        pin.on = view.t - view.late > pin.after && p.depth > 0.1
          && !(pin.tick && copy && p.x > copy.left - room && p.x < copy.right + room && p.y > copy.top - room && p.y < copy.bottom + room);
        if (pin.to) pin.seat = view.project(pin.to);
      }
      const top = view.top;
      /** @param {any} q @param {number} x @param {number} y @param {any} pin @param {number} slack */
      const meets = (q, x, y, pin, slack) => x < q.x + q.w + 12 && x + pin.w + 12 > q.x && y < q.y + q.h + 5 + slack && y + pin.h + 5 + slack > q.y;
      /** @param {any} pin */
      const drop = (pin) => { pin.crowded = view.t > 3; pin.on = false; pin.node.classList.remove('is-on'); };
      /**
       * Where a label fits beside its anchor, stacking away from it, or null.
       * @param {any} pin @param {string} side @param {number} x @param {number} y
       */
      const seatFor = (pin, side, x, y) => {
        // One that had no room once the camera arrived comes back only when there is plenty.
        const slack = pin.crowded ? 14 : 0;
        const down = side === 'bottom';
        for (let pass = 0; pass < 9; pass += 1) {
          if (y < top + slack) return null;
          if (copy && x < copy.right + 12 && x + pin.w + 12 > copy.left && y < copy.bottom && y + pin.h + 8 + slack > copy.top) return null;
          const hit = placed.find((q) => meets(q, x, y, pin, slack));
          if (!hit) return y;
          y = down ? hit.y + hit.h + 6 + slack : hit.y - pin.h - 6 - slack;
        }
        return null;
      };
      // Lowest anchors settle first, so a crowd stacks upward.
      const order = pins.filter((/** @type {any} */ pin) => !pin.tick).sort((/** @type {any} */ a, /** @type {any} */ b) => b.y - a.y);
      for (const pin of order) {
        const { w, h } = pin;
        const seat = pin.seat || { x: pin.x + 34, y: pin.y };
        const x = clamp(pin.side === 'right' ? seat.x : pin.x - w / 2, 10, view.width - w - 10);
        const away = 20;
        /** A leader line from one point to another. @param {number} x0 @param {number} y0 @param {number} dx @param {number} dy */
        const lead = (x0, y0, dx, dy) => { pin.line.style.transform = `translate(${x0.toFixed(1)}px, ${y0.toFixed(1)}px) rotate(${Math.atan2(dy, dx).toFixed(4)}rad) scale(${(Math.hypot(dx, dy) / LINE_PX).toFixed(4)}, 1)`; };
        const above = pin.y - away - h;
        let side = pin.side;
        let found = seatFor(pin, side, x, side === 'bottom' ? pin.y + away : side === 'top' ? above : seat.y - h / 2);
        if (found === null && side === 'bottom') { side = 'top'; found = seatFor(pin, side, x, above); }
        if (found === null && !pin.main) { drop(pin); continue; }
        pin.crowded = false;
        let y = found ?? Math.max(side === 'right' ? seat.y - h / 2 : above, top);
        if (found === null) {
          // The subject of the chapter keeps its name; whatever is in the way loses its own.
          for (const q of placed.filter((other) => meets(other, x, y, pin, 0))) { drop(q.pin); placed.splice(placed.indexOf(q), 1); }
        }
        // Labels slide to a new row instead of jumping there.
        pin.rise = view.t - (pin.placedAt ?? -9) < 0.2 && pin.rise ? pin.rise + (y - pin.y - pin.rise) * 0.2 : y - pin.y;
        pin.placedAt = view.t;
        y = pin.y + pin.rise;
        placed.push({ pin, x, y, w, h, on: pin.on ? clamp((view.t - view.late - pin.after) / 0.42) : 0 });
        pin.text.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
        if (side === 'right') lead(pin.x + 4, pin.y, x - 11 - pin.x, y + h / 2 - pin.y);
        else {
          const from = side === 'bottom' ? pin.y + 3 : y + h + 2;
          const length = Math.max(0, side === 'bottom' ? y - pin.y - 5 : pin.y - from - 3);
          lead(pin.x, from, 0, length);
          // A line that climbs past other labels breaks off behind their words.
          const passed = placed.filter((q) => q.pin !== pin && pin.x > q.x - 5 && pin.x < q.x + q.w + 5 && q.y + q.h > from && q.y < from + length);
          /** @param {number} at */
          const along = (at) => `${(clamp((at - from) / Math.max(1, length)) * 100).toFixed(1)}%`;
          pin.line.style.setProperty('--gap-from', passed.length ? along(Math.min(...passed.map((q) => q.y)) - 1) : '100%');
          pin.line.style.setProperty('--gap-to', passed.length ? along(Math.max(...passed.map((q) => q.y + q.h)) + 1) : '100%');
        }
        pin.node.classList.toggle('is-on', pin.on);
      }
      for (const pin of pins) {
        if (!pin.tick) continue;
        pin.node.style.transform = `translate(${(pin.x - pin.w / 2).toFixed(1)}px, ${(pin.y - pin.h / 2).toFixed(1)}px)`;
        pin.node.classList.toggle('is-on', pin.on);
      }
      return placed;
    }

    // ---- the middle of the dial and of the eclipse
    /** A figure as large as asked, or as fits inside the disc. @param {string} text @param {number} most Of the disc's radius. */
    function figure(text, most) {
      const node = el('strong', '', text);
      ui.pen.font = `600 100px ${getComputedStyle(ui.root).fontFamily}`;
      node.style.setProperty('--size', Math.min(most, 140 / ui.pen.measureText(text).width).toFixed(3));
      return node;
    }

    function buildCore() {
      const id = chapter();
      const total = st.fmt.tokens(st.snap.totalTokens);
      const spent = st.snap.cost ? st.fmt.money(st.snap.cost.total) : '';
      // One figure stays through the whole ending.
      const same = id === 'finale' && ui.total && ui.core.dataset.key === `${total} ${spent}`;
      if (same) return;
      // Another chapter's figure must not be seen fading out of this one.
      if (ui.core.dataset.of !== id) ui.core.classList.remove('is-on', 'is-lit');
      ui.core.dataset.of = id;
      ui.core.replaceChildren();
      ui.core.dataset.key = id === 'finale' ? `${total} ${spent}` : '';
      ui.total = null;
      ui.hand.classList.toggle('is-off', id !== 'clock' || revealed());
      ui.core.classList.toggle('is-off', id !== 'clock' && id !== 'finale');
      ui.hour = null;
      if (id === 'clock') {
        ui.hour = el('strong', '', st.fmt.hour(revealed() ? st.snap.clock.peakHour : st.guess ?? 12));
        ui.core.append(ui.hour);
        if (!revealed()) {
          const dial = /** @type {HTMLInputElement} */ (el('input', 'recap-dial'));
          Object.assign(dial, { type: 'range', min: '0', max: '23', step: '1', value: String(st.guess ?? 12) });
          dial.setAttribute('aria-label', t('dashboard.recap.clock.hand'));
          dial.setAttribute('aria-valuetext', st.fmt.hour(st.guess ?? 12));
          dial.addEventListener('input', () => setGuess(Number(dial.value)));
          ui.dial = dial;
          ui.core.append(dial);
        }
      } else if (id === 'finale') {
        ui.total = figure(total, 0.56);
        const unit = el('span', '', t('dashboard.recap.stat.tokens'));
        // Its cost, when known, balances the unit across the figure.
        ui.core.append(...(spent ? [unit, ui.total, el('span', 'recap-core-cost', spent)] : [ui.total, unit]));
      }
    }

    /** @param {number} hour */
    function setGuess(hour) {
      st.guess = ((hour % 24) + 24) % 24;
      st.playing = false;
      if (ui.hour) ui.hour.textContent = st.fmt.hour(st.guess);
      if (ui.dial) { ui.dial.value = String(st.guess); ui.dial.setAttribute('aria-valuetext', st.fmt.hour(st.guess)); }
      placeCore(st.last);
      drawBar();
    }

    /** @param {any} view */
    function placeCore(view) {
      const id = chapter();
      if (!view || (id !== 'clock' && id !== 'finale')) return;
      const c = view.project([0, 0, 0]);
      const rim = view.project([0, id === 'clock' ? DIAL : DISC, 0]);
      const r = Math.hypot(rim.x - c.x, rim.y - c.y);
      st.dialAt = { x: c.x, y: c.y, r };
      ui.core.style.transform = `translate(${c.x.toFixed(1)}px, ${c.y.toFixed(1)}px) translate(-50%, -50%) scale(${(r / CORE_PX).toFixed(4)})`;
      if (id === 'finale') {
        // The disc is empty until the year starts around it.
        const { tally, lit } = st.shape;
        const last = st.beat >= beats().length - 1;
        ui.core.classList.toggle('is-on', last || Boolean(tally && view.t > 0.35));
        ui.core.classList.toggle('is-lit', last || Boolean(tally && view.t >= lit));
        const so = tally ? tally(view.t) : 1;
        const text = st.fmt.tokens(so < 1 ? story.yearSoFar(st.snap, st.field, so).tokens : st.snap.totalTokens);
        if (ui.total.textContent !== text) ui.total.textContent = text;
        return;
      }
      ui.core.classList.toggle('is-on', view.t - view.late > 0.9);
      if (!revealed()) {
        ui.hand.style.transform = `translate(${c.x.toFixed(1)}px, ${c.y.toFixed(1)}px) rotate(${((st.guess ?? 12) / 24) * 360}deg)`;
        ui.hand.style.setProperty('--r', `${r.toFixed(1)}px`);
        ui.hand.classList.toggle('is-on', view.t - view.late > 0.9);
      }
    }

    /** @param {any} view */
    function onFrame(view) {
      // Read the header edge before the running figures invalidate layout.
      if (st.pins.length) view.top = ui.root.getBoundingClientRect().top + (record ? 24 : 4);
      st.last = view;
      if (ui.liveTitle) {
        const p = st.shape.progress(view.t, st.shape.seconds);
        const soFar = story.yearSoFar(st.snap, st.field, p);
        ui.liveTitle.textContent = st.fmt.int(soFar.tokens);
        if (ui.liveCost) ui.liveCost.textContent = st.fmt.moneyInFull(soFar.cost, st.snap.cost.total);
        ui.liveNote.textContent = st.fmt.day(soFar.date);
      }
      placeCore(view);
      placeDay(view);
      return placeMarks(view);
    }

    function onDrawn() {
      const now = performance.now();
      const dt = Math.min(0.1, st.lastTime ? (now - st.lastTime) / 1000 : 0);
      st.lastTime = now;
      // keepTime() is counting already; a moving pointer still draws frames.
      if (!st.playing || !st.still) clockwork(dt);
    }

    /** Names the tower under the pointer. @param {any} view */
    function placeDay(view) {
      const towers = st.shape?.towers;
      if (!towers || !st.at || view.t < 1.5) { ui.day?.classList.remove('is-on'); return; }
      let best = null;
      let near = 15;
      for (const tower of towers) {
        const head = view.project(tower.at);
        const foot = view.project([tower.at[0], 0, tower.at[2]]);
        const dx = Math.abs(st.at.x - (head.x + foot.x) / 2);
        const dy = Math.max(0, head.y - st.at.y, st.at.y - foot.y);
        const d = Math.hypot(dx, dy) + foot.depth * 0.6;
        if (dx < 9 && d < near) { near = d; best = { tower, head }; }
      }
      if (!best) { ui.day?.classList.remove('is-on'); return; }
      if (!ui.day) {
        ui.day = el('div', 'recap-day');
        ui.day.setAttribute('aria-hidden', 'true');
        ui.day.append(el('span', 'recap-mark-name'), el('span', 'recap-mark-value'), el('span', 'recap-mark-value'));
        ui.marks.append(ui.day);
      }
      const row = st.snap.days[best.tower.day];
      ui.day.children[0].textContent = st.fmt.day(row.date);
      ui.day.children[1].textContent = st.fmt.tokens(row.tokens);
      ui.day.children[2].textContent = st.snap.cost && row.cost >= model.LEAST_MONEY ? st.fmt.money(row.cost) : '';
      ui.day.style.transform = `translate(${best.head.x.toFixed(1)}px, ${(best.head.y - 10).toFixed(1)}px) translate(-50%, -100%)`;
      ui.day.classList.add('is-on');
    }

    // ---- the bar
    /** @param {string} name @param {string} label @param {() => void} act @param {boolean} [off] */
    function tool(name, label, act, off = false) {
      const node = /** @type {HTMLButtonElement} */ (el('button', 'seg-btn recap-tool'));
      node.type = 'button';
      node.disabled = off;
      node.append(icon(name), el('span', '', label));
      node.addEventListener('click', act);
      return node;
    }
    /** @param {string} label @param {Array<{ id: string, text: string }>} options @param {string} selected @param {(id: string) => void} pick */
    function choice(label, options, selected, pick) {
      const seg = el('div', 'seg');
      seg.setAttribute('role', 'group');
      seg.setAttribute('aria-label', label);
      for (const option of options) {
        const on = option.id === selected;
        const node = /** @type {HTMLButtonElement} */ (el('button', `seg-btn${on ? ' active' : ''}`, option.text));
        node.type = 'button';
        node.setAttribute('aria-pressed', String(on));
        node.addEventListener('click', () => pick(option.id));
        seg.append(node);
      }
      return seg;
    }

    function syncVideoUi() {
      const pct = Math.round(clamp(st.videoProgress) * 100);
      if (ui.videoBtn) {
        ui.videoBtn.classList.toggle('is-busy', st.videoExporting);
        ui.videoBtn.classList.toggle('is-done', !st.videoExporting && st.videoDone);
        ui.videoBtn.setAttribute('aria-label', st.videoExporting ? t('dashboard.recap.cancelVideo') : t('dashboard.recap.exportVideo'));
        if (ui.videoBtnLabel) {
          ui.videoBtnLabel.textContent = st.videoExporting
            ? t('dashboard.recap.exportingVideo', { pct })
            : t('dashboard.recap.exportVideo');
        }
      }
      if (ui.videoStatus) {
        if (st.videoError) {
          ui.videoStatus.classList.remove('is-spoken');
          ui.videoStatus.textContent = st.videoError;
        } else if (!ui.videoStatus.classList.contains('is-spoken')) {
          ui.videoStatus.textContent = '';
        }
      }
      if (ui.barVideoError) {
        const showBarError = Boolean(st.videoError) && !ui.videoStatus?.isConnected;
        ui.barVideoError.textContent = showBarError ? st.videoError : '';
        ui.barVideoError.classList.toggle('is-off', !showBarError);
      }
      if (ui.barVideoPct) ui.barVideoPct.textContent = `${pct}%`;
      if (ui.barVideoBtn) {
        ui.barVideoBtn.classList.toggle('is-recording-busy', st.videoExporting);
        ui.barVideoBtn.setAttribute('aria-label', st.videoExporting ? t('dashboard.recap.cancelVideo') : t('dashboard.recap.exportVideo'));
      }
    }

    if (!record && typeof deps.onVideoProgress === 'function') {
      deps.onVideoProgress((/** @type {any} */ info) => {
        st.videoExporting = Boolean(info?.active);
        st.videoProgress = Number.isFinite(Number(info?.progress)) ? Number(info.progress) : 0;
        drawBar();
        syncVideoUi();
      });
    }

    /** @param {{ ratio?: string, light?: boolean, showCost?: boolean }} [opts] */
    async function triggerVideoExport(opts = {}) {
      if (!deps.saveVideo || !st.snap?.hasData || st.videoExporting) return;
      const ratio = opts.ratio || (st.ratioPicked ? st.ratio : (window.innerWidth / Math.max(1, window.innerHeight) > 1.2 ? '16:9' : '4:5'));
      const light = opts.light ?? (st.cardLight ?? st.light);
      const showCost = opts.showCost ?? st.cardCost;
      const style = getComputedStyle(ui.root);
      /** @type {Record<string, string>} */
      const vendorColors = {};
      for (const tool of st.snap.tools || []) vendorColors[tool.id] = deps.vendorColor(tool.id);
      const picked = pickVideoMimeType((type) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type));
      const exportSnap = prepareVideoSnapshot(st.snap, showCost);

      clearTimeout(ui.videoDoneTimer);
      clearTimeout(ui.videoErrorTimer);
      st.videoExporting = true;
      st.videoProgress = 0;
      st.videoDone = false;
      st.videoError = '';
      drawBar();
      syncVideoUi();

      try {
        const result = await deps.saveVideo({
          snap: exportSnap,
          ratio,
          light,
          hideNames: st.hideNames,
          showCost,
          locale: st.props?.locale || 'en',
          currency: st.props?.currency || 'USD',
          currencyRates: st.props?.currencyRates || null,
          compactTokenUnits: st.props?.compactTokenUnits || 'western',
          vendorColors,
          displayFont: style.fontFamily,
          textScale: parseFloat(style.getPropertyValue('--ui-text-scale')) || 1,
          mimeType: picked.mimeType,
          defaultName: `token-monitor-${st.snap.rangeId}-${ratio.replace(':', 'x')}.${picked.ext}`
        });
        st.videoExporting = false;
        st.videoProgress = 0;
        if (!result?.canceled) {
          st.videoDone = true;
          if (ui.videoStatus) {
            ui.videoStatus.classList.add('is-spoken');
            ui.videoStatus.textContent = t('dashboard.recap.saved');
          }
          ui.videoDoneTimer = window.setTimeout(() => {
            st.videoDone = false;
            syncVideoUi();
          }, 2000);
        }
      } catch {
        st.videoExporting = false;
        st.videoProgress = 0;
        st.videoDone = false;
        st.videoError = t('dashboard.recap.exportVideoFailed');
        ui.videoErrorTimer = window.setTimeout(() => {
          st.videoError = '';
          drawBar();
          syncVideoUi();
        }, 5000);
      }
      drawBar();
      syncVideoUi();
    }

    function cancelVideoExport() {
      if (!st.videoExporting) return;
      void deps.cancelVideo?.();
    }

    function drawBar() {
      if (record) return;
      const { snap } = st;
      // A reveal or a second beat usually leaves every control untouched.
      const last = snap.hasData && st.index === snap.chapterIds.length - 1 && st.beat >= beats().length - 1;
      const prior = ui.controls;
      if (prior?.snap === snap && prior.index === st.index && prior.playing === st.playing && prior.hideNames === st.hideNames && prior.last === last && prior.videoExporting === st.videoExporting && prior.videoError === st.videoError) return;
      ui.controls = { snap, index: st.index, playing: st.playing, hideNames: st.hideNames, last, videoExporting: st.videoExporting, videoError: st.videoError };
      const focused = /** @type {HTMLElement | null} */ (ui.bar.contains(document.activeElement) ? document.activeElement : null)?.dataset.key;
      const left = el('div', 'recap-bar-side');
      if (snap.availableRanges.length > 1) {
        left.append(choice(t('dashboard.recap.range'), snap.availableRanges.map((/** @type {any} */ r) => ({ id: r.id, text: r.kind === 'year' ? r.id : t('dashboard.recap.range.rolling') })), snap.rangeId, (id) => {
          st.rangeId = id;
          st.index = 0;
          rebuild();
        }));
      }
      if (snap.hasData && (NAMED.has(chapter()) || (chapter() === 'year' && snap.devices.length > 1))) {
        const seg = el('div', 'seg');
        const hide = /** @type {HTMLButtonElement} */ (el('button', `seg-btn${st.hideNames ? ' active' : ''}`, t('dashboard.recap.hideNames')));
        hide.type = 'button';
        hide.setAttribute('aria-pressed', String(st.hideNames));
        hide.addEventListener('click', () => { st.hideNames = !st.hideNames; ui.root.classList.add('is-held'); tell(); drawBar(); if (st.last) onFrame(st.last); });
        seg.append(hide);
        left.append(seg);
      }
      const track = el('nav', 'recap-track');
      track.setAttribute('aria-label', t('dashboard.recap.chapters'));
      const right = el('div', 'recap-bar-side is-end');
      ui.barVideoBtn = null;
      ui.barVideoPct = null;
      ui.barVideoError = null;
      if (snap.hasData) {
        snap.chapterIds.forEach((/** @type {string} */ id, /** @type {number} */ i) => {
          const node = /** @type {HTMLButtonElement} */ (el('button', `recap-stop${i === st.index ? ' is-on' : ''}${i < st.index ? ' is-past' : ''}`));
          node.type = 'button';
          node.append(el('span', '', t(/** @type {any} */ (story.CHAPTER_NAMES)[id])));
          if (i === st.index) node.setAttribute('aria-current', 'step');
          node.addEventListener('click', () => { st.playing = false; if (i === st.index) show(); else go(i); });
          track.append(node);
        });
        if (deps.saveVideo) {
          const showBarError = Boolean(st.videoError) && !ui.videoStatus?.isConnected;
          const barErr = el('span', `recap-status recap-bar-status${showBarError ? '' : ' is-off'}`, showBarError ? st.videoError : '');
          barErr.setAttribute('role', 'status');
          ui.barVideoError = barErr;
          right.append(barErr);
          const videoSeg = el('div', 'seg');
          const videoBtn = st.videoExporting
            ? tool('stop', t('dashboard.recap.cancelVideo'), cancelVideoExport)
            : tool('video', t('dashboard.recap.exportVideo'), () => { void triggerVideoExport(); });
          if (st.videoExporting) {
            videoBtn.classList.add('is-recording-busy');
            const pctNode = el('em', 'recap-tool-pct', `${Math.round(clamp(st.videoProgress) * 100)}%`);
            videoBtn.append(pctNode);
            ui.barVideoPct = pctNode;
          }
          ui.barVideoBtn = videoBtn;
          videoSeg.append(videoBtn);
          right.append(videoSeg);
        }
        const seg = el('div', 'seg');
        const end = st.index === snap.chapterIds.length - 1;
        seg.append(
          tool('prev', t('dashboard.recap.prev'), () => { st.playing = false; go(st.index - 1); }, st.index === 0),
          st.playing ? tool('pause', t('dashboard.recap.pause'), () => play(false)) : tool(end ? 'replay' : 'play', t(end ? 'dashboard.recap.replay' : 'dashboard.recap.play'), () => play(true)),
          tool('next', t('dashboard.recap.next'), () => { st.playing = false; advance(); }, last)
        );
        right.append(seg);
      }
      ui.bar.replaceChildren(left, track, right);
      [...ui.bar.querySelectorAll('button')].forEach((node, i) => { node.dataset.key = node.getAttribute('aria-label') || node.textContent || String(i); });
      if (focused) /** @type {HTMLElement | undefined} */ ([...ui.bar.querySelectorAll('button')].find((node) => node.dataset.key === focused))?.focus();
    }

    // ---- the card
    function cardControls() {
      const box = el('div', 'recap-export');
      const cardLight = () => st.cardLight ?? st.light;
      const preview = /** @type {HTMLCanvasElement} */ (el('canvas', 'recap-preview'));
      preview.setAttribute('aria-hidden', 'true');
      preview.dataset.ratio = st.ratio;
      const status = el('span', 'recap-status');
      status.setAttribute('role', 'status');
      const redraw = () => {
        ui.root.classList.add('is-held');
        box.replaceWith(cardControls());
      };
      const picks = el('div', 'recap-export-picks');
      picks.append(
        choice(t('dashboard.recap.card'), RATIOS.map((id) => ({ id, text: id })), st.ratio, (id) => { st.ratio = id; st.ratioPicked = true; redraw(); }),
        choice(t('dashboard.recap.card'), [{ id: 'dark', text: t('dashboard.recap.card.dark') }, { id: 'light', text: t('dashboard.recap.card.light') }], cardLight() ? 'light' : 'dark', (id) => { st.cardLight = id === 'light'; redraw(); })
      );
      if (st.snap.cost) {
        // Money is the one figure here some would rather not post.
        const label = el('label', 'recap-card-cost', t('dashboard.recap.card.cost'));
        const shown = /** @type {HTMLInputElement} */ (el('input', 'tm-ui-checkbox settings-switch'));
        shown.type = 'checkbox';
        shown.checked = st.cardCost;
        shown.addEventListener('change', () => { st.cardCost = shown.checked; status.textContent = ''; paint(); });
        label.append(shown);
        picks.append(label);
      }
      /**
       * A button that answers in its own place. Both words are laid out from the
       * start, so it is as wide as the longer one and nothing moves.
       * @param {string} label @param {string} done @param {(dataUrl: string) => Promise<any>} send @param {{ className?: string, iconOnly?: string }} [opts]
       */
      const sender = (label, done, send, opts = {}) => {
        let timer = 0;
        const node = button('', async () => {
          clearTimeout(timer);
          node.classList.remove('is-done');
          let answer = '';
          let failed = false;
          try {
            const result = await send(card.renderCard(cardOptions(1)).toDataURL('image/png'));
            if (!result?.canceled) answer = t(done);
          } catch {
            answer = t('dashboard.recap.exportFailed');
            failed = true;
          }
          // Success shows in the button; the line beside it then only speaks to a screen reader.
          status.classList.toggle('is-spoken', !failed);
          status.textContent = answer;
          if (failed || !answer) return;
          node.classList.add('is-done');
          timer = window.setTimeout(() => node.classList.remove('is-done'), 2000);
        }, `recap-sender ${opts.className || ''}`);
        if (opts.iconOnly) {
          node.setAttribute('aria-label', t(label));
          const idle = el('span', 'recap-sent');
          idle.className = 'recap-icon-idle';
          idle.append(icon(opts.iconOnly));
          const after = el('span', 'recap-sent');
          after.append(icon('check'));
          node.append(idle, after, el('em', 'recap-hint', t(label)));
          return node;
        }
        const after = el('span', 'recap-sent');
        after.append(icon('check'), t(done));
        node.append(el('span', '', t(label)), after);
        return node;
      };
      /** @type {HTMLElement[]} */
      const buttons = [
        sender('dashboard.recap.exportPng', 'dashboard.recap.saved', (dataUrl) => deps.saveImage({ dataUrl, defaultName: `token-monitor-${st.snap.rangeId}-${st.ratio.replace(':', 'x')}.png` }), { className: 'is-primary' })
      ];
      ui.videoBtn = null;
      ui.videoBtnLabel = null;
      ui.videoStatus = status;
      if (deps.saveVideo) {
        const videoBtn = button('', () => {
          if (st.videoExporting) cancelVideoExport();
          else void triggerVideoExport({ ratio: st.ratio, light: cardLight(), showCost: st.cardCost });
        }, 'recap-sender');
        const videoLabel = el('span', '', t('dashboard.recap.exportVideo'));
        const after = el('span', 'recap-sent');
        after.append(icon('check'), t('dashboard.recap.saved'));
        videoBtn.append(videoLabel, after);
        ui.videoBtn = videoBtn;
        ui.videoBtnLabel = videoLabel;
        buttons.push(videoBtn);
      }
      buttons.push(
        sender('dashboard.recap.copyPng', 'dashboard.recap.copied', (dataUrl) => deps.copyImage(dataUrl), { className: 'recap-icon-btn', iconOnly: 'copy' })
      );
      const row = actions(...buttons, status);
      syncVideoUi();
      const side = el('div', 'recap-export-side');
      side.append(picks, row);
      box.append(preview, side);
      // The preview is the export itself, smaller.
      // It goes from canvas to canvas: encoding a PNG only to show it would hold up a frame.
      const paint = () => {
        if (!preview.isConnected) return;
        const art = ahead.take(st.field, preview, {});
        const made = card.renderCard({ ...cardOptions(0.35), preview: art });
        preview.width = made.width;
        preview.height = made.height;
        preview.getContext('2d')?.drawImage(made, 0, 0);
        preview.classList.add('is-on');
      };
      // Drawn once the flight in is over.
      clearTimeout(ui.previewTimer);
      const delay = stage.time > 2 ? 0 : 1900 + st.wait * 1000;
      if (delay && st.active) ahead.prepare(st.field, st.snap, { preview }, () => card.artOptions(cardOptions(0.35)));
      ui.previewTimer = setTimeout(paint, delay);
      return box;
    }

    /** @param {number} scale */
    function cardOptions(scale) {
      const light = st.cardLight ?? st.light;
      const told = story.tell('finale', { t, fmt: st.fmt, snap: st.snap, field: st.field, revealed: true, guess: null, names });
      return {
        ratio: st.ratio, scale, light, stage, field: st.field, snap: st.snap, told,
        tools: st.field.toolIds.map((/** @type {string} */ id) => hexRgb(deps.vendorColor(id))), legible,
        total: st.fmt.tokens(st.snap.totalTokens), unit: t('dashboard.recap.stat.tokens'), cost: st.snap.cost && st.cardCost ? st.fmt.money(st.snap.cost.total) : '',
        font: getComputedStyle(ui.root).fontFamily
      };
    }

    // ---- data
    /** @param {any} [was] */
    function rebuild(was = st.props) {
      const props = st.props;
      const prev = st.snap;
      st.fmt = story.createFormat({ locale: props.locale, formatTokens: deps.formatTokens, formatDuration: deps.formatDuration, formatMoney: deps.formatCost, formatMoneyInFull: deps.formatCostInFull, clientLabel: deps.clientLabel });
      const snap = model.buildRecapSnapshot(props.history, {
        todayKey: deps.getTodayKey(), rangeId: st.rangeId, sessions: props.sessions(), deviceNames: props.deviceNames, values: props.values, yearNotes: props.yearNotes, clientLabel: deps.clientLabel
      });
      const at = prev?.hasData && snap.hasData && prev.rangeId === snap.rangeId ? snap.chapterIds.indexOf(chapter()) : -1;
      const same = Boolean(st.field) && at >= 0 && !st.fromStart;
      const sourceChanged = !was || was.sourceKey !== props.sourceKey || was.deviceId !== props.deviceId;
      const lookChanged = Boolean(was) && was.lookKey !== props.lookKey;
      const copyChanged = Boolean(was) && (was.locale !== props.locale || was.formatKey !== props.formatKey);
      const keepField = !sourceChanged && sameField(prev, snap);
      // Opening only depends on daily history, not sessions. When sessions arrive
      // mid-opening, keep the in-flight worker or particle assembly untouched.
      if (keepField && !st.fromStart && !lookChanged && at === 0) {
        if (!st.field && ahead.opening) {
          st.snap = snap;
          st.weight = weigh(props);
          return;
        }
        if (st.active && st.field && st.shape) {
          ahead.clear();
          st.snap = snap;
          st.weight = weigh(props);
          st.index = 0;
          if (copyChanged) tell();
          drawBar();
          prepareNext();
          return;
        }
      }
      ahead.clear();
      st.snap = snap;
      st.weight = weigh(props);
      ui.root.classList.toggle('is-blank', !snap.hasData);
      ui.empty.classList.toggle('is-off', snap.hasData);
      if (!snap.hasData) {
        stage.clear();
        st.shape = null;
        st.field = null;
        st.playing = false;
        ui.liveTitle = null;
        ui.empty.replaceChildren(el('h2', 'recap-title', t('dashboard.recap.emptyTitle')), el('p', 'recap-note', t('dashboard.recap.emptyBody')));
        ui.caption.replaceChildren();
        ui.marks.replaceChildren();
        drawBar();
        return;
      }
      if (!same) { st.seen.clear(); st.guess = null; }
      st.index = same ? at : 0;
      const onOpen = chapter() === 'open';
      // Returning to the opening cover, or rebuilding it while still gathering,
      // replays the particle assembly instead of snapping straight to the digits.
      const hold = same && (!onOpen || (st.active && stage.time >= OPEN_SETTLE_SECONDS));
      const firstVisit = !st.field && onOpen;
      if (firstVisit) ahead.deal(snap);
      const { fontFamily } = getComputedStyle(ui.root);
      st.glyph = glyphPoints(snap.isYear ? snap.rangeId : '365', fontFamily);
      readPalette();
      if (st.fromStart) { st.fromStart = false; st.playing = true; }
      /** @param {any} [field] @param {any} [opening] */
      function start(field, opening) {
        if (opening && st.snap !== snap) ahead.clear();
        if (!keepField || !st.field) {
          st.field = field || formations.dealParticles(st.snap);
          stage.setField(st.field);
        } else if (!hold) {
          stage.clear();
        }
        show({ hold, opening });
        keepTime();
      }
      if (firstVisit) {
        ahead.open({ glyph: st.glyph, palette: st.palette }, start);
        if (ahead.opening) stage.warm();
      } else start();
    }

    // ---- input
    /** @type {any} */
    let press = null;
    /** @param {PointerEvent} e */
    const local = (e) => ({ x: e.clientX, y: e.clientY });
    /** @param {EventTarget | null} target */
    const onControl = (target) => Boolean(/** @type {Element | null} */ (target)?.closest?.('button, input, a, .recap-list, .recap-export'));
    ui.root.addEventListener('pointerdown', (/** @type {PointerEvent} */ e) => {
      if (e.button !== 0 || !st.shape || onControl(e.target)) return;
      const p = local(e);
      const dial = chapter() === 'clock' && !revealed() && st.dialAt && Math.hypot(p.x - st.dialAt.x, p.y - st.dialAt.y) < st.dialAt.r * 1.5;
      press = { ...p, sx: p.x, sy: p.y, time: performance.now(), moved: false, dial };
      ui.root.setPointerCapture(e.pointerId);
      if (dial) turnDial(p); else stage.hold();
    });
    ui.root.addEventListener('pointermove', (/** @type {PointerEvent} */ e) => {
      const p = local(e);
      st.at = onControl(e.target) ? null : p;
      stage.point(p.x, p.y);
      if (!press) return;
      const now = performance.now();
      if (press.dial) turnDial(p);
      else {
        if (Math.hypot(p.x - press.sx, p.y - press.sy) > 5) press.moved = true;
        if (press.moved) stage.drag(p.x - press.x, p.y - press.y, (now - press.time) / 1000);
      }
      Object.assign(press, p, { time: now });
    });
    const lift = () => { if (press && !press.dial) stage.release(); press = null; };
    ui.root.addEventListener('pointerup', () => {
      const tap = press && !press.dial && !press.moved;
      lift();
      if (tap) { st.playing = false; advance(); }
    });
    ui.root.addEventListener('pointercancel', lift);
    ui.root.addEventListener('pointerleave', () => { st.at = null; stage.leave(); });
    /** @param {{ x: number, y: number }} p */
    function turnDial(p) {
      const turnBy = Math.atan2(p.x - st.dialAt.x, st.dialAt.y - p.y) / (Math.PI * 2);
      setGuess(Math.round(((turnBy + 1) % 1) * 24));
    }
    document.addEventListener('keydown', (e) => {
      if (!st.active || !st.shape || !st.snap?.hasData || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = /** @type {Element | null} */ (e.target);
      if (target?.closest?.('input, textarea, select, [contenteditable], [popover], [role="menu"], [role="dialog"]')) return;
      if (e.key === 'ArrowRight' || e.key === 'PageDown') { st.playing = false; advance(); }
      else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { st.playing = false; go(st.index - 1); }
      else if (e.key === ' ' && !target?.closest?.('button, a, summary')) play(!st.playing);
      else return;
      e.preventDefault();
    });

    const measure = () => {
      if (!stage.resize(window.innerWidth, window.innerHeight) || !st.snap?.hasData || !st.shape) return;
      show({ hold: true });
    };

    return {
      /** @param {any} props */
      update(props) {
        const was = st.props;
        st.props = props;
        stage.resize(window.innerWidth, window.innerHeight);
        const scope = !was || ['sourceKey', 'deviceId', 'locale', 'formatKey', 'namesKey', 'titlesKey'].some((k) => was[k] !== props[k]);
        // Every visit starts from the latest, names included.
        if (scope || st.fromStart || !st.snap.hasData || !st.active || outgrown(weigh(props), st.weight) || (!st.field && props.lookKey !== was.lookKey)) rebuild(was);
        else if (props.lookKey !== was.lookKey) { readPalette(); show({ hold: true }); }
        if (st.still === reduceMotion()) return;
        // Motion can be turned off, or back on, while the story plays.
        st.still = !st.still;
        if (!st.shape) return;
        if (st.still) st.beat = beats().length - 1;
        show({ hold: true });
        keepTime();
      },
      /** Plays the default year from its opening, once there is something to tell. */
      playFromStart() {
        st.rangeId = '';
        st.fromStart = true;
      },
      /** Starts a precomputed snapshot directly for offscreen video recording. @param {any} snap @param {{ locale?: string }} [opts] */
      startRecordedSnapshot(snap, opts = {}) {
        st.props = { locale: opts.locale || 'en' };
        st.fmt = story.createFormat({
          locale: st.props.locale,
          formatTokens: deps.formatTokens,
          formatDuration: deps.formatDuration,
          formatMoney: deps.formatCost,
          formatMoneyInFull: deps.formatCostInFull,
          clientLabel: deps.clientLabel
        });
        st.snap = snap;
        st.index = 0;
        st.beat = 0;
        st.seen.clear();
        st.guess = null;
        st.hideNames = Boolean(record?.hideNames);
        st.playing = true;
        st.recordMaxProgress = 0;
        if (snap.chapterIds?.[0] === 'clock') st.seen.add('clock');
        stage.resize(window.innerWidth, window.innerHeight);
        const { fontFamily } = getComputedStyle(ui.root);
        st.glyph = glyphPoints(snap.isYear ? snap.rangeId : '365', fontFamily);
        readPalette();
        st.field = formations.dealParticles(st.snap);
        stage.setField(st.field);
        show();
      },
      /** @param {boolean} on */
      setActive(on) {
        const was = st.active;
        st.active = on;
        if (on && !was) {
          st.lastTime = 0;
          if (!record && st.snap?.hasData && !st.field && !ahead.opening) rebuild();
        }
        if (on) measure();
        stage.setActive(on);
        if (!on) ahead.clear();
        else if (!was) prepareNext();
      },
      resize: measure
    };
  }

  return { createRecapController, prime, legible, weigh, outgrown, sameField, nextBeat, createLookahead, listVideoMimeTypes, pickVideoMimeType, prepareVideoSnapshot, EXPORT_HOLD, FORMATION_WORKER_URL };
});
