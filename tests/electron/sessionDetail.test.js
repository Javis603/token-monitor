'use strict';
// Presentation doubles delegate child commits; native fixtures exercise reconciliation.
const rendererDom = { clear: node => node.replaceChildren(), reconcileChildren: (node, nodes) => node.replaceChildren(...nodes), placeChildren: (node, nodes) => node.replaceChildren(...nodes) };

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { Worker } = require('node:worker_threads');

const { exchangeRows, formatToolList } = require('../../src/electron/renderer/sessionDetail');
const { translate } = require('../../src/electron/renderer/i18n');

const rendererSource = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
const backArrowSource = rendererSource.slice(rendererSource.indexOf('function sessionDetailBackArrow('), rendererSource.indexOf('function sessionDetailBack('));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

test('session detail keeps its group destination only while replacement pages are pending', () => {
  const group = { kind: 'session-group', period: 'month', summary: { key: 'group', name: 'old group' } };
  const request = { kind: 'session', client: 'codex', sessionId: 'child', returnTo: group, headingSignature: 'heading' };
  let pending = true;
  let rows = [];
  const state = { period: 'month', openSession: request, stats: { periods: { month: {} } } };
  const start = rendererSource.indexOf('function refreshSessionDetailHeading(');
  const end = rendererSource.indexOf('\nfunction sessionDetailBackLabel(', start);
  const context = {
    state, els: {}, sessionRowsForPeriod: () => rows, sessionDetailHeadingSignature: () => 'heading',
    pagedSessionsPending: () => pending
  };
  vm.runInNewContext(rendererSource.slice(start, end), context);
  context.refreshSessionDetailHeading();
  assert.strictEqual(request.returnTo, group);

  rows = [{ key: 'group', name: 'fresh group', groupRows: [{ key: 'session:codex:child' }] }];
  context.refreshSessionDetailHeading();
  assert.strictEqual(request.returnTo.summary, rows[0]);

  rows = [];
  pending = false;
  context.refreshSessionDetailHeading();
  assert.equal(request.returnTo, null);

  pending = true;
  request.returnTo = group;
  state.settings = { sessionTitlesEnabled: false };
  context.refreshSessionDetailHeading();
  assert.equal(request.returnTo, null, 'a title-bearing destination must clear when titles are disabled');
});

test('session detail renders its heading before loading, errors and empty results, and keeps it when sorting', async () => {
  const timers = [];
  const frames = [];
  let reducedMotion = false;
  function element() {
    const classes = new Set();
    return {
      children: [], isConnected: true, scrollLeft: 0, scrollWidth: 600, clientWidth: 200,
      style: {}, dataset: {}, getBoundingClientRect: () => ({ width: 600 }),
      get childNodes() { return this.children.length ? this.children : [{ textContent: this._text || '' }]; },
      get textContent() { return this.children.length ? this.children.map(node => node.textContent).join('') : this._text || ''; },
      set textContent(value) { this.children = []; this._text = value; },
      closest: () => ({}),
      classList: { add: value => classes.add(value), remove: value => classes.delete(value), contains: value => classes.has(value), toggle: (value, enabled) => enabled ? classes.add(value) : classes.delete(value) },
      append(...nodes) { this.children.push(...nodes); nodes.forEach(node => { node.parentElement = this; }); },
      replaceChildren(...nodes) { this.children = nodes; },
      setAttribute(name, value) { (this.attributes ||= {})[name] = value; },
      removeAttribute(name) { delete this[name]; },
      addEventListener(type, handler) { if (type === 'click') this.clickHandler = handler; else this[type] = handler; },
      click() { this.clickHandler?.(); this.parentElement?.click(); },
      querySelector(selector) {
        for (const child of this.children) {
          if (`.${child.className}` === selector) return child;
          const found = child.querySelector?.(selector);
          if (found) return found;
        }
        return null;
      },
      querySelectorAll(selector) {
        return this.children.flatMap(child => [
          ...(`.${child.className}` === selector ? [child] : []),
          ...(child.querySelectorAll?.(selector) || [])
        ]);
      }
    };
  }
  const els = { sessionToolFilter: element(), breakdown: element(), sessionDetail: element(), sessionDetailHead: element() };
  const state = { detailSort: 'tokens', openSession: null };
  const start = rendererSource.indexOf('function renderSessionDetail(');
  const end = rendererSource.indexOf('function sessionGroupRunNode(', start);
  let render;
  const context = {
    rendererDom,
    displayedSessions: key => state.stats?.periods?.[key]?.sessions,
    els, state, document: { createElement: element, querySelectorAll: () => [els.sessionDetailHead.querySelector('.detail-heading')].filter(Boolean) }, window: { addEventListener() {} }, t: (key, params) => translate('en', key, params),
    sessionDetailBack() { state.backClicked = true; },
    detailNote: text => ({ textContent: text }),
    sessionDetailGhostNodes: () => [{ textContent: 'Loading…' }],
    sessionDetailApi: { exchangeRows: detail => detail?.exchanges || [] },
    sessionRowsApi: require('../../src/electron/renderer/sessionRows'),
    copyToClipboard: (text) => { state.copied = text; },
    exchangeNode: (row, max, expanded) => {
      state.expands = [...(state.expands || []), expanded === true];
      return { textContent: row.title, dataset: { exchangeKey: row.key }, querySelector: () => null };
    },
    prefersReducedMotion: () => reducedMotion,
    setTimeout: callback => { timers.push(callback); return timers.length; },
    clearTimeout() {},
    requestAnimationFrame: callback => { frames.push(callback); return frames.length; },
    cancelAnimationFrame() {},
    performance: { now: () => 0 },
    toggleDetailSort() {
      state.detailSort = 'time';
      render({ detail: state.openSession.detail });
    }
  };
  const overflowText = require('../../src/electron/renderer/overflowText').create({
    document: context.document,
    window: { ...context, addEventListener() {} },
    prefersReducedMotion: context.prefersReducedMotion
  });
  context.bindHoverMarquee = overflowText.bind;
  vm.runInNewContext(`${backArrowSource}${rendererSource.slice(start, end)}\nglobalThis.render = renderSessionDetail;`, context);
  render = context.render;
  for (const [options, expected] of [
    [{ error: true }, 'Could not read the transcript. Please try again.'],
    [{ detail: { found: false, error: 'read-failed' } }, 'Could not read the transcript. Please try again.'],
    [{ detail: { found: false, error: 'line-too-large' } }, 'A transcript entry exceeds the 16 MiB limit. Session details cannot be loaded.'],
    [{ detail: { found: false } }, 'Transcript not found on this machine.']
  ]) {
    render(options);
    assert.equal(els.sessionDetail.textContent, expected);
  }
  for (const title of ['gpt-5.6-sol · 12:34', 'A long ordinary session title that exceeds the available header width']) {
    state.openSession = { title, detail: { exchanges: [{ title: 'Reply', value: 10 }] } };
    for (const options of [{ loading: true }, { error: true }, { detail: { found: false } },
      { detail: { exchanges: [] } }, { detail: state.openSession.detail }]) {
      render(options);
      const heading = els.sessionDetailHead.querySelector('.detail-heading');
      assert.equal(heading.textContent, title);
      assert.equal(heading.title, undefined);
      const back = els.sessionDetailHead.children[0];
      assert.equal(back.className, 'detail-back detail-back-titled');
      assert.equal(back.type, 'button');
      assert.equal(back.title, undefined, 'the parent button does not reintroduce a native tooltip');
      assert.equal(back.textContent, title);
      assert.equal(back.querySelector('.detail-back-arrow').textContent, '', 'the chevron is drawn, not a glyph');
      assert.equal(back.querySelector('.detail-back-arrow').attributes['aria-hidden'], 'true');
      assert.equal(heading.parentElement, back);
      assert.equal(back.attributes['aria-label'], `${title} — Back to sessions`);
      heading.click();
      assert.equal(state.backClicked, true);
      state.backClicked = false;
    }
    els.sessionDetailHead.querySelector('.detail-sort').click();
    const heading = els.sessionDetailHead.querySelector('.detail-heading');
    assert.equal(heading.textContent, title);
    while (frames.length) frames.shift()(0);
    assert.equal(heading.classList.contains('has-overflow-fade'), true);
    heading.mouseenter();
    timers.pop()();
    frames.pop()(4000);
    assert.equal(heading.children[0].style.transform, 'translate3d(-400px, 0, 0)', 'hover reveals the clipped title');
    assert.equal(heading.classList.contains('has-overflow-fade'), false, 'the end stays readable after scrolling');
    assert.equal(heading.classList.contains('is-hover-scrolling'), true);
    heading.mouseleave();
    assert.equal(heading.scrollLeft, 0);
    assert.equal(heading.classList.contains('has-overflow-fade'), true);
    assert.equal(heading.classList.contains('is-hover-scrolling'), false);
    reducedMotion = true;
    heading.mouseenter();
    assert.equal(heading.scrollLeft, 0);
    assert.equal(heading.textContent, title, 'full text remains available for manual scrolling');
    assert.equal(heading.title, undefined);
    assert.equal(heading.classList.contains('is-overflow-static'), true);
    reducedMotion = false;
    heading.children[0].getBoundingClientRect = () => ({ width: heading.clientWidth });
    overflowText.update(heading);
    assert.equal(heading.classList.contains('has-overflow-fade'), false, 'fitting text stays opaque');
  }
  // Display preference changes replace only the back/heading node. The loaded body and
  // sort control survive, and a later detail response respects the new policy.
  context.window.TokenMonitorSessionTitleDisplay = require('../../src/electron/sessionTitleDisplay');
  let invalidations = 0;
  let pulls = 0;
  context.tokenNumberAnimationApi = require('../../src/electron/tokenNumberAnimation');
  context.invalidateHubPairingQr = () => {};
  context.detailTokenDisplayApi = { reset() {} };
  context.currentLocale = () => 'en';
  context.settleRowNumberAnimations = () => {};
  context.allTimeSessions = { invalidate: () => { invalidations += 1; }, ensure: () => { pulls += 1; } };
  const settingsStart = rendererSource.indexOf('let localSessionActivity = null;');
  const settingsEnd = rendererSource.indexOf('\nfunction render(', settingsStart);
  assert.ok(settingsStart >= 0 && settingsEnd > settingsStart, 'renderer title settings helpers should be present');
  vm.runInNewContext(`${rendererSource.slice(settingsStart, settingsEnd)}\nglobalThis.setSettings = setRendererSettings;`, context);
  state.openSession = { kind: 'session', title: 'PRIVATE TITLE', detail: { exchanges: [{ title: 'Reply', value: 10 }] } };
  state.stats = { periods: { today: { sessions: { s: { title: 'PRIVATE TITLE', totalTokens: 10 } } } } };
  render({ detail: state.openSession.detail });
  const body = els.sessionDetail.children[0];
  const sort = els.sessionDetailHead.querySelector('.detail-sort');
  context.setSettings({ sessionTitlesEnabled: false });
  assert.equal(els.sessionDetailHead.querySelector('.detail-heading'), null);
  assert.equal(els.sessionDetailHead.children[0].attributes['aria-label'], 'Back to sessions');
  assert.strictEqual(els.sessionDetail.children[0], body);
  assert.strictEqual(els.sessionDetailHead.querySelector('.detail-sort'), sort);
  assert.equal(state.stats.periods.today.sessions.s.title, undefined);
  for (const options of [{ loading: true }, { error: true }, { detail: state.openSession.detail }]) {
    render(options);
    assert.doesNotMatch(els.sessionDetailHead.textContent, /PRIVATE/);
    assert.equal(els.sessionDetailHead.querySelector('.detail-heading'), null);
  }
  context.setSettings({ sessionTitlesEnabled: true });
  assert.equal(invalidations, 2, 'both policy changes invalidate the old pull');
  assert.equal(pulls, 2, 're-enabling requests titles without waiting for a stats push');
  const adoptedStats = state.stats;
  context.setSettings({ sessionTitlesEnabled: true });
  assert.strictEqual(state.stats, adoptedStats, 'unrelated settings do not re-project stats');
  assert.equal(pulls, 2);
  assert.equal(els.sessionDetailHead.querySelector('.detail-heading').textContent, 'PRIVATE TITLE');

  // Open real Details while hidden, rather than pre-seeding a cached title.
  const openStart = rendererSource.indexOf('function applySessionDetailResult(');
  const openEnd = rendererSource.indexOf('\nfunction toggleDetailSort', openStart);
  assert.ok(openStart >= 0 && openEnd > openStart, 'detail navigation should be present');
  context.visibleStatsSurface = () => 'main';
  context.currentNativeRangeSnapshot = () => null;
  context.renderSessionDetail = render;
  const detailRequest = deferred();
  context.window.tokenMonitor = { getSessionDetail: () => detailRequest.promise };
  vm.runInNewContext(`${rendererSource.slice(openStart, openEnd)}\nglobalThis.open = openSessionDetail;`, context);
  state.period = 'today';
  context.setSettings({ sessionTitlesEnabled: false });
  state.stats = { periods: { today: { sessions: { 'codex:s': { client: 'codex', totalTokens: 10 } } } } };
  const opening = context.open({ client: 'codex', sessionId: 's', title: 'Codex · gpt-5' });
  assert.equal(state.openSession.title, '', 'hidden row text is not stored as a session title');
  assert.equal(els.sessionDetailHead.querySelector('.detail-heading'), null);
  context.setSettings({ sessionTitlesEnabled: true });
  assert.equal(els.sessionDetailHead.querySelector('.detail-heading'), null, 'wait for title-bearing presentation stats');
  state.stats = { periods: { today: { sessions: {
    'claude:s': { title: 'Wrong client' },
    'codex:s': { title: 'Review PR 920', totalTokens: 10 }
  } } } };
  context.refreshSessionDetailHeading();
  assert.equal(els.sessionDetailHead.querySelector('.detail-heading').textContent, 'Review PR 920');
  const loadingBody = els.sessionDetail.children[0];
  const restoredHeading = els.sessionDetailHead.children[0];
  context.refreshSessionDetailHeading();
  assert.strictEqual(els.sessionDetailHead.children[0], restoredHeading, 'unchanged stats preserve heading motion');
  assert.strictEqual(els.sessionDetail.children[0], loadingBody, 'title arrival keeps the loading body');
  detailRequest.resolve({ exchanges: [{ title: 'Reply', value: 10 }] });
  await opening;
  const loadedBody = els.sessionDetail.children[0];
  const restoredSort = els.sessionDetailHead.querySelector('.detail-sort');
  state.stats.periods.today.sessions['codex:s'].title = 'Renamed session';
  context.refreshSessionDetailHeading();
  assert.equal(els.sessionDetailHead.querySelector('.detail-heading').textContent, 'Renamed session');
  assert.strictEqual(els.sessionDetail.children[0], loadedBody);
  assert.strictEqual(els.sessionDetailHead.querySelector('.detail-sort'), restoredSort);
  assert.match(rendererSource, /refreshSessionDetailHeading\(\);\s*if \(state\.openSession\.renderOptions\)/,
    'ordinary Details refresh the heading in the normal render path');

  // A live re-read re-inserts every row, so it has to reopen the exchange the
  // reader had open and keep the reading position.
  state.openSession.detail = { exchanges: [{ key: 'first', title: 'Reply', value: 10, startTime: 111 }] };
  const expandedExchange = element();
  expandedExchange.classList.add('expanded');
  expandedExchange.dataset.exchangeKey = 'first';
  els.sessionDetail.children = [expandedExchange];
  els.sessionDetail.scrollTop = 40;
  els.sessionDetail.scrollHeight = 100;
  state.expands = [];
  render({ detail: state.openSession.detail, preserveScroll: true });
  assert.deepEqual(state.expands, [true], 'a refresh keeps the open exchange expanded');
  assert.equal(els.sessionDetail.scrollTop, 40, 'a refresh keeps the reading position');
  state.openSession.detail = { exchanges: [{ key: 'second', title: 'Reply', value: 10, startTime: 222 }] };
  els.sessionDetail.children = [expandedExchange];
  state.expands = [];
  render({ detail: state.openSession.detail, preserveScroll: true });
  assert.deepEqual(state.expands, [false], 'an exchange the reader never opened stays collapsed');

  state.openSession = { kind: 'session', client: 'codex', sessionId: 'n', period: 'month', title: '' };
  state.stats = { periods: {
    today: { sessions: { 'codex:n': { title: 'Wrong period' } } },
    month: { sessions: { 'codex:n': { title: 'Period session' } } }
  } };
  context.refreshSessionDetailHeading();
  assert.equal(els.sessionDetailHead.querySelector('.detail-heading').textContent, 'Period session');
  context.setSettings({ sessionTitlesEnabled: false });
  const groupOpening = context.open({ client: 'codex', sessionId: 's', title: 'gpt-5 · 12:00',
    returnTo: { kind: 'session-group' } });
  assert.equal(els.sessionDetailHead.querySelector('.detail-heading').textContent, 'gpt-5 · 12:00',
    'model/time is not a session title and remains visible while titles are hidden');
  const reviewHeading = els.sessionDetailHead.children[0];
  context.setSettings({ sessionTitlesEnabled: true });
  assert.strictEqual(els.sessionDetailHead.children[0], reviewHeading);
  context.setSettings({ sessionTitlesEnabled: false });
  assert.strictEqual(els.sessionDetailHead.children[0], reviewHeading, 'title toggles preserve the review heading');
  await groupOpening;
  assert.equal(els.sessionDetailHead.querySelector('.detail-heading').textContent, 'gpt-5 · 12:00');
  context.setSettings({ sessionTitlesEnabled: true });

  // A subagent run is headed by its own session title and returns to a group
  // named after the parent's title, so both follow title display.
  const subagentGroup = { kind: 'session-group', period: 'today',
    summary: { key: 'session-group:subagents:codex:parent', name: 'Parent title', subagentGroup: true } };
  context.sessionRowsForPeriod = () => [{ key: subagentGroup.summary.key,
    name: state.settings?.sessionTitlesEnabled === false ? 'Codex · gpt-5' : 'Parent title',
    groupRows: [{ key: 'session:codex:parent' }, { key: 'session:codex:child' }] }];
  state.stats = { periods: { today: { sessions: { 'codex:child': { client: 'codex', title: 'Child title', totalTokens: 3 } } } } };
  const childOpening = context.open({ client: 'codex', sessionId: 'child', title: 'Child title',
    returnTo: subagentGroup, titleFollowsSession: true });
  assert.equal(els.sessionDetailHead.querySelector('.detail-heading').textContent, 'Child title');
  assert.match(els.sessionDetailHead.children[0].attributes['aria-label'], /Back to Parent title/);
  context.setSettings({ sessionTitlesEnabled: false });
  assert.equal(els.sessionDetailHead.querySelector('.detail-heading'), null, 'the child title hides with titles');
  assert.equal(els.sessionDetailHead.children[0].textContent, 'Codex · gpt-5');
  assert.doesNotMatch(JSON.stringify(els.sessionDetailHead.children[0].attributes), /Parent title|Child title/);
  assert.equal(subagentGroup.summary.name, 'Codex · gpt-5', 'returning to the group shows the titleless parent name');
  await childOpening;
  assert.equal(els.sessionDetailHead.querySelector('.detail-heading'), null, 'a late detail response keeps it hidden');
  const opened = context.open({ client: 'codex', sessionId: 'child', title: 'Child title',
    returnTo: subagentGroup, titleFollowsSession: true });
  assert.equal(state.openSession.title, '', 'a run opened while hidden stores no title');
  assert.equal(els.sessionDetailHead.querySelector('.detail-heading'), null);
  await opened;
  context.setSettings({ sessionTitlesEnabled: true });

  // The group can vanish while a member's Details stay open: its parent leaves
  // the list, or the session is regrouped under another parent. The cached
  // summary must not keep quoting the old parent title once titles hide.
  const titleless = () => state.settings?.sessionTitlesEnabled === false;
  for (const regrouped of [false, true, 'old group stays']) {
    const staleGroup = { kind: 'session-group', period: 'today',
      summary: { key: 'session-group:subagents:codex:parent', name: 'Parent title', subagentGroup: true,
        groupRows: [{ key: 'session:codex:parent', name: 'Parent title' }, { key: 'session:codex:child', name: 'Child title' }] } };
    context.sessionRowsForPeriod = () => [{ key: subagentGroup.summary.key, name: titleless() ? 'Codex · gpt-5' : 'Parent title',
      groupRows: [{ key: 'session:codex:parent' }, { key: 'session:codex:child' }] }];
    state.stats = { periods: { today: { sessions: { 'codex:child': { client: 'codex', title: 'Child title', totalTokens: 3 } } } } };
    const opening = context.open({ client: 'codex', sessionId: 'child', title: 'Child title',
      returnTo: staleGroup, titleFollowsSession: true });
    assert.match(els.sessionDetailHead.children[0].attributes['aria-label'], /Back to Parent title/);
    const newGroup = { key: 'session-group:subagents:codex:other', subagentGroup: true,
      get name() { return titleless() ? 'Codex · gpt-5.6' : 'Other parent'; },
      groupRows: [{ key: 'session:codex:other' }, { key: 'session:codex:child' }] };
    // 'old group stays': the old parent still has another child, so its group
    // exists under the same key without this session.
    const oldGroupWithoutChild = { key: staleGroup.summary.key, name: 'Codex · gpt-5', subagentGroup: true,
      groupRows: [{ key: 'session:codex:parent' }, { key: 'session:codex:sibling' }] };
    context.sessionRowsForPeriod = () => (regrouped === 'old group stays' ? [oldGroupWithoutChild, newGroup]
      : regrouped ? [newGroup] : [{ key: 'session:codex:child', name: 'Child title' }]);
    context.setSettings({ sessionTitlesEnabled: false });
    const back = els.sessionDetailHead.children[0];
    assert.equal(els.sessionDetailHead.querySelector('.detail-heading'), null);
    assert.doesNotMatch(`${back.textContent} ${JSON.stringify(back.attributes)}`, /Parent title|Child title|Other parent/);
    if (regrouped) {
      assert.equal(state.openSession.returnTo.summary.key, newGroup.key, 'Back returns to the group that holds the session now');
      assert.equal(back.textContent, 'Codex · gpt-5.6');
    } else {
      assert.equal(state.openSession.returnTo, null, 'with no group left, Back returns to Sessions');
      assert.equal(back.textContent, 'sessions');
    }
    assert.doesNotMatch(JSON.stringify(state.openSession.returnTo || {}), /Parent title|Child title/,
      'no cached member keeps the old titles');
    await opening;
    context.setSettings({ sessionTitlesEnabled: true });
  }

  // The id the Sessions list no longer prints opens the detail body, copyable,
  // in every state the body can be in.
  for (const options of [{ loading: true }, { error: true }, { detail: { exchanges: [{ title: 'Reply', value: 10 }] } }]) {
    state.openSession = { client: 'codex', title: 'Review PR 906', sessionId: 'rollout-2026-09-18T11-44-50-019e76fc-dddd-eeee-ffff-222222222222' };
    render(options);
    const idLine = els.sessionDetail.children[0];
    assert.equal(idLine.className, 'detail-session-id');
    assert.equal(idLine.querySelector('.detail-session-id-text').textContent, '019e76fc-dddd-eeee-ffff-222222222222');
    idLine.querySelector('.detail-session-id-copy').click();
    assert.equal(state.copied, '019e76fc-dddd-eeee-ffff-222222222222');
  }
  const rolloutIds = ['01a084ff-20ff-7563-beb4-045b31e5a47a', '01a0876b-d178-7be2-a485-529a745ea1b0'];
  state.openSession = {
    client: 'codex', title: 'Multi-UUID Codex rollout',
    sessionId: `rollout-2026-09-10T02-33-00-${rolloutIds[0]}_${rolloutIds[1]}`
  };
  for (const options of [{ loading: true }, { error: true }, { detail: { found: false } },
    { detail: { found: true, exchanges: [] } }]) {
    render(options);
    assert.equal(els.sessionDetail.children.filter(node => node.className === 'detail-session-id').length, 0,
      'no copyable identity is guessed before metadata is available');
  }
  for (const canonicalSessionId of rolloutIds) {
    for (const exchanges of [[], [{ title: 'Reply', value: 10 }]]) {
      render({ detail: { found: true, canonicalSessionId, exchanges } });
      const idLines = els.sessionDetail.children.filter(node => node.className === 'detail-session-id');
      assert.equal(idLines.length, 1);
      assert.equal(idLines[0].querySelector('.detail-session-id-text').textContent, canonicalSessionId);
      const copy = idLines[0].querySelector('.detail-session-id-copy');
      assert.equal(copy.attributes['aria-label'], translate('en', 'session.copyId'));
      copy.click();
      assert.equal(state.copied, canonicalSessionId, 'copy metadata identity regardless of filename position');
    }
  }
  state.openSession = {};
  render({ loading: true });
  assert.equal(els.sessionDetail.children[0].className, undefined, 'no id, no line');
  assert.equal(els.sessionDetailHead.querySelector('.detail-heading'), null);
  assert.equal(els.sessionDetailHead.children[0].textContent, 'sessions');
  assert.equal(els.sessionDetailHead.children[0].attributes['aria-label'], 'Back to sessions');
  state.settings = { deviceId: 'local' };
  render({ loading: true });
  assert.equal(els.sessionDetail.querySelector('.detail-session-source').textContent, 'Unknown source');
  state.openSession.sourceDevice = { deviceId: 'local', name: 'MacBook' };
  render({ loading: true });
  assert.equal(els.sessionDetail.querySelector('.detail-session-source').textContent, 'This device');
  delete state.settings;
  state.openSession = { title: 'gpt-5.6-sol · 12:34', returnTo: { kind: 'session-group' } };
  render({ loading: true });
  assert.equal(els.sessionDetailHead.children[0].attributes['aria-label'], 'gpt-5.6-sol · 12:34 — Back to Codex Auto Review');
  context.closeSessionDetail = () => { state.backClicked = true; };
  const groupStart = rendererSource.indexOf('function renderSessionGroupDetail(');
  const groupEnd = rendererSource.indexOf('function detailNote(', groupStart);
  vm.runInNewContext(`${backArrowSource}${rendererSource.slice(groupStart, groupEnd)}\nglobalThis.renderGroup = renderSessionGroupDetail;`, context);
  context.renderGroup({ summary: { groupRows: [] } });
  const groupBack = els.sessionDetailHead.children[0];
  assert.equal(groupBack.textContent, 'Codex Auto Review');
  assert.equal(groupBack.attributes['aria-label'], 'Codex Auto Review — Back to sessions');
  const groupHeading = els.sessionDetailHead.querySelector('.detail-heading');
  assert.equal(groupHeading.textContent, 'Codex Auto Review');
  assert.equal(groupHeading.title, undefined);
  assert.equal(groupBack.title, undefined);
  assert.equal(groupHeading.parentElement, groupBack);
  groupHeading.click();
  assert.equal(state.backClicked, true);
  for (const locale of ['en', 'zh-TW', 'zh-CN', 'ko', 'ja', 'pt-BR']) {
    context.t = (key, params) => translate(locale, key, params);
    for (const returnTo of [null, { kind: 'session-group' }]) {
      const title = 'Review PR 906';
      state.openSession = { title, returnTo };
      render({ loading: true });
      const destination = context.t(returnTo ? 'sessions.backgroundReviews' : 'sessions');
      const label = els.sessionDetailHead.children[0].attributes['aria-label'];
      assert.ok(label.startsWith(title), `${locale}: accessible name starts with the visible title`);
      assert.ok(label.includes(destination), `${locale}: accessible name includes the return destination`);
      assert.ok(!label.includes('{'), `${locale}: translation parameters are resolved`);
    }
    for (const key of ['sessions.backgroundReviews', 'sessions.grokBot']) {
      const name = context.t(key);
      context.renderGroup({ summary: { name, groupRows: [] } });
      const label = els.sessionDetailHead.children[0].attributes['aria-label'];
      assert.equal(els.sessionDetailHead.querySelector('.detail-heading').textContent, name);
      assert.ok(label.startsWith(name));
      assert.ok(label.includes(context.t('sessions')));
      assert.ok(!label.includes('{'));
      assert.ok(!context.t('sessions.grokBotCount', { count: 5 }).includes('{'));
    }
    state.openSession = {};
    render({ loading: true });
    assert.equal(els.sessionDetailHead.children[0].attributes['aria-label'], context.t('sessions.backTo', { destination: context.t('sessions') }));
  }
});

test('the compact detail back control returns to the review group or the session list', () => {
  const start = rendererSource.indexOf('function sessionDetailBack(');
  const end = rendererSource.indexOf('function renderSessionDetail(', start);
  const group = { kind: 'session-group', summary: {} };
  const state = { openSession: { returnTo: group } };
  let renderedGroup;
  let closed = false;
  const back = Function('state', 'renderSessionGroupDetail', 'closeSessionDetail',
    `${rendererSource.slice(start, end)}\nreturn sessionDetailBack;`
  )(state, request => { renderedGroup = request; }, () => { closed = true; state.openSession = null; });
  back();
  assert.equal(state.openSession, group);
  assert.equal(renderedGroup, group);
  assert.equal(closed, false);
  state.openSession = { title: 'Ordinary session' };
  back();
  assert.equal(closed, true);
  assert.equal(state.openSession, null);
});

function sessionDetailHarness(getSessionDetail) {
  const start = rendererSource.indexOf('function applySessionDetailResult(');
  const end = rendererSource.indexOf('\nfunction toggleDetailSort', start);
  assert.ok(start >= 0 && end > start, 'openSessionDetail should be present');
  const renders = [];
  const state = { period: 'today', openSession: null };
  const context = {
    rendererDom,
    state,
    displayedSessions: key => state.stats?.periods?.[key]?.sessions,
    sessionRowsApi: require('../../src/electron/renderer/sessionRows'),
    visibleStatsSurface: () => 'main',
    isRendererWindowHidden: () => false,
    statsRenderScheduler: { request() {} },
    sessionTooltipShouldHoldRender: () => false,
    renderSessionDetail: (args) => renders.push(args),
    currentNativeRangeSnapshot: () => null,
    window: { tokenMonitor: { getSessionDetail } }
  };
  vm.runInNewContext(
    `${rendererSource.slice(start, end)}\nglobalThis.testOpenSessionDetail = openSessionDetail;\nglobalThis.testRefreshOpenSessionDetail = refreshOpenSessionDetail;`,
    context
  );
  return {
    openSessionDetail: context.testOpenSessionDetail,
    refreshOpenSessionDetail: context.testRefreshOpenSessionDetail,
    context,
    renders,
    state
  };
}

const detail = {
  found: true,
  exchanges: [
    {
      promptPreview: '重構 collector',
      startedAt: '2026-05-30T06:00:01.000Z',
      turnCount: 2,
      tools: ['Read', 'Bash'],
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 150 },
      costEstimate: 0.3,
      turns: [
        { timestamp: '2026-05-30T06:00:02.000Z', tokens: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 100 }, tools: ['Read'], costEstimate: 0.2 },
        { timestamp: '2026-05-30T06:00:03.000Z', tokens: { input: 50, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 50 }, tools: ['Bash'], costEstimate: 0.1 }
      ]
    },
    {
      promptPreview: '',
      startedAt: '2026-05-30T06:00:05.000Z',
      turnCount: 1,
      tools: [],
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 20 },
      costEstimate: 0.04,
      turns: [{ timestamp: '2026-05-30T06:00:05.000Z', tokens: { input: 20, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 20 }, tools: [], costEstimate: 0.04 }]
    }
  ]
};

test('exchangeRows defaults to time desc (newest exchange first)', () => {
  const rows = exchangeRows(detail, { now: new Date(2026, 4, 30, 12, 0) });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].title, '(session start)');     // startedAt 06:00:05 — newer
  assert.equal(rows[1].title, '重構 collector');       // startedAt 06:00:01 — older
  assert.equal(rows[0].isPrompt, false);
  assert.equal(rows[1].isPrompt, true);
  assert.equal(rows[1].turnCount, 2);
  assert.match(rows[1].subtitle, /2 turns/);
  assert.match(rows[1].subtitle, /2 tools/);
  // inner turns stay chronological (oldest first), not re-sorted
  assert.equal(rows[1].turns[0].value, 100);
  assert.equal(rows[1].turns[1].value, 50);
});

test('exchangeRows sorts by tokens when sortBy=tokens', () => {
  const rows = exchangeRows(detail, { now: new Date(2026, 4, 30, 12, 0), sortBy: 'tokens' });
  assert.equal(rows[0].title, '重構 collector');
  assert.equal(rows[0].value, 150);
  assert.equal(rows[1].value, 20);
});

test('exchangeRows labels compaction usage without consuming a reply number', () => {
  const rows = exchangeRows({
    exchanges: [{
      promptPreview: 'continue',
      startedAt: '2026-05-30T06:00:01.000Z',
      turnCount: 1,
      tools: [],
      tokens: { total: 100 },
      costEstimate: 0.2,
      turns: [
        { type: 'compaction-summary', timestamp: '2026-05-30T06:00:02.000Z', tokens: { total: 30 }, tools: [], costEstimate: 0.06 },
        { type: 'reply', timestamp: '2026-05-30T06:00:03.000Z', tokens: { total: 70 }, tools: [], costEstimate: 0.14 }
      ]
    }]
  }, { now: new Date(2026, 4, 30, 12, 0) });

  assert.match(rows[0].subtitle, /1 turn/);
  assert.deepEqual(rows[0].turns.map((turn) => turn.label), ['Compaction summary', 'Reply #1']);
  assert.deepEqual(rows[0].turns.map((turn) => turn.value), [30, 70]);
});

test('exchangeRows labels model attempts without consuming a reply number', () => {
  const rows = exchangeRows({
    exchanges: [{
      promptPreview: 'retry this',
      startedAt: '2026-05-30T06:00:01.000Z',
      turnCount: 1,
      tools: [],
      tokens: { total: 100 },
      costEstimate: 0.2,
      turns: [
        { type: 'assistant-attempt', timestamp: '2026-05-30T06:00:02.000Z', tokens: { total: 30 }, tools: [], costEstimate: 0.06 },
        { type: 'reply', timestamp: '2026-05-30T06:00:03.000Z', tokens: { total: 70 }, tools: [], costEstimate: 0.14 }
      ]
    }]
  }, { now: new Date(2026, 4, 30, 12, 0) });

  assert.match(rows[0].subtitle, /1 turn/);
  assert.deepEqual(rows[0].turns.map((turn) => turn.label), ['Model attempt', 'Reply #1']);
  assert.deepEqual(rows[0].turns.map((turn) => turn.value), [30, 70]);
});

test('formatToolList dedupes and truncates', () => {
  assert.equal(formatToolList(['Read', 'Read', 'Bash']), 'Read · Bash');
  assert.equal(formatToolList([]), '');
});

test('openSessionDetail ignores a stale period result that completes last', async () => {
  const pending = [];
  const requests = [];
  const { openSessionDetail, renders, state } = sessionDetailHarness((args) => {
    const job = deferred();
    requests.push(args);
    pending.push(job);
    return job.promise;
  });
  const session = { client: 'claude', sessionId: 'same-session', sessionCost: 0.25, title: 'Session' };

  const todayRequest = openSessionDetail(session);
  state.period = 'month';
  const monthRequest = openSessionDetail(session);

  assert.equal(requests[0].period, 'today');
  assert.equal(requests[1].period, 'month');

  pending[1].resolve({ found: true, marker: 'month' });
  await monthRequest;
  pending[0].resolve({ found: true, marker: 'today' });
  await todayRequest;

  assert.equal(state.openSession.period, 'month');
  assert.equal(state.openSession.detail.marker, 'month');
  assert.deepEqual(renders.filter((render) => render.detail).map((render) => render.detail.marker), ['month']);
});

test('a retained Today selection cannot paint late transcript results over TOTAL', async () => {
  for (const result of ['open', 'error', 'refresh']) {
    const pending = deferred();
    let reads = 0;
    const { state, renders, openSessionDetail, refreshOpenSessionDetail } = sessionDetailHarness(() => {
      if (++reads === 1 && result === 'refresh') return { found: true };
      return pending.promise;
    });
    const row = { totalTokens: 10, costUsd: 1 };
    state.stats = { periods: { today: { sessions: { 'claude:s': row } }, allTime: {} } };
    let reading = openSessionDetail({ client: 'claude', sessionId: 's' });
    if (result === 'refresh') {
      await reading;
      row.totalTokens++;
      reading = refreshOpenSessionDetail();
    }
    const selected = state.openSession;
    const count = renders.length;
    // The same selection survives both the first pull and an unavailable list.
    state.period = 'allTime';
    if (result === 'error') pending.reject(new Error('late failure'));
    else pending.resolve({ found: true, marker: 'today' });
    await reading;
    assert.equal(state.openSession, selected);
    assert.equal(renders.length, count, result);
  }
});

test('a confirmed remote session never opens a local transcript with the same ID', async () => {
  let localReads = 0;
  const { openSessionDetail, refreshOpenSessionDetail, renders, state } = sessionDetailHarness(() => {
    localReads++;
    return { found: true, marker: 'local transcript' };
  });
  state.settings = { deviceId: 'local' };
  const sourceDevice = { deviceId: 'imac', name: 'imac-m1' };
  await openSessionDetail({ client: 'codex', sessionId: 'same-session', sourceDevice });
  state.stats = { periods: { today: { sessions: { 'codex:same-session': { totalTokens: 10 } } } } };
  await refreshOpenSessionDetail();
  assert.equal(localReads, 0);
  assert.equal(state.openSession.sourceDevice, sourceDevice);
  assert.equal(renders.length, 1);
  assert.equal(renders[0].detail.found, false);
});

function reasonixSessionListHarness(listReasonixSessions) {
  const source = rendererSource.slice(rendererSource.indexOf('let reasonixSessionList = null;'),
    rendererSource.indexOf('function sessionRowsForPeriod('));
  const refreshHandler = rendererSource.slice(rendererSource.indexOf("els.refreshButton.addEventListener('click',"),
    rendererSource.indexOf("els.minButton.addEventListener('click',"));
  const state = { breakdown: 'home', period: 'today', settings: { sessionTitlesEnabled: true, allTimeSince: '2024-01-01' } };
  const calendar = { today: '2026-11-30' };
  let renders = 0;
  let refresh;
  const context = {
    state, clientRowTracked: () => true,
    fixedPeriodTodayKey: () => calendar.today,
    fixedPeriodRangesApi: { isDerived: period => period === 'last7days' },
    console: { log() {} },
    els: { refreshButton: { addEventListener: (_type, handler) => { refresh = handler; } } },
    refreshStats() {},
    statsRenderScheduler: { request: () => { renders += 1; } },
    window: { tokenMonitor: { listReasonixSessions } }
  };
  const request = vm.runInNewContext(`${source}\n${refreshHandler}\n() => reasonixSessionList`, context);
  return { state, calendar, load: context.loadReasonixSessionList, refresh, request, renders: () => renders };
}

test('Reasonix loads on a Sessions visit and reloads once when the local day changes', async () => {
  let calls = 0;
  const { state, calendar, load, renders } = reasonixSessionListHarness(async () => {
    calls += 1;
    return {};
  });
  load();
  assert.equal(calls, 0);
  state.breakdown = 'session';
  load();
  load();
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(renders(), 1);
  calendar.today = '2026-12-01';
  state.openSession = {};
  load();
  assert.equal(calls, 1, 'an open detail does not trigger a list read');
  state.openSession = null;
  load();
  load();
  assert.equal(calls, 2, 'the first list render on the new day reloads once');
  state.settings.allTimeSince = '2025-01-01';
  load();
  assert.equal(calls, 3);
  state.breakdown = 'home';
  load();
  state.breakdown = 'session';
  load();
  assert.equal(calls, 4);
});

test('Reasonix marks a failed list read and retries on Refresh', async () => {
  let calls = 0;
  const emptyPeriods = { today: {}, month: {}, allTime: {} };
  const { state, load, refresh, request, renders } = reasonixSessionListHarness(async () => {
    calls += 1;
    if (calls === 1) throw new Error('worker timed out');
    return emptyPeriods;
  });
  state.breakdown = 'session';
  load();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(request().failed, true);
  assert.equal(renders(), 1, 'the failure prompts a repaint');
  load();
  load();
  assert.equal(calls, 1, 'ordinary repaints do not retry a failed read');

  refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.notEqual(request().failed, true);
  assert.equal(request().periods, emptyPeriods);
  assert.equal(renders(), 2);
});

function registerSessionDetailHandler(settings, readSessionDetailForPlatform) {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const source = main.slice(main.indexOf("  ipcMain.handle('session:getDetail'"),
    main.indexOf("  ipcMain.handle('stream:status'"));
  let handle;
  vm.runInNewContext(source, {
    ipcMain: { handle: (_name, handler) => { handle = handler; } },
    settings,
    readSessionDetailForPlatform,
    lookupModelPricing: () => null
  });
  return handle;
}

test('Session detail IPC takes Codex and Antigravity roots from current main-process settings', () => {
  const settings = { customScanPaths: { codex: ['/configured'], antigravity: ['/configured-antigravity'] } };
  const handle = registerSessionDetailHandler(settings, args => args);
  const request = { client: 'codex', sessionId: 'session', customScanPaths: { codex: ['/renderer-supplied'] } };
  assert.deepEqual(handle(null, request).customScanPaths.codex, ['/configured']);
  settings.customScanPaths.codex = ['/newly-configured'];
  assert.deepEqual(handle(null, request).customScanPaths.codex, ['/newly-configured']);
  const antigravity = { ...request, client: 'antigravity', customScanPaths: { antigravity: ['/renderer-supplied'] } };
  assert.deepEqual(handle(null, antigravity).customScanPaths.antigravity, ['/configured-antigravity']);
  assert.equal(handle(null, { ...request, client: 'pi' }).customScanPaths, undefined);
});

test('Session detail IPC opens the Claude transcript titled from a settings-only scan path', async (t) => {
  const { readSessionDetailForPlatform } = require('../../src/shared/sessionDetailResolver');
  const { applySessionMetadata } = require('../../src/shared/sessionMetadata');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-claude-detail-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const primary = path.join(home, '.claude');
  const extra = path.join(home, '.claude-team');
  const settings = { customScanPaths: { claude: [extra] } };
  const env = { ...process.env, CLAUDE_CONFIG_DIR: primary, TOKSCALE_EXTRA_DIRS: '' };
  const sessionId = 'claude-team-ipc';
  const title = 'Team session title';
  const prompt = 'Review the team transcript';
  function writeTranscript(root, text) {
    const dir = path.join(root, 'projects', '-team-project');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), [
      { type: 'user', message: { content: text } },
      { type: 'assistant', message: { usage: { input_tokens: 10, output_tokens: 5 } } },
      { type: 'custom-title', customTitle: title }
    ].map(record => JSON.stringify(record)).join('\n') + '\n');
  }
  writeTranscript(extra, prompt);

  const row = { client: 'claude', sessionId, totalTokens: 15 };
  applySessionMetadata({ allTime: { sessions: { [`claude:${sessionId}`]: row } } }, home, {
    env, customScanPaths: settings.customScanPaths, readT3Meta: () => new Map(), resolveProjects: false
  });
  assert.equal(row.title, title);

  class FixtureWorker extends Worker {
    constructor(workerPath, options) {
      super(workerPath, { ...options, env });
    }
  }
  const handle = registerSessionDetailHandler(settings,
    (args, deps) => readSessionDetailForPlatform(args, { ...deps, Worker: FixtureWorker }));
  const request = { client: 'claude', sessionId, period: 'total', customScanPaths: { claude: [primary] } };
  const detail = await handle(null, request);
  assert.equal(detail.found, true);
  assert.deepEqual(detail.exchanges.map(exchange => exchange.promptPreview), [prompt]);
  assert.equal(detail.exchanges[0].tokens.output, 5);

  writeTranscript(primary, 'Primary transcript');
  const primaryDetail = await handle(null, request);
  assert.equal(primaryDetail.exchanges[0].promptPreview, 'Primary transcript');
});

test('Reasonix list IPC does not reuse a worker read started before midnight', async () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const source = main.slice(main.indexOf('  let reasonixSessionRead;'),
    main.indexOf("  ipcMain.handle('session:getDetail'"));
  const reads = [];
  let today = '2026-11-30';
  let list;
  const sender = {};
  vm.runInNewContext(source, {
    ipcMain: { handle: (_name, handler) => { list = handler; } },
    mainWindow: { webContents: sender },
    settings: { clients: ['reasonix'] },
    clientsCsvForSetting: clients => clients,
    trackedClientSet: clients => new Set(clients),
    fixedPeriodRangesApi: { localDayKey: () => today },
    latestStats: null,
    projectModelAliasSessions: (_stats, rows) => rows,
    runSessionDetailWorker() {
      const read = deferred();
      reads.push(read);
      return read.promise;
    }
  });

  const previous = list({ sender });
  today = '2026-12-01';
  const current = list({ sender });
  assert.equal(reads.length, 2);
  reads[0].resolve({ today: { previous: {} } });
  assert.deepEqual(Object.keys((await previous).today), ['previous']);

  const concurrent = list({ sender });
  assert.equal(reads.length, 2, 'only reads on the same local day are shared');
  reads[1].resolve({ today: { current: {} } });
  assert.deepEqual(Object.keys((await current).today), ['current']);
  assert.deepEqual(Object.keys((await concurrent).today), ['current']);
});

test('Reasonix detail stays on demand even if ordinary stats contain a matching row', async () => {
  const { sessionRowDetailAvailable } = require('../../src/electron/renderer/sessionRows');
  assert.equal(sessionRowDetailAvailable({ client: 'reasonix' }), false);
  assert.equal(sessionRowDetailAvailable({ client: 'reasonix', sessionDetailAvailable: true }), true);
  let reads = 0;
  const { openSessionDetail, refreshOpenSessionDetail, state } = sessionDetailHarness(async () => {
    reads += 1;
    return { found: true };
  });
  await openSessionDetail({ client: 'reasonix', sessionId: 'reasonix:session' });
  state.stats = { periods: { today: { sessions: { 'reasonix:reasonix:session': { totalTokens: 100 } } } } };
  await refreshOpenSessionDetail();
  assert.equal(reads, 1);
});

for (const scenario of ['catch-up', 'hover', 'unchanged', 'hidden', 'closed', 'replaced', 'initial failure', 'initial rejection', 'catch-up failure', 'catch-up rejection']) {
  test(`first detail IPC catches the final stats push without another tick: ${scenario}`, async () => {
    const initialRead = deferred();
    let reads = 0;
    const { openSessionDetail, refreshOpenSessionDetail, context, renders, state } = sessionDetailHarness(async () => {
      reads += 1;
      if (reads === 1) return initialRead.promise;
      if (scenario === 'catch-up rejection') throw new Error('read failed');
      if (scenario === 'catch-up failure') return { found: false, error: 'read-failed' };
      return { found: true, marker: 200 };
    });
    const sessions = { 'claude:s': { totalTokens: 100, costUsd: 1 } };
    state.stats = { periods: { today: { sessions } } };
    const opening = openSessionDetail({ client: 'claude', sessionId: 's', sessionCost: 1 });
    const request = state.openSession;
    if (scenario !== 'unchanged') sessions['claude:s'] = { totalTokens: 200, costUsd: 2 };
    // The only external refresh occurs while initial detail is still null.
    await refreshOpenSessionDetail();
    assert.equal(reads, 1);
    if (scenario === 'hover') context.sessionTooltipShouldHoldRender = () => true;
    if (scenario === 'hidden') context.visibleStatsSurface = () => 'other';
    if (scenario === 'closed') state.openSession = null;
    if (scenario === 'replaced') state.openSession = { kind: 'session', detail: null };
    if (scenario === 'initial rejection') initialRead.reject(new Error('read failed'));
    else initialRead.resolve(scenario === 'initial failure' ? { found: false, error: 'read-failed' } : { found: true, marker: 100 });
    await opening;
    await new Promise(resolve => setImmediate(resolve));
    const shouldCatchUp = ['catch-up', 'hover', 'catch-up failure', 'catch-up rejection'].includes(scenario);
    assert.equal(reads, shouldCatchUp ? 2 : 1);
    if (shouldCatchUp) {
      const succeeded = scenario === 'catch-up' || scenario === 'hover';
      assert.equal(request.detail.marker, succeeded ? 200 : 100);
      assert.equal(request.liveSignature, JSON.stringify(succeeded ? [200, 2] : [100, 1]));
      assert.equal(request.detailLiveBusy, false);
      assert.equal(renders.at(-1).detail.marker, succeeded ? 200 : 100);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(reads, 2, 'a failed catch-up does not spin');
    }
    if (scenario === 'closed' || scenario === 'replaced') assert.equal(renders.length, 1, 'stale initial reads cannot paint');
    if (scenario === 'hidden') {
      context.sessionTooltipShouldHoldRender = () => false;
      context.visibleStatsSurface = () => 'main';
      await refreshOpenSessionDetail(); // Existing leave/visibility catch-up, not a stats tick.
      assert.equal(reads, 2);
      assert.equal(request.detail.marker, 200);
    }
  });
}

test('an open session detail re-reads only when its usage moved, including while a label is being read', async () => {
  const requests = [];
  const pending = [];
  let holdRead = false;              // defer the next getSessionDetail by hand
  const { openSessionDetail, refreshOpenSessionDetail, context, renders, state } = sessionDetailHarness((args) => {
    requests.push(args);
    if (!holdRead) return Promise.resolve({ found: true, marker: requests.length });
    const job = deferred();
    pending.push(job);
    return job.promise;
  });
  state.stats = { periods: { today: { sessions: { 'claude:s': { client: 'claude', totalTokens: 100, costUsd: 0.5 } } } } };

  // A stats push that lands while the first read is still in flight has to stay
  // unseen: writing it off against the older response would freeze the page.
  holdRead = true;
  const opening = openSessionDetail({ client: 'claude', sessionId: 's', sessionCost: 0.5, title: 'Session' });
  state.stats.periods.today.sessions['claude:s'] = { client: 'claude', totalTokens: 150, costUsd: 0.75 };
  holdRead = false;
  pending[0].resolve({ found: true, marker: 1 });
  await opening;
  await new Promise(resolve => setImmediate(resolve));

  // The push is re-read without another tick, priced from the live row.
  assert.equal(requests.length, 2, 'a push that landed mid-flight is re-read');
  assert.equal(requests[1].sessionCost, 0.75);
  assert.equal(state.openSession.detail.marker, 2);
  assert.equal(renders.at(-1).preserveScroll, true, 'a live re-read keeps the reading position');

  // Caught up with the row, so an idle tick reads nothing.
  await refreshOpenSessionDetail();
  assert.equal(requests.length, 2, 'unchanged usage does not re-read the transcript');

  // A rebuild replaces every row node, so a hover defers it to a later tick.
  state.stats.periods.today.sessions['claude:s'] = { client: 'claude', totalTokens: 400, costUsd: 2 };
  context.sessionTooltipShouldHoldRender = () => true;
  await refreshOpenSessionDetail();
  assert.equal(requests.length, 3, 'hover does not defer an in-place update');
  context.sessionTooltipShouldHoldRender = () => false;
  await refreshOpenSessionDetail();
  assert.equal(requests.length, 3);
  assert.equal(state.openSession.detail.marker, 3);

  // A hover that starts mid-flight defers only the paint, not the read.
  state.stats.periods.today.sessions['claude:s'] = { client: 'claude', totalTokens: 500, costUsd: 2.5 };
  holdRead = true;
  const inFlight = refreshOpenSessionDetail();
  context.sessionTooltipShouldHoldRender = () => true;
  pending[1].resolve({ found: true, marker: 4 });
  await inFlight;
  holdRead = false;
  assert.equal(state.openSession.detail.marker, 4, 'the read still lands');
  assert.equal(renders.at(-1).detail.marker, 4, 'the paint also lands during hover');
  context.sessionTooltipShouldHoldRender = () => false;
  await refreshOpenSessionDetail();
  assert.equal(requests.length, 4, 'the deferred paint does not read again');
  assert.equal(renders.at(-1).detail.marker, 4);

  // A reply that arrives after the page is closed must not repaint it.
  state.stats.periods.today.sessions['claude:s'] = { client: 'claude', totalTokens: 600, costUsd: 3 };
  holdRead = true;
  const closing = refreshOpenSessionDetail();
  assert.equal(requests.length, 5);
  const rendersBeforeClose = renders.length;
  state.openSession = null;
  pending[2].resolve({ found: true, marker: 5 });
  await closing;
  assert.equal(renders.length, rendersBeforeClose, 'a closed page is not repainted');
});

for (const failureMode of ['resolved', 'rejected']) {
  test(`a final detail catch-up stops after a ${failureMode} failure and allows a later retry`, async () => {
    const reading = deferred();
    let reads = 0;
    const { openSessionDetail, refreshOpenSessionDetail, context, renders, state } = sessionDetailHarness(async () => {
      reads += 1;
      if (reads === 1) return { found: true, marker: 100 };
      if (reads === 2) return reading.promise;
      if (reads === 3) {
        if (failureMode === 'rejected') throw new Error('read failed');
        return { found: false, error: 'read-failed' };
      }
      return { found: true, marker: 300 };
    });
    const sessions = { 'claude:s': { totalTokens: 100, costUsd: 1 } };
    state.stats = { periods: { today: { sessions } } };
    await openSessionDetail({ client: 'claude', sessionId: 's', sessionCost: 1 });
    sessions['claude:s'] = { totalTokens: 200, costUsd: 2 };
    const inFlight = refreshOpenSessionDetail();
    context.sessionTooltipShouldHoldRender = () => true;
    sessions['claude:s'] = { totalTokens: 300, costUsd: 3 };
    await refreshOpenSessionDetail();
    context.sessionTooltipShouldHoldRender = () => false;
    await refreshOpenSessionDetail();
    assert.equal(reads, 2, 'leave while busy does not overlap reads');
    reading.resolve({ found: true, marker: 200 });
    await inFlight;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 3, 'the successful 200 read attempts the final 300 reading once');
    assert.equal(state.openSession.detail.marker, 200);
    assert.equal(state.openSession.liveSignature, JSON.stringify([200, 2]));
    assert.equal(state.openSession.sessionCost, 2);
    assert.equal(state.openSession.detailLiveBusy, false);
    assert.deepEqual(renders.filter(render => render.detail).map(render => render.detail.marker), [100, 200]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 3, 'a failed catch-up must not automatically retry');
    await refreshOpenSessionDetail();
    assert.equal(reads, 4);
    assert.equal(state.openSession.detail.marker, 300);
    assert.equal(state.openSession.liveSignature, JSON.stringify([300, 3]));
    assert.equal(state.openSession.sessionCost, 3);
    await refreshOpenSessionDetail();
    assert.equal(reads, 4, 'successful recovery suppresses idle reads');
  });
}

for (const [label, failure] of [
  ['read-failed', { found: false, error: 'read-failed', exchanges: [] }],
  ['line-too-large', { found: false, error: 'line-too-large', exchanges: [] }],
  ['not-found', { found: false, exchanges: [] }],
  ['empty payload', null]
]) {
  test(`live detail retains its last good reading and retries a resolved ${label}`, async () => {
    const initial = { found: true, exchanges: [], marker: 'initial' };
    const recovered = { found: true, exchanges: [], marker: 'recovered' };
    let reads = 0;
    const { openSessionDetail, refreshOpenSessionDetail, renders, state } = sessionDetailHarness(async () => {
      reads += 1;
      return [initial, failure, recovered][reads - 1];
    });
    state.stats = { periods: { today: { sessions: { 'claude:s': { totalTokens: 100, costUsd: 1 } } } } };
    await openSessionDetail({ client: 'claude', sessionId: 's', sessionCost: 1 });
    const signature = state.openSession.liveSignature;
    const paints = renders.length;
    state.stats.periods.today.sessions['claude:s'] = { totalTokens: 200, costUsd: 2 };
    await refreshOpenSessionDetail();
    assert.strictEqual(state.openSession.detail, initial);
    assert.equal(state.openSession.sessionCost, 1);
    assert.equal(state.openSession.liveSignature, signature);
    assert.equal(state.openSession.detailLiveBusy, false);
    assert.equal(renders.length, paints, 'a resolved failure must not replace the visible reading');
    await refreshOpenSessionDetail();
    assert.equal(reads, 3, 'unchanged usage still retries the failed reading');
    assert.strictEqual(state.openSession.detail, recovered, 'a successful empty exchange list is valid');
    assert.equal(state.openSession.sessionCost, 2);
    assert.notEqual(state.openSession.liveSignature, signature);
    assert.strictEqual(renders.at(-1).detail, recovered);
    await refreshOpenSessionDetail();
    assert.equal(reads, 3, 'successful recovery restores idle read suppression');
  });
}

test('live detail anchors the visible turn across growth and exchange reordering', () => {
  const container = {
    children: [], scrollTop: 0, clientTop: 0,
    classList: { add() {}, remove() {} },
    getBoundingClientRect: () => ({ top: 20 }),
    replaceChildren(...nodes) { this.children = nodes; this.scrollTop = 0; },
    append(node) { this.children.push(node); }
  };
  function exchangeNode(row, max, expanded) {
    const headerHeight = 40;
    const turnHeights = expanded ? (row.turnHeights || row.turns.map(() => 40)) : [];
    const exchange = {
      dataset: { exchangeKey: row.key },
      classList: { contains: value => value === 'expanded' && expanded },
      height: headerHeight + turnHeights.reduce((sum, height) => sum + height, 0)
    };
    function rect(offset, height) {
      const index = container.children.indexOf(exchange);
      const above = container.children.slice(0, index).reduce((sum, node) => sum + node.height, 0);
      const top = 20 + above + offset - container.scrollTop;
      return { top, bottom: top + height };
    }
    const header = { dataset: {}, getBoundingClientRect: () => rect(0, headerHeight) };
    const turns = turnHeights.map((height, index) => ({
      dataset: { key: `turn:${index}` },
      getBoundingClientRect: () => rect(headerHeight + turnHeights.slice(0, index).reduce((sum, value) => sum + value, 0), height)
    }));
    exchange.getBoundingClientRect = () => rect(0, exchange.height);
    exchange.querySelector = () => header;
    exchange.querySelectorAll = () => turns;
    return exchange;
  }
  const context = {
    rendererDom,
    els: { sessionToolFilter: {classList: container.classList}, breakdown: { classList: container.classList }, sessionDetail: container,
      sessionDetailHead: { classList: container.classList, replaceChildren() {}, append() {} } },
    state: { detailSort: 'time', openSession: {} },
    document: { createElement: () => ({ children: [], get childNodes() { return this.children; }, append(...nodes) { this.children.push(...nodes); }, addEventListener() {} }) },
    t: () => '', sessionDetailBackButton: () => ({}), toggleDetailSort() {},
    sessionRowsApi: { sessionDetailIdLabel: () => '' },
    sessionDetailApi: { exchangeRows: detail => detail.exchanges }, exchangeNode
  };
  const start = rendererSource.indexOf('function renderSessionDetail(');
  const end = rendererSource.indexOf('function sessionDetailTitle(', start);
  vm.runInNewContext(`${backArrowSource}${rendererSource.slice(start, end)}\nglobalThis.render = renderSessionDetail;`, context);
  const active = { key: 'active', startTime: 111, value: 100, turnHeights: Array(10).fill(40) };
  const older = { key: 'older', startTime: 100, value: 10, turnHeights: [] };
  container.children = [exchangeNode(active, 100, true), exchangeNode(older, 100, false)];
  container.scrollTop = 160; // Inside turn #4 of the expanded exchange.

  active.turnHeights.push(80);
  context.render({ detail: { exchanges: [active, older] }, preserveScroll: true });
  assert.equal(container.scrollTop, 160, 'a reply appended below the reader does not move them');
  assert.equal(container.children[0].classList.contains('expanded'), true);

  const newer = { key: 'newer', startTime: 222, value: 200, turnHeights: [] };
  context.render({ detail: { exchanges: [newer, active, older] }, preserveScroll: true });
  assert.equal(container.scrollTop, 200, 'an exchange inserted above shifts only by its own height');

  context.state.detailSort = 'tokens';
  context.render({ detail: { exchanges: [active, newer, older] }, preserveScroll: true });
  assert.equal(container.scrollTop, 160, 'a reorder preserves the same turn even with unchanged total height');

  container.scrollTop = 15;
  context.render({ detail: { exchanges: [newer, active, older] }, preserveScroll: true });
  assert.equal(container.scrollTop, 55, 'a partially visible exchange header is also anchored');

  container.scrollTop = 0;
  context.render({ detail: { exchanges: [active, newer, older] }, preserveScroll: true });
  assert.equal(container.scrollTop, 0, 'the top stays at the top to expose incoming activity');

  context.sessionDetailApi = { exchangeRows };
  for (const startedAt of ['2026-10-13T10:00:00Z', '', 'invalid']) {
    for (const repeatedPrompt of [false, true]) {
      context.state.detailSort = 'time';
      const makeExchange = promptPreview => ({
        startedAt, promptPreview, tokens: { total: 10 }, turnCount: 10,
        turns: Array.from({ length: 10 }, () => ({ tokens: { total: 1 } }))
      });
      const detail = { exchanges: [makeExchange('First prompt'), makeExchange(repeatedPrompt ? 'First prompt' : 'Second prompt')] };
      const rows = exchangeRows(detail);
      const readingKey = rows[1].key;
      assert.notEqual(rows[0].key, readingKey, 'equal or missing times and repeated prompts still have distinct keys');
      context.render({ detail });
      container.children[1] = exchangeNode(rows[1], 10, true);
      container.scrollTop = 160;
      const reading = () => container.children.find(node => node.dataset.exchangeKey === readingKey);
      const offset = () => reading().querySelectorAll('.detail-turn')[2].getBoundingClientRect().top;
      const before = offset();
      const checkReading = () => {
        assert.deepEqual(container.children.filter(node => node.classList.contains('expanded')).map(node => node.dataset.exchangeKey), [readingKey]);
        assert.equal(offset(), before, 'the same reply remains at the same viewport position');
      };
      context.render({ detail, preserveScroll: true });
      checkReading();

      detail.exchanges[1].turns.push({ tokens: { total: 1 } });
      detail.exchanges[1].tokens.total += 1;
      context.render({ detail, preserveScroll: true });
      checkReading();

      const appended = makeExchange('First prompt');
      appended.tokens.total = 50;
      detail.exchanges.push(appended);
      context.render({ detail, preserveScroll: true });
      checkReading();
      assert.equal(new Set(exchangeRows(detail).map(row => row.key)).size, 3);

      detail.exchanges[0].tokens.total = 100;
      context.state.detailSort = 'tokens';
      context.render({ detail, preserveScroll: true });
      checkReading();
    }
  }
});
