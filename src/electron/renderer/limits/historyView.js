'use strict';

(() => {
  // The sidebar ('dock') layout expands inside the account row, which already
  // states the account, quota, balance, reset and update time. It keeps the
  // selector and the reading on one line above an unlabelled trend sparkline
  // and the daily bars; the section titles become accessible names.
  function create({ nonActivating = false, onSelect, rememberWindow, layout = 'card' } = {}) {
    const element = document.createElement('section');
    element.className = 'quota-history-content';
    element.innerHTML = `
      <header><${nonActivating ? 'h1' : 'h2'} class="quota-history-title" data-history-part="title"></${nonActivating ? 'h1' : 'h2'}><div data-history-part="account" class="quota-history-account"></div></header>
      <div data-history-part="windows" class="quota-history-windows" role="group" aria-label="Quota windows"></div><div data-history-part="quota" class="quota-history-quota"></div><div data-history-part="balance" class="quota-history-balance" hidden></div>
      <div class="quota-history-heading"><h2 data-history-part="trend-heading"></h2><span data-history-part="updated"></span></div>
      <svg data-history-part="trend" class="quota-history-trend" role="img" aria-describedby="quota-history-guide-caption"></svg><div id="quota-history-guide-caption" data-history-part="guide-caption" class="quota-history-description" hidden></div><div data-history-part="empty" class="quota-history-empty" hidden></div>
      <section class="quota-history-distribution">
      <div class="quota-history-heading"><h2 data-history-part="distribution-heading"></h2><span data-history-part="range"></span></div>
      <div class="quota-history-bars-wrap"><div data-history-part="bars" class="quota-history-bars"></div></div>
      <div class="quota-history-axis"><span data-history-part="first"></span><span data-history-part="last"></span></div>
      <div data-history-part="reading" class="quota-history-reading" role="status" aria-describedby="quota-history-notice"></div>
      </section>
      <footer><div data-history-part="error" role="status" hidden></div><div data-history-part="reset" class="quota-history-reset"></div><div data-history-part="unallocated"></div><div id="quota-history-notice" data-history-part="notice" class="quota-history-description"></div></footer>
    `;
    const parts = new Map([...element.querySelectorAll('[data-history-part]')].map(node => [node.dataset.historyPart, node]));
    const $ = part => parts.get(part);
    const dock = layout === 'dock';
    if (dock) {
      element.classList.add('is-dock');
      element.querySelector('header').replaceChildren($('windows'), $('reading'));
      for (const heading of element.querySelectorAll('.quota-history-heading')) heading.remove();
      $('quota').remove();
      $('balance').remove();
      $('reset').remove();
    }
    const model = window.TokenMonitorLimitsHistoryModel;
    const i18n = window.TokenMonitorI18n;
    let payload = null;
    let selected = '';
    let hoveredBucket = '';
    let restoreReading = () => {};

    function t(key, args) { return i18n.translate(payload?.locale || 'en', `limits.history.${key}`, args); }
    function number(value) { return new Intl.NumberFormat(payload?.locale || 'en', { maximumFractionDigits: 2 }).format(value); }
    function date(at, options) { return new Date(at).toLocaleString(payload?.locale || 'en', options); }
    function unit(entry) { return entry.unit || entry.points.at(-1)?.unit || model.historyReadings(entry.window).primary?.unit || 'pp'; }
    function amount(value, entry) { return unit(entry) === 'pp' ? `${number(value)}%` : `${number(value)} ${unit(entry)}`; }
    function label(entry) { return window.TokenMonitorLimitWindowLabels.limitWindowLabel(payload.provider, entry.window, entry.window.kind); }
    function current() { return payload?.windows.find(entry => entry.key === selected) || payload?.windows[0]; }
    function svgNode(tag, attrs, text) {
      const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function drawTrend() {
      const entry = current();
      if (!entry) return;
      const plot = $('trend');
      const width = plot.getBoundingClientRect().width;
      if (!width) return;
      const points = entry.points;
      plot.replaceChildren();
      const height = dock ? 40 : 80;
      plot.setAttribute('viewBox', `0 0 ${width} ${height}`);
      plot.setAttribute('aria-label', `${label(entry)} · ${$('trend-heading').textContent}`);
      const moneyAxis = unit(entry) !== 'pp';
      const { start, end, cycle } = model.trendBounds(entry.window, Date.now(), payload.provider);
      const shown = points.filter(p => p.at >= start && p.at <= end);
      $('empty').hidden = shown.length > 0;
      plot.hidden = false;
      const max = moneyAxis ? Math.max(1, model.historyReadings(entry.window).primary?.value || 0, ...shown.map(p => p.value)) * 1.08 : 100;
      const [left, right, top, bottom] = dock ? [1, width - 1, 3, 37] : [26, width - 5, 10, 58];
      const X = at => left + (at - start) / (end - start) * (right - left);
      const Y = value => bottom - Math.max(0, value) / max * (bottom - top);
      for (const value of dock ? [0] : [max, max / 2, 0]) {
        plot.append(svgNode('line', { x1: left, x2: right, y1: Y(value), y2: Y(value), class: 'quota-history-grid' }));
        if (!dock && value !== max / 2) plot.append(svgNode('text', { x: 0, y: Y(value) + 4 }, moneyAxis ? number(value) : `${number(value)}%`));
      }
      const showGuide = !moneyAxis && cycle;
      $('guide-caption').hidden = !showGuide;
      $('guide-caption').textContent = t('guide');
      if (showGuide) plot.append(svgNode('line', { x1: X(start), x2: X(end), y1: Y(100), y2: Y(0), class: 'quota-history-guide', 'aria-hidden': 'true' }));
      for (const segment of model.segments(shown)) {
        let d = '';
        segment.forEach((point, index) => {
          const y = Y(moneyAxis ? point.value : 100 - point.value);
          d += `${index === 0 ? 'M' : 'L'}${X(point.at)},${y}`;
        });
        plot.append(svgNode('path', { d, class: 'quota-history-curve' }));
        if (segment.length === 1) {
          const point = segment[0];
          const x = X(point.at), y = Y(moneyAxis ? point.value : 100 - point.value);
          plot.append(svgNode('line', { x1: Math.max(left, x - 1.5), x2: Math.min(right, x + 1.5), y1: y, y2: y, class: 'quota-history-curve' }));
        }
      }
      if (dock) return;
      const format = end - start < 86400_000 ? { hour: '2-digit', minute: '2-digit' } : { month: 'numeric', day: 'numeric' };
      plot.append(svgNode('text', { x: left, y: 77 }, date(start, format)));
      plot.append(svgNode('text', { x: right, y: 77, 'text-anchor': 'end' }, date(end, format)));
    }

    function drawDistribution(entry) {
      const result = entry.distribution || model.distribution(entry.points, { now: Date.now() });
      const values = result.buckets.map(b => b.value ?? 0);
      const peak = Math.max(1, ...values);
      const magnitude = 10 ** Math.floor(Math.log10(peak));
      const ceiling = [1, 2, 5, 10].find(value => value * magnitude >= peak) * magnitude;
      const format = { month: 'numeric', day: 'numeric' };
      $('range').textContent = t('lastDays', { count: 14 });
      $('bars').replaceChildren();
      $('bars').setAttribute('role', 'list');
      $('bars').setAttribute('aria-label', t('distribution'));
      if (!result.buckets.some(b => b.key === hoveredBucket)) hoveredBucket = '';
      const today = result.buckets.find(bucket => bucket.key === model.dayKey(Date.now()));
      function reading(bucket, isToday = false) {
        const value = bucket?.value == null ? t('insufficient') : amount(bucket.value, entry);
        $('reading').textContent = `${isToday ? t('today') : date(bucket.at, format)} · ${value}`;
      }
      restoreReading = () => reading(today, true);
      for (const bucket of result.buckets) {
        const button = document.createElement('span');
        button.setAttribute('role', 'listitem');
        button.dataset.historyBucket = bucket.key;
        button.className = ['quota-history-bar', bucket.value === null ? 'is-unknown' : '', bucket.uncertain ? 'is-partial' : ''].filter(Boolean).join(' ');
        button.classList.toggle('is-hovered', bucket.key === hoveredBucket);
        button.setAttribute('aria-label', `${date(bucket.at, format)} · ${bucket.value === null ? t('unknown') : amount(bucket.value, entry)}${bucket.uncertain ? ` · ${t('partial')}` : ''}`);
        const fill = document.createElement('i');
        fill.style.height = `${(bucket.value ?? 0) / ceiling * 100}%`;
        button.append(fill);
        button.addEventListener('pointerenter', () => {
          hoveredBucket = bucket.key;
          for (const bar of $('bars').children) {
            bar.classList.toggle('is-hovered', bar === button);
          }
          reading(bucket);
        });
        $('bars').append(button);
      }
      const picked = result.buckets.find(bucket => bucket.key === hoveredBucket);
      if (picked) reading(picked);
      else restoreReading();
      const first = result.buckets[0], last = result.buckets.at(-1);
      $('first').textContent = first ? date(first.at, format) : '';
      $('last').textContent = last ? date(last.at, format) : '';
      $('notice').hidden = !result.buckets.some(bucket => bucket.uncertain || bucket.value === null);
      $('unallocated').textContent = result.unallocated > 0 ? t('unallocated', { amount: amount(result.unallocated, entry) }) : '';
    }

    function render() {
      if (!payload) return;
      const entry = current();
      $('title').textContent = nonActivating ? payload.label : t('open');
      $('account').textContent = payload.account;
      element.setAttribute('aria-label', t('open'));
      const selector = $('windows');
      selector.setAttribute('aria-label', t('windows'));
      selector.replaceChildren();
      selector.hidden = payload.windows.length < 2;
      for (const item of payload.windows) {
        const option = document.createElement('button');
        option.type = 'button';
        if (nonActivating) option.tabIndex = -1;
        option.dataset.historyWindow = item.key;
        const reading = model.historyReadings(item.window).primary;
        const value = unit(item) === 'pp' && reading
          ? `${Math.round(100 - reading.value)}% ${t('remaining')}`
          : `${number(reading?.value)} ${item.window.currency || 'credits'}`;
        const duplicateLabel = payload.windows.some(other => other !== item && label(other) === label(item));
        option.textContent = duplicateLabel && item.window.currency ? `${label(item)} · ${item.window.currency}` : label(item);
        const description = `${label(item)} · ${value}`;
        option.setAttribute('aria-label', description);
        option.setAttribute('aria-pressed', String(item === entry));
        if (nonActivating) option.addEventListener('mousedown', event => event.preventDefault());
        option.addEventListener('click', () => {
          // Clicking the visible fallback also replaces the saved preference.
          rememberWindow?.(payload.provider, item.key);
          if (selected === item.key) return;
          const restoreFocus = !nonActivating && document.activeElement === option;
          selected = item.key; hoveredBucket = '';
          if (onSelect) onSelect();
          else render();
          if (restoreFocus) selector.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
        });
        if (item === entry) $('quota').textContent = description;
        selector.append(option);
      }
      const bounds = model.trendBounds(entry.window, Date.now(), payload.provider);
      const spent = unit(entry) !== 'pp' && entry.balance === false;
      $('trend-heading').textContent = bounds.cycle ? t(spent ? 'trendSpent' : 'trend') : t(spent ? 'trendSpentRecent' : 'trendRecent', { count: 14 });
      const money = window.TokenMonitorLimitBalanceDisplay;
      const rawAmount = entry.window.metric === 'spend' ? entry.window.used : entry.window.remaining;
      const hasBalance = ['credits', 'spend'].includes(entry.window.metric) && unit(entry) === 'pp' && typeof rawAmount === 'number';
      $('balance').hidden = !hasBalance;
      $('balance').textContent = hasBalance ? [money.formatMoney(rawAmount, entry.window.currency || 'credits'),
        ...(entry.window.limit > 0 ? [money.formatMoney(entry.window.limit, entry.window.currency || 'credits')] : [])].join(' / ') : '';
      $('reset').textContent = entry.window.resetsAt ? t('resetAt', { time: date(entry.window.resetsAt, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }) : '';
      $('updated').textContent = payload.updatedAt ? date(payload.updatedAt, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
      $('distribution-heading').textContent = t('distribution');
      $('empty').textContent = t('empty');
      $('notice').textContent = t('notice');
      $('error').hidden = payload.persistent !== false;
      $('error').textContent = t('persistenceError');
      drawDistribution(entry);
      drawTrend();
    }

    $('bars').addEventListener('pointerleave', () => {
      hoveredBucket = '';
      restoreReading();
      for (const bar of $('bars').children) bar.classList.remove('is-hovered');
    });

    function update(next, { opening = false } = {}) {
      const accountChanged = payload?.key !== next.key || payload?.source !== next.source;
      if (opening || accountChanged || !next.windows.some(entry => entry.key === selected)) {
        selected = next.windows.find(entry => entry.key === next.preferredWindow)?.key
          || next.windows.find(entry => entry.window.kind === 'weekly')?.key
          || next.windows[0]?.key || '';
        hoveredBucket = '';
      }
      if (opening) hoveredBucket = '';
      payload = next;
      render();
    }

    return { element, trend: $('trend'), drawTrend, update };
  }
  window.TokenMonitorLimitsHistoryView = { create };
})();
