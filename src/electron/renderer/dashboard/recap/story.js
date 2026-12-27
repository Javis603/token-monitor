// @ts-check
'use strict';

// What each chapter says. Copy is chosen here from the snapshot, so a sentence
// only appears when its figures exist; the view just places it.
(function exposeRecapStory(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const api = factory(isNode ? require('./model') : win?.TokenMonitorRecapModel);
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapStory = api;
})(typeof window !== 'undefined' ? window : null, /** @param {any} model */ function createRecapStoryApi(model) {
  const CHAPTER_NAMES = {
    open: 'dashboard.recap.chapter.open', year: 'dashboard.recap.chapter.year', agent: 'dashboard.recap.chapter.agent',
    tools: 'dashboard.recap.chapter.tools', models: 'dashboard.recap.chapter.models', clock: 'dashboard.recap.chapter.clock',
    peak: 'dashboard.recap.chapter.peak', projects: 'dashboard.recap.chapter.projects', output: 'dashboard.recap.chapter.output',
    value: 'dashboard.recap.chapter.value', finale: 'dashboard.recap.chapter.finale'
  };
  const POLES = {
    night: 'dashboard.recap.pole.night', day: 'dashboard.recap.pole.day', broad: 'dashboard.recap.pole.broad', focused: 'dashboard.recap.pole.focused',
    burst: 'dashboard.recap.pole.burst', steady: 'dashboard.recap.pole.steady', solo: 'dashboard.recap.pole.solo', delegate: 'dashboard.recap.pole.delegate'
  };
  const AXIS_BASIS = {
    time: 'dashboard.recap.basis.time', focus: 'dashboard.recap.basis.focus', pace: 'dashboard.recap.basis.pace', crew: 'dashboard.recap.basis.crew'
  };
  const STREAK_MIN = 3;

  /** Some names are sentences. @param {string} name @param {number} most */
  const clip = (name, most) => ([...name].length > most ? `${[...name].slice(0, most - 1).join('').trimEnd()}…` : name);

  /** A short name stays on one line, hyphens and all. @param {string} name */
  const whole = (name) => (name.length <= 24 ? name.replaceAll('-', '\u2011') : name);
  /** Some locales end a short date in a full stop of its own. @param {string} line */
  const endOnce = (line) => line.replace(/\.\.(?=\s|$)/g, '.');

  /** Locale formatting for one update. @param {any} deps */
  function createFormat({ locale, formatTokens, formatDuration, formatMoney, formatMoneyInFull, clientLabel }) {
    const count = new Intl.NumberFormat(locale);
    const day = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' });
    const month = new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' });
    const shortMonth = new Intl.DateTimeFormat(locale, { month: 'short', timeZone: 'UTC' });
    /** @param {string} key */
    const utc = (key) => new Date(`${key.length === 7 ? `${key}-01` : key}T00:00:00Z`);
    return {
      tokens: formatTokens, duration: formatDuration, money: formatMoney, moneyInFull: formatMoneyInFull, client: clientLabel,
      int: (/** @type {number} */ v) => count.format(Math.round(v)),
      times: (/** @type {number} */ v) => (v >= 20 ? count.format(Math.round(v)) : new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(v)),
      one: (/** @type {number} */ v) => new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(v),
      // Shares keep enough digits that a small one never reads as nothing.
      pct: (/** @type {number} */ v) => new Intl.NumberFormat(locale, { maximumFractionDigits: v >= 10 ? 0 : v >= 1 ? 1 : 2 }).format(v),
      day: (/** @type {string} */ key) => day.format(utc(key)),
      month: (/** @type {string} */ key) => month.format(utc(key)),
      shortMonth: (/** @type {string} */ key) => shortMonth.format(utc(key)),
      hour: (/** @type {number} */ h) => `${String(h).padStart(2, '0')}:00`
    };
  }

  /** @param {(key: string, vars?: any) => string} t @param {any} fmt @param {any} snap @param {any} names */
  function yearNotes(t, fmt, snap, names) {
    const { streak, devices } = snap;
    const days = fmt.int(snap.activeDays);
    const date = fmt.day(snap.firstActiveDate);
    const notes = [snap.activeDays === 1 ? t('dashboard.recap.year.since', { date })
      : streak.length >= STREAK_MIN ? t('dashboard.recap.year.streak', { days, streak: fmt.int(streak.length) })
        : t('dashboard.recap.year.days', { days, date })];
    if (devices.length > 1) notes.push(t('dashboard.recap.year.devices', { count: devices.length, name: names.device(devices[0].name), pct: fmt.pct(devices[0].pct) }));
    return notes;
  }

  /**
   * @param {string} id
   * @param {{ t: (key: string, vars?: any) => string, fmt: any, snap: any, field: any, revealed: boolean, guess: number | null, names: { project: (name: string, i: number) => string, session: (title: string, i: number) => string, device: (name: string) => string } }} ctx
   */
  function tell(id, { t, fmt, snap, field, revealed, guess, names }) {
    const year = snap.rangeId;
    const { cost } = snap;
    /** @param {number} usd */
    const priced = (usd) => Boolean(cost) && usd >= model.LEAST_MONEY;
    /** What some usage cost, when that is known. @param {number} usd */
    const money = (usd) => (priced(usd) ? fmt.money(usd) : '');
    /** @type {any} */
    const out = { headline: '', cost: '', notes: [], labels: {}, list: null };
    if (id === 'open') {
      const count = fmt.int(field.n);
      out.headline = snap.isYear ? t('dashboard.recap.open.titleYear', { year, count }) : t('dashboard.recap.open.titleRolling', { count });
      out.notes = [t('dashboard.recap.open.note', { unit: fmt.tokens(field.unit) })];
    } else if (id === 'year') {
      out.headline = t(snap.activeDays === 1 ? 'dashboard.recap.year.titleOne' : 'dashboard.recap.year.title', { tokens: fmt.tokens(snap.totalTokens) });
      out.cost = money(cost?.total);
      out.notes = yearNotes(t, fmt, snap, names);
      if (cost && priced(cost.perMillion)) out.notes.push(t('dashboard.recap.year.average', { cost: fmt.money(cost.perMillion) }));
      if (cost?.unpricedPct >= 1) out.notes.push(t('dashboard.recap.year.unpriced', { pct: fmt.pct(cost.unpricedPct) }));
      out.labels = {
        first: { name: t('dashboard.recap.year.first'), value: fmt.day(snap.firstActiveDate) },
        peak: { name: fmt.day(snap.peak.date), value: fmt.tokens(snap.peak.tokens), cost: snap.peak.date === cost?.dearest.date ? money(snap.peak.cost) : '', strong: true }
      };
      if (cost) out.labels.dearest = { name: t('dashboard.recap.year.dearest', { date: fmt.day(cost.dearest.date) }), value: fmt.money(cost.dearest.cost), strong: true };
      if (snap.peak.date === snap.firstActiveDate) delete out.labels.first;
    } else if (id === 'agent') {
      const { agent } = snap;
      const days = agent.hours / 24;
      out.headline = t('dashboard.recap.agent.title', { hours: agent.hours >= 10 ? fmt.int(agent.hours) : fmt.one(agent.hours) });
      if (days >= 2) out.notes.push(t('dashboard.recap.agent.days', { days: fmt.int(days) }));
      if (agent.maxConcurrent > 1) {
        const [few, many] = snap.devices.length > 1
          ? ['dashboard.recap.agent.lanesFewOneDevice', 'dashboard.recap.agent.lanesOneDevice']
          : ['dashboard.recap.agent.lanesFew', 'dashboard.recap.agent.lanes'];
        out.notes.push(t(agent.maxConcurrent < 8 ? few : many, { count: fmt.int(agent.maxConcurrent) }));
      }
      if (agent.longestMs > 0) out.notes.push(t('dashboard.recap.agent.longest', { duration: fmt.duration(agent.longestMs) }));
      if (cost && priced(cost.total / agent.hours)) out.notes.push(t('dashboard.recap.agent.cost', { cost: fmt.money(cost.total / agent.hours) }));
    } else if (id === 'tools') {
      const [first, second] = snap.tools;
      const pct = fmt.pct(first.pct);
      // The only tool with a name is not always the only one there was.
      out.headline = second || pct !== fmt.pct(100) ? t('dashboard.recap.tools.title', { tool: first.label, pct }) : t('dashboard.recap.tools.solo', { tool: first.label });
      if (second) out.notes = [t('dashboard.recap.tools.note', { count: fmt.int(snap.tools.length), second: second.label, pct: fmt.pct(second.pct) })];
      snap.tools.forEach((/** @type {any} */ tool, /** @type {number} */ i) => {
        out.labels[`tool:${i}`] = { name: tool.label, value: `${fmt.pct(tool.pct)}%`, cost: money(tool.cost), tool: i, strong: i === 0 };
      });
    } else if (id === 'models') {
      const { relay } = snap;
      const months = relay.leaders.length;
      out.headline = months < 2 ? t('dashboard.recap.models.top', { model: whole(snap.models[0].id), pct: fmt.pct(snap.models[0].pct) })
        : relay.switches > 1 ? t('dashboard.recap.models.title', { count: fmt.int(relay.switches) })
        : relay.switches === 1 ? t('dashboard.recap.models.titleOne')
          : t('dashboard.recap.models.held', { model: whole(relay.last) });
      out.notes = relay.switches ? [t('dashboard.recap.models.path', { first: whole(relay.first), last: whole(relay.last) })] : [];
      out.notes.push(t(months < 2 ? 'dashboard.recap.models.noteShort' : 'dashboard.recap.models.note'));
      if (cost?.range) {
        const { high, low } = cost.range;
        out.notes.push(t('dashboard.recap.models.price', { high: fmt.month(high.month), highCost: fmt.money(high.perMillion), low: fmt.month(low.month), lowCost: fmt.money(low.perMillion) }));
      }
      const leaders = new Set(relay.leaders.map((/** @type {any} */ l) => l.id));
      field.modelIds.slice(0, field.ridges).forEach((/** @type {string} */ modelId, /** @type {number} */ row) => {
        const used = snap.models.find((/** @type {any} */ m) => m.id === modelId);
        out.labels[`model:${row}`] = { name: modelId, value: fmt.tokens(used.tokens), cost: money(used.cost), strong: leaders.has(modelId) };
      });
    } else if (id === 'clock') {
      const { clock } = snap;
      if (!revealed) {
        out.headline = t('dashboard.recap.clock.ask');
        out.notes = [t('dashboard.recap.clock.askNote')];
      } else {
        out.headline = t('dashboard.recap.clock.title', { hour: fmt.hour(clock.peakHour), count: fmt.int(clock.peakCount) });
        if (guess !== null) {
          const off = Math.min(Math.abs(guess - clock.peakHour), 24 - Math.abs(guess - clock.peakHour));
          out.notes.push(off === 0 ? t('dashboard.recap.clock.exact')
            : t(off === 1 ? 'dashboard.recap.clock.offOne' : 'dashboard.recap.clock.off', { hour: fmt.hour(guess), count: off }));
        }
        if (priced(clock.peakCost)) out.notes.push(t('dashboard.recap.clock.cost', { cost: fmt.money(clock.peakCost) }));
        if (clock.quietCount > 0) out.notes.push(t('dashboard.recap.clock.quiet', { hour: fmt.hour(clock.quietHour), count: fmt.int(clock.quietCount) }));
      }
    } else if (id === 'peak') {
      const { peak } = snap;
      out.headline = t('dashboard.recap.peak.title', { date: fmt.day(peak.date), ratio: fmt.times(peak.ratio) });
      out.notes = [peak.beatenMonth
        ? t('dashboard.recap.peak.noteMonth', { tokens: fmt.tokens(peak.tokens), month: fmt.month(peak.beatenMonth.month) })
        : t('dashboard.recap.peak.note', { tokens: fmt.tokens(peak.tokens) })];
      out.labels = {
        peakDay: { name: fmt.day(peak.date), value: fmt.tokens(peak.tokens), cost: money(peak.cost), strong: true },
        usualDay: { name: t('dashboard.recap.peak.usual'), value: fmt.tokens(peak.medianTokens), cost: money(cost?.usual) }
      };
      if (peak.sessions.length) {
        out.list = {
          title: peak.sessionCount === 1 ? t('dashboard.recap.peak.sessionsOne') : t('dashboard.recap.peak.sessions', { count: fmt.int(peak.sessionCount) }),
          rows: peak.sessions.map((/** @type {any} */ s, /** @type {number} */ i) => ({ client: s.client, name: names.session(s.title, i), value: fmt.tokens(s.tokens), cost: money(s.cost) }))
        };
      }
    } else if (id === 'projects') {
      const { top, count } = snap.projects;
      out.headline = t('dashboard.recap.projects.title', { project: whole(clip(names.project(top[0].name, 0), 32)), pct: fmt.pct(top[0].pct) });
      out.notes = [t('dashboard.recap.projects.note', { count: fmt.int(count) })];
      top.forEach((/** @type {any} */ p, /** @type {number} */ i) => {
        out.labels[`project:${i}`] = { name: clip(names.project(p.name, i), 36), value: fmt.tokens(p.tokens), cost: money(p.cost), strong: i === 0 };
      });
    } else if (id === 'output') {
      const { anatomy } = snap;
      if (!revealed) out.headline = t('dashboard.recap.output.ask', { tokens: fmt.tokens(snap.totalTokens) });
      else {
        out.headline = t('dashboard.recap.output.title', { pct: fmt.pct(anatomy.outputPct) });
        out.notes = [t('dashboard.recap.output.note', { output: fmt.tokens(anatomy.output), input: fmt.tokens(anatomy.classified - anatomy.output), pct: fmt.pct(anatomy.cachePct) })];
        out.labels = {
          cacheRead: { name: t('dashboard.anatomy.cacheRead'), value: fmt.tokens(anatomy.read) },
          cacheWrite: { name: t('dashboard.anatomy.cacheWrite'), value: fmt.tokens(anatomy.write) },
          fresh: { name: t('dashboard.recap.output.fresh'), value: fmt.tokens(anatomy.fresh) },
          written: { name: t('dashboard.recap.output.written'), value: fmt.tokens(anatomy.output), strong: true }
        };
      }
    } else if (id === 'value') {
      const { value } = snap;
      out.headline = t('dashboard.recap.value.title', { multiple: fmt.times(value.multiple) });
      out.notes = [t('dashboard.recap.value.note')];
      out.labels = {
        paid: { name: t('dashboard.recap.value.paid'), value: fmt.money(value.paidUsd) },
        bought: { name: t('dashboard.recap.value.bought'), value: fmt.money(value.usageUsd), strong: true }
      };
    } else {
      out.headline = snap.isYear ? t('dashboard.recap.finale.titleYear', { year }) : t('dashboard.recap.finale.titleRolling');
      // A shared card speaks for its owner, not to them.
      out.cardTitle = snap.isYear ? t('dashboard.recap.card.titleYear', { year }) : t('dashboard.recap.card.titleRolling');
      out.axes = snap.axes.map((/** @type {any} */ axis) => ({
        first: t(/** @type {any} */ (POLES)[axis.first]), second: t(/** @type {any} */ (POLES)[axis.second]), position: axis.position,
        pole: t(/** @type {any} */ (POLES)[axis.pole]), basis: t(/** @type {any} */ (AXIS_BASIS)[axis.id], { pct: fmt.pct(axis.value) }), leansFirst: axis.pole === axis.first
      }));
      out.stats = [
        { name: t('dashboard.recap.stat.days'), value: fmt.int(snap.activeDays) },
        { name: t('dashboard.recap.stat.streak'), value: fmt.int(snap.streak.length) },
        ...(snap.tools.length ? [{ name: t('dashboard.recap.stat.tool'), value: snap.tools[0].label }] : []),
        ...(snap.models.length ? [{ name: t('dashboard.recap.stat.model'), value: snap.models[0].id }] : []),
        ...(snap.clock ? [{ name: t('dashboard.work.sessions'), value: fmt.int(snap.sessionCount) }, { name: t('dashboard.recap.stat.hour'), value: fmt.hour(snap.clock.peakHour) }] : []),
        ...(snap.activeDays > 1 ? [{ name: t('dashboard.recap.stat.peakDay'), value: fmt.day(snap.peak.date) }, { name: t('dashboard.recap.stat.peakTokens'), value: fmt.tokens(snap.peak.tokens) }] : [])
      ];
    }
    out.headline = endOnce(out.headline);
    out.notes = out.notes.map(endOnce);
    return out;
  }

  /** The running total on the avenue, `p` of the way down it. @param {any} snap @param {any} field @param {number} p */
  function yearSoFar(snap, field, p) {
    const at = field.firstDay + (field.lastDay - field.firstDay) * p;
    let tokens = 0;
    let cost = 0;
    for (let i = 0; i < snap.days.length; i += 1) {
      const day = snap.days[i];
      if (field.calendar[i] <= at) { tokens += day.tokens; cost += day.cost; continue; }
      const gap = field.calendar[i] - (i ? field.calendar[i - 1] : field.calendar[i]);
      const share = gap > 0 ? Math.max(0, Math.min(1, (at - field.calendar[i - 1]) / gap)) : 0;
      tokens += day.tokens * share;
      cost += day.cost * share;
      break;
    }
    return { tokens: Math.min(tokens, snap.totalTokens), cost, date: model.addDays(snap.startDate, Math.round(at)) };
  }

  return { CHAPTER_NAMES, createFormat, tell, yearSoFar };
});
