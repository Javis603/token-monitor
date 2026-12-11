'use strict';

// Visual pieces the subscription surfaces share — the widget page, its Home
// module, Settings and the Dashboard tab — so a service reads the same wherever
// it appears: a brand tile, a cycle ring, a runway of the next charges, a month
// calendar, a plan-history bar and a service picker. Builders only; every
// caller owns its own data, text and actions.
(function exposeSubscriptionUi(root, factory) {
  const node = typeof module === 'object' && module.exports;
  const api = factory(node ? require('../../shared/subscriptionText') : root.TokenMonitorSubscriptionText);
  if (node) module.exports = api;
  if (root) root.TokenMonitorSubscriptionUi = api;
})(typeof window !== 'undefined' ? window : globalThis, function createSubscriptionUi(subscriptionText) {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const graphemes = new Intl.Segmenter();

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null && text !== '') node.textContent = String(text);
    return node;
  }

  function parseHex(hex) {
    const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!match) return null;
    const value = match[1].length === 3 ? match[1].split('').map((c) => c + c).join('') : match[1];
    return [0, 2, 4].map((offset) => parseInt(value.slice(offset, offset + 2), 16));
  }

  // A brand colour that would vanish on a dark surface (Cursor, OpenCode, the
  // GitHub mark) is not a colour worth tinting with; those services read in ink.
  function usableBrandColor(hex) {
    const rgb = parseHex(hex);
    if (!rgb) return '';
    const [r, g, b] = rgb.map((channel) => {
      const c = channel / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    const luminance = (0.2126 * r) + (0.7152 * g) + (0.0722 * b);
    return luminance < 0.045 ? '' : `#${rgb.map((c) => c.toString(16).padStart(2, '0')).join('')}`;
  }

  function setBrand(node, color, custom = false) {
    const brand = serviceBrandColor(color, custom);
    if (brand) node.style.setProperty('--sub-brand', brand);
    else node.classList.add('is-ink');
    return node;
  }

  // Explicit custom colors also work near black. Built-in near-black brands
  // still use the existing neutral treatment.
  function serviceBrandColor(color, custom = false) {
    return custom && /^#[0-9a-f]{6}$/i.test(color) ? color : usableBrandColor(color);
  }

  // The service's glyph on a quiet tint of its brand, with its first grapheme
  // as the fallback when it has no glyph.
  function brandTile({ iconClass = '', customIcon = '', customIconMonochrome = false, color = '', customColor = false, label = '', size = 'md' } = {}) {
    const tile = el('span', `subs-tile subs-tile--${size}`);
    tile.setAttribute('aria-hidden', 'true');
    setBrand(tile, color, customColor);
    const initial = () => el('span', 'subs-tile-initial',
      graphemes.segment(String(label || '?').trim())[Symbol.iterator]().next().value?.segment?.toUpperCase() || '?');
    if (iconClass) tile.append(el('span', `subs-tile-glyph ${iconClass}`));
    else if (customIcon.startsWith('symbol:')) {
      const glyph = el('span', 'subs-tile-glyph subs-tile-symbol');
      glyph.dataset.icon = customIcon.slice('symbol:'.length);
      tile.append(glyph);
    } else if (customIcon.startsWith('emoji:')) {
      tile.append(el('span', 'subs-tile-emoji', customIcon.slice('emoji:'.length)));
    } else if (customIcon.startsWith('data:image/png;base64,')) {
      const image = el('img', 'subs-tile-image');
      image.alt = '';
      const logo = customIconMonochrome ? el('span', 'subs-tile-image-mask') : image;
      if (customIconMonochrome) {
        logo.style.maskImage = `url(${JSON.stringify(customIcon)})`;
        logo.append(image);
      }
      image.addEventListener('error', () => logo.replaceWith(initial()), { once: true });
      image.src = customIcon;
      tile.append(logo);
    } else tile.append(initial());
    return tile;
  }

  // A single heading tile is enough until the records have different looks.
  function hasDistinctRecordAppearance(group, brandColors) {
    if (group.records.length < 2) return false;
    const lead = group.records[0].subscription;
    const leadColor = subscriptionText.serviceColor(lead, brandColors);
    return group.records.some(({ subscription }) =>
      subscription.customIcon !== lead.customIcon
      || subscription.customIconMonochrome !== lead.customIconMonochrome
      || subscriptionText.serviceColor(subscription, brandColors) !== leadColor);
  }

  // Overlapping tiles for a day that holds several services.
  function tileStack(tiles, max = 3) {
    const stack = el('span', 'subs-tile-stack');
    for (const tile of tiles.slice(0, max)) stack.append(tile);
    if (tiles.length > max) stack.append(el('span', 'subs-tile-more', `+${tiles.length - max}`));
    return stack;
  }

  function avatar(text, color) {
    const node = el('span', 'subs-avatar', String(text || '?').trim().charAt(0).toUpperCase() || '?');
    node.setAttribute('aria-hidden', 'true');
    return setBrand(node, color);
  }

  // A neutral tag. Tone only changes it where the meaning is a state worth
  // noticing (a balance ledger, something to fix, something over).
  function planTag(text, tone = '') {
    return el('span', `subs-tag${tone ? ` is-${tone}` : ''}`, text);
  }

  // How far through the current cycle a plan is, with the days left inside. A
  // plan not started yet draws a broken track around the days until it starts;
  // a finished one an empty track around a stop mark, so every record keeps its
  // state in the same place at the end of its row.
  function cycleRing({ fraction = 0, label = '', urgent = false, ended = false, scheduled = false, quiet = false, color = '', title = '' } = {}) {
    const ring = el('span', `subs-ring${urgent ? ' is-urgent' : ''}${ended ? ' is-ended' : ''}${scheduled ? ' is-scheduled' : ''}${quiet ? ' is-quiet' : ''}`);
    setBrand(ring, color);
    if (title) ring.setAttribute('aria-label', title);
    else ring.setAttribute('aria-hidden', 'true');
    const radius = 10.5;
    const circumference = 2 * Math.PI * radius;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 26 26');
    svg.setAttribute('aria-hidden', 'true');
    const track = document.createElementNS(SVG_NS, 'circle');
    const arc = document.createElementNS(SVG_NS, 'circle');
    for (const circle of [track, arc]) {
      circle.setAttribute('cx', '13');
      circle.setAttribute('cy', '13');
      circle.setAttribute('r', String(radius));
    }
    track.setAttribute('class', 'subs-ring-track');
    arc.setAttribute('class', 'subs-ring-arc');
    const clamped = ended || scheduled || quiet ? 0 : Math.max(0, Math.min(1, Number(fraction) || 0));
    arc.setAttribute('stroke-dasharray', circumference.toFixed(2));
    arc.setAttribute('stroke-dashoffset', (circumference * (1 - clamped)).toFixed(2));
    svg.append(track, arc);
    const text = el('span', 'subs-ring-label', label);
    const textLen = String(label).length;
    if (textLen > 3) text.classList.add('is-xlong');
    else if (textLen > 2) text.classList.add('is-long');
    ring.append(svg, text);
    return ring;
  }

  // One line across a total, a segment per share.
  function shareBar(segments) {
    const bar = el('div', 'subs-share');
    bar.setAttribute('aria-hidden', 'true');
    for (const segment of segments) {
      if (!(segment.weight > 0)) continue;
      const part = el('span', 'subs-share-seg');
      part.style.flexGrow = String(segment.weight);
      setBrand(part, segment.color, segment.customColor);
      bar.append(part);
    }
    return bar;
  }

  // Months as columns, each stacked by service in its brand colour. Only the
  // current month carries its figure; the others show theirs on hover or focus,
  // so a year of bars stays a shape rather than a wall of numbers.
  function spendBars({ columns = [], ariaLabel = '' } = {}) {
    const chart = el('div', 'subs-bars');
    if (ariaLabel) {
      chart.setAttribute('role', 'img');
      chart.setAttribute('aria-label', ariaLabel);
    }
    const max = Math.max(1, ...columns.map((column) => column.value || 0));
    for (const column of columns) {
      const col = el('div', `subs-bars-col${column.current ? ' is-current' : ''}`);
      col.append(el('span', 'subs-bars-val', column.valueText || ''));
      const track = el('div', 'subs-bars-track');
      const stack = el('div', 'subs-bars-stack');
      stack.style.height = `${column.value > 0 ? Math.max(2, (column.value / max) * 100) : 0}%`;
      for (const segment of column.segments || []) {
        if (!(segment.weight > 0)) continue;
        const part = el('span', 'subs-bars-seg');
        part.style.flexGrow = String(segment.weight);
        setBrand(part, segment.color, segment.customColor);
        stack.append(part);
      }
      track.append(stack);
      col.append(track, el('span', 'subs-bars-label', column.label || ''));
      chart.append(col);
    }
    return chart;
  }

  // The next few weeks as a line: today at the left, a pin per charge day.
  // Charges a day or two apart share a pin so tiles never collide.
  function runway({ items = [], horizonDays = 30, todayLabel = '', ticks = [], ariaLabel = '' } = {}) {
    const track = el('div', 'subs-runway');
    if (ariaLabel) {
      track.setAttribute('role', 'img');
      track.setAttribute('aria-label', ariaLabel);
    }
    track.append(el('span', 'subs-runway-line'), el('span', 'subs-runway-today'));
    const position = (days) => `${Math.max(0, Math.min(1, days / horizonDays)) * 100}%`;
    const pins = [];
    const mergeSpan = Math.max(1, Math.round(horizonDays / 14));
    for (const item of [...items].sort((a, b) => a.days - b.days)) {
      const last = pins[pins.length - 1];
      if (last && item.days - last.days <= mergeSpan) last.tiles.push(...item.tiles);
      else pins.push({ days: item.days, tiles: [...item.tiles], urgent: item.urgent });
    }
    for (const pin of pins) {
      const node = el('span', `subs-runway-pin${pin.urgent ? ' is-urgent' : ''}`);
      node.style.left = position(pin.days);
      node.append(tileStack(pin.tiles));
      track.append(node);
    }
    const labels = el('div', 'subs-runway-ticks');
    if (todayLabel) {
      const today = el('span', 'subs-runway-tick is-start', todayLabel);
      today.style.left = '0%';
      labels.append(today);
    }
    for (const tick of ticks) {
      const node = el('span', `subs-runway-tick${tick.days >= horizonDays ? ' is-end' : ''}`, tick.label);
      node.style.left = position(tick.days);
      labels.append(node);
    }
    const wrap = el('div', 'subs-runway-wrap');
    wrap.append(track, labels);
    return wrap;
  }

  function pad(value) {
    return String(value).padStart(2, '0');
  }

  function isoDate(year, month, day) {
    return `${year}-${pad(month)}-${pad(day)}`;
  }

  // Weekday initials in the viewer's language, starting on `weekStart`
  // (0 = Sunday, 1 = Monday).
  function weekdayLabels(locale, weekStart = 1) {
    const format = new Intl.DateTimeFormat(locale || undefined, { weekday: 'narrow', timeZone: 'UTC' });
    // 2024-01-07 was a Sunday.
    return Array.from({ length: 7 }, (_, index) => format.format(new Date(Date.UTC(2024, 0, 7 + ((index + weekStart) % 7)))));
  }

  function monthTitle(locale, year, month) {
    return new Intl.DateTimeFormat(locale || undefined, { year: 'numeric', month: 'long', timeZone: 'UTC' })
      .format(new Date(Date.UTC(year, month - 1, 1)));
  }

  // A month grid with the services that charge on each day. `events` maps an
  // ISO date to the tiles drawn in that cell; past days are quieter, projected
  // ones are as they will be.
  function monthCalendar({
    year, month, today = '', locale = '', weekStart = 1, events = new Map(),
    selected = '', onPrev = null, onNext = null, onSelect = null, prevLabel = '', nextLabel = '', compact = false
  }) {
    const calendar = el('div', `subs-cal${compact ? ' is-compact' : ''}`);
    const head = el('div', 'subs-cal-head');
    head.append(el('span', 'subs-cal-title', monthTitle(locale, year, month)));
    const nav = el('span', 'subs-cal-nav');
    for (const [label, handler, glyph] of [[prevLabel, onPrev, 'prev'], [nextLabel, onNext, 'next']]) {
      if (!handler) continue;
      const button = el('button', `subs-cal-step is-${glyph}`);
      button.type = 'button';
      if (label) button.setAttribute('aria-label', label);
      button.addEventListener('click', handler);
      nav.append(button);
    }
    head.append(nav);
    const grid = el('div', 'subs-cal-grid');
    grid.setAttribute('role', 'grid');
    for (const label of weekdayLabels(locale, weekStart)) grid.append(el('span', 'subs-cal-dow', label));
    const first = new Date(Date.UTC(year, month - 1, 1));
    const lead = (first.getUTCDay() - weekStart + 7) % 7;
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const cells = Math.ceil((lead + days) / 7) * 7;
    for (let index = 0; index < cells; index += 1) {
      const day = index - lead + 1;
      if (day < 1 || day > days) {
        grid.append(el('span', 'subs-cal-cell is-outside'));
        continue;
      }
      const date = isoDate(year, month, day);
      const marks = events.get(date) || [];
      const cell = el(onSelect && marks.length ? 'button' : 'span', 'subs-cal-cell');
      if (cell.tagName === 'BUTTON') {
        cell.type = 'button';
        cell.addEventListener('click', () => onSelect(date));
      }
      if (today && date < today) cell.classList.add('is-past');
      if (date === today) cell.classList.add('is-today');
      if (date === selected) cell.classList.add('is-selected');
      if (marks.length) cell.classList.add('has-events');
      cell.dataset.date = date;
      cell.append(el('span', 'subs-cal-day', day));
      if (marks.length) cell.append(tileStack(marks.map((mark) => mark.tile), compact ? 2 : 3));
      grid.append(cell);
    }
    calendar.append(head, grid);
    return calendar;
  }

  // A record's plans, newest first, on a rail. The open plan holds `detail`
  // (its fields, moved in rather than rebuilt so typing keeps its focus); the
  // others are one-line summaries that open on press.
  function periodTimeline({ items = [], openId = '', detail = null, onOpen = null, color = '', readOnly = false } = {}) {
    const list = el('div', `subs-plans${readOnly ? ' is-static' : ''}`);
    setBrand(list, color);
    for (const item of items) {
      const open = item.id === openId;
      const card = el('div', `subs-plan${open ? ' is-open' : ''}${item.live ? ' is-live' : ''}`);
      card.dataset.periodId = item.id;
      const head = el(open || readOnly ? 'div' : 'button', 'subs-plan-head');
      if (!open && !readOnly) {
        head.type = 'button';
        head.addEventListener('click', () => onOpen?.(item.id));
      }
      head.append(el('span', 'subs-plan-dot'), el('span', 'subs-plan-text'), el('span', 'subs-plan-price'));
      fillPeriodHead(head, item);
      card.append(head);
      if (open && detail) card.append(detail);
      list.append(card);
    }
    return list;
  }

  function fillPeriodHead(head, item) {
    const text = head.querySelector('.subs-plan-text');
    text.replaceChildren(el('span', 'subs-plan-title', item.title), el('span', 'subs-plan-dates', item.dates));
    head.querySelector('.subs-plan-price').textContent = item.price || '';
  }

  // Rewrites the open plan's summary while its fields are being typed in.
  function refreshPeriodTimeline(list, items) {
    if (!list) return;
    for (const item of items) {
      const card = [...list.children].find((node) => node.dataset.periodId === item.id);
      if (!card) continue;
      card.classList.toggle('is-live', Boolean(item.live));
      fillPeriodHead(card.querySelector('.subs-plan-head'), item);
    }
  }

  // A record read at a glance: label on the left, value on the right, and an
  // optional quiet action at the end of the row it concerns. Earlier plans, when
  // there are any, follow as a static rail.
  function summarySheet({ rows = [], actions = {}, plans = [], plansLabel = '', color = '' } = {}) {
    const sheet = el('div', 'subs-sheet subs-summary');
    for (const row of rows) {
      const line = el('div', `subs-sheet-row${row.muted ? ' is-muted' : ''}${row.urgent ? ' is-urgent' : ''}`);
      line.dataset.key = row.key;
      line.append(el('span', 'subs-sheet-label', row.label), el('span', 'subs-sheet-value', row.value));
      const action = actions[row.key];
      if (action) {
        const button = el('button', 'subs-sheet-link', action.label);
        button.type = 'button';
        if (action.icon) button.dataset.icon = action.icon;
        button.addEventListener('click', action.onClick);
        line.append(button);
      }
      sheet.append(line);
    }
    if (plans.length > 0) {
      const line = el('div', 'subs-sheet-row is-stacked');
      line.append(el('span', 'subs-sheet-label', plansLabel));
      line.append(periodTimeline({ items: plans, color, readOnly: true }));
      sheet.append(line);
    }
    return sheet;
  }

  // Buttons acting as a radio group, for choices short enough to sit side by side.
  /**
   * @param {{ options?: {value: string, label: string}[], value?: string,
   *   onChange?: ((value: string) => void) | null, label?: string, className?: string }} [config]
   */
  function segmented({ options = [], value = '', onChange = null, label = '', className = '' } = {}) {
    const group = el('div', `subs-seg${className ? ` ${className}` : ''}`);
    group.setAttribute('role', 'radiogroup');
    if (label) group.setAttribute('aria-label', label);
    for (const option of options) {
      const button = el('button', 'subs-seg-btn', option.label);
      button.type = 'button';
      button.setAttribute('role', 'radio');
      const on = option.value === value;
      button.setAttribute('aria-checked', on ? 'true' : 'false');
      button.tabIndex = on ? 0 : -1;
      if (on) button.classList.add('is-on');
      button.addEventListener('click', () => onChange?.(option.value));
      group.append(button);
    }
    group.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      const buttons = [...group.querySelectorAll('.subs-seg-btn')];
      const index = buttons.indexOf(document.activeElement);
      if (index < 0) return;
      event.preventDefault();
      const next = buttons[(index + (event.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length];
      next.focus();
      next.click();
    });
    return group;
  }

  // Step one of adding: pick the service. Services with a signed-in account
  // come first with how many accounts were found, then everything else.
  function pickerGrid({ sections = [], onPick = null, searchLabel = '', emptyLabel = '' } = {}) {
    const picker = el('div', 'subs-picker');
    const grids = [];
    if (searchLabel) {
      // The settings list search: the same field, icon and clear glyph.
      const field = el('div', 'settings-list-search');
      const search = el('input', 'settings-list-search-input');
      search.type = 'search';
      search.autocomplete = 'off';
      search.spellcheck = false;
      search.placeholder = searchLabel;
      search.setAttribute('aria-label', searchLabel);
      search.addEventListener('input', () => {
        const query = search.value.trim().toLowerCase();
        let shown = 0;
        for (const { heading, grid } of grids) {
          let visible = 0;
          for (const tile of grid.children) {
            const match = !query || tile.dataset.search.includes(query) || tile.classList.contains('is-custom');
            tile.classList.toggle('hidden', !match);
            if (match && !tile.classList.contains('is-custom')) visible += 1;
          }
          heading.classList.toggle('hidden', visible === 0 && Boolean(query));
          grid.classList.toggle('hidden', visible === 0 && Boolean(query) && !grid.querySelector('.is-custom'));
          shown += visible;
        }
        empty.classList.toggle('hidden', shown > 0 || !query);
      });
      field.append(search);
      picker.append(field);
    }
    for (const section of sections) {
      if (!section.items.length) continue;
      const heading = el('div', 'subs-picker-heading', section.label);
      const grid = el('div', 'subs-picker-grid');
      for (const item of section.items) {
        const tile = el('button', `subs-picker-item${item.selected ? ' is-selected' : ''}${item.custom ? ' is-custom' : ''}`);
        tile.type = 'button';
        tile.dataset.value = item.id;
        tile.dataset.search = String(item.label || '').toLowerCase();
        tile.setAttribute('aria-pressed', item.selected ? 'true' : 'false');
        tile.append(item.tile, el('span', 'subs-picker-name', item.label));
        if (item.badge) tile.append(el('span', 'subs-picker-badge', item.badge));
        tile.addEventListener('click', () => onPick?.(item.id));
        grid.append(tile);
      }
      grids.push({ heading, grid });
      picker.append(heading, grid);
    }
    const empty = el('div', 'subs-picker-empty hidden', emptyLabel);
    picker.append(empty);
    return picker;
  }

  // One row of a record's account picker. An account free for this kind of
  // record is a radio; one that already holds such a record is the way to that
  // record instead — offering it as a choice only to refuse it on save is a trap.
  // `tile` absent marks the "don't bind" row.
  function accountOption({ tile, name, hint, checked = false, record = false, openLabel = '', onSelect, onOpen }) {
    const button = el('button', `subscription-account-option${tile ? '' : ' is-none'}${record ? ' is-record' : ''}`);
    button.type = 'button';
    if (record) {
      button.setAttribute('aria-label', [openLabel, hint].filter(Boolean).join(' · '));
    } else {
      button.setAttribute('role', 'radio');
      button.setAttribute('aria-checked', String(checked));
    }
    if (tile) button.append(tile);
    button.append(el('span', 'subscription-account-name', name));
    if (hint) button.append(el('span', 'subscription-account-hint', hint));
    const mark = el('span', record ? 'subscription-account-go' : 'subscription-account-radio');
    mark.setAttribute('aria-hidden', 'true');
    button.append(mark);
    button.addEventListener('click', () => (record ? onOpen : onSelect)?.());
    return button;
  }

  // Free accounts first, then the ones that already hold a record, then "don't bind".
  function accountOptionRank(button) {
    if (button.classList.contains('is-none')) return 2;
    return button.classList.contains('is-record') ? 1 : 0;
  }

  // Shows or hides a block by easing its height on the accordion timing used
  // across the app (250 ms, standard curve), instead of cutting. The `.hidden`
  // class stays the source of truth; a reversal mid-way starts from where the
  // block is. Inside a flex or grid column the parent's gap opens with it.
  //
  // A block being shown is measured once the caller has finished the change it
  // is part of (a microtask, still before the frame is painted): rows moved in
  // or rendered after asking count towards the height it opens to, instead of
  // landing as a jump when it ends. A block being hidden starts from what is
  // on screen when asked, before rows are moved out of it. A block being shown
  // loses `.hidden` at once, so it can take focus straight away.
  const reveals = new WeakMap();
  function reveal(node, show, { animate = true } = {}) {
    const running = reveals.get(node);
    const visible = running ? running.show : !node.classList.contains('hidden');
    if (visible === show) return;
    const window = node.ownerDocument?.defaultView;
    if (!animate || !node.isConnected || typeof node.animate !== 'function' || !window) {
      running?.animation?.cancel();
      reveals.delete(node);
      node.classList.toggle('hidden', !show);
      return;
    }
    // Asked again before it was measured: it just plays towards the latest.
    if (running && !running.animation) {
      running.show = show;
      if (show) node.classList.remove('hidden');
      return;
    }
    const style = window.getComputedStyle(node);
    const from = running || !show
      ? { height: `${node.getBoundingClientRect().height}px`, opacity: style.opacity, marginTop: style.marginTop, marginBottom: style.marginBottom, paddingTop: style.paddingTop, paddingBottom: style.paddingBottom, borderTopWidth: style.borderTopWidth, borderBottomWidth: style.borderBottomWidth }
      : null;
    running?.animation.cancel();
    const entry = { show, from, wasVisible: !node.classList.contains('hidden'), animation: null };
    if (show) node.classList.remove('hidden');
    reveals.set(node, entry);
    queueMicrotask(() => playReveal(node, entry, window));
  }

  function playReveal(node, entry, window) {
    if (reveals.get(node) !== entry) return;
    const { show, from } = entry;
    // Shown and hidden again (or the reverse) within one change: nothing moves.
    if ((!from && show === entry.wasVisible) || !node.isConnected) {
      reveals.delete(node);
      node.classList.toggle('hidden', !show);
      return;
    }
    node.classList.remove('hidden');
    const settled = window.getComputedStyle(node);
    const margin = parseFloat(settled.marginTop) || 0;
    // Rows keep a min-height and padding; both fold away with the height.
    const box = ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth'];
    const openBox = Object.fromEntries(box.map((key) => [key, settled[key]]));
    const closedBox = Object.fromEntries(box.map((key) => [key, '0px']));
    const parent = node.parentElement;
    const parentDisplay = parent ? window.getComputedStyle(parent) : null;
    const gap = parentDisplay && /flex|grid/.test(parentDisplay.display) ? parseFloat(parentDisplay.rowGap) || 0 : 0;
    /** @param {'previousElementSibling' | 'nextElementSibling'} step */
    const shownSibling = (step) => {
      let sibling = node[step];
      while (sibling && !sibling.getClientRects().length) sibling = sibling[step];
      return sibling;
    };
    // The gap the block takes up goes with it: the one above it, or, when it
    // leads its group, the one below.
    const gapAbove = shownSibling('previousElementSibling') ? gap : 0;
    const gapBelow = !gapAbove && shownSibling('nextElementSibling') ? gap : 0;
    const marginBottom = parseFloat(settled.marginBottom) || 0;
    const frame = { boxSizing: 'border-box', minHeight: '0px', overflow: 'hidden' };
    const closed = { ...frame, ...closedBox, height: '0px', opacity: 0, marginTop: `${margin - gapAbove}px`, marginBottom: `${marginBottom - gapBelow}px` };
    const open = { ...frame, ...openBox, height: `${node.getBoundingClientRect().height}px`, opacity: 1, marginTop: `${margin}px`, marginBottom: `${marginBottom}px` };
    const animation = node.animate([{ ...(show ? closed : open), ...from }, show ? open : closed], {
      duration: 250,
      easing: 'cubic-bezier(0.4, 0, 0.2, 1)',
      fill: 'forwards'
    });
    entry.animation = animation;
    animation.onfinish = () => {
      if (reveals.get(node) !== entry) return;
      reveals.delete(node);
      node.classList.toggle('hidden', !show);
      animation.cancel();
    };
  }

  // A quiet row that folds a run of rows away under a count, turning the app's
  // disclosure chevron; the rows ease open and shut through `reveal` rather
  // than the page being redrawn. The caller places both nodes and keeps the
  // open state across redraws through `onToggle`.
  function foldSection({ label = '', lead = null, open = false, className = '', onToggle = null, reducedMotion = null } = {}) {
    const toggle = el('button', `subs-fold${className ? ` ${className}` : ''}`);
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(open));
    const text = el('span', 'subs-fold-label');
    if (lead) text.append(lead);
    text.append(el('span', 'subs-fold-text', label));
    const chevron = el('span', 'cursor-disclosure-icon subs-fold-chevron');
    chevron.setAttribute('aria-hidden', 'true');
    toggle.append(text, chevron);
    const body = el('div', `subs-fold-body${open ? '' : ' hidden'}`);
    toggle.addEventListener('click', () => {
      const next = toggle.getAttribute('aria-expanded') !== 'true';
      toggle.setAttribute('aria-expanded', String(next));
      reveal(body, next, { animate: reducedMotion?.() !== true });
      onToggle?.(next);
    });
    return { toggle, body };
  }

  // Static ghost service card matching the populated card anatomy so empty
  // states keep the page's geometry without pulsing or faking data.
  function ghostServiceCard({ size = 'md', rows = 2, className = '' } = {}) {
    const card = el('section', ['subs-card', 'subs-service', 'is-ghost', className].filter(Boolean).join(' '));
    card.setAttribute('aria-hidden', 'true');
    const head = el('div', 'subs-row subs-service-head');
    const tile = el('span', `subs-tile${size === 'md' ? '' : ` subs-tile--${size}`} is-ghost-tile`);
    const headMain = el('span', 'subs-row-main');
    headMain.append(el('span', 'ghost-bar is-name'), el('span', 'ghost-bar is-sub'));
    const headReading = el('span', 'subs-row-reading');
    headReading.append(el('span', 'ghost-bar is-num'), el('span', 'ghost-bar is-num-sm'));
    head.append(tile, headMain, headReading);
    card.append(head);
    for (let i = 0; i < rows; i += 1) {
      const row = el('div', 'subs-row subs-acc');
      const main = el('span', 'subs-row-main');
      main.append(el('span', 'ghost-bar is-title'), el('span', 'ghost-bar is-sub'));
      const end = el('span', 'subs-row-end');
      const reading = el('span', 'subs-row-reading');
      reading.append(el('span', 'ghost-bar is-num'));
      end.append(reading, el('span', 'subs-ring-ghost'));
      row.append(main, end);
      card.append(row);
    }
    return card;
  }

  return {
    accountOption,
    accountOptionRank,
    avatar,
    brandTile,
    cycleRing,
    el,
    foldSection,
    ghostServiceCard,
    isoDate,
    monthCalendar,
    monthTitle,
    periodTimeline,
    pickerGrid,
    planTag,
    refreshPeriodTimeline,
    reveal,
    runway,
    segmented,
    shareBar,
    spendBars,
    summarySheet,
    tileStack,
    usableBrandColor,
    hasDistinctRecordAppearance,
    serviceBrandColor,
    weekdayLabels
  };
});
