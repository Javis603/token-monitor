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
  /** @typedef {{ at: number, x: number, y: number, unit: number }} Vertex */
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

  // Resume from the same interpolation as the running SVG animation. In particular,
  // the one-minute minimum can fall between two keyframes.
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
    // The braking keyframe uses linear time and quadratic distance.
    const progress = a.time === COAST_MS ? t * (2 - t) : t;
    const visible = a.vertices.map(({ at, x, y, unit }, index) => {
      const end = b.vertices[index];
      return { at, x: x + (end.x - x) * progress, y: y + (end.y - y) * progress,
        unit: unit + (end.unit - unit) * progress };
    });
    return i === 1 ? visible : visible.slice(-plot.points.length);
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
    const prior = new Map(retained.map(p => [p.at, p]));
    const start = retained.at(-1)?.y ?? latest.y;
    // Keep departing segments only for the transition. Collapse them onto the
    // first remaining point so the line and fill have matching SVG commands.
    const first = prior.get(points[0].at);
    const departing = first ? retained.filter(p => p.at < first.at && p.x < first.x) : [];
    const series = [...departing, ...points];
    /** @param {number} elapsed @param {boolean} [initial] */
    function trace(elapsed, initial = false) {
      const unit = 144 / plotSpan(points, elapsed);
      const frame = series.map((sample, i) => {
        const { at } = sample;
        const old = initial && prior.get(at);
        if (old) return old;
        const point = i < departing.length ? points[0] : sample;
        return { at, x: Number((144 - (latest.at + elapsed - point.at) * unit).toFixed(2)),
          y: initial && retained.length ? start : point.y, unit: i < departing.length ? 0 : unit };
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
      let d = `M${frame[0].x.toFixed(2)},${frame[0].y.toFixed(2)}`;
      for (let i = 1; i < frame.length; i++) {
        const a = frame[i - 1], b = frame[i];
        // Preserve the flat hold across idle gaps instead of drawing a long ramp.
        const gap = b.at - a.at;
        const startX = gap >= 8000 ? Math.max(a.x, b.x - 1000 * b.unit) : a.x;
        if (gap >= 8000) d += ` H${startX.toFixed(2)}`;
        const inset = (b.x - startX) * 0.14;
        const y1 = a.y + tangents[i - 1] * inset;
        const y2 = b.y - tangents[i] * inset;
        d += ` C${(startX + inset).toFixed(2)},${y1.toFixed(2)} ${(b.x - inset).toFixed(2)},${y2.toFixed(2)} ${b.x.toFixed(2)},${b.y.toFixed(2)}`;
      }
      const line = `${d} H144`;
      return { vertices: frame, line, area: `${line} V59 H${frame[0].x.toFixed(2)} Z` };
    }
    const end = trace(animate ? STOP_DISTANCE_MS : 0);
    path.setAttribute('d', end.line);
    area?.setAttribute('d', end.area);
    if (!animate || age >= STOP_MS) {
      next.frames = [{ time: 0, vertices: end.vertices.slice(-points.length) }];
      return;
    }
    const duration = 500;
    // Start expanding exactly when the oldest point reaches the left edge.
    const boundary = MIN_SPAN_MS - (latest.at - points[0].at);
    const times = [duration, 4000];
    if (points.length < rateApi.LIVE_RATE_MAX_POINTS && boundary > duration && boundary < COAST_MS && !times.includes(boundary)) {
      times.push(boundary);
      times.sort((a, b) => a - b);
    }
    const frames = [
      { shape: trace(0, true), offset: 0 },
      ...times.map(time => ({ shape: trace(time), offset: time / STOP_MS })),
      { shape: trace(COAST_MS), offset: COAST_MS / STOP_MS,
        easing: 'cubic-bezier(0.333333, 0.666667, 0.666667, 1)' },
      { shape: end, offset: 1 }
    ];
    next.frames = frames.map(({ shape, offset }) => ({
      time: offset * STOP_MS, vertices: shape.vertices
    }));
    /** @param {SVGPathElement} element @param {'line' | 'area'} layer */
    function scroll(element, layer) {
      const keyframes = frames.map(({ shape, ...timing }) => ({ ...timing, d: `path("${shape[layer]}")` }));
      const motion = element.animate(keyframes, { duration: STOP_MS, fill: 'forwards' });
      motion.currentTime = age;
      return motion;
    }
    next.line = scroll(path, 'line');
    if (area) next.area = scroll(area, 'area');
    if (live && age < duration) {
      const positions = [{ cy: `${start}px` }, { cy: `${latest.y}px` }];
      next.dot = circle.animate(positions, duration);
      next.dot.currentTime = age;
      if (halo) {
        next.halo = halo.animate(positions, duration);
        next.halo.currentTime = age;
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
