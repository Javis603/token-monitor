'use strict';

(() => {
  const bridge = window.limitsHistory;
  document.documentElement.classList.toggle('is-windows', bridge.platform === 'win32');
  const cardFrames = window.TokenMonitorCardMotion.createCardFrameLoop({ sendFrame: id => bridge.cardFrame(id) });
  bridge.onCardMotion(next => { if (bridge.platform === 'win32') cardFrames.update(next); });
  const $ = id => document.getElementById(id);
  bridge.onShapeFrame(frame => {
    $('history').style.setProperty('--card-y', `${frame.y}px`);
    $('history').style.setProperty('--card-height', `${frame.height}px`);
  });
  let payload = null;
  const glass = window.TokenMonitorGlassRendering;
  let material = glass.normalizeNativeMaterialState();
  function appearance() {
    if (!payload) return;
    const settings = payload.appearance || {};
    glass.applyNativeMaterialClasses(material);
    const root = document.documentElement.style;
    const themes = window.TokenMonitorThemePresets;
    const colors = themes.themePalette(settings, themes.themePaletteKey(settings, material.colorScheme));
    for (const { name, value } of window.TokenMonitorThemePresets.themeCssVarEntries({ ...colors, ...(payload.color ? { accent: payload.color } : {}) })) {
      if (value === null) root.removeProperty(name);
      else root.setProperty(name, value);
    }
    const depth = (glass.usesNativeMaterial(material) ? 32 : Math.max(0, Math.min(100, settings.glassBlur ?? 0))) / 100;
    root.setProperty('--glass-alpha', glass.renderedGlassOpacity(settings, { userAgent: navigator.userAgent }).toFixed(2));
    root.setProperty('--line-alpha', (0.1 + depth * 0.09).toFixed(3));
    root.setProperty('--line-strong-alpha', (0.18 + depth * 0.14).toFixed(3));
    root.setProperty('--control-alpha', (0.03 + depth * 0.045).toFixed(3));
    document.documentElement.classList.toggle('system-glass-disabled', settings.systemGlass === false);
  }

  const view = window.TokenMonitorLimitsHistoryView.create({
    nonActivating: true,
    onSelect: () => renderContent(true),
    rememberWindow(provider, key) {
      try { bridge.rememberWindow(provider, key); } catch (_) { /* Keep the current card usable. */ }
    }
  });
  view.element.id = 'history-content';
  $('history').append(view.element);
  const cardSwitch = window.TokenMonitorCardSwitch.createCardSwitch({ contentLayer: $('history'),
    scrollSelector: '.quota-history-content', reducedMotion: reduceMotion });
  let animateMeasurement = false;
  const reducedMotionMedia = window.matchMedia('(prefers-reduced-motion: reduce)');

  function reduceMotion() {
    return window.TokenMonitorMotionPreference.shouldReduceMotion(payload?.appearance?.reduceMotion, reducedMotionMedia.matches);
  }

  function renderContent(animate = false, opening = false) {
    if (!payload) return;
    const transition = cardSwitch.capture($('history-content'), !animate, opening);
    animateMeasurement = animate && !opening && !reduceMotion();
    // No outgoing snapshot: the latest account is visible before the frame moves.
    view.update(payload, { opening });
    // Reopening unchanged content must also release the native show.
    scheduleSize(opening);
    cardSwitch.play($('history-content'), transition);
  }

  reducedMotionMedia.addEventListener('change', () => { if (reduceMotion()) renderContent(); });
  document.addEventListener('keydown', event => { if (event.key === 'Escape') bridge.close(); });
  $('history').addEventListener('pointerenter', () => bridge.enter());
  $('history').addEventListener('pointerleave', () => bridge.leave());
  document.documentElement.addEventListener('mouseleave', () => bridge.leave());
  document.addEventListener('pointermove', () => bridge.pointer());
  bridge.onRender(next => {
    const accountChanged = payload?.key !== next.key || payload?.source !== next.source;
    payload = next;
    document.documentElement.lang = next.locale;
    $('history').setAttribute('aria-label', window.TokenMonitorI18n.translate(next.locale, 'limits.history.open'));
    const frameStyle = getComputedStyle($('history'));
    const inset = ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth'].reduce((sum, key) => sum + parseFloat(frameStyle[key]), 0);
    $('history-content').style.width = `${Math.max(1, next.layoutWidth - inset)}px`;
    document.documentElement.style.setProperty('--ui-text-scale', String(next.textScale || 1));
    if (next.interfaceFont) document.documentElement.style.setProperty('--ui-font', next.interfaceFont);
    material = glass.normalizeNativeMaterialState(next.nativeMaterial);
    appearance();
    renderContent(accountChanged || next.opening === true, next.opening === true);
  });
  bridge.onNativeMaterial(next => { material = glass.normalizeNativeMaterialState(next); appearance(); });
  new ResizeObserver(view.drawTrend).observe(view.trend);
  const cardLayout = window.TokenMonitorCardLayout.createCardLayout({
    measure() {
      const style = getComputedStyle($('history'));
      const inset = ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth'].reduce((sum, key) => sum + parseFloat(style[key]), 0);
      return Math.ceil($('history-content').getBoundingClientRect().height + inset);
    },
    report(height, content) {
      bridge.resize(height, content.renderToken, content.animate, content.reduce);
      animateMeasurement = false;
    }
  });
  function scheduleSize(opening = false) {
    if (!payload) return;
    cardLayout.prepare({ renderToken: payload.renderToken, animate: animateMeasurement, reduce: reduceMotion() }, { opening, afterPaint: true });
  }
  window.addEventListener('pagehide', () => { cardFrames.cancel(); cardLayout.cancel(); cardSwitch.cancel(); }, { once: true });
  new ResizeObserver(() => scheduleSize()).observe($('history-content'));
})();
