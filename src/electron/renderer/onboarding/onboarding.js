'use strict';

(function initOnboardingRenderer() {
  const api = window.tokenMonitorOnboarding;
  const i18n = window.TokenMonitorI18n;
  const currencyApi = window.TokenMonitorCurrency;
  const themePresets = window.TokenMonitorThemePresets;
  const glassRendering = window.TokenMonitorGlassRendering;
  const compactTokens = window.TokenMonitorCompactTokens;

  if (!api || !i18n || !themePresets) return;

  const MAX_VISIBLE_BENTO_CARDS = 12;
  const MAX_ARRIVAL_ICONS = 7;
  const LOCALE_DISPLAY_LABELS = {
    'zh-TW': '繁體中文',
    'zh-CN': '简体中文',
    en: 'English',
    ja: '日本語',
    ko: '한국어',
    'pt-BR': 'Português',
    es: 'Español'
  };

  const MATERIAL_LABEL_KEYS = {
    'liquid-glass': 'onboarding.look.materialLiquidGlass',
    'liquid-glass-clear': 'onboarding.look.materialLiquidGlassClear',
    frosted: 'onboarding.look.materialFrosted',
    accent: 'onboarding.look.materialAccent',
    acrylic: 'onboarding.look.materialAcrylic',
    mica: 'onboarding.look.materialMica',
    solid: 'onboarding.look.materialSolid'
  };

  const els = {
    stage: document.getElementById('onboardingStage'),
    langMoreButton: document.getElementById('langMoreButton'),
    langMoreLabel: document.getElementById('langMoreLabel'),
    langMoreMenu: document.getElementById('langMoreMenu'),
    langMenuItems: Array.from(document.querySelectorAll('.lang-menu-item[data-lang]')),
    stepPanels: Array.from(document.querySelectorAll('[data-step-panel]')),
    stepDots: Array.from(document.querySelectorAll('.step-dot[data-goto-step]')),
    arrivalToolStrip: document.getElementById('arrivalToolStrip'),
    arrivalScanChip: document.getElementById('arrivalScanChip'),
    arrivalScanText: document.getElementById('arrivalScanText'),
    discoveryLiveBadge: document.getElementById('discoveryLiveBadge'),
    discoverySubtitle: document.getElementById('discoverySubtitle'),
    discoveryCountValue: document.getElementById('discoveryCountValue'),
    discoveryLimitsChip: document.getElementById('discoveryLimitsChip'),
    discoveryLimitsValue: document.getElementById('discoveryLimitsValue'),
    discoveryTokensValue: document.getElementById('discoveryTokensValue'),
    discoveryScanningView: document.getElementById('discoveryScanningView'),
    discoveryGrid: document.getElementById('discoveryGrid'),
    discoveryEmptyView: document.getElementById('discoveryEmptyView'),
    discoveryWslBadge: document.getElementById('discoveryWslBadge'),
    discoveryWslText: document.getElementById('discoveryWslText'),
    presenceGrid: document.getElementById('presenceGrid'),
    presenceNotchCard: document.getElementById('presenceNotchCard'),
    presenceEdgeDockCard: document.getElementById('presenceEdgeDockCard'),
    presenceNotchTitle: document.getElementById('presenceNotchTitle'),
    presenceCards: Array.from(document.querySelectorAll('.presence-card[data-presence]')),
    svgNotchHardware: document.getElementById('svgNotchHardware'),
    svgNotchPill: document.getElementById('svgNotchPill'),
    svgTrayMac: document.getElementById('svgTrayMac'),
    svgTrayWin: document.getElementById('svgTrayWin'),
    materialPickerGrid: document.getElementById('materialPickerGrid'),
    appearanceOptions: Array.from(document.querySelectorAll('[data-appearance]')),
    accentSwatches: document.getElementById('accentSwatches'),
    collectionModeOptions: Array.from(document.querySelectorAll('[data-collection-mode]')),
    currencyButton: document.getElementById('currencyButton'),
    currencyButtonLabel: document.getElementById('currencyButtonLabel'),
    currencyMenu: document.getElementById('currencyMenu'),
    toggleStartAtLogin: document.getElementById('toggleStartAtLogin'),
    backButton: document.getElementById('backButton'),
    skipButton: document.getElementById('skipButton'),
    primaryButton: document.getElementById('primaryButton'),
    primaryButtonLabel: document.getElementById('primaryButtonLabel'),
    errorBanner: document.getElementById('onboardingErrorBanner')
  };

  const state = {
    step: 0,
    mode: 'first-launch',
    platform: 'darwin',
    osRelease: '',
    liquidGlassSupported: false,
    hasHardwareNotch: false,
    edgeDockSupported: true,
    loginItemSupported: false,
    wslInstalled: false,
    wslScanEnabled: false,
    systemDark: true,
    reduceMotion: 'system',
    appearanceTouched: false,
    materialTouched: false,
    materials: ['frosted', 'pure'],
    accentSwatches: [],
    locale: 'en',
    selection: {
      language: 'auto',
      currency: 'USD',
      presence: { mainWidget: true, notch: false, edgeDock: false, tray: true },
      material: 'frosted',
      appearance: 'system',
      accentId: 'monochrome',
      collectionMode: 'live',
      startAtLogin: false
    },
    discovery: {
      tools: [],
      totalToolsCount: 0,
      totalTokens30d: 0,
      scanPhase: 'scanning',
      wslActive: false,
      wslInstalled: false
    },
    renderedToolIds: new Set(),
    displayedTokens: 0,
    tokenAnimFrame: 0,
    exiting: false
  };

  function t(key, params = {}) {
    return i18n.translate(state.locale, key, params, state.platform);
  }

  function isReducedMotion() {
    if (state.reduceMotion === 'on') return true;
    if (state.reduceMotion === 'off') return false;
    return typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function showOnboardingError(error) {
    if (!els.errorBanner) return;
    const message = error instanceof Error ? error.message : String(error || 'Failed to save settings');
    els.errorBanner.textContent = message;
    els.errorBanner.classList.remove('hidden');
  }

  function clearOnboardingError() {
    if (!els.errorBanner) return;
    els.errorBanner.textContent = '';
    els.errorBanner.classList.add('hidden');
  }

  function formatTokens(value) {
    const num = Math.max(0, Math.round(Number(value) || 0));
    if (typeof compactTokens?.formatCompactTokens === 'function') {
      return compactTokens.formatCompactTokens(num, 'western', state.locale);
    }
    if (num >= 1e9) return `${(num / 1e9).toFixed(1)}B`;
    if (num >= 1e6) return `${(num / 1e6).toFixed(1)}M`;
    if (num >= 1e3) return `${(num / 1e3).toFixed(1)}K`;
    return String(num);
  }

  function applyThemeCss(resolvedAppearance) {
    const effectiveColors = resolvedAppearance?.effectiveColors || resolvedAppearance?.patch?.themeColors || {};
    const entries = themePresets.themeCssVarEntries(effectiveColors);
    const rootStyle = document.documentElement.style;
    for (const { name, value } of entries) {
      if (value == null) rootStyle.removeProperty(name);
      else rootStyle.setProperty(name, value);
    }
    const rawOpacity = resolvedAppearance?.glassOpacity ?? resolvedAppearance?.patch?.glassOpacity;
    const parsedOpacity = rawOpacity == null ? NaN : Number(rawOpacity);
    const defaultOpacity = state.platform === 'linux' ? 68 : 35;
    const stageAlpha = Math.max(0, Math.min(100, Number.isFinite(parsedOpacity) ? parsedOpacity : defaultOpacity)) / 100;
    rootStyle.setProperty('--stage-alpha', stageAlpha.toFixed(2));
    const isLight = resolvedAppearance?.resolvedDark === false;
    const accentHex = resolvedAppearance?.accentHex || (isLight ? '#1f1e1c' : '#ecebe8');
    rootStyle.setProperty('--accent', accentHex);
    rootStyle.setProperty('--accent-rgb', themePresets.hexToRgbTriplet(accentHex));
    rootStyle.setProperty('--accent-ink', themePresets.isLightHex(accentHex) ? '#121212' : '#ffffff');
    els.stage?.setAttribute('data-polarity', isLight ? 'light' : 'dark');
    els.stage?.setAttribute('data-material', state.selection.material || 'frosted');
    updateSwatchDisplayColors(isLight);
  }

  function updateSwatchDisplayColors(isLight) {
    for (const btn of els.accentSwatches?.querySelectorAll('[data-accent-id]') || []) {
      const swatch = state.accentSwatches.find((item) => item.id === btn.dataset.accentId);
      if (swatch) {
        btn.style.setProperty('--swatch-color', isLight ? swatch.lightHex : swatch.hex);
      }
    }
  }

  function updateLanguageUi() {
    const effectiveLocale = i18n.resolveLocale(state.selection.language, navigator.languages || [navigator.language]);
    state.locale = effectiveLocale;
    i18n.applyTranslations(document, effectiveLocale, state.platform);

    if (els.langMoreLabel) {
      els.langMoreLabel.textContent = LOCALE_DISPLAY_LABELS[effectiveLocale] || 'English';
    }
    for (const item of els.langMenuItems) {
      const active = item.dataset.lang === effectiveLocale;
      item.classList.toggle('active', active);
      item.setAttribute('aria-checked', active ? 'true' : 'false');
    }

    syncNotchLabel();
    renderMaterialPickers();
    renderCurrencyMenu();
    renderDiscovery(false);
    updateFooterButtons();
  }

  function closeLangMenu({ restoreFocus = false } = {}) {
    const wasOpen = !els.langMoreMenu?.classList.contains('hidden');
    els.langMoreMenu?.classList.add('hidden');
    els.langMoreButton?.setAttribute('aria-expanded', 'false');
    if (restoreFocus && wasOpen) els.langMoreButton?.focus();
  }

  function closeCurrencyMenu({ restoreFocus = false } = {}) {
    const wasOpen = !els.currencyMenu?.classList.contains('hidden');
    els.currencyMenu?.classList.add('hidden');
    els.currencyButton?.setAttribute('aria-expanded', 'false');
    if (restoreFocus && wasOpen) els.currencyButton?.focus();
  }

  function focusActiveMenuItem(menuEl) {
    if (!menuEl) return;
    const activeItem = menuEl.querySelector('[aria-checked="true"]') || menuEl.querySelector('[role="menuitemradio"]');
    if (activeItem && typeof activeItem.focus === 'function') {
      activeItem.focus();
    }
  }

  function renderCurrencyMenu() {
    const codes = Array.isArray(currencyApi?.CURRENCY_CODES) && currencyApi.CURRENCY_CODES.length > 0
      ? currencyApi.CURRENCY_CODES
      : ['USD'];
    const current = currencyApi?.normalizeCurrency
      ? currencyApi.normalizeCurrency(state.selection.currency)
      : (state.selection.currency || 'USD');
    state.selection.currency = current;

    if (els.currencyButtonLabel) {
      const symbol = currencyApi?.CURRENCY_RATES?.[current]?.symbol?.trim() || '';
      els.currencyButtonLabel.textContent = symbol && symbol !== current ? `${current} · ${symbol}` : current;
    }
    if (!els.currencyMenu) return;

    els.currencyMenu.textContent = '';
    for (const code of codes) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'currency-menu-item';
      item.setAttribute('role', 'menuitemradio');
      const active = code === current;
      item.classList.toggle('active', active);
      item.setAttribute('aria-checked', active ? 'true' : 'false');
      item.dataset.currency = code;

      const label = document.createElement('span');
      label.className = 'currency-menu-item-label';
      label.textContent = t(`settings.currency.${code.toLowerCase()}`);

      const check = document.createElement('span');
      check.className = 'lang-menu-check';
      check.setAttribute('aria-hidden', 'true');
      check.textContent = '✓';

      item.append(label, check);
      item.addEventListener('click', (event) => {
        event.stopPropagation();
        state.selection.currency = code;
        closeCurrencyMenu({ restoreFocus: true });
        renderCurrencyMenu();
      });
      els.currencyMenu.appendChild(item);
    }
  }

  function selectLanguage(lang, { restoreFocus = false } = {}) {
    state.selection.language = lang;
    closeLangMenu({ restoreFocus });
    updateLanguageUi();
    void api.setLanguage(lang);
  }

  function syncWindowRadiusClasses() {
    const isWin = state.platform === 'win32';
    const isMacLegacy = state.platform === 'darwin' && !state.liquidGlassSupported;
    const isLinux = state.platform !== 'darwin' && !isWin;
    const winBuild = isWin ? Number(String(state.osRelease || '').split('.')[2]) : 0;
    const winSquare = isWin && winBuild > 0 && winBuild < 22000 && state.selection.material !== 'solid';
    for (const node of [document.documentElement, document.body]) {
      if (!node) continue;
      node.classList.toggle('is-windows', isWin);
      node.classList.toggle('windows-glass-square', winSquare);
      node.classList.toggle('is-mac-legacy', isMacLegacy);
      node.classList.toggle('is-linux', isLinux);
    }
  }

  function syncPlatformUi() {
    const isMac = state.platform === 'darwin';
    const isWin = state.platform === 'win32';
    const hasEdgeDock = state.edgeDockSupported === true;

    syncWindowRadiusClasses();

    if (els.presenceNotchCard) {
      els.presenceNotchCard.classList.toggle('hidden', !isMac);
    }
    if (els.presenceEdgeDockCard) {
      els.presenceEdgeDockCard.classList.toggle('hidden', !hasEdgeDock);
    }
    if (els.presenceGrid) {
      const visibleCount = 2 + (isMac ? 1 : 0) + (hasEdgeDock ? 1 : 0);
      els.presenceGrid.classList.toggle('is-three-col', visibleCount === 3);
      els.presenceGrid.classList.toggle('is-two-col', visibleCount === 2);
    }
    if (els.svgNotchHardware && els.svgNotchPill) {
      const hardware = state.hasHardwareNotch === true;
      els.svgNotchHardware.classList.toggle('hidden', !hardware);
      els.svgNotchPill.classList.toggle('hidden', hardware);
    }
    if (els.svgTrayMac && els.svgTrayWin) {
      els.svgTrayMac.classList.toggle('hidden', isWin);
      els.svgTrayWin.classList.toggle('hidden', !isWin);
    }
    if (els.toggleStartAtLogin) {
      els.toggleStartAtLogin.disabled = !state.loginItemSupported;
    }
    syncNotchLabel();
  }

  function syncNotchLabel() {
    if (!els.presenceNotchTitle) return;
    els.presenceNotchTitle.dataset.i18n = 'onboarding.presence.notch';
    els.presenceNotchTitle.textContent = t('onboarding.presence.notch');
  }

  function animateTokenTotal(target) {
    const goal = Math.max(0, Math.round(Number(target) || 0));
    if (state.tokenAnimFrame) cancelAnimationFrame(state.tokenAnimFrame);
    const start = state.displayedTokens;
    if (start === goal || isReducedMotion()) {
      state.displayedTokens = goal;
      state.tokenAnimFrame = 0;
      if (els.discoveryTokensValue) els.discoveryTokensValue.textContent = formatTokens(goal);
      return;
    }
    const startTime = performance.now();
    const duration = 520;
    const tick = (now) => {
      const progress = Math.min(1, (now - startTime) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      const current = Math.round(start + (goal - start) * eased);
      state.displayedTokens = current;
      if (els.discoveryTokensValue) els.discoveryTokensValue.textContent = formatTokens(current);
      if (progress < 1) {
        state.tokenAnimFrame = requestAnimationFrame(tick);
      } else {
        state.displayedTokens = goal;
        state.tokenAnimFrame = 0;
      }
    };
    state.tokenAnimFrame = requestAnimationFrame(tick);
  }

  function renderArrivalToolStrip(tools) {
    if (!els.arrivalToolStrip) return;
    const hasDetected = Array.isArray(tools) && tools.length > 0;
    const items = hasDetected ? tools.slice(0, MAX_ARRIVAL_ICONS) : [];
    const overflow = hasDetected ? Math.max(0, tools.length - items.length) : 0;
    const signature = items.map((tool) => tool.clientId).join(',') + `:${overflow}`;
    if (els.arrivalToolStrip.dataset.signature === signature) return;
    els.arrivalToolStrip.dataset.signature = signature;
    els.arrivalToolStrip.textContent = '';
    if (!hasDetected) return;

    items.forEach((tool, idx) => {
      const mark = document.createElement('span');
      mark.className = 'arrival-tool-mark is-lit';
      mark.style.setProperty('--stagger-delay', `${idx * 28}ms`);
      const icon = document.createElement('span');
      icon.className = `row-icon row-icon-${tool.clientId} ink-icon`;
      mark.appendChild(icon);
      els.arrivalToolStrip.appendChild(mark);
    });
    if (overflow > 0) {
      const more = document.createElement('span');
      more.className = 'arrival-tool-more';
      more.style.setProperty('--stagger-delay', `${items.length * 28}ms`);
      more.textContent = `+${overflow}`;
      els.arrivalToolStrip.appendChild(more);
    }
  }

  function renderDiscovery(allowSpring = true) {
    const info = state.discovery || {};
    const tools = Array.isArray(info.tools) ? info.tools : [];
    const scanPhase = info.scanPhase || 'scanning';
    const isComplete = scanPhase === 'complete';

    renderArrivalToolStrip(tools);

    const limitsCount = Number(info.limitsCount) || tools.filter((tool) => tool.hasLimits).length;

    if (els.arrivalScanChip && els.arrivalScanText) {
      const showScanning = tools.length === 0 && !isComplete;
      els.arrivalScanChip.classList.toggle('hidden', !showScanning);
      els.arrivalScanChip.classList.toggle('is-scanning', showScanning);
      if (showScanning) {
        els.arrivalScanText.textContent = t('onboarding.welcome.scanning');
      }
    }

    if (els.discoveryCountValue) els.discoveryCountValue.textContent = String(tools.length);
    if (els.discoveryLimitsChip && els.discoveryLimitsValue) {
      els.discoveryLimitsChip.classList.toggle('hidden', limitsCount <= 0);
      els.discoveryLimitsValue.textContent = String(limitsCount);
    }
    animateTokenTotal(info.totalTokens30d || 0);
    if (els.discoveryLiveBadge) {
      els.discoveryLiveBadge.classList.toggle('is-done', isComplete);
    }
    if (els.discoverySubtitle) {
      if (tools.length > 0 && isComplete) {
        els.discoverySubtitle.textContent = t('onboarding.discovery.completeSubtitle', { count: tools.length });
      } else if (tools.length > 0) {
        els.discoverySubtitle.textContent = t('onboarding.discovery.partialSubtitle', { count: tools.length });
      } else if (isComplete) {
        els.discoverySubtitle.textContent = t('onboarding.discovery.emptySubtitle');
      } else {
        els.discoverySubtitle.textContent = t('onboarding.discovery.scanningSubtitle');
      }
    }

    if (els.discoveryWslBadge && els.discoveryWslText) {
      const showWsl = state.platform === 'win32' && (info.wslActive || state.wslScanEnabled || info.wslInstalled || state.wslInstalled);
      els.discoveryWslBadge.classList.toggle('hidden', !showWsl);
      if (showWsl) {
        els.discoveryWslText.textContent = t(
          info.wslActive || state.wslScanEnabled
            ? 'onboarding.discovery.wslEnabled'
            : 'onboarding.discovery.wslDetected'
        );
      }
    }

    if (tools.length === 0) {
      els.discoveryGrid?.classList.add('hidden');
      els.discoveryScanningView?.classList.toggle('hidden', isComplete);
      els.discoveryEmptyView?.classList.toggle('hidden', !isComplete);
      return;
    }

    els.discoveryScanningView?.classList.add('hidden');
    els.discoveryEmptyView?.classList.add('hidden');
    els.discoveryGrid?.classList.remove('hidden');

    if (!els.discoveryGrid) return;
    const hasOverflow = tools.length > MAX_VISIBLE_BENTO_CARDS;
    const visibleTools = hasOverflow ? tools.slice(0, MAX_VISIBLE_BENTO_CARDS - 1) : tools;
    const overflowTools = hasOverflow ? tools.slice(MAX_VISIBLE_BENTO_CARDS - 1) : [];
    const totalTokens = Math.max(1, Number(info.totalTokens30d) || 0);

    els.discoveryGrid.classList.toggle('is-two-col', tools.length <= 4);
    els.discoveryGrid.textContent = '';
    let newIndex = 0;

    for (const tool of visibleTools) {
      const card = document.createElement('div');
      card.className = 'tool-bento-card';
      card.setAttribute('role', 'listitem');
      const isNew = allowSpring && !state.renderedToolIds.has(tool.clientId);
      if (isNew) {
        card.classList.add('is-new');
        card.style.setProperty('--stagger-delay', `${newIndex * 28}ms`);
        newIndex += 1;
        state.renderedToolIds.add(tool.clientId);
      }

      const head = document.createElement('div');
      head.className = 'tool-bento-head';

      const idWrap = document.createElement('div');
      idWrap.className = 'tool-bento-id';

      const icon = document.createElement('span');
      icon.className = `row-icon row-icon-${tool.clientId} ink-icon`;
      icon.setAttribute('aria-hidden', 'true');
      idWrap.appendChild(icon);

      const nameEl = document.createElement('span');
      nameEl.className = 'tool-name';
      nameEl.textContent = tool.displayName;
      idWrap.appendChild(nameEl);
      head.appendChild(idWrap);

      const tokensEl = document.createElement('span');
      tokensEl.className = 'tool-tokens tabular-nums';
      tokensEl.textContent = tool.tokens > 0
        ? formatTokens(tool.tokens)
        : (tool.hasBalance ? t('onboarding.discovery.balanceTag') : t('onboarding.discovery.quotaTag'));
      head.appendChild(tokensEl);
      card.appendChild(head);

      const sub = document.createElement('div');
      sub.className = 'tool-bento-sub';

      if (tool.hasLimits && typeof tool.remainingPercent === 'number') {
        const meterTrack = document.createElement('div');
        meterTrack.className = 'tool-meter-track';
        meterTrack.setAttribute('aria-hidden', 'true');
        const meterFill = document.createElement('span');
        meterFill.className = 'tool-meter-fill';
        meterFill.style.setProperty('--meter-pct', `${Math.max(0, Math.min(100, tool.remainingPercent))}%`);
        meterTrack.appendChild(meterFill);
        sub.appendChild(meterTrack);

        const pctEl = document.createElement('span');
        pctEl.className = 'tool-quota-pct tabular-nums';
        pctEl.textContent = tool.accountsCount > 1
          ? `${t('onboarding.discovery.accountsTag', { count: tool.accountsCount })} · ${tool.remainingPercent}%`
          : `${tool.remainingPercent}%`;
        sub.appendChild(pctEl);
      } else {
        const label = document.createElement('span');
        label.className = 'tool-sub-label';
        if (tool.hasBalance) {
          label.textContent = t('onboarding.discovery.balanceTag');
        } else if (tool.accountsCount > 1) {
          label.textContent = t('onboarding.discovery.accountsTag', { count: tool.accountsCount });
        } else if (tool.hasLimits) {
          label.textContent = t('onboarding.discovery.quotaTag');
        } else {
          label.textContent = t('onboarding.discovery.tokensUnit');
        }
        sub.appendChild(label);

        if (tool.tokens > 0 && totalTokens > 0) {
          const share = Math.max(0, Math.min(100, (tool.tokens / totalTokens) * 100));
          const shareEl = document.createElement('span');
          shareEl.className = 'tool-quota-pct tabular-nums';
          shareEl.textContent = share >= 1 ? `${Math.round(share)}%` : (share >= 0.1 ? `${share.toFixed(1)}%` : '<0.1%');
          sub.appendChild(shareEl);
        }
      }

      card.appendChild(sub);
      els.discoveryGrid.appendChild(card);
    }

    if (overflowTools.length > 0) {
      const moreCard = document.createElement('div');
      moreCard.className = 'tool-bento-card tool-bento-more';
      moreCard.setAttribute('role', 'listitem');

      const iconsRow = document.createElement('div');
      iconsRow.className = 'tool-more-icons';
      iconsRow.setAttribute('aria-hidden', 'true');
      for (const extra of overflowTools.slice(0, 4)) {
        const icon = document.createElement('span');
        icon.className = `row-icon row-icon-${extra.clientId} ink-icon`;
        iconsRow.appendChild(icon);
      }
      moreCard.appendChild(iconsRow);

      const labelEl = document.createElement('span');
      labelEl.className = 'tool-more-text tabular-nums';
      labelEl.textContent = `+${overflowTools.length} ${t('onboarding.discovery.moreTools')}`;
      moreCard.appendChild(labelEl);

      els.discoveryGrid.appendChild(moreCard);
    }
  }

  function syncPresenceCards() {
    for (const card of els.presenceCards) {
      const key = card.dataset.presence;
      if (!key) continue;
      const active = Boolean(state.selection.presence[key]);
      card.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  function togglePresence(key) {
    if (key === 'edgeDock' && !state.edgeDockSupported) return;
    if (key === 'notch' && state.platform !== 'darwin') return;
    const next = { ...state.selection.presence, [key]: !state.selection.presence[key] };
    // Hiding the main window maps to tray-only mode, which requires the menu bar / tray icon.
    if (!next.mainWidget && !next.tray) {
      if (key === 'mainWidget') next.tray = true;
      else if (key === 'tray') next.mainWidget = true;
      else next.mainWidget = true;
    }
    state.selection.presence = next;
    syncPresenceCards();
    void api.previewPresence(next);
  }

  function renderMaterialPickers() {
    if (!els.materialPickerGrid) return;
    els.materialPickerGrid.textContent = '';
    els.materialPickerGrid.classList.toggle('is-two-col', state.materials.length <= 2);

    for (const material of state.materials) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mini-thumb-option';
      btn.dataset.materialOption = material;
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', state.selection.material === material ? 'true' : 'false');

      const art = document.createElement('span');
      art.className = `mini-thumb-art mini-mat-${material}`;
      art.setAttribute('aria-hidden', 'true');

      const label = document.createElement('span');
      label.className = 'mini-thumb-label';
      label.textContent = t(MATERIAL_LABEL_KEYS[material] || 'onboarding.look.materialFrosted');

      btn.appendChild(art);
      btn.appendChild(label);
      btn.addEventListener('click', () => {
        if (state.selection.material === material) return;
        state.selection.material = material;
        state.appearanceTouched = true;
        state.materialTouched = true;
        syncWindowRadiusClasses();
        syncLookControls();
        void previewCurrentAppearance();
      });
      els.materialPickerGrid.appendChild(btn);
    }
  }

  function renderAccentSwatches() {
    if (!els.accentSwatches) return;
    els.accentSwatches.textContent = '';
    const isLight = els.stage?.getAttribute('data-polarity') === 'light';
    for (const swatch of state.accentSwatches) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'accent-orb';
      btn.dataset.accentId = swatch.id;
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-label', swatch.id);
      btn.setAttribute('aria-checked', state.selection.accentId === swatch.id ? 'true' : 'false');
      btn.style.setProperty('--swatch-color', isLight ? swatch.lightHex : swatch.hex);
      btn.addEventListener('click', () => {
        state.selection.accentId = swatch.id;
        state.appearanceTouched = true;
        syncLookControls();
        void previewCurrentAppearance();
      });
      els.accentSwatches.appendChild(btn);
    }
  }

  function syncLookControls() {
    for (const btn of els.materialPickerGrid?.querySelectorAll('[data-material-option]') || []) {
      btn.setAttribute('aria-checked', btn.dataset.materialOption === state.selection.material ? 'true' : 'false');
    }
    for (const btn of els.appearanceOptions) {
      btn.setAttribute('aria-checked', btn.dataset.appearance === state.selection.appearance ? 'true' : 'false');
    }
    for (const btn of els.accentSwatches?.querySelectorAll('[data-accent-id]') || []) {
      btn.setAttribute('aria-checked', btn.dataset.accentId === state.selection.accentId ? 'true' : 'false');
    }
    for (const btn of els.collectionModeOptions) {
      btn.setAttribute('aria-checked', btn.dataset.collectionMode === state.selection.collectionMode ? 'true' : 'false');
    }
    els.toggleStartAtLogin?.setAttribute('aria-checked', state.selection.startAtLogin ? 'true' : 'false');
  }

  async function previewCurrentAppearance() {
    const resolved = await api.previewAppearance({
      material: state.selection.material,
      appearance: state.selection.appearance,
      accentId: state.selection.accentId,
      materialTouched: state.materialTouched
    });
    if (resolved) applyThemeCss(resolved);
  }

  function updateFooterButtons() {
    if (els.backButton) {
      els.backButton.classList.toggle('hidden', state.step === 0);
    }
    if (els.skipButton) {
      els.skipButton.classList.toggle('hidden', state.step === 3 && state.mode !== 'replay');
    }
    if (els.primaryButtonLabel) {
      const key = state.step === 0
        ? 'onboarding.action.start'
        : state.step === 3
          ? 'onboarding.action.enter'
          : 'onboarding.action.continue';
      els.primaryButtonLabel.dataset.i18n = key;
      els.primaryButtonLabel.textContent = t(key);
    }
    for (const dot of els.stepDots) {
      const idx = Number(dot.dataset.gotoStep);
      const isActive = idx === state.step;
      dot.classList.toggle('active', isActive);
      if (isActive) dot.setAttribute('aria-current', 'step');
      else dot.removeAttribute('aria-current');
    }
  }

  function goToStep(nextStep) {
    const clamped = Math.max(0, Math.min(3, Number(nextStep) || 0));
    if (clamped === state.step) return;
    closeLangMenu();
    closeCurrencyMenu();
    state.step = clamped;
    els.stage?.setAttribute('data-step', String(clamped));

    for (const panel of els.stepPanels) {
      const idx = Number(panel.dataset.stepPanel);
      const isCurrent = idx === clamped;
      panel.classList.toggle('hidden', !isCurrent);
      panel.classList.toggle('active', isCurrent);
      panel.classList.remove('is-entering');
      if (isCurrent) {
        void panel.offsetWidth;
        panel.classList.add('is-entering');
      }
    }

    if (clamped === 1) {
      renderDiscovery(true);
    }
    updateFooterButtons();
  }

  async function finishWithMagicExit() {
    if (state.exiting) return;
    clearOnboardingError();
    state.exiting = true;
    const reduced = isReducedMotion();
    if (!reduced) {
      els.stage?.classList.add('is-magic-exiting');
      await new Promise((resolve) => setTimeout(resolve, 240));
    }
    try {
      await api.complete({
        ...state.selection,
        appearanceTouched: state.appearanceTouched,
        materialTouched: state.materialTouched,
        presence: { ...state.selection.presence }
      });
    } catch (error) {
      state.exiting = false;
      els.stage?.classList.remove('is-magic-exiting');
      showOnboardingError(error);
    }
  }

  async function skipOnboarding() {
    if (state.exiting) return;
    clearOnboardingError();
    state.exiting = true;
    const reduced = isReducedMotion();
    if (!reduced) {
      els.stage?.classList.add('is-magic-exiting');
      await new Promise((resolve) => setTimeout(resolve, 180));
    }
    try {
      await api.skip({ language: state.selection.language });
    } catch (error) {
      state.exiting = false;
      els.stage?.classList.remove('is-magic-exiting');
      showOnboardingError(error);
    }
  }

  els.skipButton?.addEventListener('click', () => { void skipOnboarding(); });
  els.backButton?.addEventListener('click', () => goToStep(state.step - 1));
  els.primaryButton?.addEventListener('click', () => {
    if (state.step < 3) goToStep(state.step + 1);
    else void finishWithMagicExit();
  });

  for (const dot of els.stepDots) {
    dot.addEventListener('click', () => goToStep(Number(dot.dataset.gotoStep)));
  }

  els.langMoreButton?.addEventListener('click', (event) => {
    event.stopPropagation();
    closeCurrencyMenu();
    const willOpen = els.langMoreMenu?.classList.contains('hidden');
    els.langMoreMenu?.classList.toggle('hidden', !willOpen);
    els.langMoreButton?.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    if (willOpen) focusActiveMenuItem(els.langMoreMenu);
  });

  els.currencyButton?.addEventListener('click', (event) => {
    event.stopPropagation();
    closeLangMenu();
    const willOpen = els.currencyMenu?.classList.contains('hidden');
    els.currencyMenu?.classList.toggle('hidden', !willOpen);
    els.currencyButton?.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    if (willOpen) focusActiveMenuItem(els.currencyMenu);
  });

  for (const item of els.langMenuItems) {
    item.addEventListener('click', (event) => {
      event.stopPropagation();
      if (item.dataset.lang) selectLanguage(item.dataset.lang, { restoreFocus: true });
    });
  }

  document.addEventListener('click', (event) => {
    if (!els.langMoreMenu?.classList.contains('hidden')
      && !els.langMoreMenu.contains(event.target)
      && !els.langMoreButton?.contains(event.target)) {
      closeLangMenu();
    }
    if (!els.currencyMenu?.classList.contains('hidden')
      && !els.currencyMenu.contains(event.target)
      && !els.currencyButton?.contains(event.target)) {
      closeCurrencyMenu();
    }
  });

  for (const card of els.presenceCards) {
    card.addEventListener('click', () => {
      if (card.dataset.presence) togglePresence(card.dataset.presence);
    });
  }

  for (const btn of els.appearanceOptions) {
    btn.addEventListener('click', () => {
      const next = btn.dataset.appearance;
      if (!next || state.selection.appearance === next) return;
      state.selection.appearance = next;
      state.appearanceTouched = true;
      syncLookControls();
      void previewCurrentAppearance();
    });
  }

  for (const btn of els.collectionModeOptions) {
    btn.addEventListener('click', () => {
      const next = btn.dataset.collectionMode;
      if (next !== 'live' && next !== 'smart') return;
      state.selection.collectionMode = next;
      syncLookControls();
    });
  }

  els.toggleStartAtLogin?.addEventListener('click', () => {
    if (els.toggleStartAtLogin.disabled) return;
    state.selection.startAtLogin = !state.selection.startAtLogin;
    syncLookControls();
  });

  document.addEventListener('pointerdown', () => {
    document.documentElement.classList.remove('using-keyboard');
  }, true);

  function activeOpenMenu() {
    if (!els.currencyMenu?.classList.contains('hidden')) {
      return { menu: els.currencyMenu, close: () => closeCurrencyMenu({ restoreFocus: true }) };
    }
    if (!els.langMoreMenu?.classList.contains('hidden')) {
      return { menu: els.langMoreMenu, close: () => closeLangMenu({ restoreFocus: true }) };
    }
    return null;
  }

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Tab' || event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      document.documentElement.classList.add('using-keyboard');
    }
    if (state.exiting) return;

    const openMenu = activeOpenMenu();
    if (openMenu) {
      const items = Array.from(openMenu.menu.querySelectorAll('[role="menuitemradio"]'));
      if (event.key === 'Escape') {
        event.preventDefault();
        openMenu.close();
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        if (items.length === 0) return;
        const currentIndex = items.indexOf(document.activeElement);
        let nextIndex = 0;
        if (event.key === 'ArrowDown') nextIndex = currentIndex >= 0 ? (currentIndex + 1) % items.length : 0;
        else if (event.key === 'ArrowUp') nextIndex = currentIndex >= 0 ? (currentIndex - 1 + items.length) % items.length : items.length - 1;
        else if (event.key === 'Home') nextIndex = 0;
        else if (event.key === 'End') nextIndex = items.length - 1;
        items[nextIndex]?.focus();
        return;
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        return;
      }
      if (event.key === 'Enter' || event.key === ' ') {
        if (items.includes(document.activeElement)) {
          event.preventDefault();
          document.activeElement.click();
        }
        return;
      }
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      void skipOnboarding();
      return;
    }
    if (event.key === 'ArrowRight') {
      if (state.step < 3) {
        event.preventDefault();
        goToStep(state.step + 1);
      }
      return;
    }
    if (event.key === 'ArrowLeft') {
      if (state.step > 0) {
        event.preventDefault();
        goToStep(state.step - 1);
      }
      return;
    }
    if (event.key === 'Enter') {
      const activeTag = document.activeElement?.tagName;
      if (activeTag === 'BUTTON' && document.activeElement !== els.primaryButton) {
        return;
      }
      event.preventDefault();
      if (state.step < 3) goToStep(state.step + 1);
      else void finishWithMagicExit();
    }
  });

  async function boot() {
    const initial = await api.getInitialState();
    if (!initial) {
      api.signalReady();
      return;
    }

    state.mode = initial.mode || 'first-launch';
    state.platform = initial.platform || 'darwin';
    state.osRelease = typeof initial.osRelease === 'string' ? initial.osRelease : '';
    state.liquidGlassSupported = initial.liquidGlassSupported === true;
    state.hasHardwareNotch = initial.hasHardwareNotch === true;
    state.edgeDockSupported = initial.edgeDockSupported !== undefined
      ? initial.edgeDockSupported === true
      : (state.platform === 'darwin' || state.platform === 'win32');
    state.loginItemSupported = initial.loginItemSupported === true;
    state.wslInstalled = initial.wslInstalled === true;
    state.wslScanEnabled = initial.wslScanEnabled === true;
    state.systemDark = initial.systemDark !== false;
    state.reduceMotion = initial.reduceMotion || 'system';
    state.appearanceTouched = false;
    state.materialTouched = false;
    state.materials = Array.isArray(initial.materials) && initial.materials.length > 0
      ? initial.materials
      : ['frosted', 'solid'];
    state.accentSwatches = Array.isArray(initial.accentSwatches) ? initial.accentSwatches : [];
    state.selection = {
      ...state.selection,
      ...(initial.selection || {}),
      presence: {
        ...state.selection.presence,
        ...(initial.selection?.presence || {})
      }
    };
    if (initial.discovery) {
      state.discovery = { ...state.discovery, ...initial.discovery };
    }

    if (initial.reduceMotion) {
      document.documentElement.setAttribute('data-reduce-motion', initial.reduceMotion);
    }

    if (glassRendering && initial.nativeMaterial) {
      glassRendering.applyNativeMaterialClasses(initial.nativeMaterial);
    }
    renderAccentSwatches();
    applyThemeCss(initial.resolvedAppearance);
    syncPlatformUi();
    renderMaterialPickers();
    syncPresenceCards();
    syncLookControls();
    updateLanguageUi();
    renderDiscovery(false);

    api.onNativeMaterialState((materialState) => {
      if (glassRendering) glassRendering.applyNativeMaterialClasses(materialState);
    });

    api.onSystemThemeChange(({ dark }) => {
      state.systemDark = dark !== false;
      if (state.selection.appearance === 'system') {
        void previewCurrentAppearance();
      }
    });

    api.onScanProgress((discovery) => {
      if (!discovery) return;
      state.discovery = { ...state.discovery, ...discovery };
      renderDiscovery(state.step === 1);
    });

    const latest = await api.startScan();
    if (latest) {
      state.discovery = { ...state.discovery, ...latest };
      renderDiscovery(false);
    }

    requestAnimationFrame(() => requestAnimationFrame(() => {
      api.signalReady();
    }));
  }

  void boot();
})();
