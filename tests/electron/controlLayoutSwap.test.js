'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const rendererDir = path.join(__dirname, '..', '..', 'src', 'electron', 'renderer');

function readRendererFile(name) {
  return fs.readFileSync(path.join(rendererDir, name), 'utf8');
}

function cssRule(source, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = source.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `${selector} rule should exist`);
  return match[1];
}

function declaration(rule, property) {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = rule.match(new RegExp(`(?:^|;|\\{)\\s*${escaped}\\s*:\\s*([^;]+);`));
  return match?.[1].trim() || '';
}

function functionBody(source, name, nextName) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} function should exist`);
  const end = source.indexOf(`function ${nextName}(`, start);
  assert.notEqual(end, -1, `${nextName} function should follow ${name}`);
  return source.slice(start, end);
}

test('footer exposes the utility action slot without a stale titlebar slot', () => {
  const html = readRendererFile('index.html');
  const css = readRendererFile('styles.css');

  const windowActions = html.match(/<div class="window-actions">[\s\S]*?<\/div>/)?.[0] || '';
  assert.doesNotMatch(windowActions, /titlebarActionSlot/, 'the obsolete titlebar action slot is removed');

  const footer = html.match(/<footer class="footer">[\s\S]*?<\/footer>/)?.[0] || '';
  assert.match(footer, /<span id="footerActionSlot">/, 'footer slot lives inside footer');

  assert.doesNotMatch(css, /#titlebarActionSlot/);
  assert.equal(declaration(cssRule(css, '#footerActionSlot'), 'display'), 'contents');
});

test('default layout groups Refresh with Settings in the footer', () => {
  const html = readRendererFile('index.html');
  const footerStart = html.indexOf('<span id="footerActionSlot">');
  const footerSlot = html.slice(footerStart, html.indexOf('</footer>', footerStart));
  assert.match(footerSlot, /id="utilityActions"/, 'utility group defaults into the footer slot');
  assert.ok(
    footerSlot.indexOf('id="refreshButton"') < footerSlot.indexOf('id="settingsButton"'),
    'refresh precedes settings so it can disclose toward the left',
  );
});

test('applyControlLayout keeps both controls in the footer and swaps their roles', () => {
  const app = readRendererFile('app.js');
  const body = functionBody(app, 'applyControlLayout', 'applyAppearanceSettings');
  assert.match(body, /footerActionSlot/);
  assert.match(body, /footerSlot\.appendChild\(els\.utilityActions\)/);
  assert.match(body, /classList\.toggle\('is-swapped', swapSettingsAndRefresh\)/);
  assert.match(body, /els\.utilityActions\.append\(els\.settingsButton, els\.refreshButton\)/);
  assert.match(body, /els\.utilityActions\.append\(els\.refreshButton, els\.settingsButton\)/);
  assert.doesNotMatch(body, /titlebarSlot\.appendChild/);
});

test('footer disclosure stays open from utility actions to the update and releases outside the group', () => {
  const app = readRendererFile('app.js');
  const source = functionBody(app, 'initFooterActionDisclosure', 'applyControlLayout');
  const handlers = new Map();
  const classes = new Set();
  const keyboardButton = { matches: () => true };
  const pointerButton = { matches: () => false };
  const updateButton = { matches: () => true };
  let hovered = false;
  let keyboardFocus = false;
  let popoverOpen = false;
  let positions = 0;
  let anchorObserver;
  class ResizeObserver {
    constructor(callback) { this.callback = callback; anchorObserver = this; }
    observe(target) { this.target = target; }
    disconnect() { this.disconnected = true; }
  }
  const actions = {
    classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) },
    addEventListener: (name, handler) => handlers.set(name, handler),
    querySelector: () => keyboardFocus ? updateButton : null,
    matches: () => hovered,
    contains: (node) => [keyboardButton, pointerButton, updateButton].includes(node)
  };
  const utilityActions = {
    closest: () => actions,
    addEventListener: (name, handler) => handlers.set(`utility:${name}`, handler),
    contains: (node) => [keyboardButton, pointerButton].includes(node)
  };
  const window = { addEventListener: (name, handler) => handlers.set(`window:${name}`, handler) };
  require('node:vm').runInNewContext(`${source}\ninitFooterActionDisclosure();`, {
    els: { utilityActions, appUpdatePopover: { matches: () => popoverOpen } },
    window, ResizeObserver, positionAppUpdatePopover: () => { positions++; }
  });
  assert.match(app, /^initFooterActionDisclosure\(\);$/m, 'the renderer installs the production event handlers');

  handlers.get('focusin')({ target: updateButton });
  assert.equal(classes.has('is-disclosed'), false, 'approaching the resting update does not move it');
  handlers.get('utility:pointerenter')();
  handlers.get('focusout')({ relatedTarget: updateButton });
  assert.equal(classes.has('is-disclosed'), true, 'moving from Refresh into the update keeps it reachable');
  handlers.get('pointerleave')();
  assert.equal(classes.has('is-disclosed'), false, 'leaving the shared boundary collapses pointer disclosure');

  handlers.get('focusin')({ target: pointerButton });
  assert.equal(classes.has('is-disclosed'), false, 'ordinary pointer focus does not pin disclosure');
  handlers.get('focusin')({ target: keyboardButton });
  keyboardFocus = true;
  handlers.get('pointerleave')();
  assert.equal(classes.has('is-disclosed'), true, 'keyboard focus holds disclosure even after the pointer leaves');
  keyboardFocus = false;
  hovered = true;
  handlers.get('focusout')({ relatedTarget: null });
  assert.equal(classes.has('is-disclosed'), true, 'pointer hover holds disclosure when keyboard focus leaves');
  hovered = false;
  handlers.get('focusout')({ relatedTarget: null });
  assert.equal(classes.has('is-disclosed'), false, 'leaving both keyboard and pointer boundaries releases disclosure');
  handlers.get('utility:pointerenter')();
  handlers.get('window:blur')();
  assert.equal(classes.has('is-disclosed'), false, 'switching away from the window clears pointer disclosure');
  assert.equal(anchorObserver.target, actions, 'observe the moving footer group, not the fixed-size update button');
  anchorObserver.callback();
  assert.equal(positions, 0, 'a closed card does not need positioning');
  popoverOpen = true;
  anchorObserver.callback();
  anchorObserver.callback();
  assert.equal(positions, 2, 'an open card follows intermediate and final footer sizes');
  handlers.get('window:unload')();
  assert.equal(anchorObserver.disconnected, true, 'release the observer with the renderer');
});

test('window-actions and tabs fade out after a short leave grace delay, in instantly', () => {
  const css = readRendererFile('styles.css');

  const actions = cssRule(css, '.window-actions');
  assert.match(declaration(actions, 'transition'), /140ms/, 'window-actions resting state carries the 140ms leave delay');
  assert.equal(declaration(actions, 'width'), '114px', 'window actions occupy only their three 34px buttons and two 6px gaps');

  const reveal = cssRule(css, '.actions-hotspot:hover ~ .window-actions, .window-actions:hover, .window-actions:focus-within, .shell.settings-open .window-actions');
  assert.equal(declaration(reveal, 'transition-delay'), '0ms', 'revealed state shows instantly');

  const tabs = cssRule(css, '.title-controls .tabs');
  assert.match(declaration(tabs, 'transition'), /140ms/, 'tabs restore after the same 140ms grace');
});

test('hover hotspot covers the rounded corner without intercepting the period tabs', () => {
  const css = readRendererFile('styles.css');
  const hotspot = cssRule(css, '.actions-hotspot');
  assert.equal(declaration(hotspot, 'top'), '-12px', 'hotspot starts at the shell top padding');
  assert.equal(declaration(hotspot, 'right'), '-14px', 'hotspot reaches through the shell right padding');
  assert.equal(declaration(hotspot, 'width'), '28px', 'hotspot leaves a deliberate 14px corner span inside the content edge');
  assert.equal(declaration(hotspot, 'height'), '28px', 'hotspot reaches down through the right shell padding');
  assert.match(declaration(hotspot, 'clip-path'), /polygon/, 'hotspot removes the lower-left area that would cover TOTAL');
  assert.equal(declaration(hotspot, 'left'), '', 'hotspot must not set left (would overlap DAY/MONTH/TOTAL)');
});

test('the reveal trigger is never fired by hovering the period tabs', () => {
  const css = readRendererFile('styles.css');
  // The selector list that reveals .window-actions must not include a .tab/.tabs hover trigger.
  const revealSelector = css.match(/([^}]*?)\s*\{\s*opacity: 1;\s*pointer-events: auto;\s*transform: translateY\(0\);/);
  assert.ok(revealSelector, 'reveal rule exists');
  assert.doesNotMatch(revealSelector[1], /\.tabs?:hover/, 'tabs hover must not reveal the window actions');
});

test('the utility group is sized by its slot', () => {
  const css = readRendererFile('styles.css');
  const footer = cssRule(css, '#footerActionSlot .utility-actions,\n#footerActionSlot .utility-actions .icon-button,\n#footerActionSlot .utility-actions .refresh-button');
  assert.equal(declaration(footer, 'height'), '30px', 'footer action matches the original footer button');
});

test('swapping makes Refresh the anchor and Settings the left disclosure', () => {
  const css = readRendererFile('styles.css');
  const settings = cssRule(css, '.utility-actions.is-swapped .settings-icon-button');
  const refresh = cssRule(css, '.utility-actions.is-swapped .refresh-button');
  const reveal = cssRule(css, '.utility-actions.is-swapped:hover .settings-icon-button,\n.utility-actions.is-swapped:has(:focus-visible) .settings-icon-button,\n.shell.settings-open .utility-actions.is-swapped .settings-icon-button');

  assert.equal(declaration(settings, 'position'), 'absolute');
  assert.match(declaration(settings, 'right'), /100% \+ 6px/);
  assert.equal(declaration(settings, 'opacity'), '0');
  assert.equal(declaration(refresh, 'position'), 'relative');
  assert.equal(declaration(refresh, 'opacity'), '1');
  assert.equal(declaration(reveal, 'opacity'), '1');
});

test('pointer-closing Settings clears sticky focus without blurring keyboard activation', () => {
  const app = readRendererFile('app.js');
  const start = app.indexOf("els.settingsButton.addEventListener('click'");
  const end = app.indexOf("els.settingsPanel.addEventListener('click'", start);
  const handler = app.slice(start, end);

  assert.match(handler, /addEventListener\('click', \(event\) =>/);
  assert.match(handler, /if \(!settingsOpen && event\.detail > 0\) els\.settingsButton\.blur\(\)/);
});

test('pointer-activated window controls clear sticky focus without blurring keyboard activation', () => {
  const app = readRendererFile('app.js');
  const pinStart = app.indexOf("els.pinButton.addEventListener('click'");
  const pinEnd = app.indexOf("els.settingsButton.addEventListener('click'", pinStart);
  const pinHandler = app.slice(pinStart, pinEnd);
  const minStart = app.indexOf("els.minButton.addEventListener('click'");
  const minEnd = app.indexOf("els.trendsPanel.addEventListener('click'", minStart);
  const windowHandlers = app.slice(minStart, minEnd);

  assert.match(pinHandler, /addEventListener\('click', \(event\) =>/);
  assert.match(pinHandler, /if \(event\.detail > 0\) els\.pinButton\.blur\(\)/);
  assert.match(windowHandlers, /if \(event\.detail > 0\) els\.minButton\.blur\(\)/);
  assert.match(windowHandlers, /if \(event\.detail > 0\) els\.closeButton\.blur\(\)/);
});

test('Refresh discloses to the left of Settings on hover and keyboard focus', () => {
  const css = readRendererFile('styles.css');
  const group = cssRule(css, '.utility-actions');
  const refresh = cssRule(css, '.utility-actions .refresh-button');
  const reveal = cssRule(css, '.utility-actions:not(.is-swapped):hover .refresh-button,\n.utility-actions:not(.is-swapped):has(:focus-visible) .refresh-button,\n.shell.settings-open .utility-actions:not(.is-swapped) .refresh-button,\n.utility-actions .refresh-button:is(.is-refreshing, .is-refreshed, .is-refresh-error)');

  assert.equal(declaration(group, 'width'), '34px', 'settings remains anchored at its original width');
  assert.doesNotMatch(css, /\.utility-actions::before\s*\{/, 'no invisible bridge may expand the hover trigger beyond the primary button');
  const bridge = cssRule(css, '.footer-update-actions.is-disclosed:has(.update-pill.hidden)::before');
  assert.equal(declaration(bridge, 'width'), '6px', 'only an already-disclosed group without an update bridges the gap');
  assert.equal(declaration(bridge, 'inset'), '0 100% 0 auto', 'the bridge ends at the primary button without moving it');
  assert.match(declaration(refresh, 'right'), /100% \+ 6px/, 'refresh sits to the left of settings');
  assert.equal(declaration(refresh, 'opacity'), '0', 'refresh is hidden at rest');
  assert.equal(declaration(refresh, 'pointer-events'), 'none', 'hidden refresh cannot intercept clicks');
  assert.equal(declaration(refresh, 'clip-path'), 'inset(50%)', 'clipping keeps the resting secondary outside pointer hit-testing');
  assert.doesNotMatch(refresh, /visibility:\s*hidden/, 'the resting secondary must remain in the keyboard Tab order');
  const swappedSecondary = cssRule(css, '.utility-actions.is-swapped .settings-icon-button');
  assert.equal(declaration(swappedSecondary, 'clip-path'), 'inset(50%)');
  assert.doesNotMatch(swappedSecondary, /visibility:\s*hidden/, 'swapped Settings must also remain in the keyboard Tab order');
  const keyboard = cssRule(css, '.footer-update-actions:has(.utility-actions :focus-visible) .update-pill,\n.footer-update-actions:has(.utility-actions :focus-visible) .utility-actions > button');
  assert.equal(declaration(keyboard, 'transition'), 'none', 'keyboard focus clears space and reveals controls immediately');
  assert.equal(declaration(reveal, 'opacity'), '1', 'hover/focus reveals refresh');
  assert.equal(declaration(reveal, 'pointer-events'), 'auto', 'revealed refresh is interactive');
  assert.match(css, /\.shell\.settings-open \.utility-actions:not\(\.is-swapped\) \.refresh-button/, 'opening Settings pins refresh open');
  assert.doesNotMatch(css, /\.utility-actions:focus-within \.refresh-button/, 'pointer focus must not pin refresh open after Settings closes');
});

test('tray mode removes title-bar hover controls only while Settings is closed', () => {
  const app = readRendererFile('app.js');
  const css = readRendererFile('styles.css');

  assert.match(app, /'trayMode' in settings[\s\S]*state\.settings\?\.trayMode === true/, 'partial appearance previews preserve the full tray-mode state');
  assert.match(app, /els\.shell\.classList\.toggle\('tray-mode', trayMode\)/);
  const hiddenHotspot = cssRule(css, '.shell.tray-mode:not(.settings-open) .actions-hotspot');
  assert.equal(declaration(hiddenHotspot, 'display'), 'none');
  assert.doesNotMatch(css, /\.shell\.tray-mode[^}]*\.window-actions[^}]*display:\s*none/, 'tray mode keeps window actions transitionable');
  assert.match(css, /\.shell\.settings-open \.window-actions[\s\S]*transition-delay:\s*0ms/, 'Settings-open tray mode reuses the original title transition');
});

test('appearance settings expose a Settings/Refresh swap wired to the legacy preference', () => {
  const html = readRendererFile('index.html');
  const app = readRendererFile('app.js');

  const groupStart = html.indexOf('<div id="appearanceLegacyDetails"');
  const groupEnd = html.indexOf('<div class="settings-group settings-collapsible-group settings-tools-group">', groupStart);
  const group = groupStart >= 0 && groupEnd > groupStart ? html.slice(groupStart, groupEnd) : '';
  assert.match(group, /id="swapSettingsRefreshInput"/, 'checkbox lives in Appearance advanced settings');
  assert.match(group, /data-i18n="settings\.appearance\.swapSettingsRefresh"/, 'checkbox uses the swap label');

  assert.match(app, /swapSettingsRefreshInput: document\.getElementById\('swapSettingsRefreshInput'\)/, 'els maps the input');
  assert.match(app, /settingsInTitlebar: false/, 'legacy persisted preference defaults to the standard order');
  assert.match(app, /settingsInTitlebar: Boolean\(els\.swapSettingsRefreshInput\.checked\)/, 'patch keeps writing the compatible setting key');
  assert.match(app, /els\.swapSettingsRefreshInput\.checked = state\.settings\.settingsInTitlebar === true/, 'populate reflects the saved value');
  assert.match(app, /'settingsInTitlebar' in settings \|\| 'trayMode' in settings[\s\S]*applyControlLayout\(settings\.settingsInTitlebar === true\)/, 'apply guards on key presence then swaps the footer controls');
  assert.match(app, /els\.swapSettingsRefreshInput\.addEventListener\('change', \(\) => \{[\s\S]*applyControlLayout\(els\.swapSettingsRefreshInput\.checked\);[\s\S]*void saveAppearanceFromControls\(\);[\s\S]*\}\)/, 'change swaps immediately, then persists');
});

test('swap-control label exists in every bundled locale', () => {
  const { MESSAGES } = require('../../src/electron/renderer/i18n.js');
  for (const locale of Object.keys(MESSAGES)) {
    assert.ok(
      MESSAGES[locale]?.['settings.appearance.swapSettingsRefresh'],
      `${locale} should define settings.appearance.swapSettingsRefresh`
    );
  }
});

test('index.html language dropdown offers an option for every language', () => {
  const { LANGUAGE_OPTIONS } = require('../../src/electron/renderer/i18n.js');
  const html = readRendererFile('index.html');
  for (const { value } of LANGUAGE_OPTIONS) {
    assert.match(
      html,
      new RegExp(`<option value="${value}"`),
      `index.html language dropdown should offer "${value}"`
    );
  }
});

test('refresh button exposes busy, success, and error feedback states', () => {
  const app = readRendererFile('app.js');
  const css = readRendererFile('styles.css');

  assert.match(app, /refreshBusy: false/, 'renderer tracks refresh busy state');
  assert.match(app, /refreshFeedbackTimer: null/, 'renderer tracks transient feedback cleanup');
  assert.match(app, /function setRefreshButtonState\(/, 'refresh feedback is centralized');
  assert.match(app, /is-refreshing/, 'busy state class is applied from renderer');
  assert.match(app, /is-refreshed/, 'success state class is applied from renderer');
  assert.match(app, /is-refresh-error/, 'error state class is applied from renderer');
  assert.match(app, /aria-busy/, 'busy state is exposed to assistive tech');
  assert.match(app, /els\.refreshButton\.disabled = status === 'refreshing'/, 'refreshing disables repeat clicks');

  const body = functionBody(app, 'refreshStats', 'publishViewState');
  assert.match(body, /options\.feedback === true/, 'button feedback is opt-in, not tied to every forced refresh');
  assert.match(body, /setRefreshButtonState\('refreshing'/, 'feedback refresh starts button feedback immediately');
  assert.match(body, /settleRefreshButtonState\('refreshed'/, 'feedback refresh shows success feedback');
  assert.match(body, /settleRefreshButtonState\('error'/, 'feedback refresh shows error feedback');
  // Intent is the feedback opt-in, not the exact flag list (the Reload click also
  // forces a history rescan — see refreshForceHistory.test.js).
  assert.match(app, /refreshStats\(\{[^}]*feedback: true[^}]*\}\)/, 'Reload click opts into button feedback');

  assert.doesNotMatch(cssRule(css, '.refresh-button.is-refreshing'), /cursor:\s*progress/, 'loading state should not alter the pointer cursor');
  assert.equal(declaration(cssRule(css, '.refresh-button:disabled'), 'cursor'), 'default', 'disabled refresh keeps the normal arrow cursor');
  const html = readRendererFile('index.html');
  assert.match(html, /class="refresh-button-icon"/, 'refresh glyph has its own animation target');
  assert.match(html, /<span class="refresh-button-spinner" aria-hidden="true"><\/span>/, 'loading glyph is an empty span styled by a reusable CSS mask icon');
  assert.doesNotMatch(css, /\.refresh-button::after/, 'refresh loading should not add a competing ring layer');
  assert.doesNotMatch(css, /repeating-conic-gradient/, 'loading glyph should not be hand-drawn in CSS');
  assert.equal(declaration(cssRule(css, '.refresh-button-spinner'), 'width'), '0.94em', 'spinner should stay close to the reload glyph without feeling oversized');
  assert.equal(declaration(cssRule(css, '.refresh-button-spinner'), 'height'), '0.94em', 'spinner should stay close to the reload glyph without feeling oversized');
  assert.match(cssRule(css, '.refresh-button-spinner'), /display:\s*none/, 'spinner stays hidden while idle');
  assert.match(cssRule(css, '.refresh-button.is-refreshing .refresh-button-icon'), /display:\s*none/, 'loading state hides the reload glyph');
  assert.match(css, /\.refresh-button\.is-refreshing \.refresh-button-spinner\s*\{\s*display:\s*block;\s*\}/, 'loading state reveals the masked spinner');
  assert.match(cssRule(css, '.refresh-button-spinner::before'), /mask:\s*url\("icons\/actions\/spinner\.svg"\)/, 'spinner is a reusable asset file, not markup inlined in the page');
  assert.equal(declaration(cssRule(css, '.refresh-button-spinner::before'), 'background'), 'currentColor', 'spinner mask is tinted by the button state color');
  assert.match(cssRule(css, '.refresh-button.is-refreshed'), /border-color:\s*rgba\(var\(--success-rgb\)/);
  assert.match(cssRule(css, '.refresh-button.is-refresh-error'), /border-color:\s*rgba\(255,\s*99,\s*99/);

  const spinnerSvg = readRendererFile('icons/actions/spinner.svg');
  assert.doesNotMatch(spinnerSvg, /<(?:animate\w*|set)\b/, 'the mask must stay static while its host rotates');
  assert.match(css, /@keyframes action-spinner-spin\s*\{\s*to\s*\{\s*transform:\s*rotate\(360deg\)/);
  const spinnerRule = css.replace(/\/\*[\s\S]*?\*\//g, '').match(/([^{}]+)\{\s*animation:\s*action-spinner-spin 900ms steps\(8\) infinite;/);
  assert.ok(spinnerRule, 'CSS rotates the static mask during loading');
  assert.deepEqual(spinnerRule[1].split(',').map(selector => selector.trim()).sort(), [
    '.limit-refresh-button.is-refreshing .limit-refresh-icon',
    '.refresh-button.is-refreshing .refresh-button-spinner::before',
    '.slot-inline-action.is-pending::before',
    '.slot-status.slot-checking::before'
  ]);
  const dockCss = readRendererFile('edgeDock/dock.css');
  assert.match(cssRule(dockCss, '.edge-dock-refresh[data-state="busy"] .edge-dock-refresh-icon'), /animation:\s*action-spinner-spin 900ms steps\(8\) infinite;/);

  const notice = readRendererFile('icons/THIRD_PARTY_NOTICES.md');
  assert.doesNotMatch(notice, /svg-spinners/, 'the spinner is original artwork now, not a third-party icon');
  assert.equal(
    fs.existsSync(path.join(rendererDir, 'icons', 'settings', 'THIRD_PARTY_NOTICES.md')),
    false,
    'settings-specific notice file was consolidated into the shared icon notice file',
  );
});

test('footer reserves disclosure width and prevents overlap when the update pill is hidden', () => {
  const css = readRendererFile('styles.css');

  const reserve = cssRule(css, '.footer-update-actions:has(.update-pill.hidden)');
  assert.equal(declaration(reserve, 'padding-left'), 'var(--footer-disclosure-width, 0px)');
  assert.match(declaration(reserve, 'transition'), /padding-left 180ms/);

  const keyboard = cssRule(css, '.footer-update-actions:has(.utility-actions :focus-visible)');
  assert.equal(declaration(keyboard, 'transition'), 'none', 'keyboard focus clears reserved width immediately');

  assert.match(
    css,
    /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?:root:not\(\[data-reduce-motion="off"\]\) \.footer-update-actions:has\(\.update-pill\.hidden\) \{ transition: none; \}/,
    'system reduced motion disables the padding-left transition',
  );
  assert.match(
    css,
    /:root\[data-reduce-motion="on"\] \.footer-update-actions:has\(\.update-pill\.hidden\) \{ transition: none; \}/,
    'explicit reduced motion disables the padding-left transition',
  );

  const instantReveal = cssRule(
    css,
    '.footer:not(:has(.tool-detail-footer:not(.hidden))) .footer-update-actions:has(.update-pill.hidden) .utility-actions,\n.shell.settings-open .footer-update-actions:has(.update-pill.hidden) .utility-actions',
  );
  assert.equal(declaration(instantReveal, '--footer-secondary-reveal-delay'), '0ms');
  assert.doesNotMatch(
    css,
    /(^|\n)\.footer-update-actions:has\(\.update-pill\.hidden\) \.utility-actions\s*\{/,
    'active tool/project detail toggles wait for the 180ms slide before unclipping the secondary action',
  );

  const detailShrink = cssRule(
    css,
    '.footer:has(.footer-update-actions.is-disclosed) .tool-detail-footer,\n.footer:has(.utility-actions:hover) .tool-detail-footer,\n.footer:has(.utility-actions :focus-visible) .tool-detail-footer,\n.footer:has(.utility-actions:not(.is-swapped) .refresh-button:is(.is-refreshing, .is-refreshed, .is-refresh-error)) .tool-detail-footer',
  );
  assert.equal(declaration(detailShrink, 'min-width'), '0');
  assert.equal(declaration(detailShrink, 'flex-shrink'), '1');

  assert.match(
    css,
    /\.footer\.live-token-rate-obscured :is\(\.live-token-rate, \.live-token-rate-card\),\s*\.footer:has\(\.footer-update-actions\.is-disclosed\) :is\(\.live-token-rate, \.live-token-rate-card\),/,
    'live token rate stays hidden across the disclosure gap while is-disclosed is active',
  );
});
