// @ts-check
'use strict';

(function exposeLeaderboardView(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) /** @type {any} */ (root).TokenMonitorLeaderboardView = api;
})(typeof window !== 'undefined' ? window : null, function createLeaderboardViewApi() {
  const SORTS = ['tokens', 'cost', 'output'];
  const SCOPES = ['all', 'near', 'following'];
  const PAGE_SIZE = 50;
  // The service rebuilds its boards every five minutes.
  const STALE_MS = 5 * 60_000;
  // A new member is ranked by the next rebuild, so look again sooner.
  const UNRANKED_STALE_MS = 60_000;
  const HEATMAP_DAYS = 182;
  const RISE = { width: 200, height: 48 };
  const FOLLOWING_KEY = 'token-monitor:leaderboard-following';

  /**
   * @typedef {{ name: string, tokens: number, cost: number }} Share
   * @typedef {{
   *   source: string, local: boolean, name: string, included: boolean, days: number, firstDate: string, tokens: number,
   *   month: { tokens: number, cost: number }, latest: { date: string, tools: Share[], models: Share[] } | null
   * }} Device
   */

  /**
   * The newest day across the devices that count, added up the way the board shows it.
   * @param {Device[]} devices
   */
  function latestDay(devices) {
    const days = devices.flatMap(device => (device.included && device.latest ? [device.latest] : []));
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
      return [...sums.values()].sort((a, b) => b.tokens - a.tokens);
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
   * The leaderboard page: the ranking, one person, joining and managing.
   * @param {{
   *   document: Document, api: any, storage: Storage, charts: any,
   *   els: { panel: HTMLElement, headline: HTMLElement, tabs: HTMLElement, shell: HTMLElement },
   *   translate: (key: string, params?: object) => string, getLocale: () => string,
   *   counters: { animate: (el: HTMLElement, from: number, to: number) => void, cancel: (el: HTMLElement) => void },
   *   formatTokens: (value: number) => string, formatCost: (value: number) => string,
   *   toolLabel: (id: string) => string, toolColor: (id: string) => string, hasToolIcon: (id: string) => boolean,
   *   monthLabel: (label: string) => string, onStatus?: (status: any) => void, now?: () => number
   * }} options
   */
  function createLeaderboardView(options) {
    const { document, api, storage, charts, els, translate: t, getLocale, formatTokens, formatCost, onStatus = () => {}, now = Date.now } = options;

    /** @type {any} */
    let status = { available: false, phase: 'out', error: '', status: 'ok' };
    /** @type {'board' | 'person' | 'join' | 'manage'} */
    let page = 'board';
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
    /** @type {Device[] | null} */
    let devices = null;
    const choices = { includePast: true, showLive: false };
    let failure = '';
    let confirming = false;
    let busy = false;
    /** @type {Map<number, Promise<string>>} */
    const pictures = new Map();
    /** @type {IntersectionObserver | null} */
    let moreObserver = null;
    let boardScroll = 0;
    /** @type {{ parts: any, line: string, rank: number } | null} The open headline; it stays in place so its number can roll. */
    let standing = null;
    let lastRank = 0;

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

    /** @param {string} className @param {string} label @param {() => void} run @param {...(Node | string | null)} children */
    function button(className, label, run, ...children) {
      const node = h('button', className, ...(children.length ? children : [label]));
      if (children.length) node.setAttribute('aria-label', label);
      node.addEventListener('click', run);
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
      const node = h('span', `leaderboard-avatar ${size}`, h('span', '', (who.name || who.login || '?').slice(0, 1).toUpperCase()));
      node.setAttribute('aria-hidden', 'true');
      if (!pictures.has(who.id)) pictures.set(who.id, api.leaderboard('avatar', who.id).catch(() => ''));
      void pictures.get(who.id)?.then(source => {
        if (!source) return pictures.delete(who.id);
        const image = document.createElement('img');
        image.src = source;
        image.alt = '';
        node.firstChild?.replaceWith(image);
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
    const isMe = row => status.phase === 'joined' && row.login === status.login;
    /** @param {any} row */
    const nameOf = row => row.name || row.login;
    /** @param {any} row Two figures: the one being ranked, then its companion. */
    const figures = row => (sort === 'cost' ? [formatCost(row.cost), formatTokens(row.tokens)]
      : sort === 'output' ? [formatTokens(row.output), formatCost(row.cost)] : [formatTokens(row.tokens), formatCost(row.cost)]);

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
      const held = boards.get(key);
      const freshFor = status.phase === 'joined' && !ownRow() ? UNRANKED_STALE_MS : STALE_MS;
      if (held?.loading || (!more && !force && held && now() - held.at < freshFor)) return;
      const place = `${period}|${sort}`;
      if (held) held.loading = true;
      else boards.set(key, { loading: true, rows: null });
      try {
        const next = await api.leaderboard('board', { period, sort, scope, offset: more ? held.rows.length : 0, logins: following() });
        const rows = more ? [...held.rows, ...next.rows.filter((/** @type {any} */ row) => !held.rows.some((/** @type {any} */ old) => old.id === row.id))] : next.rows;
        boards.set(key, more ? { ...held, rows, loading: false, done: next.rows.length < PAGE_SIZE }
          : { ...next, at: now(), loading: false, done: scope !== 'all' || next.rows.length < PAGE_SIZE });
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
    }

    function headline() {
      const board = boards.get(boardKey());
      const label = (/** @type {string} */ text) => h('div', 'label-row', h('span', '', text));
      if (status.phase === 'joined') return ownHeadline(board);
      closeHeadline();
      els.headline.replaceChildren(label('DEVELOPERS'),
        h('div', 'leaderboard-mine', h('strong', 'total-number', board?.rows ? Number(board.people).toLocaleString(getLocale()) : '—'),
          status.phase === 'joining' ? button('leaderboard-join', t('leaderboard.waiting'), () => open('join'))
            : button('leaderboard-join', t(status.phase === 'signed_out' ? 'leaderboard.signInAgain' : 'leaderboard.joinShort'), () => open('join'))),
        message() || h('p', 'leaderboard-line', board?.rows ? t('leaderboard.total', { tokens: formatTokens(board.tokens), cost: formatCost(board.cost) }) : ' '));
    }

    /** @param {any} board */
    function ownHeadline(board) {
      const mine = ownRow();
      if (!standing) {
        const parts = { move: h('span'), rank: h('strong', 'total-number'), people: h('span', 'leaderboard-people'), chart: h('span', 'leaderboard-rise'), foot: h('div', 'leaderboard-foot') };
        standing = { parts, line: '', rank: 0 };
        els.headline.replaceChildren(h('div', 'label-row leaderboard-label', h('span', '', 'MY RANK'), parts.move),
          h('div', 'leaderboard-mine', parts.rank, parts.people, parts.chart), parts.foot);
      }
      const { parts } = standing;
      parts.move.replaceChildren(...[move(mine?.move)].filter(node => node !== null));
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

      const above = mine && nearRows().find((/** @type {any} */ row) => row.rank === mine.rank - 1);
      const value = /** @type {'tokens' | 'cost' | 'output'} */ (sort);
      const gap = !mine ? (board?.rows ? t('leaderboard.notRanked') : ' ')
        : above ? t('leaderboard.gap', { value: (sort === 'cost' ? formatCost : formatTokens)(above[value] - mine[value]), name: nameOf(above) }) : t('leaderboard.first');
      parts.foot.replaceChildren(message() || h('p', 'leaderboard-line', gap), mine ? h('span', '', figures(mine).join(' · ')) : '');
    }

    function closeHeadline() {
      if (standing) options.counters.cancel(standing.parts.rank);
      standing = null;
      els.headline.replaceChildren();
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

    /** @param {any} row */
    function boardRow(row) {
      const [main, second] = figures(row);
      const node = button(`leaderboard-row${isMe(row) ? ' is-me' : ''}`, `#${row.rank} ${nameOf(row)}, ${main}, ${second}`, () => openPerson(row),
        h('span', `leaderboard-rank${row.rank <= 3 ? ` is-top-${row.rank}` : ''}`, String(row.rank)), avatar(row),
        h('span', 'leaderboard-name', nameOf(row)), rankChart(44, 16, row.trend || []),
        h('span', 'leaderboard-figures', h('b', '', main), h('span', '', second)));
      node.style.setProperty('--leaderboard-tool', options.toolColor(row.tools[0]?.name));
      node.dataset.login = row.login;
      return node;
    }

    function paintBoard() {
      headline();
      const board = boards.get(boardKey());
      const scopes = h('div', 'leaderboard-scopes');
      for (const id of SCOPES) {
        if (id === 'near' && status.phase !== 'joined') continue;
        const tab = button('', t(`leaderboard.scope.${id}`), () => choose(() => { scope = id; }));
        tab.setAttribute('aria-pressed', String(scope === id));
        scopes.append(tab);
      }
      const order = button('session-sort-toggle leaderboard-sort', `${t('leaderboard.sort')}: ${t(`leaderboard.sort.${sort}`)}`,
        () => choose(() => { sort = SORTS[(SORTS.indexOf(sort) + 1) % SORTS.length]; }), t(`leaderboard.sort.${sort}`));
      const list = h('div', 'leaderboard-list');
      if (board?.rows?.length) list.append(...board.rows.map(boardRow));
      else if (board?.rows) list.append(h('p', 'leaderboard-empty', t(scope === 'following' ? 'leaderboard.followingEmpty' : scope === 'near' ? 'leaderboard.notRanked' : 'leaderboard.empty')));
      else if (boardError) list.append(h('p', 'leaderboard-empty', t('leaderboard.errorUnavailable')), button('leaderboard-retry', t('leaderboard.retry'), () => void loadBoard({ force: true })));
      else list.append(...Array.from({ length: 9 }, () => h('div', 'leaderboard-row is-pending', h('i'), h('i'), h('i'))));
      els.panel.replaceChildren(h('div', 'leaderboard-tools', scopes, order), list);
      if (board?.rows?.length && !board.done) {
        const end = h('div', 'leaderboard-more');
        list.append(end);
        moreObserver = new IntersectionObserver(entries => {
          if (entries.some(entry => entry.isIntersecting)) void loadBoard({ more: true });
        }, { root: els.panel, rootMargin: '400px' });
        moreObserver.observe(end);
      }
    }

    /** @param {() => void} change */
    function choose(change) {
      change();
      boardScroll = 0;
      boardError = false;
      paint();
      els.panel.scrollTop = 0;
      void loadBoard();
    }

    // ---- One person ------------------------------------------------------------

    /** @param {any} row */
    function openPerson(row) {
      person = { row, detail: null, failed: false };
      open('person');
      const asked = person;
      api.leaderboard('person', row.login).then((/** @type {any} */ detail) => { asked.detail = detail; }, () => { asked.failed = true; })
        .then(() => { if (page === 'person' && person === asked) paint(); });
    }

    /** @param {any} row @param {string} login */
    function identity(row, login) {
      return h('div', 'leaderboard-identity', avatar(row, 'is-large'), h('span', 'leaderboard-who', h('b', '', nameOf(row)),
        h('span', '', row.rank ? t('leaderboard.rankLine', { login, rank: row.rank }) : `@${login}`)));
    }

    /** @param {string} title @param {string} detail @param {...Node} content */
    const section = (title, detail, ...content) => h('section', 'leaderboard-section', h('h3', '', h('span', '', title), h('span', '', detail)), ...content);

    /** @param {Share[]} rows @param {(row: Share) => [Node | null, string, string]} describe */
    function bars(rows, describe) {
      const top = rows.slice(0, 5);
      const most = Math.max(1, ...top.map(row => row.tokens));
      return h('div', 'leaderboard-bars', ...top.map(row => {
        const [icon, name, color] = describe(row);
        const bar = h('i');
        bar.style.width = `${row.tokens / most * 100}%`;
        bar.style.setProperty('--leaderboard-tool', color);
        return h('div', 'leaderboard-bar', icon, h('span', 'leaderboard-name', name), h('u', '', bar),
          h('b', '', formatTokens(row.tokens)), h('span', '', formatCost(row.cost)));
      }));
    }

    function paintPerson() {
      const { row, detail, failed } = person;
      const mine = isMe(row);
      const followed = following().includes(row.login);
      const action = mine ? button('leaderboard-link', t('leaderboard.manage'), () => open('manage'))
        : button('leaderboard-link', t(followed ? 'leaderboard.unfollow' : 'leaderboard.follow'), () => {
          storage.setItem(FOLLOWING_KEY, JSON.stringify(followed ? following().filter(login => login !== row.login) : [...following(), row.login]));
          for (const key of boards.keys()) if (key.endsWith('|following')) boards.delete(key);
          paint();
        });
      const now_ = detail?.periods?.[period] || row;
      const content = [head(t('views.leaderboard'), action), identity({ ...row, ...detail, rank: now_.rank }, row.login),
        h('div', 'leaderboard-facts', ...[[formatTokens(now_.tokens), 'tokens'], [formatCost(now_.cost), 'cost'], [formatTokens(now_.output), 'output']]
          .map(([value, id]) => h('span', '', h('b', '', value), t(`leaderboard.sort.${id}`))))];
      const me = ownRow();
      if (me && !mine) {
        const gap = row.tokens - me.tokens;
        content.push(h('p', 'leaderboard-line', t(gap >= 0 ? 'leaderboard.more' : 'leaderboard.less', { value: formatTokens(Math.abs(gap)) })));
      }
      if (failed) content.push(h('p', 'leaderboard-empty', t('leaderboard.errorUnavailable')));
      if (detail) {
        const ranks = detail.trend[period === 'all' ? 'all' : 'month'].map((/** @type {any} */ entry) => entry[1]);
        if (ranks.length > 1) content.push(section(t('leaderboard.rankTrend'), t('leaderboard.best', { rank: Math.min(...ranks) }), rankChart(310, 46, ranks)));
        const daily = detail.days.map((/** @type {any} */ [date, tokens, cost]) => ({ date, tokens, cost }));
        const start = new Date(`${detail.today}T00:00:00Z`);
        start.setUTCDate(start.getUTCDate() - HEATMAP_DAYS);
        const map = charts.contribHeatmap(charts.computeHeatmapIntensities(daily), { cell: 9, gap: 3, startDate: start.toISOString().slice(0, 10), endDate: detail.today });
        const canvas = h('div', 'home-activity-canvas leaderboard-heatmap');
        canvas.innerHTML = charts.heatmapSvg(map, { radius: 2, monthLabel: (/** @type {any} */ month) => options.monthLabel(month.label),
          titleOf: (/** @type {any} */ cell) => `${shortDate(cell.date)} · ${formatTokens(cell.tokens)}` });
        content.push(section(t('leaderboard.halfYear'), t('leaderboard.streak', { days: detail.streak.current }), canvas));
        content.push(section(t('leaderboard.tools'), t('leaderboard.allTime'), bars(detail.tools, ({ name }) => [toolIcon(name), options.toolLabel(name), options.toolColor(name)])));
        content.push(section(t('leaderboard.models'), t('leaderboard.allTime'), bars(detail.models, ({ name }) => [null, modelName(name), 'var(--muted)'])));
      } else if (!failed) content.push(h('div', 'leaderboard-pending'));
      content.push(button('leaderboard-link leaderboard-github', 'GitHub', () => void api.leaderboard('openProfile', row.login), h('span', 'about-settings-github-mark'), `github.com/${row.login}`));
      els.panel.replaceChildren(...content);
    }

    /** @param {string} name */
    const modelName = name => (name === 'other' ? t('leaderboard.other') : name);

    // ---- Joining and managing --------------------------------------------------

    /** @param {string} back @param {Node | string} [action] */
    function head(back, action = '') {
      return h('div', 'leaderboard-head', button('back-home-button', back, () => open('board'), h('span', 'back-home-icon'), back), action);
    }

    /** @param {string} key @param {boolean} checked @param {(checked: boolean) => void} change */
    function toggle(key, checked, change) {
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.className = 'tm-ui-checkbox settings-switch';
      input.setAttribute('role', 'switch');
      input.checked = checked;
      input.disabled = busy;
      input.addEventListener('change', () => change(input.checked));
      return h('label', 'leaderboard-option', h('span', '', t(`leaderboard.${key}`), h('small', '', t(`leaderboard.${key}Note`))), input);
    }

    /**
     * Runs one request; the switches fall back to the last known status if it fails.
     * @param {() => Promise<any>} request
     */
    async function run(request) {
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
      }
    }

    async function loadDevices() {
      devices = await api.leaderboard('preview');
      if (!devices?.length) failure = 'leaderboard.noHistory';
    }

    /** The devices, with a switch for each one this computer only relays. @param {boolean} plain */
    function deviceRows(plain) {
      return (devices || []).map(device => {
        const text = h('span', '', device.name, h('small', '', t('leaderboard.deviceDays', { days: device.days, tokens: formatTokens(device.tokens) })));
        if (device.local) return h('div', 'leaderboard-option', text, h('small', '', t('leaderboard.thisDevice')));
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.className = 'tm-ui-checkbox settings-switch';
        input.setAttribute('role', 'switch');
        input.checked = device.included;
        input.addEventListener('change', () => {
          device.included = input.checked;
          if (plain) paint();
          else void run(() => api.leaderboard('setDeviceIncluded', device.source, input.checked));
        });
        return h('label', 'leaderboard-option', text, input);
      });
    }

    function paintJoin() {
      if (status.phase === 'joining') {
        els.panel.replaceChildren(head(t('views.leaderboard')), h('div', 'leaderboard-waiting', h('h2', '', t('leaderboard.waiting')), h('p', 'leaderboard-line', t('leaderboard.waitingNote')),
          button('leaderboard-retry', t('leaderboard.cancel'), () => void api.leaderboard('cancelJoin'))));
        return;
      }
      const counted = (devices || []).filter(device => device.included);
      const sum = (/** @type {'tokens' | 'cost'} */ field) => counted.reduce((total, device) => total + device.month[field], 0);
      const day = latestDay(devices || []);
      const line = (/** @type {Share} */ row, /** @type {Node | null} */ icon, /** @type {string} */ name) => h('div', 'leaderboard-sent-row', icon || h('span'), h('span', 'leaderboard-name', name),
        h('b', '', formatTokens(row.tokens)), h('span', '', formatCost(row.cost)));
      const join = button('leaderboard-primary', t(status.phase === 'signed_out' ? 'leaderboard.signInAgain' : 'leaderboard.join'), () => void run(async () => {
        if (!devices?.length) await loadDevices();
        if (!devices?.length) return;
        return api.leaderboard('join', { ...choices, excluded: devices.filter(device => !device.included).map(device => device.source) });
      }), h('span', 'about-settings-github-mark'), t(status.phase === 'signed_out' ? 'leaderboard.signInAgain' : 'leaderboard.join'));
      join.disabled = busy;
      els.panel.replaceChildren(head(t('views.leaderboard')), h('h2', '', t('leaderboard.joinTitle')),
        h('div', 'leaderboard-row is-me is-sample', h('span', 'leaderboard-avatar', h('span', 'about-settings-github-mark')), h('span', 'leaderboard-name', t('leaderboard.yourName')),
          h('span', 'leaderboard-figures', h('b', '', devices ? formatTokens(sum('tokens')) : '—'), h('span', '', devices ? formatCost(sum('cost')) : '—'))),
        ...[message()].filter(node => node !== null),
        ...(devices && devices.length > 1 ? [section(t('leaderboard.devices'), '', ...deviceRows(true))] : []),
        ...(day ? [h('div', 'leaderboard-sent', h('div', 'leaderboard-sent-head', h('span', '', t('leaderboard.sent', { date: shortDate(day.date) })), h('span', '', `${t('leaderboard.sort.tokens')} / ${t('leaderboard.sort.cost')}`)),
          ...day.tools.map(row => line(row, toolIcon(row.name), options.toolLabel(row.name))), h('hr'), ...day.models.map(row => line(row, null, modelName(row.name))))] : []),
        h('p', 'leaderboard-line', t('leaderboard.neverSent')),
        toggle('includePast', choices.includePast, checked => { choices.includePast = checked; }),
        toggle('showLive', choices.showLive, checked => { choices.showLive = checked; }), join);
    }

    function paintManage() {
      const mine = (near.get(`${period}|tokens`) || []).find(isMe) || { id: 0, login: status.login, name: status.name };
      const updated = status.paused ? t('leaderboard.paused') : status.lastUploadAt ? t('leaderboard.lastUpload', { time: when(status.lastUploadAt) }) : t('leaderboard.notUploaded');
      els.panel.replaceChildren(head(t('views.leaderboard'), h('span', 'leaderboard-updated', updated)), identity(mine, status.login),
        ...[message()].filter(node => node !== null),
        toggle('keepUploading', !status.paused, checked => void run(() => api.leaderboard('setPaused', !checked))),
        toggle('showLive', status.showLive, checked => void run(() => api.leaderboard('setShowLive', checked))),
        section(t('leaderboard.devices'), t('leaderboard.onlyYou'), ...deviceRows(false), h('p', 'leaderboard-line', t('leaderboard.devicesNote'))),
        confirming ? h('div', 'leaderboard-confirm', h('p', 'leaderboard-line', t('leaderboard.leaveNote')), h('div', '',
          button('leaderboard-retry', t('leaderboard.cancel'), () => { confirming = false; paint(); }),
          button('leaderboard-retry is-danger', t('leaderboard.leaveConfirm'), () => void run(async () => {
            const next = await api.leaderboard('leave');
            boards.clear();
            near.clear();
            devices = null;
            return next;
          }))))
          : button('leaderboard-link leaderboard-leave', t('leaderboard.leave'), () => { confirming = true; paint(); els.panel.scrollTop = els.panel.scrollHeight; }));
    }

    // ---- Page ------------------------------------------------------------------

    function paint() {
      if (!shown) return;
      moreObserver?.disconnect();
      moreObserver = null;
      const scroll = els.panel.scrollTop;
      els.shell.classList.toggle('leaderboard-subpage', page !== 'board');
      for (const tab of els.tabs.querySelectorAll('.tab')) {
        const active = /** @type {HTMLElement} */ (tab).dataset.scope === period;
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-pressed', String(active));
      }
      els.tabs.style.setProperty('--period-index', String(['day', 'month', 'all'].indexOf(period)));
      ({ board: paintBoard, person: paintPerson, join: paintJoin, manage: paintManage })[page]();
      els.panel.scrollTop = scroll;
    }

    /** @param {string} selector */
    const focus = selector => /** @type {HTMLElement | null} */ (els.panel.querySelector(selector))?.focus({ preventScroll: true });

    /** @param {'board' | 'person' | 'join' | 'manage'} next */
    function open(next) {
      if (page === 'board') boardScroll = els.panel.scrollTop;
      const from = page === 'person' ? person?.row.login : '';
      page = next;
      confirming = false;
      failure = '';
      paint();
      els.panel.scrollTop = next === 'board' ? boardScroll : 0;
      if (next === 'board') {
        void loadBoard();
        if (from) focus(`[data-login="${from}"]`);
      } else focus('.back-home-button');
      if (next === 'join' || next === 'manage') {
        void loadDevices().catch(() => { failure = 'leaderboard.errorUnavailable'; }).then(() => { if (page === next) paint(); });
      }
      if (next === 'manage') void api.leaderboard('refresh').then(accept, () => {});
    }

    /** @param {any} next */
    function accept(next) {
      const joined = next.phase === 'joined';
      const changed = next.phase !== status.phase;
      if (changed) failure = '';
      if (changed && next.phase === 'signed_out') choices.includePast = next.includesPast;
      const uploaded = next.lastUploadAt !== status.lastUploadAt;
      status = next;
      onStatus(status);
      if (changed && ((joined && page === 'join') || (!joined && page === 'manage'))) {
        if (!joined && scope === 'near') scope = 'all';
        open('board');
      }
      if (shown && (changed || uploaded) && page === 'board') void loadBoard({ force: true });
      paint();
    }

    els.tabs.addEventListener('click', event => {
      const tab = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest('.tab[data-scope]'));
      if (tab && tab.dataset.scope !== period) choose(() => { period = tab.dataset.scope || 'month'; });
    });
    api.onLeaderboardPush(accept);
    void api.leaderboard('status').then(accept, () => {});

    return {
      /** Called on every App render, so it only works when the page opens or its data is old. */
      show() {
        const opening = !shown;
        shown = true;
        if (opening) {
          paint();
          void api.leaderboard('opened').catch(() => {});
        }
        if (page === 'board' && !document.hidden) void loadBoard();
      },
      hide() {
        if (!shown) return;
        shown = false;
        page = 'board';
        boardScroll = 0;
        moreObserver?.disconnect();
        els.shell.classList.remove('leaderboard-subpage');
        closeHeadline();
        els.panel.replaceChildren();
      },
      render: paint,
      /** From Settings: straight to joining or managing. */
      openAccount() { open(status.phase === 'joined' ? 'manage' : 'join'); }
    };
  }

  return { createLeaderboardView, latestDay, noticeKey, rankLine };
});
