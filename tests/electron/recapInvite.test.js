// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRecapInvite, normalizeRecapYear, recapSeasonYear } = require('../../src/electron/dashboard/recapInvite.mts');
const { create, createPicture, visibleTints } = require('../../src/electron/renderer/recapInvite');
const { shouldShowFirstLaunchOnboarding } = require('../../src/electron/onboardingState.mts');
const { createWidgetInvites } = require('../../src/electron/widgetInvites.mts');
const { MESSAGES } = require('../../src/electron/renderer/i18n');

/** @param {string} from @param {number} count */
const activeDays = (from, count) => Array.from({ length: count }, (_, i) => ({
  date: new Date(Date.parse(`${from}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10), tokens: 1000, cost: 1
}));

/** @param {{ todayKey: string, history?: any, seen?: string, later?: string, opens?: boolean }} options */
function invitation({ todayKey, history = null, seen = '', later = '', opens = true }) {
  const settings = { recapSeenYear: seen, recapLaterYear: later };
  const calls = { reads: 0, saves: 0, settled: 0 };
  const day = { key: todayKey };
  const source = { id: 'one', history };
  const invite = createRecapInvite({
    getSettings: () => settings,
    recordYear: (key, year) => { settings[key] = year; calls.saves += 1; },
    getTodayKey: () => day.key,
    getHistorySource: () => source.id,
    getHistory: async () => { calls.reads += 1; if (source.history instanceof Error) throw source.history; return source.history; },
    openRecap: () => opens,
    onSettled: () => { calls.settled += 1; }
  });
  return { invite, settings, calls, day, source };
}

test('the invitation season runs from 15 December through January and names the year it looks back on', () => {
  assert.deepEqual(['2026-12-14', '2026-12-15', '2026-12-31', '2027-01-01', '2027-01-31', '2027-02-01', '2027-07-20'].map(recapSeasonYear),
    [null, '2026', '2026', '2026', '2026', null, null]);
});

test('history is read only in season and only until the year has been seen', async () => {
  const history = { daily: activeDays('2026-03-01', 60), summary: { activeDaysComplete: true } };
  const off = invitation({ todayKey: '2026-11-20', history });
  assert.equal(await off.invite.due(), null);
  const seen = invitation({ todayKey: '2026-12-24', history, seen: '2026' });
  assert.equal(await seen.invite.due(), null);
  assert.deepEqual([off.calls.reads, seen.calls.reads], [0, 0]);

  const now = invitation({ todayKey: '2026-12-24', history, seen: '2025' });
  assert.deepEqual(await now.invite.due(), { year: '2026', as: 'dialog' });
  now.invite.seen();
  now.invite.seen();
  assert.deepEqual([now.settings.recapSeenYear, now.calls.saves, now.calls.settled, await now.invite.due()], ['2026', 1, 1, null]);
});

test('after "Later" the year stays on offer as a card until it is seen or January ends', async () => {
  const history = { daily: activeDays('2026-01-01', 365), summary: { activeDaysComplete: true } };
  const put = invitation({ todayKey: '2026-12-24', history, later: '2025' });
  assert.deepEqual(await put.invite.due(), { year: '2026', as: 'dialog' }, 'last season does not count');
  put.invite.later();
  assert.deepEqual([put.settings.recapLaterYear, put.calls.saves, put.calls.settled], ['2026', 1, 0]);
  assert.deepEqual(await put.invite.due(), { year: '2026', as: 'card' });
  assert.equal(put.calls.reads, 1, 'the card does not read the history again that day');

  put.day.key = '2027-01-31';
  assert.deepEqual(await put.invite.due(), { year: '2026', as: 'card' });
  assert.equal(put.calls.reads, 2, 'another day may no longer be able to show the year');
  put.day.key = '2027-02-01';
  assert.equal(await put.invite.due(), null);

  const seen = invitation({ todayKey: '2026-12-24', history, later: '2026' });
  seen.invite.seen();
  assert.deepEqual([await seen.invite.due(), seen.calls.settled], [null, 1]);
});

test('a year with too little to tell, or one the January recap cannot show whole, is not offered', async () => {
  const few = invitation({ todayKey: '2026-12-24', history: { daily: activeDays('2026-12-10', 6), summary: { activeDaysComplete: true } } });
  assert.deepEqual([await few.invite.due(), await few.invite.due(), few.calls.reads], [null, null, 1], 'a day is over before the answer can change');
  few.day.key = '2026-12-25';
  await few.invite.due();
  assert.equal(few.calls.reads, 2);
  for (const history of [new Error('offline'), { daily: [], summary: {} }]) {
    const pending = invitation({ todayKey: '2026-12-24', history });
    assert.deepEqual([await pending.invite.due(), await pending.invite.due(), pending.calls.reads], [null, null, 2], 'nothing to judge yet, so it looks again');
  }

  const daily = activeDays('2026-06-01', 200);
  const whole = { daily, monthly: [], summary: { activeDaysComplete: true } };
  assert.deepEqual(await invitation({ todayKey: '2027-01-05', history: whole }).invite.due(), { year: '2026', as: 'dialog' });
  const missingDays = { daily, monthly: [{ month: '2026-02', tokens: 9_000_000 }], summary: {} };
  assert.equal(await invitation({ todayKey: '2027-01-05', history: missingDays }).invite.due(), null);
});

test('another history source is judged on its own, the same day', async () => {
  const year = { daily: activeDays('2026-03-01', 60), summary: { activeDaysComplete: true } };
  const nothing = { daily: [], summary: {} };
  const switched = invitation({ todayKey: '2026-12-24', history: year, later: '2026' });
  assert.deepEqual(await switched.invite.due(), { year: '2026', as: 'card' });
  Object.assign(switched.source, { id: 'two', history: nothing });
  assert.equal(await switched.invite.due(), null, 'an empty Hub, or History turned off, has no recap to offer');
  Object.assign(switched.source, { id: 'three', history: year });
  assert.deepEqual(await switched.invite.due(), { year: '2026', as: 'card' });

  const during = invitation({ todayKey: '2026-12-24', history: year });
  const asked = during.invite.due();
  Object.assign(during.source, { id: 'two', history: nothing });
  assert.equal(await asked, null, 'the answer belongs to the source it was asked of');
  assert.equal(await during.invite.due(), null);
});

test('a recap that could not open stays on offer', () => {
  const blocked = invitation({ todayKey: '2026-12-24', opens: false });
  assert.equal(blocked.invite.open(), false);
  assert.equal(blocked.settings.recapSeenYear, '');
  const opened = invitation({ todayKey: '2026-12-24' });
  assert.equal(opened.invite.open(), true);
  assert.equal(opened.settings.recapSeenYear, '2026');
  assert.deepEqual(['2026', 2026, '', null, 'soon', '20260'].map(normalizeRecapYear), ['2026', '2026', '', '', '', '']);
});

function widget({ due = /** @type {any} */ ({ year: '2026', as: 'dialog' }), opens = true } = {}) {
  /** @type {string[]} */
  const calls = [];
  const page = { clear: true, time: 0, source: 'one', due, kind: '', settle: (kind = 'recap') => { void kind; } };
  /** @type {any} */
  const dialog = Object.assign(new EventTarget(), {
    open: false,
    returnValue: '',
    showModal() { this.open = true; calls.push('shown'); },
    /** @param {string} [value] */
    close(value) { if (value !== undefined) this.returnValue = value; this.open = false; dialog.dispatchEvent(new Event('close')); }
  });
  const [play, later, cardPlay, cardDismiss] = Array.from({ length: 4 }, () => new EventTarget());
  /** @type {any} */
  const card = { hidden: true };
  /** @param {string} name */
  const picture = (name) => ({ show: (/** @type {string} */ year) => { calls.push(`${name} ${year}`); }, hide() {} });
  /** @type {any} */
  const deps = {
    dialog, dialogPicture: picture('dialog'), play, later,
    present: (/** @type {string} */ kind) => { page.kind = kind; },
    card, cardPicture: picture('card'), cardPlay, cardDismiss,
    api: {
      due: async () => { calls.push('due'); return page.due && { kind: 'recap', ...page.due }; },
      open: async (/** @type {string} */ kind) => { calls.push(kind === 'recap' ? 'open' : 'board'); if (opens) page.settle(kind); return opens; },
      leaderboardShown: () => calls.push('board shown'),
      later: () => calls.push('later'),
      seen: (/** @type {string} */ kind) => { calls.push(kind + ' seen'); page.settle(kind); },
      onSettled: (/** @type {(kind: string) => void} */ callback) => { page.settle = (kind = 'recap') => callback(kind); }
    },
    isClear: () => page.clear, historySource: () => page.source, now: () => page.time
  };
  return { ...create(deps), calls, page, dialog, play, later, card, cardPlay, cardDismiss };
}

/** @param {import('node:test').TestContext} t @param {ReturnType<typeof widget>} w */
async function settle(t, w) {
  const done = w.consider();
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(600);
  await done;
}

test('the dialog opens once; playing it leaves nothing on Home', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const played = widget();
  await settle(t, played);
  await played.consider();
  played.play.dispatchEvent(new Event('click'));
  await played.consider();
  assert.deepEqual(played.calls, ['due', 'shown', 'dialog 2026', 'open']);
  assert.equal(played.card.hidden, true);
});

test('"Later", Escape and collapsing to the bubble hand over to the card on Home', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const leave of [
    (/** @type {ReturnType<typeof widget>} */ w) => w.later.dispatchEvent(new Event('click')),
    (/** @type {ReturnType<typeof widget>} */ w) => w.dialog.close(),
    (/** @type {ReturnType<typeof widget>} */ w) => w.putAside()
  ]) {
    const w = widget();
    await settle(t, w);
    assert.equal(w.card.hidden, true, 'never both at once');
    leave(w);
    await w.consider();
    assert.deepEqual(w.calls, ['due', 'shown', 'dialog 2026', 'card 2026', 'later']);
    assert.equal(w.card.hidden, false);
    w.putAside();
    assert.equal(w.calls.length, 5, 'nothing left to put aside');
  }
});

test('the card goes once the recap has opened, it is dismissed, or its season ends', async () => {
  const offer = { year: '2026', as: 'card' };
  const played = widget({ due: offer });
  await played.consider();
  assert.deepEqual([played.card.hidden, played.calls], [false, ['due', 'card 2026']]);
  played.cardPlay.dispatchEvent(new Event('click'));
  assert.equal(played.card.hidden, true);

  const blocked = widget({ due: offer, opens: false });
  await blocked.consider();
  blocked.cardPlay.dispatchEvent(new Event('click'));
  assert.equal(blocked.card.hidden, false, 'nothing opened, so it can be tried again');

  const dismissed = widget({ due: offer });
  await dismissed.consider();
  dismissed.cardDismiss.dispatchEvent(new Event('click'));
  assert.deepEqual([dismissed.card.hidden, dismissed.calls.at(-1)], [true, 'recap seen']);

  const over = widget({ due: offer });
  await over.consider();
  over.page.time = 10 * 60_000;
  await over.consider();
  assert.deepEqual(over.calls, ['due', 'card 2026', 'due'], 'a card that stays is not drawn again');
  over.page.due = null;
  over.page.time *= 2;
  await over.consider();
  assert.equal(over.card.hidden, true);
});

test('watching the recap from the tray or the Dashboard withdraws the invitation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const open = widget();
  await settle(t, open);
  open.page.settle();
  assert.deepEqual([open.dialog.open, open.card.hidden, open.calls], [false, true, ['due', 'shown', 'dialog 2026']], 'not taken for "Later"');

  const opening = widget();
  const done = opening.consider();
  await Promise.resolve(); await Promise.resolve();
  opening.page.settle();
  t.mock.timers.tick(600);
  await done;
  assert.deepEqual(opening.calls, ['due'], 'nor does it open afterwards');
});

test('the invitation waits for a clear page and does not ask main on every paint', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const busy = widget();
  busy.page.clear = false;
  await busy.consider();
  assert.deepEqual(busy.calls, []);
  busy.page.clear = true;
  const opening = busy.consider();
  await Promise.resolve(); await Promise.resolve();
  busy.page.clear = false;
  t.mock.timers.tick(600);
  await opening;
  assert.deepEqual(busy.calls, ['due'], 'something opened while the page settled');
  busy.page.clear = true;
  const again = busy.consider();
  t.mock.timers.tick(600);
  await again;
  assert.deepEqual(busy.calls, ['due', 'shown', 'dialog 2026'], 'the answer is kept, not asked for again');

  const moved = widget();
  const switching = moved.consider();
  await Promise.resolve(); await Promise.resolve();
  moved.page.source = 'two';
  moved.page.due = null;
  t.mock.timers.tick(600);
  await switching;
  await moved.consider();
  assert.deepEqual(moved.calls, ['due', 'due'], 'the history source changed while the page settled');

  const early = widget({ due: null });
  await early.consider();
  await early.consider();
  early.page.time = 10 * 60_000;
  await early.consider();
  assert.deepEqual(early.calls, ['due', 'due']);
  early.page.source = 'two';
  await early.consider();
  await early.consider();
  assert.deepEqual(early.calls, ['due', 'due', 'due'], 'another history source is asked about at once');
});

test('a picture is wiped to its last pixel when the display scale leaves half of one', (t) => {
  /** @type {number[]} */
  const wiped = [];
  const context = () => {
    let scale = 1;
    return {
      canvas: /** @type {any} */ (null),
      setTransform: (/** @type {number} */ x) => { scale = x; },
      clearRect: (/** @type {number} */ _x, /** @type {number} */ _y, /** @type {number} */ width) => { wiped.push(width * scale); },
      measureText: () => ({ width: 10, actualBoundingBoxAscent: 5 }),
      getImageData: (/** @type {number} */ _x, /** @type {number} */ _y, /** @type {number} */ w, /** @type {number} */ h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      fillText() {}, beginPath() {}, arc() {}, fill() {}
    };
  };
  const page = context();
  /** @type {any} */
  const canvas = { clientWidth: 150, clientHeight: 64, getContext: () => page, setAttribute() {} };
  class Observer { observe() {} }
  const globals = {
    window: { devicePixelRatio: 1.75 },
    document: { documentElement: {}, createElement: () => ({ getContext: context }) },
    getComputedStyle: () => ({ color: 'rgb(255, 255, 255)', fontFamily: 'sans-serif' }),
    ResizeObserver: Observer, MutationObserver: Observer, cancelAnimationFrame() {}
  };
  const before = Object.keys(globals).map((name) => /** @type {const} */ ([name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  t.after(() => { for (const [name, was] of before) { if (was) Object.defineProperty(globalThis, name, was); else Reflect.deleteProperty(globalThis, name); } });
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  createPicture(canvas, { getColors: () => [], reduceMotion: () => true }).show('2026');
  assert.equal(canvas.width, 263);
  assert.ok(wiped.length > 0 && wiped.every((width) => width >= canvas.width), `wiped ${wiped} of ${canvas.width}`);
});

test('tool colours that would vanish into the page are left out', () => {
  const tools = ['#d97757', '#ffffff', '#101010'];
  assert.deepEqual(visibleTints(tools, '#1f1e1c'), ['#d97757', '#101010']);
  assert.deepEqual(visibleTints(tools, '#eef5fb'), ['#d97757', '#ffffff']);
});

test('every locale says where the recap stays, by the names the app uses', () => {
  for (const [locale, messages] of Object.entries(/** @type {Record<string, Record<string, string>>} */ (MESSAGES))) {
    assert.ok(messages['recapInvite.copy'].includes(messages['dashboard.menuLabel']), `${locale} Dashboard name`);
    assert.ok(messages['recapInvite.copy'].includes(messages['dashboard.tab.recap']), `${locale} Recap name`);
    assert.match(messages['trayMenu.recap'], /\{year\}/, `${locale} tray year`);
  }
});

function invitations() {
  const settings = { leaderboardInvite: '', recapSeenYear: '', recapLaterYear: '' };
  const state = { day: '2026-12-24', available: true, saves: 0, activeDays: 10 };
  const start = () => createWidgetInvites({
    getSettings: () => settings,
    getTodayKey: () => state.day,
    getHistorySource: () => 'local',
    getHistory: async () => ({ daily: activeDays('2026-03-01', state.activeDays), summary: { activeDaysComplete: true } }),
    canInviteLeaderboard: () => state.available,
    saveSettings: () => { state.saves += 1; return true; },
    openRecap: () => true,
    onSettled() {}
  });
  return { settings, state, start };
}

const firstLaunch = /** @type {const} */ ({ show: true, mode: 'first-launch' });

test('the annual dialog and its Later card take priority, without a second dialog on dismissal', async () => {
  const { settings, state, start } = invitations();
  const first = start();
  assert.deepEqual(await first.due(), { kind: 'recap', year: '2026', as: 'dialog' });
  first.recap.later();
  const next = start();
  assert.deepEqual(await next.due(), { kind: 'recap', year: '2026', as: 'card' });
  next.recap.seen();
  assert.equal(await next.due(), null);
  assert.equal(settings.leaderboardInvite, '');
  assert.deepEqual(await start().due(), { kind: 'leaderboard', as: 'dialog' });
  state.day = '2026-12-25';
  assert.deepEqual(await next.due(), { kind: 'leaderboard', as: 'dialog' });
});

test('first-launch onboarding defers recap and leaderboard dialogs and cards without saving a choice', async () => {
  for (const options of [
    { activeDays: 10, settings: {} },
    { activeDays: 10, settings: { recapLaterYear: '2026' } },
    { activeDays: 0, settings: {} },
    { activeDays: 0, settings: { leaderboardInvite: 'later' } }
  ]) {
    const { settings, state, start } = invitations();
    Object.assign(settings, options.settings);
    state.activeDays = options.activeDays;
    const saved = { ...settings };
    const running = start();
    running.deferForStartupOnboarding(firstLaunch);

    assert.equal(await running.due(), null);
    running.onboardingClosed();
    assert.equal(await running.due(), null);
    assert.deepEqual(settings, saved);
    assert.equal(state.saves, 0);
  }
});

test('a new launch or local day after onboarding restores recap priority', async () => {
  for (const restart of [false, true]) {
    const { state, start } = invitations();
    const first = start();
    first.deferForStartupOnboarding(firstLaunch);
    first.onboardingClosed();
    assert.equal(await first.due(), null);

    if (!restart) state.day = '2026-12-25';
    const resumed = restart ? start() : first;
    assert.deepEqual(await resumed.due(), { kind: 'recap', year: '2026', as: 'dialog' });
    resumed.recap.seen();
    assert.equal(await resumed.due(), null);

    if (!restart) state.day = '2026-12-26';
    assert.deepEqual(await (restart ? start() : resumed).due(), { kind: 'leaderboard', as: 'dialog' });
  }
});

test('first-launch onboarding across midnight defers offers until the day after it closes', async () => {
  const { state, start } = invitations();
  const running = start();
  running.deferForStartupOnboarding(firstLaunch);
  assert.equal(await running.due(), null);

  state.day = '2026-12-25';
  assert.equal(await running.due(), null, 'still open after midnight');
  running.onboardingClosed();
  assert.equal(await running.due(), null);
  assert.equal(state.saves, 0);

  state.day = '2026-12-26';
  assert.deepEqual(await running.due(), { kind: 'recap', year: '2026', as: 'dialog' });
});

test('an in-flight invitation check respects first-launch onboarding starting or closing', async () => {
  for (const close of [false, true]) {
    const { start } = invitations();
    const running = start();
    const checking = running.due();

    running.deferForStartupOnboarding(firstLaunch);
    if (close) running.onboardingClosed();

    assert.equal(await checking, null);
  }
});

test('forced startup replay keeps invitation eligibility while open and after closing', async () => {
  const { start } = invitations();
  const running = start();
  const decision = shouldShowFirstLaunchOnboarding({
    settings: { onboardingCompleted: true },
    preExistingArtifacts: [],
    env: {},
    argv: ['--onboarding']
  });
  assert.equal(decision.show, true);
  assert.equal(decision.mode, 'replay');
  const offer = { kind: 'recap', year: '2026', as: 'dialog' };

  running.deferForStartupOnboarding(decision);
  assert.deepEqual(await running.due(), offer);
  running.onboardingClosed();
  assert.deepEqual(await running.due(), offer);
});

test('the recap still opens manually on the first-launch onboarding day', async () => {
  const { settings, start } = invitations();
  const running = start();
  running.deferForStartupOnboarding(firstLaunch);
  running.onboardingClosed();
  assert.equal(await running.due(), null);

  assert.equal(running.recap.open(), true);
  assert.equal(settings.recapSeenYear, '2026');
  assert.equal(await running.due(), null);
});

test('closing the App during the leaderboard introduction leaves a card, never a second dialog', async () => {
  const { settings, state, start } = invitations();
  state.day = '2026-10-10';
  const first = start();
  state.available = false;
  assert.equal(await first.due(), null);
  state.available = true;
  assert.deepEqual(await first.due(), { kind: 'leaderboard', as: 'dialog' });
  assert.equal(state.saves, 0);
  first.leaderboardShown();
  const next = start();
  assert.deepEqual(await next.due(), { kind: 'leaderboard', as: 'card' });
  state.available = false;
  assert.equal(await next.due(), null);
  state.available = true;
  next.leaderboardSeen();
  next.leaderboardSeen();
  next.leaderboardShown();
  assert.equal(await start().due(), null);
  assert.equal(settings.recapSeenYear, '');
  assert.equal(state.saves, 2);
});

function failingStorage() {
  let stored = { leaderboardInvite: '', recapSeenYear: '', recapLaterYear: '', unrelated: 'initial' };
  let settings = { ...stored };
  const state = { day: '2026-10-10', writable: false, saves: 0, settled: 0 };
  const start = () => createWidgetInvites({
    getSettings: () => settings,
    getTodayKey: () => state.day,
    getHistorySource: () => 'local',
    getHistory: async () => ({ daily: activeDays(state.day.slice(0, 4) + '-03-01', 10), summary: { activeDaysComplete: true } }),
    canInviteLeaderboard: () => true,
    saveSettings() {
      state.saves += 1;
      if (state.writable) stored = { ...settings };
      else settings = { ...stored }; // Main replaces the whole object on failure.
      return state.writable;
    },
    openRecap: () => true,
    onSettled: () => { state.settled += 1; }
  });
  return { start, state, get stored() { return stored; }, get settings() { return settings; } };
}

test('failed leaderboard writes survive settings rollback and retry only the latest choice', async () => {
  const storage = failingStorage();
  const { state, start } = storage;
  const running = start();
  running.leaderboardShown();
  assert.deepEqual(await running.due(), { kind: 'leaderboard', as: 'card' });
  assert.equal(storage.stored.leaderboardInvite, '');
  running.leaderboardSeen();
  running.leaderboardShown();
  assert.equal(await running.due(), null);
  assert.equal(state.settled, 1);
  state.writable = true;
  assert.equal(await running.due(), null);
  assert.equal(storage.stored.leaderboardInvite, 'seen');
  assert.equal(await start().due(), null);
  assert.equal(await running.due(), null);
  assert.equal(state.saves, 5, 'after recovery, polling no longer writes');
  assert.equal(state.settled, 1);
});

test('failed recap saves preserve Later and watching across checks without suppressing another year', async () => {
  const storage = failingStorage();
  storage.state.day = '2026-12-24';
  const running = storage.start();
  running.recap.later();
  assert.deepEqual(await running.due(), { kind: 'recap', year: '2026', as: 'card' });
  assert.equal(storage.stored.recapLaterYear, '');
  running.recap.open();
  running.recap.seen();
  assert.equal(await running.due(), null);
  assert.equal(storage.state.settled, 1);
  storage.state.writable = true;
  storage.state.day = '2027-12-24';
  assert.deepEqual(await running.due(), { kind: 'recap', year: '2027', as: 'dialog' });
  assert.equal(storage.stored.recapSeenYear, '2026');
});

test('one final save retries both choices against current settings before restart', async () => {
  const storage = failingStorage();
  const running = storage.start();
  running.leaderboardSeen();
  storage.state.day = '2026-12-24';
  running.recap.later();
  storage.settings.unrelated = 'updated';
  storage.state.writable = true;
  const before = storage.state.saves;
  running.flushPending();
  running.flushPending();
  assert.equal(storage.state.saves, before + 1);
  assert.deepEqual(storage.stored, {
    leaderboardInvite: 'seen', recapSeenYear: '', recapLaterYear: '2026', unrelated: 'updated'
  });
  const restarted = storage.start();
  assert.deepEqual(await restarted.due(), { kind: 'recap', year: '2026', as: 'card' });
  restarted.recap.seen();
  assert.equal(await storage.start().due(), null);
});

test('a pending Later never replaces an already saved dismissal', async () => {
  const storage = failingStorage();
  const running = storage.start();
  running.leaderboardShown();
  storage.settings.leaderboardInvite = 'seen';
  assert.equal(await running.due(), null);
  assert.equal(storage.state.saves, 1);
});

test('an unsuccessful quit retry keeps the choice for an aborted update', async () => {
  const storage = failingStorage();
  const running = storage.start();
  running.leaderboardShown();
  assert.equal(running.flushPending(), false);
  assert.equal(storage.stored.leaderboardInvite, '');
  storage.state.writable = true;
  assert.deepEqual(await running.due(), { kind: 'leaderboard', as: 'card' });
  assert.equal(storage.stored.leaderboardInvite, 'later');
});

test('late history never stacks dialogs or loses the outstanding leaderboard card', async () => {
  const { state, start } = invitations();
  state.activeDays = 0;
  const running = start();
  assert.equal((await running.due())?.kind, 'leaderboard');
  running.leaderboardShown();
  state.activeDays = 10;
  assert.deepEqual(await running.due(), { kind: 'leaderboard', as: 'card' });
  state.day = '2026-12-25';
  assert.equal((await running.due())?.kind, 'recap');
  running.recap.open();
  assert.equal(await running.due(), null);
  assert.deepEqual(await start().due(), { kind: 'leaderboard', as: 'card' });
});

test('the shared slot routes Later, viewing and dismissal to the correct feature', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const due = { kind: 'leaderboard', as: 'dialog' };
  const w = widget({ due });
  await settle(t, w);
  w.page.settle('recap');
  assert.equal(w.dialog.open, true);
  w.later.dispatchEvent(new Event('click'));
  assert.equal(w.card.hidden, false);
  w.cardPlay.dispatchEvent(new Event('click'));
  assert.deepEqual(w.calls, ['due', 'shown', 'board shown', 'board']);
  assert.equal(w.card.hidden, true);
  const direct = widget({ due });
  await settle(t, direct);
  direct.play.dispatchEvent(new Event('click'));
  assert.deepEqual(direct.calls, w.calls);
  const dashboard = widget({ due });
  await settle(t, dashboard);
  dashboard.page.settle('leaderboard');
  assert.equal(dashboard.dialog.open, false);
  assert.equal(dashboard.card.hidden, true);
  const card = widget({ due: { ...due, as: 'card' } });
  await card.consider();
  card.cardDismiss.dispatchEvent(new Event('click'));
  assert.deepEqual(card.calls, ['due', 'leaderboard seen']);
  assert.equal(card.card.hidden, true);
});

test('one Home card switches features and all locales explain the opt-in', async () => {
  const w = widget({ due: { kind: 'leaderboard', as: 'card' } });
  await w.consider();
  assert.equal(w.page.kind, 'leaderboard');
  w.page.time = 10 * 60_000;
  w.page.due = { year: '2026', as: 'card' };
  await w.consider();
  assert.equal(w.page.kind, 'recap');
  assert.equal(w.calls.at(-1), 'card 2026');
  for (const [locale, messages] of Object.entries(/** @type {Record<string, Record<string, string>>} */ (MESSAGES))) {
    for (const key of ['title', 'copy', 'privacy', 'view']) assert.ok(messages['leaderboardInvite.' + key], locale);
  }
});
