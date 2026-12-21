// @ts-check
'use strict';

// The words of the Recap. Each story chapter is one statement: a kicker, one
// headline figure, one sentence, and at most three supporting figures. The
// chapter's graphic is drawn by scenes.js behind this copy.
(function exposeRecapChapters(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const kit = isNode ? require('./kit') : win?.TokenMonitorRecapKit;
  const scenes = isNode ? require('./scenes') : win?.TokenMonitorRecapScenes;
  const api = factory(kit, scenes);
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapChapters = api;
})(typeof window !== 'undefined' ? window : null, /** @param {any} kit @param {any} scenes */ function createRecapChaptersApi(kit, scenes) {
  const {
    emWidth,
    longestWordEm,
    rgba,
    mixRgb,
    chapterAccent,
    shortMonthDay,
    formatHour24,
    localizedMonthName,
    posterPeriodStamp,
    visibleVendorColor,
    resolveIconMeta,
    resolveModelVendor,
    modelVendorColor
  } = kit;

  /** @typedef {{ el: HTMLElement, render: (p: number) => string }} Counter */

  // A novel runs to about 75,000 words, which is roughly 100,000 tokens.
  const TOKENS_PER_NOVEL = 100_000;

  /**
   * Headline agent time. Past ten hours the minutes are noise, so the figure
   * is whole hours with a unit word; shorter spans keep the compact duration.
   * @param {number} ms
   * @param {(v: number, maxFrac?: number) => string} fmtNum
   * @param {(ms: number) => string} fmtDur
   */
  function agentTimeHero(ms, fmtNum, fmtDur) {
    const hours = Math.floor(Math.max(0, Number(ms) || 0) / 3_600_000);
    return hours >= 10
      ? { hours, text: fmtNum(hours), wholeHours: true }
      : { hours, text: fmtDur(ms), wholeHours: false };
  }

  /** @param {any} ctx */
  function createRecapChapterBuilder(ctx) {
    const { st, model, t, fmtTok, fmtDur, fmtCost, fmtNum } = ctx;

    /** @template {keyof HTMLElementTagNameMap} K @param {K} tag @param {string} [cls] @param {string} [text] @returns {HTMLElementTagNameMap[K]} */
    function el(tag, cls, text) {
      const node = document.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    /** Stagger index for the chapter's entrance. @template {HTMLElement} T @param {T} node @param {number} step @returns {T} */
    function rise(node, step) {
      node.classList.add('recap-rise');
      node.style.setProperty('--i', String(step));
      return node;
    }

    /** @param {string} id @param {'over' | 'split'} layout @param {any} snap @param {any} f */
    function chapterShell(id, layout, snap, f) {
      const ch = el('article', `recap-chap is-${layout}`);
      ch.dataset.chap = id;
      const accent = chapterAccent(id, snap, f);
      ch.style.setProperty('--rc-acc', rgba(mixRgb(accent, f.fg, f.light ? 0 : 0.22), 1));
      const copy = el('div', 'recap-copy');
      ch.appendChild(copy);
      /** @type {Counter[]} */
      const counters = [];
      return { ch, copy, counters };
    }

    /** @param {HTMLElement} copy @param {string} value @param {string} unit @param {number} step */
    function addHero(copy, value, unit, step) {
      const row = rise(el('div', 'recap-hero'), step);
      const num = el('span', 'recap-num', value);
      // Lets the stylesheet shrink a long figure so it stays on one line with
      // its unit, inside its column.
      num.style.setProperty('--fit', Math.max(2.4, emWidth(value)).toFixed(2));
      num.style.setProperty('--unit', emWidth(unit).toFixed(2));
      row.appendChild(num);
      if (unit) row.appendChild(el('span', 'recap-unit', unit));
      copy.appendChild(row);
      return num;
    }

    /** @param {HTMLElement} copy @param {Array<{ v: string, k: string }>} items @param {number} step */
    function addStats(copy, items, step) {
      if (!items.length) return;
      const row = el('dl', 'recap-stats');
      items.slice(0, 3).forEach((item, idx) => {
        const cell = rise(el('div', 'recap-stat'), step + idx);
        cell.append(el('dd', 'recap-stat-v', item.v), el('dt', 'recap-stat-k', item.k));
        row.appendChild(cell);
      });
      copy.appendChild(row);
    }

    /** @param {any} p @param {number} idx */
    function projectDisplayName(p, idx) {
      if (!p) return '';
      if (p.isOther) return t('dashboard.recap.otherProjectsLabel', { count: p.otherCount });
      if (st.hideProjects) return t('dashboard.recap.maskedProject', { letter: String.fromCharCode(65 + (idx % 26)) });
      return p.name;
    }

    /** @param {any} snap */
    function archetypeTitle(snap) {
      /** @type {Record<string, string>} */
      const map = {
        conductor: 'dashboard.recap.archConductorTitle',
        architect: 'dashboard.recap.archArchitectTitle',
        relentless: 'dashboard.recap.archRelentlessTitle',
        burst: 'dashboard.recap.archBurstTitle',
        purist: 'dashboard.recap.archPuristTitle',
        polyglot: 'dashboard.recap.archPolyglotTitle',
        explorer: 'dashboard.recap.archExplorerTitle'
      };
      return t(map[snap.archetypeId] || map.explorer);
    }

    /** @param {any} snap */
    function archetypeSummaryText(snap) {
      const topTool = snap.tools.find((/** @type {any} */ x) => !x.isOther) || snap.tools[0];
      switch (snap.archetypeId) {
        case 'conductor':
          if (snap.maxConcurrentSessions >= 4) {
            return t('dashboard.recap.archConductorSummary', {
              count: snap.maxConcurrentSessions,
              tools: Math.max(1, snap.activeClientCount),
              multiDays: snap.multiToolDays
            });
          }
          return t('dashboard.recap.archConductorSummaryMulti', {
            tools: Math.max(1, snap.activeClientCount),
            multiDays: snap.multiToolDays,
            streak: snap.longestStreak
          });
        case 'architect':
          return t('dashboard.recap.archArchitectSummary', {
            cachePct: snap.cacheHitPct,
            reuse: snap.cacheReuseFactor,
            tokens: fmtTok(snap.totalTokens)
          });
        case 'relentless':
          return t('dashboard.recap.archRelentlessSummary', {
            perWeek: snap.daysPerWeek,
            days: snap.activeDays,
            streak: snap.longestStreak
          });
        case 'burst':
          return t('dashboard.recap.archBurstSummary', {
            daysToHalf: snap.daysToHalf,
            ratio: snap.peak?.multiplier || 1,
            peakDate: snap.peak ? shortMonthDay(snap.peak.date, st.locale) : ''
          });
        case 'purist':
          return t('dashboard.recap.archPuristSummary', {
            tool: topTool?.label || t('dashboard.recap.otherTools'),
            pct: topTool?.pct || 100,
            days: snap.activeDays
          });
        case 'polyglot':
          return t('dashboard.recap.archPolyglotSummary', {
            tools: Math.max(1, snap.activeClientCount),
            topTool: topTool?.label || t('dashboard.recap.otherTools'),
            pct: topTool?.pct || 0,
            days: snap.activeDays
          });
        default: {
          const topValue = snap.topModel?.label || topTool?.label || fmtTok(snap.totalTokens);
          return t('dashboard.recap.archExplorerSummary', { days: snap.activeDays, topValue });
        }
      }
    }

    /** @param {string} id @param {any} snap */
    function finaleTileEntry(id, snap) {
      switch (id) {
        case 'agentHours': return { id, label: t('dashboard.recap.tile.agentHours'), value: `${fmtNum(snap.agentHours)}h` };
        case 'turns': return { id, label: t('dashboard.recap.tile.turns'), value: fmtNum(snap.messages) };
        case 'sessions': return { id, label: t('dashboard.recap.tile.sessions'), value: fmtNum(snap.sessionCount) };
        case 'tools': return { id, label: t('dashboard.recap.tile.tools'), value: String(Math.max(1, snap.activeClientCount)) };
        case 'streak': return { id, label: t('dashboard.recap.tile.streak'), value: `${snap.longestStreak}d` };
        case 'daysPerWeek': return { id, label: t('dashboard.recap.tile.daysPerWeek'), value: String(snap.daysPerWeek) };
        case 'apiValue': return { id, label: t('dashboard.recap.tile.apiValue'), value: fmtCost(snap.totalCost, snap.unpricedTokens) };
        case 'cacheHit': return { id, label: t('dashboard.recap.tile.cacheHit'), value: `${snap.cacheHitPct}%` };
        case 'models': return { id, label: t('dashboard.recap.tile.models'), value: String(snap.modelCount) };
        case 'parallel': return { id, label: t('dashboard.recap.tile.parallel'), value: `×${snap.maxConcurrentSessions}` };
        case 'longestRun': return { id, label: t('dashboard.recap.tile.longestRun'), value: fmtDur(snap.longestContinuousMs) };
        case 'peakHour': return { id, label: t('dashboard.recap.tile.peakHour'), value: formatHour24(snap.peakHour) };
        case 'tokensPerTurn': return { id, label: t('dashboard.recap.tile.tokensPerTurn'), value: fmtTok(snap.tokensPerMessage) };
        case 'peakDay': return { id, label: t('dashboard.recap.tile.peakDay'), value: snap.peak ? fmtTok(snap.peak.tokens) : '—' };
        case 'busiestMonth':
          return {
            id,
            label: t('dashboard.recap.tile.busiestMonth'),
            value: snap.busiestMonth ? localizedMonthName(snap.busiestMonth.month, st.locale, 'short') : '—'
          };
        default: return { id: 'activeDays', label: t('dashboard.recap.tile.activeDays'), value: String(snap.activeDays) };
      }
    }

    /** @param {any} item */
    function stampLabel(item) {
      const val = item.value;
      /** @type {Record<string, () => string>} */
      const map = {
        streak200: () => t('dashboard.recap.stamp.streak200'),
        streak100: () => t('dashboard.recap.stamp.streak100'),
        streak30: () => t('dashboard.recap.stamp.streak30'),
        streak7: () => t('dashboard.recap.stamp.streak7'),
        parallelAgents: () => t('dashboard.recap.stamp.parallelAgents', { val }),
        billionDay: () => t('dashboard.recap.stamp.billionDay'),
        hundredMDay: () => t('dashboard.recap.stamp.hundredMDay'),
        tenMDay: () => t('dashboard.recap.stamp.tenMDay'),
        nightOwl: () => t('dashboard.recap.stamp.nightOwl'),
        earlyBird: () => t('dashboard.recap.stamp.earlyBird'),
        cache90: () => t('dashboard.recap.stamp.cache90', { val }),
        cache70: () => t('dashboard.recap.stamp.cache70', { val }),
        polyglotTools: () => t('dashboard.recap.stamp.polyglotTools', { val }),
        multiMachine: () => t('dashboard.recap.stamp.multiMachine', { val }),
        cadence: () => t('dashboard.recap.stamp.cadence', { val }),
        activeDays: () => t('dashboard.recap.stamp.activeDays', { val }),
        topModel: () => t('dashboard.recap.stamp.topModel', { val, model: item.label || '' })
      };
      return (map[item.id] || (() => ''))();
    }

    /** Everything the poster prints, shared by the stage and the PNG export. @param {any} snap */
    function buildFinaleContent(snap) {
      const slotIds = Array.isArray(snap.finaleTileIds) && snap.finaleTileIds.length
        ? snap.finaleTileIds
        : model.buildFinaleTileSlots(snap);
      return {
        periodStamp: posterPeriodStamp(snap),
        kicker: t('dashboard.recap.finaleKicker'),
        archetypeTitle: archetypeTitle(snap),
        archetypeSummary: archetypeSummaryText(snap),
        heroValue: fmtTok(snap.totalTokens),
        heroUnit: t('dashboard.recap.tokensUnit'),
        tiles: slotIds.slice(0, 6).map((/** @type {string} */ id) => finaleTileEntry(id, snap)),
        // The year's achievements, at most four, strongest first.
        stamps: (snap.earnedStamps || []).slice(0, 4)
          .map((/** @type {any} */ item) => ({ label: stampLabel(item), accent: Boolean(item.acc) }))
          .filter((/** @type {any} */ item) => item.label),
        tools: (snap.tools || []).map((/** @type {any} */ item) => ({
          ...item,
          displayLabel: item.isOther ? t('dashboard.recap.otherTools') : item.label
        }))
      };
    }

    /** @param {any} snap @param {any} f */
    function buildPrologue(snap, f) {
      const { ch, copy, counters } = chapterShell('prologue', 'over', snap, f);
      copy.appendChild(rise(el('p', 'recap-kicker', snap.isYear
        ? t('dashboard.recap.prologueKickerYear', { year: snap.rangeId })
        : t('dashboard.recap.prologueKickerPeriod')), 0));
      copy.appendChild(rise(el('p', 'recap-lead is-intro', t(snap.isYear
        ? 'dashboard.recap.prologueLeadYear'
        : 'dashboard.recap.prologueLeadPeriod')), 1));
      const num = addHero(copy, fmtTok(snap.totalTokens), t('dashboard.recap.tokensWord'), 2);
      counters.push({ el: num, render: (p) => fmtTok(scenes.cumulativeAt(snap, p)) });
      const date = shortMonthDay(snap.firstActiveDate, st.locale);
      copy.appendChild(rise(el('p', 'recap-lead', snap.activeClientCount > 1
        ? t('dashboard.recap.prologueFacts', { days: fmtNum(snap.activeDays), tools: fmtNum(snap.activeClientCount), date })
        : t('dashboard.recap.prologueFactsOne', { days: fmtNum(snap.activeDays), date })), 3));
      /** @type {Array<{ v: string, k: string }>} */
      const stats = [];
      const novels = Math.round(snap.totalTokens / TOKENS_PER_NOVEL);
      if (novels >= 1) stats.push({ v: novels >= 10_000 ? fmtTok(novels) : fmtNum(novels), k: t('dashboard.recap.prologueNovels') });
      if (snap.trajectoryKind === 'accelerated') {
        stats.push({ v: `${fmtNum(snap.accelerationRatio, 1)}×`, k: t('dashboard.recap.prologueAcceleration') });
      }
      if (snap.hasCost) stats.push({ v: fmtCost(snap.totalCost, snap.unpricedTokens), k: t('dashboard.recap.stat.cost') });
      addStats(copy, stats, 4);
      return { node: ch, counters };
    }

    /** @param {any} snap @param {any} f */
    function buildAgentTime(snap, f) {
      const { ch, copy, counters } = chapterShell('agentTime', 'split', snap, f);
      copy.appendChild(rise(el('p', 'recap-kicker', t('dashboard.recap.chap.agentTime')), 0));
      const hero = agentTimeHero(snap.activeTimeMs, fmtNum, fmtDur);
      const num = addHero(copy, hero.text, hero.wholeHours ? t('dashboard.recap.hoursUnit') : '', 1);
      if (hero.wholeHours) counters.push({ el: num, render: (p) => fmtNum(Math.round(hero.hours * p)) });
      copy.appendChild(rise(el('p', 'recap-lead', snap.agentWorkYears >= 0.5
        ? t('dashboard.recap.agentLeadYears', { years: fmtNum(snap.agentWorkYears, 1) })
        : t('dashboard.recap.agentLeadDays', { days: fmtNum(Math.max(1, Math.round(snap.agentWorkDays))) })), 2));
      /** @type {Array<{ v: string, k: string }>} */
      const stats = [];
      if (snap.tokensPerActiveSecond > 0) {
        stats.push({
          v: t('dashboard.recap.agentTimePerSecUnit', { tokens: fmtTok(snap.tokensPerActiveSecond) }),
          k: t('dashboard.recap.agentTimeThroughput')
        });
      }
      if (snap.maxConcurrentSessions >= 2) {
        stats.push({
          v: t('dashboard.recap.agentTimeParallelVal', { count: snap.maxConcurrentSessions }),
          k: t('dashboard.recap.agentTimeMaxParallel')
        });
      }
      if (snap.longestContinuousMs >= 60_000) {
        stats.push({ v: fmtDur(snap.longestContinuousMs), k: t('dashboard.recap.agentTimeLongestRun') });
      }
      if (snap.hasCost && snap.costPerAgentHour > 0) {
        stats.push({ v: fmtCost(snap.costPerAgentHour, 0), k: t('dashboard.recap.receipt.costPerHour') });
      }
      addStats(copy, stats, 3);
      if (snap.agentHoursPerActiveDay > 12 || snap.maxConcurrentSessions >= 2) {
        copy.appendChild(rise(el('p', 'recap-note', t('dashboard.recap.agentTimeParallelFootnote')), 6));
      }
      return { node: ch, counters };
    }

    /** @param {any} snap @param {any} f */
    function buildConversation(snap, f) {
      const { ch, copy, counters } = chapterShell('conversation', 'split', snap, f);
      copy.appendChild(rise(el('p', 'recap-kicker', t('dashboard.recap.chap.conversation')), 0));
      const num = addHero(copy, fmtNum(snap.messages), t(snap.messages === 1
        ? 'dashboard.recap.messagesWordOne'
        : 'dashboard.recap.messagesWord'), 1);
      counters.push({ el: num, render: (p) => fmtNum(Math.round(snap.messages * p)) });
      copy.appendChild(rise(el('p', 'recap-lead', snap.hasActiveTime && snap.secondsPerTurn > 0
        ? t('dashboard.recap.convLead', {
            perDay: fmtNum(snap.messagesPerActiveDay),
            secs: fmtNum(snap.secondsPerTurn, 1)
          })
        : t('dashboard.recap.convLeadSimple', { perDay: fmtNum(snap.messagesPerActiveDay) })), 2));
      /** @type {Array<{ v: string, k: string }>} */
      const stats = [];
      if (snap.tokensPerMessage > 0) stats.push({ v: fmtTok(snap.tokensPerMessage), k: t('dashboard.recap.convPerTurn') });
      if (snap.reasoningTokens > 0) stats.push({ v: fmtTok(snap.reasoningTokens), k: t('dashboard.recap.convReasoning') });
      if (snap.outputTokens > 0) stats.push({ v: fmtTok(snap.outputTokens), k: t('dashboard.recap.seg.output') });
      addStats(copy, stats, 3);
      return { node: ch, counters };
    }

    /** @param {any} snap @param {any} f */
    function buildSessions(snap, f) {
      const { ch, copy, counters } = chapterShell('sessions', 'split', snap, f);
      const count = Math.max(1, snap.sessionCount);
      copy.appendChild(rise(el('p', 'recap-kicker', t('dashboard.recap.chap.sessions')), 0));
      const num = addHero(copy, fmtNum(count), t(count === 1
        ? 'dashboard.recap.sessionsUnitOne'
        : 'dashboard.recap.sessionsUnit'), 1);
      counters.push({ el: num, render: (p) => fmtNum(Math.max(1, Math.round(count * p))) });
      const perDay = fmtNum(count / Math.max(1, snap.activeDays), 1);
      copy.appendChild(rise(el('p', 'recap-lead', snap.bossThread
        ? t('dashboard.recap.sessionsLead', { perDay, tokens: fmtTok(snap.bossThread.tokens) })
        : t('dashboard.recap.sessionsLeadSimple', { perDay })), 2));
      /** @type {Array<{ v: string, k: string }>} */
      const stats = [];
      if (snap.avgSessionDurationMs >= 60_000) stats.push({ v: fmtDur(snap.avgSessionDurationMs), k: t('dashboard.recap.sessionsAvgTime') });
      stats.push({ v: fmtTok(snap.totalTokens / count), k: t('dashboard.recap.sessionsAvgTokens') });
      if (snap.sessionsWithSubagents > 0) stats.push({ v: fmtNum(snap.sessionsWithSubagents), k: t('dashboard.recap.sessionsWithSubagents') });
      addStats(copy, stats, 3);
      return { node: ch, counters };
    }

    /** @param {any} snap @param {any} f */
    function buildRhythm(snap, f) {
      const { ch, copy, counters } = chapterShell('rhythm', 'over', snap, f);
      copy.appendChild(rise(el('p', 'recap-kicker', t('dashboard.recap.chap.rhythm')), 0));
      const num = addHero(copy, fmtNum(snap.longestStreak), t(snap.longestStreak === 1
        ? 'dashboard.recap.streakUnitOne'
        : 'dashboard.recap.streakUnit'), 1);
      counters.push({ el: num, render: (p) => fmtNum(Math.round(snap.longestStreak * p)) });
      if (snap.longestStreak >= 2 && snap.streakStartDate && snap.streakEndDate) {
        copy.appendChild(rise(el('p', 'recap-lead', t('dashboard.recap.rhythmLead', {
          start: shortMonthDay(snap.streakStartDate, st.locale),
          end: shortMonthDay(snap.streakEndDate, st.locale)
        })), 2));
      }
      addStats(copy, [
        { v: fmtNum(snap.activeDays), k: t('dashboard.recap.stat.activeDays') },
        { v: fmtNum(snap.daysPerWeek, 1), k: t('dashboard.recap.tile.daysPerWeek') },
        { v: `${fmtNum(snap.weekendSharePct)}%`, k: t('dashboard.recap.rhythmWeekendShare') }
      ], 3);
      return { node: ch, counters };
    }

    /** @param {any} snap @param {any} f */
    function buildJourney(snap, f) {
      const { ch, copy, counters } = chapterShell('journey', 'over', snap, f);
      const toolCount = Math.max(1, snap.activeClientCount);
      copy.appendChild(rise(el('p', 'recap-kicker', t('dashboard.recap.chap.journey')), 0));
      const num = addHero(copy, fmtNum(toolCount), t(toolCount === 1
        ? 'dashboard.recap.toolsUnitOne'
        : 'dashboard.recap.toolsUnit'), 1);
      counters.push({ el: num, render: (p) => fmtNum(Math.max(1, Math.round(toolCount * p))) });
      const j = snap.journey;
      const firstTool = j?.firstToolLabel || snap.tools[0]?.label || t('dashboard.recap.otherTools');
      const date = j?.startDate ? shortMonthDay(j.startDate, st.locale) : '';
      let lead = t('dashboard.recap.journeyLeadSolo', { tool: firstTool, date });
      if (toolCount > 1) {
        lead = snap.multiToolDays > 0
          ? t('dashboard.recap.journeyLead', { tool: firstTool, date, multiDays: fmtNum(snap.multiToolDays) })
          : t('dashboard.recap.journeyLeadStart', { tool: firstTool, date });
      }
      copy.appendChild(rise(el('p', 'recap-lead', lead), 2));

      const legend = el('ul', 'recap-legend');
      (snap.tools || []).filter((/** @type {any} */ tl) => tl.pct > 0).slice(0, 5).forEach((/** @type {any} */ tl, /** @type {number} */ idx) => {
        const item = rise(el('li', 'recap-legend-item'), 3 + idx);
        const meta = tl.isOther ? { id: '' } : resolveIconMeta(tl.id, false);
        const mark = el('span', meta.id ? `recap-legend-mark row-icon row-icon-${meta.id}` : 'recap-legend-dot');
        mark.setAttribute('aria-hidden', 'true');
        mark.style.setProperty('--vc', tl.isOther ? rgba(mixRgb(f.fg, f.bg, 0.55), 1) : visibleVendorColor(tl.color, f));
        item.append(
          mark,
          el('span', 'recap-legend-name', tl.isOther ? t('dashboard.recap.otherTools') : tl.label),
          el('span', 'recap-legend-pct', `${tl.pct}%`)
        );
        legend.appendChild(item);
      });
      copy.appendChild(legend);
      return { node: ch, counters };
    }

    /** @param {any} snap @param {any} f */
    function buildModels(snap, f) {
      const { ch, copy, counters } = chapterShell('models', 'split', snap, f);
      copy.appendChild(rise(el('p', 'recap-kicker', t('dashboard.recap.chap.models')), 0));
      const num = addHero(copy, fmtNum(snap.modelCount), t('dashboard.recap.modelsUnit'), 1);
      counters.push({ el: num, render: (p) => fmtNum(Math.max(1, Math.round(snap.modelCount * p))) });
      const topM = snap.topModel || snap.models?.[0];
      if (snap.modelRelay && snap.modelRelay.switches >= 2) {
        copy.appendChild(rise(el('p', 'recap-lead', t('dashboard.recap.modelsLeadRelay', {
          count: fmtNum(snap.modelRelay.switches),
          early: snap.modelRelay.firstLabel,
          late: snap.modelRelay.lastLabel
        })), 2));
      } else if (snap.modelShift && snap.modelShift.fromLabel !== snap.modelShift.toLabel) {
        copy.appendChild(rise(el('p', 'recap-lead', t('dashboard.recap.modelsLeadShift', {
          early: snap.modelShift.fromLabel,
          late: snap.modelShift.toLabel
        })), 2));
      } else if (topM) {
        copy.appendChild(rise(el('p', 'recap-lead', t('dashboard.recap.modelsLeadTop', {
          topModel: topM.label,
          pct: topM.pct
        })), 2));
      }
      // The rings show vendors; the models that did the most are named here,
      // each marked in its vendor's colour.
      const rank = el('ol', 'recap-rank');
      (snap.models || []).slice(0, 5).forEach((/** @type {any} */ m, /** @type {number} */ idx) => {
        const row = rise(el('li', 'recap-rank-row'), 3 + idx);
        const vendor = resolveModelVendor(m.id);
        const meta = resolveIconMeta(vendor, true);
        const mark = el('span', meta.id ? `recap-legend-mark row-icon row-icon-${meta.id} model-icon` : 'recap-legend-dot');
        mark.setAttribute('aria-hidden', 'true');
        mark.style.setProperty('--vc', modelVendorColor(m.id, f) || rgba(mixRgb(f.fg, f.bg, 0.5), 1));
        row.append(
          mark,
          el('span', 'recap-rank-name', m.label),
          el('span', 'recap-rank-meta', fmtTok(m.tokens)),
          el('span', 'recap-rank-pct', `${m.pct}%`)
        );
        rank.appendChild(row);
      });
      copy.appendChild(rank);
      return { node: ch, counters };
    }

    /** @param {any} snap @param {any} f */
    function buildClock(snap, f) {
      const { ch, copy, counters } = chapterShell('clock', 'split', snap, f);
      copy.appendChild(rise(el('p', 'recap-kicker', t('dashboard.recap.chap.clock')), 0));
      /** @type {Record<string, string>} */
      const chronoMap = {
        nightOwl: 'dashboard.recap.chronotype.nightOwl',
        earlyBird: 'dashboard.recap.chronotype.earlyBird',
        afternoon: 'dashboard.recap.chronotype.afternoon',
        evening: 'dashboard.recap.chronotype.evening'
      };
      const title = el('h2', 'recap-title', t(chronoMap[snap.chronotype] || chronoMap.evening));
      title.style.setProperty('--fit', Math.max(4, longestWordEm(title.textContent || '')).toFixed(2));
      copy.appendChild(rise(title, 1));
      copy.appendChild(rise(el('p', 'recap-lead', t('dashboard.recap.clockLead', {
        hour: formatHour24(snap.peakHour),
        pct: fmtNum(snap.hours?.[snap.peakHour]?.pct || 0, 1)
      })), 2));
      const quads = [
        { v: `${snap.nightSharePct}%`, k: t('dashboard.recap.quad.night'), share: snap.nightSharePct },
        { v: `${snap.morningSharePct}%`, k: t('dashboard.recap.quad.morning'), share: snap.morningSharePct },
        { v: `${snap.afternoonSharePct}%`, k: t('dashboard.recap.quad.afternoon'), share: snap.afternoonSharePct },
        { v: `${snap.eveningSharePct}%`, k: t('dashboard.recap.quad.evening'), share: snap.eveningSharePct }
      ].sort((a, b) => b.share - a.share);
      addStats(copy, quads, 3);
      if (snap.latestNightSession) {
        copy.appendChild(rise(el('p', 'recap-note', t('dashboard.recap.clockLatestNight', {
          time: snap.latestNightSession.timeText,
          date: shortMonthDay(snap.latestNightSession.date, st.locale)
        })), 6));
      }
      return { node: ch, counters };
    }

    /** @param {any} snap @param {any} f */
    function buildBossFight(snap, f) {
      const { ch, copy, counters } = chapterShell('bossFight', 'split', snap, f);
      const peak = snap.peak;
      copy.appendChild(rise(el('p', 'recap-kicker', t('dashboard.recap.bossKicker', {
        date: peak ? shortMonthDay(peak.date, st.locale) : ''
      })), 0));
      const num = addHero(copy, peak ? fmtTok(peak.tokens) : '—', t('dashboard.recap.tokensWord'), 1);
      if (peak) counters.push({ el: num, render: (p) => fmtTok(peak.tokens * p) });
      if (snap.peakVsMedianRatio > 1) {
        copy.appendChild(rise(el('p', 'recap-lead', snap.peakBeatsMonth
          ? t('dashboard.recap.bossLeadMonth', {
              ratio: fmtNum(snap.peakVsMedianRatio, 1),
              month: localizedMonthName(snap.peakBeatsMonth.month, st.locale, 'long')
            })
          : t('dashboard.recap.bossLead', { ratio: fmtNum(snap.peakVsMedianRatio, 1) })), 2));
      }
      /** @type {Array<{ v: string, k: string }>} */
      const stats = [];
      if (peak?.messages > 0) stats.push({ v: fmtNum(peak.messages), k: t('dashboard.recap.stat.messages') });
      if (snap.peakSharePct > 0) stats.push({ v: `${fmtNum(snap.peakSharePct, 1)}%`, k: t('dashboard.recap.bossShare') });
      if (peak?.clientLabel) stats.push({ v: peak.clientLabel, k: peak.topModelLabel || t('dashboard.recap.tile.tools') });
      addStats(copy, stats, 3);
      return { node: ch, counters };
    }

    /** @param {any} snap @param {any} f */
    function buildEngineRoom(snap, f) {
      const { ch, copy, counters } = chapterShell('engineRoom', 'split', snap, f);
      copy.appendChild(rise(el('p', 'recap-kicker', t('dashboard.recap.chap.engineRoom')), 0));
      const ratio = Math.round(snap.readToWriteRatio || 0);
      if (snap.hasAnatomy && ratio >= 2) {
        const num = addHero(copy, `${fmtNum(ratio)} : 1`, '', 1);
        counters.push({ el: num, render: (p) => `${fmtNum(Math.max(1, Math.round(ratio * p)))} : 1` });
        copy.appendChild(rise(el('p', 'recap-lead', t('dashboard.recap.engineLead', {
          ratio: fmtNum(ratio),
          pct: fmtNum(snap.cacheHitPct, 1)
        })), 2));
      } else if (snap.hasCache) {
        const num = addHero(copy, `${fmtNum(snap.cacheHitPct, 1)}%`, '', 1);
        counters.push({ el: num, render: (p) => `${fmtNum(snap.cacheHitPct * p, 1)}%` });
        copy.appendChild(rise(el('p', 'recap-lead', t('dashboard.recap.engineLeadCache')), 2));
      } else {
        addHero(copy, fmtCost(snap.totalCost, snap.unpricedTokens), '', 1);
        copy.appendChild(rise(el('p', 'recap-lead', t('dashboard.recap.engineLeadCost')), 2));
      }
      /** @type {Array<{ v: string, k: string }>} */
      const stats = [];
      if (snap.hasCost) {
        if (snap.hasCache || snap.hasAnatomy) stats.push({ v: fmtCost(snap.totalCost, snap.unpricedTokens), k: t('dashboard.recap.stat.cost') });
        if (snap.costPerActiveDay > 0) stats.push({ v: fmtCost(snap.costPerActiveDay, 0), k: t('dashboard.recap.receipt.costPerDay') });
      }
      if (snap.hasCache && snap.cacheReuseFactor > 1 && snap.cacheReuseFactor < 1000) {
        stats.push({ v: `${fmtNum(snap.cacheReuseFactor, 1)}×`, k: t('dashboard.recap.engineReuse') });
      }
      addStats(copy, stats, 3);
      return { node: ch, counters };
    }

    /** @param {any} snap @param {any} f */
    function buildTerritory(snap, f) {
      const { ch, copy, counters } = chapterShell('territory', 'split', snap, f);
      copy.appendChild(rise(el('p', 'recap-kicker', t('dashboard.recap.chap.territory')), 0));
      if (snap.hasProjects) {
        const count = Math.max(1, snap.projectCount);
        const num = addHero(copy, fmtNum(count), t(count === 1
          ? 'dashboard.recap.projectsUnitOne'
          : 'dashboard.recap.projectsUnit'), 1);
        counters.push({ el: num, render: (p) => fmtNum(Math.max(1, Math.round(count * p))) });
        const topP = snap.topProject;
        if (topP && !topP.isOther && topP.pct > 0) {
          copy.appendChild(rise(el('p', 'recap-lead', t('dashboard.recap.territoryLead', {
            pct: topP.pct,
            project: projectDisplayName(topP, 0)
          })), 2));
        }
        if (snap.deviceCount > 1) {
          // Usage synced from other machines: say how it splits between them.
          copy.appendChild(rise(el('p', 'recap-note', t('dashboard.recap.territoryFleetSub', { count: snap.deviceCount })), 3));
          const fleet = el('ol', 'recap-rank is-tight');
          (snap.deviceShares || []).forEach((/** @type {any} */ dv, /** @type {number} */ idx) => {
            const row = rise(el('li', 'recap-rank-row'), 4 + idx);
            const dot = el('span', 'recap-legend-dot');
            dot.style.setProperty('--vc', 'var(--rc-acc)');
            row.append(
              dot,
              el('span', 'recap-rank-name', st.hideProjects ? t('dashboard.recap.maskedMachine', { num: idx + 1 }) : dv.name),
              el('span', 'recap-rank-meta', fmtTok(dv.tokens)),
              el('span', 'recap-rank-pct', `${dv.pct}%`)
            );
            fleet.appendChild(row);
          });
          copy.appendChild(fleet);
        }
      } else {
        const num = addHero(copy, fmtNum(snap.deviceCount), t('dashboard.recap.devicesUnit'), 1);
        counters.push({ el: num, render: (p) => fmtNum(Math.max(1, Math.round(snap.deviceCount * p))) });
        copy.appendChild(rise(el('p', 'recap-lead', t('dashboard.recap.territoryFleetSub', { count: snap.deviceCount })), 2));
      }
      return { node: ch, counters };
    }

    /** @param {any} snap */
    function buildFinale(snap) {
      // The card itself is painted on the stage canvas; this node carries its
      // words for assistive technology.
      const ch = el('article', 'recap-chap recap-finale');
      ch.dataset.chap = 'finale';
      const content = buildFinaleContent(snap);
      const summary = el('div', 'recap-sr');
      summary.append(
        el('h2', '', content.archetypeTitle),
        el('p', '', content.archetypeSummary),
        el('p', '', `${content.heroValue} ${content.heroUnit}`),
        el('p', '', content.tiles.map((/** @type {any} */ tile) => `${tile.label} ${tile.value}`).join(' · '))
      );
      ch.appendChild(summary);
      return { node: ch, counters: /** @type {Counter[]} */ ([]) };
    }

    /** @param {string} id @param {any} snap @param {any} f @returns {{ node: HTMLElement, counters: Counter[] } | null} */
    function buildChapter(id, snap, f) {
      switch (id) {
        case 'prologue': return buildPrologue(snap, f);
        case 'agentTime': return buildAgentTime(snap, f);
        case 'conversation': return buildConversation(snap, f);
        case 'sessions': return buildSessions(snap, f);
        case 'rhythm': return buildRhythm(snap, f);
        case 'journey': return buildJourney(snap, f);
        case 'models': return buildModels(snap, f);
        case 'clock': return buildClock(snap, f);
        case 'bossFight': return buildBossFight(snap, f);
        case 'engineRoom': return buildEngineRoom(snap, f);
        case 'territory': return buildTerritory(snap, f);
        case 'finale': return buildFinale(snap);
        default: return null;
      }
    }

    return {
      buildFinaleContent,
      buildChapter
    };
  }

  return {
    agentTimeHero,
    createRecapChapterBuilder
  };
});
