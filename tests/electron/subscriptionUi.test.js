'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const uploadedIcon = require('../fixtures/subscriptionIcon');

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

test('the service name supplies a complete leading character until an icon is uploaded', () => {
  for (const [label, initial] of [['mosaic', 'M'], ['👩🏽‍💻 Mosaic', '👩🏽‍💻'], ['✦ Mosaic', '✦']]) {
    assert.equal(subscriptionUi.brandTile({ label }).children[0].textContent, initial);
    const image = subscriptionUi.brandTile({ label, customIcon: uploadedIcon }).children[0];
    assert.equal(image.tagName, 'IMG');
    assert.equal(image.src, uploadedIcon);
  }
});

test('custom tiles fall back to the service initial for preview icon values', () => {
  for (const customIcon of ['emoji:🎨', 'symbol:zap']) {
    const tile = subscriptionUi.brandTile({ label: 'Mosaic', customIcon });
    assert.equal(tile.children[0].className, 'subs-tile-initial');
    assert.equal(tile.children[0].textContent, 'M');
  }
});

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
  assert.match(view, /\{ tags: planTags\(item\.planName, title\) \}/);
  assert.match(app, /\{ tags: item\.planName && item\.planName !== title \? \[subscriptionUi\.planTag\(item\.planName\)\] : \[\] \}/);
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
    if (arg === 'planName, title') continue;
    assert.match(arg, /planName, title$/, arg);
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

test('multi-account upcoming rows, email masking, key-first counting, ending labels, and top-up balance rings behave consistently across Dashboard and Widget', () => {
  const vm = require('node:vm');
  const accountIdentityApi = require('../../src/electron/renderer/accountIdentity');
  const subscriptionApi = require('../../src/shared/subscriptionDisplay');
  const subscriptionText = require('../../src/shared/subscriptionText');
  const limitProviders = require('../../src/shared/limits/providers');
  const balanceDisplayApi = require('../../src/shared/limits/balanceDisplay');
  const currencyApi = require('../../src/shared/currency');
  const subscriptionEditorApi = require('../../src/electron/renderer/subscriptionEditor');
  const prevGlobals = {
    TokenMonitorSubscriptionDisplay: globalThis.TokenMonitorSubscriptionDisplay,
    TokenMonitorSubscriptionText: globalThis.TokenMonitorSubscriptionText,
    TokenMonitorLimitProviders: globalThis.TokenMonitorLimitProviders,
    TokenMonitorAccountIdentity: globalThis.TokenMonitorAccountIdentity,
    TokenMonitorLimitBalanceDisplay: globalThis.TokenMonitorLimitBalanceDisplay,
    TokenMonitorSubscriptionUi: globalThis.TokenMonitorSubscriptionUi,
    TokenMonitorSubscriptionEditor: globalThis.TokenMonitorSubscriptionEditor
  };
  Object.assign(globalThis, {
    TokenMonitorSubscriptionDisplay: subscriptionApi,
    TokenMonitorSubscriptionText: subscriptionText,
    TokenMonitorLimitProviders: limitProviders,
    TokenMonitorAccountIdentity: accountIdentityApi,
    TokenMonitorLimitBalanceDisplay: balanceDisplayApi,
    TokenMonitorSubscriptionUi: subscriptionUi,
    TokenMonitorSubscriptionEditor: subscriptionEditorApi
  });
  const viewPath = require.resolve('../../src/electron/renderer/dashboard/subscriptionsView');
  delete require.cache[viewPath];
  const { createDashboardSubscriptionsController } = require(viewPath);

  // Extend FakeElement minimally for DOM tree traversal in this test only.
  class TestEl extends FakeElement {
    constructor(tag) {
      super(tag);
      this.dataset = {};
      this.parentNode = null;
      this.ownerDocument = { activeElement: null };
    }
    get textContent() {
      if (this.children?.length) {
        return this.children.map((c) => (typeof c === 'string' ? c : (c?.textContent || ''))).join('');
      }
      return this._text || '';
    }
    set textContent(value) {
      if (this.children) {
        for (const c of this.children) {
          if (c && typeof c === 'object') c.parentNode = null;
        }
        this.children = [];
      }
      this._text = value === null || value === undefined ? '' : String(value);
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n && typeof n === 'object') n.parentNode = this;
        this.children.push(n);
      }
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }
    insertBefore(node, ref) {
      node.remove?.();
      node.parentNode = this;
      const i = ref ? this.children.indexOf(ref) : -1;
      if (i === -1) this.children.push(node);
      else this.children.splice(i, 0, node);
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    findAll(pred, out = []) {
      for (const c of this.children) {
        if (c && typeof c === 'object') {
          if (pred(c)) out.push(c);
          c.findAll?.(pred, out);
        }
      }
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel) {
      const cls = sel.startsWith('.') ? sel.slice(1) : '';
      return cls ? this.findAll((n) => n.classList?.contains(cls)) : [];
    }
  }
  const prevDocument = global.document;
  global.document = {
    createElement: (tag) => new TestEl(tag),
    createElementNS: (_, tag) => new TestEl(tag),
    createTextNode: (text) => ({ textContent: String(text) })
  };

  try {
    const subs = [
      // S1 + S4: two Antigravity accounts whose emails collide under masking;
      // the first live account has only accountKey (no email/name), so its saved
      // binding email must still be masked and disambiguated against its peer.
      {
        id: 'ag-1', provider: 'antigravity', kind: 'plan', planName: 'Pro',
        amountMinor: 500, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-21', renewalDay: 21,
        bindingMode: 'account', binding: { accountKey: 'ag:alpha', profileName: '', accountEmail: 'javis.alpha@gmail.com' }
      },
      {
        id: 'ag-2', provider: 'antigravity', kind: 'plan', planName: 'Pro',
        amountMinor: 500, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-25', renewalDay: 25,
        bindingMode: 'account', binding: { accountKey: 'ag:beta', profileName: '', accountEmail: 'javis.beta@gmail.com' }
      },
      // S4 (keyless): two distinct emails with no account keys that mask to the
      // same string ("j***s@example.com") disambiguate with slot index (#1 / #2).
      {
        id: 'cu-1', provider: 'cursor', kind: 'plan', planName: 'Pro',
        amountMinor: 2000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-22', renewalDay: 22,
        bindingMode: 'account', binding: { accountKey: '', profileName: '', accountEmail: 'javis@example.com' }
      },
      {
        id: 'cu-2', provider: 'cursor', kind: 'plan', planName: 'Pro',
        amountMinor: 2000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-26', renewalDay: 26,
        bindingMode: 'account', binding: { accountKey: '', profileName: '', accountEmail: 'jonas@example.com' }
      },
      // S4 (shared-key multi-record slot + second account): a top-up ledger and
      // cancelling plan sharing one accountKey with different saved emails must
      // resolve one canonical slot identity so neither collides with a second
      // account whose masked email would otherwise match the stale binding.
      {
        id: 'cx-topup', provider: 'codex', kind: 'topup', planName: 'Credits',
        amountMinor: 1000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-09-01',
        topUps: [{ id: 't0', date: '2026-09-01', amountMinor: 1000, currency: 'USD', creditAmountMinor: 1000, creditCurrency: 'USD' }],
        bindingMode: 'account', binding: { accountKey: 'cx:shared', profileName: '', accountEmail: 'alice@example.com' }
      },
      {
        id: 'cx-plan', provider: 'codex', kind: 'plan', planName: 'Plus',
        amountMinor: 2000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-23', renewalDay: 23,
        endDate: '2026-12-23',
        bindingMode: 'account', binding: { accountKey: 'cx:shared', profileName: '', accountEmail: 'javis@example.com' }
      },
      {
        id: 'cx-other', provider: 'codex', kind: 'plan', planName: 'Pro',
        amountMinor: 20000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-27', renewalDay: 27,
        bindingMode: 'account', binding: { accountKey: '', profileName: '', accountEmail: 'jonas@example.com' }
      },
      // S3: recurring plan + top-up ledger sharing ONE accountKey with different
      // saved emails must count as 1 account (keeping service title on upcoming rows).
      {
        id: 'ds-plan', provider: 'deepseek', kind: 'plan', planName: 'Pro',
        amountMinor: 1000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-18', renewalDay: 18,
        endDate: '2026-12-18',
        bindingMode: 'account', binding: { accountKey: 'ds:one', profileName: 'OldName', accountEmail: 'old@example.com' }
      },
      {
        id: 'ds-topup', provider: 'deepseek', kind: 'topup', planName: 'Pay-as-you-go',
        amountMinor: 2000, currency: 'CNY', billingCycle: 'monthly', startDate: '2026-08-01',
        topUps: [{ id: 't1', date: '2026-08-01', amountMinor: 2000, currency: 'CNY', creditAmountMinor: 2000, creditCurrency: 'CNY' }],
        bindingMode: 'account', binding: { accountKey: 'ds:one', profileName: 'NewName', accountEmail: 'new@example.com' }
      },
      // Rotated credential key alias: a plan saving an old key and a top-up
      // saving the new key both resolve to one live account via accountKeyAliases,
      // so they must count as 1 account and never get #1 / #2 suffixes.
      {
        id: 'gk-plan', provider: 'grok', kind: 'plan', planName: 'SuperGrok',
        amountMinor: 3000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-24', renewalDay: 24,
        bindingMode: 'account', binding: { accountKey: 'gk:old', profileName: '', accountEmail: '' }
      },
      {
        id: 'gk-topup', provider: 'grok', kind: 'topup', planName: 'API',
        amountMinor: 1000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-09-01',
        topUps: [{ id: 't-gk', date: '2026-09-01', amountMinor: 1000, currency: 'USD', creditAmountMinor: 1000, creditCurrency: 'USD' }],
        bindingMode: 'account', binding: { accountKey: 'gk:new', profileName: '', accountEmail: '' }
      },
      // Partial live match with shared saved key across two live accounts:
      // top-up (unmatched) and plan (matched by email) share savedKey "cl:old",
      // so the unmatched top-up joins the resolved slot and Claude counts as 1 account.
      {
        id: 'cl-topup', provider: 'claude', kind: 'topup', planName: 'API',
        amountMinor: 1000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-09-01',
        topUps: [{ id: 't-cl', date: '2026-09-01', amountMinor: 1000, currency: 'USD', creditAmountMinor: 1000, creditCurrency: 'USD' }],
        bindingMode: 'account', binding: { accountKey: 'cl:old', profileName: '', accountEmail: '' }
      },
      {
        id: 'cl-plan', provider: 'claude', kind: 'plan', planName: 'Pro',
        amountMinor: 2000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-28', renewalDay: 28,
        bindingMode: 'account', binding: { accountKey: 'cl:old', profileName: '', accountEmail: 'claire@example.com' }
      },
      // S2: low-balance money top-up (<20% urgent) and non-money CREDITS top-up (quiet dash ring).
      {
        id: 'or-low', provider: 'openrouter', kind: 'topup', planName: 'API Credits',
        amountMinor: 5000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-01',
        topUps: [{ id: 't2', date: '2026-10-01', amountMinor: 5000, currency: 'USD', creditAmountMinor: 5000, creditCurrency: 'USD' }],
        bindingMode: 'account', binding: { accountKey: 'or:low', profileName: 'API Credits', accountEmail: '' }
      },
      {
        id: 'pts-topup', provider: 'minimax', kind: 'topup', planName: 'Points',
        amountMinor: 1000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-01',
        topUps: [{ id: 't3', date: '2026-10-01', amountMinor: 1000, currency: 'USD', creditAmountMinor: 1000, creditCurrency: 'CREDITS' }],
        bindingMode: 'account', binding: { accountKey: 'mm:pts', profileName: 'Points', accountEmail: '' }
      },
      {
        id: 'custom-pro', provider: 'custom', customName: 'Mosaic', customAccountName: 'Pro', planName: 'Pro',
        amountMinor: 2000, currency: 'USD', interval: 'month', startDate: '2026-10-20'
      },
      {
        id: 'custom-team', provider: 'custom', customName: 'Mosaic', customAccountName: 'Studio', planName: 'Team',
        amountMinor: 3000, currency: 'USD', interval: 'month', startDate: '2026-10-20'
      },
      {
        id: 'cx-manual', provider: 'codex', bindingMode: 'none', customAccountName: 'work@example.com', planName: 'Plus',
        amountMinor: 2000, currency: 'USD', interval: 'month', startDate: '2026-10-20'
      },
      {
        id: 'cx-unnamed', provider: 'codex', bindingMode: 'none', planName: 'Plus',
        amountMinor: 2000, currency: 'USD', interval: 'month', startDate: '2026-11-09'
      },
      {
        id: 'gemini-manual', provider: 'gemini', bindingMode: 'none', customAccountName: 'personal@example.com', planName: 'Pro',
        amountMinor: 2000, currency: 'USD', interval: 'month', startDate: '2026-10-20'
      },
      {
        id: 'zai-manual', provider: 'zai', bindingMode: 'none', customAccountName: 'Work credits', kind: 'topup', planName: 'API',
        currency: 'USD', topUps: [{ id: 'zai-charge', date: '2026-12-20', amountMinor: 1000 }]
      }
    ];
    const liveAccounts = [
      { provider: 'antigravity', accountKey: 'ag:alpha', status: 'ok', windows: [] },
      { provider: 'antigravity', accountKey: 'ag:beta', accountEmail: 'javis.beta@gmail.com', status: 'ok', windows: [] },
      { provider: 'deepseek', accountKey: 'ds:one', status: 'ok', windows: [{ id: 'bal', metric: 'credits', remaining: 6.86, currency: 'CNY' }] },
      { provider: 'grok', accountKey: 'gk:new', accountKeyAliases: ['gk:old'], accountName: 'API', status: 'ok', windows: [] },
      { provider: 'claude', accountKey: 'cl:new', accountEmail: 'claire@example.com', status: 'ok', windows: [] },
      { provider: 'claude', accountKey: 'cl:other', accountEmail: 'other@example.com', status: 'ok', windows: [] },
      { provider: 'openrouter', accountKey: 'or:low', status: 'ok', windows: [{ id: 'bal', metric: 'credits', remaining: 6.5, currency: 'USD' }] },
      { provider: 'minimax', accountKey: 'mm:pts', status: 'ok', windows: [{ id: 'bal', metric: 'credits', remaining: 400, currency: 'CREDITS' }] }
    ];
    const fakeToday = subscriptionApi.todayString;
    subscriptionApi.todayString = () => '2026-12-09';
    try {
      const controller = createDashboardSubscriptionsController({
        subscriptionApi,
        subscriptionUi,
        subscriptionText,
        currencyApi,
        accountIdentityApi,
        balanceDisplayApi,
        getSettings: () => ({ subscriptions: subs, maskLimitAccountEmails: true }),
        getStats: () => ({ limits: { providers: liveAccounts } }),
        getCurrency: () => 'USD',
        getLocale: () => 'en-US',
        t: (key, vars) => (key === 'subscriptions.upcoming.ends' ? 'Ends'
          : key === 'subscriptions.record.balance' ? `Balance ${vars?.balance}`
            : key),
        brandColors: {},
        chartMotion: { reduced: () => true },
        rerender() {},
        openSubscriptionDrawer() {}
      });
      const container = new TestEl('section');
      controller.render(container);

      const calList = container.querySelector('.dash-subs-calendar-list');
      const rowsById = new Map(calList.querySelectorAll('.subs-row').map((r) => [r.dataset.subscriptionId, r]));
      assert.equal(rowsById.get('custom-pro').querySelector('.subs-row-name').textContent, 'Pro');
      assert.equal(rowsById.get('custom-team').querySelector('.subs-tag').textContent, 'Team');
      assert.equal(rowsById.get('cx-manual').querySelector('.subs-row-name').children[0].textContent, 'w***k@example.com');
      assert.equal(rowsById.get('gemini-manual').querySelector('.subs-row-name').children[0].textContent, 'p***l@example.com');

      // S1 + S4: neither Antigravity upcoming row leaks a raw email, and both are disambiguated.
      const ag1Name = rowsById.get('ag-1').querySelector('.subs-row-name').children[0].textContent;
      const ag2Name = rowsById.get('ag-2').querySelector('.subs-row-name').children[0].textContent;
      const ag1Sub = rowsById.get('ag-1').querySelector('.subs-row-sub').children[0].textContent;
      assert.doesNotMatch(ag1Name, /javis\.alpha@gmail\.com/);
      assert.doesNotMatch(ag2Name, /javis\.beta@gmail\.com/);
      assert.notEqual(ag1Name, ag2Name);
      assert.match(ag1Sub, /^Antigravity · /);

      // S4 (keyless masked-email collision): disambiguated with #1 and #2 on
      // both upcoming rows and service cards.
      const cu1Name = rowsById.get('cu-1').querySelector('.subs-row-name').children[0].textContent;
      const cu2Name = rowsById.get('cu-2').querySelector('.subs-row-name').children[0].textContent;
      assert.equal(cu1Name, 'j***s@example.com · #1');
      assert.equal(cu2Name, 'j***s@example.com · #2');

      // S4 (shared-key slot consistency): records sharing cx:shared resolve one
      // canonical display identity across upcoming rows and service cards, never
      // colliding with cx-other's masked email.
      const cxPlanUpcoming = rowsById.get('cx-plan').querySelector('.subs-row-name').children[0].textContent;
      const cxOtherUpcoming = rowsById.get('cx-other').querySelector('.subs-row-name').children[0].textContent;
      assert.equal(cxPlanUpcoming, 'a***e@example.com');
      assert.equal(cxOtherUpcoming, 'j***s@example.com');
      assert.notEqual(cxPlanUpcoming, cxOtherUpcoming);

      // S3 + ending row: DeepSeek has 1 unique accountKey across plan + top-up, so upcoming row keeps service name,
      // date-only left subtitle (no duplicate "Ends"), and "Ends" only in the right-hand reading.
      const dsRow = rowsById.get('ds-plan');
      assert.equal(dsRow.querySelector('.subs-row-name').children[0].textContent, 'DeepSeek');
      assert.doesNotMatch(dsRow.querySelector('.subs-row-sub').children[0].textContent, /Ends/i);
      assert.equal(dsRow.querySelector('.subs-row-value').textContent, 'Ends');

      // Rotated key alias resolves both Grok records to one live account: upcoming row keeps service name
      // and both service-card rows render "API" without #1 / #2 disambiguation suffixes.
      assert.equal(rowsById.get('gk-plan').querySelector('.subs-row-name').children[0].textContent, 'Grok');

      // Partial live match with shared saved key: unmatched cl-topup joins cl-plan's resolved slot,
      // keeping Claude as 1 account with identical canonical label on both service-card rows.
      assert.equal(rowsById.get('cl-plan').querySelector('.subs-row-name').children[0].textContent, 'Claude');

      // S2 + S4 on Dashboard service cards.
      const cardRows = new Map(container.querySelectorAll('.subs-acc').map((r) => [r.dataset.subscriptionId, r]));
      assert.equal(cardRows.get('cl-topup').querySelector('.subs-row-name').children[0].textContent, 'c***e@example.com');
      assert.equal(cardRows.get('cl-plan').querySelector('.subs-row-name').children[0].textContent, 'c***e@example.com');
      assert.equal(cardRows.get('gk-plan').querySelector('.subs-row-name').children[0].textContent, 'API');
      assert.equal(cardRows.get('gk-topup').querySelector('.subs-row-name').children[0].textContent, 'API');
      assert.equal(cardRows.get('cu-1').querySelector('.subs-row-name').children[0].textContent, 'j***s@example.com · #1');
      assert.equal(cardRows.get('cu-2').querySelector('.subs-row-name').children[0].textContent, 'j***s@example.com · #2');
      assert.equal(cardRows.get('cx-topup').querySelector('.subs-row-name').children[0].textContent, 'a***e@example.com');
      assert.equal(cardRows.get('cx-plan').querySelector('.subs-row-name').children[0].textContent, 'a***e@example.com');
      assert.equal(cardRows.get('cx-other').querySelector('.subs-row-name').children[0].textContent, 'j***s@example.com');
      const manualName = cardRows.get('cx-manual').querySelector('.subs-row-name');
      assert.equal(manualName.children[0].textContent, 'w***k@example.com');
      assert.equal(manualName.children[0].classList.contains('is-unbound'), false);
      const unboundTag = manualName.querySelectorAll('.subs-tag').find(tag => tag.textContent === 'subscriptions.summary.unbound');
      assert.ok(unboundTag);
      assert.equal(unboundTag.classList.contains('is-warn'), false);
      const unnamedRow = cardRows.get('cx-unnamed');
      const unnamedName = unnamedRow.querySelector('.subs-row-name');
      assert.equal(unnamedName.children[0].textContent, 'Plus');
      assert.equal(unnamedName.children[0].classList.contains('is-unbound'), false);
      assert.deepEqual(unnamedName.querySelectorAll('.subs-tag').map(tag => [tag.textContent, tag.classList.contains('is-warn')]), [
        ['subscriptions.summary.unbound', false]
      ]);
      assert.ok(unnamedRow.querySelector('.is-urgent'));
      // Cadence sits on the right beside the price, not repeated in the left subtitle.
      const ag1SubText = cardRows.get('ag-1').querySelector('.subs-row-sub').children[0].textContent;
      assert.match(ag1SubText, /settings\.subscriptions\.renewsOn/);
      assert.doesNotMatch(ag1SubText, /subscriptions\.editor\.(monthly|yearly)/);
      assert.match(cardRows.get('ag-1').querySelector('.subs-row-aux').textContent, /\/ settings\.subscriptions\.unitMonth/);
      const dsRing = cardRows.get('ds-topup').querySelector('.subs-ring');
      assert.equal(dsRing.querySelector('.subs-ring-label').textContent, '34%');
      assert.equal(dsRing.classList.contains('is-urgent'), false);
      assert.equal(dsRing.classList.contains('is-quiet'), false);

      const orRing = cardRows.get('or-low').querySelector('.subs-ring');
      assert.equal(orRing.querySelector('.subs-ring-label').textContent, '13%');
      assert.equal(orRing.classList.contains('is-urgent'), true);

      const ptsRing = cardRows.get('pts-topup').querySelector('.subs-ring');
      assert.equal(ptsRing.querySelector('.subs-ring-label').textContent, '—');
      assert.equal(ptsRing.classList.contains('is-quiet'), true);
      assert.match(ptsRing.getAttribute('aria-label'), /Balance/);

      container.querySelectorAll('.subs-cal-cell').find(cell => cell.dataset.date === '2026-12-20').click();
      controller.render(container);
      const dateRows = container.querySelector('.dash-subs-calendar-list').querySelectorAll('.subs-row');
      assert.equal(dateRows.find(row => row.dataset.subscriptionId === 'custom-pro').querySelector('.subs-row-name').textContent, 'Pro');
      assert.equal(dateRows.find(row => row.dataset.subscriptionId === 'custom-team').querySelector('.subs-tag').textContent, 'Team');
      assert.equal(dateRows.find(row => row.dataset.subscriptionId === 'zai-manual').querySelector('.subs-row-name').children[0].textContent, 'Work credits');
    } finally {
      subscriptionApi.todayString = fakeToday;
    }

    // 100% ring label gets the extra-compact class so 4 characters fit inside 22px.
    const fullRing = subscriptionUi.cycleRing({ fraction: 1, label: '100%' });
    assert.ok(fullRing.children[1].classList.contains('is-xlong'));

    // Verify Widget's matching helpers (peer disambiguation, masking, and top-up ring) directly.
    const app = read('app.js');
    const slice = (start, end) => app.slice(app.indexOf(start), app.indexOf(end));
    const widgetCtx = {
      document: global.document,
      state: { settings: { subscriptions: subs, maskLimitAccountEmails: true }, stats: { limits: { providers: liveAccounts } } },
      accountSlotLists: {},
      localDeviceLimitsProviders: () => [],
      limitProviderPresentationApi: { isWorkbuddyPlaceholder: () => false },
      subscriptionApi,
      subscriptionUi,
      subscriptionText,
      accountIdentityApi,
      clientColors: {},
      subscriptionTile: () => new TestEl('span'),
      currencyApi,
      currentLocale: () => 'en-US',
      t: (key, vars) => (key === 'subscriptions.record.balance' ? `Balance ${vars?.balance}`
        : key === 'settings.subscriptions.renewsOn' ? `Renews ${vars?.date}`
          : key)
    };
    vm.runInNewContext([
      slice('function limitProvidersForSubscriptions(', '\nfunction subscriptionAccountChoices('),
      slice('function subscriptionDisplayAccounts(', '\n// The plan the account already reports'),
      slice('function subscriptionRowAccountLabel(', '\nfunction subscriptionRowMeta('),
      slice('function subscriptionRecordDetail(', '\n// What a record costs'),
      slice('function subscriptionCycleRing(', '\n// A top-up ledger'),
      slice('function subscriptionRowNode(', '\n// The next 30 days as a line'),
      slice('function subscriptionAccountCount(', '\nfunction subscriptionAccountRow(')
    ].join('\n'), widgetCtx);

    const widgetAccounts = widgetCtx.subscriptionDisplayAccounts();
    const groups = subscriptionApi.groupSubscriptionsByService(subs, currencyApi, '2026-12-09');
    const multiIds = widgetCtx.subscriptionMultiAccountIds(groups, widgetAccounts);
    const peersBySubId = widgetCtx.subscriptionPeerMap(groups, widgetAccounts);
    const upcoming = subscriptionApi.upcomingCharges(subs, '2026-12-09');
    const widgetRow = id => widgetCtx.subscriptionUpcomingRow(upcoming.find(item => item.subscription.id === id), {
      interactive: false, multiIds, accounts: widgetAccounts, peersBySubId
    });
    assert.equal(widgetRow('custom-pro').querySelector('.subs-row-name').textContent, 'Pro');
    assert.equal(widgetRow('custom-team').querySelector('.subs-tag').textContent, 'Team');
    assert.equal(multiIds.has('gemini-manual'), false);
    assert.equal(widgetRow('gemini-manual').querySelector('.subs-row-name').children[0].textContent, 'p***l@example.com');
    assert.equal(multiIds.has('ag-1'), true);
    assert.equal(multiIds.has('ds-plan'), false);
    assert.equal(multiIds.has('gk-plan'), false);
    assert.equal(multiIds.has('cl-plan'), false);
    const byId = new Map(subs.map((s) => [s.id, s]));
    const wAg1 = widgetCtx.subscriptionUpcomingLabels(byId.get('ag-1'), 'Dec 21', { multiIds, accounts: liveAccounts, peersBySubId });
    const wAg2 = widgetCtx.subscriptionUpcomingLabels(byId.get('ag-2'), 'Dec 25', { multiIds, accounts: liveAccounts, peersBySubId });
    assert.doesNotMatch(wAg1.title, /javis\.alpha@gmail\.com/);
    assert.notEqual(wAg1.title, wAg2.title);
    assert.equal(wAg1.sub, 'Antigravity · Dec 21');
    const wCu1 = widgetCtx.subscriptionUpcomingLabels(byId.get('cu-1'), 'Dec 22', { multiIds, accounts: liveAccounts, peersBySubId });
    const wCu2 = widgetCtx.subscriptionUpcomingLabels(byId.get('cu-2'), 'Dec 26', { multiIds, accounts: liveAccounts, peersBySubId });
    assert.equal(wCu1.title, 'j***s@example.com · #1');
    assert.equal(wCu2.title, 'j***s@example.com · #2');
    assert.equal(widgetCtx.subscriptionRowAccountLabel(byId.get('cu-1'), null, peersBySubId.get('cu-1')), 'j***s@example.com · #1');
    assert.equal(widgetCtx.subscriptionRowAccountLabel(byId.get('cu-2'), null, peersBySubId.get('cu-2')), 'j***s@example.com · #2');
    const wCxPlan = widgetCtx.subscriptionUpcomingLabels(byId.get('cx-plan'), 'Dec 23', { multiIds, accounts: liveAccounts, peersBySubId });
    const wCxOther = widgetCtx.subscriptionUpcomingLabels(byId.get('cx-other'), 'Dec 27', { multiIds, accounts: liveAccounts, peersBySubId });
    assert.equal(wCxPlan.title, 'a***e@example.com');
    assert.equal(wCxOther.title, 'j***s@example.com');
    assert.equal(widgetCtx.subscriptionRowAccountLabel(byId.get('cx-topup'), null, peersBySubId.get('cx-topup')), 'a***e@example.com');
    assert.equal(widgetCtx.subscriptionRowAccountLabel(byId.get('cx-plan'), null, peersBySubId.get('cx-plan')), 'a***e@example.com');
    assert.equal(widgetCtx.subscriptionRowAccountLabel(byId.get('cx-other'), null, peersBySubId.get('cx-other')), 'j***s@example.com');
    assert.equal(widgetCtx.subscriptionUpcomingLabels(byId.get('ds-plan'), 'Dec 18', { multiIds, accounts: liveAccounts, peersBySubId }).title, 'DeepSeek');
    assert.equal(widgetCtx.subscriptionUpcomingLabels(byId.get('gk-plan'), 'Dec 24', { multiIds, accounts: liveAccounts, peersBySubId }).title, 'Grok');
    assert.equal(widgetCtx.subscriptionRowAccountLabel(byId.get('gk-plan'), liveAccounts[3], peersBySubId.get('gk-plan')), 'API');
    assert.equal(widgetCtx.subscriptionRowAccountLabel(byId.get('gk-topup'), liveAccounts[3], peersBySubId.get('gk-topup')), 'API');
    assert.equal(widgetCtx.subscriptionUpcomingLabels(byId.get('cl-plan'), 'Dec 28', { multiIds, accounts: liveAccounts, peersBySubId }).title, 'Claude');
    assert.equal(subscriptionText.providerLabel('claude'), 'Claude');
    assert.equal(widgetCtx.subscriptionRowAccountLabel(byId.get('cl-topup'), null, peersBySubId.get('cl-topup')), 'c***e@example.com');
    assert.equal(widgetCtx.subscriptionRowAccountLabel(byId.get('cl-plan'), liveAccounts[4], peersBySubId.get('cl-plan')), 'c***e@example.com');

    const wTopupPct = widgetCtx.subscriptionCycleRing(byId.get('ds-topup'), 'topup', '2026-12-09', { text: '¥6.86', fraction: 0.343, days: 67 });
    assert.equal(wTopupPct.querySelector('.subs-ring-label').textContent, '34%');
    const wTopupCredits = widgetCtx.subscriptionCycleRing(byId.get('pts-topup'), 'topup', '2026-12-09', { text: '400 CREDITS', fraction: null, days: null });
    assert.equal(wTopupCredits.querySelector('.subs-ring-label').textContent, '—');
    assert.equal(wTopupCredits.classList.contains('is-quiet'), true);
    const wDetail = widgetCtx.subscriptionRecordDetail(byId.get('ag-1'), 'active', liveAccounts[0], '2026-12-09');
    assert.match(wDetail.text, /^Renews /);
    assert.doesNotMatch(wDetail.text, /subscriptions\.editor\.(monthly|yearly)|·/);

    // Widget display accounts match Dashboard's observed+configured pool (no saved-binding stubs):
    // (1) an unmatched old-key top-up does not hijack a sibling plan matching a live account by profileName;
    // (2) with no live accounts, two keyless records sharing an email with different profile names stay 2 accounts.
    const paritySubs = [
      {
        id: 'p-topup', provider: 'claude', kind: 'topup', planName: 'API',
        amountMinor: 1000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-09-01',
        topUps: [{ id: 't-p', date: '2026-09-01', amountMinor: 1000, currency: 'USD', creditAmountMinor: 1000, creditCurrency: 'USD' }],
        bindingMode: 'account', binding: { accountKey: 'cl:old', profileName: '', accountEmail: '' }
      },
      {
        id: 'p-plan', provider: 'claude', kind: 'plan', planName: 'Pro',
        amountMinor: 2000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-28', renewalDay: 28,
        bindingMode: 'account', binding: { accountKey: 'cl:old', profileName: 'Team', accountEmail: '' }
      },
      {
        id: 'p-cur-1', provider: 'cursor', kind: 'plan', planName: 'Pro',
        amountMinor: 2000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-21', renewalDay: 21,
        bindingMode: 'account', binding: { accountKey: '', profileName: 'OldA', accountEmail: 'same@example.com' }
      },
      {
        id: 'p-cur-2', provider: 'cursor', kind: 'plan', planName: 'Pro',
        amountMinor: 2000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-25', renewalDay: 25,
        bindingMode: 'account', binding: { accountKey: '', profileName: 'OldB', accountEmail: 'same@example.com' }
      }
    ];
    const parityLive = [
      { provider: 'claude', accountKey: 'cl:new', accountName: 'Team', accountEmail: 'claire@example.com', status: 'ok', windows: [] },
      { provider: 'claude', accountKey: 'cl:other', accountName: 'Other', accountEmail: 'other@example.com', status: 'ok', windows: [] }
    ];
    widgetCtx.state.settings.subscriptions = paritySubs;
    widgetCtx.state.stats.limits.providers = parityLive;
    const parityWidgetAccounts = widgetCtx.subscriptionDisplayAccounts();
    const parityDashAccounts = accountIdentityApi.dedupeAccounts(accountIdentityApi.withConfiguredAccounts(parityLive, []));
    const parityGroups = subscriptionApi.groupSubscriptionsByService(paritySubs, currencyApi, '2026-12-09');
    const claudeGroup = parityGroups.find((g) => g.provider === 'claude');
    const cursorGroup = parityGroups.find((g) => g.provider === 'cursor');
    assert.equal(widgetCtx.subscriptionAccountCount(claudeGroup, parityWidgetAccounts), 1);
    assert.equal(widgetCtx.subscriptionAccountCount(claudeGroup, parityDashAccounts), 1);
    const claudeWidgetPeers = widgetCtx.subscriptionGroupAccountPeers(claudeGroup, parityWidgetAccounts);
    assert.equal(widgetCtx.subscriptionRowAccountLabel(paritySubs[0], null, claudeWidgetPeers), 'c***e@example.com');
    assert.equal(widgetCtx.subscriptionRowAccountLabel(paritySubs[1], parityLive[0], claudeWidgetPeers), 'c***e@example.com');
    assert.equal(widgetCtx.subscriptionAccountCount(cursorGroup, parityWidgetAccounts), 2);
    assert.equal(widgetCtx.subscriptionAccountCount(cursorGroup, parityDashAccounts), 2);
    const cursorWidgetPeers = widgetCtx.subscriptionGroupAccountPeers(cursorGroup, parityWidgetAccounts);
    assert.equal(widgetCtx.subscriptionRowAccountLabel(paritySubs[2], null, cursorWidgetPeers), 's***e@example.com · OldA');
    assert.equal(widgetCtx.subscriptionRowAccountLabel(paritySubs[3], null, cursorWidgetPeers), 's***e@example.com · OldB');

    assert.equal(subscriptionText.providerLabel('claude'), 'Claude');
    assert.equal(subscriptionText.providerLabel('zai'), 'Z.ai / GLM');

    // User-renamed accounts from limitAccountPresentation replace emails on both Widget and Dashboard,
    // while Antigravity masked collisions never leak Google's profile name (`accountName`) as a suffix.
    const agSubs = [
      {
        id: 'ag-rn-1', provider: 'antigravity', kind: 'plan', planName: 'Pro',
        amountMinor: 500, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-21', renewalDay: 21,
        bindingMode: 'account', binding: { accountKey: 'sha256:393012bbbbbb', profileName: 'Javis Ng', accountEmail: 'javis0363ng@gmail.com' }
      },
      {
        id: 'ag-rn-2', provider: 'antigravity', kind: 'plan', planName: 'Pro',
        amountMinor: 500, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-25', renewalDay: 25,
        bindingMode: 'account', binding: { accountKey: 'sha256:850ab3cccccc', profileName: '', accountEmail: 'javis2003ng@gmail.com' }
      }
    ];
    const agLive = [
      { provider: 'antigravity', accountKey: 'sha256:393012bbbbbb', accountName: 'Javis Ng', accountEmail: 'javis0363ng@gmail.com', status: 'ok', windows: [] },
      { provider: 'antigravity', accountKey: 'sha256:850ab3cccccc', accountName: '', accountEmail: 'javis2003ng@gmail.com', status: 'ok', windows: [] }
    ];
    widgetCtx.state.settings.subscriptions = agSubs;
    widgetCtx.state.stats.limits.providers = agLive;
    widgetCtx.state.settings.limitAccountPresentation = {};
    const agUnrenamedAccounts = widgetCtx.subscriptionDisplayAccounts();
    const agGroups = subscriptionApi.groupSubscriptionsByService(agSubs, currencyApi, '2026-12-09');
    const agUnrenamedPeers = widgetCtx.subscriptionGroupAccountPeers(agGroups[0], agUnrenamedAccounts);
    assert.equal(widgetCtx.subscriptionRowAccountLabel(agSubs[0], agUnrenamedAccounts[0], agUnrenamedPeers), 'j***g@gmail.com · #393012');
    assert.equal(widgetCtx.subscriptionRowAccountLabel(agSubs[1], agUnrenamedAccounts[1], agUnrenamedPeers), 'j***g@gmail.com · #850ab3');

    widgetCtx.state.settings.limitAccountPresentation = {
      antigravity: { labels: { 'sha256:393012bbbbbb': 'Work AG' } }
    };
    const agRenamedAccounts = widgetCtx.subscriptionDisplayAccounts();
    const agRenamedPeers = widgetCtx.subscriptionGroupAccountPeers(agGroups[0], agRenamedAccounts);
    assert.equal(widgetCtx.subscriptionRowAccountLabel(agSubs[0], agRenamedAccounts[0], agRenamedPeers), 'Work AG');
    assert.equal(widgetCtx.subscriptionRowAccountLabel(agSubs[1], agRenamedAccounts[1], agRenamedPeers), 'j***g@gmail.com');

    // S2: an explicit clear on a matched live account must not be overwritten by a stale
    // rename on an unmatched offline peer sharing the old saved key (both Widget and Dashboard).
    const clearedSubs = [
      {
        id: 'clr-plan', provider: 'claude', kind: 'plan', planName: 'Pro',
        amountMinor: 2000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-28', renewalDay: 28,
        bindingMode: 'account', binding: { accountKey: 'cl:old', profileName: '', accountEmail: 'claire@example.com' }
      },
      {
        id: 'clr-topup', provider: 'claude', kind: 'topup', planName: 'API',
        amountMinor: 1000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-09-01',
        topUps: [{ id: 't-clr', date: '2026-09-01', amountMinor: 1000, currency: 'USD', creditAmountMinor: 1000, creditCurrency: 'USD' }],
        bindingMode: 'account', binding: { accountKey: 'cl:old', profileName: 'Old Nickname', accountEmail: '' }
      },
      {
        id: 'clr-peer', provider: 'claude', kind: 'plan', planName: 'Max',
        amountMinor: 10000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-29', renewalDay: 29,
        bindingMode: 'account', binding: { accountKey: 'cl:other', profileName: '', accountEmail: 'charlie@example.com' }
      }
    ];
    const clearedLive = [
      { provider: 'claude', accountKey: 'cl:new', accountEmail: 'claire@example.com', status: 'ok', windows: [] },
      { provider: 'claude', accountKey: 'cl:other', accountEmail: 'charlie@example.com', status: 'ok', windows: [] }
    ];
    const clearedSettings = {
      subscriptions: clearedSubs,
      maskLimitAccountEmails: true,
      limitAccountPresentation: { claude: { labels: { 'cl:new': '', 'cl:old': 'Stale Old Rename' } } }
    };
    widgetCtx.state.settings = clearedSettings;
    widgetCtx.state.stats.limits.providers = clearedLive;
    const clearedAccounts = widgetCtx.subscriptionDisplayAccounts();
    const clearedGroups = subscriptionApi.groupSubscriptionsByService(clearedSubs, currencyApi, '2026-12-09');
    const clearedPeers = widgetCtx.subscriptionGroupAccountPeers(clearedGroups[0], clearedAccounts);
    assert.doesNotMatch(widgetCtx.subscriptionRowAccountLabel(clearedSubs[0], clearedAccounts[0], clearedPeers), /Old Nickname|Stale Old Rename/);
    assert.doesNotMatch(widgetCtx.subscriptionRowAccountLabel(clearedSubs[1], null, clearedPeers), /Old Nickname|Stale Old Rename/);

    // Dashboard render path verifies both custom renames (Work AG), explicit clears (c***e@example.com),
    // and saved-only accounts in getAccountChoices() (S5).
    const dashSubs = [
      ...agSubs,
      ...clearedSubs,
      {
        id: 'offline-renamed', provider: 'cursor', kind: 'plan', planName: 'Pro',
        amountMinor: 2000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-20', renewalDay: 20,
        bindingMode: 'account', binding: { accountKey: 'cur:offline', profileName: '', accountEmail: 'offline@example.com' }
      },
      {
        id: 'offline-cleared', provider: 'cursor', kind: 'plan', planName: 'Ultra',
        amountMinor: 4000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-21', renewalDay: 21,
        bindingMode: 'account', binding: { accountKey: 'cur:cleared', profileName: 'Old Offline Nick', accountEmail: '' }
      }
    ];
    const dashSettings = {
      subscriptions: dashSubs,
      maskLimitAccountEmails: true,
      limitAccountPresentation: {
        antigravity: { labels: { 'sha256:393012bbbbbb': 'Work AG' } },
        claude: { labels: { 'cl:new': '', 'cl:old': 'Stale Old Rename' } },
        cursor: { labels: { 'cur:offline': 'Offline Custom', 'cur:cleared': '' } }
      }
    };
    const fakeToday2 = subscriptionApi.todayString;
    subscriptionApi.todayString = () => '2026-12-09';
    try {
      const dashController = createDashboardSubscriptionsController({
        subscriptionApi,
        subscriptionUi,
        subscriptionText,
        currencyApi,
        accountIdentityApi,
        balanceDisplayApi,
        getSettings: () => dashSettings,
        getStats: () => ({ limits: { providers: [...agLive, ...clearedLive] } }),
        getCurrency: () => 'USD',
        getLocale: () => 'en-US',
        t: (key) => key,
        brandColors: {},
        rerender() {},
        openSubscriptionDrawer() {}
      });
      const dashEl = new TestEl('section');
      dashController.render(dashEl);
      const dashCardRows = new Map(dashEl.querySelectorAll('.subs-acc').map((r) => [r.dataset.subscriptionId, r]));
      assert.equal(dashCardRows.get('ag-rn-1').querySelector('.subs-row-name').children[0].textContent, 'Work AG');
      assert.equal(dashCardRows.get('ag-rn-2').querySelector('.subs-row-name').children[0].textContent, 'j***g@gmail.com');
      assert.doesNotMatch(dashCardRows.get('clr-plan').querySelector('.subs-row-name').children[0].textContent, /Old Nickname|Stale Old Rename/);
      assert.doesNotMatch(dashCardRows.get('clr-topup').querySelector('.subs-row-name').children[0].textContent, /Old Nickname|Stale Old Rename/);
      assert.equal(dashCardRows.get('offline-renamed').querySelector('.subs-row-name').children[0].textContent, 'Offline Custom');
      assert.equal(dashCardRows.get('offline-cleared').querySelector('.subs-row-name').children[0].textContent, 'Ultra');
      const dashChoices = dashController.getAccountChoices();
      assert.equal(dashChoices.find((c) => c.provider.accountKey === 'cur:offline')?.label, 'Offline Custom');
      const offlineClearedChoice = dashChoices.find((c) => c.provider.accountKey === 'cur:cleared');
      assert.notEqual(offlineClearedChoice?.label, 'Old Offline Nick');
      assert.equal(subscriptionApi.bindingFromAccount(offlineClearedChoice.provider).profileName, 'Old Offline Nick');

      // Saved-only alias of a live slot (e.g. workbuddy, which skips healing) must not
      // inherit the live slot's rename when decorating choices.
      const wbSlotLists = {
        workbuddy: [{ accountKey: 'wb:live', accountKeyAliases: ['wb:old'], label: 'Live WB' }]
      };
      const wbLive = [{ provider: 'workbuddy', accountKey: 'wb:live', accountEmail: 'live@wb.test', status: 'ok', windows: [] }];
      const wbSub = {
        id: 'wb-old', provider: 'workbuddy', kind: 'plan', planName: 'Pro',
        amountMinor: 1000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-15', renewalDay: 15,
        bindingMode: 'account', binding: { accountKey: 'wb:old', profileName: '', accountEmail: 'old@wb.test' }
      };
      const wbChoices = subscriptionEditorApi.accountChoices({
        observed: wbLive,
        configured: [],
        saved: [wbSub],
        maskEmail: false,
        applyDisplayNames: (list) => accountIdentityApi.withAccountDisplayNames(list, { limitAccountPresentation: {} }, wbSlotLists)
      });
      assert.equal(wbChoices.find((c) => c.provider.accountKey === 'wb:live')?.label, 'Live WB');
      assert.equal(wbChoices.find((c) => c.provider.accountKey === 'wb:old')?.label, 'old@wb.test');
      // Peer grouping on subscription rows also decorates unmatched saved bindings
      // against the full account pool so `wb:old` keeps its own identity instead of
      // inheriting `wb:live`'s slot rename.
      const wbLiveSub = {
        id: 'wb-live', provider: 'workbuddy', kind: 'plan', planName: 'Pro',
        amountMinor: 1000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-12', renewalDay: 12,
        bindingMode: 'account', binding: { accountKey: 'wb:live', profileName: '', accountEmail: 'live@wb.test' }
      };
      const wbRowSettings = { subscriptions: [wbLiveSub, wbSub], maskLimitAccountEmails: false, limitAccountPresentation: {} };
      widgetCtx.state.settings = wbRowSettings;
      widgetCtx.accountSlotLists = wbSlotLists;
      widgetCtx.state.stats.limits.providers = wbLive;
      const wbDisplayAccounts = widgetCtx.subscriptionDisplayAccounts();
      const wbGroups = subscriptionApi.groupSubscriptionsByService([wbLiveSub, wbSub], currencyApi, '2026-12-09');
      const wbPeers = widgetCtx.subscriptionGroupAccountPeers(wbGroups[0], wbDisplayAccounts);
      assert.equal(widgetCtx.subscriptionRowAccountLabel(wbLiveSub, wbDisplayAccounts[0], wbPeers), 'Live WB');
      assert.equal(widgetCtx.subscriptionRowAccountLabel(wbSub, null, wbPeers), 'old@wb.test');

      // Saved-only decoration is deferred to the full pool so ordering `old` before `new`
      // without live readings never leaks the slot's label onto `old`.
      const orderSlotLists = {
        cursor: [{ accountKey: 'cur:new', accountKeyAliases: ['cur:old'], label: 'Work' }]
      };
      const orderSubs = [
        {
          id: 'ord-old', provider: 'cursor', kind: 'plan', planName: 'Pro',
          amountMinor: 2000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-10', renewalDay: 10,
          bindingMode: 'account', binding: { accountKey: 'cur:old', profileName: 'Legacy', accountEmail: 'old@cur.test' }
        },
        {
          id: 'ord-new', provider: 'cursor', kind: 'plan', planName: 'Pro',
          amountMinor: 2000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-12', renewalDay: 12,
          bindingMode: 'account', binding: { accountKey: 'cur:new', profileName: '', accountEmail: 'new@cur.test' }
        }
      ];
      const orderChoices = subscriptionEditorApi.accountChoices({
        observed: [],
        configured: [],
        saved: orderSubs,
        maskEmail: false,
        applyDisplayNames: (list) => accountIdentityApi.withAccountDisplayNames(list, { limitAccountPresentation: {} }, orderSlotLists)
      });
      assert.equal(orderChoices.find((c) => c.provider.accountKey === 'cur:new')?.label, 'Work');
      assert.equal(orderChoices.find((c) => c.provider.accountKey === 'cur:old')?.label, 'old@cur.test');

      // Rotated binding whose old key was explicitly cleared drops stale binding.profileName
      // both on its own (no second subscription) and when merged with an unmatched peer.
      const rotSubs = [
        {
          id: 'rot-plan', provider: 'claude', kind: 'plan', planName: 'Pro',
          amountMinor: 2000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-10', renewalDay: 10,
          bindingMode: 'account', binding: { accountKey: 'cl:rot-old', profileName: 'Old Rotated Nick', accountEmail: 'rot@example.com' }
        },
        {
          id: 'rot-topup', provider: 'claude', kind: 'topup', planName: 'Credits',
          amountMinor: 1000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-11-01',
          topUps: [{ id: 'r1', date: '2026-11-01', amountMinor: 1000, currency: 'USD', creditAmountMinor: 1000, creditCurrency: 'USD' }],
          bindingMode: 'account', binding: { accountKey: 'cl:rot-old', profileName: '', accountEmail: '' }
        }
      ];
      const rotLive = [
        { provider: 'claude', accountKey: 'cl:rot-new', accountEmail: 'rot@example.com', accountName: '', status: 'ok', windows: [] },
        { provider: 'claude', accountKey: 'cl:rot-other', accountEmail: 'rat@example.com', accountName: '', status: 'ok', windows: [] }
      ];
      const rotOtherSub = {
        id: 'rot-other', provider: 'claude', kind: 'plan', planName: 'Pro',
        amountMinor: 2000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-12', renewalDay: 12,
        bindingMode: 'account', binding: { accountKey: 'cl:rot-other', profileName: '', accountEmail: 'rat@example.com' }
      };
      const rotSoloSubs = [rotSubs[0], rotOtherSub];
      const rotSoloSettings = {
        subscriptions: rotSoloSubs,
        maskLimitAccountEmails: true,
        limitAccountPresentation: { claude: { labels: { 'cl:rot-old': '' } } }
      };
      widgetCtx.state.settings = rotSoloSettings;
      widgetCtx.accountSlotLists = {};
      widgetCtx.state.stats.limits.providers = rotLive;
      const rotSoloWidgetAccounts = widgetCtx.subscriptionDisplayAccounts();
      const rotSoloGroups = subscriptionApi.groupSubscriptionsByService(rotSoloSubs, currencyApi, '2026-12-09');
      const rotSoloPeers = widgetCtx.subscriptionGroupAccountPeers(rotSoloGroups[0], rotSoloWidgetAccounts);
      assert.doesNotMatch(widgetCtx.subscriptionRowAccountLabel(rotSubs[0], rotSoloWidgetAccounts[0], rotSoloPeers), /Old Rotated Nick/);
      const rotSoloDash = createDashboardSubscriptionsController({
        subscriptionApi, subscriptionUi, subscriptionText, currencyApi, accountIdentityApi, balanceDisplayApi,
        getSettings: () => rotSoloSettings,
        getStats: () => ({ limits: { providers: rotLive } }),
        getCurrency: () => 'USD', getLocale: () => 'en-US', t: (key) => key,
        brandColors: {}, rerender() {}, openSubscriptionDrawer() {}
      });
      const rotSoloEl = new TestEl('section');
      rotSoloDash.render(rotSoloEl);
      const rotSoloRows = new Map(rotSoloEl.querySelectorAll('.subs-acc').map((r) => [r.dataset.subscriptionId, r]));
      assert.doesNotMatch(rotSoloRows.get('rot-plan').querySelector('.subs-row-name').children[0].textContent, /Old Rotated Nick/);
      const rotSoloChoices = subscriptionEditorApi.accountChoices({
        observed: rotLive,
        configured: [],
        saved: rotSoloSubs,
        maskEmail: true,
        applyDisplayNames: (list) => accountIdentityApi.withAccountDisplayNames(list, rotSoloSettings, {})
      });
      assert.doesNotMatch(rotSoloChoices.find((c) => c.provider.accountKey === 'cl:rot-new')?.label || '', /Old Rotated Nick/);

      const rotSubsWithCollision = [...rotSubs, rotOtherSub];
      const rotSettings = {
        subscriptions: rotSubsWithCollision,
        maskLimitAccountEmails: true,
        limitAccountPresentation: { claude: { labels: { 'cl:rot-old': '' } } }
      };
      widgetCtx.state.settings = rotSettings;
      widgetCtx.accountSlotLists = {};
      widgetCtx.state.stats.limits.providers = rotLive;
      const rotWidgetAccounts = widgetCtx.subscriptionDisplayAccounts();
      const rotGroups = subscriptionApi.groupSubscriptionsByService(rotSubsWithCollision, currencyApi, '2026-12-09');
      const rotWidgetPeers = widgetCtx.subscriptionGroupAccountPeers(rotGroups[0], rotWidgetAccounts);
      assert.doesNotMatch(widgetCtx.subscriptionRowAccountLabel(rotSubs[0], rotWidgetAccounts[0], rotWidgetPeers), /Old Rotated Nick/);
      assert.doesNotMatch(widgetCtx.subscriptionRowAccountLabel(rotSubs[1], null, rotWidgetPeers), /Old Rotated Nick/);
      const rotDashController = createDashboardSubscriptionsController({
        subscriptionApi, subscriptionUi, subscriptionText, currencyApi, accountIdentityApi, balanceDisplayApi,
        getSettings: () => rotSettings,
        getStats: () => ({ limits: { providers: rotLive } }),
        getCurrency: () => 'USD', getLocale: () => 'en-US', t: (key) => key,
        brandColors: {}, rerender() {}, openSubscriptionDrawer() {}
      });
      const rotDashEl = new TestEl('section');
      rotDashController.render(rotDashEl);
      const rotDashRows = new Map(rotDashEl.querySelectorAll('.subs-acc').map((r) => [r.dataset.subscriptionId, r]));
      assert.doesNotMatch(rotDashRows.get('rot-plan').querySelector('.subs-row-name').children[0].textContent, /Old Rotated Nick/);
      assert.doesNotMatch(rotDashRows.get('rot-topup').querySelector('.subs-row-name').children[0].textContent, /Old Rotated Nick/);

      // S3: a paused slot whose rename was explicitly cleared must not resurrect a legacy
      // binding's profileName in the editor picker, bindingFromAccount, or row title.
      const s3SlotLists = {
        openrouter: [{ accountKey: 'or:paused', enabled: false, label: 'Old Nickname', accountEmail: 'or@example.com', accountName: '' }]
      };
      const s3Sub = {
        id: 'or-s3', provider: 'openrouter', kind: 'plan', planName: 'API',
        amountMinor: 1000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-15', renewalDay: 15,
        bindingMode: 'account', binding: { accountKey: 'or:paused', profileName: 'Old Nickname', accountEmail: 'or@example.com' }
      };
      const s3Settings = {
        subscriptions: [s3Sub],
        maskLimitAccountEmails: true,
        limitAccountPresentation: { openrouter: { labels: { 'or:paused': '' } } }
      };
      const s3Configured = accountIdentityApi.configuredAccounts(s3Settings, s3SlotLists);
      const s3Choices = subscriptionEditorApi.accountChoices({
        observed: [],
        configured: s3Configured,
        saved: [s3Sub],
        maskEmail: true,
        applyDisplayNames: (list) => accountIdentityApi.withAccountDisplayNames(list, s3Settings, s3SlotLists)
      });
      const s3Choice = s3Choices.find((c) => c.provider.accountKey === 'or:paused');
      assert.equal(s3Choice.label, 'o***r@example.com');
      assert.equal(subscriptionApi.bindingFromAccount(s3Choice.provider).profileName, '');
      // S3 (locally paused slot + remote reading): remote live row also honors the clear
      // before saved binding fallback runs, so picker never copies Old Nickname back.
      const s3RemoteChoices = subscriptionEditorApi.accountChoices({
        observed: [{ provider: 'openrouter', accountKey: 'or:paused', accountEmail: 'or@example.com', status: 'ok', windows: [] }],
        configured: s3Configured,
        saved: [s3Sub],
        maskEmail: true,
        applyDisplayNames: (list) => accountIdentityApi.withAccountDisplayNames(list, s3Settings, s3SlotLists)
      });
      const s3RemoteChoice = s3RemoteChoices.find((c) => c.provider.accountKey === 'or:paused');
      assert.equal(s3RemoteChoice.label, 'o***r@example.com');
      assert.equal(subscriptionApi.bindingFromAccount(s3RemoteChoice.provider).profileName, '');

      // S1 (matched live slotless B with no custom label): Widget and Dashboard rows
      // keep the full-list ownership decision and never rerun alias lookup on B alone.
      const s1SlotLists = {
        claude: [{ accountKey: 'cl:key-A', accountKeyAliases: ['cl:key-B'], label: 'Account A' }]
      };
      const s1Live = [
        { provider: 'claude', accountKey: 'cl:key-A', accountEmail: 'alice@example.com', status: 'ok', windows: [] },
        { provider: 'claude', accountKey: 'cl:key-B', accountEmail: 'bob@example.com', status: 'ok', windows: [] }
      ];
      const s1Subs = [
        {
          id: 's1-a', provider: 'claude', kind: 'plan', planName: 'Pro',
          amountMinor: 2000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-10', renewalDay: 10,
          bindingMode: 'account', binding: { accountKey: 'cl:key-A', profileName: '', accountEmail: 'alice@example.com' }
        },
        {
          id: 's1-b', provider: 'claude', kind: 'plan', planName: 'Pro',
          amountMinor: 2000, currency: 'USD', billingCycle: 'monthly', startDate: '2026-10-12', renewalDay: 12,
          bindingMode: 'account', binding: { accountKey: 'cl:key-B', profileName: '', accountEmail: 'bob@example.com' }
        }
      ];
      const s1Settings = { subscriptions: s1Subs, maskLimitAccountEmails: false, limitAccountPresentation: {} };
      widgetCtx.state.settings = s1Settings;
      widgetCtx.accountSlotLists = s1SlotLists;
      widgetCtx.state.stats.limits.providers = s1Live;
      const s1WidgetAccounts = widgetCtx.subscriptionDisplayAccounts();
      const s1Groups = subscriptionApi.groupSubscriptionsByService(s1Subs, currencyApi, '2026-12-09');
      const s1Peers = widgetCtx.subscriptionGroupAccountPeers(s1Groups[0], s1WidgetAccounts);
      assert.equal(widgetCtx.subscriptionRowAccountLabel(s1Subs[0], s1WidgetAccounts[0], s1Peers), 'Account A');
      assert.equal(widgetCtx.subscriptionRowAccountLabel(s1Subs[1], s1WidgetAccounts[1], s1Peers), 'bob@example.com');

      widgetCtx.state.settings = s3Settings;
      widgetCtx.accountSlotLists = s3SlotLists;
      widgetCtx.state.stats.limits.providers = [];
      const s3WidgetAccounts = widgetCtx.subscriptionDisplayAccounts();
      const s3Groups = subscriptionApi.groupSubscriptionsByService([s3Sub], currencyApi, '2026-12-09');
      const s3Peers = widgetCtx.subscriptionGroupAccountPeers(s3Groups[0], s3WidgetAccounts);
      assert.equal(widgetCtx.subscriptionRowAccountLabel(s3Sub, s3WidgetAccounts[0], s3Peers), 'o***r@example.com');
    } finally {
      subscriptionApi.todayString = fakeToday2;
    }

    // S6: Settings rows pass group peers to both title and metadata so two accounts renamed
    // identically disambiguate and cleared key-only rows never repeat the plan name.
    assert.match(app, /const peers = subscriptionGroupAccountPeers\(group, displayAccounts\);[\s\S]*?titleText\.textContent = subscriptionRecordTitle\(subscription, account, today, peers\);[\s\S]*?subscriptionRowMeta\(subscription, account, peers\)/);
    assert.equal(app.match(/const accounts = subscriptionDisplayAccounts\(\);/g)?.length, 2);
    assert.doesNotMatch(app, /subscriptions\.upcoming\.endsOn|subs-acc-balance|frequencyText\(/);
    assert.match(app, /if \(status !== 'topup'\) \{\s*const per = document\.createElement\('span'\);\s*per\.className = 'subs-per';\s*per\.textContent = ` \/ \$\{subscriptionText\.cadenceText\(t, plan\)\}`;/);
    assert.doesNotMatch(read('dashboard/subscriptionsView.js'), /subscriptions\.upcoming\.endsOn|frequencyText\(/);
    assert.doesNotMatch(read('i18n.js'), /subscriptions\.upcoming\.endsOn/);
    assert.doesNotMatch(read('styles.css'), /\.subs-acc-balance/);
  } finally {
    global.document = prevDocument;
    Object.assign(globalThis, prevGlobals);
  }
});
