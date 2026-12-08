'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.className = '';
    this.textContent = '';
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = { setProperty() {} };
    this.classList = {
      contains: (name) => this.className.split(/\s+/).includes(name),
      add: (name) => { if (!this.classList.contains(name)) this.className = `${this.className} ${name}`.trim(); },
      remove: (name) => { this.classList.toggle(name, false); },
      toggle: (name, on) => {
        const names = this.className.split(/\s+/).filter((entry) => entry && entry !== name);
        if (on) names.push(name);
        this.className = names.join(' ');
      }
    };
  }
  append(...nodes) { this.children.push(...nodes); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  click() { this.listeners.get('click')?.(); }
}

global.document = { createElement: (tag) => new FakeElement(tag), createElementNS: (_, tag) => new FakeElement(tag) };
const subscriptionUi = require('../../src/electron/renderer/subscriptionUi');

test('an account that already holds a record leads to it instead of being a choice', () => {
  const calls = [];
  const options = {
    tile: new FakeElement('span'),
    name: 'me@example.com',
    onSelect: () => calls.push('select'),
    onOpen: () => calls.push('open')
  };
  const free = subscriptionUi.accountOption({ ...options, hint: 'Paused', checked: true });
  const taken = subscriptionUi.accountOption({ ...options, hint: 'Already recorded', record: true, openLabel: 'Edit me@example.com' });
  const none = subscriptionUi.accountOption({ ...options, tile: null, name: 'Not now' });

  assert.equal(free.getAttribute('role'), 'radio');
  assert.equal(free.getAttribute('aria-checked'), 'true');
  // Not a radio that refuses on save: a button to the record, saying so.
  assert.equal(taken.getAttribute('role'), null);
  assert.equal(taken.getAttribute('aria-label'), 'Edit me@example.com · Already recorded');
  assert.ok(taken.children.some((child) => child.className === 'subscription-account-go'));

  free.click();
  taken.click();
  assert.deepEqual(calls, ['select', 'open']);

  const ordered = [none, taken, free].sort((a, b) => subscriptionUi.accountOptionRank(a) - subscriptionUi.accountOptionRank(b));
  assert.deepEqual(ordered, [free, taken, none]);
});

const renderer = path.join(__dirname, '../../src/electron/renderer');
const read = (file) => fs.readFileSync(path.join(renderer, file), 'utf8');

test('finished and future records keep their state in the ring, not a tag', () => {
  const arc = (ring) => ring.children[0].children[1];
  const ended = subscriptionUi.cycleRing({ ended: true, fraction: 0.8, title: 'Ended 4 Sep' });
  assert.ok(ended.classList.contains('is-ended'));
  assert.equal(ended.getAttribute('aria-label'), 'Ended 4 Sep');
  // No progress is drawn around a stop mark or a countdown to a start.
  assert.equal(arc(ended).getAttribute('stroke-dashoffset'), arc(ended).getAttribute('stroke-dasharray'));
  const scheduled = subscriptionUi.cycleRing({ scheduled: true, label: '12', fraction: 0.5 });
  assert.ok(scheduled.classList.contains('is-scheduled'));
  assert.equal(scheduled.children[1].textContent, '12');
  assert.equal(arc(scheduled).getAttribute('stroke-dashoffset'), arc(scheduled).getAttribute('stroke-dasharray'));
  for (const source of [read('app.js'), read('dashboard/subscriptionsView.js')]) {
    assert.doesNotMatch(source, /planTag\(t\(`subscriptions\.status\.\$\{status\}`\), 'ended'\)\);\n\s+if \(unbound\)/);
  }
});

test('a fold turns its chevron and keeps its open state with the caller', () => {
  const states = [];
  const { toggle, body } = subscriptionUi.foldSection({ label: '1 ended', onToggle: (open) => states.push(open) });
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.ok(body.classList.contains('hidden'));
  assert.ok(toggle.children.some((child) => child.className.includes('cursor-disclosure-icon')));
  toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.ok(!body.classList.contains('hidden'));
  toggle.click();
  assert.deepEqual(states, [true, false]);
  assert.ok(!subscriptionUi.foldSection({ open: true }).body.classList.contains('hidden'));
  // Both pages fold a live service's finished records instead of redrawing.
  const app = read('app.js');
  assert.match(app, /className: 'subs-acc-fold'/);
  assert.match(app, /className: 'subs-services-fold'/);
  assert.doesNotMatch(app, /state\.subscriptionsShowEnded = state\.subscriptionsShowEnded !== true;\s*renderSubscriptionsPanel\(\);/);
  assert.match(read('dashboard/subscriptionsView.js'), /className: 'subs-acc-fold'/);
});

test('plan tags read as written and name the plan beside its service', () => {
  const styles = read('styles.css');
  const start = styles.indexOf('.subs-tag {');
  const block = styles.slice(start, styles.indexOf('}', start));
  assert.doesNotMatch(block, /text-transform|letter-spacing/);
  for (const source of [read('app.js'), read('dashboard/subscriptionsView.js')]) {
    assert.doesNotMatch(source, /\[subscriptionText\.serviceLabel\((?:subscription|sub), t\), (?:subscription|sub)\.planName\]\.filter\(Boolean\)\.join\(' · '\)/);
  }
});

test('the Dashboard spend chart is the Trends chart, with its controls and motion', () => {
  const view = read('dashboard/subscriptionsView.js');
  const dashboard = read('dashboard/dashboard.js');
  // Keyed `perModel` so service keys are not folded as tool names.
  assert.match(view, /deps\.charts\.dailyBarsChart\(series, \{[^}]*stackBy: 'model', metric: 'cost', labelKey: 'date'/);
  assert.match(view, /if \(play && \(changed \|\| fromZero\)\) motion\.animate\(previous, \{ fromZero, root: chart\.plot \}\)/);
  assert.match(dashboard, /function animateBarGeometry\(previous, \{ fromZero, root = els\.chart \}\)/);
  // The page's own segmented controls, kept across renders so the indicator slides.
  assert.match(view, /seg = el\('div', `seg\$\{small \? ' seg--sm' : ''\}`\);\s*seg\.dataset\.control = name;/);
  assert.doesNotMatch(view, /subscriptionUi\.segmented\(/);
  assert.doesNotMatch(view, /dash-subs-bar-(?:top|val|mark)/);
  const i18n = read('i18n.js');
  assert.equal(i18n.split(/['"]subscriptions\.chart\.planChange['"]:/).length - 1, 7);
});

test('a block is measured after the change it opens with, and folds the gap it leads', async () => {
  const style = { opacity: '1', marginTop: '0px', marginBottom: '0px', paddingTop: '0px', paddingBottom: '0px', borderTopWidth: '0px', borderBottomWidth: '0px', display: 'flex', rowGap: '8px' };
  const window = { getComputedStyle: () => style };
  const parent = new FakeElement('div');
  const block = new FakeElement('div');
  const below = new FakeElement('div');
  let height = 20;
  const calls = [];
  Object.assign(block, {
    className: 'hidden',
    isConnected: true,
    ownerDocument: { defaultView: window },
    parentElement: parent,
    previousElementSibling: null,
    nextElementSibling: below,
    getBoundingClientRect: () => ({ height }),
    animate: (frames) => { calls.push(frames); return { cancel() {} }; }
  });
  below.getClientRects = () => [{}];
  subscriptionUi.reveal(block, true);
  assert.ok(!block.classList.contains('hidden'));
  // Rows the caller moves in after asking count towards the open height.
  height = 56;
  assert.equal(calls.length, 0);
  await Promise.resolve();
  const [closed, open] = calls[0];
  assert.equal(open.height, '56px');
  // Leading its group, it takes the gap below it away as it closes.
  assert.equal(closed.marginTop, '0px');
  assert.equal(closed.marginBottom, '-8px');
});

test('the sheet resizes to where the blocks easing inside it will end', () => {
  const app = read('app.js');
  const start = app.indexOf('function morphSubscriptionSheet()');
  const body = app.slice(start, app.indexOf('\n}\n', start));
  assert.match(body, /animation\.currentTime = animation\.effect\.getComputedTiming\(\)\.endTime;\s*const to = sheet\.getBoundingClientRect\(\)\.height;/);
  assert.doesNotMatch(body, /if \(easing\) return;/);
});

test('the Dashboard chart keeps its height while the calendar beside it changes', () => {
  const css = read('dashboard/dashboard.css');
  const rule = css.match(/\n\.dash-subs-chart \{[^}]*\}/)?.[0] || '';
  // A flexible plot row stretched with the calendar card and redrew its bars
  // on every day pick or month step.
  assert.match(rule, /flex: none;/);
  assert.match(rule, /grid-template-rows: auto \d+px auto;/);
  assert.doesNotMatch(rule, /1fr/);
});

test('the editor reads what a record has paid as a price, not a ledger amount', () => {
  const subscriptionText = require('../../src/shared/subscriptionText');
  const { normalizeSubscription } = require('../../src/shared/subscriptionDisplay');
  const currencyApi = {
    normalizeCurrency: (code) => code,
    CURRENCY_RATES: { HKD: { symbol: 'HK$' } },
    currencyFractionDigits: () => 2,
    convertUsd: (usd) => usd
  };
  const subscription = normalizeSubscription({ provider: 'codex', startDate: '2025-01-06', amountMinor: 15600, currency: 'HKD' });
  assert.equal(subscriptionText.paidToDateText(currencyApi, subscription, '2026-12-08'), 'HK$3744.00');
  assert.equal(subscriptionText.paidToDateText(currencyApi, subscription, '2026-12-08', '', { reading: true }), 'HK$3,744');
  assert.match(read('subscriptionEditor.js'), /subscriptionText\.paidToDateText\(currencyApi, editing, today, '', \{ reading: true \}\)/);
});

test('the Subscriptions page adds from its Services heading, with no page-foot actions', () => {
  const app = read('app.js');
  const start = app.indexOf('function renderSubscriptionsPanel(');
  const body = app.slice(start, app.indexOf('\n}\n', start));
  assert.match(body, /add\.className = 'subscription-group-add subs-head-add';/);
  assert.match(body, /subscriptionSectionHead\(t\('subscriptions\.view\.services'\), [^\n]+, add\)\);/);
  // The Dashboard has its own launcher in the view menu; a second one here
  // opened its Overview, not this page.
  assert.doesNotMatch(body, /subs-actions|openDashboard/);
  assert.match(app, /querySelector\('\.subs-head-add, \.home-empty-action'\)/);
});

test('the Dashboard calendar list scrolls inside the row instead of growing it', () => {
  const css = read('dashboard/dashboard.css');
  const view = read('dashboard/subscriptionsView.js');
  // Beside the overview the card takes the row's height and its list scrolls;
  // stacked, it keeps its own height.
  assert.match(css, /@media \(min-width: 901px\) \{\s*\.dash-subs-top > \.dash-subs-calendar-card \{ contain: size; \}[^}]*?\*\/\s*\.dash-subs-calendar-card > \.dash-subs-calendar-list \{ flex: 1 1 0; min-height: 0; overflow-y: auto; scrollbar-width: none; \}\s*\.dash-subs-calendar-card > \.dash-subs-calendar-list::-webkit-scrollbar \{ display: none; \}/);
  assert.match(css, /\.dash-subs-calendar-list \{ display: grid; grid-auto-rows: max-content;/);
  // Every upcoming charge is listed; none past a fourth is dropped.
  assert.match(view, /for \(const item of upcoming\) body\.append\(upcomingRow\(item\)\);/);
  assert.doesNotMatch(view, /upcoming\.slice\(0, 4\)/);
  // A redraw of the same list keeps its scroll position.
  assert.match(view, /const scrollTop = previous\.list === listKey \? previous\.card\?\.querySelector\('\.dash-subs-calendar-list'\)\?\.scrollTop \|\| 0 : 0;/);
  // It scrolls without a bar, like the Dashboard's other in-card lists.
  assert.doesNotMatch(read('overlayScrollbar.js'), /dash-subs-calendar-list/);
});

test('the Dashboard tab replays its entry, and the calendar eases what a press changed', () => {
  const view = read('dashboard/subscriptionsView.js');
  const dashboard = read('dashboard/dashboard.js');
  assert.match(dashboard, /getDashboardSubscriptions\(\)\?\.render\(els\.subscriptionsPane, \{ entry: lastRenderedTab !== state\.tab \}\);/);
  assert.match(view, /if \(entry && view\.chart\) \{\s*view\.chart\.drawn = false;\s*view\.chartMotion = true;/);
  // The reveal targets what the pane renders.
  assert.match(dashboard, /querySelectorAll\('\.dash-subs-top > \*, \.dash-subs-catalog'\)/);
  assert.match(view, /card\.querySelector\('\.subs-cal-grid'\)\?\.animate\(/);
  // Only what changed moves: the list when its content changed, the card's height
  // instead of a jump, and never a pop on the picked day.
  assert.match(view, /if \(previous\.list !== listKey\) \{/);
  assert.match(view, /card\.animate\(\[\{ height: `\$\{fromHeight\}px` \}, \{ height: `\$\{toHeight\}px` \}\]/);
  assert.doesNotMatch(view, /is-selected'\)\?\.animate|scale\(0\.9\)/);
  // Any redraw hands the keyboard back to the control it was on, found again by identity.
  assert.match(view, /const focus = focusedControl\(container\);/);
  assert.match(view, /if \(!focus \|\| container\.contains\(container\.ownerDocument\.activeElement\)\) return;/);
  // Empty and populated states share the unified top + catalog render and focus handoff,
  // and the empty ghost chart updates through the same patch cache as populated draws.
  assert.match(view, /placeChildren\(container, \[\.\.\.nodes, view\.top, view\.catalog\]\);\s*restoreFocus\(container, focus\);/);
  assert.match(view, /dash-subs-empty-grid[\s\S]*?dash-subs-empty-callout[\s\S]*?dash-subs-ghost-card/);
  assert.match(view, /dash-subs-ghost-chart[\s\S]*?if \(deps\.chartMotion\) deps\.chartMotion\.patch\(chart\.plot, html\);/);
  // A redraw keeps the chart tooltip on the bar under it.
  assert.match(dashboard, /activeHover\.kind === 'subscriptions'\) \{\s*if \(state\.tab !== 'subscriptions' \|\| !getDashboardSubscriptions\(\)\?\.refreshTooltip\(\)\) hideTooltip\(\);/);
  // Closing the drawer hands focus back to the row that opened it.
  assert.match(dashboard, /const opener = state\.drawer\?\.kind === 'subscription' \? state\.drawer\.opener : null;/);
});

test('the value line follows the scope, and the figures count or roll on a switch', () => {
  const app = read('app.js');
  assert.match(app, /const roi = widgetSubscriptionValue\(list, today, scope\);/);
  assert.doesNotMatch(app, /scope === 'month' \? widgetCombinedSubscriptionRoi/);
  assert.match(app, /subscriptionFigure\(amountValue, 'total', totalUsd\);/);
  assert.match(app, /panel\.replaceChildren\(frag\);\s*panel\.scrollTop = scrollTop;[\s\S]{0,600}?playSubscriptionFigures\(\);\s*\}/);
  // The year/total value waits for the monthly history rather than reading one month.
  // Year and All ask on every render (the loader skips an unchanged history), so a
  // month that closes while the page is open is counted once History has it.
  assert.match(app, /if \(scope !== 'month'\) \{[^}]*void loadHomeHistory\(\);\s*if \(!\(Array\.isArray\(monthly\) && monthly\.length > 0\)\) return null;/);
  const view = read('dashboard/subscriptionsView.js');
  assert.match(view, /const yearRoi = subscriptionValue\(list, today, 'year'\);/);
});

test('the Dashboard adds from one quiet heading button, not from every card', () => {
  const view = read('dashboard/subscriptionsView.js');
  const css = read('dashboard/dashboard.css');
  assert.doesNotMatch(view, /dash-subs-card-add|subscriptions\.settings\.addFor/);
  assert.doesNotMatch(css, /\.dash-subs-card-add/);
  assert.match(view, /const add = el\('button', 'dash-subs-add', t\('settings\.subscriptions\.add'\)\);/);
  // Outlined like the rest of the Dashboard's controls, not a solid fill.
  const rule = css.match(/\.dash-subs-add \{[^}]*\}/)[0];
  assert.match(rule, /background: none;/);
  assert.match(rule, /box-shadow: inset 0 0 0 1px rgba\(var\(--line-rgb\), 0\.18\);/);
  assert.match(rule, /color: var\(--text\);/);
});

test('the editor asks only for a service, since binding an account is optional', () => {
  const i18n = read('i18n.js');
  assert.match(i18n, /'settings\.subscriptions\.errorAccount': 'Choose a service first\.'/);
  assert.match(i18n, /'settings\.subscriptions\.errorAccount': '請先選擇服務。'/);
  assert.doesNotMatch(i18n, /errorAccount['"]: ['"][^'"]*(account|帳號|账号|계정|アカウント|cuenta|conta)/i);
});

test('the Subscriptions total sits in the pinned total-panel slot above Back to Home and collapses cleanly in compact strip height', () => {
  const html = read('index.html');
  const css = read('styles.css');
  const app = read('app.js');
  // #subscriptionTotalPanel sits between .total-panel and #viewBackRow so it stays pinned like TOTAL TOKENS.
  assert.match(html, /<section class="total-panel">[\s\S]*?<\/section>\s*<section id="subscriptionTotalPanel" class="total-panel subscription-total-panel hidden"><\/section>\s*<div id="viewBackRow"/);
  // Token total hides in subscriptions mode without hiding the subscription total panel.
  assert.match(css, /\.shell:is\(\.plugin-page-mode, \.subscriptions-mode\) > \.total-panel:not\(\.subscription-total-panel\),/);
  assert.match(css, /\.shell:not\(\.subscriptions-mode\) > \.subscription-total-panel,/);
  // Compact strip progressive collapse must follow .subscriptions-panel { ... display: grid ... } so cascade order hides the scrollable panel and secondary bars while the pinned total stays visible.
  const panelRule = css.match(/\.subscriptions-panel\s*\{[^}]*display:\s*grid;/);
  const compactCollapse = css.match(/@media\s*\(max-height:\s*240px\)\s*\{\s*\.subscriptions-panel,\s*\.subscription-total-panel\s*:is\(\.subs-share,\s*\.subs-legend\)\s*\{\s*display:\s*none;\s*\}\s*\}/);
  assert.ok(panelRule && compactCollapse && compactCollapse.index > panelRule.index);
  // Empty state keeps the pinned total panel visible with the $0 summary and shows static ghost service cards below the empty callout; populated state renders summary directly into it.
  assert.match(app, /if \(list\.length === 0\) \{[\s\S]*?subscriptionHero\(list, \[\], today, emptySpend\);[\s\S]*?els\.subscriptionTotalPanel\?\.replaceChildren\(\.\.\.summary\);[\s\S]*?els\.subscriptionTotalPanel\?\.classList\.remove\('hidden'\);[\s\S]*?subs-empty-card[\s\S]*?subs-empty-ghost/);
  assert.match(app, /els\.subscriptionTotalPanel\?\.replaceChildren\(\.\.\.summary\);\s*els\.subscriptionTotalPanel\?\.classList\.remove\('hidden'\);/);
});

test('the Dashboard view tabs hold still when Subscriptions hides the period control', () => {
  const html = read('dashboard/dashboard.html');
  const css = read('dashboard/dashboard.css');
  const dashboard = read('dashboard/dashboard.js');
  // Both controls share the centred middle column.
  assert.match(html, /<div class="dash-header-center">\s*<div id="periodSelect"[^>]*><\/div>\s*<nav class="dash-tabs"/);
  assert.match(css, /\.dash-header \{[^}]*display: grid;\s*grid-template-columns: minmax\(max-content, 1fr\) minmax\(0, max-content\) minmax\(max-content, 1fr\);/);
  // Hidden by fading in place, never by collapsing the space it held.
  assert.match(css, /\.dash-period-seg\.is-off \{[^}]*visibility: hidden;/);
  assert.match(dashboard, /els\.periodSelect\.classList\.toggle\('is-off', periodOff\);\s*els\.periodSelect\.inert = periodOff;/);
  assert.doesNotMatch(dashboard, /periodSelect\?\.classList\.toggle\('hidden'/);
});

test('rows show the plan a record is on and each payment its own plan', () => {
  const view = read('dashboard/subscriptionsView.js');
  const app = read('app.js');
  const dashboard = read('dashboard/dashboard.js');
  const windows = read('limits/windowsView.js');
  // Upcoming payments name the plan they bill, not the record's latest one.
  assert.match(view, /\{ tags: planTags\(item\.planName\) \}/);
  assert.match(app, /\{ tags: item\.planName \? \[subscriptionUi\.planTag\(item\.planName\)\] : \[\] \}/);
  // Record rows, the drawer and the limits tooltip read the current plan.
  assert.match(view, /const plan = subscriptionApi\.currentPeriod\(sub, today\) \|\| sub;/);
  assert.match(view, /reading\(price\(plan\.currency, plan\.amountMinor\), `\/ \$\{subscriptionText\.cadenceText\(t, plan\)\}`\)/);
  assert.match(app, /function subscriptionCurrentPlan\(subscription, today\) \{\s*return subscriptionApi\.currentPeriod\(subscription, today\) \|\| subscription;/);
  assert.match(dashboard, /TokenMonitorSubscriptionDisplay\.currentPeriod\(sub,/);
  assert.match(windows, /subscriptionText\.priceText\(t, currencyApi, plan\)/);
  for (const source of [view, app]) assert.doesNotMatch(source, /price(MinorText)?\([^)]*subscription\.amountMinor|sub\.amountMinor\)/);
});

test('Dashboard tags name the plan, and a filter with nothing left stops applying', () => {
  const view = read('dashboard/subscriptionsView.js');
  // planTags takes a plan name; every caller passes one.
  for (const [, arg] of view.matchAll(/planTags\(([^)]*)\)/g)) {
    if (arg === 'planName') continue;
    assert.match(arg, /planName$/, arg);
  }
  assert.match(view, /if \(viewState\.filter !== 'all' && !\(counts\[viewState\.filter\] > 0\)\) viewState\.filter = 'all';\s*placeChildren\(view\.catalogTools/);
});

test('a save that lands after the sheet closed still shows, and tooltip notes wrap', () => {
  const app = read('app.js');
  assert.match(app, /if \(saved && state\.subscriptionEditor === mounted && mounted\?\.root\?\.isConnected !== false\) state\.subscriptionSaved = true;\s*else if \(saved\) preserveSettingsPanelScroll\(renderSubscriptionWrite\);/);
  const windows = read('limits/windowsView.js');
  assert.equal(windows.match(/value: subscription\.note, wrap: true \}/g)?.length, 2);
  assert.match(windows, /if \(row\.wrap\) value\.classList\.add\('subscription-tooltip-note'\);/);
  const styles = read('styles.css');
  assert.match(styles, /\.limit-detail-tooltip-row span\.subscription-tooltip-note \{[^}]*max-width: 210px;[^}]*white-space: normal;/);
});

test('the Dashboard legend, next-payment sort and points balances read the right figures', () => {
  const view = read('dashboard/subscriptionsView.js');
  // The legend names every service stacked in the range, ended or not.
  assert.match(view, /for \(const group of groups\.filter\(\(entry\) => stacked\.has\(entry\.key\)\)\)/);
  assert.doesNotMatch(view, /!entry\.ended && entry\.monthlyUsd > 0/);
  // "Next" sorts by the next payment, not when coverage runs out.
  assert.match(view, /subscriptionApi\.nextChargeDate\(subscription, today\)/);
  // A balance in points is shown but never set against money put in.
  assert.match(read('app.js'), /fraction: poured > 0 && subscriptionApi\.isMoneyCurrency\(currency, currencyApi\)/);
});

test('Settings keeps cents and real ends, custom adds keep their name, and a cancelled drag keeps the draft', () => {
  const app = read('app.js');
  // Totals in Settings carry cents like the rows above them.
  assert.match(app, /total: subscriptionText\.usdText\(currencyApi, currentCurrency\(\), subscriptionApi\.monthlyTotalUsd\(list, currencyApi\)\)/);
  assert.match(app, /facts\.push\(`\$\{subscriptionText\.usdText\(currencyApi, currentCurrency\(\), group\.monthlyUsd\)\}/);
  // A deleted record hands focus to Add.
  assert.match(app, /\(row\?\.querySelector\('\.subscription-row-edit'\) \|\| els\.subscriptionAddToggle\)\?\.focus\(\);/);
  // Adding to a custom service starts on its name.
  assert.match(app, /customName: subscriptionApi\.isCustomProvider\(providerId\) \? lead\?\.customName \|\| '' : ''/);
  assert.match(read('subscriptionEditor.js'), /customNameInput\.value = editing\?\.customName \|\| start\.customName \|\| '';/);
  // A held usage view still clears the Subscriptions chrome.
  assert.match(app, /if \(messageKey && !state\.periodLoadingReason\) \{\s*\/\/[^\n]*\n\s*els\.shell\.classList\.toggle\('subscriptions-mode', state\.breakdown === 'subscriptions'\);/);
  // Only a completed swipe dismisses the sheet.
  assert.match(app, /grabber\.addEventListener\('pointercancel', \(event\) => release\(event, false\)\);/);
  assert.match(app, /if \(completed && pulled > 80\) closeSubscriptionEditor\(\);/);
  // Cancel redraws the summary from the list as it is now, and the write base
  // follows it on the same hub, in Settings and in the Dashboard drawer alike.
  assert.match(read('subscriptionEditor.js'), /options\.rebase\?\.\(\);\s*const next = mount\(container, \{ \.\.\.options, start: \{ id: editing\.id \} \}\);/);
  assert.match(app, /rebase: \(\) => \{\s*const now = subscriptionSettingsVersion\(\);\s*if \(now\.hub === state\.subscriptionFormBase\?\.hub\) state\.subscriptionFormBase = now;/);
  assert.match(read('dashboard/subscriptionsDrawer.js'), /rebase: \(\) => \{\s*const now = version\(deps\.getSettings\(\)\);\s*if \(now\.hub === formBase\.hub\) formBase = now;/);
});
