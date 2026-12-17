'use strict';

// The subscription editor both Settings and the Dashboard open. Its rules are
// checked through the plain functions it exports; what only exists as page
// behaviour is checked against its source, as the rest of the renderer is.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const uploadedIcon = require('../fixtures/subscriptionIcon');
const editor = require('../../src/electron/renderer/subscriptionEditor');
const { configuredAccounts } = require('../../src/electron/renderer/accountIdentity');
const currencyApi = require('../../src/shared/currency');
const subscriptionDisplay = require('../../src/shared/subscriptionDisplay');
const subscriptionText = require('../../src/shared/subscriptionText');
const { manualSubscriptionAccountLabel } = require('../../src/electron/renderer/accountIdentity');

const renderer = path.join(__dirname, '../../src/electron/renderer');
const source = fs.readFileSync(path.join(renderer, 'subscriptionEditor.js'), 'utf8');
const styles = fs.readFileSync(path.join(renderer, 'styles.css'), 'utf8');
const i18n = fs.readFileSync(path.join(renderer, 'i18n.js'), 'utf8');
const today = '2026-08-01';
const localeCount = (key) => i18n.split(`'${key}':`).length - 1;

function cssBlock(css, selector) {
  const start = css.indexOf(`${selector} {`);
  assert.notEqual(start, -1, `${selector} rule should exist`);
  return css.slice(start, css.indexOf('}', start) + 1);
}

const accounts = [
  { provider: 'codex', accountKey: 'k1', accountEmail: 'a@example.com', status: 'ok', windows: [] },
  { provider: 'codex', accountKey: 'k2', accountEmail: 'b@example.com', status: 'ok', windows: [] }
];
const choices = accounts.map((provider) => ({ provider, value: editor.accountValue(provider), label: provider.accountEmail }));

function plan(fields = {}) {
  return {
    provider: 'codex',
    account: '',
    kind: 'subscription',
    currency: 'USD',
    amount: '20',
    planName: 'Plus',
    interval: 'month',
    intervalCount: 1,
    startDate: '2026-07-08',
    autoRenew: true,
    ...fields
  };
}

const build = (fields, extra = {}) => editor.buildRecord({ fields, list: [], choices, currencyApi, today, ...extra });

test('an optional custom account name is display text and can be cleared', () => {
  const fields = plan({ provider: 'custom', customName: 'Mosaic', customAccountName: '  personal@example.com  ' });
  const { record } = build(fields);
  assert.equal(record.customAccountName, 'personal@example.com');
  assert.equal(record.bindingMode, 'none');
  assert.equal(manualSubscriptionAccountLabel(record, true), 'p***l@example.com');
  const summary = subscriptionText.recordSummary((key) => key, currencyApi, 'en', record, today, record.customAccountName);
  assert.equal(summary.rows.find((row) => row.key === 'account').value, 'personal@example.com');

  const cleared = build({ ...fields, customAccountName: '  ' }, { editing: record, list: [record] }).record;
  assert.equal(cleared.customAccountName, undefined);
  assert.equal(subscriptionText.recordSummary((key) => key, currencyApi, 'en', cleared, today, '').rows.some((row) => row.key === 'account'), false);
});

test('an unbound built-in service saves an optional account name for a plan or top-up', () => {
  const fields = plan({ customAccountName: '  a@example.com  ' });
  const { record } = build(fields);
  assert.equal(record.customAccountName, 'a@example.com');
  assert.equal(record.bindingMode, 'none');
  assert.equal(subscriptionDisplay.matchProviderAccount(record, accounts), null);
  const summary = subscriptionText.recordSummary((key) => key, currencyApi, 'en', record, today, record.customAccountName);
  assert.deepEqual(summary.rows.find((row) => row.key === 'account'), {
    key: 'account', label: 'settings.subscriptions.customAccountName', value: 'a@example.com', muted: false
  });

  const topUp = build({ ...fields, kind: 'topup', topUps: [{ date: today, amountMinor: 500 }] }).record;
  assert.equal(topUp.customAccountName, 'a@example.com');
  assert.equal(topUp.bindingMode, 'none');

  const cleared = build({ ...fields, customAccountName: '  ' }, { editing: record, list: [record] }).record;
  assert.equal(cleared.customAccountName, undefined);
  const linked = build({ ...fields, account: choices[0].value }, { editing: record, list: [record] }).record;
  assert.equal(linked.customAccountName, undefined);
  assert.equal(linked.bindingMode, 'account');
  assert.equal(subscriptionDisplay.matchProviderAccount(linked, accounts), accounts[0]);
});

test('changing a custom service icon through one plan updates its service group', () => {
  const custom = { provider: 'custom', customName: '🎨 Mosaic', customColor: '#6366f1' };
  const plus = build(plan(custom)).record;
  const lite = build(plan({ ...custom, planName: 'Lite', amount: '10' })).record;
  const other = build(plan({ ...custom, customName: 'Metric' })).record;
  const updatedLite = { ...lite, customIcon: uploadedIcon, customIconMonochrome: true, customColor: '#36c7ab' };
  const saved = editor.replaceRecord([plus, lite, other], updatedLite, true, currencyApi, today);
  assert.deepEqual(saved[0], { ...plus, customIcon: uploadedIcon, customIconMonochrome: true, customColor: '#36c7ab' });
  assert.deepEqual(saved[1], updatedLite);
  assert.equal(saved[2], other);

  const added = build(plan({ ...custom, planName: 'Pro', amount: '30' })).record;
  const expanded = editor.replaceRecord(saved, added, false, currencyApi, today);
  assert.deepEqual(expanded.slice(0, 3), saved);
  assert.deepEqual(expanded[3], { ...added, customIcon: uploadedIcon, customIconMonochrome: true, customColor: '#36c7ab' });

  const reset = editor.replaceRecord(expanded, { ...updatedLite, customIcon: undefined, customIconMonochrome: undefined }, true, currencyApi, today);
  assert.ok([reset[0], reset[1], reset[3]].every((record) => !record.customIcon && !record.customIconMonochrome));
  assert.equal(reset[2], other);
});

test('the account picker tells two address-only accounts apart', () => {
  const value = editor.accountValue;
  // Choices are compared by these strings, so two accounts a provider reports
  // by address alone have to differ here or picking one records the other.
  assert.notEqual(value({ provider: 'codex', accountEmail: 'a@example.com' }), value({ provider: 'codex', accountEmail: 'b@example.com' }));
  // One record keeps one value, so reopening lands back on the saved choice.
  assert.equal(value({ provider: 'codex', accountKey: 'k' }), value({ provider: 'codex', accountKey: 'k' }));
  // Keys are only unique within a provider, and one address on two providers
  // is two accounts.
  assert.notEqual(value({ provider: 'codex', accountEmail: 'a@example.com' }), value({ provider: 'claude', accountEmail: 'a@example.com' }));
  // `email` is the field the matcher reads, so it counts here too.
  assert.notEqual(value({ provider: 'codex', email: 'a@example.com' }), value({ provider: 'codex', accountEmail: 'b@example.com' }));
});

test('Subscriptions keeps the remembered Antigravity binding alongside anonymous quota or a different linked account', () => {
  const local = { provider: 'antigravity', accountKey: 'local', accountEmail: 'local@example.com' };
  const linked = { provider: 'antigravity', accountKey: 'linked', accountEmail: 'linked@example.com', status: 'ok' };
  const anonymous = { provider: 'antigravity', accountKey: 'anonymous', accountEmail: '', status: 'ok' };
  const saved = [{ provider: 'antigravity', bindingMode: 'account', binding: subscriptionDisplay.bindingFromAccount(local) }];
  const configured = configuredAccounts({ antigravityLocalAccount: local });

  for (const live of [linked, anonymous]) {
    for (const configuredAccounts of [configured, []]) {
      const choices = editor.accountChoices({ observed: [live], configured: configuredAccounts, saved });
      assert.deepEqual(choices.map(({ provider }) => provider.accountEmail), [live.accountEmail, local.accountEmail]);
      assert.equal(editor.boundChoice(saved[0], choices), editor.accountValue(local));
    }
  }

  const sameLinkedAccount = configuredAccounts({
    antigravityLocalAccount: local,
    antigravityManagedAccounts: [{ ...local, enabled: false }]
  });
  assert.equal(sameLinkedAccount.length, 1);
  assert.equal(sameLinkedAccount[0].paused, true);
});

test('the remembered Antigravity account combines with a saved binding using its old key', () => {
  const remembered = { provider: 'antigravity', accountKey: 'new-key', accountEmail: 'local@example.com' };
  const saved = { id: 'saved', provider: 'antigravity', kind: 'subscription', bindingMode: 'account',
    binding: { ...subscriptionDisplay.bindingFromAccount(remembered), accountKey: 'old-key' } };
  const configured = configuredAccounts({ antigravityLocalAccount: remembered });
  const choices = editor.accountChoices({ configured, saved: [saved] });
  assert.deepEqual(choices.map(choice => choice.value), [editor.accountValue(remembered)]);
  assert.equal(editor.boundChoice(saved, choices), editor.accountValue(remembered));
  const duplicate = build(plan({ provider: 'antigravity', account: choices[0].value }), { list: [saved], choices });
  assert.equal(duplicate.error, 'settings.subscriptions.errorDuplicate');
});

test('editing an Antigravity subscription with an empty legacy binding preserves it until an account is chosen', () => {
  const remembered = { provider: 'antigravity', accountKey: 'local', accountEmail: 'local@example.com' };
  const saved = { id: 'saved', provider: 'antigravity', kind: 'subscription', bindingMode: 'account',
    binding: subscriptionDisplay.bindingFromAccount() };
  const configured = configuredAccounts({ antigravityLocalAccount: remembered });
  const anonymous = { provider: 'antigravity', accountKey: 'rpc-slot', status: 'ok' };
  const live = { ...remembered, status: 'ok' };
  const notSignedIn = { provider: 'antigravity', source: 'cli', status: 'notConfigured' };
  assert.deepEqual(editor.accountChoices({ observed: [notSignedIn], saved: [saved] }), []);
  for (const observed of [[], [anonymous], [live]]) {
    const choices = editor.accountChoices({ observed, configured, saved: [saved] });
    const extra = { editing: saved, list: [saved], choices };
    assert.ok(choices.every(({ provider }) => provider.accountKey));
    const account = editor.boundChoice(saved, choices);
    assert.equal(account, null);
    const update = build(plan({ provider: 'antigravity', account, note: 'Updated note' }), extra);
    assert.deepEqual(update.record.binding, saved.binding);
    assert.equal(update.record.bindingMode, 'account');
    assert.equal(subscriptionDisplay.matchProviderAccount(update.record, [live]), live);
    const rebound = build(plan({ provider: 'antigravity', account: editor.accountValue(remembered) }), extra);
    assert.deepEqual(rebound.record.binding, subscriptionDisplay.bindingFromAccount(remembered));
    const detached = build(plan({ provider: 'antigravity' }), extra);
    assert.equal(detached.record.bindingMode, 'none');
  }
});

test('an Antigravity legacy binding blocks a second subscription for the sole live CLI account even with a remembered RPC account', () => {
  const live = { provider: 'antigravity', source: 'cli', accountKey: 'device-cli', status: 'ok' };
  const remembered = { provider: 'antigravity', accountKey: 'rpc', accountEmail: 'remembered@example.com' };
  const saved = { id: 'saved', provider: 'antigravity', kind: 'subscription', bindingMode: 'account',
    binding: subscriptionDisplay.bindingFromAccount() };
  const configured = configuredAccounts({ antigravityLocalAccount: remembered });
  const choices = editor.accountChoices({ observed: [live], configured, saved: [saved] });
  assert.equal(choices.length, 2);
  const duplicate = build(plan({ provider: 'antigravity', account: editor.accountValue(live) }), { list: [saved], choices });
  assert.equal(duplicate.error, 'settings.subscriptions.errorDuplicate');
  const rebound = build(plan({ provider: 'antigravity', account: editor.accountValue(live) }), { editing: saved, list: [saved], choices });
  assert.deepEqual(rebound.record.binding, subscriptionDisplay.bindingFromAccount(live));
});

test('editing an Antigravity subscription after a local account switch keeps its original binding', () => {
  const old = { provider: 'antigravity', accountKey: 'local-a', accountEmail: 'a@example.com', source: 'rpc', status: 'unavailable' };
  const active = { ...old, accountKey: 'local-b', accountEmail: 'b@example.com', status: 'ok' };
  const saved = {
    id: 'saved', provider: 'antigravity', kind: 'subscription', bindingMode: 'account',
    binding: subscriptionDisplay.bindingFromAccount(old)
  };
  const configured = configuredAccounts({ antigravityLocalAccount: active });

  for (const observed of [[old, active], [active]]) {
    const choices = editor.accountChoices({ observed, configured, saved: [saved] });
    const account = editor.boundChoice(saved, choices);
    assert.equal(account, editor.accountValue(old));
    assert.equal(editor.recordForAccount([saved], 'antigravity', active, undefined, 'subscription', choices), null);

    const extra = { editing: saved, list: [saved], choices };
    const unchanged = build(plan({ provider: 'antigravity', account }), extra);
    assert.deepEqual(unchanged.record.binding, saved.binding);
    const rebound = build(plan({ provider: 'antigravity', account: editor.accountValue(active) }), extra);
    assert.deepEqual(rebound.record.binding, subscriptionDisplay.bindingFromAccount(active));
  }
});

test('one account holds one record of each kind', () => {
  const existing = [{ id: 's1', provider: 'codex', kind: 'subscription', binding: { accountEmail: 'b@example.com' } }];
  const clash = (target, excludeId, kind) => editor.recordForAccount(existing, 'codex', target, excludeId, kind, choices)?.id || null;

  assert.equal(clash(accounts[1]), 's1');
  // A sibling account is free, and editing the record does not clash with itself.
  assert.equal(clash(accounts[0]), null);
  assert.equal(clash(accounts[1], 's1'), null);
  // The aggregate's copy of the account can read under another display name.
  assert.equal(clash({ ...accounts[1], accountName: 'work' }), 's1');
  // A plan and a top-up ledger on one account are two different things.
  assert.equal(clash(accounts[1], undefined, 'topup'), null);

  const duplicate = build(plan({ account: choices[1].value }), { list: existing });
  assert.equal(duplicate.error, 'settings.subscriptions.errorDuplicate');
  assert.equal(localeCount('settings.subscriptions.errorDuplicate'), 6);
});

test('a saved binding reopens on the account it resolves to now', () => {
  const record = { id: 's1', provider: 'codex', kind: 'subscription', bindingMode: 'account', binding: { accountKey: 'k2' } };
  assert.equal(editor.boundChoice(record, choices), choices[1].value);
  // Not bound, or bound to nothing on offer: the form starts unbound.
  assert.equal(editor.boundChoice({ ...record, bindingMode: 'none', binding: {} }, choices), '');
  assert.equal(editor.boundChoice({ ...record, binding: { accountKey: 'gone' } }, []), '');
});

test('a first charge or ledger entry cannot be dated in the future', () => {
  // `max` on a date input only marks a typed value invalid; it still submits.
  assert.equal(build(plan({ startDate: '2026-08-02' })).error, 'settings.subscriptions.errorFutureDate');
  assert.equal(editor.topUpEntry({ date: '2026-08-02', paid: '10', currency: 'USD', currencyApi, today }).error, 'settings.subscriptions.errorFutureDate');
  assert.equal(localeCount('settings.subscriptions.errorFutureDate'), 6);
});

test('a plan that does not auto-renew asks when it ends, and stores it there', () => {
  // A record never carries both dates: a stale override left by the toggle
  // would keep scheduling charges on a cancelled plan.
  const renews = build(plan({ date: '2026-09-01' })).record;
  assert.equal(renews.nextRenewalOverride, '2026-09-01');
  assert.equal(renews.endDate, null);
  const ends = build(plan({ autoRenew: false, date: '2026-09-01' })).record;
  assert.equal(ends.nextRenewalOverride, null);
  assert.equal(ends.endDate, '2026-09-01');
  assert.equal(build(plan({ date: '2026-07-08' })).error, 'settings.subscriptions.errorRenewalDate');
  // The field's label follows what it means.
  assert.match(source, /renews \? 'settings\.subscriptions\.nextRenewal' : 'settings\.subscriptions\.coverageEnd'/);
  for (const key of ['coverageEnd', 'errorRenewalDate']) assert.equal(localeCount(`settings.subscriptions.${key}`), 6);
});

test('an unbound record says so, and a top-up ledger needs an entry to save', () => {
  const unbound = build(plan()).record;
  assert.equal(unbound.bindingMode, 'none');
  assert.equal(build(plan({ kind: 'topup' })).error, 'settings.subscriptions.errorTopUpEntries');
  const ledger = build(plan({ kind: 'topup', topUps: [{ date: '2026-07-20', amountMinor: 1000 }] })).record;
  assert.equal(ledger.kind, 'topup');
  assert.equal(ledger.topUps.length, 1);
});

for (const whole of ['JPY', 'KRW']) {
  test(`${whole} rejects fractional plans, new ledger entries and existing ones after a currency switch`, () => {
    const wholeAmount = 'settings.subscriptions.errorWholeAmount';
    assert.equal(build(plan({ currency: whole, amount: '0.49' })).error, wholeAmount);
    const entry = (currency, paid) => editor.topUpEntry({ date: '2026-07-08', paid, currency, currencyApi, today });
    assert.equal(entry(whole, '0.49').error, wholeAmount);
    // Added while the record was in dollars, then the currency switched.
    const cents = entry('USD', '0.49').entry;
    assert.equal(cents.amountMinor, 49);
    assert.equal(build(plan({ kind: 'topup', currency: whole, topUps: [cents] })).error, wholeAmount);
    assert.equal(entry(whole, '15000').entry.amountMinor, 1500000);
  });
}

test('a date bound is only written when it actually changes', () => {
  // Rewriting min/max rebuilds Chromium's date editor and drops the segment
  // being typed, and this runs on the input's own change event.
  assert.match(source, /if \(input\.getAttribute\(attribute\) !== value\) input\.setAttribute\(attribute, value\);/);
  assert.match(source, /setBound\(startDateInput, 'max', today\);/);
  assert.doesNotMatch(source, /startDateInput\.max = /);
});

test('removing a ledger entry has to be confirmed, like deleting the record', () => {
  // A mis-click rewrites the month total the ledger exists to report.
  assert.match(source, /if \(!armed\) \{\s*remove\.dataset\.icon = 'check';/);
  assert.match(source, /settings\.subscriptions\.topUpRemoveConfirm/);
  assert.equal(localeCount('settings.subscriptions.topUpRemoveConfirm'), 6);
  assert.ok(cssBlock(styles, '.subs-editor-topup-remove.is-armed'));
});

test('the account seeds the plan name and kind only when chosen, never on a redraw', () => {
  // Two places put a suggestion in the plan field: an explicit account choice,
  // and a new record opened already on an account. A redraw of the list only
  // shows the suggestion as a hint.
  const seeds = source.match(/planInput\.value = \(account && options\.suggestedPlan\?\.\(account\)\) \|\| '';/g) || [];
  assert.equal(seeds.length, 2);
  const apply = source.slice(source.indexOf('const applyAccount = () => {'), source.indexOf('const setProvider'));
  assert.match(apply, /options\.suggestedPlan/);
  // A saved record keeps its kind; a preset kind ("Add top-up") is not overridden.
  assert.match(apply, /if \(!editing && !kindChosen\) draft\.kind = subscriptionApi\.isBalanceOnlyAccount\(account\)/);
  assert.match(source, /let kindChosen = Boolean\(start\.kind\);/);
  assert.match(source, /if \(!editing && start\.account\) \{[\s\S]*?if \(!kindChosen\) draft\.kind = /);
  const render = source.slice(source.indexOf('const renderAccounts = () => {'), source.indexOf('const applyAccount'));
  assert.doesNotMatch(render, /planInput\.value/);
});

test('the record kind swaps whole field groups, and one currency select serves both', () => {
  const sync = source.slice(source.indexOf('const syncKind = () => {'), source.indexOf('const summaryHost'));
  assert.match(sync, /show\(plansSection, !topUp\);/);
  assert.match(sync, /show\(topUpSection, topUp\);/);
  // Moved between the two money rows rather than duplicated.
  assert.match(sync, /const moneySlot = topUp \? currencyRow : amountRow;/);
  assert.equal((source.match(/const currencyInput = /g) || []).length, 1);
  // Every account is offered; the kind says which shape is being recorded.
  assert.doesNotMatch(source, /isCreditsProvider|showAllAccounts/);
  for (const key of ['topUpInterval', 'topUpRecurring', 'topUpNext', 'topUpNextNote', 'topsUpOn', 'startDateNote', 'nextRenewalNote', 'coverageEndNote', 'topUpEntriesNote', 'showAllAccounts']) {
    assert.doesNotMatch(i18n, new RegExp(`settings\\.subscriptions\\.${key}'`), `${key} should be gone`);
  }
});

test('validation errors are announced inside the editor, above its actions', () => {
  assert.match(source, /const errorBanner = el\('p', 'subs-editor-error hidden'\);\s*errorBanner\.setAttribute\('role', 'alert'\);/);
  assert.match(source, /form\.append\([^)]*errorBanner, footer\);/);
});

test('the editor\'s rows stay shrinkable so a long value cannot widen the sheet', () => {
  const block = cssBlock(styles, '.subs-editor .subs-sheet-row > :is(.subs-editor-input, .select-control-trigger)');
  assert.match(block, /flex: 1 1 0;/);
  assert.match(block, /min-width: 0;/);
  const section = cssBlock(styles, '.subs-editor-section');
  assert.match(section, /flex-direction: column;/);
  assert.match(section, /gap: 8px;/);
});

test('both hosts load the one editor', () => {
  const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
  const dashboard = fs.readFileSync(path.join(renderer, 'dashboard/dashboard.html'), 'utf8');
  for (const [page, script] of [[html, 'subscriptionEditor.js'], [dashboard, '../subscriptionEditor.js']]) {
    const at = page.indexOf(`<script src="${script}"></script>`);
    assert.ok(at > page.indexOf('subscriptionUi.js'), `${script} loads after subscriptionUi.js`);
  }
  assert.ok(dashboard.indexOf('../subscriptionEditor.js') < dashboard.indexOf('subscriptionsDrawer.js'));
  const drawer = fs.readFileSync(path.join(renderer, 'dashboard/subscriptionsDrawer.js'), 'utf8');
  assert.match(drawer, /editorApi\.mount\(container, \{/);
});

test('a step settles what it shows before it slides in, so the sheet resizes once', () => {
  // Easing the custom service's fields or the account list open after the step
  // has arrived grew the sheet a second time.
  assert.match(source, /const settled = \(change\) => \{\s*const was = live;\s*live = false;\s*try \{ change\(\); \} finally \{ live = was; \}/);
  assert.match(source, /onPick: [^\n]*\n\s*settled\(\(\) => \{\s*picking = false;\s*setProvider\(id\);\s*syncStep\(\);\s*\}\);\s*enterStep\(form, 1, reduced\(\)\);/);
  assert.match(source, /settled\(\(\) => \{\s*picking = true;\s*setError\(''\);\s*syncStep\(\);\s*\}\);\s*enterStep\(form, -1, reduced\(\)\);/);
  assert.match(source, /const toForm = \(then\) => \(\) => \{\s*settled\(\(\) => \{\s*mode = 'form';\s*syncStep\(\);\s*then\?\.\(\);\s*\}\);\s*enterStep\(form, 1, reduced\(\)\);/);
});

test('what a top-up credited is held to its own currency\'s precision', () => {
  const entry = (credit) => editor.topUpEntry({ date: today, paid: '10', credit, creditCurrency: 'JPY', currency: 'USD', currencyApi, today });
  assert.deepEqual(entry('1500.5'), { error: 'settings.subscriptions.errorWholeAmount', params: { currency: 'JPY' } });
  assert.equal(entry('1500').entry.creditAmountMinor, 150000);
  // A credit with no currency of its own is read in the ledger's.
  const plain = (credit) => editor.topUpEntry({ date: today, paid: '1000', credit, currency: 'JPY', currencyApi, today });
  assert.deepEqual(plain('10.5'), { error: 'settings.subscriptions.errorWholeAmount', params: { currency: 'JPY' } });
  const stored = build({ provider: 'codex', kind: 'topup', currency: 'JPY',
    topUps: [{ date: today, amountMinor: 100000, creditAmountMinor: 1050, creditCurrency: '' }] });
  assert.deepEqual(stored, { error: 'settings.subscriptions.errorWholeAmount', params: { currency: 'JPY' } });
});

test('every account choice is reachable from the keyboard', () => {
  // One Tab stop for the group, the arrow keys between its choices.
  assert.match(source, /accountList\.addEventListener\('keydown', \(event\) => \{/);
  assert.match(source, /for \(const radio of radios\) radio\.tabIndex = radio === next \? 0 : -1;\s*next\.focus\(\);/);
  assert.match(source, /if \(radios\.length && !radios\.some\(\(row\) => row\.tabIndex === 0\)\) radios\[0\]\.tabIndex = 0;/);
});

test('a save shows why it failed, and closes only the form that sent it', () => {
  assert.match(source, /if \(saving\) return;\s*saving = true;\s*form\.inert = true;[\s\S]*?const result = await options\.save\(next, saveOptions\);\s*if \(!form\.isConnected\) return;\s*closed = result === true;\s*if \(result === true\) options\.close\(\);\s*else if \(typeof result === 'string' && result\) setError\(result\);/);
  // Restores keyboard focus after switching Renewing/Cancelled in the segmented control.
  assert.match(source, /onChange: \(\/\*\* @type \{string\} \*\/ next\) => \{\s*setRenewing\(next === 'renewing'\);\s*\/\*\* @type \{HTMLElement \| null\} \*\/ \(statusHost\.querySelector\('\.subs-seg-btn\.is-on'\)\)\?\.focus\(\{ preventScroll: true \}\);\s*\}/);
  // A record deleted elsewhere is not recreated, and a delete confirms what it armed.
  assert.match(source, /if \(editing && !stored\) \{\s*setError\(t\('subscriptions\.editor\.recordGone'\)\);/);
  // A record changed elsewhere is not overwritten with the fields this form opened on.
  assert.match(source, /if \(editing && JSON\.stringify\(stored\) !== JSON\.stringify\(editing\)\) \{\s*setError\(t\('subscriptions\.editor\.recordChanged'\)\);/);
  assert.match(source, /if \(JSON\.stringify\(current\) !== JSON\.stringify\(editing\)\) \{\s*setError\(t\('subscriptions\.editor\.recordChanged'\)\);/);
  for (const key of ['subscriptions.editor.recordGone', 'subscriptions.editor.recordChanged', 'settings.subscriptions.errorHubOutdated']) {
    assert.equal(localeCount(key) + i18n.split(`"${key}":`).length - 1, 7, key);
  }
  const app = fs.readFileSync(path.join(renderer, 'app.js'), 'utf8');
  assert.match(app, /return saved \|\| t\(state\.subscriptionSyncError \|\| 'settings\.subscriptions\.errorHubWrite'\);/);
  // Deferring refresh requires the submitting form to still be connected, replacing
  // the form captures a fresh write base, Home cards open hidden views, and
  // collapsing to the Floating Bubble suspends the sheet popover and scrim.
  assert.match(app, /if \(saved && state\.subscriptionEditor === mounted && mounted\?\.root\?\.isConnected !== false\) state\.subscriptionSaved = true;/);
  assert.match(app, /if \(subscriptionEditorOpen\(\)\) \{\s*cancelSubscriptionEditorClose\(\);[\s\S]*?const now = subscriptionSettingsVersion\(\);\s*if \(!state\.subscriptionFormBase \|\| now\.hub === state\.subscriptionFormBase\.hub\) state\.subscriptionFormBase = now;\s*const editor = mountSubscriptionEditor\(start\);/);
  assert.match(app, /directBreakdownOverride = options\.allowHidden === true \|\| options\.fromHome === true \? next : null;/);
  assert.match(app, /if \(els\.subscriptionAddDetails && subscriptionEditorOpen\(\)\) \{\s*const shown = els\.subscriptionAddDetails\.matches\(':popover-open'\);\s*if \(state\.floatingBubble\.collapsed && shown\) \{\s*els\.subscriptionAddDetails\.hidePopover\(\);\s*\} else if \(!state\.floatingBubble\.collapsed\) \{\s*if \(!shown\) els\.subscriptionAddDetails\.showPopover\(\);\s*if \(els\.subscriptionAddDetails\.matches\(':popover-open'\) && !els\.subscriptionAddDetails\.contains\(document\.activeElement\)\) \{\s*els\.subscriptionAddDetails\.focus\(\{ preventScroll: true \}\);/);
  assert.match(styles, /body\.floating-bubble-collapsed-right \.subscription-sheet-host \{/);
  assert.match(styles, /body\.floating-bubble-collapsed-right \.subscription-sheet-host\.is-open \.subscription-sheet-scrim \{\s*pointer-events: none;/);
  assert.match(styles, /\.subs-cal-step:focus-visible \{ outline: 2px solid var\(--accent\);/);
  assert.match(styles, /button\.subs-cal-cell:focus-visible \{ outline: 2px solid var\(--accent\);/);
  assert.match(styles, /\.subscription-group-add:focus-visible \{ outline: 2px solid var\(--accent\);/);
  assert.match(styles, /#subscriptionAddDetails\.subscription-sheet \.subscription-add-body > \.subscription-close:focus-visible \{ outline: 2px solid var\(--accent\);/);
  const drawer = fs.readFileSync(path.join(renderer, 'dashboard/subscriptionsDrawer.js'), 'utf8');
  // After a refusal the drawer's form re-anchors on the list it reloaded.
  assert.match(drawer, /let formBase = version\(settings\);/);
  assert.match(drawer, /formBase = now;\s*return deps\.t\(result \|\| 'settings\.subscriptions\.errorHubWrite'\);/);
  // A form from another hub stays open saying so; closing the drawer from here
  // would dismiss whatever editor replaced it.
  assert.match(drawer, /if \(now\.hub !== formBase\.hub\) return deps\.t\('settings\.subscriptions\.errorHubChanged'\);/);
  assert.doesNotMatch(drawer, /deps\.closeDrawer\(\)/);
  // A refused delete from the summary step shows its reason there.
  assert.match(styles, /\.subs-editor\[data-step="summary"\] > :not\([^)]*\.subs-editor-error[^)]*\)/);
  // Adopting or discarding set-aside records says why it was refused.
  const view = fs.readFileSync(path.join(renderer, 'dashboard/subscriptionsView.js'), 'utf8');
  assert.match(view, /adopt\.addEventListener\('click', \(\) => orphanAction\(/);
  assert.match(view, /async function orphanAction\(call\) \{[\s\S]*?viewState\.syncError = subscriptionText\.writeErrorKey\(error\?\.message \|\| ''\);\s*try \{ deps\.applySettings\(await window\.tokenMonitor\.getSettings\(\)\); \} catch \(_\) \{\}\s*deps\.rerender\(\);/);
  assert.doesNotMatch(view, /OrphanedSubscriptions\(\)\);\s*\} catch \(_\) \{\}/);
  // The modal sheet takes the whole window under it out of the tab order, and
  // gives back only what it took.
  const appSource = fs.readFileSync(path.join(renderer, 'app.js'), 'utf8');
  assert.match(appSource, /for \(const node of els\.shell\?\.children \|\| \[\]\) \{\s*if \(node\.inert\) continue;\s*node\.inert = true;\s*subscriptionSheetInert\.add\(node\);/);
  assert.match(appSource, /for \(const node of subscriptionSheetInert\) node\.inert = false;\s*subscriptionSheetInert\.clear\(\);/);
  // Binding an account never overrides a kind the user picked.
  assert.match(source, /if \(!editing && !kindChosen\) draft\.kind = subscriptionApi\.isBalanceOnlyAccount\(account\)/);
  assert.match(source, /draft\.kind = kind;\s*kindChosen = true;/);
  // Fields are named by their labels, and keyboard focus is visible.
  assert.match(source, /if \(labelText && field\?\.matches\?\.\('input, select, textarea'\) && !field\.hasAttribute\('aria-label'\)\) field\.setAttribute\('aria-label', labelText\);/);
  assert.match(styles, /\.subs-editor :is\(button, \[role="radio"\]\):focus-visible \{ outline: 1px solid var\(--accent\);/);
  // Back on the page after a delete, focus goes to Add; a background redraw
  // keeps it where it was; one account key counts once.
  assert.match(appSource, /const row = editingId \? subscriptionEditedRow\(editingId\) : null;\s*if \(row && row\.getClientRects\?\.\(\)\.length !== 0\) return row;\s*return els\.subscriptionsPanel\?\.querySelector\(/);
  const widget = fs.readFileSync(path.join(renderer, 'subscriptions/widgetView.js'), 'utf8');
  assert.match(widget, /panel\.replaceChildren\(frag\);\s*panel\.scrollTop = scrollTop;\s*if \(activeClass\) \{/);
  assert.match(widget, /const hadFocus = panel\.contains\(document\.activeElement\);\s*panel\.replaceChildren\(frag\);\s*if \(hadFocus\) add\.focus\(\{ preventScroll: true \}\);/);
  const accountIdentitySource = fs.readFileSync(path.join(renderer, 'accountIdentity.js'), 'utf8');
  assert.match(accountIdentitySource, /return binding\.accountKey\s*\?\s*`key\\0\$\{binding\.accountKey\}`\s*:/);
  assert.match(appSource, /accountIdentityApi\.groupSubscriptionAccountPeers\(/);
  // Nor does a delete land on the hub it moved to.
  assert.match(drawer, /if \(live && version\(deps\.getSettings\(\)\)\.hub !== formBase\.hub\) return deps\.t\('settings\.subscriptions\.errorHubChanged'\);\s*const result = await deps\.saveList/);
});

test('plan roles follow the start dates, and an unsaved switch can be taken back', () => {
  assert.match(source, /startDateInput\.addEventListener\('change', \(\) => \{\s*if \(draft\.periods\.length < 2\) return;/);
  assert.match(source, /scheduleBefore\.set\(created\.id, \{ id: neighbour\.id, autoRenew: neighbour\.autoRenew, endDate: neighbour\.endDate, nextRenewalOverride: neighbour\.nextRenewalOverride \}\);/);
  assert.match(source, /if \(index === periods\.length - 1 && before\?\.id === last\.id\) \{/);
  // Cancelling ends a plan at its next unpaid charge: not on its first day, not
  // on a renewal billed today, and not on a start still ahead.
  const seedStart = source.indexOf('const scheduledCharge = () => {');
  const seed = source.slice(seedStart, source.indexOf('/** @param {boolean} next */', seedStart));
  const scheduledCharge = (startDate, on, extra = {}) => new Function('periodFromFields', 'today', 'subscriptionApi', `${seed}\nreturn scheduledCharge();`)(
    () => ({ startDate, interval: 'month', intervalCount: 1, autoRenew: true, ...extra }), on, subscriptionDisplay);
  // Paid today on a moved date: the saved stop follows the moved anchor, so
  // cancelling on 07-28 ends coverage on 08-28 and bills only 06-20 and 07-28.
  const movedStop = scheduledCharge('2026-06-20', '2026-07-28', { nextRenewalOverride: '2026-07-28' });
  assert.equal(movedStop, '2026-08-28');
  const cancelled = { id: 'a', provider: 'x', planName: 'P', amountMinor: 2000, currency: 'USD', interval: 'month', intervalCount: 1, startDate: '2026-06-20', autoRenew: false, nextRenewalOverride: '2026-07-28', endDate: movedStop };
  assert.deepEqual(subscriptionDisplay.periodChargeDates(cancelled, '2026-12-01'), ['2026-06-20', '2026-07-28']);
  assert.equal(scheduledCharge('2026-06-20', '2026-07-21', { nextRenewalOverride: '2026-07-28' }), '2026-07-28');
  assert.equal(scheduledCharge(today, today), '2026-09-01');
  assert.equal(scheduledCharge('2026-01-01', '2026-02-01'), '2026-03-01');
  assert.equal(scheduledCharge('2026-01-01', '2026-02-15'), '2026-03-01');
  assert.equal(scheduledCharge('2026-09-10', today), '2026-10-10');
  // Resubscribing keeps a cancelled plan's implied end, not just an explicit one.
  assert.match(source, /const stop = subscriptionApi\.periodCoverageStopDate\(neighbour\);\s*const kept = stop && stop < created\.startDate \? stop : null;/);
  const ended = { id: 'a', startDate: '2026-01-01', autoRenew: false, endDate: '', interval: 'month', intervalCount: 1 };
  assert.equal(subscriptionDisplay.periodCoverageStopDate(ended), '2026-02-01');
});

test('Save keeps a top-up payment that was typed but not added', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'renderer', 'subscriptionEditor.js'), 'utf8');
  const start = source.indexOf("form.addEventListener('submit'");
  const body = source.slice(start, source.indexOf('const result = buildRecord(', start));
  assert.match(body, /if \(draft\.kind === 'topup' && \(topUpPaidInput\.value\.trim\(\) !== '' \|\| topUpCreditInput\.value\.trim\(\) !== ''\)\) \{\s*const pending = topUpEntry\(/);
  assert.match(body, /topUps = subscriptionApi\.normalizeTopUps\(\[\.\.\.topUps, pending\.entry\], \{ currencyApi \}\);/);
  assert.match(body, /\n\s*topUps,\n\s*note: noteInput\.value/);
  assert.doesNotMatch(body, /topUps: draft\.topUps/);
});

test('saving through the editor keeps a renewal already paid on its moved date', () => {
  const early = { id: 'p1', planName: 'Plus', amountMinor: 2000, currency: 'USD', interval: 'month', intervalCount: 1, startDate: '2026-06-20', autoRenew: true, endDate: null, nextRenewalOverride: '2026-07-10' };
  const charges = (record) => subscriptionDisplay.chargesBetween([record], '2026-06-01', '2026-12-31', '2026-12-01').map((event) => event.date);
  // Cancelling at the next anchored renewal keeps the moved payment: two charges, $40.
  const single = subscriptionDisplay.normalizeSubscription({ id: 's', provider: 'codex', periods: [early] });
  const cancelled = build(plan({ startDate: '2026-06-20', autoRenew: false, date: '2026-08-10' }), { editing: single, periods: single.periods, openId: 'p1' }).record;
  assert.deepEqual(charges(cancelled), ['2026-06-20', '2026-07-10']);
  assert.equal(subscriptionDisplay.paidToDateMinor(cancelled, '2026-12-01'), 4000);
  // Editing an earlier plan keeps its own move, not the latest plan's.
  const later = { id: 'p2', planName: 'Pro', amountMinor: 10000, currency: 'USD', interval: 'month', intervalCount: 1, startDate: '2026-07-15', autoRenew: true, endDate: null, nextRenewalOverride: '2026-08-25' };
  const switched = subscriptionDisplay.normalizeSubscription({ id: 'w', provider: 'codex', periods: [early, later] });
  const edited = build(plan({ startDate: '2026-06-20', autoRenew: false, date: '', planName: 'Plus Renamed' }), { editing: switched, periods: subscriptionDisplay.periodDrafts(switched), openId: 'p1' }).record;
  assert.equal(edited.periods[0].nextRenewalOverride, '2026-07-10');
  assert.equal(edited.periods[1].nextRenewalOverride, '2026-08-25');
  assert.equal(subscriptionDisplay.paidToDateMinor(edited, '2026-07-15'), 14000);
  // Once a moved renewal has passed, the editor keeps it behind the scenes as
  // the billing anchor instead of showing a past date in "Next renewal", and
  // clears it only when Auto reset is pressed.
  assert.match(source, /const passedOverride = Boolean\(storedOverride && storedOverride <= today\);\s*carriedOverride = passedOverride \? storedOverride : '';/);
  assert.match(source, /if \(!earlierOpen && renewing\) \{\s*carriedOverride = '';\s*const current = draft\.periods\[periodIndex\(\)\];\s*if \(current\) current\.nextRenewalOverride = null;/);
  assert.match(source, /date: autoRenew \? \(effectiveRenewalOverride\(String\(startDateInput\.value \|\| ''\)\.trim\(\)\) \|\| ''\) : dateInput\.value/);
});

// The real editor on the shared DOM model, opened on one saved record.
function mountEditor(t, record, options = {}) {
  const document = require('./accountOwnerDom.fixture.cjs').createDocument();
  const createElement = document.createElement;
  // The editor places two nodes with after(), which the shared model lacks.
  document.createElement = (tag) => {
    const node = createElement(tag);
    node.after = (next) => node.parentElement.insertBefore(next, node.parentElement.children[node.parentElement.children.indexOf(node) + 1] || null);
    return node;
  };
  const previous = global.document;
  global.document = document;
  t.after(() => { global.document = previous; });

  editor.mount(document.root, {
    t: (key) => key,
    currencyApi,
    locale: 'en',
    start: { id: record.id },
    providers: ['claude'],
    getList: () => [record],
    getChoices: () => [],
    tile: () => document.createElement('span'),
    colorPicker: { setSwatch() {}, close() {} },
    serviceColor: () => '#000000',
    prefersReducedMotion: () => true,
    ...options
  });
  return { document };
}

test('a date row reads as app text, and its button opens the picker', (t) => {
  const record = subscriptionDisplay.normalizeSubscription({
    id: 'fixture', provider: 'claude', bindingMode: 'none', planName: 'Pro', amountMinor: 2000, currency: 'USD', startDate: '2025-01-05'
  });
  const { document } = mountEditor(t, record);

  const nodes = [...document.root.walk()];
  const inputs = nodes.filter((node) => node.type === 'date');
  assert.equal(inputs.length, 3, 'first charge, next charge and top-up date');
  const [start, renewal, topUp] = inputs.map((input) => {
    const button = input.parentElement.children.find((node) => node.tagName === 'button');
    assert.ok(button, 'each date shows in a button beside its input');
    assert.equal(input.tabIndex, -1);
    assert.equal(input.getAttribute('aria-hidden'), 'true');
    let opened = 0;
    input.showPicker = () => { opened += 1; };
    return { input, button, opened: () => opened };
  });

  for (const { input } of [start, topUp]) {
    const group = input.parentElement.parentElement;
    assert.ok(group.classList.contains('subs-editor-date-group'));
    assert.ok(group.parentElement.classList.contains('is-date'));
  }
  // The automatic date can wrap separately while the picker and Auto stay together.
  const actions = renewal.input.parentElement.parentElement;
  assert.ok(actions.classList.contains('subs-editor-date-actions'));
  const renewalGroup = actions.parentElement;
  assert.ok(renewalGroup.classList.contains('subs-editor-date-group'));
  assert.ok(renewalGroup.parentElement.classList.contains('is-date'));
  const [automaticDate, groupedActions] = renewalGroup.children;
  assert.ok(automaticDate.classList.contains('subs-sheet-value'));
  assert.equal(groupedActions, actions);
  assert.equal(actions.children[1].textContent, 'subscriptions.editor.autoReset');

  const shown = subscriptionText.dateText('en', '2025-01-05');
  assert.equal(start.button.textContent, shown);
  assert.equal(start.button.getAttribute('aria-label'), `settings.subscriptions.startDate · ${shown}`);
  assert.equal(topUp.button.textContent, subscriptionText.dateText('en', subscriptionDisplay.todayString()));
  // The form has room for the whole date, this year's included.
  assert.ok(topUp.button.textContent.includes(subscriptionDisplay.todayString().slice(0, 4)));
  start.button.click();
  assert.equal(start.opened(), 1);

  // An automatic renewal offers Set, which opens the picker at once instead of
  // revealing an empty field.
  const reset = () => [...document.root.walk()].find((node) => node.textContent === 'subscriptions.editor.autoReset');
  assert.equal(renewal.button.textContent, 'subscriptions.editor.setDate');
  assert.ok(reset().classList.contains('hidden'));
  renewal.button.click();
  assert.equal(renewal.opened(), 1);
  assert.equal(renewal.button.textContent, 'subscriptions.editor.setDate');

  // A picked date shows the same way, and Auto puts the row back.
  renewal.input.value = '2099-01-09';
  renewal.input.listeners.change({ target: renewal.input });
  assert.equal(renewal.button.textContent, subscriptionText.dateText('en', '2099-01-09'));
  assert.ok(!reset().classList.contains('hidden'));
  reset().click();
  assert.equal(renewal.button.textContent, 'subscriptions.editor.setDate');
  assert.ok(reset().classList.contains('hidden'));
});

test('Auto stays offered while a passed renewal date still drives the schedule', async (t) => {
  const open = (fields, options) => {
    const record = subscriptionDisplay.normalizeSubscription({
      id: 'fixture', provider: 'claude', bindingMode: 'none', planName: 'Pro', amountMinor: 2000, currency: 'USD', startDate: '2025-01-05', ...fields
    });
    const { document } = mountEditor(t, record, options);
    const find = (match) => [...document.root.walk()].find(match);
    const input = [...document.root.walk()].filter((node) => node.type === 'date')[1];
    const actions = input.parentElement.parentElement;
    const [auto] = actions.parentElement.children;
    const [, reset] = actions.children;
    return { find, input, auto, reset, hidden: (node) => node.classList.contains('hidden') };
  };

  // A renewal date that has passed leaves the field empty, but the schedule runs from it.
  let saved;
  const carried = open({ nextRenewalOverride: '2025-02-10' }, { save: async (list) => { saved = list; return true; }, close() {} });
  assert.equal(carried.input.value, '');
  assert.equal(carried.auto.textContent, 'subscriptions.editor.autoDate');
  assert.ok(!carried.hidden(carried.auto));
  assert.ok(!carried.hidden(carried.reset), 'Auto can clear the carried date');
  carried.reset.click();
  assert.ok(carried.hidden(carried.reset));
  carried.find((node) => node.tagName === 'button' && node.textContent === 'subscriptions.summary.edit').click();
  await carried.find((node) => node.tagName === 'form').listeners.submit({ preventDefault() {} });
  assert.equal(saved[0].nextRenewalOverride, null);
  assert.equal(saved[0].periods[0].nextRenewalOverride, null);

  const automatic = open({});
  assert.ok(automatic.hidden(automatic.reset));

  const picked = open({ nextRenewalOverride: '2099-01-09' });
  assert.equal(picked.input.value, '2099-01-09');
  assert.ok(picked.hidden(picked.auto));
  assert.ok(!picked.hidden(picked.reset));
});
