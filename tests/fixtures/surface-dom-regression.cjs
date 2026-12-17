/* global state, surface, render, ringNumberAnimations, appendLiveRate, t, document, getComputedStyle, requestAnimationFrame, MouseEvent, PointerEvent, MutationObserver */
'use strict';
(async () => {
  const assert = (ok, message) => { if (!ok) throw new Error(message); };
  const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  if (surface === 'rail') {
    const cell = document.querySelector('.edge-dock-cell'); cell.tabIndex = 0; cell.focus();
    for (let i = 0; i < 2; i++) {
      state.payload.cells[0].totalTokens = 200 + i;
      render(state.payload); await settle();
      assert(document.querySelector('.edge-dock-cell') === cell, 'rail cell identity');
      assert(document.activeElement === cell, 'rail cell focus survives pushes');
    }
    const host = document.createElement('div'); document.body.append(host);
    const readout = document.createElement('span'); readout.dataset.key = 'counter'; readout.textContent = '100';
    const outlet = document.createElement('input'); outlet.value = 'draft';
    const dom = window.TokenMonitorDomReconcile.create({ nodesFor: node => node === readout ? [outlet] : [] });
    dom.reconcileChildren(host, [readout]); outlet.focus();
    for (const mode of ['count', 'roll']) {
      const from = Number(readout.textContent), to = from + 100;
      const animation = window.TokenMonitorTokenNumberAnimation;
      const done = mode === 'count' ? animation.beginCount(readout, from, to, String) : animation.beginRoll(readout, String(from), String(to), true);
      done();
      for (let push = 0; push < 2; push++) {
        const next = document.createElement('span'); next.dataset.key = 'counter'; next.textContent = String(to);
        dom.reconcileChildren(host, [next]);
        assert(readout.textContent === String(to), `${mode} settled text stays exact across unchanged pushes`);
        assert(host.firstChild === readout && outlet.value === 'draft' && document.activeElement === outlet, 'animation replacement keeps the readout and genuine plugin sibling');
      }
    }
    host.remove();

    const original = state.payload;
    const ratePush = (rate, reduceMotion = 'off', platform = 'darwin') => {
      render({ ...original, platform, appearance: { ...original.appearance, reduceMotion, tokenNumberAnimation: 'roll', compactTokenUnits: 'western' },
        cells: [{ kind: 'stat', id: 'speed', metric: 'liveRate', rate }] });
      return document.querySelector('[data-metric="liveRate"] .edge-dock-stat-value');
    };
    const before = ratePush(125);
    const slot = before.querySelector('.rail-digit');
    const after = ratePush(154);
    assert(slot && slot === after.querySelector('.rail-digit'), 'macOS reuses the rate digits');
    assert(after.textContent === '154' && after.parentElement.getAttribute('aria-label').includes('154'), 'the accessible rate updates immediately');
    assert(after.getAnimations({ subtree: true }).length > 0, 'the rate still rolls');
    for (const n of [98, 9, 1201, 333, 666]) {
      ratePush(n);
      const settled = ratePush(n);
      assert(settled.textContent === settled.dataset.rollText, 'unit and width changes never leave a stale digit');
    }
    assert(!ratePush(123, 'on').querySelector('.rail-digit'), 'reduced motion keeps plain text');
    assert(!ratePush(123, 'off', 'win32').querySelector('.rail-digit'), 'Windows keeps its existing renderer');
    render(original);
    const record = { provider: 'codex', accountKey: 'ring-loop', status: 'ok', windows: [{ kind: 'session', remainingPercent: 5, resetsAt: '2026-01-01T00:00:00Z' }] };
    const indicatorSessions = [];
    const payload = { ...state.payload, appearance: { ...state.payload.appearance, reduceMotion: 'off' } };
    const push = () => {
      payload.cells = window.TokenMonitorEdgeDockPresentation.buildEdgeDockCells({ limits: { providers: [record] } }, { items: [{ type: 'limit', provider: 'codex' }] });
      payload.cells[0].sessions = indicatorSessions;
      render(payload);
    };
    push(); await settle();
    record.windows[0].remainingPercent = 100; record.windows[0].resetsAt = '2026-01-02T00:00:00Z'; push(); await settle();
    const value = document.querySelector('.edge-dock-value');
    assert(ringNumberAnimations.has(value), 'actual rail reset starts a percentage loop');
    const ring = document.querySelector('.edge-dock-ring');
    assert(ring.querySelectorAll('.edge-dock-ring-complete').length === 1, 'actual rail refill has one completion effect');
    push(); await settle();
    assert(document.querySelector('.edge-dock-ring') === ring && ring.querySelectorAll('.edge-dock-ring-complete').length === 1, 'unchanged rail refresh retains the ring without stacking flares');
    record.windows[0].remainingPercent = 20; push(); await settle();
    assert(document.querySelector('.edge-dock-value') === value && !ringNumberAnimations.has(value), 'actual non-reset rail render cancels the old percentage loop');
    assert(!document.querySelector('.edge-dock-ring-fill').getAnimations().some(animation => animation.constructor.name === 'Animation' && animation.playState === 'running'), 'non-reset rail render cancels the superseded refill arc');
    assert(!ring.querySelector('.edge-dock-ring-complete'), 'non-reset rail render removes the superseded completion flare');
    await new Promise(resolve => setTimeout(resolve, 1800));
    assert(value.textContent === '20%', 'superseded rail loop cannot overwrite the settled current reading');
    for (const activity of ['waiting', 'running']) {
      indicatorSessions.splice(0, indicatorSessions.length, { key: 'codex:indicator', client: 'codex', sessionId: 'indicator', totalTokens: 1, lastUsedAt: new Date().toISOString(), liveActivity: { state: activity, observedAt: new Date().toISOString() } });
      push(); await settle();
      const selector = activity === 'waiting' ? '.edge-dock-ring-waiting' : '.edge-dock-ring-spinner';
      const indicator = ring.querySelector(selector), animation = indicator.getAnimations().find(animation => animation.animationName);
      assert(animation?.playState === 'running', `${activity} indicator really animates`);
      for (let i = 0; i < 2; i++) {
        await new Promise(resolve => setTimeout(resolve, 120));
        const delay = animation.effect.getTiming().delay;
        const startTime = animation.startTime;
        payload.focusCellId = i % 2 === 0 ? payload.cells[0].id : null;
        push(); await settle();
        assert(ring.querySelector(selector) === indicator && indicator.getAnimations().includes(animation) && animation.playState === 'running', `${activity} CSS animation survives two rail pushes`);
        assert(animation.effect.getTiming().delay === delay && animation.startTime === startTime, `${activity} animation phase stays continuous through hover and live pushes`);
      }
    }
    payload.focusCellId = null; push();
    await new Promise(resolve => setTimeout(resolve, 220));
    payload.focusCellId = payload.cells[0].id; push(); await settle();
    const fill = ring.querySelector('.edge-dock-ring-fill');
    const hover = fill.getAnimations().find(animation => animation.transitionProperty === 'filter');
    assert(hover?.playState === 'running', 'hover glow really transitions');
    push(); await settle();
    assert(fill.getAnimations().includes(hover) && hover.playState === 'running', 'unchanged push preserves the in-flight hover glow');
    const assertGlowColor = () => {
      const style = getComputedStyle(fill);
      const shadow = style.filter.match(/rgba?\(([^)]+)\)/)?.[1].split(',').slice(0, 3).map(Number);
      const stroke = style.stroke.match(/rgb\(([^)]+)\)/)?.[1].split(',').map(Number);
      assert(shadow && stroke && shadow.every((channel, index) => channel === stroke[index]), 'mid-transition hover glow keeps the provider colour instead of turning black');
    };
    hover.pause(); hover.currentTime = 90; assertGlowColor();
    payload.focusCellId = null; push(); await settle();
    const exit = fill.getAnimations().find(animation => animation.transitionProperty === 'filter');
    assert(exit, 'hover exit really transitions');
    exit.pause(); exit.currentTime = exit.effect.getTiming().duration / 2; assertGlowColor();
    return 'PASS actual rail cell identity and focus';
  }
  const row = { key: 'codex:dom-proof', client: 'codex', sessionId: 'dom-proof', title: 'An intentionally long ongoing engineering task title for reading across updates',
    totalTokens: 100, models: { 'gpt-5': 70, 'gpt-5-mini': 30 }, lastUsedAt: new Date().toISOString(), liveActivity: { state: 'running', observedAt: new Date().toISOString() } };
  const rows = [row];
  const next = { ...state.payload, appearance: { ...state.payload.appearance, reduceMotion: 'off' } };
  if (surface === 'bubble') next.cell = { ...next.cell, metric: 'sessions', sessions: rows };
  else next.cells = [{ id: 'stat:today', kind: 'stat', metric: 'tokens', available: true, totalTokens: 100, clients: [], models: [] }, { id: 'stat:sessions', kind: 'stat', metric: 'sessions', sessions: rows }];
  render(next); await settle();
  if (surface === 'notch') {
    const shell = document.querySelector('.edge-dock-shape');
    const mutations = new MutationObserver(() => {});
    mutations.observe(shell, { attributes: true, subtree: true });
    render(next);
    assert(!mutations.takeRecords().length, 'a repeated Notch frame leaves the SVG untouched');
    mutations.disconnect();
    const sessions = running => ({ ...next, expanded: false,
      motion: { ...next.motion, progress: 0, bodyHeight: 0 },
      summary: { sessionOnly: true, items: [{ type: 'icon', provider: 'codex' },
        { type: 'activity', provider: 'codex', running, waiting: 0 }] } });
    render(sessions(20)); await settle();
    const count = document.querySelector('.notch-activity-count');
    const digits = () => [...count.children].map(node => node.style.getPropertyValue('--digit')).join('');
    assert(digits() === '20', 'the initial session count has both digits');
    render(sessions(19)); await settle();
    assert(count === document.querySelector('.notch-activity-count') && digits() === '19',
      'same-width session totals reuse the visible counter');
    assert(count.parentElement.getAttribute('aria-label') === t('notch.runningCount', { count: 19 }),
      'accessible session count follows the new digits');
    const waiting = sessions(19);
    waiting.summary.items[1].waiting = 2;
    render(waiting); await settle();
    assert(!document.querySelector('.notch-digit') && document.querySelector('.notch-waiting-count').textContent === '2',
      'waiting sessions restore separate running and waiting counts');
    const mixed = sessions(19);
    mixed.summary.items.unshift({ type: 'icon', provider: 'claude' });
    render(mixed); await settle();
    assert(document.querySelector('.notch-activity-count.is-mixed')?.textContent === '19',
      'multiple providers keep their gradient text');
    render(sessions(19)); await settle();
    render(sessions(9)); await settle();
    assert(document.querySelectorAll('.notch-digit').length === 1, 'a shorter count drops the leading digit');
    render(sessions(1)); await settle();
    assert(document.querySelector('.notch-wave') && !document.querySelector('.notch-activity-count'),
      'a single running session restores the waveform');
    render(next); await settle();
    document.querySelector('.notch-tab[data-page="sessions"]').click(); await settle();
  }
  const titleSelector = surface === 'bubble' ? '.edge-dock-session-title' : '.notch-active-title';
  const title = document.querySelector(titleSelector);
  assert(title, `${surface} session title exists`);
  const model = title.closest(surface === 'bubble' ? '.edge-dock-session' : '.notch-active').querySelector('.session-models');
  assert(model, `${surface} model tooltip exists`);
  model.focus();
  const tooltip = model.querySelector('[popover]');
  assert(tooltip?.matches(':popover-open'), `${surface} model tooltip opens`);
  title.dispatchEvent(new MouseEvent('mouseenter'));
  for (let i = 0; i < 2; i++) {
    const before = tooltip.textContent;
    row.totalTokens += 100; row.models['gpt-5-mini'] += 100;
    render(next); await settle();
    assert(document.querySelector(titleSelector) === title, `${surface} title identity`);
    assert(document.querySelector(titleSelector).closest(surface === 'bubble' ? '.edge-dock-session' : '.notch-active').querySelector('.session-models') === model, `${surface} model identity`);
    assert(document.activeElement === model && tooltip.matches(':popover-open'), `${surface} focused tooltip retained`);
    assert(tooltip.textContent !== before, `${surface} focused tooltip receives live readings`);
  }
  assert(title.classList.contains('is-hover-reading'), `${surface} marquee retained`);
  rows.unshift({ ...row, key: 'codex:inserted', sessionId: 'inserted', title: 'Inserted session' });
  render(next); await settle();
  assert(title.isConnected && document.activeElement === model, `${surface} focused session survives insertion before it`);
  rows.reverse(); render(next); await settle();
  assert(title.isConnected && document.activeElement === model, `${surface} focused session survives reorder`);
  title.dispatchEvent(new MouseEvent('mouseleave'));
  const restingTitle = title.querySelector('.overflow-text-content');
  assert(!title.classList.contains('is-hover-scrolling') && getComputedStyle(restingTitle).transform === 'none',
    `${surface} releases the title transform after live updates and hover exit`);
  if (surface === 'bubble') {
    const dot = title.closest('.edge-dock-session').querySelector('.edge-dock-session-dot');
    const spin = dot.querySelector('.edge-dock-session-spin');
    const pulse = () => spin.getAnimations().find(animation => animation.animationName === 'edge-dock-session-pulse');
    pulse()?.finish();
    row.lastUsedAt = new Date(Date.now() + 100).toISOString(); render(next); await settle();
    const first = pulse(); assert(first?.playState === 'running', 'a transcript write starts the activity pulse');
    first.pause(); first.currentTime = 400;
    render(next); await settle();
    assert(pulse() === first && first.currentTime === 400, 'unchanged push leaves the activity pulse intact');
    first.finish();
    row.lastUsedAt = new Date(Date.parse(row.lastUsedAt) + 100).toISOString(); render(next); await settle();
    const second = pulse();
    assert(second && second !== first && second.playState === 'running', 'next transcript write replays a finished pulse on the retained spinner');
    second.currentTime = 600;
    row.lastUsedAt = new Date(Date.parse(row.lastUsedAt) + 100).toISOString(); render(next); await settle();
    assert(pulse()?.currentTime < 200 && document.contains(spin), 'a write during a pulse restarts the effect without replacing the spinner');
    next.appearance.reduceMotion = 'on'; render(next); await settle();
    assert(!pulse(), 'reduced motion stops session activity pulses');
    next.appearance.reduceMotion = 'off'; render(next); await settle();
    assert(!pulse(), 'restoring motion does not replay old activity');
  }
  if (surface === 'notch') {
    document.querySelector('.notch-tab[data-page="home"]').click(); await settle();
    const day = document.querySelector('.notch-day');
    if (day) {
      day.dispatchEvent(new PointerEvent('pointerenter'));
      const main = document.querySelector('.notch-home-main');
      render(next); await settle();
      assert(document.querySelector('.notch-home-main') === main, 'Notch Home updates without replacing a scrubbed page');
    }
    next.appearance = { ...next.appearance, reduceMotion: 'on' };
    next.cells.find(cell => cell.id === 'stat:sessions').sessions = [
      ...Array.from({ length: 12 }, (_, index) => ({ ...row, key: `active-${index}`, sessionId: `active-${index}` })),
      ...Array.from({ length: 12 }, (_, index) => ({ ...row, key: `recent-${index}`, sessionId: `recent-${index}`, liveActivity: null, lastUsedAt: '2026-10-01T00:00:00Z' }))
    ];
    render(next); document.querySelector('.notch-tab[data-page="sessions"]').click(); await settle();
    const active = document.querySelector('.notch-active-list'), recent = document.querySelector('.notch-recent-list');
    assert(active.scrollHeight > active.clientHeight && recent.scrollHeight > recent.clientHeight, 'both session lists really overflow');
    active.scrollTop = 100; recent.scrollTop = 75;
    document.querySelector('.notch-tab[data-page="home"]').click(); await settle();
    next.expanded = false; render(next); await settle();
    next.expanded = true; render(next); await settle();
    assert(!active.isConnected && !recent.isConnected, 'reopen retires the hidden Sessions tree');
    document.querySelector('.notch-tab[data-page="sessions"]').click(); await settle();
    assert(document.querySelector('.notch-active-list').scrollTop === 100 && document.querySelector('.notch-recent-list').scrollTop === 75, 'retired session lists regain saved scroll after mounting');
  }
  if (surface === 'notch') {
    next.cells.push({ id: 'stat:month', available: true, totalTokens: 200, clients: [], models: [] });
    render(next); document.querySelector('.notch-tab[data-page="breakdown"]').click(); await settle();
    const group = document.querySelector('.notch-page-breakdown .notch-segmented');
    const pill = group.querySelector('.notch-segmented-pill');
    const before = pill.style.transform;
    const button = group.querySelectorAll('button')[1]; button.focus(); button.click(); await settle();
    assert(document.activeElement === button, 'Notch segmented control retains focus on selection');
    assert(pill.style.transform !== before, 'Notch segment pill measures retained live controls');
    const figure = document.querySelector('.notch-breakdown-tokens');
    figure.closest('.notch-breakdown-total').style.maxWidth = '180px';
    next.cells.find(cell => cell.id === 'stat:month').totalTokens = 123456789012;
    render(next); await settle();
    assert(document.querySelector('.notch-breakdown-tokens') === figure, 'Notch Breakdown figure retained');
    assert(figure.clientWidth > 0 && parseFloat(figure.style.fontSize) < 30, `Notch Breakdown fits its mounted figure: ${JSON.stringify({ width: figure.clientWidth, scroll: figure.scrollWidth, size: figure.style.fontSize, text: figure.textContent, connected: figure.isConnected })}`);
  }
  if (surface === 'bubble') {
    const dom = window.TokenMonitorDomReconcile.create();
    const build = rateMode => {
      const card = document.createElement('section');
      appendLiveRate(card, { rateMode, rate: 12, speed: 12, burn: 24, deviceCount: 1, rateDevices: [], rateHistory: [] });
      return card;
    };
    const card = dom.reconcile(null, build('speed')); document.body.append(card);
    const figure = card.querySelector('.live-rate-figure');
    for (const mode of ['burn', 'speed']) {
      dom.reconcile(card, build(mode));
      figure.click();
      assert(figure.querySelector('.live-rate-unit').textContent === t(mode === 'burn' ? 'edgeDock.rate.speedUnit' : 'edgeDock.rate.burnUnit'), 'retained rate toggle uses the current mode');
    }
    card.remove();
  }
  return `PASS actual ${surface} title, model tooltip, focus and live pushes`;
})()
