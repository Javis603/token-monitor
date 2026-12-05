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
      secondary.push(t(burn ? 'liveRate.card.speedReading' : 'liveRate.card.burnReading', { value: `${format(other)} ${otherUnit}` }));
    }
    if (sample && sample.deviceCount > 1 && sample.devices.length < sample.deviceCount) {
      secondary.push(t('edgeDock.rate.devices', { count: sample.deviceCount }));
    }
    const entries = rateApi.liveTokenRateTooltipEntries(sample, mode, format);
    return { mode, unit, hasSample, live, value, reading, secondary: secondary.join(' · '), entries };
  }

  /** @param {HTMLElement} card
   * @param {{ t: Translate, details: ReturnType<typeof describe>, history: HistoryPoint[],
   *           now?: number, interactive?: boolean }} options */
  function render(card, { t, details, history, now = Date.now(), interactive = false }) {
    const document = card.ownerDocument;
    /** @template {keyof HTMLElementTagNameMap} Tag
     * @param {Tag} tag @param {string} className @param {string} [text] */
    function node(tag, className, text) {
      const element = document.createElement(tag);
      if (className) element.className = className;
      if (text !== undefined) element.textContent = text;
      return element;
    }
    const { mode, unit, hasSample, live, value, reading, secondary, entries } = details;
    const burn = mode === 'burn';

    const header = node('header', 'live-rate-card-header');
    const status = node('span', 'live-rate-card-status');
    const dot = node('span', 'live-rate-card-dot');
    dot.setAttribute('aria-hidden', 'true');
    status.classList.toggle('is-live', live);
    status.append(dot, node('span', '', t(!hasSample ? 'edgeDock.rate.noSample' : live ? 'edgeDock.rate.live' : 'liveRate.card.lastReading')));
    header.append(node('span', 'live-rate-card-title', t(burn ? 'liveRate.card.burnTitle' : 'edgeDock.stat.liveRate')), status);

    const overview = node('div', 'live-rate-overview');
    overview.classList.toggle('is-idle', !live);
    overview.classList.toggle('is-burn', burn);
    const headline = node('div', 'live-rate-headline');
    const figure = node(interactive ? 'button' : 'div', 'live-rate-figure');
    const unitNode = node('span', 'live-rate-unit', unit);
    figure.append(node('strong', '', value), unitNode);
    if (interactive) {
      figure.setAttribute('type', 'button');
      figure.dataset.rateMode = mode;
      figure.setAttribute('aria-description', t('edgeDock.rate.switch'));
      const swap = node('span', 'live-rate-swap', '⇄');
      swap.setAttribute('aria-hidden', 'true');
      figure.append(swap);
    }
    headline.append(figure);

    if (secondary) headline.append(node('span', 'live-rate-secondary', secondary));

    const chart = node('div', 'live-rate-chart');
    const { points } = rateApi.liveTokenRateChart(history, now, mode);
    chart.append(rateApi.liveTokenRateChartSvg(document, points, t('edgeDock.rate.history', { unit })));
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
      row.append(icon, node('span', 'live-rate-model-name', model));
      if (entries.length > 1 || modelReading !== reading) row.append(node('span', 'live-rate-model-value', modelReading));
      models.append(row);
    }
    if (entries.length) card.append(models);
    return { figure, unitNode };
  }

  const api = { describe, render };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) Object.assign(root, { TokenMonitorLiveRateCard: api });
})();
