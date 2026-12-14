'use strict';

// Dashboard owns placement and navigation. The shared host owns author code,
// drafts, visibility, backend demand and revision cleanup.
function createDashboardPlugins({ state, t, syncSegIndicator }) {
  const bridge = window.tokenMonitor.plugins;
  if (!bridge || !window.TokenMonitorPluginViews) return null;
  const cards = document.getElementById('dashPluginCards');
  const pane = document.getElementById('dashPluginPane');
  const stage = pane.closest('.dash-stage');
  const navigation = document.querySelector('.dash-tabs');
  const center = navigation.parentElement;
  const periods = document.getElementById('periodSelect');
  const more = document.getElementById('dashPluginMore');
  const menu = document.getElementById('dashPluginMenu');
  const order = document.getElementById('dashPluginOrderList');
  const builtins = [...navigation.querySelectorAll('[data-tab]')];
  const surfaces = ['dashboard', 'dashboardPage'];
  const records = new Map(surfaces.map(surface => [surface, new Map()]));
  let pages = [];
  let pageLayoutKey;
  const host = window.TokenMonitorPluginViews.createPluginViewHost({
    document, window, t, services: { app: window.tokenMonitor },
    getContext: (_surface, pluginId) => {
      const device = state.selectedDeviceId;
      return {
        period: state.periodKey, source: state.settings?.hubMode, locale: state.locale,
        getDeviceFilter: async () => device === 'all' ? {}
          : window.tokenMonitorTrustedPlugins.host(pluginId, 'dashboard.deviceFilter', device)
      };
    },
    // IntersectionObserver still describes the previous tab during the first
    // animation frame. Read the current clip before releasing the old backend.
    isInViewport(container) {
      const bounds = container.getBoundingClientRect();
      const clip = stage.getBoundingClientRect();
      return bounds.bottom >= clip.top && bounds.top <= clip.bottom;
    },
    onDemandSnapshot: visible => bridge.dashboardDemand(Object.fromEntries(
      surfaces.map(surface => [surface, [...(visible.get(surface) || [])]])
    ))
  });

  function element(tag, className) {
    const node = document.createElement(tag);
    node.className = className;
    return node;
  }

  // Keep overflow tabs measurable without letting them consume header space.
  function layoutTabs({ animate = false } = {}) {
    if (!pages.length) return;
    const style = getComputedStyle(navigation);
    const gap = parseFloat(style.columnGap);
    const cost = button => button.getBoundingClientRect().width + gap;
    const nativeWidth = builtins.reduce((total, tab) => total + cost(tab), 0) - gap
      + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + navigation.offsetWidth - navigation.clientWidth;
    // Reserve up to half the space for the scrollable period strip.
    const reserved = Math.min(periods.scrollWidth + periods.offsetWidth - periods.clientWidth, center.clientWidth / 2);
    const available = center.clientWidth - reserved - parseFloat(getComputedStyle(center).columnGap) - nativeWidth;
    const widths = pages.map(page => cost(page.title));
    const overflow = widths.reduce((sum, width) => sum + width, 0) > available;
    more.classList.toggle('hidden', !overflow);
    let remaining = available - (overflow ? cost(more) : 0);
    const active = pages.findIndex(page => page.title.dataset.tab === state.tab);
    const showActive = active >= 0 && widths[active] <= remaining;
    if (showActive) remaining -= widths[active];
    pages.forEach(({ title, option }, index) => {
      const visible = index === active ? showActive : widths[index] <= remaining;
      if (visible && index !== active) remaining -= widths[index];
      title.classList.toggle('is-overflow', !visible);
      title.classList.toggle('active', visible && index === active);
      title.setAttribute('aria-pressed', String(index === active));
      option.classList.toggle('hidden', visible);
      option.setAttribute('aria-pressed', String(index === active));
    });
    more.classList.toggle('active', active >= 0 && !showActive);
    more.setAttribute('aria-label', t('settings.edgeDock.moreOptions'));
    if (!overflow) menu.hidePopover();
    syncSegIndicator(navigation, { animate });
  }
  const resize = new ResizeObserver(() => layoutTabs());
  resize.observe(center);
  resize.observe(periods);
  for (const tab of builtins) resize.observe(tab);

  function createRecord(surface, ref) {
    const card = surface === 'dashboard';
    const node = element('section', card ? 'dash-glass-card' : 'dash-plugin-page');
    node.dataset.pluginRef = ref;
    const content = element('div', 'pv-mount');
    const title = element(card ? 'h2' : 'button', card ? 'dash-section-title' : 'dash-tab dash-plugin-tab');
    const controls = element(card ? 'header' : 'div', card ? 'dash-section-head' : 'settings-item');
    const label = card ? title : element('span', 'settings-item-text');
    controls.append(label);
    const actions = [];
    for (const [action, icon] of [['up', '↑'], ['down', '↓'], ['width', '↔']]) {
      if (!card && action === 'width') continue;
      const button = element('button', 'icon-button');
      button.type = 'button';
      button.textContent = icon;
      button.addEventListener('click', () => {
        void bridge.dashboardLayout(surface, ref, action).catch(error => console.error('[plugins]', error));
      });
      actions.push(button);
      controls.append(button);
    }
    let option;
    if (card) node.append(controls);
    else {
      title.type = 'button';
      title.dataset.tab = 'plugin:' + ref;
      option = element('button', 'dash-plugin-option');
      option.type = 'button';
      option.addEventListener('click', () => {
        menu.hidePopover();
        title.click();
        layoutTabs({ animate: true });
        (title.classList.contains('is-overflow') ? more : title).focus();
      });
      resize.observe(title);
    }
    node.append(content);
    return { node, content, title, label, controls, option, actions, mounted: false };
  }

  function refresh() {
    pane.classList.toggle('hidden', !state.tab.startsWith('plugin:'));
    for (const [surface, entries] of records) {
      const card = surface === 'dashboard';
      for (const [ref, record] of entries) {
        const active = card ? state.tab === 'activity' : state.tab === 'plugin:' + ref;
        if (!card) {
          record.node.classList.toggle('hidden', !active);
        }
        if (active && !record.mounted) {
          record.mounted = true;
          host.mount(record.content, ref, surface, { retainDrafts: true,
            isVisible: () => card ? state.tab === 'activity' : state.tab === 'plugin:' + ref });
        }
      }
    }
    if (records.get('dashboard').size || records.get('dashboardPage').size) host.refreshDemand();
  }

  function update(payload) {
    const { surface, views } = payload;
    const entries = records.get(surface);
    if (!entries) return;
    const card = surface === 'dashboard';
    if (!entries.size && !Object.keys(views).length) return;
    for (const [ref, record] of entries) {
      if (views[ref]) continue;
      host.unmount(record.content);
      record.node.remove();
      if (!card) {
        resize.unobserve(record.title);
        record.title.remove();
        record.controls.remove();
        record.option.remove();
      }
      entries.delete(ref);
    }
    host.update(payload);
    const list = Object.values(views);
    if (!card) {
      // Backend readings repaint mounts but do not change the navigation.
      const key = JSON.stringify([state.locale, list.map(view => [view.ref, view.title])]);
      if (key === pageLayoutKey) return;
      pageLayoutKey = key;
    }
    const titles = new Set(), duplicates = new Set();
    for (const view of list) {
      if (titles.has(view.title)) duplicates.add(view.title);
      titles.add(view.title);
    }
    list.forEach(({ ref, title: name, wide, pluginId }, index) => {
      const title = duplicates.has(name) ? pluginId + ' · ' + name : name;
      if (!entries.has(ref)) entries.set(ref, createRecord(surface, ref));
      const record = entries.get(ref);
      record.title.textContent = title;
      record.node.setAttribute('aria-label', title);
      const [up, down, width] = record.actions;
      up.disabled = index === 0;
      down.disabled = index === list.length - 1;
      up.setAttribute('aria-label', t('settings.limits.moveUp', { name: title }));
      down.setAttribute('aria-label', t('settings.limits.moveDown', { name: title }));
      if (card) {
        width.setAttribute('aria-pressed', String(wide));
        width.setAttribute('aria-label', t('dashboard.plugins.fullWidth'));
        record.node.classList.toggle('is-wide', wide);
        if (!record.node.isConnected) cards.append(record.node);
        if (cards.children[index] !== record.node) cards.moveBefore(record.node, cards.children[index]);
      } else {
        record.label.textContent = title;
        record.option.textContent = title;
        if (!record.node.isConnected) {
          navigation.insertBefore(record.title, more);
          menu.append(record.option);
          order.append(record.controls);
          pane.append(record.node);
        }
        const previous = index ? entries.get(list[index - 1].ref).title : builtins.at(-1);
        if (previous.nextElementSibling !== record.title) {
          navigation.moveBefore(record.title, previous.nextElementSibling);
          menu.moveBefore(record.option, menu.children[index]);
          order.moveBefore(record.controls, order.children[index]);
        }
      }
    });
    if (card) cards.classList.toggle('hidden', !list.length);
    else {
      pages = list.map(view => entries.get(view.ref));
      order.parentElement.classList.toggle('hidden', pages.length < 2);
      center.classList.toggle('has-plugin-tabs', !!pages.length);
      if (state.tab.startsWith('plugin:') && !pages.some(page => page.title.dataset.tab === state.tab)) {
        document.getElementById('activityTab').click();
      }
      if (!pages.length) {
        menu.hidePopover();
        more.classList.add('hidden');
        more.classList.remove('active');
      }
      layoutTabs();
    }
    refresh();
  }

  const pickers = [cards, pane].map(root => window.TokenMonitorAppSelects.mount({
    document, root, t, fonts: window.TokenMonitorFontSettings
  }));
  // A pushed revision takes precedence over a pending initial IPC response.
  const pending = new Set(surfaces);
  const off = bridge.onViews(payload => { pending.delete(payload.surface); update(payload); });
  for (const surface of surfaces) {
    void bridge.views(surface).then(payload => {
      if (pending.delete(surface)) update(payload);
    }).catch(error => console.error('[plugins]', error));
  }
  window.addEventListener('pagehide', () => {
    resize.disconnect();
    pending.clear();
    off();
    for (const picker of pickers) picker.destroy();
    void host.dispose();
  }, { once: true });
  let contextKey, previousTab = state.tab;
  return { sync() {
    const key = JSON.stringify([state.periodKey, state.selectedDeviceId, state.settings?.hubMode, state.locale, state.tab, state.stats?.snapshot?.source]);
    if (contextKey === key) return;
    contextKey = key;
    // A layout-only snap during a tab change cancels the transition started by Dashboard.
    layoutTabs({ animate: previousTab !== state.tab });
    previousTab = state.tab;
    host.refreshContext();
    refresh();
  } };
}
window.createDashboardPlugins = createDashboardPlugins;
