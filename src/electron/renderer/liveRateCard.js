// @ts-check
'use strict';

(function exposeLiveRateCard() {
  /** @typedef {typeof import('./tokenRatePresentation')} RateApi */
  /** @typedef {typeof import('../../shared/compactTokens')} CompactTokenApi */
  /** @typedef {typeof import('./usageCharts').modelVendorFor} ModelVendorFor */
  /** @type {(Window & { TokenMonitorTokenRate: RateApi, TokenMonitorCompactTokens: CompactTokenApi,
   *   TokenMonitorUsageCharts: { modelVendorFor: ModelVendorFor } }) | null} */
  const root = /** @type {any} */ (typeof window !== 'undefined' ? window : null);
  /** @type {RateApi} */
  const rateApi = root ? root.TokenMonitorTokenRate : require('./tokenRatePresentation');
  /** @type {CompactTokenApi} */
  const compactTokenApi = root ? root.TokenMonitorCompactTokens : require('../../shared/compactTokens');
  /** @type {ModelVendorFor} */
  const modelVendorFor = root ? root.TokenMonitorUsageCharts.modelVendorFor : require('./usageCharts').modelVendorFor;
  /** @typedef {'speed' | 'burn'} RateMode */
  /** @typedef {{ model: string, speed: number, burn: number }} ModelRate */
  /** @typedef {{ speed: number | null, burn: number | null, idle: boolean,
   *             deviceCount: number, devices: { name: string, models: ModelRate[] }[] }} Sample */
  /** @typedef {{ at: number, speed: number, burn: number }} HistoryPoint */
  /** @typedef {(key: string, values?: Record<string, string | number>) => string} Translate */

  /** @param {number} rate @param {string} locale @param {string} [compactUnits] */
  function formatRate(rate, locale, compactUnits) {
    const value = Math.max(0, Number(rate) || 0);
    if (value > 0 && value < 0.1) return '<0.1';
    if (value > 0 && value < 1) return value.toLocaleString(locale, { maximumFractionDigits: 1 });
    return compactTokenApi.formatCompactTokens(value, compactUnits, locale, { style: 'tray' });
  }

  /** @param {{ t: Translate, locale: string, compactUnits?: string, sample: Sample | null, mode: RateMode }} options */
  function describe({ t, locale, compactUnits, sample, mode }) {
    const burn = mode === 'burn';
    const unit = t(burn ? 'edgeDock.rate.burnUnit' : 'edgeDock.rate.speedUnit');
    const otherUnit = t(burn ? 'edgeDock.rate.speedUnit' : 'edgeDock.rate.burnUnit');
    /** @param {number} value */
    const format = value => formatRate(value, locale, compactUnits);
    const rate = sample?.[mode];
    const hasSample = rate !== null && rate !== undefined;
    const live = hasSample && !sample?.idle;
    const value = hasSample ? format(rate) : '—';
    const reading = `${value} ${unit}`;
    const other = sample?.[burn ? 'speed' : 'burn'];
    const secondary = [];
    if (hasSample && other !== null && other !== undefined) {
      secondary.push(`≈ ${format(other)} ${otherUnit}`);
    }
    if (sample && sample.deviceCount > 1 && sample.devices.length < sample.deviceCount) {
      secondary.push(t('edgeDock.rate.devices', { count: sample.deviceCount }));
    }
    const entries = rateApi.liveTokenRateTooltipEntries(sample, mode, format);
    return { mode, unit, hasSample, live, value, reading, secondary: secondary.join(' · '), entries };
  }

  const MIN_SPAN_MS = 60_000;
  const COAST_MS = 30_000;
  const BRAKE_MS = 4_000;
  const STOP_MS = COAST_MS + BRAKE_MS;
  // Linear deceleration covers half the distance of constant-speed scrolling.
  const STOP_DISTANCE_MS = COAST_MS + BRAKE_MS / 2;
  /** @typedef {{ at: number, y: number }} PlotPoint */
  /** @typedef {{ at: number, x: number, y: number, curve: number[], exit?: number }} Vertex */
  /** @typedef {{ time: number, vertices: Vertex[] }} PlotFrame */
  /** @typedef {{ mode: RateMode, points: PlotPoint[], scope?: string, line?: Animation, area?: Animation, halo?: Animation,
   *   dot?: Animation, frames?: PlotFrame[] }} Plot */
  /** @type {WeakMap<SVGSVGElement, Plot>} */
  const plots = new WeakMap();

  // Fit the available readings without stretching the first few seconds across the chart.
  // While observations accumulate, keep the oldest one in view. At the sample
  // limit the next update drops that point, so let it scroll off the left.
  /** @param {PlotPoint[]} series @param {number} elapsed */
  function plotSpan(series, elapsed) {
    const duration = series[series.length - 1].at - series[0].at;
    const growth = series.length < rateApi.LIVE_RATE_MAX_POINTS ? elapsed : 0;
    return Math.min(rateApi.LIVE_RATE_HISTORY_MS, Math.max(MIN_SPAN_MS, duration + growth));
  }

  // Each vertex carries the incoming SVG controls (including an optional horizontal
  // hold). Interpolate them just like Chromium does, even during an interrupted exit.
  /** @param {Vertex[]} from @param {Vertex[]} to @param {number} progress */
  function interpolate(from, to, progress) {
    /** @param {number} a @param {number} b */
    const mix = (a, b) => a + (b - a) * progress;
    return from.map((p, i) => {
      const end = to[i];
      return { ...p, x: mix(p.x, end.x), y: mix(p.y, end.y),
        curve: p.curve.map((value, j) => mix(value, end.curve[j])) };
    });
  }

  /** @param {Plot} plot */
  function displayedVertices(plot) {
    const { frames, line } = plot;
    if (!frames) return [];
    if (!line) return frames[0].vertices;
    const time = Number(line.currentTime);
    const i = frames.findIndex(frame => frame.time > time);
    if (i < 1) return frames[frames.length - 1].vertices.slice(-plot.points.length);
    const a = frames[i - 1], b = frames[i];
    const t = (time - a.time) / (b.time - a.time);
    const progress = a.time >= COAST_MS ? t * (2 - t) : t;
    const visible = interpolate(a.vertices, b.vertices, progress);
    // Carry only the remaining lifetime across replacements.
    const first = frames[0].vertices;
    return visible.filter((_, index) => (first[index].exit ?? Infinity) > time)
      .map(p => p.exit === undefined ? p : { ...p, exit: p.exit - time });
  }

  /** @param {Vertex[]} vertices */
  function shape(vertices) {
    const start = vertices[0].x.toFixed(2);
    let d = `M${start},${vertices[0].y.toFixed(2)}`;
    for (let i = 1; i < vertices.length; i++) {
      const { curve, x, y } = vertices[i];
      const [x1, y1, x2, y2, hold] = curve;
      if (hold !== undefined) d += ` H${hold.toFixed(2)}`;
      d += ` C${x1.toFixed(2)},${y1.toFixed(2)} ${x2.toFixed(2)},${y2.toFixed(2)} ${x.toFixed(2)},${y.toFixed(2)}`;
    }
    const line = `${d} H144`;
    return { line, area: `${line} V59 H${start} Z` };
  }

  /** @param {SVGSVGElement} svg @param {Plot} next
   * @param {{ now?: number, live: boolean, animate: boolean, opening?: boolean,
   *   path: SVGPathElement | null, circle: SVGCircleElement | null,
   *   area?: SVGPathElement, halo?: SVGCircleElement }} options */
  function updatePlot(svg, next, { now = Date.now(), live, animate, opening, path, circle, area, halo }) {
    const previous = plots.get(svg);
    const sameSource = !opening && previous?.mode === next.mode && previous.scope === next.scope;
    if (sameSource && animate && previous.line
        && previous.points.length === next.points.length
        && next.points.every((p, i) => p.at === previous.points[i].at && p.y === previous.points[i].y)) return;
    const { points } = next;
    const retained = animate && sameSource && points.some(p => p.at === previous.points.at(-1)?.at)
      ? displayedVertices(previous) : [];
    previous?.line?.cancel();
    previous?.area?.cancel();
    previous?.halo?.cancel();
    previous?.dot?.cancel();
    plots.set(svg, next);
    if (!path || !circle || points.length < 2) {
      path?.setAttribute('d', '');
      area?.setAttribute('d', '');
      return;
    }

    const latest = points[points.length - 1];
    const age = Math.max(0, now - latest.at);
    const playback = retained.length ? Math.min(age, STOP_MS) : 0;
    const duration = 500;
    const settle = Math.min(playback + duration, STOP_MS);
    const prior = new Map(retained.map(p => [p.at, p]));
    const start = retained.at(-1)?.y ?? latest.y;
    // Keep departing segments only for the transition. Collapse them onto the
    // first remaining point so the line and fill have matching SVG commands.
    const first = prior.get(points[0].at);
    const departing = first ? retained.filter(p => p.at < first.at) : [];
    for (const p of departing) p.exit = Math.min(settle, playback + (p.exit ?? duration));
    const series = [...departing, ...points];
    /** @param {number} elapsed @param {boolean} [initial] */
    function trace(elapsed, initial = false) {
      const unit = 144 / plotSpan(points, elapsed);
      /** @type {Vertex[]} */
      const frame = series.map((sample, i) => {
        const { at } = sample;
        const old = initial && prior.get(at);
        if (old) return { ...old, curve: i ? old.curve : [] };
        const point = i < departing.length ? points[0] : sample;
        return { at, x: Number((144 - (latest.at + elapsed - point.at) * unit).toFixed(2)),
          y: initial && retained.length ? start : point.y, curve: [] };
      });
      // Follow a continuous rise or fall, but flatten at peaks, valleys and idle gaps.
      // The shallower adjacent slope keeps both handles inside the sample range.
      const slopes = frame.map((p, i) => {
        if (!i || p.at - frame[i - 1].at >= 8000) return 0;
        const a = frame[i - 1];
        return p.x === a.x ? 0 : (p.y - a.y) / (p.x - a.x);
      });
      const tangents = slopes.map((left, i) => {
        const right = slopes[i + 1] ?? 0;
        return left * right > 0 ? Math.sign(left) * Math.min(Math.abs(left), Math.abs(right)) : 0;
      });
      for (let i = 1; i < frame.length; i++) {
        const a = frame[i - 1], b = frame[i];
        if (b.curve.length) continue;
        const gap = b.at - a.at >= 8000;
        const startX = gap ? Math.max(a.x, b.x - 1000 * unit) : a.x;
        const inset = (b.x - startX) * 0.14;
        b.curve = [startX + inset, a.y + tangents[i - 1] * inset,
          b.x - inset, b.y - tangents[i] * inset];
        if (gap) b.curve.push(startX);
        b.curve = b.curve.map(value => Number(value.toFixed(2)));
      }
      return frame;
    }
    const end = trace(animate ? STOP_DISTANCE_MS : 0);
    const final = shape(end);
    path.setAttribute('d', final.line);
    area?.setAttribute('d', final.area);
    if (!animate || age >= STOP_MS) {
      next.frames = [{ time: 0, vertices: end.slice(-points.length) }];
      return;
    }
    // A retained snapshot already represents the current display at playback.
    // Only a newly opened chart should seek forward from the sample timestamp.
    const initial = trace(0, true);
    const brake = Math.max(0, settle - COAST_MS);
    const settled = trace(settle - brake ** 2 / (2 * BRAKE_MS));
    /** @type {PlotFrame[]} */
    const frames = [{ time: playback, vertices: initial }];
    // Collapse each expired prefix onto its neighbour at its original deadline.
    // Keep the command count fixed for SVG interpolation until the next redraw.
    const deadlines = new Set(departing.map(p => p.exit ?? settle));
    for (const time of deadlines) {
      if (time >= settle) continue;
      const vertices = interpolate(initial, settled, (time - playback) / (settle - playback));
      for (let i = departing.length - 1; i >= 0; i--) {
        if ((departing[i].exit ?? settle) > time) continue;
        const b = vertices[i + 1];
        vertices[i].x = b.x;
        vertices[i].y = b.y;
        b.curve = b.curve.map((_, j) => j % 2 ? b.y : b.x);
      }
      frames.push({ time, vertices });
    }
    frames.push({ time: settle, vertices: settled });
    const boundary = MIN_SPAN_MS - (latest.at - points[0].at);
    const times = new Set([4000, COAST_MS]);
    if (points.length < rateApi.LIVE_RATE_MAX_POINTS && boundary < COAST_MS) times.add(boundary);
    for (const time of [...times].sort((a, b) => a - b)) {
      if (time > settle) frames.push({ time, vertices: trace(time) });
    }
    if (settle < STOP_MS) frames.push({ time: STOP_MS, vertices: end });
    next.frames = frames;
    const shapes = frames.map(({ time, vertices }) => ({
      shape: shape(vertices), offset: time / STOP_MS,
      easing: time >= COAST_MS && time < STOP_MS ? 'cubic-bezier(0.333333, 0.666667, 0.666667, 1)' : 'linear'
    }));
    /** @param {SVGPathElement} element @param {'line' | 'area'} layer */
    function scroll(element, layer) {
      const keyframes = shapes.map(({ shape, ...timing }) => ({ ...timing, d: `path("${shape[layer]}")` }));
      const motion = element.animate(keyframes, { duration: STOP_MS, fill: 'forwards' });
      motion.currentTime = age;
      return motion;
    }
    next.line = scroll(path, 'line');
    if (area) next.area = scroll(area, 'area');
    const dotAge = age - playback;
    const dotDuration = settle - playback;
    if (live && dotAge < duration) {
      const positions = [{ cy: `${start}px` }, { cy: `${latest.y}px` }];
      next.dot = circle.animate(positions, dotDuration);
      next.dot.currentTime = dotAge;
      if (halo) {
        next.halo = halo.animate(positions, dotDuration);
        next.halo.currentTime = dotAge;
      }
    }
  }

  /** @param {HTMLElement} card
   * @param {{ t: Translate, details: ReturnType<typeof describe>, history: HistoryPoint[],
   *           now?: number, resolve?: (svg: SVGSVGElement) => SVGSVGElement, animate?: boolean, opening?: boolean }} options */
  function render(card, { t, details, history, now = Date.now(), resolve, animate = false, opening = false }) {
    const document = card.ownerDocument;
    /** @template {keyof HTMLElementTagNameMap} Tag
     * @param {Tag} tag @param {string} className @param {string} [text] */
    function node(tag, className, text) {
      const element = document.createElement(tag);
      if (className) element.className = className;
      if (text !== undefined) element.textContent = text;
      return element;
    }
    const { mode, unit, hasSample, live, value, secondary, entries } = details;
    const burn = mode === 'burn';

    const header = node('header', 'live-rate-card-header');
    const status = node('span', 'live-rate-card-status');
    const dot = node('span', 'live-rate-card-dot');
    dot.setAttribute('aria-hidden', 'true');
    status.classList.toggle('is-live', live);
    status.append(dot, node('span', '', t(!hasSample ? 'edgeDock.rate.noSample' : live ? 'edgeDock.rate.live' : 'edgeDock.rate.idle')));
    const title = node('span', 'live-rate-card-title', t('edgeDock.stat.liveRate'));
    header.append(title, status);

    const overview = node('div', 'live-rate-overview');
    overview.classList.toggle('is-idle', !live);
    overview.classList.toggle('is-burn', burn);
    const headline = node('div', 'live-rate-headline');
    const figure = node('button', 'live-rate-figure');
    figure.type = 'button';
    figure.dataset.rateMode = mode;
    figure.setAttribute('aria-description', t('edgeDock.rate.switch'));
    const unitNode = node('span', 'live-rate-unit', unit);
    const swap = node('span', 'live-rate-swap', '⇄');
    swap.setAttribute('aria-hidden', 'true');
    figure.append(node('strong', '', value), unitNode, swap);
    headline.append(figure);

    if (secondary) headline.append(node('span', 'live-rate-secondary', secondary));

    const chart = node('div', 'live-rate-chart');
    const { points } = rateApi.liveTokenRateChart(history, now, mode);
    const svg = rateApi.liveTokenRateChartSvg(document, points, t('edgeDock.rate.history', { unit }));
    chart.append(svg);
    if (resolve) {
      queueMicrotask(() => {
        const retained = resolve(svg);
        updatePlot(retained, { mode, points }, {
          now, live, animate, opening,
          path: retained.querySelector('path:not(.live-rate-chart-baseline)'),
          circle: retained.querySelector('circle')
        });
      });
    }
    overview.append(headline, chart);
    card.replaceChildren(header, overview);

    const models = node('div', 'live-rate-models');
    for (const entry of entries) {
      if (!Array.isArray(entry)) {
        const heading = node('div', 'live-rate-device', entry.full);
        heading.classList.toggle('is-separated', entry.separated === true);
        models.append(heading);
        continue;
      }
      const [model, modelReading] = entry;
      const row = node('div', 'live-rate-model');
      row.dataset.key = model;
      const icon = node('span', `row-icon row-icon-${modelVendorFor(model) || 'token-monitor'} model-icon`);
      icon.setAttribute('aria-hidden', 'true');
      row.append(icon, node('span', 'live-rate-model-name', model), node('span', 'live-rate-model-value', modelReading));
      models.append(row);
    }
    if (entries.length) card.append(models);
    return { figure, unitNode, title };
  }

  const api = { describe, formatRate, render, updatePlot };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) Object.assign(root, { TokenMonitorLiveRateCard: api });
})();
