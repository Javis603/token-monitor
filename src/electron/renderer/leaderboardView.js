// @ts-check
'use strict';

(function exposeLeaderboardView(root, factory) {
  const helpApi = typeof module === 'object' && module.exports ? require('./helpPopover') : /** @type {any} */ (root).TokenMonitorHelpPopover;
  const money = typeof module === 'object' && module.exports ? require('../../shared/compactMoney') : /** @type {any} */ (root).TokenMonitorCompactMoney;
  const replayApi = typeof module === 'object' && module.exports ? require('./leaderboardReplay') : /** @type {any} */ (root).TokenMonitorLeaderboardReplay;
  const api = factory(helpApi, money, replayApi);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) /** @type {any} */ (root).TokenMonitorLeaderboardView = api;
})(typeof window !== 'undefined' ? window : null, function createLeaderboardViewApi(/** @type {typeof import('./helpPopover')} */ helpApi, /** @type {typeof import('../../shared/compactMoney')} */ money, /** @type {typeof import('./leaderboardReplay')} */ replayApi) {
  const SORTS = ['tokens', 'cost'];
  /** @type {[number, string][]} */
  const PACES = [[0, 'auto'], [3600, 'hour'], [6 * 3600, 'sixHours'], [24 * 3600, 'day']];
  const SCOPES = ['all', 'near', 'following'];
  const PAGE_SIZE = 50;
  const FOLLOW_LIMIT = 200;
  // The service rebuilds the people rankings every minute.
  const STALE_MS = 60_000;
  const RETRY_MS = 5_000;
  const REFRESH_MS = 5 * 60_000;
  const RANKING_SOON_MS = 15_000;
  const HEATMAP_DAYS = 182;
  // As far back as the service lists single days.
  const WIDE_HEATMAP_DAYS = 369;
  const RISE = { width: 200, height: 48 };
  const FOLLOWING_KEY = 'token-monitor:leaderboard-following';
  const DAY_FIGURES = ['trends.activeDays', 'trends.currentStreak', 'trends.longestStreak', 'trends.peakDay'];
  /** What a period is called: in the App, and in the Dashboard with its tabs beside it. @type {Record<string, [string, string]>} */
  const PERIOD_NAMES = {
    day: ['trayComposer.period.today', 'dashboard.period.today'], yesterday: ['periodRange.yesterday', 'dashboard.period.yesterday'],
    week: ['periodRange.week', 'dashboard.period.week'], month: ['periodRange.month', 'dashboard.period.month'],
    all: ['leaderboard.allTime', 'dashboard.period.allTime']
  };
  const DAILY_DAYS = 30;
  /** This many names have a colour of their own in the daily chart, the rest share one. */
  const DAILY_NAMES = 4;
  /** Each type with its colour in the Dashboard's overview. */
  const TOKEN_TYPES = [['input', 'cacheMiss', 'dashboard.anatomy.input'], ['cacheRead', 'cacheRead', 'dashboard.anatomy.cacheRead'], ['cacheWrite', 'cacheWrite', 'dashboard.anatomy.cacheWrite'], ['output', 'output', 'leaderboard.output'], ['unclassified', 'unclassified', 'dashboard.tooltip.unclassified']];

  /**
   * @typedef {{ name: string, tokens: number, cost: number }} Share
   * @typedef {{date: string, tools: Record<string, number[]>, models: Record<string, number[]>}} UploadDay
   * @typedef {{
   *   source: string, local: boolean, name: string, included: boolean, tokens: number, cost: number, allTime?: number[],
   *   daily: UploadDay[], modelNames: Record<string, string>
   * }} Device
   */

  /**
   * What has no public name is many things at once, so it comes last at any size.
   * @param {Share[]} rows
   */
  const restLast = rows => [...rows].sort((a, b) => Number(a.name === 'other') - Number(b.name === 'other'));

  /** A day counts once even when several devices have usage that day. @param {Device[]} devices */
  function sharingTotals(devices) {
    const dates = new Set();
    let tokens = 0;
    let cost = 0;
    for (const device of devices) {
      if (!device.included) continue;
      tokens += device.tokens;
      cost += device.cost;
      for (const { date } of device.daily) dates.add(date);
    }
    return { tokens, cost, dates: [...dates].sort().reverse() };
  }

  /** Build the table and JSON from exactly the same rows. @param {Device[]} devices @param {string} date */
  function previewDay(devices, date) {
    const sources = [];
    /** @type {Map<string, Share>} */
    const tools = new Map();
    /** @type {Map<string, Share>} */
    const models = new Map();
    /** @param {Map<string, Share>} sums @param {string} name @param {number[]} row */
    function add(sums, name, row) {
      const sum = sums.get(name) || { name, tokens: 0, cost: 0 };
      sum.tokens += row[0];
      sum.cost += row[5] / 1e6;
      sums.set(name, sum);
    }
    for (const device of devices) {
      if (!device.included) continue;
      const day = device.daily.find(row => row.date === date);
      if (!day) continue;
      sources.push({ id: device.source, ...(device.allTime ? { allTime: device.allTime } : {}), days: [day] });
      for (const [tool, row] of Object.entries(day.tools)) add(tools, tool, row);
      for (const [key, row] of Object.entries(day.models)) add(models, device.modelNames[key], row);
    }
    /** @param {Map<string, Share>} sums */
    const sorted = sums => restLast([...sums.values()].sort((a, b) => b.tokens - a.tokens));
    return { sources, tools: sorted(tools), models: sorted(models) };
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
   * Match the share card's 10K threshold after conversion. Keep ranking rows
   * and hover values unabridged so close amounts are distinguishable.
   * @param {any} currencyApi @param {() => string} getCurrency
   * @param {() => string} [getUnits] @param {() => string} [getLocale]
   */
  function costFormatter(currencyApi, getCurrency, getUnits = () => 'western', getLocale = () => 'en') {
    /** @param {number} usd @param {'summary'} [style] */
    return (usd, style) => {
      const currency = currencyApi.normalizeCurrency(getCurrency());
      const amount = currencyApi.convertUsd(usd, currency);
      if (style === 'summary' && amount >= 10_000) {
        return money.formatCompactCurrencyFromUsd(usd, currency, getUnits(), getLocale(), { fractionDigits: 2, keepTrailingZeros: false });
      }
      return currencyApi.formatCurrencyAmount(amount, currency, amount >= 100 ? 0 : undefined);
    };
  }

  /**
   * @param {Document} document @param {ReturnType<typeof costFormatter>} format
   * @param {number} usd @param {(value: string) => string} [label]
   */
  function costSummary(document, format, usd, label = value => value) {
    const short = format(usd, 'summary');
    const full = format(usd);
    if (short === full) return label(full);
    const span = document.createElement('span');
    span.className = 'leaderboard-cost';
    span.textContent = label(short);
    span.setAttribute('role', 'group');
    span.setAttribute('aria-label', label(full));
    return span;
  }

  /** Ranks are kept once a day, too few to draw today. @param {string} period */
  const hasRankTrend = (period) => period === 'week' || period === 'month' || period === 'all';

  /** @param {any} detail @param {string} sort @param {string} period */
  function rankTrend(detail, sort, period) {
    // A service that is not updated yet has no week.
    return hasRankTrend(period) && detail?.trend[sort][period] || [];
  }

  /** @param {unknown} saved */
  function followedIds(saved) {
    return Array.isArray(saved) ? [...new Set(saved.filter(id => Number.isSafeInteger(id) && id > 0))] : [];
  }

  /** A full list still allows unfollowing. @param {number[]} ids @param {number} id */
  function followChoice(ids, id) {
    const followed = ids.includes(id);
    const full = !followed && ids.length >= FOLLOW_LIMIT;
    const label = full ? 'leaderboard.followLimit' : followed ? 'leaderboard.unfollow' : 'leaderboard.follow';
    return { followed, full, label, next: full ? null : followed ? ids.filter(other => other !== id) : [...ids, id] };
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
   * Count transit time against the remaining cache lifetime on return.
   * @param {{builtAt?: number | null, cache?: {control: string | null, age: string | null}}} board
   * @param {number} sent
   * @param {number} [freshMs]
   */
  function boardFreshFrom({ builtAt, cache }, sent, freshMs = STALE_MS) {
    const published = builtAt && Number.isSafeInteger(builtAt) && builtAt > 0 && builtAt <= sent ? builtAt : sent;
    const at = sent - published >= freshMs ? sent - freshMs + RETRY_MS : published;
    const maxAge = cache?.control?.match(/\bmax-age=(\d+)/i);
    if (!maxAge) return at;
    const remaining = Math.max(0, Number(maxAge[1]) - (Number(cache?.age) || 0));
    return Math.min(at, sent + remaining * 1000 - freshMs);
  }

  /** Replace only missing blocks with empty places. In particular, an async
   * correction must not shrink a long list while its replacement is loading.
   * @param {Map<number, any[]>} pages @param {number} end @param {number} people */
  function pageRows(pages, end, people) {
    const rows = [];
    for (let offset = 0; offset < end; offset += PAGE_SIZE) {
      const block = pages.get(offset);
      if (block) rows.push(...block);
      else for (let i = offset; i < Math.min(offset + PAGE_SIZE, people); i++) rows.push({ placeholder: true, rank: i + 1 });
    }
    return rows;
  }

  /** @template {{id:number, placeholder?:boolean}} T @param {T[]} rows */
  function replayRows(rows) {
    const selected = [];
    for (const row of rows) {
      if (row.placeholder) continue;
      selected.push(row);
      if (selected.length === PAGE_SIZE) break;
    }
    return selected;
  }

  /** Layout placeholders preserve scroll height but cannot satisfy a read.
   * @param {any} board */
  function hasRanking(board) {
    return Boolean(board?.rows && (!board.pages || board.pages.size || !board.people));
  }

  /** @param {any} list @param {number} version */
  function retired(list, version) {
    const end = list.pages && list.end > PAGE_SIZE ? list.end : 0;
    const pages = new Map();
    return { version, pages, end, rows: end ? pageRows(pages, end, list.people) : null,
      near: [], nearComplete: false, nearPending: false, at: 0 };
  }

  /** @param {Map<string, any>} lists @param {string} key @param {number | undefined} version */
  function invalidateOlder(lists, key, version) {
    const list = lists.get(key);
    if (!list || version === undefined || (list.version ?? 0) >= version) return false;
    const hadRows = hasRanking(list);
    Object.assign(list, retired(list, version));
    // Replacing the entry detaches an in-flight append from the new publication.
    if (list.loading === 'more') lists.set(key, { ...list, loading: false });
    return hadRows;
  }

  /** First row of each 50-place block, relative to the window or desktop scroller.
   * @param {HTMLElement | null} list @param {HTMLElement} [root] */
  function visiblePages(list, root) {
    if (!list) return [0];
    const bounds = root ? root.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
    const offsets = [];
    for (const marker of list.querySelectorAll('[data-page-offset]')) {
      const { top } = marker.getBoundingClientRect();
      if (top >= bounds.bottom) break;
      if (top <= bounds.top) offsets.length = 0;
      offsets.push(Number(/** @type {HTMLElement} */ (marker).dataset.pageOffset));
    }
    return offsets.length ? offsets : [0];
  }

  /** Keep the scroll extent, but never reuse identities from another publication.
   * Missing blocks occupy their original places until scrolled into view.
   * @param {any} held @param {{more?: boolean, force?: boolean, offsets?: number[], visible?: number[], reader?: number}} options
   * @param {(offset: number, refresh: boolean, includeRank: boolean, limit?: number) => Promise<any>} read */
  async function readBoardPage(held, { more = false, force = false, offsets, visible = offsets, reader }, read) {
    const version = held.version;
    const requested = more ? [held.end] : offsets || [0];
    const block = (/** @type {number} */ offset) => ({ offset, page: /** @type {any} */ (null), retried: false });
    const parts = requested.map(block);
    // The first row of a block needs the preceding block for the gap.
    const onPage = reader && requested.some(offset => held.pages?.get(offset)?.some((/** @type {any} */ row) =>
      row.id === reader && (!offset || row.rank !== offset + 1 || requested.includes(offset - PAGE_SIZE))));
    // Keep ordinary first-page reads shareable. On a return, a known
    // off-page rank can travel with the visible blocks in one response.
    const returning = reader && held.pages?.has(0);
    const pin = !more && !onPage ? parts.at(-1) : undefined;
    const pairFirst = force || (returning && pin);
    // A successful block can prove the old rows obsolete even if another fails first.
    const fetchParts = async (/** @type {typeof parts} */ batch) => {
      // A manual refresh bypasses the cache anyway. Split the combined
      // response by rank because moderation can leave holes.
      const [first, second] = batch;
      if (!more && batch.length === 2 && (first.offset > 0 || pairFirst) && second.offset === first.offset + PAGE_SIZE) {
        const both = await read(first.offset, force, second === pin, 2 * PAGE_SIZE);
        first.page = both;
        if (both.limit === 2 * PAGE_SIZE) {
          first.page = { ...both, rows: both.rows.filter((/** @type {any} */ row) => row.rank <= second.offset) };
          second.page = { ...both, rows: both.rows.filter((/** @type {any} */ row) => row.rank > second.offset) };
        } else {
          // An older Worker or the plain-page retry only returned one block.
          second.page = await read(second.offset, force, false);
        }
        return;
      }
      const results = await Promise.allSettled(batch.map(async part => {
        const includeRank = part === pin && (force || requested[0] > 0 || Boolean(returning));
        part.page = await read(part.offset, force, includeRank);
      }));
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    };

    // An append can reveal a new publication. Include only the visible blocks
    // and retry each older block once, even if a retry advances the version.
    let page;
    try {
      await fetchParts(parts);
      if (more && !hasRanking(held)) return { board: held, refreshed: force };
      const allowRetry = !force || (held.version !== version && !hasRanking(held));
      page = parts[0].page;
      for (;;) {
        for (const part of parts) if (part.page.version > page.version) page = part.page;
        if (page.version > held.version && visible) {
          const { people } = page;
          const missing = visible.filter(offset => offset < people && !parts.some(part => part.offset === offset));
          if (missing.length) {
            const extra = missing.map(block);
            parts.push(...extra);
            await fetchParts(extra);
            continue;
          }
        }
        const target = Math.max(held.version ?? 0, page.version ?? 0);
        const stale = parts.filter(part => part.page.version < target);
        if (!stale.length) break;
        if (held.version > version && hasRanking(held) && page.version <= held.version) return { board: held, refreshed: true };
        if (!allowRetry || stale.some(part => part.retried)) throw new Error('Older leaderboard version');
        force = true;
        for (const part of stale) part.retried = true;
        await fetchParts(stale);
      }
    } catch (error) {
      const latest = Math.max(...parts.map(part => part.page?.version ?? 0));
      if (latest > (held.version ?? 0)) Object.assign(held, retired(held, latest));
      throw error;
    }
    if (!offsets || page.people == null) return { board: page, refreshed: force };
    // All accepted blocks now belong to the same publication.
    // Use the final first block, including any tool totals and their cache age after a retry.
    page = parts[0].page;
    if (pin?.page.around && pin.page !== page) page = { ...page, around: pin.page.around };
    const pages = new Map(held.version === page.version ? held.pages : []);
    for (const part of parts) {
      if (!part.offset || part.offset < page.people) pages.set(part.offset, part.page.rows);
    }
    const end = Math.min(Math.max(held.end || 0, ...requested.map(n => n + PAGE_SIZE)), Math.ceil(page.people / PAGE_SIZE) * PAGE_SIZE);
    const rows = pageRows(pages, end, page.people);
    return { board: { ...page, pages, rows, end, done: end >= page.people }, refreshed: force };
  }

  /**
   * The public page includes the rows used for the reader's rank and gap.
   * Only a complete +/-3 range can also serve the separate Nearby tab.
   * @param {any} board
   * @param {number} id
   */
  function nearbyFromPage(board, id) {
    const { around } = board;
    if (around?.id === id && around.version === board.version) return { rows: around.rows, complete: true };
    const mine = board.rows.find((/** @type {any} */ row) => row.id === id);
    if (!mine) return null;
    const first = Math.max(1, mine.rank - 3);
    const last = Math.min(board.people, mine.rank + 3);
    const rows = board.rows.filter((/** @type {any} */ row) => !row.placeholder && row.rank >= first && row.rank <= last);
    if (mine.rank > 1 && (mine.rank - 1) % PAGE_SIZE === 0 && !rows.some((/** @type {any} */ row) => row.rank === mine.rank - 1)) return null;
    return { rows, complete: rows.length === last - first + 1 };
  }

  /**
   * Match the App's headline to the displayed list. A rank lookup failure
   * leaves the list usable unless Nearby proved it was superseded.
   * @param {any} board
   * @param {number | null} id Only a contiguous page can supply neighbours.
   * @param {(version: number) => Promise<any>} refreshList
   * @param {(force: boolean) => Promise<any>} readNear
   * @param {boolean} [canRetryNear]
   */
  async function withNearby(board, id, refreshList, readNear, canRetryNear = true) {
    const local = id && nearbyFromPage(board, id);
    if (local) return { ...board, near: local.rows, nearComplete: local.complete };
    let mine;
    try {
      mine = await readNear(false);
      // Even a cache bypass can precede a publication seen by the later rank read.
      if (mine.version > board.version) {
        const refreshed = await refreshList(mine.version);
        if (refreshed.version >= board.version) board = refreshed;
      } else if (canRetryNear && mine.version < board.version) mine = await readNear(true);
      if (mine.version !== undefined && mine.version === board.version) {
        return { ...board, near: mine.rows, nearComplete: true };
      }
    } catch {
      // A failed correction still leaves us with the version seen by Nearby.
    }
    if (mine?.version > board.version) {
      // Keep the minimum version for the next read, without displaying stale rows.
      const { version, builtAt, people, cache } = mine;
      return { version, builtAt, people, cache, rows: null, near: [], nearComplete: false, failed: 'refresh' };
    }
    const updated = id && nearbyFromPage(board, id);
    if (updated) return { ...board, near: updated.rows, nearComplete: updated.complete };
    return { ...board, near: [], nearComplete: false, nearFailed: true };
  }

  /**
   * A day of a person, as the service lists it.
   * @typedef {[date: string, tokens: number, cost: number, messages: number, tools: [string, number, number][], models: [string, number, number][], types: number[]]} PersonDay
   * @typedef {{ totals: Record<string, number>, tools: Share[], models: Share[] }} Mix
   */

  /** Also a day without usage. @param {{ days: PersonDay[] }} detail @param {string} date @returns {PersonDay} */
  const dayOf = (detail, date) => detail.days.find(day => day[0] === date) || [date, 0, 0, 0, [], [], []];

  /**
   * What a period was made of, or one day of it. Undefined without usage in the period.
   * @param {any} detail @param {string} period @param {string} [date]
   * @returns {Mix | undefined}
   */
  function mixOf(detail, period, date = '') {
    if (!date) return period === 'all' ? detail : detail.mixes[period];
    const [, tokens, cost, messages, tools, models, [input, output, cacheRead, cacheWrite, unclassified]] = dayOf(detail, date);
    const named = (/** @type {[string, number, number][]} */ rows) => rows.map(([name, tokens, cost]) => ({ name, tokens, cost }));
    return { totals: { tokens, cost, messages, input, output, cacheRead, cacheWrite, unclassified }, tools: named(tools), models: named(models) };
  }

  /**
   * The newest days in parts, by tools or by models. The names used most have a colour of their own;
   * brands share colours, such as every Claude model, so the smaller ones of a brand are darker or lighter.
   * @param {any} detail @param {'tools' | 'models'} kind @param {string} metric @param {(name: string) => string} colorOf
   */
  function dailyMix(detail, kind, metric, colorOf) {
    const days = Array.from({ length: DAILY_DAYS }, (_, index) => {
      const date = new Date(`${detail.today}T00:00:00Z`);
      date.setUTCDate(date.getUTCDate() - (DAILY_DAYS - 1 - index));
      return dayOf(detail, date.toISOString().slice(0, 10));
    });
    const column = metric === 'cost' ? 2 : 1;
    /** @type {(day: PersonDay) => [string, number, number][]} */
    const rowsOf = day => day[kind === 'tools' ? 4 : 5];
    /** @type {Map<string, number>} */
    const sums = new Map();
    for (const day of days) for (const row of rowsOf(day)) sums.set(row[0], (sums.get(row[0]) || 0) + row[column]);
    const ranked = [...sums].filter(([name]) => name !== 'other').sort((a, b) => b[1] - a[1]).map(([name]) => name);
    const own = ranked.slice(0, DAILY_NAMES);
    // One name left over takes no more room than "other" does.
    if (ranked.length === DAILY_NAMES + 1 && !sums.has('other')) own.push(ranked[DAILY_NAMES]);
    /** @type {Map<string, number>} */
    const used = new Map();
    // Over all time, so a colour stays with its name.
    const colors = new Map(detail[kind].map((/** @type {Share} */ { name }) => {
      const base = colorOf(name);
      const place = used.get(base) || 0;
      used.set(base, place + 1);
      return [name, [base, `color-mix(in oklab, ${base} 58%, #11151b)`, `color-mix(in oklab, ${base} 55%, #fff)`, `color-mix(in oklab, ${base} 34%, #11151b)`][place % 4]];
    }));
    colors.delete('other');
    const list = days.map(day => {
      /** @type {Map<string, number>} */
      const parts = new Map(own.map(name => [name, 0]));
      for (const row of rowsOf(day)) {
        const name = own.includes(row[0]) ? row[0] : 'other';
        parts.set(name, (parts.get(name) || 0) + row[column]);
      }
      return { date: day[0], total: Number(day[column]), parts: [...parts].filter(([, value]) => value > 0) };
    });
    return { days: list, colors, most: Math.max(...list.map(day => day.total)) || 1, names: [...own, ...(list.some(day => day.parts.some(([name]) => name === 'other')) ? ['other'] : [])] };
  }

  /**
   * The days each figure below the calendar is about, in the order of DAY_FIGURES. Of the current run
   * that is the part in the calendar. What lies outside has none to show.
   * @param {any} detail @returns {string[][]}
   */
  function figureDays({ days, streak, peak }) {
    /** @type {string[][]} */
    const runs = [];
    const dates = days.map((/** @type {PersonDay} */ [date]) => date);
    for (const date of dates) {
      const run = runs.at(-1);
      if (run && Date.parse(date) - Date.parse(run[run.length - 1]) === 864e5) run.push(date);
      else runs.push([date]);
    }
    const current = streak.current ? runs.at(-1) || [] : [];
    const longest = streak.longest === streak.current ? current : runs.filter(run => run.length === streak.longest).at(-1) || [];
    return [dates, current, longest, dates.filter((/** @type {string} */ date) => date === peak.date)];
  }

  /**
   * Tabs become visible, but switching back to an already visible window only gives it focus.
   * @param {Document} document
   * @param {(background?: boolean) => void} refresh
   * @param {() => void} fillVisible
   */
  function onLeaderboardReturn(document, refresh, fillVisible) {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let scrolling;
    function stop() {
      clearTimeout(timer);
      timer = undefined;
      clearTimeout(scrolling);
    }
    function schedule(delay = REFRESH_MS, run = () => refresh(true)) {
      clearTimeout(timer);
      if (!document.hidden) timer = setTimeout(() => { if (!document.hidden) run(); }, delay);
    }
    function resume() {
      if (document.hidden) return stop();
      refresh();
    }
    function checkViewport() {
      clearTimeout(scrolling);
      if (timer !== undefined && !document.hidden) scrolling = setTimeout(fillVisible, 100);
    }
    document.addEventListener('scroll', checkViewport, true);
    document.defaultView?.addEventListener('resize', checkViewport);
    document.addEventListener('visibilitychange', resume);
    document.defaultView?.addEventListener('focus', resume);
    document.defaultView?.addEventListener('online', resume);
    document.defaultView?.addEventListener('pageshow', event => { if (event.persisted) resume(); });
    return { resume, schedule, stop, checkViewport };
  }

  /**
   * The leaderboard page: the ranking, one person, joining and managing. `wide` is the
   * Dashboard's version: a table instead of rows, and the period tabs inside the page.
   * @param {{
   *   document: Document, api: any, storage: Storage, charts: any, domApi: any,
   *   els: { panel: HTMLElement, headline: HTMLElement, tabs: HTMLElement, shell: HTMLElement, scroller?: HTMLElement },
   *   translate: (key: string, params?: object) => string, getLocale: () => string,
   *   counters: { animate: (el: HTMLElement, from: number, to: number) => void, cancel: (el: HTMLElement) => void },
   *   formatTokens: (value: number) => string, formatCost: ReturnType<typeof costFormatter>,
   *   formatFullTokens: (value: number) => string,
   *   toolLabel: (id: string) => string, toolColor: (id: string) => string, hasToolIcon: (id: string) => boolean,
   *   monthLabel: (label: string) => string, wide?: { onPaint: (tabs: HTMLElement) => void }, onStatus?: (status: any) => void, isWindowVisible?: () => boolean, now?: () => number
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
    let status = { available: false, phase: 'out', id: 0, error: '', status: 'ok' };
    /** @type {'board' | 'person' | 'join' | 'manage' | 'sent'} */
    let page = 'board';
    /** @type {'join' | 'manage'} Where the page about uploaded data goes back to. */
    let sentFrom = 'join';
    let sentDate = '';
    let shown = false;
    let period = 'month';
    let sort = 'tokens';
    let scope = 'all';
    /** @type {Map<string, any>} Boards by period, sort and scope; the last one stays while the next loads. */
    const boards = new Map();
    let boardSession = 0;
    /** @type {Map<string, any[]>} This person and their neighbours, by period and sort. */
    const near = new Map();
    /** @type {any} */
    let person = null;
    /** @type {HTMLDialogElement | null} In the Dashboard a person floats over the ranking instead of replacing it. */
    let float = null;
    /** @type {ReturnType<typeof replayApi.openReplay> | undefined} */
    let replay;
    function closeReplay() {
      replay?.close();
      replay = undefined;
    }
    let floatPeriod = period;
    /** The day picked in the calendar of the open person, or ''. */
    let pickedDay = '';
    /** Where the keyboard is in the calendar. The newest day until it moves. */
    let calendarDay = '';
    /** Which figure below the calendar keeps its days bright, or -1. */
    let lit = -1;
    /** @type {'tools' | 'models'} */
    let dailyKind = 'tools';
    /** @type {Device[] | null} */
    let devices = null;
    /** Explicit switch choices outlive individual sync snapshots. @type {Map<string, boolean>} */
    const joinChoices = new Map();
    /** @type {{dispose: () => void} | null} */
    let deviceHelp = null;
    let previews = 0;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let historyWait;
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
    const windowVisible = () => shown && !document.hidden && (options.isWindowVisible?.() ?? true);
    let viewing = false;
    function syncViewing() {
      const visible = windowVisible();
      if (visible === viewing) return;
      viewing = visible;
      void api.leaderboard('viewing', visible).catch(() => {});
    }
    document.addEventListener('visibilitychange', syncViewing);
    const boardVisible = () => windowVisible() && page === 'board' && !float?.open;
    const viewingSelf = () => windowVisible() && (page === 'person' || float?.open) && isMe(person.row);
    let pendingUpload = 0;
    let checkedUpload = 0;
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
    const nearRows = () => boards.get(boardKey())?.near || near.get(`${period}|${sort}`) || [];
    const ownRow = () => nearRows().find(isMe);
    /** GitHub ids, because a login can be given up and taken by someone else. */
    const following = () => {
      try {
        const saved = JSON.parse(storage.getItem(FOLLOWING_KEY) || '[]');
        return followedIds(saved);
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

    function message() {
      const key = failure || noticeKey(status);
      if (!key) return null;
      const node = h('p', 'leaderboard-notice', t(key));
      node.setAttribute('role', 'status');
      return node;
    }

    // ---- Ranking ---------------------------------------------------------------

    function clearBoards() {
      // A late correction must not cross a sign-out, even for the same id.
      boardSession++;
      pendingUpload = 0;
      checkedUpload = 0;
      boards.clear();
      near.clear();
    }

    /** @param {string} key @param {string} place @param {any} board @param {number} startedAt */
    function publishBoard(key, place, board, startedAt) {
      board.at = boardFreshFrom(board, startedAt);
      board.end ??= PAGE_SIZE;
      board.done ??= key !== `${place}|all` || board.end >= board.people;
      boards.set(key, board);
      updateSiblings(key, place, board);
    }

    /** @param {string} key @param {string} place @param {any} board */
    function updateSiblings(key, place, board) {
      for (const [other, sibling] of boards) {
        if (other === key || !other.startsWith(`${place}|`)) continue;
        const invalidated = invalidateOlder(boards, other, board.version);
        if (invalidated && other === boardKey() && page === 'board') {
          // A late response from another tab retired the visible pagination sentinel.
          paint();
          if (boardVisible() && (scope !== 'near' || key !== `${place}|all` || !board.nearComplete)) void loadBoard();
        }
        if ((sibling.builtAt || 0) < board.builtAt) sibling.at = 0;
        if (key === `${place}|near` && sibling.nearFailed && sibling.version === board.version && hasRanking(board)) {
          Object.assign(sibling, { near: board.rows, nearFailed: false });
          if (other === boardKey() && page === 'board') paint();
        }
      }
    }

    /** @param {{ more?: boolean, force?: boolean, afterUpload?: boolean, background?: boolean }} [request] */
    async function loadBoard({ more = false, force = false, afterUpload = false, background = afterUpload } = {}, selection = { period, sort, scope }) {
      const place = `${selection.period}|${selection.sort}`;
      const key = `${place}|${selection.scope}`;
      const paged = selection.scope === 'all';
      const held = boards.get(key);
      if (more && (!held?.rows || held.done)) return;
      const offsets = paged ? (key === boardKey() ? currentPages() : [0]) : undefined;
      const fresh = !force && !afterUpload && held?.queued !== 'force' && hasRanking(held) && now() - held.at < STALE_MS
        && !(held.nearFailed && now() >= held.retryAt);
      const needed = fresh ? offsets?.filter(offset => !held.pages?.has(offset)) : offsets;
      if (!more && key === boardKey() && boardVisible()) scheduleRefresh();
      if (!more && fresh && !needed?.length) {
        if (key === boardKey() && boardVisible()) lookAgainSoon();
        return;
      }
      if (held?.loading) {
        if (force) held.queued = 'force';
        else if (!more && held.loading === 'more') held.queued ??= 'refresh';
        return;
      }
      if (afterUpload) {
        checkedUpload = pendingUpload;
        pendingUpload = 0;
      }
      const startedAt = now();
      const entry = held || { rows: null };
      force ||= entry.queued === 'force';
      entry.queued = null;
      const previousVersion = entry.version;
      entry.loading = more ? 'more' : true;
      boards.set(key, entry);
      try {
        // Keep retries on the original selection if the reader changes tabs.
        const query = { ...selection, following: following() };
        const get = (/** @type {boolean} */ refresh, target = query.scope, offset = 0, includeRank = false, limit = PAGE_SIZE) => {
          // The public list is already interactive before we look up an off-page pin.
          const passive = background || (target === 'near' && query.scope !== 'near' && !refresh);
          return api.leaderboard('board', { ...query, scope: target, offset, refresh, includeRank,
            ...(passive && !force && { background: true }), ...(limit > PAGE_SIZE && { limit }) });
        };
        const { board: next, refreshed } = await readBoardPage(entry, { more, force, offsets: needed, visible: offsets, reader: status.id },
          (offset, refresh, includeRank, limit) => get(refresh, query.scope, offset, includeRank && !fresh, limit));
        if (boards.get(key) !== entry) return;
        if (entry.rows) entry.failed = false;
        if (next === entry || next.version < entry.version) entry.loading = false;
        else if ((more || fresh) && hasRanking(held) && next.version === previousVersion) {
          // Keep the rank lookup attached to this publication while adding rows.
          Object.assign(held, { rows: next.rows, pages: next.pages, end: next.end, done: next.done, loading: false });
          if (held.nearFailed || held.nearPending) {
            const local = nearbyFromPage(held, status.id);
            if (local) Object.assign(held, { near: local.rows, nearFailed: false, nearPending: false });
          }
        } else {
          const visible = () => key === boardKey() && page === 'board';
          if (held?.rows) {
            next.rows = next.rows.map((/** @type {any} */ row, /** @type {number} */ i) => {
              const previous = held.rows[i];
              if (row.placeholder || previous === row) return row;
              return previous?.id === row.id && JSON.stringify(previous) === JSON.stringify(row) ? previous : row;
            });
          }
          const nearKey = `${place}|near`;
          const joined = status.phase === 'joined';
          const local = joined && paged ? nearbyFromPage(next, status.id) : null;
          const sameRank = next.version !== undefined && held?.version === next.version ? held.near : null;
          let board = { ...next, near: query.scope === 'near' ? next.rows : local?.rows || sameRank || [],
            nearComplete: local?.complete, nearPending: joined && query.scope !== 'near' && !local };
          publishBoard(key, place, board, startedAt);
          if (board.nearPending) {
            // A separate rank must not hold up removals or a queued refresh.
            if (visible() && shown) paint();
            if (entry.queued === 'force') {
              Object.assign(board, { near: [], nearPending: false, nearFailed: true });
              return loadBoard({ force: true }, selection);
            }
            const neighbours = (/** @type {boolean} */ bypass) => {
              const cached = boards.get(nearKey);
              if (!refreshed && !bypass && board.version !== undefined && cached?.rows && now() - cached.at < STALE_MS
                && cached.version === board.version) return Promise.resolve(cached);
              return get(refreshed || bypass, 'near');
            };
            const session = boardSession;
            const correctList = async (/** @type {number} */ version) => {
              const current = boards.get(key);
              if (session !== boardSession || (!paged && current !== board)) return next;
              if (current.version >= version && hasRanking(current)) return current;
              const range = paged && visible() ? currentPages() : offsets;
              // Nearby already proved the old rows obsolete. Correct the entry
              // that owns the visible range now, even if pagination replaced it.
              const removed = invalidateOlder(boards, key, version);
              board = boards.get(key);
              updateSiblings(key, place, board);
              if (removed && visible() && shown) paint();
              const corrected = await readBoardPage(board, { force: true, offsets: range }, (offset, _refresh, _rank, limit) => get(true, query.scope, offset, false, limit));
              return corrected.board;
            };
            const result = await withNearby(next, paged ? status.id : null, correctList, neighbours, !refreshed);
            const current = boards.get(key);
            if (session !== boardSession || !current) return;
            // A partial correction may already have retired the rows at or beyond Nearby's version.
            if (result.failed && !hasRanking(current) && current.version >= result.version) {
              current.failed = 'refresh';
              if (!current.loading) current.queued = null;
              if (current.version > result.version) updateSiblings(key, place, current);
              if (visible() && shown) paint();
              return;
            }
            if (result.version < current.version) return;
            // A successful correction can shrink the list past the requested block.
            // Publish its new extent even if the visible rows still need fetching.
            const restoresList = current === board && result.version === current.version && !hasRanking(current) && result.rows != null;
            if (result.version > current.version || restoresList) {
              // A newer visible range replaces the old list. Late page reads lose
              // ownership, while a pending first page can still return newer data.
              if (current !== board && !paged) return;
              board = { ...result };
              if (!result.rows) Object.assign(board, retired(current, result.version));
              if (current.loading === true) {
                board = Object.assign(current, board, { failed: result.failed, nearPending: false, nearFailed: result.nearFailed });
              } else if (current.queued === 'force') entry.queued = 'force';
              publishBoard(key, place, board, startedAt);
            } else {
              if (current !== board || !board.nearPending) return;
              Object.assign(board, { nearPending: false, near: result.near, nearComplete: result.nearComplete, nearFailed: result.nearFailed });
            }
            if (board.nearFailed) board.retryAt = now() + RETRY_MS;
          }
          near.set(place, board.near);
          const existing = boards.get(nearKey);
          if (paged && board.nearComplete && !existing?.loading && (existing?.version ?? 0) <= board.version) {
            // Only the publication is shared. All may already be loading another page.
            const { version, builtAt, at, people, near: rows } = board;
            boards.set(nearKey, { version, builtAt, at, people, rows, near: rows, done: true });
            if (nearKey === boardKey() && page === 'board' && shown) paint();
          }
        }
      } catch {
        if (boards.get(key) !== entry) return;
        entry.loading = false;
        if (entry.version > previousVersion && !hasRanking(entry)) updateSiblings(key, place, entry);
        // Nearby may have repaired this entry while the request was in flight.
        if (!(hasRanking(entry) && entry.version > previousVersion)) entry.failed = more && hasRanking(entry) ? 'more' : 'refresh';
      }
      if (key === boardKey() && page === 'board') paint();
      const queued = entry.queued;
      entry.queued = null;
      if (queued === 'force') return loadBoard({ force: true }, selection);
      if (queued === 'refresh' && key === boardKey() && boardVisible()) resumeBoard();
      lookAgainSoon();
    }

    function currentPages() {
      const list = els.panel.querySelector('.leaderboard-list');
      return visiblePages(/** @type {HTMLElement | null} */ (list), scroller());
    }

    function fillVisible() {
      const board = boards.get(boardKey());
      if (!boardVisible() || scope !== 'all' || !board?.pages || board.failed || board.loading) return;
      // Only skip an empty map while the retired list awaits correction.
      // A published list may have shrunk past every requested block.
      if (!board.pages.size && board.at === 0) return;
      if (board.pages.size * PAGE_SIZE < board.end
        && currentPages().some(offset => !board.pages.has(offset) && offset < board.people)) void loadBoard();
    }

    // An upload changes the account immediately but not the published ranks.
    // Wait for the next build, including when this account is already ranked.
    function lookAgainSoon() {
      const board = boards.get(boardKey());
      const builtAt = board?.builtAt || 0;
      const profile = viewingSelf();
      // A background list can publish while the open profile still shows
      // pre-upload figures. Only a read of the visible view counts.
      const current = profile ? Math.min(person.at || 0, builtAt) : builtAt;
      if ((!profile && (!boardVisible() || board?.loading))
        || status.phase !== 'joined' || status.status !== 'ok' || !status.lastUploadAt
        || current >= status.lastUploadAt || now() - status.lastUploadAt >= REFRESH_MS) return;
      if (checkedUpload === status.lastUploadAt) return;
      // A second batch can arrive in the five-second grace period. Check the
      // first publication on time, then schedule the next from the new board.
      if (pendingUpload <= builtAt || now() - pendingUpload >= STALE_MS + RETRY_MS) pendingUpload = status.lastUploadAt;
      const intervals = Math.max(0, Math.floor((pendingUpload - builtAt) / STALE_MS) + 1);
      const publication = builtAt ? builtAt + intervals * STALE_MS : pendingUpload + STALE_MS;
      const delay = publication + RETRY_MS - now();
      scheduleRefresh(delay > 0 ? delay : RANKING_SOON_MS, () => {
        if (viewingSelf()) refreshPerson({ afterUpload: true });
        else if (boardVisible()) void loadBoard({ afterUpload: true });
      });
    }

    function headline() {
      const board = boards.get(boardKey());
      const label = (/** @type {string} */ text) => h('div', 'label-row', h('span', '', text));
      if (status.phase === 'joined') return ownHeadline(board);
      closeHeadline();
      dom.reconcileChildren(els.headline, [label('USERS'),
        h('div', 'leaderboard-mine', h('strong', 'total-number', hasRanking(board) ? Number(board.people).toLocaleString('en-US') : board?.failed ? '—' : h('span', 'leaderboard-ghost-total ghost-fill')),
          status.phase === 'joining' ? button('leaderboard-join', t('leaderboard.waiting'), () => open('join'))
            : button('leaderboard-join', t(status.phase === 'signed_out' ? 'leaderboard.signInAgain' : 'leaderboard.joinShort'), () => open('join'))),
        message() || h('p', 'leaderboard-line', !hasRanking(board) ? '\u00a0' : board.people
          ? costSummary(document, formatCost, board.cost, cost => t('leaderboard.total', { tokens: formatTokens(board.tokens), cost }))
          : t('leaderboard.empty'))]);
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
      if (board?.nearFailed) {
        const retry = button('leaderboard-retry', t('leaderboard.retry'), () => void loadBoard({ force: true }));
        dom.reconcileChildren(parts.foot, [message() || retry]);
        return;
      }
      const distance = !mine ? (hasRanking(board) && !board.loading && !board.nearPending && !board.failed ? t('leaderboard.notRanked') : '\u00a0')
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
      return h('span', `leaderboard-move ${places > 0 ? 'is-up' : ''}`, h('span', '', places > 0 ? '▲' : '▼'), String(Math.abs(places)));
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
      node.dataset.key = String(row.id);
      return node;
    }

    /** The same person as a table row. @param {any} row */
    function wideRow(row) {
      const node = button(`leaderboard-row is-wide${plain()}${isMe(row) ? ' is-me' : ''}`, `#${row.rank} ${nameOf(row)}, ${figures(row).join(', ')}`, () => openPerson(row),
        h('span', `leaderboard-rank${row.rank <= 3 ? ` is-top-${row.rank}` : ''}`, String(row.rank)), ...(plain() ? [] : [move(row.move) || h('span')]), avatar(row),
        h('span', 'leaderboard-who', h('b', '', nameOf(row)), h('span', '', `@${row.login}`)), ...(plain() ? [] : [rankChart(120, 22, row.trend || [])]), toolMix(row.tools),
        ...SORTS.map(id => h('span', `leaderboard-figure${id === sort ? ' is-sorted' : ''}`, id === 'cost' ? formatCost(row.cost) : formatFullTokens(row.tokens))));
      node.style.setProperty('--leaderboard-tool', options.toolColor(row.tools[0]?.name));
      node.dataset.key = String(row.id);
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

    const githubAvatar = () => h('span', 'leaderboard-avatar', h('span', 'about-settings-github-mark'));

    /** @param {number | '—'} rank */
    function emptyRow(rank) {
      const row = h('div', `leaderboard-row is-ghost${wide ? ' is-wide' : ''}${plain()}`,
        h('span', 'leaderboard-rank', String(rank)), ...(wide && !plain() ? [h('span')] : []),
        h('span', 'leaderboard-avatar ghost-fill'), h('span', '', ghost('name')),
        ...(plain() ? [] : [h('span', '', wide ? ghost('name') : '')]),
        ...(wide ? [h('span', '', ghost('title')), ...SORTS.map(() => h('span', 'leaderboard-figure', ghost('num')))] : [h('span', 'leaderboard-figures', ghost('num'))]));
      row.setAttribute('aria-hidden', 'true');
      return row;
    }

    /** The places of a list that is loading or has nobody yet. @param {boolean} pending @param {boolean} [offered] whether first place is offered to a visitor */
    function places(pending, offered = false) {
      const lead = (/** @type {number} */ rank) => [h('span', `leaderboard-rank${rank <= 3 ? ` is-top-${rank}` : ''}`, String(rank)), ...(wide && !plain() ? [h('span')] : [])];
      const shape = `leaderboard-row${wide ? ' is-wide' : ''}${plain()}`;
      const first = offered ? [button(`${shape} is-open`, t('leaderboard.joinTitle'), () => open('join'), ...lead(1),
        githubAvatar(), h('span', 'leaderboard-name', t('leaderboard.yourName')), h('span', 'cursor-disclosure-icon'))] : [];
      const rows = Array.from({ length: 9 - first.length }, (_, index) => emptyRow(index + 1 + first.length));
      const list = h('div', `ghost-list${pending ? ' is-pending' : ''}`, ...rows);
      list.setAttribute('aria-hidden', 'true');
      return [...first, list];
    }

    function paintBoard() {
      headline();
      const board = boards.get(boardKey());
      const scopes = h('div', 'leaderboard-scopes');
      const tools = h('div', 'leaderboard-tools', scopes);
      const actions = wide ? tools : h('div', 'leaderboard-actions');
      for (const id of SCOPES) {
        if (id === 'near' && status.phase !== 'joined') continue;
        const tab = button('', t(`leaderboard.scope.${id}`), () => choose(() => { scope = id; }));
        tab.setAttribute('aria-pressed', String(scope === id));
        tab.dataset.key = id;
        scopes.append(tab);
      }
      /** @type {{id:number, placeholder?:boolean}[]} */
      const entries = hasRankTrend(period) ? replayRows(board?.rows ?? []) : [];
      if (entries.length) {
        const launch = button('leaderboard-replay', t('leaderboard.replay'), () => {
          if (replay) closeReplay();
          else {
            const selected = period;
            const ids = entries.map(row => row.id);
            const host = /** @type {HTMLElement} */ (els.panel.querySelector('.rank-host'));
            replay = replayApi.openReplay(host, ids, sort,
              (following, metric) => api.leaderboard('board', { period: selected, sort: metric, scope: 'replay', following }),
              t, person => {
                const row = entries.find(item => item.id === person.id);
                /** @type {HTMLElement} */
                const node = wideRow({ ...row, ...person });
                // The Dashboard's movement column describes the latest ranking only.
                node.children[1].remove();
                node.removeAttribute('aria-label');
                return node;
              }, formatTokens, formatCost, { compact: !wide });
            if (!wide) els.panel.scrollTop = 0;
          }
          paint();
        }, t(wide ? 'leaderboard.replay' : 'leaderboard.replayShort'));
        launch.setAttribute('aria-expanded', String(Boolean(replay)));
        actions.append(launch);
      } else closeReplay();
      if (wide) tools.append(els.panel.contains(els.tabs) ? els.tabs.cloneNode(false) : els.tabs);
      else {
        const metric = t(`leaderboard.sort.${replay?.metric ?? sort}`);
        actions.append(button('session-sort-toggle leaderboard-sort', `${t('leaderboard.sort')}: ${metric}`, () => {
          if (!replay) return choose(() => { sort = SORTS[(SORTS.indexOf(sort) + 1) % SORTS.length]; });
          replay.toggleMetric();
          paint();
        }, metric));
        tools.append(actions);
      }
      const host = h('div', 'rank-host');
      host.dataset.domIsland = 'replay';
      if (replay) {
        fill(els.panel, tools, host);
        return;
      }
      /** @type {HTMLElement[]} */
      const rows = [];
      if (wide && (board?.rows ? board.rows.length || scope === 'all' : !board?.failed)) rows.push(columnHeads());
      if (board?.rows?.length) {
        let previous = -1;
        for (const row of board.rows) {
          const node = row.placeholder ? emptyRow(row.rank) : rowNode(row);
          const offset = Math.floor((row.rank - 1) / PAGE_SIZE) * PAGE_SIZE;
          if (scope === 'all' && offset !== previous) node.dataset.pageOffset = String(offset);
          else delete node.dataset.pageOffset;
          previous = offset;
          rows.push(node);
        }
        if (board.pages && board.pages.size * PAGE_SIZE < board.end) checkViewport();
      }
      if (board?.failed) {
        // Watching again right after a failure would ask the service without pause.
        const retry = board.failed === 'more' ? { more: true } : { force: true };
        const action = button('leaderboard-retry', t('leaderboard.retry'), () => void loadBoard(retry));
        if (board.failed === 'refresh' && board.end > PAGE_SIZE) action.classList.add('is-sticky');
        rows.push(h('p', 'leaderboard-empty', t('leaderboard.errorUnavailable')), action);
      } else if (!board?.rows) rows.push(...places(true));
      else if (!board.rows.length && scope === 'all') rows.push(...places(false, status.phase !== 'joined'));
      else if (!board.rows.length) rows.push(h('p', 'leaderboard-empty', t(scope === 'following' ? 'leaderboard.followingEmpty' : 'leaderboard.notRanked')));
      const end = h('div', 'leaderboard-more');
      const more = hasRanking(board) && board.rows.length && !board.done && !board.failed;
      if (more) rows.push(end);
      // This person's own row waits at the bottom edge while the list does not show it: in the
      // Dashboard it sticks there, in the App the list ends above it.
      const mine = scope !== 'near' && board?.rows ? ownRow() : null;
      const listed = mine && board.rows.some(isMe);
      const pinnedRow = mine ? (wide ? wideRow : boardRow)(mine) : board?.nearPending ? emptyRow('—') : null;
      const pin = pinnedRow ? h('div', 'leaderboard-pin', pinnedRow) : null;
      if (pin) pin.hidden = Boolean(listed) && !ownRowAway;

      // The rows are matched on their own: putting them into a new list would take them off the page.
      const holder = h('div', `leaderboard-list${plain()}`);
      holder.dataset.domIsland = 'rows';
      fill(els.panel, tools, host, holder, ...(pin ? [pin] : []));
      const list = dom.resolve(holder);
      dom.reconcileChildren(list, rows);
      if (more) {
        moreObserver = new IntersectionObserver(entries => {
          if (boardVisible() && entries.some(entry => entry.isIntersecting)) void loadBoard({ more: true });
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
    }

    /** @param {() => void} change */
    function choose(change) {
      closeReplay();
      change();
      boardScroll = 0;
      paint();
      if (!wide) scroller().scrollTop = 0;
      resumeBoard();
    }

    // ---- One person ------------------------------------------------------------

    /** @param {any} row */
    function openPerson(row) {
      person = { row, detail: null, failed: false };
      pickedDay = calendarDay = '';
      lit = -1;
      if (wide) openFloat();
      else open('person');
      refreshPerson();
    }

    async function refreshPerson({ force = false, afterUpload = false } = {}) {
      if (!windowVisible()) return;
      scheduleRefresh();
      const asked = person;
      if (asked.loading) {
        if (afterUpload) asked.queued = 'upload';
        else if (force) asked.queued ??= 'force';
        else if (viewingSelf()) lookAgainSoon();
        return;
      }
      if (afterUpload) {
        checkedUpload = pendingUpload;
        pendingUpload = 0;
      }
      const refresh = force || afterUpload;
      const fresh = !refresh && asked.detail && now() - asked.at < STALE_MS;
      if (!fresh) asked.at = now();
      if (viewingSelf()) lookAgainSoon();
      if (fresh) return;

      asked.loading = true;
      try {
        const detail = await api.leaderboard('person', asked.row.id, refresh);
        if (detail?.id !== asked.row.id) throw new Error('Unexpected GitHub account');
        Object.assign(asked, { detail, failed: false });
      } catch (error) {
        // Keep the last complete profile on a network error, but never after a withdrawal.
        asked.at = 0;
        if (/** @type {{code?: string}} */ (error)?.code === 'not_found') {
          Object.assign(asked, { detail: null, failed: 'not_found' });
        } else if (!asked.detail) asked.failed ||= 'unavailable';
      }
      asked.loading = false;
      if (person !== asked || (page !== 'person' && !float?.open)) return;
      if (float?.open) paintPerson();
      else paint();
      const queued = asked.queued;
      asked.queued = null;
      if (queued) void refreshPerson({ force: true, afterUpload: queued === 'upload' && viewingSelf() });
    }

    function openFloat() {
      floatPeriod = period;
      if (!float) {
        const dialog = /** @type {HTMLDialogElement} */ (h('dialog', 'leaderboard-float', h('div', 'leaderboard-panel')));
        // Only the area around the content is the dialog itself. A press that starts inside stays inside.
        let outside = false;
        dialog.addEventListener('pointerdown', event => { outside = event.target === dialog; });
        dialog.addEventListener('click', event => { if (outside && event.target === dialog) dialog.close(); });
        dialog.addEventListener('close', () => {
          if (shown && page === 'board') {
            focusRow(person.row.id);
            resumeBoard();
          }
        });
        for (const type of ['pointerover', 'focusin']) dialog.addEventListener(type, readUnderPointer);
        els.shell.append(dialog);
        float = dialog;
      }
      float.setAttribute('aria-label', nameOf(person.row));
      stopRefresh();
      float.showModal();
      paintPerson();
      float.scrollTop = 0;
    }

    /** @param {any} row */
    function identity(row) {
      const { login } = row;
      return h('div', 'leaderboard-identity', avatar(row, 'is-large'), h('span', 'leaderboard-who', h('b', '', nameOf(row)),
        button('leaderboard-github', `GitHub @${login}`, () => void api.leaderboard('openProfile', login), h('span', 'about-settings-github-mark'), `@${login}`)));
    }

    /** @param {string | Node} title @param {string} detail @param {...Node} content */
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

    /** The rank of a period, with how it moved beside it. @param {any} place @param {number[]} ranks */
    function placeRow(place, ranks) {
      // A rank that never changed says nothing.
      const line = new Set(ranks).size > 1 ? rankLine(ranks, RISE.width, RISE.height) : '';
      return h('div', 'leaderboard-mine', h('strong', 'total-number', place.rank ? Number(place.rank).toLocaleString('en-US') : '—'),
        h('span', 'leaderboard-people', place.people ? `/ ${Number(place.people).toLocaleString('en-US')}` : ''), move(place.move), h('span', 'leaderboard-rise', ...(line ? riseChart(line) : [])));
    }
    /** @param {any} detail @param {string} period */
    const ranksOf = (detail, period) => rankTrend(detail, sort, period).map((/** @type {any} */ entry) => entry[1]);
    /** @param {number[]} ranks */
    const bestOf = ranks => (new Set(ranks).size > 1 ? t('leaderboard.best', { rank: Math.min(...ranks) }) : '');
    /** @param {any} place */
    const facts = place => h('div', 'leaderboard-facts', ...SORTS.map(id => h('span', '',
      h('b', '', place.tokens === undefined ? '—' : id === 'cost' ? formatCost(place.cost) : formatFullTokens(place.tokens)), t(`leaderboard.sort.${id}`))));
    /** @param {string} period */
    const periodName = period => t(PERIOD_NAMES[period][wide ? 1 : 0]);

    function paintPerson() {
      const { row, detail, failed } = person;
      const mine = isMe(row);
      const { followed, full, label } = followChoice(following(), row.id);
      const action = mine ? button('leaderboard-link', t('leaderboard.manage'), () => { float?.close(); open('manage'); })
        : button(`leaderboard-link leaderboard-follow${followed ? ' is-followed' : ''}`, t(label, { count: FOLLOW_LIMIT }), () => {
          const { next } = followChoice(following(), row.id);
          if (next) storage.setItem(FOLLOWING_KEY, JSON.stringify(next));
          for (const key of boards.keys()) if (key.endsWith('|following')) boards.delete(key);
          paint();
        });
      action.disabled = !mine && full;
      if (wide) return paintWidePerson(action);
      if (failed === 'not_found') return fill(els.panel, head(t('views.leaderboard')), h('p', 'leaderboard-empty', t('leaderboard.hidden')));
      const place = detail?.periods[sort][period] || row;
      const ranks = ranksOf(detail, period);
      const content = [head(t('views.leaderboard'), action), identity(detail || row),
        section(periodName(period), bestOf(ranks), placeRow(place, ranks)), facts(place)];
      const me = ownRow();
      if (me && !mine) {
        const value = /** @type {'tokens' | 'cost'} */ (sort);
        const gap = row[value] - me[value];
        content.push(h('p', 'leaderboard-line', t(gap >= 0 ? 'leaderboard.more' : 'leaderboard.less', { value: ranked(Math.abs(gap)) })));
      }
      if (failed) content.push(h('p', 'leaderboard-empty', t('leaderboard.errorUnavailable')));
      else {
        const lists = detail ? shares(detail, period, 5).slice(0, 2) : ['leaderboard.tools', 'leaderboard.models'].map(label => /** @type {[string, Node]} */ ([t(label), ghostBars()]));
        content.push(section(t('leaderboard.halfYear'), detail ? t('leaderboard.streak', { days: detail.streak.current }) : '', heatmap(detail || unread(), HEATMAP_DAYS)),
          ...(pickedDay ? [pickedLine(detail, period)] : []), ...lists.map(([title, rows]) => section(title, pickedDay ? '' : periodName(period), rows)));
      }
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
      if (person.detail) {
        const cells = [...canvas.querySelectorAll('.heat')];
        const stop = cells.find(cell => cell.dataset.d === calendarDay) || cells[cells.length - 1];
        for (const cell of cells) {
          const { d: date, t: tokens } = cell.dataset;
          cell.classList.toggle('is-picked', date === pickedDay);
          for (const [name, value] of [['role', 'button'], ['tabindex', cell === stop ? '0' : '-1'], ['aria-pressed', String(date === pickedDay)], ['aria-label', `${shortDate(date)} · ${formatTokens(Number(tokens))}`]]) cell.setAttribute(name, value);
        }
        light(canvas, detail, lit);
      }
      // The first canvas stays in the page, also when it was drawn before the days arrived.
      canvas.addEventListener('click', (/** @type {any} */ event) => pickDay(event.target.closest('.heat')));
      canvas.addEventListener('keydown', walkDays);
      return canvas;
    }

    /** A second time brings the period back. @param {any} cell */
    function pickDay(cell) {
      if (!cell || !person.detail) return;
      const date = calendarDay = cell.dataset.d;
      pickedDay = date === pickedDay ? '' : date;
      paintPerson();
    }

    /** One stop for the Tab key. The arrows go through the days, a week to each side. @param {any} event */
    function walkDays(event) {
      const from = event.target.closest('.heat');
      if (!from || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const picks = event.key === 'Enter' || event.key === ' ';
      /** @type {Record<string, number>} */
      const steps = { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1, Home: -Infinity, End: Infinity };
      if (!picks && !steps[event.key]) return;
      event.preventDefault();
      if (picks) return event.repeat ? undefined : pickDay(from);
      const cells = [...event.currentTarget.querySelectorAll('.heat')];
      const to = cells[Math.max(0, Math.min(cells.length - 1, cells.indexOf(from) + steps[event.key]))];
      calendarDay = to.dataset.d;
      from.setAttribute('tabindex', '-1');
      to.setAttribute('tabindex', '0');
      to.focus();
    }

    /** Leaves only the days of one figure bright. -1 brings all of them back. @param {any} canvas @param {any} detail @param {number} at */
    function light(canvas, detail, at) {
      const bright = new Set(figureDays(detail)[at]);
      canvas.classList.toggle('is-lit', bright.size > 0);
      for (const cell of canvas.querySelectorAll('.heat')) cell.classList.toggle('is-on', bright.has(cell.dataset.d));
    }

    /** The dates of the figure that is lit. @param {any} detail @param {number} at */
    function rangeText(detail, at) {
      const dates = at > 0 ? figureDays(detail)[at] : [];
      return [...new Set([dates[0], dates.at(-1)])].flatMap(date => (date ? [shortDate(date)] : [])).join(' – ');
    }

    /** A day or a figure under the pointer, or with the focus, is read out in the heading of its card. @param {any} event */
    function readUnderPointer(event) {
      const { detail } = person;
      const root = float?.firstElementChild;
      if (!detail || !root) return;
      const figure = event.target.closest('.leaderboard-day-figures button:enabled');
      const at = figure ? [...figure.parentElement.children].indexOf(figure) : lit;
      light(root.querySelector('.leaderboard-heatmap'), detail, at);
      const cell = event.target.closest('.heat');
      /** @type {HTMLElement} */ (root.querySelector('.leaderboard-range')).textContent = cell ? `${shortDate(cell.dataset.d)} · ${formatTokens(Number(cell.dataset.t))}` : rangeText(detail, at);
      const bar = event.target.closest('.leaderboard-daily > div > span');
      /** @type {HTMLElement} */ (root.querySelector('.leaderboard-daily-read')).textContent = bar?.dataset.read || '';
    }

    /** The day picked in the calendar, and the way back to the period. @param {any} detail @param {string} period */
    function pickedLine(detail, period) {
      const [date, tokens, cost, messages] = dayOf(detail, pickedDay);
      return h('div', 'leaderboard-picked', h('b', '', shortDate(date)), h('span', '', formatFullTokens(tokens)), h('span', '', formatCost(cost)),
        // A day without tokens is not in the list, and may have had messages.
        wide && tokens ? h('span', '', `${t('dashboard.stat.messages')} ${messages.toLocaleString('en-US')}`) : null,
        button('leaderboard-link', periodName(period), () => { pickedDay = ''; paintPerson(); }));
    }

    /** Tools and models of a period, or of the day picked. @param {any} detail @param {string} period @param {number} limit @returns {[string, Node][]} */
    function shares(detail, period, limit) {
      const mix = mixOf(detail, period, pickedDay);
      if (!mix?.totals.tokens) return [];
      return [
        [t('leaderboard.tools'), bars(mix.tools, ({ name }) => [toolIcon(name), options.toolLabel(name), options.toolColor(name)], limit)],
        [t('leaderboard.models'), bars(mix.models, ({ name }) => [modelIcon(name), modelName(name), name === 'other' ? 'var(--muted)' : charts.modelColor(name)], limit)]
      ];
    }

    /** The same tokens by type, drawn like the Dashboard's overview. @param {any} totals */
    function typeBar(totals) {
      const types = TOKEN_TYPES.filter(([key]) => totals[key] > 0);
      const prompt = totals.input + totals.cacheRead + totals.cacheWrite;
      const rate = new Intl.NumberFormat(getLocale(), { style: 'percent', maximumFractionDigits: 1 }).format(totals.cacheRead / (prompt || 1));
      const swatch = (/** @type {string} */ className, /** @type {string} */ kind) => h('span', `${className} dash-token-swatch kind-${kind}`);
      return h('div', 'leaderboard-types', h('div', 'dash-ribbon', ...types.map(([key, kind]) => {
        const part = swatch('dash-ribbon-seg', kind);
        part.style.setProperty('--seg-weight', String(totals[key] / totals.tokens * 1000));
        return part;
      })), h('div', 'dash-hero-legend', h('div', 'dash-anatomy', ...types.map(([key, kind, label]) => h('span', 'dash-anatomy-item', swatch('dash-anatomy-dot', kind), t(label), h('strong', '', formatTokens(totals[key]))))),
        prompt ? h('span', 'dash-hero-meta-item', h('span', 'dash-hero-metric-label dash-hero-metric-cache', t('dashboard.hero.cacheHit')), h('strong', 'dash-hero-meta-v', rate)) : null));
    }

    /** @param {any} detail */
    function dailyChart(detail) {
      const nameFor = dailyKind === 'tools' ? options.toolLabel : modelName;
      const { days, names, colors, most } = dailyMix(detail, dailyKind, sort, dailyKind === 'tools' ? options.toolColor : charts.modelColor);
      const paintIn = (/** @type {any} */ node, /** @type {string} */ name) => { node.style.setProperty('--leaderboard-tool', colors.get(name) || 'var(--muted)'); return node; };
      return h('div', 'leaderboard-daily', h('div', '', ...days.map(day => {
        const column = h('i', '', ...day.parts.map(([name, value]) => {
          const part = paintIn(h('u'), name);
          // Below 1 in all, flex-grow would leave a part of the bar empty.
          part.style.flexGrow = String(value / day.total * 100);
          return part;
        }));
        column.style.height = `${day.total / most * 100}%`;
        const slot = h('span', '', column);
        slot.dataset.read = [`${shortDate(day.date)} · ${ranked(day.total)}`, ...day.parts.slice(0, 2).map(([name, value]) => `${nameFor(name)} ${ranked(value)}`)].join('   ');
        return slot;
      })), h('p', '', h('span', '', shortDate(days[0].date)), ...names.map(name => paintIn(h('b', '', nameFor(name)), name)), h('span', '', shortDate(days[days.length - 1].date))));
    }

    /** The Dashboard has room for the whole year and every figure at once. @param {HTMLElement} action */
    function paintWidePerson(action) {
      const { row, detail, failed } = person;
      const dialog = /** @type {HTMLDialogElement} */ (float);
      const body = /** @type {HTMLElement} */ (dialog.firstElementChild);
      /** @type {any} The row is from the period the ranking shows. */
      const place = detail?.periods[sort][floatPeriod] || (floatPeriod === period ? row : {});
      const close = h('div', 'leaderboard-close-row', button('leaderboard-close', t('settings.appUpdate.close'), () => dialog.close(), h('span')));
      dialog.setAttribute('aria-label', failed === 'not_found' ? t('views.leaderboard') : nameOf(row));
      if (failed === 'not_found') return fill(body, close, h('p', 'leaderboard-empty', t('leaderboard.hidden')));
      const segments = (/** @type {string} */ className, /** @type {[string, string][]} */ entries, /** @type {string} */ active, /** @type {(id: any) => void} */ choose) => h('div', className, ...entries.map(([id, label]) => {
        const tab = button(`seg-btn${id === active ? ' active' : ''}`, label, () => { choose(id); paintPerson(); });
        tab.setAttribute('aria-pressed', String(id === active));
        tab.dataset.key = id;
        return tab;
      }));
      const tabs = segments('seg', [...els.tabs.querySelectorAll('[data-scope]')].map(source => [/** @type {HTMLElement} */ (source).dataset.scope || '', source.textContent || '']), floatPeriod, id => { floatPeriod = id; pickedDay = ''; });
      const kinds = segments('seg seg--xs', [['tools', t('leaderboard.tools')], ['models', t('leaderboard.models')]], dailyKind, id => { dailyKind = id; });
      const card = (/** @type {string} */ className, /** @type {Node[]} */ ...content) => h('section', `dash-glass-card ${className}`, ...content);
      const title = (/** @type {string} */ text, /** @type {Node[]} */ ...rest) => h('div', 'dash-section-head', h('h2', 'dash-section-title', text), ...rest);
      const figures = (/** @type {string} */ className, /** @type {[string, string | Node][]} */ entries) => h('div', className, ...entries.map(([label, value]) => h('span', '', h('b', '', value), t(label))));
      const who = identity(detail || row);
      who.append(action);
      const { totals } = detail || {};
      const ranks = ranksOf(detail, floatPeriod);
      const content = [close,
        h('div', 'leaderboard-float-head', who, figures('leaderboard-totals', [['dashboard.stat.totalTokens', totals ? formatTokens(totals.tokens) : ghost('num')], ['dashboard.stat.totalCost', totals ? costSummary(document, formatCost, totals.cost) : ghost('num')], ['dashboard.stat.messages', totals ? formatTokens(totals.messages) : ghost('num')]])),
        h('div', 'leaderboard-profile',
          card('leaderboard-standing', tabs, placeRow(place, ranks), h('p', 'dash-surface-sub', bestOf(ranks)), facts(place)),
          card('', title(`${t('periodRange.last30')} · ${t(`leaderboard.sort.${sort}`)}`, h('span', 'dash-surface-sub leaderboard-daily-read'), kinds), detail ? dailyChart(detail) : h('div', 'home-ghost-plot leaderboard-daily')))];
      const finish = (/** @type {Node[]} */ ...rest) => { fill(body, ...content, ...rest); wide?.onPaint(dom.resolve(tabs)); wide?.onPaint(dom.resolve(kinds)); };
      if (failed) return finish(h('p', 'leaderboard-empty', t('leaderboard.errorUnavailable')));
      const legend = h('span', 'dash-heat-legend', h('span', 'dash-heat-legend-label', t('home.less')), ...[0, 1, 2, 3, 4].map(level => h('span', `dash-heat-legend-swatch lvl-${level}`)), h('span', 'dash-heat-legend-label', t('home.more')));
      const days = detail ? figureDays(detail) : [];
      const values = detail ? [detail.activeDays, detail.streak.current, detail.streak.longest, formatTokens(detail.peak.tokens)] : [];
      const calendar = card('leaderboard-calendar', title(t('dashboard.heatmap.title'), h('span', 'dash-surface-sub leaderboard-range', detail ? rangeText(detail, lit) : ''), legend),
        heatmap(detail || unread(), WIDE_HEATMAP_DAYS, Math.max(8, (body.clientWidth - 92) / 54 - 4), 4),
        h('div', 'leaderboard-day-figures', ...DAY_FIGURES.map((label, index) => {
          const figure = button('', t(label), () => { lit = lit === index ? -1 : index; paintPerson(); }, h('b', '', detail ? String(values[index]) : ghost('num')), h('span', '', t(label)));
          figure.removeAttribute('aria-label');
          figure.setAttribute('aria-pressed', String(lit === index));
          figure.disabled = !days[index]?.length;
          return figure;
        })));
      const mix = detail && mixOf(detail, floatPeriod, pickedDay);
      const during = pickedDay ? '' : periodName(floatPeriod);
      const types = detail ? mix?.totals.tokens && typeBar(mix.totals) : h('div', 'leaderboard-types ghost-list is-pending', h('div', 'dash-ribbon'), ghost('name'));
      const lists = detail ? shares(detail, floatPeriod, 6) : ['leaderboard.tools', 'leaderboard.models'].map(label => /** @type {[string, Node]} */ ([t(label), ghostBars()]));
      finish(calendar, ...(pickedDay ? [pickedLine(detail, floatPeriod)] : []),
        ...(types ? [card('', section(t('dashboard.anatomy.title'), during, types))] : []),
        h('div', 'leaderboard-shares', ...lists.map(([label, rows]) => card('', section(label, during, rows)))));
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
    function toggle(key, checked, change) {
      return h('label', 'leaderboard-option', h('span', '', t(`leaderboard.${key}`), h('small', '', t(`leaderboard.${key}Note`))), switchInput(key, checked, change));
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

    // Release the daily rows when leaving the preview flow, including any still in flight.
    function clearPreview() {
      clearTimeout(historyWait);
      previews += 1;
      devices = null;
      joinChoices.clear();
    }

    // Offer another manual attempt without polling or ignoring a later readiness push.
    function scheduleHistoryRetry() {
      const asked = previews;
      historyWait = setTimeout(() => {
        if (asked !== previews) return;
        failure = 'periodRange.historyUnavailable';
        paint();
      }, 60_000);
    }

    /** Only the newest answer counts, including when reviewing a changed list. @returns {Promise<void>} */
    async function loadDevices() {
      clearTimeout(historyWait);
      const asked = ++previews;
      const history = status.history;
      const refreshing = devices?.length;
      // Another computer can change which devices are included.
      if (page === 'manage') {
        const current = await api.leaderboard('refresh').catch(() => null);
        if (current && asked === previews) accept(current);
        if (asked !== previews) return;
      }
      const next = await api.leaderboard('preview').catch(() => null);
      if (asked !== previews) return;
      const joining = page === 'join' || (page === 'sent' && sentFrom === 'join');
      // A slow Hub read may have captured the local record before the scan finished.
      if (joining && history !== status.history) return loadDevices();
      if (refreshing && !next) {
        // Keep the switches for the next attempt, which checks the list again.
        failure = 'leaderboard.errorUnavailable';
        return;
      }
      if (next?.length) {
        for (const row of next) {
          if (row.local) joinChoices.delete(row.source);
          else row.included = joinChoices.get(row.source) ?? row.included;
        }
        failure = refreshing ? 'leaderboard.devicesChanged' : '';
      }
      devices = next;
      if (!devices) failure = 'leaderboard.errorUnavailable';
      else if (!devices.length && status.history === 'disabled') failure = 'leaderboard.noHistory';
      else if (!devices.length && joining && status.history === 'loading') {
        failure = '';
        scheduleHistoryRetry();
      } else if (!devices.length) failure = 'periodRange.historyUnavailable';
      if (!busy) paint();
    }

    /** The devices, with a switch for each one this computer only relays. @param {boolean} plain */
    function deviceRows(plain) {
      if (!devices) return failure ? [] : [h('div', 'ghost-list is-pending', h('div', 'leaderboard-option is-ghost', h('span', 'leaderboard-ghost-lines', ghost('name'), ghost('sub')), ghost('num')))];
      return devices.map(device => {
        const text = h('span', '', device.name, h('small', '', t('leaderboard.deviceDays', { days: device.daily.length, tokens: formatTokens(device.tokens) })));
        if (device.local) return h('div', 'leaderboard-option', text, h('small', '', t('leaderboard.thisDevice')));
        return h('label', 'leaderboard-option', text, switchInput(device.source, device.included, checked => {
          if (plain) {
            joinChoices.set(device.source, checked);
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

    /** @param {string[]} dates @param {string} date @param {(key: string) => string} text */
    function previewPicker(dates, date, text) {
      const label = t('leaderboard.dailyDetails');
      const row = h('div', 'leaderboard-option leaderboard-preview-day', h('span', '', label));
      // The upload frequency select has a different change handler.
      row.dataset.key = 'preview-day';
      if (dates.length === 1) {
        row.append(h('span', '', text(date)));
        return row;
      }
      const select = document.createElement('select');
      select.setAttribute('aria-label', label);
      data(select, { value: date });
      for (const key of dates) {
        const option = document.createElement('option');
        option.value = key;
        option.textContent = text(key);
        option.selected = key === date;
        select.append(option);
      }
      select.addEventListener('change', () => { sentDate = select.value; paint(); });
      row.append(select);
      return row;
    }

    /** The join page and upload details describe the same selected devices. @param {Device[]} rows */
    function sharingPreview(rows) {
      const { dates, tokens, cost } = sharingTotals(rows);
      if (!dates.length) return null;
      const today = charts.localDayKey(new Date(now()));
      const first = dates[dates.length - 1];
      const last = dates[0];
      const showYear = [first, last].some(key => key.slice(0, 4) !== today.slice(0, 4));
      const format = new Intl.DateTimeFormat(getLocale(), { month: 'short', day: 'numeric', year: showYear ? 'numeric' : undefined });
      const dateLabel = (/** @type {string} */ key) => format.format(new Date(key + 'T12:00:00'));
      const dateElement = (/** @type {string} */ key) => {
        const node = h('time', '', dateLabel(key));
        node.setAttribute('datetime', key);
        return node;
      };
      const range = first === last ? [dateElement(first)] : [dateElement(first), ' – ', dateElement(last)];
      const count = new Intl.NumberFormat(getLocale(), { style: 'unit', unit: 'day', unitDisplay: 'long' }).format(dates.length);
      return { dates, today, dateLabel, range, count, tokens: formatTokens(tokens), cost: formatCost(cost) };
    }

    function joinPreview() {
      if (!devices) return ghost('name');
      const preview = sharingPreview(devices);
      if (!preview) return h('p', 'leaderboard-line', t('leaderboard.noSharedDays'));
      const { range, count, tokens, cost } = preview;
      return h('div', 'leaderboard-row is-me leaderboard-join-preview', githubAvatar(),
        h('span', '', t('leaderboard.yourName'), h('small', '', ...range, ' ', h('span', '', '· ', count))),
        h('span', 'leaderboard-figures', h('b', '', tokens, h('span', 'token-number-reading', ' ', t('leaderboard.sort.tokens'))), h('span', '', cost)));
    }

    function paintSent() {
      const rows = devices || [];
      const preview = sharingPreview(rows);
      const content = [head(t(sentFrom === 'join' ? 'leaderboard.joinTitle' : 'leaderboard.manage'), '', sentFrom), h('h2', '', t('leaderboard.sentExact'))];
      const privacy = h('div', 'leaderboard-scope-lists', section(t('leaderboard.sentTitle'), '', marked('sent', 'Usage', 'Names', 'Profile')), section(t('leaderboard.keptTitle'), '', marked('kept', 'Text', 'Places', 'Names')));
      if (!preview) {
        const empty = sentFrom === 'join' && !rows.length ? 'periodRange.loading' : 'leaderboard.noSharedDays';
        return fill(els.panel, ...content, devices || failure ? h('p', 'leaderboard-line', t(failure || empty)) : ghost('name'), privacy);
      }

      const { dates, today, dateLabel, range, count, tokens, cost } = preview;
      const summary = h('div', 'leaderboard-share-summary',
        h('div', '', h('small', '', t('leaderboard.shareRange'), ' · ', count), h('b', '', ...range)),
        h('div', 'leaderboard-figures', h('b', '', tokens, ' ', t('leaderboard.sort.tokens')), h('span', '', cost)));
      const date = dates.includes(sentDate) ? sentDate : dates.includes(today) ? today : dates[0];
      content.push(summary, privacy, previewPicker(dates, date, dateLabel));
      const day = previewDay(rows, date);
      const line = (/** @type {Share} */ row, /** @type {string} */ name, /** @type {Node} */ icon) => h('div', 'leaderboard-sent-row', icon, h('span', 'leaderboard-name', name),
        h('b', '', formatTokens(row.tokens)), h('span', '', formatCost(row.cost)));
      const body = { offset: -new Date(now()).getTimezoneOffset(), sources: day.sources };
      const json = JSON.stringify(body, null, 2).replace(/\[[\d,\s]+\]/g, numbers => numbers.replace(/\s+/g, '').replaceAll(',', ', '));
      // The order of the numbers in each row (leaderboard/src/usage.js).
      const fields = ['leaderboard.sort.tokens', 'leaderboard.output', 'dashboard.anatomy.cacheRead', 'dashboard.anatomy.cacheWrite', 'dashboard.tooltip.unclassified', 'leaderboard.sort.cost', 'dashboard.stat.messages'].map(key => t(key));
      const code = h('pre', 'leaderboard-json', json);
      code.dataset.key = date;
      code.tabIndex = 0;
      code.setAttribute('role', 'region');
      code.setAttribute('aria-label', 'JSON');
      fill(els.panel, ...content,
        h('div', 'leaderboard-sent-rows', ...day.tools.map(row => line(row, options.toolLabel(row.name), toolIcon(row.name))), h('hr'),
          ...day.models.map(row => line(row, modelName(row.name), modelIcon(row.name)))),
        h('h3', 'leaderboard-json-title', t('leaderboard.sent', { date: dateLabel(date) })),
        code, h('p', 'leaderboard-line', t('leaderboard.sentOrder', { fields: new Intl.ListFormat(getLocale()).format(fields) })),
        ...(body.sources.some(source => source.allTime) ? [h('p', 'leaderboard-line', t('leaderboard.sentAllTime'))] : []));
    }

    async function retryPreview() {
      // The empty preview already disables Join. A scan must not lock a later visit.
      const asked = ++previews;
      failure = '';
      paint();
      if (status.history === 'loading') {
        scheduleHistoryRetry();
        const result = await api.scanFullUsage().catch(() => 'failed');
        if (asked !== previews) return;
        clearTimeout(historyWait);
        if (result !== 'done' && status.history === 'loading') {
          failure = 'periodRange.historyUnavailable';
          paint();
          return;
        }
      }
      await loadDevices();
    }

    function joinWithPreview() {
      const rows = devices;
      if (!rows?.length) return;
      const offered = rows.map(({ source, local }) => ({ source, local }));
      // A relay can come back after joining. Keep its exclusion even while it is missing.
      const choices = new Map(joinChoices);
      for (const row of rows) choices.set(row.source, row.included);
      const excluded = [...choices].filter(([, included]) => !included).map(([source]) => source);
      void run(async () => {
        try {
          return await api.leaderboard('join', { offered, excluded });
        } catch (error) {
          if (/** @type {{code?: string}} */ (error).code !== 'devices_changed') throw error;
          if (devices === rows) await loadDevices();
        }
      });
    }

    function paintJoin() {
      if (status.phase === 'joining') {
        fill(els.panel, head(t('views.leaderboard')), h('div', 'leaderboard-waiting', h('h2', '', t('leaderboard.waiting')), h('p', 'leaderboard-line', t('leaderboard.waitingNote')),
          button('leaderboard-retry', t('leaderboard.cancel'), () => void api.leaderboard('cancelJoin'))));
        return;
      }
      const label = t(status.phase === 'signed_out' ? 'leaderboard.signInAgain' : 'leaderboard.join');
      // Nobody joins with devices this page did not show first.
      const empty = !devices?.some(device => device.local);
      let join;
      if (empty && !failure) {
        const loading = t('periodRange.loading');
        join = button('leaderboard-primary', loading, joinWithPreview, h('span', 'refresh-button-spinner'), loading);
        join.setAttribute('aria-busy', 'true');
        join.disabled = true;
      } else if (empty && failure !== 'leaderboard.noHistory') {
        join = button('leaderboard-primary', t('leaderboard.retry'), () => void retryPreview());
        join.disabled = busy;
      } else {
        join = button('leaderboard-primary', label, joinWithPreview, h('span', 'about-settings-github-mark'), label);
        join.disabled = busy || empty;
      }
      fill(els.panel, head(t('views.leaderboard')), h('h2', '', t('leaderboard.joinTitle')),
        ...(empty ? [] : [joinPreview()]),
        ...[message()].filter(node => node !== null), marked('sent', 'Short'), marked('kept', 'Short'), sentLink(),
        ...(empty ? [] : [section(t('leaderboard.devices'), '', ...deviceRows(true))]),
        join);
    }

    function paintManage() {
      const mine = (near.get(`${period}|tokens`) || []).find(isMe) || { id: status.id, login: status.login, name: status.name };
      const updated = status.paused ? t('leaderboard.paused') : status.lastUploadAt ? t('leaderboard.lastUpload', { time: when(status.lastUploadAt) }) : t('leaderboard.notUploaded');
      const trigger = h('button', 'settings-help-trigger', h('span', '', 'i'));
      trigger.setAttribute('aria-label', t('leaderboard.devicesHelp'));
      const heading = h('span', 'settings-help-heading', t('leaderboard.devices'), trigger);
      const popover = h('div', 'settings-help-popover', t('leaderboard.devicesNote'));
      popover.id = 'leaderboard-devices-help';
      popover.setAttribute('popover', 'auto');
      fill(els.panel, head(t('views.leaderboard'), h('span', 'leaderboard-updated', updated)), identity(mine),
        ...[message()].filter(node => node !== null),
        toggle('keepUploading', !status.paused, checked => void run(() => api.leaderboard('setPaused', !checked))),
        ...(status.paused ? [] : [pace()]),
        toggle('showLive', status.showLive, checked => void run(() => api.leaderboard('setShowLive', checked))),
        section(heading, t('leaderboard.onlyYou'), ...deviceRows(false), popover),
        sentLink(),
        ending());
      deviceHelp ??= helpApi.createHelpPopover({ trigger: dom.resolve(trigger), popover: dom.resolve(popover), document, align: 'start', preferAbove: true });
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
            clearBoards();
            clearPreview();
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
      const appearance = look();
      if (page !== 'board' || painted !== appearance) closeReplay();
      painted = appearance;
      els.panel.dataset.page = page;
      els.shell.classList.toggle('leaderboard-subpage', page !== 'board');
      for (const [index, tab] of [...els.tabs.querySelectorAll('[data-scope]')].entries()) {
        const selected = /** @type {HTMLElement} */ (tab).dataset.scope === period;
        tab.classList.toggle('active', selected);
        tab.setAttribute('aria-pressed', String(selected));
        if (selected) els.tabs.style.setProperty('--period-index', String(index));
      }
      ({ board: paintBoard, person: paintPerson, join: paintJoin, manage: paintManage, sent: paintSent })[page]();
      wide?.onPaint(els.tabs);
      if (float?.open) paintPerson();
    }

    /** @param {string} selector */
    const focus = selector => /** @type {HTMLElement | null} */ (els.panel.querySelector(selector))?.focus({ preventScroll: true });
    /** @param {number} id */
    const focusRow = id => focus(`.leaderboard-list > [data-key="${id}"]`);

    /** @param {'board' | 'person' | 'join' | 'manage' | 'sent'} next */
    function open(next) {
      if (page === 'manage' && next !== page) {
        deviceHelp?.dispose();
        deviceHelp = null;
      }
      const back = page === 'sent' && next === sentFrom;
      if (next === 'sent') {
        sentFrom = page === 'manage' ? 'manage' : 'join';
        sentDate = '';
      }
      if (page === 'board') boardScroll = scroller().scrollTop;
      const from = page === 'person' ? person?.row.id : null;
      page = next;
      if (page !== 'board') stopRefresh();
      confirming = '';
      if (!back) {
        if (next !== 'sent') failure = '';
        if (next === 'board' || next === 'join' || next === 'manage') clearPreview();
        if (next === 'join' || next === 'manage') void loadDevices();
      }
      paint();
      scroller().scrollTop = next === 'board' ? boardScroll : 0;
      if (next === 'board') {
        resumeBoard();
        if (from) focusRow(from);
      } else if (back) {
        // The choices made on that page are still there, so it is not loaded again.
        const link = /** @type {HTMLElement | null} */ (els.panel.querySelector('[data-key="sent"]'));
        link?.focus({ preventScroll: true });
        link?.scrollIntoView({ block: 'nearest' });
        return;
      } else focus('.back-home-button');
    }

    /** @param {any} next */
    function accept(next) {
      const joined = next.phase === 'joined';
      const changed = next.phase !== status.phase || next.id !== status.id;
      const noticeChanged = noticeKey(next) !== noticeKey(status);
      if (changed && (status.available || boards.get(boardKey())?.rows)) {
        clearBoards();
      }
      const previewSettled = devices !== null || Boolean(failure);
      // Cancelling OAuth must not erase a scan timeout on the waiting join page.
      if (changed && !(page === 'join' && status.phase === 'joining' && !devices?.length)) failure = '';
      const uploaded = next.lastUploadAt !== status.lastUploadAt;
      const historyChanged = next.history !== status.history;
      status = next;
      // Another computer can leave a device out while this page is open. Before joining, the switches are choices made here.
      if (joined) for (const device of devices || []) device.included = device.local || !status.excluded.includes(device.source);
      onStatus(status);
      const from = page === 'sent' ? sentFrom : page;
      if (changed && ((joined && from === 'join') || (!joined && from === 'manage'))) {
        if (!joined && scope === 'near') scope = 'all';
        open('board');
      }
      if (historyChanged && shown && from === 'join' && !joined && previewSettled) {
        // Refresh failed and empty previews too. An in-flight read checks history on return.
        devices = null;
        failure = '';
        void loadDevices();
      }
      if (changed && boardVisible()) resumeBoard();
      if (uploaded || changed || noticeChanged) lookAgainSoon();
      // The board displays a publication and the status notice. Upload
      // timestamps and device choices only appear on the account pages.
      if (changed || noticeChanged || page !== 'board') paint();
    }

    els.tabs.addEventListener('click', event => {
      const tab = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest('[data-scope]'));
      if (tab && tab.dataset.scope !== period) choose(() => { period = tab.dataset.scope || 'month'; });
    });
    const { resume: resumeBoard, schedule: scheduleRefresh, stop: stopRefresh, checkViewport } = onLeaderboardReturn(document, background => {
      if (page === 'person' || float?.open) refreshPerson();
      else if (boardVisible()) void loadBoard({ background });
    }, fillVisible);
    api.onLeaderboardPush(accept);
    void api.leaderboard('status').then(accept, () => {});

    return {
      /** Called on every App render, so it only works when the page opens, its look changed or its data is old. */
      show() {
        const opening = !shown;
        shown = true;
        if (opening || painted !== look()) paint();
        if (opening) {
          syncViewing();
          void api.leaderboard('opened').catch(() => {});
          if (page === 'board') resumeBoard();
        }
      },
      hide() {
        if (!shown) return;
        shown = false;
        closeReplay();
        syncViewing();
        deviceHelp?.dispose();
        deviceHelp = null;
        clearPreview();
        stopRefresh();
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
      visibilityChanged() { syncViewing(); if (windowVisible()) resumeBoard(); else { replay?.pause(); stopRefresh(); } },
      render: paint,
      refresh: () => page === 'person' || float?.open ? refreshPerson({ force: true }) : loadBoard({ force: true }),
      /** From Settings: straight to joining or managing. */
      openAccount() { open(status.phase === 'joined' ? 'manage' : 'join'); }
    };
  }

  return { openReplay: replayApi.openReplay, replayRows, FOLLOW_LIMIT, hasRanking, visiblePages, boardFreshFrom, nearbyFromPage, readBoardPage, withNearby, costFormatter, costSummary, createLeaderboardView, dailyMix, dayOf, figureDays, followChoice, followedIds, hasRankTrend, invalidateOlder, mixOf, noticeKey, onLeaderboardReturn, previewDay, rankLine, rankTrend, sharingTotals };
});
