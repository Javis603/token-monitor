'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const scrollbar = require('../../src/electron/renderer/overlayScrollbar');

test('thumb size and position follow scroll range on either axis', () => {
  assert.deepEqual(scrollbar.thumbGeometry(100, 200, 50, 100), {
    size: 50, travel: 50, range: 100, offset: 25
  });
  const horizontal = scrollbar.thumbGeometry(200, 800, 900, 200);
  assert.deepEqual(horizontal, { size: 50, travel: 150, range: 600, offset: 150 });
  assert.equal(scrollbar.dragPosition(horizontal, 100, 50), 300);
  assert.equal(scrollbar.dragPosition(horizontal, 100, -50), 0);
  assert.equal(scrollbar.dragPosition(horizontal, 500, 50), 600);
});

test('clamps the minimum thumb to the track and omits zero overflow', () => {
  const thumb = scrollbar.thumbGeometry(100, 10000, 4950, 100);
  assert.deepEqual(thumb, { size: 20, travel: 80, range: 9900, offset: 40 });
  assert.equal(scrollbar.thumbGeometry(10, 200, 0, 10).size, 10);
  assert.equal(scrollbar.thumbGeometry(100, 101, 0, 100), null);
  assert.equal(scrollbar.thumbGeometry(0, 100, 0, 100), null);
  assert.equal(scrollbar.thumbGeometry(50, 100, 0, 0), null);
});

test('translates viewport points into the local space of a zoomed, positioned layer', () => {
  const rect = { left: 40, top: 60, width: 125, height: 150 };
  assert.deepEqual(scrollbar.toLayerBox({ left: 165, top: 135, right: 175, bottom: 195 }, rect), {
    left: 100, top: 50, width: 8, height: 40
  });
});

function fixture() {
  class Element {
    children = [];
    parentElement = null;
    attributes = new Map();
    classes = new Set();
    dataset = {};
    style = { setProperty: (name, value) => { this.style[name] = value; } };
    classList = {
      add: name => this.classes.add(name),
      remove: name => this.classes.delete(name),
      contains: name => this.classes.has(name)
    };
    clientWidth = 100;
    clientHeight = 100;
    offsetWidth = 100;
    offsetHeight = 100;
    clientLeft = 0;
    clientTop = 0;
    scrollTop = 0;
    scrollLeft = 0;
    scrollHeight = 100;
    scrollWidth = 100;
    rect = { left: 0, top: 0, width: 100, height: 100 };

    constructor(tagName = 'div') { this.tagName = tagName; this.ownerDocument = doc; }
    set className(value) { this.classes = new Set(value.split(' ')); }
    get isConnected() { return this === root || this.parentElement?.isConnected === true; }
    setAttribute(name, value) { this.attributes.set(name, value); }
    append(child) {
      child.remove();
      child.parentElement = this;
      this.children.push(child);
    }
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter(node => node !== this);
      this.parentElement = null;
    }
    showPopover() { this.popoverOpen = true; }
    setPointerCapture(id) { this.captured = id; }
    hasPointerCapture(id) { return this.captured === id; }
    releasePointerCapture() { this.captured = undefined; }
    getBoundingClientRect() { return this.rect; }
    checkVisibility() { return !this.hidden; }
    matches(selector) {
      return selector.split(', ').some(part => {
        switch (part) {
          case 'textarea': return this.tagName === 'TEXTAREA';
          case 'dialog': return this.tagName === 'dialog';
          case 'dialog[open]': return this.tagName === 'dialog' && this.attributes.has('open');
          case 'dialog:not([open])': return this.tagName === 'dialog' && !this.attributes.has('open');
          case '[popover]': return this.attributes.has('popover');
          case '[popover]:popover-open': return this.popoverOpen === true;
          case '[popover]:not(:popover-open)': return this.attributes.has('popover') && !this.popoverOpen;
          case '#spendTooltip .limit-detail-tooltip':
            return this.classes.has('limit-detail-tooltip') && Boolean(this.parentElement?.closest('#spendTooltip'));
          default:
            return part.startsWith('#')
              ? this.id === part.slice(1)
              : part.startsWith('.') && this.classes.has(part.slice(1));
        }
      });
    }
    closest(selector) {
      return this.matches(selector) ? this : this.parentElement?.closest(selector) || null;
    }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [
        ...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)
      ]);
    }
  }

  let mutationCallback;
  const observed = new Set();
  const doc = {
    body: null, documentElement: null, createElement: tagName => new Element(tagName),
    elementFromPoint: () => pointed
  };
  const root = new Element('html');
  const body = new Element('body');
  doc.documentElement = root;
  doc.body = body;
  root.append(body);
  const listeners = new Map();
  const timers = new Map();
  const frames = new Map();
  let nextId = 0;
  let now = 0;
  let pointed;
  const win = {
    Element, HTMLElement: Element, innerWidth: 500, innerHeight: 500,
    document: doc,
    getComputedStyle: (element, pseudo) => pseudo ? (element.scrollbarStyle || {}) : ({
      overflowX: 'visible', overflowY: 'visible', direction: 'ltr', pointerEvents: 'auto',
      getPropertyValue: () => '255, 255, 255',
      ...element.computedStyle
    }),
    addEventListener(name, listener, { signal }) {
      listeners.set(name, listener);
      signal.addEventListener('abort', () => listeners.delete(name));
    },
    ResizeObserver: class {
      observe(node) { observed.add(node); }
      unobserve(node) { observed.delete(node); }
      disconnect() { observed.clear(); }
    },
    MutationObserver: class {
      constructor(callback) { mutationCallback = callback; }
      observe() {}
      disconnect() { mutationCallback = undefined; }
    },
    requestAnimationFrame(callback) { frames.set(++nextId, callback); return nextId; },
    cancelAnimationFrame(id) { frames.delete(id); },
    setTimeout(callback, delay) { timers.set(++nextId, { callback, at: now + delay }); return nextId; },
    clearTimeout(id) { timers.delete(id); }
  };
  return {
    win, body, Element, observed, listeners, frames, timers,
    emit(name, target, options) {
      pointed = target;
      listeners.get(name)?.({
        target, clientX: 95, clientY: 10, button: 0, pointerId: 1, pointerType: 'mouse',
        preventDefault() {}, stopPropagation() {}, ...options
      });
    },
    mutate(target, addedNodes = [], removedNodes = []) {
      mutationCallback([{ type: 'childList', target, addedNodes, removedNodes }]);
    },
    tick() {
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback();
    },
    advance(ms) {
      now += ms;
      for (const [id, { at, callback }] of timers) {
        if (at <= now) {
          timers.delete(id);
          callback();
        }
      }
    }
  };
}

const LAYER = '.tm-overlay-scrollbar-layer';
const TRACK = '.tm-overlay-scrollbar-track';

function addScroller(f, parent, className = 'notch-active-list') {
  const element = new f.Element();
  element.className = className;
  element.scrollHeight = 400;
  element.computedStyle = { overflowY: 'auto' };
  parent.append(element);
  return element;
}

test('Overview work tabs reuse one scroller as session batches grow and collapse', () => {
  const f = fixture();
  const panel = new f.Element();
  panel.className = 'dash-work-list';
  f.body.append(panel);
  const manager = scrollbar.mount(f.win, 'dashboard');
  f.tick();
  assert.ok(panel.classList.contains('tm-overlay-scroll'));
  assert.ok(f.observed.has(panel));
  assert.equal(f.body.querySelectorAll(LAYER).length, 0);

  function render(rowClass, count) {
    const previous = [...panel.children];
    for (const row of previous) row.remove();
    for (let i = 0; i < count; i++) {
      const row = new f.Element();
      row.className = rowClass;
      panel.append(row);
    }
    // Mirror :has(> .dash-session-row) on the retained panel.
    panel.computedStyle = rowClass === 'dash-session-row' ? { overflowY: 'auto' } : {};
    panel.scrollHeight = Math.max(panel.clientHeight, count * 4);
    f.mutate(panel, panel.children, previous);
    f.tick();
  }
  render('dash-session-row', 48);
  const [layer] = f.body.querySelectorAll(LAYER);
  const [track] = layer.querySelectorAll(TRACK);
  assert.equal(track.dataset.axis, 'y');
  assert.equal(parseFloat(track.style.left) + parseFloat(track.style.width), panel.clientWidth - 1);
  const length = () => parseFloat(track.children[0].style['--tm-thumb-length']);
  const initial = length();
  panel.scrollTop = panel.scrollHeight - panel.clientHeight;
  f.emit('scroll', panel);
  f.tick();
  render('dash-session-row', 96);
  assert.equal(length(), initial / 2);
  f.advance(799);
  assert.ok(layer.classList.contains('is-visible'));
  f.advance(1);
  assert.equal(layer.classList.contains('is-visible'), false);

  render('dash-session-row', 4); // Running fits.
  assert.equal(layer.isConnected, false);
  render('dash-project-row', 30);
  assert.equal(f.body.querySelectorAll(LAYER).length, 0);
  render('dash-device-row', 30);
  assert.equal(f.body.querySelectorAll(LAYER).length, 0);
  render('dash-session-row', 48);
  assert.equal(f.body.querySelectorAll(LAYER).length, 1);
  manager.destroy();
});

test('textarea edits update overflow without a resize or child mutation and leave room for the grip', () => {
  const f = fixture();
  const field = new f.Element('TEXTAREA');
  field.computedStyle = { overflowY: 'auto', resize: 'vertical' };
  f.body.append(field);
  const manager = scrollbar.mount(f.win, 'widget');
  f.tick();
  assert.ok(field.classList.contains('tm-overlay-scroll'));
  field.scrollHeight = 250;
  f.emit('input', field);
  f.tick();
  const [track] = f.body.querySelectorAll(TRACK);
  assert.ok(parseFloat(track.style.top) + parseFloat(track.style.height) <= field.clientHeight - 12);
  field.scrollHeight = field.clientHeight;
  f.emit('input', field);
  f.tick();
  assert.equal(f.body.querySelectorAll(LAYER).length, 0);
  manager.destroy();
});

test('scroll reveal times out, hover holds the pill and capture keeps dragging outside the track', () => {
  const f = fixture();
  const scroller = addScroller(f, f.body);
  const child = new f.Element();
  scroller.append(child);
  const manager = scrollbar.mount(f.win, 'notch');
  f.tick();
  const layer = f.body.querySelectorAll(LAYER)[0];
  const track = layer.querySelectorAll(TRACK)[0];
  track.children[0].rect = { left: 91.5, top: 3, right: 98, bottom: 26.25 };
  assert.deepEqual(scroller.children, [child]);
  assert.equal(layer.classList.contains('is-visible'), false);
  f.emit('scroll', scroller);
  f.tick();
  f.advance(799);
  assert.equal(layer.classList.contains('is-visible'), true);
  f.advance(1);
  assert.equal(layer.classList.contains('is-visible'), false);

  f.emit('pointermove', child);
  f.advance(1000);
  assert.equal(track.classList.contains('is-hovered'), true);
  assert.equal(layer.classList.contains('is-visible'), true);
  f.emit('pointerdown', child);
  assert.equal(scroller.hasPointerCapture(1), true);
  f.emit('pointermove', scroller, { clientX: 130, clientY: 60 });
  assert.ok(scroller.scrollTop > 200);
  f.advance(1000);
  assert.equal(layer.classList.contains('is-visible'), true);
  f.emit('pointerup', f.body, { clientX: 130, clientY: 60 });
  assert.equal(scroller.hasPointerCapture(1), false);
  assert.equal(track.classList.contains('is-dragging'), false);
  f.advance(800);
  assert.equal(layer.classList.contains('is-visible'), false);
  manager.destroy();
});

test('pointer presses beside or below the visible thumb reach the underlying controls', () => {
  const f = fixture();
  const options = addScroller(f, f.body, 'select-control-list');
  const filters = addScroller(f, f.body, 'dash-trend-filter-options');
  const option = new f.Element();
  option.setAttribute('role', 'option');
  options.append(option);
  const label = new f.Element('label');
  filters.append(label);
  const manager = scrollbar.mount(f.win, 'dashboard');
  f.tick();
  for (const track of f.body.querySelectorAll(TRACK)) {
    track.children[0].rect = { left: 91.5, top: 3, right: 98, bottom: 26.25 };
  }
  for (const [scroller, target, clientX, clientY] of [[options, option, 90, 10], [filters, label, 95, 50]]) {
    f.emit('pointermove', target, { clientX, clientY });
    f.emit('pointerdown', target, {
      clientX, clientY,
      preventDefault() { assert.fail('the underlying control must receive the press'); }
    });
    assert.equal(scroller.hasPointerCapture(1), false);
    assert.equal(scroller.scrollTop, 0);
  }
  manager.destroy();
});

test('uses the nearest open dialog or popover, including when the popover itself scrolls', () => {
  const f = fixture();
  const dialog = new f.Element('dialog');
  dialog.setAttribute('open', '');
  f.body.append(dialog);
  const modalScroller = addScroller(f, dialog, 'plugin-catalog-dialog-body');
  const popover = addScroller(f, dialog, 'tray-composer-popover');
  popover.setAttribute('popover', 'auto');
  popover.popoverOpen = true;
  const list = addScroller(f, popover, 'tray-composer-picker-list');
  // Only the inner list has overflow until the host becomes shorter.
  popover.scrollHeight = 100;
  const manager = scrollbar.mount(f.win, 'widget');
  f.tick();
  assert.equal(scrollbar.layerHost(modalScroller, f.body), dialog);
  assert.equal(scrollbar.layerHost(list, f.body), popover);
  assert.deepEqual(popover.children, [list]);
  assert.equal(dialog.querySelectorAll(LAYER).length, 2);
  const [dialogLayer, popoverLayer] = dialog.querySelectorAll(LAYER);
  assert.equal(dialogLayer.attributes.has('popover'), false);
  assert.equal(popoverLayer.attributes.get('popover'), 'manual');
  assert.equal(popoverLayer.popoverOpen, true);
  popover.popoverOpen = false;
  f.emit('toggle', popover);
  f.tick();
  assert.deepEqual(dialog.querySelectorAll(LAYER), [dialogLayer]);
  manager.destroy();
});

test('recreates the manual layer when its host closes and reopens before the next frame', () => {
  const f = fixture();
  const picker = addScroller(f, f.body, 'appearance-color-picker');
  picker.setAttribute('popover', 'auto');
  picker.popoverOpen = true;
  const manager = scrollbar.mount(f.win, 'widget');
  f.tick();
  const [oldLayer] = f.body.querySelectorAll(LAYER);

  f.emit('beforetoggle', picker, { newState: 'closed' });
  f.emit('beforetoggle', picker, { newState: 'open' });
  f.emit('toggle', picker, { newState: 'open' });
  f.tick();

  const [layer, extraLayer] = f.body.querySelectorAll(LAYER);
  assert.notEqual(layer, oldLayer);
  assert.equal(oldLayer.isConnected, false);
  assert.equal(extraLayer, undefined);
  assert.equal(layer.popoverOpen, true);
  f.emit('scroll', picker);
  f.tick();
  assert.deepEqual(f.body.querySelectorAll(LAYER), [layer]);
  manager.destroy();
});

test('discovers dynamic scrollboxes and removes timers, layers and observers on collapse or teardown', () => {
  const f = fixture();
  const manager = scrollbar.mount(f.win, 'notch');
  const hidden = addScroller(f, f.body);
  hidden.computedStyle.scrollbarWidth = 'none';
  const hiddenPseudo = addScroller(f, f.body);
  hiddenPseudo.scrollbarStyle = { display: 'none' };
  const scroller = addScroller(f, f.body);
  f.mutate(f.body, [hidden, hiddenPseudo, scroller]);
  f.tick();
  assert.equal(hidden.classList.contains('tm-overlay-scroll'), false);
  assert.equal(hiddenPseudo.classList.contains('tm-overlay-scroll'), false);
  assert.equal(f.observed.has(scroller), true);
  assert.equal(f.body.querySelectorAll(LAYER).length, 1);
  f.emit('scroll', scroller);
  f.tick();
  assert.equal(f.timers.size, 1);
  scroller.scrollHeight = scroller.clientHeight + 1;
  f.mutate(scroller);
  f.tick();
  assert.equal(f.body.querySelectorAll(LAYER).length, 0);
  assert.equal(f.timers.size, 0);
  scroller.scrollHeight = 400;
  scroller.rect = { ...scroller.rect, width: 0 };
  f.emit('resize', f.win);
  f.tick();
  assert.equal(f.body.querySelectorAll(LAYER).length, 0);

  scroller.remove();
  f.mutate(f.body, [], [scroller]);
  f.tick();
  assert.equal(f.observed.has(scroller), false);
  assert.equal(scroller.classList.contains('tm-overlay-scroll'), false);
  f.emit('resize', f.win);
  manager.destroy();
  assert.equal(f.observed.size, 0);
  assert.equal(f.frames.size, 0);
  assert.equal(f.listeners.size, 0);
});

const renderer = path.join(__dirname, '../../src/electron/renderer');
const read = file => fs.readFileSync(path.join(renderer, file), 'utf8');

test('global scrollbar CSS styles the fallback and retains panel-specific hiding rules', () => {
  const css = read('styles.css');
  assert.match(css, /^::-webkit-scrollbar\s*{\s*width: 8px;\s*height: 8px;/m);
  assert.match(css, /^::-webkit-scrollbar-thumb\s*{[^}]*border: 2px solid transparent;[^}]*border-radius: 999px;[^}]*rgba\(var\(--overlay-rgb\)[^}]*background-clip: content-box;/m);
  assert.match(css, /^::-webkit-scrollbar-track, ::-webkit-scrollbar-corner\s*{\s*background: transparent;/m);
  assert.match(css, /^::-webkit-scrollbar-button\s*{\s*display: none;/m);
  assert.match(css, /data-reduce-motion="on"[^\n]*\.tm-overlay-scrollbar-thumb\)\s*{\s*transition: none;/);
  assert.match(css, /prefers-reduced-motion: reduce\)\s*{[^}]*\.tm-overlay-scrollbar-thumb\)\s*{\s*transition: none;/);

  const hiddenPanels = {
    'styles.css': [
      '.settings-panel', '.home-panel', '.breakdown', '.limits-panel', '.service-status-panel',
      '.session-detail', '.fade-overflow.is-overflow-enabled', '.home-activity-scroll',
      '.session-tool-filter-items', '.tray-composer-items'
    ],
    'dashboard/dashboard.css': [
      '.dash-stage', '.dash-quotas-list', '.dash-topo-col-scroll', '.dash-velocity-models',
      '.dash-legend', '.dash-heatmap-wrap', '.dash-period-seg'
    ],
    'edgeDock/dock.css': ['.edge-dock-accounts', '.edge-dock-session-list', '.edge-dock-card .live-rate-models'],
    'notch/notch.css': ['.notch-limits'],
    'limits/history.css': ['#history']
  };
  for (const [file, selectors] of Object.entries(hiddenPanels)) {
    const rules = read(file);
    for (const selector of selectors) {
      const escaped = selector.replaceAll('.', '\\.');
      assert.match(rules, new RegExp(`^${escaped}\\s*{[^}]*scrollbar-width: none;`, 'm'), selector);
    }
  }
  for (const file of ['styles.css', 'notch/notch.css', 'edgeDock/composer.css']) {
    assert.doesNotMatch(read(file), /scrollbar-width:\s*thin|scrollbar-color\s*:/, file);
  }
  assert.match(css, /^\.fade-overflow::-webkit-scrollbar\s*{\s*display: none;/m);
});

test('sync opts in newly inserted spend tooltips before synchronous layout measurement', () => {
  const f = fixture();
  const host = new f.Element('main');
  host.id = 'spendTooltip';
  f.body.append(host);
  const manager = scrollbar.mount(f.win, 'spend');
  f.tick();

  const tooltip = addScroller(f, host, 'limit-detail-tooltip');
  assert.equal(tooltip.classList.contains('tm-overlay-scroll'), false);
  assert.equal(f.observed.has(tooltip), false);

  scrollbar.sync(host);
  assert.equal(tooltip.classList.contains('tm-overlay-scroll'), true);
  assert.equal(f.observed.has(tooltip), true);
  f.tick();
  assert.equal(f.body.querySelectorAll(LAYER).length, 1);

  manager.destroy();
  const afterDestroy = addScroller(f, host, 'limit-detail-tooltip');
  scrollbar.sync(host);
  assert.equal(afterDestroy.classList.contains('tm-overlay-scroll'), false);

  const spendJs = read('edgeDock/spendTooltip.js');
  assert.match(spendJs, /replaceChildren\([\s\S]*TokenMonitorOverlayScrollbar\?\.sync\(root\)[\s\S]*getBoundingClientRect\(\)/);
});

test('renderer scroll rules hide the native bar or opt into the overlay in each owning window', () => {
  const files = fs.readdirSync(renderer, { recursive: true });
  const windows = files.filter(file => file.endsWith('.html')).map(file => {
    const html = read(file);
    const profile = html.match(/overlayScrollbar\.js"\s+data-surfaces="([^"]+)"/)?.[1];
    const styles = [...html.matchAll(/href="([^"]+\.css)"/g)].map(([, href]) => path.join(path.dirname(file), href));
    // Capture the selector actually used for discovery, including shared groups.
    const f = fixture();
    const selectors = new Set();
    f.body.querySelectorAll = query => {
      for (const selector of query.split(/,\s*/)) selectors.add(selector);
      return [];
    };
    scrollbar.mount(f.win, profile)?.destroy();
    const classes = new Set([...html.matchAll(/class="([^"]+)"/g)].flatMap(([, names]) => names.split(/\s+/)));
    return { file, html, styles, selectors, classes, profile };
  });

  // Include two-value shorthands, style.overflowY, object literals and setProperty().
  const scroll = /\boverflow(?:-?[xy])?['"]?\s*[:=,]\s*['"\x60]?(?:(?:hidden|clip|visible)\s+)?(?:auto|scroll|overlay)\b/i;
  const missing = [];
  for (const file of files.filter(file => /\.(?:css|html|[cm]?[jt]s)$/.test(file))) {
    const source = read(file).replace(/\/\*[\s\S]*?\*\//g, '');
    if (!file.endsWith('.css')) {
      // Keep new inline scroll styles in a stylesheet so discovery can be audited.
      if (scroll.test(source)) missing.push(file + ' inline overflow');
      continue;
    }
    // System styles are imported on demand by systemMonitor/load.mjs.
    const system = file === path.join('systemMonitor', 'index.css') || file === path.join('systemMonitor', 'processPanel.css');
    const owners = windows.filter(win => win.styles.includes(file));
    const rules = [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
    const hidden = rules.filter(([, , body]) => /scrollbar-width:\s*none\b/.test(body))
      .flatMap(([, group]) => group.trim().split(/\s*,\s*/));
    for (const [, group, body] of rules) {
      if (!scroll.test(body)) continue;
      for (const selector of group.trim().split(/\s*,\s*/)) {
        if (hidden.some(base => selector === base ||
          (selector.startsWith(base) && /^(?:\.[\w-]+)+$/.test(selector.slice(base.length))))) continue;
        // A conditional scroller must be discoverable before its children arrive.
        const base = selector.replace(/:has\(.*\)$/, '');
        const target = base.split(/\s+/).at(-1);
        // styles.css is the widget sheet and also supplies shared controls.
        const pages = system ? windows.filter(win => win.profile === (base.startsWith('system-meter ') ? 'notch' : 'dashboard'))
          : file !== 'styles.css' ? owners : owners.filter(({ file, html, classes }) =>
          file === 'index.html' || classes.has(base.match(/^\.([\w-]+)/)?.[1])
          || (target.startsWith('.select-control-') && html.includes('selectControl.js'))
          || (target.startsWith('.leaderboard-') && html.includes('leaderboardView.js')));
        if (!pages.length) missing.push(file + ' unmounted ' + selector);
        for (const page of pages) {
          if (!page.selectors.has(base) && !page.selectors.has(target)) missing.push(page.file + ' ' + selector);
        }
      }
    }
  }
  assert.deepEqual(missing, []);
});

test('all windows mount the matching overlay profile except intentionally barless history', () => {
  for (const [file, profile] of Object.entries({
    'index.html': 'widget',
    'dashboard/dashboard.html': 'dashboard',
    'edgeDock/index.html': 'notch',
    'edgeDock/spendTooltip.html': 'spend',
    'plugins/page.html': 'plugin',
    'onboarding/index.html': 'onboarding',
    'limits/history.html': null
  })) {
    const html = read(file);
    if (profile !== 'onboarding') assert.match(html, /href="(?:\.\.\/)?styles\.css"/);
    if (profile) assert.ok(html.includes(`overlayScrollbar.js" data-surfaces="${profile}"`), file);
    else assert.doesNotMatch(html, /overlayScrollbar\.js/);
  }
});
