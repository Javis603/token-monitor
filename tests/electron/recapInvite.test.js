// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRecapInvite, normalizeRecapYear, recapSeasonYear } = require('../../src/electron/dashboard/recapInvite.mts');
const { create, createPicture, visibleTints } = require('../../src/electron/renderer/recapInvite');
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
    saveSettings: () => { calls.saves += 1; },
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
  const page = { clear: true, time: 0, source: 'one', due, settle: () => {} };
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
    card, cardPicture: picture('card'), cardPlay, cardDismiss,
    api: {
      due: async () => { calls.push('due'); return page.due; },
      open: async () => { calls.push('open'); if (opens) page.settle(); return opens; },
      later: () => calls.push('later'),
      seen: () => { calls.push('seen'); page.settle(); },
      onSettled: (/** @type {() => void} */ callback) => { page.settle = callback; }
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
  assert.deepEqual([dismissed.card.hidden, dismissed.calls.at(-1)], [true, 'seen']);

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
