// @ts-check
'use strict';

(function exposeRecapChapters(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const skyline = isNode ? require('./skyline') : win?.TokenMonitorRecapSkyline;
  const api = factory(skyline);
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapChapters = api;
})(typeof window !== 'undefined' ? window : null, /** @param {any} skyline */ function createRecapChaptersApi(skyline) {
  const {
    MONTH_EN,
    WD_CODES,
    ACCENT_PEAK_HEX,
    clamp,
    localizedWeekdayName,
    shortMonthDay,
    formatHour24,
    localizedMonthName,
    posterPeriodStamp,
    visibleVendorColor,
    pickMatrixScale,
    resolveIconMeta,
    resolveModelVendor,
    renderDrum
  } = skyline;

  /** @param {any} ctx */
  function createRecapChapterBuilder(ctx) {
    const {
      st,
      model,
      t,
      fmtTok,
      fmtDur,
      fmtCost,
      fmtNum,
      vendorColorForId,
      syncErasUi,
      syncWeekdaysUi
    } = ctx;

    /** @template {keyof HTMLElementTagNameMap} K @param {K} tag @param {string} [cls] @param {string} [text] @returns {HTMLElementTagNameMap[K]} */
    function el(tag, cls, text) {
      const node = document.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    /** @template {HTMLElement} T @param {T} node @param {number} step @returns {T} */
    function setStagger(node, step) {
      node.style.setProperty('--stagger', String(step));
      return node;
    }

    /** @param {string} rawId @param {boolean} asModel @param {string} rawColor @param {any} f @param {string} [sizeCls] @param {number} [stagger] */
    function createBrandOrb(rawId, asModel, rawColor, f, sizeCls = '', stagger = 0) {
      const meta = resolveIconMeta(rawId, asModel);
      const col = visibleVendorColor(rawColor || ACCENT_PEAK_HEX, f);
      const orb = el('span', `recap-icon-orb${sizeCls ? ` ${sizeCls}` : ''}`);
      orb.style.setProperty('--vc', col);
      orb.style.setProperty('--stagger', String(stagger));
      if (meta.id) {
        const mark = el('span', `recap-orb-mark row-icon row-icon-${meta.id}${asModel ? ' model-icon' : ''}`);
        mark.setAttribute('aria-hidden', 'true');
        orb.appendChild(mark);
      } else {
        orb.appendChild(el('span', 'recap-orb-fallback', (rawId || 'AI').slice(0, 2).toUpperCase()));
      }
      orb.appendChild(el('span', 'recap-orb-glint', '✦'));
      return orb;
    }

    /** @param {string} rawId @param {boolean} asModel @param {string} rawColor @param {any} f */
    function createInlineBrandMark(rawId, asModel, rawColor, f) {
      const meta = resolveIconMeta(rawId, asModel);
      const col = visibleVendorColor(rawColor || ACCENT_PEAK_HEX, f);
      if (meta.id) {
        const mark = el('span', `recap-mini-icon row-icon row-icon-${meta.id}${asModel ? ' model-icon' : ''}`);
        mark.style.setProperty('--vc', col);
        mark.setAttribute('aria-hidden', 'true');
        return mark;
      }
      const dot = el('span', 'recap-mini-dot');
      dot.style.backgroundColor = col;
      return dot;
    }

    /** @param {HTMLElement} parent @param {string} value @param {string} label @param {number} [stagger] */
    function addHairlineStat(parent, value, label, stagger = 0) {
      const item = setStagger(el('div', 'recap-hstat'), stagger);
      item.append(el('div', 'recap-hstat-v', value), el('div', 'recap-hstat-k', label));
      parent.appendChild(item);
      return item;
    }

    /** @param {any} p @param {number} idx */
    function projectDisplayName(p, idx) {
      if (!p) return '';
      if (p.isOther) return t('dashboard.recap.otherProjectsLabel', { count: p.otherCount });
      if (st.hideProjects) return t('dashboard.recap.maskedProject', { letter: String.fromCharCode(65 + (idx % 26)) });
      return p.name;
    }

    /** @param {any} d @param {number} idx */
    function deviceDisplayName(d, idx) {
      if (!d) return '';
      if (st.hideProjects) return t('dashboard.recap.maskedMachine', { num: idx + 1 });
      return d.name;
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

    /** @param {any} snap */
    function buildHighlightText(snap) {
      const hl = snap.bestHighlight;
      if (!hl) return '';
      /** @type {Record<string, () => string>} */
      const map = {
        workYears: () => t('dashboard.recap.hl.workYears', { val: fmtNum(hl.value, 1) }),
        agentHoursPerDay: () => t('dashboard.recap.hl.agentHoursPerDay', { val: fmtNum(hl.value, 1) }),
        contextPerTurn: () => t('dashboard.recap.hl.contextPerTurn', { val: fmtTok(hl.value) }),
        readToWrite: () => t('dashboard.recap.hl.readToWrite', { val: fmtNum(hl.value, 1) }),
        peakShare: () => t('dashboard.recap.hl.peakShare', { val: fmtNum(hl.value, 1) }),
        workDays: () => t('dashboard.recap.hl.workDays', { val: fmtNum(hl.value) }),
        messages: () => t('dashboard.recap.hl.messages', { val: fmtNum(hl.value) }),
        cacheHit: () => t('dashboard.recap.hl.cacheHit', { val: fmtNum(hl.value) }),
        activeDays: () => t('dashboard.recap.hl.activeDays', { val: fmtNum(hl.value) })
      };
      return (map[hl.kind] || map.activeDays)();
    }

    /** @param {any} item */
    function formatStampLabel(item) {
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
      return (map[item.id] || (() => item.id))();
    }

    /** @param {any} snap */
    function buildFinaleContent(snap) {
      const slotIds = Array.isArray(snap.finaleTileIds) && snap.finaleTileIds.length
        ? snap.finaleTileIds
        : model.buildFinaleTileSlots(snap);
      const tiles = slotIds.slice(0, 6).map((/** @type {string} */ id) => finaleTileEntry(id, snap));
      const stamps = (snap.earnedStamps || []).slice(0, 4).map((/** @type {any} */ item) => ({
        id: item.id,
        label: formatStampLabel(item),
        acc: Boolean(item.acc)
      }));
      const tools = (snap.tools || []).map((/** @type {any} */ item) => ({
        ...item,
        displayLabel: item.isOther ? t('dashboard.recap.otherTools') : item.label
      }));
      let territoryNote = '';
      if (snap.deviceCount > 1 && snap.projectCount > 0) {
        territoryNote = t('dashboard.recap.finaleFleetSummary', { devices: snap.deviceCount, projects: snap.projectCount });
      } else if (snap.projectCount > 0) {
        territoryNote = t('dashboard.recap.finaleProjSummary', { projects: snap.projectCount });
      }
      return {
        periodStamp: posterPeriodStamp(snap),
        archetypeTitle: archetypeTitle(snap),
        archetypeSummary: archetypeSummaryText(snap),
        heroValue: fmtTok(snap.totalTokens),
        heroUnit: t('dashboard.recap.tokensUnit'),
        tiles,
        highlightText: buildHighlightText(snap),
        stamps,
        tools,
        territoryNote,
        colophonRight: t('dashboard.recap.colophonRight')
      };
    }

    /** @param {Array<{ id: string, asModel: boolean, color: string, label?: string }>} items @param {any} f @param {'prologue' | 'models' | 'conversation'} variant */
    function buildIconBurstLayer(items, f, variant) {
      const layer = el('div', `recap-burst-layer is-${variant}`);
      layer.setAttribute('aria-hidden', 'true');
      const prologueSlots = [
        { x: -37, y: -22, sz: 'is-lg', depth: 1.3 }, { x: 37, y: -24, sz: 'is-lg', depth: 1.3 },
        { x: -43, y: 2, sz: 'is-md', depth: 1.0 }, { x: 43, y: 0, sz: 'is-md', depth: 1.0 },
        { x: -27, y: -34, sz: 'is-sm', depth: 0.7 }, { x: 27, y: -35, sz: 'is-sm', depth: 0.7 },
        { x: -33, y: 14, sz: 'is-sm', depth: 0.8 }, { x: 33, y: 12, sz: 'is-sm', depth: 0.8 },
        { x: -16, y: -37, sz: 'is-xs', depth: 0.5 }, { x: 17, y: -37, sz: 'is-xs', depth: 0.5 }
      ];
      const modelSlots = [
        { x: -42, y: -33, sz: 'is-md', depth: 1.2 }, { x: -8, y: -38, sz: 'is-md', depth: 1.1 },
        { x: -44, y: 27, sz: 'is-md', depth: 1.2 }, { x: -12, y: 34, sz: 'is-sm', depth: 0.9 },
        { x: -29, y: -40, sz: 'is-sm', depth: 0.8 }, { x: -45, y: -4, sz: 'is-sm', depth: 1.0 },
        { x: -26, y: 37, sz: 'is-sm', depth: 0.8 }, { x: -3, y: -26, sz: 'is-xs', depth: 0.6 },
        { x: -4, y: 24, sz: 'is-xs', depth: 0.6 }, { x: -38, y: -19, sz: 'is-xs', depth: 0.7 },
        { x: -37, y: 14, sz: 'is-xs', depth: 0.7 }, { x: -18, y: -36, sz: 'is-xs', depth: 0.5 },
        { x: -17, y: 36, sz: 'is-xs', depth: 0.5 }, { x: 4, y: -39, sz: 'is-xs', depth: 0.5 }
      ];
      const convSlots = [
        { x: -38, y: -28, sz: 'is-sm', depth: 1.0 }, { x: 38, y: -26, sz: 'is-sm', depth: 1.0 },
        { x: -41, y: 22, sz: 'is-sm', depth: 0.9 }, { x: 40, y: 24, sz: 'is-sm', depth: 0.9 },
        { x: -24, y: -36, sz: 'is-xs', depth: 0.6 }, { x: 25, y: -35, sz: 'is-xs', depth: 0.6 }
      ];
      const slots = variant === 'models' ? modelSlots : (variant === 'conversation' ? convSlots : prologueSlots);
      items.slice(0, slots.length).forEach((item, i) => {
        const s = slots[i];
        const col = visibleVendorColor(item.color || ACCENT_PEAK_HEX, f);
        const node = el('div', `recap-burst-node ${s.sz}`);
        node.style.setProperty('--bx', `${s.x}%`);
        node.style.setProperty('--by', `${s.y}%`);
        node.style.setProperty('--rot', `${((i % 2 === 0 ? -1 : 1) * (8 + (i % 5) * 4))}deg`);
        node.style.setProperty('--depth', String(s.depth));
        node.style.setProperty('--delay', `${(0.06 + i * 0.055).toFixed(3)}s`);
        node.style.setProperty('--vc', col);
        const orb = createBrandOrb(item.id, item.asModel, col, f, s.sz === 'is-lg' ? 'is-md' : (s.sz === 'is-md' ? '' : 'is-sm'), i);
        node.appendChild(orb);
        if (variant === 'models' && item.label && i < 6) {
          node.appendChild(el('span', 'recap-burst-tag', item.label));
        }
        layer.appendChild(node);
      });
      return layer;
    }

    /** @param {any} snap @param {any} f @param {boolean} animate */
    function buildPrologue(snap, f, animate) {
      const ch = el('article', 'recap-chap recap-chap-prologue');
      ch.dataset.chap = 'prologue';
      /** @type {Array<{ id: string, asModel: boolean, color: string }>} */
      const burstItems = [];
      const seen = new Set();
      for (const tl of (snap.tools || [])) {
        if (!tl?.isOther && tl?.id && !seen.has(`t:${tl.id}`)) {
          seen.add(`t:${tl.id}`);
          burstItems.push({ id: tl.id, asModel: false, color: tl.color });
        }
      }
      for (const mod of (snap.modelShowcase || snap.models || [])) {
        const v = resolveModelVendor(mod?.id || '');
        if (v && !seen.has(`m:${v}`)) {
          seen.add(`m:${v}`);
          burstItems.push({ id: v, asModel: true, color: vendorColorForId(v) });
        }
      }
      if (burstItems.length) ch.appendChild(buildIconBurstLayer(burstItems, f, 'prologue'));

      ch.appendChild(setStagger(el('p', 'recap-eyebrow', t(
        snap.isYear ? 'dashboard.recap.prologueEyebrowYear' : 'dashboard.recap.prologueEyebrowPeriod',
        { days: fmtNum(snap.activeDays) }
      )), 0));

      const heroRow = setStagger(el('div', 'recap-hero-line is-slam'), 1);
      const hero = el('div', 'recap-hero-num is-shimmer');
      hero.dataset.role = 'prologueHero';
      const tokStr = fmtTok(snap.totalTokens);
      hero.dataset.drumVal = tokStr;
      renderDrum(hero, tokStr, animate);
      heroRow.append(hero, el('span', 'recap-hero-unit', t('dashboard.recap.tokensUnit')));
      ch.appendChild(heroRow);

      ch.appendChild(setStagger(el('p', 'recap-lead', t('dashboard.recap.prologueSub', {
        avg: fmtTok(snap.activeDayAvgTokens),
        tools: Math.max(1, snap.activeClientCount)
      })), 2));

      // Borderless museum plaque hairline strip (zero boxes!)
      const strip = el('div', 'recap-plaque-strip');
      /** @type {Array<{ v: string, k: string }>} */
      const pills = [];
      if (snap.hasCost) pills.push({ v: fmtCost(snap.totalCost, snap.unpricedTokens), k: t('dashboard.recap.stat.cost') });
      if (snap.hasActiveTime) pills.push({ v: fmtDur(snap.activeTimeMs), k: t('dashboard.recap.stat.agentTime') });
      if (snap.messages > 0) pills.push({ v: fmtNum(snap.messages), k: t('dashboard.recap.stat.messages') });
      if (snap.sessionCount > 0) pills.push({ v: fmtNum(snap.sessionCount), k: t('dashboard.recap.stat.sessions') });
      if (pills.length < 4) pills.push({ v: fmtTok(snap.activeDayAvgTokens), k: t('dashboard.recap.stat.dailyAvg') });
      if (pills.length < 4) pills.push({ v: fmtNum(snap.activeDays), k: t('dashboard.recap.stat.activeDays') });
      pills.slice(0, 4).forEach((p, idx) => addHairlineStat(strip, p.v, p.k, 3 + idx));
      ch.appendChild(strip);
      return ch;
    }

    /** @param {any} snap @param {any} _f @param {boolean} animate */
    function buildAgentTime(snap, _f, animate) {
      const ch = el('article', 'recap-chap recap-chap-left');
      ch.dataset.chap = 'agentTime';
      const col = el('div', 'recap-editorial-col');
      col.appendChild(setStagger(el('p', 'recap-eyebrow', t('dashboard.recap.chap.agentTime')), 0));

      const hero = setStagger(el('div', 'recap-hero-num is-med is-shimmer is-slam'), 1);
      const durStr = fmtDur(snap.activeTimeMs);
      hero.dataset.drumVal = durStr;
      renderDrum(hero, durStr, animate);
      col.appendChild(hero);

      col.appendChild(setStagger(el('p', 'recap-lead', snap.agentWorkYears >= 0.5
        ? t('dashboard.recap.agentTimeSubYear', { years: fmtNum(snap.agentWorkYears, 1) })
        : t('dashboard.recap.agentTimeSubDays', { days: fmtNum(Math.max(1, snap.agentWorkDays)) })), 2));

      const grid = el('div', 'recap-hairline-grid');
      addHairlineStat(grid, `${fmtNum(snap.agentHoursPerActiveDay, 1)}h`, t('dashboard.recap.agentTimePerDay'), 3);
      addHairlineStat(grid, fmtDur(snap.avgSessionDurationMs), t('dashboard.recap.agentTimeAvgSession'), 4);
      addHairlineStat(grid, t('dashboard.recap.agentTimePerSecUnit', { tokens: fmtTok(snap.tokensPerActiveSecond) }), t('dashboard.recap.agentTimeThroughput'), 5);
      if (snap.maxConcurrentSessions >= 2) {
        addHairlineStat(grid, t('dashboard.recap.agentTimeParallelVal', { count: snap.maxConcurrentSessions }), t('dashboard.recap.agentTimeMaxParallel'), 6);
      } else if (snap.longestContinuousMs >= 60_000) {
        addHairlineStat(grid, fmtDur(snap.longestContinuousMs), t('dashboard.recap.agentTimeLongestRun'), 6);
      }
      col.appendChild(grid);

      if (snap.longestContinuousMs >= 60_000) {
        col.appendChild(setStagger(el('p', 'recap-meta-line', `${t('dashboard.recap.lanesTitle')} · ${t('dashboard.recap.agentTimeLongestRun')}: ${fmtDur(snap.longestContinuousMs)}`), 7));
      } else {
        col.appendChild(setStagger(el('p', 'recap-meta-line', t('dashboard.recap.lanesTitle')), 7));
      }
      if (snap.agentHoursPerActiveDay > 6 || snap.maxConcurrentSessions >= 2) {
        col.appendChild(setStagger(el('p', 'recap-footnote', t('dashboard.recap.agentTimeParallelFootnote')), 8));
      }
      ch.appendChild(col);
      return ch;
    }

    /** @param {any} snap @param {any} f @param {boolean} animate */
    function buildConversation(snap, f, animate) {
      const ch = el('article', 'recap-chap recap-chap-center');
      ch.dataset.chap = 'conversation';
      const convOrbs = (snap.tools || [])
        .filter((/** @type {any} */ tl) => !tl?.isOther && tl?.id)
        .slice(0, 6)
        .map((/** @type {any} */ tl) => ({ id: tl.id, asModel: false, color: tl.color }));
      if (convOrbs.length) ch.appendChild(buildIconBurstLayer(convOrbs, f, 'conversation'));

      ch.appendChild(setStagger(el('p', 'recap-eyebrow', t('dashboard.recap.convEyebrow')), 0));

      const heroRow = setStagger(el('div', 'recap-hero-line is-slam'), 1);
      const hero = el('div', 'recap-hero-num is-shimmer');
      const msgStr = fmtNum(snap.messages);
      hero.dataset.drumVal = msgStr;
      renderDrum(hero, msgStr, animate);
      heroRow.append(hero, el('span', 'recap-hero-unit', t('dashboard.recap.convUnit')));
      ch.appendChild(heroRow);

      ch.appendChild(setStagger(el('p', 'recap-lead', t('dashboard.recap.convSub', {
        perDay: fmtNum(snap.messagesPerActiveDay, 1),
        sessions: fmtNum(Math.max(1, snap.sessionCount))
      })), 2));

      const strip = el('div', 'recap-plaque-strip');
      addHairlineStat(strip, fmtTok(snap.tokensPerMessage), t('dashboard.recap.convPerTurn'), 3);
      if (snap.hasActiveTime && snap.secondsPerTurn > 0) {
        addHairlineStat(strip, `${fmtNum(snap.secondsPerTurn, 1)}s`, t('dashboard.recap.convSecPerTurn'), 4);
      }
      if (snap.turnDepthGrowth >= 1.25) {
        addHairlineStat(strip, t('dashboard.recap.convDepthMultiplier', { ratio: fmtNum(snap.turnDepthGrowth, 1) }), t('dashboard.recap.convDepthGrowth'), 5);
      }
      if (snap.reasoningTokens > 0) {
        addHairlineStat(strip, fmtTok(snap.reasoningTokens), t('dashboard.recap.convReasoning'), 6);
      }
      ch.appendChild(strip);

      const scale = pickMatrixScale(Math.max(1, snap.messages || 1));
      const dots = clamp(Math.round(Math.max(1, snap.messages) / scale), 48, 220);
      ch.appendChild(setStagger(el('p', 'recap-footnote is-center', `${t('dashboard.recap.matrixTitle')} · ${t('dashboard.recap.matrixLegend', { scale: fmtNum(scale) })} · ${t('dashboard.recap.matrixCount', { dots: fmtNum(dots) })}`), 7));
      return ch;
    }

    /** @param {any} snap */
    function buildRhythm(snap) {
      const ch = el('article', 'recap-chap recap-chap-left');
      ch.dataset.chap = 'rhythm';
      const col = el('div', 'recap-editorial-col');
      col.appendChild(setStagger(el('p', 'recap-eyebrow', t('dashboard.recap.chap.rhythm')), 0));
      col.appendChild(setStagger(el('h2', 'recap-title-lg', t('dashboard.recap.rhythmStreakHero', { days: fmtNum(snap.longestStreak) })), 1));
      col.appendChild(setStagger(el('p', 'recap-lead', t('dashboard.recap.rhythmSub', {
        perWeek: fmtNum(snap.daysPerWeek, 1),
        month: snap.busiestMonth ? localizedMonthName(snap.busiestMonth.month, st.locale, 'short') : '—'
      })), 2));

      // Bare luminous 7-day vertical equalizer pillars (zero boxes!)
      const wdGrid = setStagger(el('div', 'recap-wd-eq recap-izone'), 3);
      wdGrid.setAttribute('role', 'group');
      for (const wd of snap.weekdays) {
        const wb = el('button', `recap-wd-btn${wd.row === st.activeWd ? ' is-act' : ''}`);
        wb.type = 'button';
        wb.dataset.wd = String(wd.row);
        wb.setAttribute('aria-pressed', String(wd.row === st.activeWd));
        const colWrap = el('span', 'recap-wd-col');
        const bar = el('span', 'recap-wd-bar');
        bar.style.height = `${Math.max(14, wd.pctH)}%`;
        colWrap.appendChild(bar);
        wb.append(colWrap, el('span', 'recap-wd-lbl', WD_CODES[wd.row]));
        wb.onpointerenter = () => { st.activeWd = wd.row; st.hovInteract = true; syncWeekdaysUi(); };
        wb.onpointerleave = () => { st.hovInteract = false; };
        wb.onclick = () => { st.activeWd = wd.row; syncWeekdaysUi(); };
        wdGrid.appendChild(wb);
      }
      const wdNote = setStagger(el('div', 'recap-st-label'), 4);
      wdNote.dataset.role = 'wdNote';
      col.append(wdGrid, wdNote);

      const splitBar = setStagger(el('div', 'recap-split-bar'), 5);
      const wdBar = el('div', 'recap-split-wd');
      wdBar.style.width = `${snap.weekdaySharePct}%`;
      const weBar = el('div', 'recap-split-we');
      weBar.style.width = `${snap.weekendSharePct}%`;
      splitBar.append(wdBar, weBar);
      col.appendChild(splitBar);

      col.appendChild(setStagger(el('p', 'recap-meta-line', t('dashboard.recap.rhythmWeekdaySplit', {
        weekday: snap.weekdaySharePct,
        weekend: snap.weekendSharePct
      })), 5));
      col.appendChild(setStagger(el('p', 'recap-meta-line', t('dashboard.recap.rhythmTopVsQuiet', {
        topDay: localizedWeekdayName(snap.topWeekday, st.locale),
        ratio: fmtNum(snap.topVsQuietRatio, 1),
        quietDay: localizedWeekdayName(snap.quietWeekday, st.locale)
      })), 6));

      const notes = [];
      if (snap.daysToHalf > 0) notes.push(t('dashboard.recap.rhythmDaysToHalf', { days: snap.daysToHalf }));
      if (snap.longestBreakDays > 0) notes.push(t('dashboard.recap.rhythmLongestBreak', { days: snap.longestBreakDays }));
      if (notes.length) col.appendChild(setStagger(el('p', 'recap-mono-note', notes.join('  ·  ')), 7));
      ch.appendChild(col);
      queueMicrotask(syncWeekdaysUi);
      return ch;
    }

    /** @param {any} snap @param {any} f */
    function buildJourney(snap, f) {
      const ch = el('article', 'recap-chap recap-chap-wide');
      ch.dataset.chap = 'journey';
      const j = snap.journey;
      const topRow = el('div', 'recap-journey-head');
      const titleCol = el('div', 'recap-col');
      titleCol.appendChild(setStagger(el('p', 'recap-eyebrow', t('dashboard.recap.chap.journey')), 0));
      titleCol.appendChild(setStagger(el('h2', 'recap-title-lg', t('dashboard.recap.journeyOrigin', {
        date: j?.startDate ? shortMonthDay(j.startDate, st.locale) : '—',
        tool: j?.firstToolLabel || snap.tools[0]?.label || t('dashboard.recap.otherTools')
      })), 1));
      titleCol.appendChild(setStagger(el('p', 'recap-lead', t('dashboard.recap.journeySub', {
        tools: Math.max(1, snap.activeClientCount),
        multiDays: fmtNum(snap.multiToolDays)
      })), 2));

      let trajText = t('dashboard.recap.trajectory.steady');
      if (snap.trajectoryKind === 'accel') trajText = t('dashboard.recap.trajectory.accel', { ratio: fmtNum(snap.accelerationRatio, 1) });
      else if (snap.trajectoryKind === 'decel') trajText = t('dashboard.recap.trajectory.decel');
      topRow.append(titleCol, setStagger(el('span', 'recap-traj-tag', trajText), 2));
      ch.appendChild(topRow);

      // Borderless Luminous Timeline Beam with Real Flying Brand Icon Orbs!
      const timeline = j?.toolTimeline || [];
      const syncJourneyNodes = () => {
        ch.querySelectorAll('.recap-jorb-btn').forEach((/** @type {any} */ node) => {
          const isSpot = Boolean(st.journeyToolId) && node.dataset.cid === st.journeyToolId;
          const isDim = Boolean(st.journeyToolId) && node.dataset.cid !== st.journeyToolId;
          node.classList.toggle('is-spot', isSpot);
          node.classList.toggle('is-dim', isDim);
        });
      };

      if (timeline.length > 0) {
        const beam = el('div', 'recap-icon-beam recap-izone');
        timeline.slice(0, 6).forEach((/** @type {any} */ node, /** @type {number} */ idx) => {
          const btn = setStagger(el('button', `recap-jorb-btn${node.isOrigin ? ' is-origin' : ''}`), 2 + idx);
          btn.type = 'button';
          btn.dataset.cid = node.id;
          const orb = createBrandOrb(node.id, false, node.color, f, 'is-md', 2 + idx);
          const nameEl = el('span', 'recap-jorb-name', node.label);
          const metaEl = el('span', 'recap-jorb-meta', `${t('dashboard.recap.journeyDebutMonth', { month: shortMonthDay(node.firstDate, st.locale) })} · ${node.pct}%`);
          btn.append(orb, nameEl, metaEl);
          btn.onpointerenter = () => { st.journeyToolId = node.id; st.hovInteract = true; syncJourneyNodes(); };
          btn.onpointerleave = () => { st.journeyToolId = st.journeyLockId; st.hovInteract = false; syncJourneyNodes(); };
          btn.onclick = () => { st.journeyLockId = st.journeyLockId === node.id ? '' : node.id; st.journeyToolId = st.journeyLockId; syncJourneyNodes(); };
          beam.appendChild(btn);
        });
        ch.appendChild(beam);
      }

      if (snap.monthlyRiver?.hasRiver) {
        const rWrap = setStagger(el('div', 'recap-river-open'), 6);
        const headLine = el('div', 'recap-river-head');
        const readEl = el('span', 'recap-mono-note');
        readEl.dataset.role = 'riverReadout';
        headLine.append(el('span', 'recap-mono-note', t('dashboard.recap.riverTitle')), readEl);
        const cv = el('canvas', 'recap-river-cv recap-izone');
        cv.dataset.role = 'riverCv';
        const pickMonth = (/** @type {PointerEvent} */ e) => {
          const r = cv.getBoundingClientRect();
          const nM = snap.monthlyRiver.months.length;
          const nx = clamp((e.clientX - r.left - 12) / Math.max(1, r.width - 24), 0, 1);
          st.riverIdx = clamp(Math.round(nx * (nM - 1)), 0, nM - 1);
          st.hovInteract = true;
          const row = snap.monthlyRiver.months[st.riverIdx];
          if (readEl && row) {
            const topShare = snap.monthlyRiver.tools.map((/** @type {any} */ tl, /** @type {number} */ i) => `${tl.label} ${row.shares[i] || 0}%`).join(' · ');
            readEl.textContent = `${localizedMonthName(row.month, st.locale, 'short')} · ${fmtTok(row.tokens)} · ${topShare}`;
          }
        };
        cv.onpointermove = pickMonth;
        cv.onpointerdown = pickMonth;
        cv.onpointerleave = () => { st.riverIdx = -1; st.hovInteract = false; readEl.textContent = ''; };
        rWrap.append(headLine, cv);
        ch.appendChild(rWrap);
      } else if (snap.phases.length >= 2) {
        const erasBox = setStagger(el('div', 'recap-eras recap-izone'), 6);
        for (const ph of snap.phases) {
          const eb = el('button', 'recap-era-btn');
          eb.type = 'button';
          eb.dataset.era = String(ph.index);
          const m0 = ph.startDate ? MONTH_EN[Number(ph.startDate.slice(5, 7)) - 1] : '';
          eb.append(createInlineBrandMark(ph.topClient || '', false, ph.color, f), el('span', 'recap-era-title', `${m0 ? `${m0} · ` : ''}${ph.topClientLabel || fmtTok(ph.tokens)}`));
          eb.onpointerenter = () => { st.activeEra = ph.index; st.hovInteract = true; syncErasUi(); };
          eb.onpointerleave = () => { st.activeEra = st.lockEra; st.hovInteract = false; syncErasUi(); };
          eb.onclick = () => { st.lockEra = st.lockEra === ph.index ? -1 : ph.index; st.activeEra = st.lockEra; syncErasUi(); };
          erasBox.appendChild(eb);
        }
        const resetBtn = el('button', 'recap-era-btn', t('dashboard.recap.erasAll'));
        resetBtn.type = 'button';
        resetBtn.dataset.era = '-1';
        resetBtn.onclick = () => { st.lockEra = -1; st.activeEra = -1; syncErasUi(); };
        erasBox.appendChild(resetBtn);
        ch.appendChild(erasBox);
      }
      return ch;
    }

    /** @param {any} snap @param {any} f */
    function buildModels(snap, f) {
      const ch = el('article', 'recap-chap recap-chap-split recap-chap-models');
      ch.dataset.chap = 'models';

      // Explosive galaxy of ALL models used by the user (up to 14 flying real vendor orbs + model tags!)
      const showcase = Array.isArray(snap.modelShowcase) && snap.modelShowcase.length
        ? snap.modelShowcase
        : (snap.models || []);
      const burstModels = showcase.slice(1, 15).map((/** @type {any} */ m) => {
        const v = resolveModelVendor(m.id);
        return {
          id: v || m.id,
          asModel: true,
          color: vendorColorForId(v || 'claude'),
          label: m.label
        };
      });
      if (burstModels.length) ch.appendChild(buildIconBurstLayer(burstModels, f, 'models'));

      const left = el('div', 'recap-col recap-models-crown');
      const countHero = setStagger(el('div', 'recap-model-count-line is-slam'), 0);
      const countNum = el('span', 'recap-model-count-num');
      const cntStr = fmtNum(snap.modelCount);
      countNum.dataset.drumVal = cntStr;
      renderDrum(countNum, cntStr, false);
      countHero.append(countNum, el('span', 'recap-eyebrow', t('dashboard.recap.modelsEyebrow', { count: fmtNum(snap.modelCount) })));
      left.appendChild(countHero);

      const topM = snap.topModel || snap.models?.[0];
      if (topM) {
        const vendor = resolveModelVendor(topM.id);
        const col = vendorColorForId(vendor || 'claude');
        const crownRow = setStagger(el('div', 'recap-crown-row is-slam'), 1);
        const orbWrap = el('div', 'recap-crown-orb-wrap');
        orbWrap.append(
          el('span', 'recap-orbit-ring'),
          el('span', 'recap-orbit-ring is-inner'),
          createBrandOrb(vendor || topM.id, true, col, f, 'is-crown', 1)
        );
        const pctEl = el('div', 'recap-hero-num is-med is-shimmer');
        const pctStr = `${topM.pct}%`;
        pctEl.dataset.drumVal = pctStr;
        renderDrum(pctEl, pctStr, false);
        crownRow.append(orbWrap, pctEl);
        left.appendChild(crownRow);
        left.appendChild(setStagger(el('p', 'recap-lead', t('dashboard.recap.modelsHeroSub', { topModel: topM.label, pct: topM.pct })), 2));
      }
      if (snap.modelShift) {
        left.appendChild(setStagger(el('p', 'recap-meta-line', t('dashboard.recap.modelsShiftNote', {
          early: snap.modelShift.fromLabel,
          late: snap.modelShift.toLabel
        })), 3));
      }
      if (snap.costVolumeSplit) {
        left.appendChild(setStagger(el('p', 'recap-meta-line', t('dashboard.recap.modelsSpendSplit', {
          vol: snap.costVolumeSplit.volLabel,
          cost: snap.costVolumeSplit.costLabel
        })), 4));
      }

      // Borderless luminous hairline model leaderboard with real vendor SVG icons!
      const right = el('div', 'recap-laser-list');
      const list = (snap.models || []).slice(0, 6);
      const maxPct = Math.max(1, ...list.map((/** @type {any} */ m) => m.pct || 0));
      list.forEach((/** @type {any} */ m, /** @type {number} */ idx) => {
        const vendor = resolveModelVendor(m.id);
        const col = visibleVendorColor(vendorColorForId(vendor || 'claude'), f);
        const row = setStagger(el('div', `recap-laser-row${idx === 0 ? ' is-top' : ''}`), 1 + idx);
        row.style.setProperty('--vc', col);
        const head = el('div', 'recap-laser-head');
        const nameGrp = el('span', 'recap-laser-name-grp');
        nameGrp.append(createInlineBrandMark(vendor || m.id, true, col, f), el('span', 'recap-laser-name', m.label));
        const rightMeta = m.cost > 0
          ? `${fmtTok(m.tokens)} · ${fmtCost(m.cost, 0)}`
          : `${fmtTok(m.tokens)} · ${m.pct}%`;
        head.append(nameGrp, el('span', 'recap-laser-val', rightMeta));
        const beam = el('div', 'recap-laser-beam');
        const fill = el('div', 'recap-laser-fill');
        fill.style.width = `${Math.max(4, Math.round((m.pct / maxPct) * 100))}%`;
        beam.appendChild(fill);
        row.append(head, beam);
        right.appendChild(row);
      });
      ch.append(left, right);
      return ch;
    }
    /** @param {any} snap */
    function buildClock(snap) {
      const ch = el('article', 'recap-chap recap-chap-split');
      ch.dataset.chap = 'clock';

      const dialWrap = setStagger(el('div', 'recap-dial-wrap recap-izone'), 1);
      const dialCv = el('canvas', 'recap-dial-cv');
      dialCv.dataset.role = 'dialCv';
      const scrubDial = (/** @type {PointerEvent} */ e) => {
        const r = dialCv.getBoundingClientRect();
        const cx = r.left + r.width * 0.5;
        const cy = r.top + r.height * 0.5;
        let deg = (Math.atan2(e.clientY - cy, e.clientX - cx) * 180) / Math.PI + 90;
        if (deg < 0) deg += 360;
        st.dialHour = Math.floor((deg + 7.5) / 15) % 24;
        st.hovInteract = true;
      };
      dialCv.onpointermove = scrubDial;
      dialCv.onpointerdown = scrubDial;
      dialCv.onpointerleave = () => { st.dialHour = -1; st.hovInteract = false; };
      dialWrap.appendChild(dialCv);

      const right = el('div', 'recap-col');
      right.appendChild(setStagger(el('p', 'recap-eyebrow', t('dashboard.recap.chap.clock')), 0));
      /** @type {Record<string, string>} */
      const chronoMap = {
        nightOwl: 'dashboard.recap.chronotype.nightOwl',
        earlyBird: 'dashboard.recap.chronotype.earlyBird',
        afternoon: 'dashboard.recap.chronotype.afternoon',
        evening: 'dashboard.recap.chronotype.evening'
      };
      right.appendChild(setStagger(el('h2', 'recap-title-lg', t(chronoMap[snap.chronotype] || chronoMap.evening)), 1));
      right.appendChild(setStagger(el('p', 'recap-lead', t('dashboard.recap.clockPeakHeadline', {
        hour: formatHour24(snap.peakHour),
        pct: snap.hours?.[snap.peakHour]?.pct || 0
      })), 2));

      const quads = el('div', 'recap-hairline-grid');
      addHairlineStat(quads, `${snap.morningSharePct}%`, t('dashboard.recap.quad.morning'), 3);
      addHairlineStat(quads, `${snap.afternoonSharePct}%`, t('dashboard.recap.quad.afternoon'), 4);
      addHairlineStat(quads, `${snap.eveningSharePct}%`, t('dashboard.recap.quad.evening'), 5);
      addHairlineStat(quads, `${snap.nightSharePct}%`, t('dashboard.recap.quad.night'), 6);
      right.appendChild(quads);

      if (snap.nightVsMorningRatio >= 1.5) {
        right.appendChild(setStagger(el('p', 'recap-meta-line', t('dashboard.recap.clockRatioNote', { ratio: fmtNum(snap.nightVsMorningRatio, 1) })), 7));
      }
      if (snap.latestNightSession) {
        right.appendChild(setStagger(el('p', 'recap-mono-note is-accent', t('dashboard.recap.clockLatestNight', {
          time: snap.latestNightSession.timeText,
          date: shortMonthDay(snap.latestNightSession.date, st.locale)
        })), 8));
      }
      ch.append(dialWrap, right);
      return ch;
    }

    /** @param {any} snap @param {any} f @param {boolean} animate */
    function buildBossFight(snap, f, animate) {
      const ch = el('article', 'recap-chap recap-chap-left');
      ch.dataset.chap = 'bossFight';
      // Borderless editorial dossier anchored by a single glowing vertical accent rule!
      const col = el('div', 'recap-dossier');
      col.appendChild(setStagger(el('p', 'recap-eyebrow', t('dashboard.recap.bossEyebrow')), 0));
      if (snap.peak) {
        col.appendChild(setStagger(el('div', 'recap-case-date', shortMonthDay(snap.peak.date, st.locale)), 1));
        const hero = setStagger(el('div', 'recap-hero-num is-med is-shimmer is-slam'), 2);
        const pkStr = fmtTok(snap.peak.tokens);
        hero.dataset.drumVal = pkStr;
        renderDrum(hero, pkStr, animate);
        col.appendChild(hero);
      }

      const grid = el('div', 'recap-hairline-grid is-three');
      if (snap.peakVsMedianRatio > 0) {
        addHairlineStat(grid, t('dashboard.recap.bossRatioVal', { ratio: fmtNum(snap.peakVsMedianRatio, 1) }), t('dashboard.recap.bossRatio'), 3);
      }
      if (snap.peakSharePct > 0) {
        addHairlineStat(grid, `${fmtNum(snap.peakSharePct, 1)}%`, t('dashboard.recap.bossShare'), 4);
      }
      if (snap.busiestMonth) {
        addHairlineStat(grid, localizedMonthName(snap.busiestMonth.month, st.locale, 'short'), t('dashboard.recap.bossMonth'), 5);
      }
      col.appendChild(grid);

      if (snap.bossThread) {
        const thread = setStagger(el('div', 'recap-boss-thread'), 6);
        const topModelVendor = resolveModelVendor(snap.bossThread.modelLabel || '');
        const orbId = topModelVendor || snap.peak?.client || snap.tools?.[0]?.id || 'claude';
        const orbCol = vendorColorForId(orbId);
        const row = el('div', 'recap-boss-row');
        const info = el('div', 'recap-col');
        info.append(
          el('div', 'recap-mono-note', t('dashboard.recap.bossThreadLabel')),
          el('div', 'recap-boss-tok', fmtTok(snap.bossThread.tokens)),
          el('div', 'recap-boss-meta', t('dashboard.recap.bossThreadMeta', {
            client: snap.bossThread.clientLabel || snap.tools[0]?.label || '',
            model: snap.bossThread.modelLabel || snap.topModel?.label || '',
            date: snap.bossThread.date ? shortMonthDay(snap.bossThread.date, st.locale) : '—'
          }))
        );
        row.append(createBrandOrb(orbId, Boolean(topModelVendor), orbCol, f, 'is-sm', 6), info);
        thread.appendChild(row);
        col.appendChild(thread);
      }
      ch.appendChild(col);
      return ch;
    }

    /** @param {any} snap */
    function buildEngineRoom(snap) {
      const ch = el('article', 'recap-chap recap-chap-split');
      ch.dataset.chap = 'engineRoom';
      const left = el('div', 'recap-col');
      left.appendChild(setStagger(el('p', 'recap-eyebrow', t('dashboard.recap.engineEyebrow')), 0));

      if (snap.readToWriteRatio > 0) {
        left.appendChild(setStagger(el('h2', 'recap-title-lg', t('dashboard.recap.engineReadWrite', { ratio: fmtNum(snap.readToWriteRatio, 1) })), 1));
      } else {
        left.appendChild(setStagger(el('h2', 'recap-title-lg', fmtTok(snap.totalTokens)), 1));
      }
      if (snap.hasCache) {
        left.appendChild(setStagger(el('p', 'recap-lead', t('dashboard.recap.engineCacheReuse', {
          pct: snap.cacheHitPct,
          factor: fmtNum(snap.cacheReuseFactor, 1)
        })), 2));
      }

      if (snap.hasAnatomy && snap.anatomySegments?.length) {
        const bar = setStagger(el('div', 'recap-anat-bar'), 3);
        const leg = setStagger(el('div', 'recap-anat-leg'), 4);
        /** @type {Record<string, string>} */
        const segMap = {
          cacheRead: 'dashboard.recap.seg.cacheRead',
          freshInput: 'dashboard.recap.seg.freshInput',
          cacheWrite: 'dashboard.recap.seg.cacheWrite',
          output: 'dashboard.recap.seg.output'
        };
        snap.anatomySegments.forEach((/** @type {any} */ seg) => {
          const slice = el('div', `recap-anat-seg is-seg-${seg.key}`);
          slice.style.width = `${Math.max(2, seg.pct)}%`;
          bar.appendChild(slice);

          const item = el('span', 'recap-anat-item');
          item.append(el('i', `recap-anat-dot is-seg-${seg.key}`), document.createTextNode(`${t(segMap[seg.key] || segMap.freshInput)} ${seg.pct}%`));
          leg.appendChild(item);
        });
        left.append(bar, leg);
      }

      // Pure Swiss Archival Ledger (top/bottom 1px hairline rules only, ZERO box!)
      const ledger = setStagger(el('div', 'recap-swiss-ledger'), 3);
      ledger.appendChild(el('div', 'recap-ledger-head', t('dashboard.recap.receipt.header')));
      /** @param {string} k @param {string} v @param {boolean} [strong] */
      const addLine = (k, v, strong = false) => {
        const row = el('div', `recap-ledger-row${strong ? ' is-strong' : ''}`);
        row.append(el('span', 'recap-ledger-k', k), el('span', 'recap-ledger-dots'), el('span', 'recap-ledger-v', v));
        ledger.appendChild(row);
      };
      if (snap.hasCost) {
        addLine(t('dashboard.recap.receipt.totalValue'), fmtCost(snap.totalCost, snap.unpricedTokens), true);
        if (snap.costPerActiveDay > 0) addLine(t('dashboard.recap.receipt.costPerDay'), fmtCost(snap.costPerActiveDay, 0));
        if (snap.costPerAgentHour > 0) addLine(t('dashboard.recap.receipt.costPerHour'), fmtCost(snap.costPerAgentHour, 0));
      }
      if (snap.freshInputTokens > 0) addLine(t('dashboard.recap.receipt.freshInput'), fmtTok(snap.freshInputTokens));
      if (snap.cacheReadTokens > 0) addLine(t('dashboard.recap.receipt.cacheRead'), fmtTok(snap.cacheReadTokens));
      if (snap.outputTokens > 0) addLine(t('dashboard.recap.receipt.output'), fmtTok(snap.outputTokens));
      if (snap.reasoningTokens > 0) addLine(t('dashboard.recap.receipt.reasoning'), fmtTok(snap.reasoningTokens));
      if (snap.hasCache) addLine(t('dashboard.recap.receipt.cacheReuse'), `${snap.cacheHitPct}% (${fmtNum(snap.cacheReuseFactor, 1)}×)`);
      if (snap.readToWriteRatio > 0) addLine(t('dashboard.recap.receipt.readWrite'), `${fmtNum(snap.readToWriteRatio, 1)} : 1`);

      ch.append(left, ledger);
      return ch;
    }

    /** @param {any} snap */
    function buildTerritory(snap) {
      const ch = el('article', 'recap-chap recap-chap-wide');
      ch.dataset.chap = 'territory';
      ch.appendChild(setStagger(el('p', 'recap-eyebrow', t('dashboard.recap.chap.territory')), 0));

      const grid = el('div', 'recap-terr-split');
      if (snap.hasProjects && snap.projects?.length) {
        const projCol = el('div', 'recap-col');
        projCol.appendChild(setStagger(el('div', 'recap-mono-note', t('dashboard.recap.territoryProjTitle', { count: snap.projectCount })), 1));
        const list = el('div', 'recap-laser-list');
        const maxPct = Math.max(1, ...snap.projects.slice(0, 6).map((/** @type {any} */ p) => p.pct || 0));
        snap.projects.slice(0, 6).forEach((/** @type {any} */ p, /** @type {number} */ idx) => {
          const row = setStagger(el('div', `recap-laser-row${idx === 0 ? ' is-top' : ''}`), 2 + idx);
          const head = el('div', 'recap-laser-head');
          head.append(el('span', 'recap-laser-name', projectDisplayName(p, idx)), el('span', 'recap-laser-val', `${fmtTok(p.tokens)} · ${p.pct}%`));
          const beam = el('div', 'recap-laser-beam');
          const fill = el('div', 'recap-laser-fill');
          fill.style.width = `${Math.max(5, Math.round((p.pct / maxPct) * 100))}%`;
          beam.appendChild(fill);
          row.append(head, beam);
          list.appendChild(row);
        });
        projCol.appendChild(list);
        if (snap.topProject) {
          projCol.appendChild(setStagger(el('p', 'recap-meta-line', t('dashboard.recap.territoryProjConcentration', { pct: snap.topProject.pct })), 7));
        }
        grid.appendChild(projCol);
      }

      const fleetCol = el('div', 'recap-col');
      if (snap.deviceCount > 1 && snap.deviceShares?.length) {
        fleetCol.appendChild(setStagger(el('div', 'recap-mono-note', t('dashboard.recap.territoryFleetTitle', { count: snap.deviceCount })), 1));
        const fList = el('div', 'recap-laser-list');
        snap.deviceShares.forEach((/** @type {any} */ d, /** @type {number} */ idx) => {
          const row = setStagger(el('div', `recap-laser-row${idx === 0 ? ' is-top' : ''}`), 2 + idx);
          const head = el('div', 'recap-laser-head');
          head.append(el('span', 'recap-laser-name', deviceDisplayName(d, idx)), el('span', 'recap-laser-val', `${fmtTok(d.tokens)} · ${d.pct}%`));
          const beam = el('div', 'recap-laser-beam');
          const fill = el('div', 'recap-laser-fill');
          fill.style.width = `${Math.max(5, d.pct)}%`;
          beam.appendChild(fill);
          row.append(head, beam);
          fList.appendChild(row);
        });
        fleetCol.append(fList, setStagger(el('p', 'recap-meta-line', t('dashboard.recap.territoryFleetSub', { count: snap.deviceCount })), 6));
      } else {
        fleetCol.appendChild(setStagger(el('p', 'recap-lead', t('dashboard.recap.territorySingleMachine', { count: Math.max(1, snap.projectCount) })), 2));
        if (snap.topProject) {
          const single = el('div', 'recap-hairline-grid');
          addHairlineStat(single, projectDisplayName(snap.topProject, 0), `${fmtTok(snap.topProject.tokens)} (${snap.topProject.pct}%)`, 3);
          fleetCol.appendChild(single);
        }
      }
      grid.appendChild(fleetCol);
      ch.appendChild(grid);
      return ch;
    }

    /** @param {any} snap @param {any} f @param {boolean} animate */
    function buildFinaleDom(snap, f, animate) {
      const content = buildFinaleContent(snap);
      const ch = el('article', 'recap-chap recap-finale');
      ch.dataset.chap = 'finale';
      ch.dataset.ratio = st.ratio;

      const cardCol = el('div', 'recap-finale-col');
      cardCol.appendChild(setStagger(el('p', 'recap-eyebrow', content.archetypeTitle), 0));

      const heroLine = setStagger(el('div', 'recap-hero-line is-slam'), 1);
      const heroNum = el('div', 'recap-hero-num is-finale is-shimmer');
      heroNum.dataset.drumVal = content.heroValue;
      renderDrum(heroNum, content.heroValue, animate);
      heroLine.append(heroNum, el('span', 'recap-hero-unit', content.heroUnit));
      cardCol.appendChild(heroLine);

      cardCol.appendChild(setStagger(el('p', 'recap-lead is-finale', content.archetypeSummary), 2));

      // Floating Real Brand Icon Constellation (clickable to spotlight in 3D Skyline!)
      const iconTools = content.tools.filter((/** @type {any} */ tl) => !tl.isOther).slice(0, 5);
      if (iconTools.length) {
        const iconRow = setStagger(el('div', 'recap-finale-icons recap-izone'), 3);
        iconTools.forEach((/** @type {any} */ tl, /** @type {number} */ idx) => {
          const btn = el('button', 'recap-finale-orb-btn');
          btn.type = 'button';
          btn.setAttribute('aria-label', `${tl.displayLabel} ${tl.pct}%`);
          btn.appendChild(createBrandOrb(tl.id, false, tl.color, f, 'is-sm', 3 + idx));
          btn.onpointerenter = () => { st.spotTool = tl.id; st.hovInteract = true; };
          btn.onpointerleave = () => { st.spotTool = st.lockSpot; st.hovInteract = false; };
          btn.onclick = () => { st.lockSpot = st.lockSpot === tl.id ? '' : tl.id; st.spotTool = st.lockSpot; };
          iconRow.appendChild(btn);
        });
        cardCol.appendChild(iconRow);
      }

      // Borderless Swiss Hairline Plaque (ZERO cards!)
      const grid = el('div', 'recap-finale-grid');
      content.tiles.forEach((/** @type {any} */ tile, /** @type {number} */ idx) => {
        addHairlineStat(grid, tile.value, tile.label, 3 + idx);
      });
      cardCol.appendChild(grid);

      if (content.highlightText) {
        cardCol.appendChild(setStagger(el('div', 'recap-finale-hl', `★  ${content.highlightText}`), 6));
      }
      if (content.stamps.length) {
        const row = setStagger(el('div', 'recap-stamps'), 7);
        content.stamps.forEach((/** @type {any} */ stItem) => {
          row.appendChild(el('span', `recap-stamp${stItem.acc ? ' is-accent' : ''}`, stItem.label));
        });
        cardCol.appendChild(row);
      }

      const foot = el('div', 'recap-finale-foot');
      const sBar = el('div', 'recap-tool-bar');
      const sLeg = el('div', 'recap-tool-leg');
      content.tools.forEach((/** @type {any} */ tl) => {
        const color = visibleVendorColor(tl.color, f);
        const seg = el('div', 'recap-tool-seg');
        seg.style.width = `${tl.pct}%`;
        seg.style.backgroundColor = color;
        sBar.appendChild(seg);

        const item = el('span', 'recap-tool-leg-item');
        item.append(createInlineBrandMark(tl.isOther ? '' : tl.id, false, color, f), document.createTextNode(`${tl.displayLabel} ${tl.pct}%`));
        sLeg.appendChild(item);
      });
      if (content.territoryNote) sLeg.appendChild(el('span', 'recap-terr-note', content.territoryNote));
      foot.append(sBar, sLeg);

      ch.append(cardCol, foot);
      return ch;
    }

    /** @param {string} id @param {any} snap @param {any} f @param {boolean} animate */
    function buildChapter(id, snap, f, animate) {
      /** @type {Record<string, () => HTMLElement>} */
      const builders = {
        prologue: () => buildPrologue(snap, f, animate),
        agentTime: () => buildAgentTime(snap, f, animate),
        conversation: () => buildConversation(snap, f, animate),
        rhythm: () => buildRhythm(snap),
        journey: () => buildJourney(snap, f),
        models: () => buildModels(snap, f),
        clock: () => buildClock(snap),
        bossFight: () => buildBossFight(snap, f, animate),
        engineRoom: () => buildEngineRoom(snap),
        territory: () => buildTerritory(snap),
        finale: () => buildFinaleDom(snap, f, animate)
      };
      const fn = builders[id];
      return fn ? fn() : null;
    }

    return {
      buildFinaleContent,
      buildChapter
    };
  }

  return {
    createRecapChapterBuilder
  };
});
