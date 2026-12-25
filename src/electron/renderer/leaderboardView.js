// @ts-check
'use strict';

(function exposeLeaderboardView(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) /** @type {any} */ (root).TokenMonitorLeaderboardView = api;
})(typeof window !== 'undefined' ? window : null, function createLeaderboardViewApi() {
  const SORTS = ['tokens', 'cost'];
  /** @type {[number, string][]} */
  const PACES = [[0, 'auto'], [3600, 'hour'], [6 * 3600, 'sixHours'], [24 * 3600, 'day']];
  const SCOPES = ['all', 'near', 'following'];
  const PAGE_SIZE = 50;
  // The service rebuilds its boards every minute.
  const STALE_MS = 60_000;
  // Right after an upload the ranking on screen is older than it; the next one follows within a minute.
  const RANKING_WAIT_MS = 5 * 60_000;
  const RANKING_SOON_MS = 15_000;
  const HEATMAP_DAYS = 182;
  // As far back as the service lists single days.
  const WIDE_HEATMAP_DAYS = 369;
  const RISE = { width: 200, height: 48 };
  const FOLLOWING_KEY = 'token-monitor:leaderboard-following';
  const STATS = ['dashboard.stat.totalTokens', 'dashboard.stat.totalCost', 'trends.activeDays', 'trends.currentStreak', 'trends.longestStreak', 'trends.peakDay', 'dashboard.stat.favoriteModel', 'dashboard.stat.messages'];

  /**
   * @typedef {{ name: string, tokens: number, cost: number }} Share
   * @typedef {{
   *   source: string, local: boolean, name: string, included: boolean, days: number, firstDate: string, tokens: number, cost: number, allTime?: number[],
   *   withoutPast: { tokens: number, cost: number }, latest: { date: string, exact: object, tools: Share[], models: Share[] } | null
   * }} Device
   */

  /**
   * What has no public name is many things at once, so it comes last at any size.
   * @param {Share[]} rows
   */
  const restLast = rows => [...rows].sort((a, b) => Number(a.name === 'other') - Number(b.name === 'other'));

  /**
   * The newest day across the devices that count, added up the way the board shows it.
   * @param {Device[]} devices
   */
  function latestDay(devices, from = '') {
    const days = devices.flatMap(device => (device.included && device.latest && device.latest.date >= from ? [device.latest] : []));
    const date = days.map(day => day.date).sort().at(-1);
    if (!date) return null;
    /** @param {'tools' | 'models'} kind */
    const total = kind => {
      /** @type {Map<string, Share>} */
      const sums = new Map();
      for (const day of days) {
        if (day.date !== date) continue;
        for (const { name, tokens, cost } of day[kind]) {
          const sum = sums.get(name) || { name, tokens: 0, cost: 0 };
          sums.set(name, { name, tokens: sum.tokens + tokens, cost: sum.cost + cost });
        }
      }
      return restLast([...sums.values()].sort((a, b) => b.tokens - a.tokens));
    };
    return { date, tools: total('tools'), models: total('models') };
  }

  /**
   * The one message worth showing for a status, or ''.
   * @param {{ phase: string, error: string, status: string }} status
   */
  function noticeKey({ phase, error, status }) {
    if (phase === 'joining') return '';
    if (error === 'timeout') return 'leaderboard.errorTimeout';
    if (error === 'rejected') return 'leaderboard.errorRejected';
    if (phase === 'signed_out') return 'leaderboard.signedOut';
    if (phase === 'joined' && status === 'review') return 'leaderboard.underReview';
    if (phase === 'joined' && status !== 'ok') return 'leaderboard.hidden';
    return error ? 'leaderboard.errorUnavailable' : '';
  }

  /**
   * Costs are estimates in narrow columns, so from 100 up they drop the fraction.
   * @param {any} currencyApi @param {() => string} getCurrency
   */
  const costFormatter = (currencyApi, getCurrency) => (/** @type {number} */ usd) => {
    const currency = currencyApi.normalizeCurrency(getCurrency());
    const amount = currencyApi.convertUsd(usd, currency);
    return currencyApi.formatCurrencyAmount(amount, currency, amount >= 100 ? 0 : undefined);
  };

  /** Ranks are kept once a day, too few to draw today or this week. @param {string} period */
  const hasRankTrend = (period) => period === 'month' || period === 'all';

  /**
   * A smooth line through ranks, best rank on top. '' when there is nothing to connect.
   * @param {number[]} ranks @param {number} width @param {number} height
   */
  function rankLine(ranks, width, height) {
    if (ranks.length < 2) return '';
    const best = Math.min(...ranks);
    const span = Math.max(...ranks) - best;
    const points = ranks.map((rank, index) => [
      2 + index / (ranks.length - 1) * (width - 5),
      span ? 2.5 + (rank - best) / span * (height - 5) : height / 2
    ].map(value => Math.round(value * 10) / 10));
    return points.map(([x, y], index) => {
      if (!index) return `M${x},${y}`;
      const [px, py] = points[index - 1];
      const middle = Math.round((px + x) * 5) / 10;
      return `C${middle},${py} ${middle},${y} ${x},${y}`;
    }).join('');
  }

  /**
   * The leaderboard page: the ranking, one person, joining and managing. `wide` is the
   * Dashboard's version: a table instead of rows, and the period tabs inside the page.
   * @param {{
   *   document: Document, api: any, storage: Storage, charts: any, domApi: any,
   *   els: { panel: HTMLElement, headline: HTMLElement, tabs: HTMLElement, shell: HTMLElement, scroller?: HTMLElement },
   *   translate: (key: string, params?: object) => string, getLocale: () => string,
   *   counters: { animate: (el: HTMLElement, from: number, to: number) => void, cancel: (el: HTMLElement) => void },
   *   formatTokens: (value: number) => string, formatCost: (value: number) => string,
   *   formatFullTokens: (value: number) => string,
   *   toolLabel: (id: string) => string, toolColor: (id: string) => string, hasToolIcon: (id: string) => boolean,
   *   monthLabel: (label: string) => string, wide?: { onPaint: (tabs: HTMLElement) => void }, onStatus?: (status: any) => void, now?: () => number
   * }} options
   */
  function createLeaderboardView(options) {
    const { document, api, storage, charts, domApi, els, translate: t, getLocale, formatTokens, formatFullTokens, formatCost, wide, onStatus = () => {}, now = Date.now } = options;
    // The App's shared reconciler: a repaint changes only what differs, so pictures, focus
    // and running transitions stay. Listeners read what they need from data().
    const dom = domApi.create();
    const { data } = domApi;
    // The Dashboard's period tabs move into the page and look after themselves.
    if (wide) els.tabs.dataset.domIsland = 'periods';

    /** @type {any} */
    let status = { available: false, phase: 'out', error: '', status: 'ok' };
    /** @type {'board' | 'person' | 'join' | 'manage' | 'sent'} */
    let page = 'board';
    /** @type {'join' | 'manage'} Where the page about uploaded data goes back to. */
    let sentFrom = 'join';
    let shown = false;
    let period = 'month';
    let sort = 'tokens';
    let scope = 'all';
    /** @type {Map<string, any>} Boards by period, sort and scope; the last one stays while the next loads. */
    const boards = new Map();
    /** @type {Map<string, any[]>} This person and their neighbours, by period and sort. */
    const near = new Map();
    let boardError = false;
    /** @type {any} */
    let person = null;
    /** @type {HTMLDialogElement | null} In the Dashboard a person floats over the ranking instead of replacing it. */
    let float = null;
    let floatPeriod = period;
    /** @type {Device[] | null} */
    let devices = null;
    let previews = 0;
    const choices = { includePast: true };
    let failure = '';
    let confirming = /** @type {'' | 'signOut' | 'leave'} */ ('');
    let busy = false;
    /** @type {Map<number, Promise<string>>} */
    const pictures = new Map();
    /** @type {IntersectionObserver | null} */
    let moreObserver = null;
    /** @type {IntersectionObserver | null} */
    let stuckObserver = null;
    /** Whether this person's row in the App's list is out of sight. */
    let ownRowAway = false;
    let boardScroll = 0;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let rankingSoon;
    /** @type {{ parts: any, line: string, rank: number } | null} The open headline; it stays in place so its number can roll. */
    let standing = null;
    let lastRank = 0;
    /** Language, currency and units of the last paint. */
    let painted = '';
    /** @type {WeakMap<object, { node: HTMLElement, run: () => void, stamp: string }>} */
    const rowNodes = new WeakMap();

    /** The App's ranking scrolls under its tabs; every other page scrolls whole. @returns {HTMLElement} */
    const scroller = () => els.scroller || els.panel.querySelector('.leaderboard-list') || els.panel;
    const boardKey = () => `${period}|${sort}|${scope}`;
    const nearRows = () => near.get(`${period}|${sort}`) || [];
    const ownRow = () => nearRows().find(isMe);
    const following = () => {
      try {
        const saved = JSON.parse(storage.getItem(FOLLOWING_KEY) || '[]');
        return Array.isArray(saved) ? saved.filter(login => typeof login === 'string') : [];
      } catch {
        return [];
      }
    };

    /**
     * @param {string} tag @param {string} [className] @param {...(Node | string | null)} children
     * @returns {any}
     */
    function h(tag, className = '', ...children) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (tag === 'button') /** @type {HTMLButtonElement} */ (node).type = 'button';
      node.append(...children.filter(child => child !== null));
      return node;
    }

    /** @param {string} className @param {string} label @param {(event: MouseEvent) => void} run @param {...(Node | string | null)} children */
    function button(className, label, run, ...children) {
      const node = h('button', className, ...(children.length ? children : [label]));
      if (children.length) node.setAttribute('aria-label', label);
      data(node, run);
      node.addEventListener('click', (/** @type {MouseEvent} */ event) => data(node)(event));
      return node;
    }

    /** @param {number} width @param {number} height @param {number[]} ranks */
    function rankChart(width, height, ranks) {
      const path = rankLine(ranks, width, height);
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
      svg.setAttribute('class', 'leaderboard-trend');
      svg.setAttribute('aria-hidden', 'true');
      if (!path) return svg;
      const line = document.createElementNS(svg.namespaceURI, 'path');
      line.setAttribute('d', path);
      const end = document.createElementNS(svg.namespaceURI, 'circle');
      const [x, y] = (path.match(/([\d.]+),([\d.]+)$/) || []).slice(1);
      end.setAttribute('cx', x);
      end.setAttribute('cy', y);
      end.setAttribute('r', '2.2');
      svg.append(line, end);
      return svg;
    }

    /** @param {any} who @param {string} [size] */
    function avatar(who, size = '') {
      const face = h('span', '', (who.name || who.login || '?').slice(0, 1).toUpperCase());
      face.dataset.domIsland = `face-${who.id}`;
      const node = h('span', `leaderboard-avatar ${size}`, face);
      node.setAttribute('aria-hidden', 'true');
      if (!pictures.has(who.id)) pictures.set(who.id, api.leaderboard('avatar', who.id).catch(() => ''));
      void pictures.get(who.id)?.then(source => {
        if (!source) return pictures.delete(who.id);
        const image = document.createElement('img');
        image.src = source;
        image.alt = '';
        face.replaceChildren(image);
      });
      if (who.live) node.append(h('i', 'leaderboard-live'));
      return node;
    }

    /** @param {string} id */
    function toolIcon(id) {
      const icon = h('span', options.hasToolIcon(id) ? `row-icon row-icon-${id}` : 'dot');
      if (!options.hasToolIcon(id)) icon.style.background = options.toolColor(id);
      return icon;
    }

    /** @param {string} name */
    function modelIcon(name) {
      const vendor = charts.modelVendorFor(name);
      if (vendor && options.hasToolIcon(vendor)) return h('span', `row-icon row-icon-${vendor}`);
      const dot = h('span', 'dot');
      dot.style.background = name === 'other' ? 'var(--muted)' : charts.modelColor(name);
      return dot;
    }

    /** @param {string} date */
    function shortDate(date) {
      const [year, month, day] = date.split('-').map(Number);
      return new Date(year, month - 1, day).toLocaleDateString(getLocale(), { month: 'short', day: 'numeric' });
    }

    /** @param {number} time */
    function when(time) {
      const date = new Date(time);
      return date.toLocaleString(getLocale(), date.toDateString() === new Date(now()).toDateString()
        ? { hour: '2-digit', minute: '2-digit' }
        : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    }

    /** @param {any} row */
    const isMe = row => status.phase === 'joined' && row.id === status.id;
    /** @param {any} row */
    const nameOf = row => row.name || row.login;
    /** @param {any} row Two figures: the one being ranked, then its companion. */
    const figures = row => (sort === 'cost' ? [formatCost(row.cost), formatFullTokens(row.tokens)] : [formatFullTokens(row.tokens), formatCost(row.cost)]);
    /** @param {number} value A distance, short, in the unit people are ranked by. */
    const ranked = value => (sort === 'cost' ? formatCost : formatTokens)(value);
    const trendTitle = () => `${t('leaderboard.rankTrend')} · ${t(`leaderboard.sort.${sort}`)}`;

    function message() {
      const key = failure || noticeKey(status);
      if (!key) return null;
      const node = h('p', 'leaderboard-notice', t(key));
      node.setAttribute('role', 'status');
      return node;
    }

    // ---- Ranking ---------------------------------------------------------------

    /** @param {{ more?: boolean, force?: boolean }} [request] */
    async function loadBoard({ more = false, force = false } = {}) {
      const key = boardKey();
      const paged = scope === 'all';
      const held = boards.get(key);
      if (held?.loading || (!more && !force && held && now() - held.at < STALE_MS)) return;
      const place = `${period}|${sort}`;
      if (held) held.loading = true;
      else boards.set(key, { loading: true, rows: null });
      try {
        const offset = more ? held.end : 0;
        const next = await api.leaderboard('board', { period, sort, scope, offset, logins: following() });
        // Counted in places, because someone who just left the ranking is missing from the rows.
        const end = offset + PAGE_SIZE;
        const done = !paged || end >= next.people;
        const rows = more ? [...held.rows, ...next.rows.filter((/** @type {any} */ row) => !held.rows.some((/** @type {any} */ old) => old.id === row.id))] : next.rows;
        boards.set(key, more ? { ...held, rows, end, loading: false, done } : { ...next, end, at: now(), loading: false, done });
        if (!more) {
          // The ranks moved, so the other lists for this period and sort are out of date too.
          if (JSON.stringify(near.get(place)) !== JSON.stringify(next.near)) {
            for (const [other, board] of boards) if (other !== key && other.startsWith(`${place}|`)) board.at = 0;
          }
          near.set(place, next.near);
        }
        boardError = false;
      } catch {
        if (held?.rows) held.loading = false;
        else boards.delete(key);
        boardError = true;
      }
      if (key === boardKey() && page === 'board') paint();
      lookAgainSoon();
    }

    /** A new reading starts with the first page again, so it waits while someone is further down. */
    const readingOn = () => (boards.get(boardKey())?.rows?.length || 0) > PAGE_SIZE && scroller().scrollTop > 0;

    /** Waits for the first ranking that includes this person, so joining ends with a rank on screen. */
    function lookAgainSoon() {
      clearTimeout(rankingSoon);
      const builtAt = boards.get(boardKey())?.builtAt || 0;
      if (!shown || page !== 'board' || status.phase !== 'joined' || status.status !== 'ok' || ownRow()
        || builtAt >= status.lastUploadAt || now() - status.lastUploadAt > RANKING_WAIT_MS) return;
      rankingSoon = setTimeout(() => { if (shown && page === 'board' && !readingOn()) void loadBoard({ force: true }); }, RANKING_SOON_MS);
    }

    function headline() {
      const board = boards.get(boardKey());
      const label = (/** @type {string} */ text) => h('div', 'label-row', h('span', '', text));
      if (status.phase === 'joined') return ownHeadline(board);
      closeHeadline();
      dom.reconcileChildren(els.headline, [label('USERS'),
        h('div', 'leaderboard-mine', h('strong', 'total-number', board?.rows ? Number(board.people).toLocaleString('en-US') : boardError ? '—' : h('span', 'leaderboard-ghost-total ghost-fill')),
          status.phase === 'joining' ? button('leaderboard-join', t('leaderboard.waiting'), () => open('join'))
            : button('leaderboard-join', t(status.phase === 'signed_out' ? 'leaderboard.signInAgain' : 'leaderboard.joinShort'), () => open('join'))),
        message() || h('p', 'leaderboard-line', !board?.rows ? '\u00a0' : board.people ? t('leaderboard.total', { tokens: formatTokens(board.tokens), cost: formatCost(board.cost) }) : t('leaderboard.empty'))]);
    }

    /** @param {any} board */
    function ownHeadline(board) {
      const mine = ownRow();
      if (!standing) {
        const parts = { move: h('span'), rank: h('strong', 'total-number'), people: h('span', 'leaderboard-people'), chart: h('span', 'leaderboard-rise'), foot: h('div', 'leaderboard-foot') };
        standing = { parts, line: '', rank: 0 };
        dom.clear(els.headline);
        els.headline.append(h('div', 'label-row leaderboard-label', h('span', '', 'MY RANK'), parts.move, wide ? button('leaderboard-link', t('leaderboard.manage'), () => open('manage')) : ''),
          h('div', 'leaderboard-mine', parts.rank, parts.people, parts.chart), parts.foot);
      }
      const { parts } = standing;
      dom.reconcileChildren(parts.move, [move(mine?.move)].filter(node => node !== null));
      if (!mine) {
        options.counters.cancel(parts.rank);
        parts.rank.textContent = '—';
      } else if (standing.rank !== mine.rank) options.counters.animate(parts.rank, standing.rank || lastRank || mine.rank, mine.rank);
      standing.rank = mine?.rank || 0;
      lastRank = standing.rank || lastRank;
      parts.people.textContent = mine && board?.people ? `/ ${Number(board.people).toLocaleString('en-US')}` : '';
      const line = rankLine(mine?.trend || [], RISE.width, RISE.height);
      if (line !== standing.line) parts.chart.replaceChildren(...(line ? riseChart(line) : []));
      standing.line = line;

      // The place above, or for first place the one below.
      const rival = mine && nearRows().find((/** @type {any} */ row) => row.rank === (mine.rank - 1 || 2));
      const value = /** @type {'tokens' | 'cost'} */ (sort);
      const distance = !mine ? (board?.rows ? t('leaderboard.notRanked') : '\u00a0')
        : rival && t(mine.rank === 1 ? 'leaderboard.lead' : 'leaderboard.gap', { value: ranked(Math.abs(rival[value] - mine[value])), rank: rival.rank });
      dom.reconcileChildren(parts.foot, [message() || (distance ? h('p', 'leaderboard-line', distance) : null)].filter(node => node !== null));
    }

    function closeHeadline() {
      if (!standing) return;
      options.counters.cancel(standing.parts.rank);
      standing = null;
      dom.clear(els.headline);
    }

    /** The Home trend's area line, higher for a better rank, ending in today's dot. @param {string} line */
    function riseChart(line) {
      const { width, height } = RISE;
      const plot = h('span');
      plot.innerHTML = charts.areaLineSvg({ width, height, linePath: line, areaPath: `${line}V${height}H2Z` });
      const [x, y] = (line.match(/([\d.]+),([\d.]+)$/) || []).slice(1).map(Number);
      const dot = h('i');
      dot.style.left = `${x / width * 100}%`;
      dot.style.top = `${y / height * 100}%`;
      return [plot, dot];
    }

    /** @param {number | undefined} places */
    function move(places) {
      if (!places) return null;
      return h('span', `leaderboard-move ${places > 0 ? 'is-up' : ''}`, `${places > 0 ? '▲' : '▼'}${Math.abs(places)}`);
    }

    /** Without the columns that say how ranks moved. */
    const plain = () => (hasRankTrend(period) ? '' : ' is-plain');

    /** @param {any} row */
    function boardRow(row) {
      const [main, second] = figures(row);
      const node = button(`leaderboard-row${plain()}${isMe(row) ? ' is-me' : ''}`, `#${row.rank} ${nameOf(row)}, ${main}, ${second}`, () => openPerson(row),
        h('span', `leaderboard-rank${row.rank <= 3 ? ` is-top-${row.rank}` : ''}`, String(row.rank)), avatar(row),
        h('span', 'leaderboard-name', nameOf(row)), ...(plain() ? [] : [rankChart(44, 16, row.trend || [])]),
        h('span', 'leaderboard-figures', h('b', '', main), h('span', '', second)));
      node.style.setProperty('--leaderboard-tool', options.toolColor(row.tools[0]?.name));
      node.dataset.key = row.login;
      return node;
    }

    /** The same person as a table row. @param {any} row */
    function wideRow(row) {
      const node = button(`leaderboard-row is-wide${plain()}${isMe(row) ? ' is-me' : ''}`, `#${row.rank} ${nameOf(row)}, ${figures(row).join(', ')}`, () => openPerson(row),
        h('span', `leaderboard-rank${row.rank <= 3 ? ` is-top-${row.rank}` : ''}`, String(row.rank)), ...(plain() ? [] : [move(row.move) || h('span')]), avatar(row),
        h('span', 'leaderboard-who', h('b', '', nameOf(row)), h('span', '', `@${row.login}`)), ...(plain() ? [] : [rankChart(120, 22, row.trend || [])]), toolMix(row.tools),
        ...SORTS.map(id => h('span', `leaderboard-figure${id === sort ? ' is-sorted' : ''}`, id === 'cost' ? formatCost(row.cost) : formatFullTokens(row.tokens))));
      node.style.setProperty('--leaderboard-tool', options.toolColor(row.tools[0]?.name));
      node.dataset.key = row.login;
      return node;
    }

    /** One person's row, handed back as it is while it would read the same, so a longer list costs only its new rows. @param {any} row */
    function rowNode(row) {
      const stamp = `${sort}|${isMe(row)}|${painted}`;
      const held = rowNodes.get(row);
      const kept = held?.stamp === stamp && dom.resolve(held.node);
      if (kept && data(kept) === held.run) {
        held.node = kept;
        return kept;
      }
      const node = (wide ? wideRow : boardRow)(row);
      rowNodes.set(row, { node, run: data(node), stamp });
      return node;
    }

    /** @param {{ name: string, tokens: number }[]} tools */
    function toolMix(tools) {
      const bar = h('u', 'leaderboard-mix-bar', ...tools.map(({ name, tokens }) => {
        const part = h('i');
        part.style.flexGrow = String(tokens);
        part.style.setProperty('--leaderboard-tool', options.toolColor(name));
        return part;
      }));
      return h('span', 'leaderboard-mix', h('span', 'leaderboard-mix-icons', ...tools.slice(0, 3).map(({ name }) => toolIcon(name))), bar);
    }

    function columnHeads() {
      return h('div', `leaderboard-row is-wide is-head${plain()}`, h('span'), h('span'), h('span'), ...(plain() ? [] : [h('span'), h('span', '', t('leaderboard.rankTrend'))]), h('span', '', t('leaderboard.tools')),
        ...SORTS.map(id => {
          const head_ = button('leaderboard-column', `${t('leaderboard.sort')}: ${t(`leaderboard.sort.${id}`)}`, () => { if (sort !== id) choose(() => { sort = id; }); }, t(`leaderboard.sort.${id}`));
          head_.setAttribute('aria-pressed', String(sort === id));
          head_.dataset.key = id;
          return head_;
        }));
    }

    // The App's shared ghosts (styles.css): still when there is nothing, breathing while it loads.
    const ghost = (/** @type {string} */ kind) => h('span', `ghost-bar is-${kind}`);

    const ghostBars = () => h('div', 'ghost-list is-pending', ...Array.from({ length: 4 }, () => h('div', 'leaderboard-ghost-share is-ghost', ghost('name'), ghost('num'))));

    /** The places of a list that is loading or has nobody yet. @param {boolean} pending @param {boolean} [offered] whether first place is offered to a visitor */
    function places(pending, offered = false) {
      const lead = (/** @type {number} */ rank) => [h('span', `leaderboard-rank${rank <= 3 ? ` is-top-${rank}` : ''}`, String(rank)), ...(wide && !plain() ? [h('span')] : [])];
      const shape = `leaderboard-row${wide ? ' is-wide' : ''}${plain()}`;
      const first = offered ? [button(`${shape} is-open`, t('leaderboard.joinTitle'), () => open('join'), ...lead(1),
        h('span', 'leaderboard-avatar', h('span', 'about-settings-github-mark')), h('span', 'leaderboard-name', t('leaderboard.yourName')), h('span', 'cursor-disclosure-icon'))] : [];
      const rows = Array.from({ length: 9 - first.length }, (_, index) => h('div', `${shape} is-ghost`, ...lead(index + 1 + first.length), h('span', 'leaderboard-avatar ghost-fill'), h('span', '', ghost('name')),
        ...(plain() ? [] : [h('span', '', wide ? ghost('name') : '')]), ...(wide ? [h('span', '', ghost('title')), ...SORTS.map(() => h('span', 'leaderboard-figure', ghost('num')))] : [h('span', 'leaderboard-figures', ghost('num'))])));
      const list = h('div', `ghost-list${pending ? ' is-pending' : ''}`, ...rows);
      list.setAttribute('aria-hidden', 'true');
      return [...first, list];
    }

    function paintBoard() {
      headline();
      const board = boards.get(boardKey());
      const scopes = h('div', 'leaderboard-scopes');
      for (const id of SCOPES) {
        if (id === 'near' && status.phase !== 'joined') continue;
        const tab = button('', t(`leaderboard.scope.${id}`), () => choose(() => { scope = id; }));
        tab.setAttribute('aria-pressed', String(scope === id));
        tab.dataset.key = id;
        scopes.append(tab);
      }
      const order = button('session-sort-toggle leaderboard-sort', `${t('leaderboard.sort')}: ${t(`leaderboard.sort.${sort}`)}`,
        () => choose(() => { sort = SORTS[(SORTS.indexOf(sort) + 1) % SORTS.length]; }), t(`leaderboard.sort.${sort}`));
      /** @type {HTMLElement[]} */
      const rows = [];
      if (wide && (board?.rows ? board.rows.length || scope === 'all' : !boardError)) rows.push(columnHeads());
      if (board?.rows?.length) for (const row of board.rows) rows.push(rowNode(row));
      else if (board?.rows && scope === 'all') rows.push(...places(false, status.phase !== 'joined'));
      else if (board?.rows) rows.push(h('p', 'leaderboard-empty', t(scope === 'following' ? 'leaderboard.followingEmpty' : 'leaderboard.notRanked')));
      else if (boardError) rows.push(h('p', 'leaderboard-empty', t('leaderboard.errorUnavailable')), button('leaderboard-retry', t('leaderboard.retry'), () => void loadBoard({ force: true })));
      else rows.push(...places(true));
      if (board?.rows?.length && !board.done && boardError) {
        // Watching again right after a failure would ask the service without pause.
        rows.push(h('p', 'leaderboard-empty', t('leaderboard.errorUnavailable')), button('leaderboard-retry', t('leaderboard.retry'), () => void loadBoard({ more: true })));
      }
      const end = h('div', 'leaderboard-more');
      const more = board?.rows?.length && !board.done && !boardError;
      if (more) rows.push(end);
      // This person's own row waits at the bottom edge while the list does not show it: in the
      // Dashboard it sticks there, in the App the list ends above it.
      const mine = scope === 'all' && board?.rows?.length ? ownRow() : null;
      const listed = mine && board.rows.some(isMe);
      if (wide && mine && !listed) rows.push(rowNode(mine));
      const pin = !wide && mine ? h('div', 'leaderboard-pin', boardRow(mine)) : null;
      if (pin) pin.hidden = Boolean(listed) && !ownRowAway;

      // Tabs already on the page stay there; a stand-in marks their place.
      const periods = els.panel.contains(els.tabs) ? els.tabs.cloneNode(false) : els.tabs;
      // The rows are matched on their own: putting them into a new list would take them off the page.
      const holder = h('div', `leaderboard-list${plain()}`);
      holder.dataset.domIsland = 'rows';
      fill(els.panel, h('div', 'leaderboard-tools', scopes, wide ? periods : order), holder, ...(pin ? [pin] : []));
      const list = dom.resolve(holder);
      dom.reconcileChildren(list, rows);
      if (more) {
        moreObserver = new IntersectionObserver(entries => {
          if (entries.some(entry => entry.isIntersecting)) void loadBoard({ more: true });
        }, { root: scroller(), rootMargin: '400px' });
        moreObserver.observe(dom.resolve(end));
      }
      const own = list.querySelector('.is-me');
      if (pin && own) {
        const waiting = dom.resolve(pin);
        stuckObserver = new IntersectionObserver(entries => {
          ownRowAway = !entries.at(-1)?.isIntersecting;
          waiting.hidden = !ownRowAway;
        }, { root: scroller() });
        stuckObserver.observe(own);
      }
      const pinned = wide && own;
      if (pinned) {
        // Stuck 14px above the edge (dashboard.css), it reaches one pixel past this root.
        stuckObserver = new IntersectionObserver(entries => {
          const latest = /** @type {IntersectionObserverEntry} */ (entries.at(-1));
          pinned.classList.toggle('is-stuck', latest.isIntersecting && latest.intersectionRatio < 1);
        }, { root: scroller(), rootMargin: '0px 0px -15px', threshold: [0, 0.9, 1] });
        stuckObserver.observe(pinned);
      }
    }

    /** @param {() => void} change */
    function choose(change) {
      change();
      boardScroll = 0;
      boardError = false;
      paint();
      if (!wide) scroller().scrollTop = 0;
      void loadBoard();
    }

    // ---- One person ------------------------------------------------------------

    /** @param {any} row */
    function openPerson(row) {
      person = { row, detail: null, failed: false };
      const asked = person;
      if (wide) openFloat();
      else open('person');
      api.leaderboard('person', row.login).then((/** @type {any} */ detail) => { asked.detail = detail; }, () => { asked.failed = true; })
        .then(() => {
          if (person !== asked) return;
          if (float?.open) paintPerson();
          else if (page === 'person') paint();
        });
    }

    function openFloat() {
      floatPeriod = period;
      if (!float) {
        const dialog = /** @type {HTMLDialogElement} */ (h('dialog', 'leaderboard-float', h('div', 'leaderboard-panel')));
        // Only the area around the content is the dialog itself. A press that starts inside stays inside.
        let outside = false;
        dialog.addEventListener('pointerdown', event => { outside = event.target === dialog; });
        dialog.addEventListener('click', event => { if (outside && event.target === dialog) dialog.close(); });
        dialog.addEventListener('close', () => { if (shown) focusRow(person.row.login); });
        els.shell.append(dialog);
        float = dialog;
      }
      float.setAttribute('aria-label', nameOf(person.row));
      float.showModal();
      paintPerson();
      float.scrollTop = 0;
    }

    /** @param {any} row @param {string} login */
    function identity(row, login) {
      return h('div', 'leaderboard-identity', avatar(row, 'is-large'), h('span', 'leaderboard-who', h('b', '', nameOf(row)),
        h('span', '', row.rank ? t('leaderboard.rankLine', { login, rank: row.rank }) : `@${login}`)));
    }

    /** @param {string} title @param {string} detail @param {...Node} content */
    const section = (title, detail, ...content) => h('section', 'leaderboard-section', h('h3', '', h('span', '', title), h('span', '', detail)), ...content);

    /** @param {Share[]} rows @param {(row: Share) => [Node | null, string, string, string?]} describe @param {number} [limit] */
    function bars(rows, describe, limit = 5) {
      const top = restLast(rows.slice(0, limit));
      const most = Math.max(1, ...top.map(row => row.tokens));
      return h('div', 'leaderboard-bars', ...top.map(row => {
        const [icon, name, color, note = formatCost(row.cost)] = describe(row);
        const bar = h('i');
        bar.style.width = `${row.tokens / most * 100}%`;
        bar.style.setProperty('--leaderboard-tool', color);
        return h('div', 'leaderboard-bar', icon, h('span', 'leaderboard-name', name), h('u', '', bar),
          h('b', '', formatTokens(row.tokens)), h('span', '', note));
      }));
    }

    function paintPerson() {
      const { row, detail, failed } = person;
      const mine = isMe(row);
      const followed = following().includes(row.login);
      const action = mine ? button('leaderboard-link', t('leaderboard.manage'), () => { float?.close(); open('manage'); })
        : button('leaderboard-link', t(followed ? 'leaderboard.unfollow' : 'leaderboard.follow'), () => {
          storage.setItem(FOLLOWING_KEY, JSON.stringify(followed ? following().filter(login => login !== row.login) : [...following(), row.login]));
          for (const key of boards.keys()) if (key.endsWith('|following')) boards.delete(key);
          paint();
        });
      if (wide) return paintWidePerson(action);
      const now_ = detail?.periods[sort][period] || row;
      const content = [head(t('views.leaderboard'), action), identity({ ...row, ...detail, rank: now_.rank }, row.login),
        h('div', 'leaderboard-facts', ...[[formatFullTokens(now_.tokens), 'tokens'], [formatCost(now_.cost), 'cost']]
          .map(([value, id]) => h('span', '', h('b', '', value), t(`leaderboard.sort.${id}`))))];
      const me = ownRow();
      if (me && !mine) {
        const value = /** @type {'tokens' | 'cost'} */ (sort);
        const gap = row[value] - me[value];
        content.push(h('p', 'leaderboard-line', t(gap >= 0 ? 'leaderboard.more' : 'leaderboard.less', { value: ranked(Math.abs(gap)) })));
      }
      if (failed) content.push(h('p', 'leaderboard-empty', t('leaderboard.errorUnavailable')));
      else if (!detail) {
        content.push(section(trendTitle(), '', h('div', 'home-ghost-plot leaderboard-ghost-plot')), section(t('leaderboard.halfYear'), '', heatmap(unread(), HEATMAP_DAYS)),
          section(t('leaderboard.tools'), t('leaderboard.allTime'), ghostBars()), section(t('leaderboard.models'), t('leaderboard.allTime'), ghostBars()));
      } else {
        const ranks = detail.trend[sort][period === 'all' ? 'all' : 'month'].map((/** @type {any} */ entry) => entry[1]);
        if (ranks.length > 1) content.push(section(trendTitle(), t('leaderboard.best', { rank: Math.min(...ranks) }), rankChart(310, 46, ranks)));
        content.push(section(t('leaderboard.halfYear'), t('leaderboard.streak', { days: detail.streak.current }), heatmap(detail, HEATMAP_DAYS)));
        content.push(section(t('leaderboard.tools'), t('leaderboard.allTime'), bars(detail.tools, ({ name }) => [toolIcon(name), options.toolLabel(name), options.toolColor(name)])));
        content.push(section(t('leaderboard.models'), t('leaderboard.allTime'), bars(detail.models, ({ name }) => [modelIcon(name), modelName(name), 'var(--muted)'])));
      }
      content.push(button('leaderboard-link leaderboard-github', 'GitHub', () => void api.leaderboard('openProfile', row.login), h('span', 'about-settings-github-mark'), `github.com/${row.login}`));
      fill(els.panel, ...content);
    }

    /** A person whose days are still on their way: the calendar is drawn empty. */
    const unread = () => ({ days: [], today: new Date(now()).toISOString().slice(0, 10) });

    /** @param {any} detail @param {number} back @param {number} [cell] @param {number} [gap] */
    function heatmap(detail, back, cell = 9, gap = 3) {
      const daily = detail.days.map((/** @type {any} */ [date, tokens, cost]) => ({ date, tokens, cost }));
      const start = new Date(`${detail.today}T00:00:00Z`);
      start.setUTCDate(start.getUTCDate() - back);
      const map = charts.contribHeatmap(charts.computeHeatmapIntensities(daily), { cell, gap, startDate: start.toISOString().slice(0, 10), endDate: detail.today });
      const canvas = h('div', 'home-activity-canvas leaderboard-heatmap');
      canvas.innerHTML = charts.heatmapSvg(map, { radius: cell / 5, monthLabel: (/** @type {any} */ month) => options.monthLabel(month.label),
        titleOf: (/** @type {any} */ cell) => `${shortDate(cell.date)} · ${formatTokens(cell.tokens)}` });
      return canvas;
    }

    /** The Dashboard has room for the whole year and every figure at once. @param {HTMLElement} action */
    function paintWidePerson(action) {
      const { row, detail, failed } = person;
      const dialog = /** @type {HTMLDialogElement} */ (float);
      const body = /** @type {HTMLElement} */ (dialog.firstElementChild);
      /** @type {any} The row is from the period the ranking shows. */
      const standing_ = detail?.periods[sort][floatPeriod] || (floatPeriod === period ? row : {});
      const close = button('leaderboard-close', t('settings.appUpdate.close'), () => dialog.close(), h('span'));
      const tabs = h('div', 'seg', ...[...els.tabs.querySelectorAll('[data-scope]')].map(source => {
        const id = /** @type {HTMLElement} */ (source).dataset.scope || '';
        const tab = button(`seg-btn${id === floatPeriod ? ' active' : ''}`, source.textContent || '', () => { floatPeriod = id; paintPerson(); });
        tab.setAttribute('aria-pressed', String(id === floatPeriod));
        tab.dataset.key = id;
        return tab;
      }));
      const amount = (/** @type {string} */ id) => (standing_.tokens === undefined ? '—' : id === 'cost' ? formatCost(standing_.cost) : formatFullTokens(standing_.tokens));
      const card = (/** @type {string} */ className, /** @type {Node[]} */ ...content) => h('section', `dash-glass-card ${className}`, ...content);
      const who = identity({ ...row, ...detail, rank: 0 }, row.login);
      who.append(action);
      const ranks = (detail?.trend[sort][floatPeriod === 'all' ? 'all' : 'month'] || []).map((/** @type {any} */ entry) => entry[1]);
      const line = rankLine(ranks, RISE.width, RISE.height);
      const place = h('div', 'leaderboard-mine', h('strong', 'total-number', standing_.rank ? Number(standing_.rank).toLocaleString('en-US') : '—'),
        h('span', 'leaderboard-people', standing_.people ? `/ ${Number(standing_.people).toLocaleString('en-US')}` : ''), h('span', 'leaderboard-rise', ...(line ? riseChart(line) : [])));
      const facts = h('div', 'leaderboard-facts', ...SORTS.map(id => h('span', '', h('b', '', amount(id)), t(`leaderboard.sort.${id}`))));
      const content = [h('div', 'leaderboard-close-row', close), h('div', 'leaderboard-float-head', who, tabs), h('div', 'leaderboard-profile', card('', facts),
        card('', h('div', 'dash-section-head', h('h2', 'dash-section-title', trendTitle()), h('span', 'dash-surface-sub', ranks.length ? t('leaderboard.best', { rank: Math.min(...ranks) }) : '')), place))];
      const finish = (/** @type {Node[]} */ ...rest) => { fill(body, ...content, ...rest); wide?.onPaint(dom.resolve(tabs)); };
      if (failed) return finish(h('p', 'leaderboard-empty', t('leaderboard.errorUnavailable')));
      const legend = h('span', 'dash-heat-legend', h('span', 'dash-heat-legend-label', t('home.less')), ...[0, 1, 2, 3, 4].map(level => h('span', `dash-heat-legend-swatch lvl-${level}`)), h('span', 'dash-heat-legend-label', t('home.more')));
      const statCards = (/** @type {[string, string | Node][]} */ entries) => h('div', 'dash-cards', ...entries.map(([label, value]) => h('div', 'dash-card', h('span', 'dash-card-v', value), h('span', 'dash-card-k', t(label)))));
      const calendar = (/** @type {any} */ days) => card('', h('div', 'dash-section-head', h('h2', 'dash-section-title', t('dashboard.heatmap.title')), legend), heatmap(days, WIDE_HEATMAP_DAYS, Math.max(8, (body.clientWidth - 92) / 54 - 4), 4));
      if (!detail) {
        return finish(statCards(STATS.map(label => [label, ghost('num')])), calendar(unread()),
          h('div', 'leaderboard-shares', ...['leaderboard.tools', 'leaderboard.models', 'dashboard.anatomy.title'].map(label => card('', section(t(label), t('leaderboard.allTime'), ghostBars())))));
      }

      const { totals, streak, peak, activeDays } = detail;
      const stats = [formatTokens(totals.tokens), formatCost(totals.cost), activeDays, streak.current, streak.longest, formatTokens(peak.tokens), modelName(detail.models[0]?.name || '—'), formatTokens(totals.messages)];
      const parts = [['input', 'dashboard.anatomy.input'], ['cacheRead', 'dashboard.anatomy.cacheRead'], ['cacheWrite', 'dashboard.anatomy.cacheWrite'], ['output', 'leaderboard.output'], ['unclassified', 'dashboard.tooltip.unclassified']]
        .map(([key, label]) => ({ name: t(label), tokens: totals[key], cost: 0 })).filter(part => part.tokens > 0).sort((a, b) => b.tokens - a.tokens);
      const share = (/** @type {number} */ tokens) => new Intl.NumberFormat(getLocale(), { style: 'percent', maximumFractionDigits: 1 }).format(tokens / (totals.tokens || 1));
      finish(statCards(STATS.map((label, index) => [label, String(stats[index])])), calendar(detail),
        h('div', 'leaderboard-shares',
          card('', section(t('leaderboard.tools'), t('leaderboard.allTime'), bars(detail.tools, ({ name }) => [toolIcon(name), options.toolLabel(name), options.toolColor(name)], 8))),
          card('', section(t('leaderboard.models'), t('leaderboard.allTime'), bars(detail.models, ({ name }) => [modelIcon(name), modelName(name), 'var(--muted)'], 8))),
          card('', section(t('dashboard.anatomy.title'), t('leaderboard.allTime'), bars(parts, ({ name, tokens }) => [null, name, 'var(--chart-color)', share(tokens)])))));
    }

    /** @param {string} name */
    const modelName = name => (name === 'other' ? t('leaderboard.other') : name);

    // ---- Joining and managing --------------------------------------------------

    /** @param {string} back @param {Node | string} [action] @param {'board' | 'join' | 'manage'} [to] */
    function head(back, action = '', to = 'board') {
      return h('div', 'leaderboard-head', button('back-home-button', back, () => open(to), h('span', 'back-home-icon'), back), action);
    }

    /** @param {string} key @param {boolean} checked @param {(checked: boolean) => void} change */
    function switchInput(key, checked, change) {
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.className = 'tm-ui-checkbox settings-switch';
      input.setAttribute('role', 'switch');
      input.checked = checked;
      input.disabled = busy;
      input.dataset.key = key;
      data(input, { value: checked, change });
      input.addEventListener('change', () => data(input).change(input.checked));
      return input;
    }

    /** @param {string} key @param {boolean} checked @param {(checked: boolean) => void} change */
    function toggle(key, checked, change, note = t(`leaderboard.${key}Note`)) {
      return h('label', 'leaderboard-option', h('span', '', t(`leaderboard.${key}`), h('small', '', note)), switchInput(key, checked, change));
    }

    /** Uploads by hour, or as often as the service allows. */
    function pace() {
      const select = document.createElement('select');
      data(select, { value: status.every || 0 });
      select.setAttribute('aria-label', t('leaderboard.pace'));
      select.append(...PACES.map(([seconds, key]) => {
        const option = document.createElement('option');
        option.value = String(seconds);
        option.textContent = t(`leaderboard.pace.${key}`);
        option.selected = seconds === (status.every || 0);
        return option;
      }));
      select.addEventListener('change', () => void run(() => api.leaderboard('setPace', Number(select.value))));
      return h('div', 'leaderboard-option', h('span', '', t('leaderboard.pace'), h('small', '', t('leaderboard.paceNote'))), select);
    }

    /**
     * Runs one request; the switches fall back to the last known status if it fails.
     * @param {() => Promise<any>} request
     */
    async function run(request) {
      const pressed = /** @type {HTMLElement | null} */ (document.activeElement);
      busy = true;
      failure = '';
      paint();
      try {
        const next = await request();
        if (next && 'available' in next) accept(next);
      } catch {
        failure = 'leaderboard.errorUnavailable';
      } finally {
        busy = false;
        paint();
        // A disabled control loses the keyboard.
        if (pressed?.isConnected && document.activeElement === document.body) pressed.focus({ preventScroll: true });
      }
    }

    /** Only the newest answer counts: the switches on the page may have been used since an older one was asked for. */
    async function loadDevices() {
      const asked = ++previews;
      const next = await api.leaderboard('preview').catch((/** @type {any} */ error) => { if (asked === previews) throw error; });
      if (asked !== previews) return;
      devices = next;
      if (!devices?.length) failure = 'leaderboard.noHistory';
    }

    /** The days that count without past usage: today, or since the first start date when signing in again. */
    function laterDays() {
      const today = status.since && charts.localDayKey(new Date(now()));
      return status.since === today ? t('trayComposer.period.today') : `${shortDate(status.since)} – ${shortDate(today)}`;
    }

    /** The devices, with a switch for each one this computer only relays. @param {boolean} plain */
    function deviceRows(plain) {
      if (!devices) return failure ? [] : [h('div', 'ghost-list is-pending', h('div', 'leaderboard-option is-ghost', h('span', 'leaderboard-ghost-lines', ghost('name'), ghost('sub')), ghost('num')))];
      return devices.map(device => {
        const text = h('span', '', device.name, h('small', '', plain && !choices.includePast
          ? `${laterDays()} · ${formatTokens(device.withoutPast.tokens)}`
          : t('leaderboard.deviceDays', { days: device.days, tokens: formatTokens(device.tokens) })));
        if (device.local) return h('div', 'leaderboard-option', text, h('small', '', t('leaderboard.thisDevice')));
        return h('label', 'leaderboard-option', text, switchInput(device.source, device.included, checked => {
          if (plain) {
            device.included = checked;
            return paint();
          }
          void run(() => api.leaderboard('setDeviceIncluded', device.source, checked));
        }));
      });
    }

    /** What becomes public and what never leaves, as marked lines. @param {'sent' | 'kept'} kind @param {string[]} keys */
    const marked = (kind, ...keys) => h('ul', `leaderboard-marks is-${kind}`, ...keys.map(key => h('li', '', h('span', '', t(`leaderboard.${kind}${key}`)))));

    function sentLink() {
      const link = button('leaderboard-option leaderboard-more', t('leaderboard.sentExact'), () => open('sent'), h('span', '', t('leaderboard.sentExact')), h('span', 'cursor-disclosure-icon'));
      link.dataset.key = 'sent';
      return link;
    }

    /** Everything an upload holds: in words, as the latest day reads, and as the request carries it. */
    function paintSent() {
      const past = sentFrom === 'join' ? choices.includePast : !status.since;
      // Without past usage, a day from before joining is not sent and so not shown.
      const day = latestDay(devices || [], past ? '' : status.since || charts.localDayKey(new Date(now())));
      const content = [head(t(sentFrom === 'join' ? 'leaderboard.joinTitle' : 'leaderboard.manage'), '', sentFrom), h('h2', '', t('leaderboard.sentExact')),
        h('div', 'leaderboard-scope-lists', section(t('leaderboard.sentTitle'), '', marked('sent', past ? 'UsagePast' : 'Usage', 'Names', 'Profile')), section(t('leaderboard.keptTitle'), '', marked('kept', 'Text', 'Places', 'Names')))];
      if (!day) return fill(els.panel, ...content);
      const line = (/** @type {Share} */ row, /** @type {string} */ name, /** @type {Node} */ icon) => h('div', 'leaderboard-sent-row', icon, h('span', 'leaderboard-name', name),
        h('b', '', formatTokens(row.tokens)), h('span', '', formatCost(row.cost)));
      const body = { offset: -new Date().getTimezoneOffset(), sources: (devices || []).flatMap(device =>
        (device.included && device.latest?.date === day.date
          ? [{ id: device.source, ...(past && device.allTime ? { allTime: device.allTime } : {}), days: [device.latest.exact] }] : [])) };
      const json = JSON.stringify(body, null, 2).replace(/\[[\d,\s]+\]/g, numbers => numbers.replace(/\s+/g, '').replaceAll(',', ', '));
      // The order of the numbers in each row (leaderboard/src/usage.js).
      const fields = ['leaderboard.sort.tokens', 'leaderboard.output', 'dashboard.anatomy.cacheRead', 'dashboard.anatomy.cacheWrite', 'dashboard.tooltip.unclassified', 'leaderboard.sort.cost', 'dashboard.stat.messages'].map(key => t(key));
      const code = h('pre', 'leaderboard-json', json);
      code.tabIndex = 0;
      code.setAttribute('role', 'region');
      code.setAttribute('aria-label', 'JSON');
      fill(els.panel, ...content,
        section(t('leaderboard.sent', { date: shortDate(day.date) }), `${t('leaderboard.sort.tokens')} / ${t('leaderboard.sort.cost')}`,
          h('div', 'leaderboard-sent-rows', ...day.tools.map(row => line(row, options.toolLabel(row.name), toolIcon(row.name))), h('hr'),
            ...day.models.map(row => line(row, modelName(row.name), modelIcon(row.name))))),
        code, h('p', 'leaderboard-line', t('leaderboard.sentOrder', { fields: new Intl.ListFormat(getLocale()).format(fields) })),
        ...(body.sources.some(source => source.allTime) ? [h('p', 'leaderboard-line', t('leaderboard.sentAllTime'))] : []));
    }

    function paintJoin() {
      if (status.phase === 'joining') {
        fill(els.panel, head(t('views.leaderboard')), h('div', 'leaderboard-waiting', h('h2', '', t('leaderboard.waiting')), h('p', 'leaderboard-line', t('leaderboard.waitingNote')),
          button('leaderboard-retry', t('leaderboard.cancel'), () => void api.leaderboard('cancelJoin'))));
        return;
      }
      // The same days as the devices below, so the figures add up.
      const counted = (devices || []).filter(device => device.included);
      const sum = (/** @type {'tokens' | 'cost'} */ field) => counted.reduce((total, device) => total + (choices.includePast ? device : device.withoutPast)[field], 0);
      const label = t(status.phase === 'signed_out' ? 'leaderboard.signInAgain' : 'leaderboard.join');
      // Nobody joins with devices this page did not show first.
      const join = !devices?.length && failure
        ? button('leaderboard-primary', t('leaderboard.retry'), () => void run(loadDevices))
        : button('leaderboard-primary', label, () => void run(() => api.leaderboard('join', { ...choices, excluded: (devices || []).filter(device => !device.included).map(device => device.source) })),
          h('span', 'about-settings-github-mark'), label);
      join.disabled = busy || !devices?.length && !failure;
      fill(els.panel, head(t('views.leaderboard')), h('h2', '', t('leaderboard.joinTitle')),
        h('div', 'leaderboard-row is-me is-sample', h('span', 'leaderboard-avatar', h('span', 'about-settings-github-mark')), h('span', 'leaderboard-name', t('leaderboard.yourName'), h('small', '', choices.includePast ? t('leaderboard.allTime') : laterDays())),
          h('span', 'leaderboard-figures', ...(devices || failure ? [h('b', '', devices ? formatTokens(sum('tokens')) : '—'), h('span', '', devices ? formatCost(sum('cost')) : '—')] : [ghost('num'), ghost('num-sm')]))),
        ...[message()].filter(node => node !== null), marked('sent', 'Short'), marked('kept', 'Short'), sentLink(),
        ...(devices ? devices.length : !failure) ? [section(t('leaderboard.devices'), '', ...deviceRows(true))] : [],
        toggle('includePast', choices.includePast, checked => { choices.includePast = checked; paint(); }, status.since ? t('leaderboard.includePastSince', { date: shortDate(status.since) }) : undefined), join);
    }

    function paintManage() {
      const mine = (near.get(`${period}|tokens`) || []).find(isMe) || { id: 0, login: status.login, name: status.name };
      const updated = status.paused ? t('leaderboard.paused') : status.lastUploadAt ? t('leaderboard.lastUpload', { time: when(status.lastUploadAt) }) : t('leaderboard.notUploaded');
      fill(els.panel, head(t('views.leaderboard'), h('span', 'leaderboard-updated', updated)), identity(mine, status.login),
        ...[message()].filter(node => node !== null),
        toggle('keepUploading', !status.paused, checked => void run(() => api.leaderboard('setPaused', !checked))),
        ...(status.paused ? [] : [pace()]),
        toggle('showLive', status.showLive, checked => void run(() => api.leaderboard('setShowLive', checked))),
        section(t('leaderboard.devices'), t('leaderboard.onlyYou'), ...deviceRows(false), h('p', 'leaderboard-line', t('leaderboard.devicesNote'))),
        sentLink(),
        ending());
    }

    /** The two ways out. Pressing one says what it does, and the same row then holds the answers. */
    function ending() {
      /** @param {'' | 'signOut' | 'leave'} action */
      const ask = action => { confirming = action; paint(); scroller().scrollTop = scroller().scrollHeight; };
      const action = confirming;
      if (!action) {
        return h('div', 'leaderboard-ending', h('div', '',
          button('leaderboard-retry leaderboard-sign-out', t('leaderboard.signOut'), () => ask('signOut')),
          button('leaderboard-retry is-danger', t('leaderboard.leave'), () => ask('leave'))));
      }
      const answers = [
        button('leaderboard-retry', t('leaderboard.cancel'), () => ask('')),
        button(`leaderboard-retry${action === 'leave' ? ' is-danger' : ''}`, t(`leaderboard.${action}Confirm`), event => {
          // The second half of a double click on the button that was here before.
          if (event.detail > 1) return;
          void run(async () => {
            const next = await api.leaderboard(action);
            boards.clear();
            near.clear();
            devices = null;
            return next;
          });
        })
      ];
      for (const answer of answers) answer.disabled = busy;
      return h('div', 'leaderboard-ending', h('p', 'leaderboard-line', t(`leaderboard.${action}Note`)), h('div', '', ...answers));
    }

    // ---- Page ------------------------------------------------------------------

    const look = () => [getLocale(), formatTokens(123_456_789), formatCost(12.34)].join('|');

    /** Shows this content in place of what `host` held. While a request runs, controls keep what was chosen. @param {Element} host @param {...Node} content */
    function fill(host, ...content) {
      dom.reconcileChildren(host, content);
      if (busy) return;
      for (const input of /** @type {NodeListOf<HTMLInputElement>} */ (host.querySelectorAll('.settings-switch'))) input.checked = data(input).value;
      for (const select of host.querySelectorAll('select')) if (select.value !== String(data(select).value)) select.value = String(data(select).value);
    }

    function paint() {
      if (!shown) return;
      moreObserver?.disconnect();
      moreObserver = null;
      stuckObserver?.disconnect();
      stuckObserver = null;
      painted = look();
      els.panel.dataset.page = page;
      els.shell.classList.toggle('leaderboard-subpage', page !== 'board');
      for (const tab of els.tabs.querySelectorAll('[data-scope]')) {
        const selected = /** @type {HTMLElement} */ (tab).dataset.scope === period;
        tab.classList.toggle('active', selected);
        tab.setAttribute('aria-pressed', String(selected));
      }
      els.tabs.style.setProperty('--period-index', String(['day', 'month', 'all'].indexOf(period)));
      ({ board: paintBoard, person: paintPerson, join: paintJoin, manage: paintManage, sent: paintSent })[page]();
      wide?.onPaint(els.tabs);
      if (float?.open) paintPerson();
    }

    /** @param {string} selector */
    const focus = selector => /** @type {HTMLElement | null} */ (els.panel.querySelector(selector))?.focus({ preventScroll: true });
    /** @param {string} login */
    const focusRow = login => focus(`.leaderboard-list > [data-key="${login}"]`);

    /** @param {'board' | 'person' | 'join' | 'manage' | 'sent'} next */
    function open(next) {
      const back = page === 'sent' && next === sentFrom;
      if (next === 'sent') sentFrom = page === 'manage' ? 'manage' : 'join';
      if (page === 'board') boardScroll = scroller().scrollTop;
      const from = page === 'person' ? person?.row.login : '';
      page = next;
      confirming = '';
      failure = '';
      if (next === 'join' && !back) devices = null;
      paint();
      scroller().scrollTop = next === 'board' ? boardScroll : 0;
      if (next === 'board') {
        if (!readingOn()) void loadBoard();
        if (from) focusRow(from);
      } else if (back) {
        // The choices made on that page are still there, so it is not loaded again.
        const link = /** @type {HTMLElement | null} */ (els.panel.querySelector('[data-key="sent"]'));
        link?.focus({ preventScroll: true });
        link?.scrollIntoView({ block: 'nearest' });
        return;
      } else focus('.back-home-button');
      if (next === 'join' || next === 'manage') {
        void loadDevices().catch(() => { failure = 'leaderboard.errorUnavailable'; }).then(() => { if (page === next || page === 'sent') paint(); });
      }
      if (next === 'manage') void api.leaderboard('refresh').then(accept, () => {});
    }

    /** @param {any} next */
    function accept(next) {
      const joined = next.phase === 'joined';
      const changed = next.phase !== status.phase;
      if (changed) failure = '';
      if (changed && next.phase === 'signed_out') choices.includePast = !next.since;
      const uploaded = next.lastUploadAt !== status.lastUploadAt;
      status = next;
      // Another computer can leave a device out while this page is open. Before joining, the switches are choices made here.
      if (joined) for (const device of devices || []) device.included = device.local || !status.excluded.includes(device.source);
      onStatus(status);
      const from = page === 'sent' ? sentFrom : page;
      if (changed && ((joined && from === 'join') || (!joined && from === 'manage'))) {
        if (!joined && scope === 'near') scope = 'all';
        open('board');
      }
      if (shown && (changed || uploaded) && page === 'board' && !readingOn()) void loadBoard({ force: true });
      paint();
    }

    els.tabs.addEventListener('click', event => {
      const tab = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest('[data-scope]'));
      if (tab && tab.dataset.scope !== period) choose(() => { period = tab.dataset.scope || 'month'; });
    });
    api.onLeaderboardPush(accept);
    void api.leaderboard('status').then(accept, () => {});

    return {
      /** Called on every App render, so it only works when the page opens, its look changed or its data is old. */
      show() {
        const opening = !shown;
        shown = true;
        if (opening || painted !== look()) paint();
        if (opening) void api.leaderboard('opened').catch(() => {});
        if (page === 'board' && !document.hidden && (opening || !readingOn())) void loadBoard();
      },
      hide() {
        if (!shown) return;
        shown = false;
        clearTimeout(rankingSoon);
        float?.close();
        page = 'board';
        boardScroll = 0;
        moreObserver?.disconnect();
        stuckObserver?.disconnect();
        els.shell.classList.remove('leaderboard-subpage');
        closeHeadline();
        dom.clear(els.headline);
        dom.clear(els.panel);
      },
      render: paint,
      refresh: () => loadBoard({ force: true }),
      /** From Settings: straight to joining or managing. */
      openAccount() { open(status.phase === 'joined' ? 'manage' : 'join'); }
    };
  }

  return { costFormatter, createLeaderboardView, hasRankTrend, latestDay, noticeKey, rankLine };
});
