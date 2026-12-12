// Token Monitor plugin: install a downloaded update while the app is idle.
//
// The host disables both autoDownload-side installation (autoInstallOnAppQuit
// false) and offers only a manual "restart to update" action, so a downloaded
// package waits for a click that a tray user never makes. This plugin calls the
// renderer's existing update bridge on a policy timer instead: it re-checks the
// host state, waits for the configured condition, warns, and then lets the host
// run its own quitAndInstall(true, true) — silent install, automatic relaunch.
//
// No Node access: everything goes through the preload bridge and ctx.

const TICK_MS = 15000;
const INSTALL_WATCHDOG_MS = 90000;
const MANUAL_COUNTDOWN_MS = 5000;
const COOLDOWN_AFTER_ERROR_MS = 30 * 60000;
const COOLDOWN_AFTER_SILENT_FAILURE_MS = 60 * 60000;
const SESSION_RECENT_MS = 30 * 60000;
const SNOOZE_MS = 60 * 60000;
const STORE_SNOOZE = 'tmai.snoozeUntil';
const STORE_INSTALL = 'tmai.lastInstallAt';

const DEFAULTS = Object.freeze({
  enabled: true,
  trigger: 'idle',
  idleMinutes: 10,
  windowStart: 3,
  windowEnd: 6,
  countdownSeconds: 60,
  notify: true,
  skipWhileRunning: false
});

const STRINGS = {
  en: {
    title: 'Auto install updates',
    current: current => `Current ${current}`,
    off: 'Automatic install is off. Turn it on in the plugin settings.',
    upToDate: latest => `Up to date (${latest}).`,
    notDownloaded: latest => `${latest} is available. Waiting for the host to download it.`,
    busy: 'The host is downloading or already installing.',
    retryBlocked: 'This install attempt is spent. Restart the app to try again.',
    installing: 'Restarting to install…',
    snoozed: at => `Snoozed until ${at}.`,
    cooldown: at => `Next attempt after ${at}.`,
    sessionRunning: count => `${count} session${count === 1 ? '' : 's'} running. Waiting.`,
    active: minutes => `Installs after ${minutes} min without input.`,
    outsideWindow: (start, end) => `Installs between ${start}:00 and ${end}:00.`,
    readyIdle: (version, minutes) => `${version} downloaded. Installs after ${minutes} min idle.`,
    readyWindow: (version, start, end) => `${version} downloaded. Installs inside ${start}:00–${end}:00.`,
    readyImmediate: version => `${version} downloaded. Installing shortly.`,
    countdown: seconds => `Restarting in ${seconds}s — click to cancel.`,
    installNow: 'Install now',
    snooze: 'Snooze 1 h',
    cancel: 'Cancel restart',
    noBridge: 'This window cannot install updates. Open the main window.',
    noState: 'Update state unavailable.',
    waitingHost: 'Waiting for the host updater.',
    lastInstall: when => `Last install triggered ${when}.`,
    seconds: n => `${n}s`,
    minutes: n => `${n} min`,
    justNow: 'just now'
  },
  'zh-cn': {
    title: '自动安装更新',
    current: current => `当前 ${current}`,
    off: '自动安装已关闭，可在插件设置里打开。',
    upToDate: latest => `已是最新（${latest}）。`,
    notDownloaded: latest => `${latest} 可更新，等待宿主下载完成。`,
    busy: '宿主正在下载或安装。',
    retryBlocked: '本次安装机会已用尽，重启应用后可再试。',
    installing: '正在重启安装…',
    snoozed: at => `已推迟到 ${at}。`,
    cooldown: at => `下次尝试 ${at} 之后。`,
    sessionRunning: count => `有 ${count} 个会话在跑，暂缓安装。`,
    active: minutes => `应用无输入 ${minutes} 分钟后安装。`,
    outsideWindow: (start, end) => `仅在 ${start}:00–${end}:00 之间安装。`,
    readyIdle: (version, minutes) => `${version} 已下载，闲置 ${minutes} 分钟后安装。`,
    readyWindow: (version, start, end) => `${version} 已下载，将在 ${start}:00–${end}:00 内安装。`,
    readyImmediate: version => `${version} 已下载，即将安装。`,
    countdown: seconds => `${seconds} 秒后重启安装，点击可取消。`,
    installNow: '立即安装',
    snooze: '推迟 1 小时',
    cancel: '取消重启',
    noBridge: '此窗口不能安装更新，请在主窗口使用。',
    noState: '读不到更新状态。',
    waitingHost: '等待宿主更新器。',
    lastInstall: when => `上次安装触发于 ${when}。`,
    seconds: n => `${n} 秒`,
    minutes: n => `${n} 分钟`,
    justNow: '刚刚'
  },
  'zh-tw': {
    title: '自動安裝更新',
    current: current => `目前 ${current}`,
    off: '自動安裝已關閉，可在外掛設定裡打開。',
    upToDate: latest => `已是最新（${latest}）。`,
    notDownloaded: latest => `${latest} 可更新，等待宿主下載完成。`,
    busy: '宿主正在下載或安裝。',
    retryBlocked: '本次安裝機會已用完，重啟應用後可再試。',
    installing: '正在重啟安裝…',
    snoozed: at => `已延後到 ${at}。`,
    cooldown: at => `下次嘗試 ${at} 之後。`,
    sessionRunning: count => `有 ${count} 個工作階段在跑，暫緩安裝。`,
    active: minutes => `應用無輸入 ${minutes} 分鐘後安裝。`,
    outsideWindow: (start, end) => `僅在 ${start}:00–${end}:00 之間安裝。`,
    readyIdle: (version, minutes) => `${version} 已下載，閒置 ${minutes} 分鐘後安裝。`,
    readyWindow: (version, start, end) => `${version} 已下載，將於 ${start}:00–${end}:00 內安裝。`,
    readyImmediate: version => `${version} 已下載，即將安裝。`,
    countdown: seconds => `${seconds} 秒後重啟安裝，點擊可取消。`,
    installNow: '立即安裝',
    snooze: '延後 1 小時',
    cancel: '取消重啟',
    noBridge: '此視窗不能安裝更新，請在主視窗使用。',
    noState: '讀不到更新狀態。',
    waitingHost: '等待宿主更新器。',
    lastInstall: when => `上次安裝觸發於 ${when}。`,
    seconds: n => `${n} 秒`,
    minutes: n => `${n} 分鐘`,
    justNow: '剛剛'
  }
};

// Module-scope: one scheduler per renderer, independent of which views are mounted.
const state = {
  ctx: null,
  bridge: null,
  timer: null,
  disposed: false,
  busy: false,
  lastInputAt: Date.now(),
  settings: { ...DEFAULTS },
  settingsRevision: null,
  settingsError: null,
  update: null,
  updateError: null,
  sessionsRunning: 0,
  sessionError: null,
  decision: null,
  countdownUntil: 0,
  forced: false,
  installingAt: 0,
  cooldownUntil: 0,
  snoozeUntil: 0,
  notifiedVersion: null,
  lastInstallAt: 0,
  log: [],
  views: new Set(),
  listeners: []
};

function locale() {
  const raw = String(document.documentElement.getAttribute('lang') || navigator.language || 'en').toLowerCase();
  if (raw.startsWith('zh')) return raw.includes('tw') || raw.includes('hk') || raw.includes('hant') ? 'zh-tw' : 'zh-cn';
  return 'en';
}

function t() {
  return STRINGS[locale()] || STRINGS.en;
}

function readStore(key) {
  try {
    const value = Number(window.localStorage.getItem(key));
    return Number.isFinite(value) ? value : 0;
  } catch (_) {
    return 0;
  }
}

function writeStore(key, value) {
  try {
    if (value) window.localStorage.setItem(key, String(value));
    else window.localStorage.removeItem(key);
  } catch (_) {
    /* storage disabled: timing still works for this session */
  }
}

function pushLog(kind, text) {
  state.log.unshift({ at: Date.now(), kind, text: String(text).slice(0, 240) });
  if (state.log.length > 6) state.log.length = 6;
}

function noteInput() {
  state.lastInputAt = Date.now();
  if (state.countdownUntil) {
    // Coming back during the countdown cancels it; the policy re-accumulates.
    state.countdownUntil = 0;
    state.forced = false;
    pushLog('info', 'countdown cancelled by input');
  }
}

function attachInputListeners() {
  const options = { passive: true, capture: true };
  const move = () => { state.lastInputAt = Date.now(); };
  const handler = () => noteInput();
  const targets = [
    ['pointerdown', handler],
    ['keydown', handler],
    ['wheel', handler],
    ['pointermove', move],
    ['focus', move]
  ];
  for (const [type, fn] of targets) {
    window.addEventListener(type, fn, options);
    state.listeners.push(() => window.removeEventListener(type, fn, options));
  }
}

function detachInputListeners() {
  for (const off of state.listeners.splice(0)) {
    try { off(); } catch (_) { /* ignore */ }
  }
}

function nowClock(at) {
  const when = new Date(at);
  const hh = String(when.getHours()).padStart(2, '0');
  const mm = String(when.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function insideWindow(start, end, at = new Date()) {
  const hour = at.getHours();
  const a = Number(start);
  const b = Number(end);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) return true;
  return a < b ? hour >= a && hour < b : hour >= a || hour < b;
}

async function refreshSettings() {
  if (!state.ctx) return;
  try {
    const snapshot = await state.ctx.host.call('settings.get');
    state.settingsError = null;
    state.settingsRevision = snapshot?.revision ?? null;
    const values = snapshot?.values || {};
    const merged = { ...DEFAULTS };
    for (const key of Object.keys(DEFAULTS)) {
      const value = values[key];
      if (value !== null && value !== undefined) merged[key] = value;
    }
    state.settings = merged;
  } catch (error) {
    state.settingsError = String(error?.message || error);
  }
}

async function refreshUpdate() {
  const bridge = state.bridge;
  if (!bridge?.getAppUpdateState) {
    state.update = null;
    state.updateError = null;
    return;
  }
  try {
    state.update = await bridge.getAppUpdateState();
    state.updateError = null;
  } catch (error) {
    state.update = null;
    state.updateError = String(error?.message || error);
  }
}

function sessionLooksRunning(row) {
  if (!row) return false;
  if (row.liveActivity === true) return true;
  if (row.turnEnded !== false) return false;
  const stamp = row.updatedAt ?? row.lastUsedAt ?? row.endedAt ?? null;
  const parsed = typeof stamp === 'number' ? stamp : Date.parse(String(stamp || ''));
  return Number.isFinite(parsed) && Date.now() - parsed <= SESSION_RECENT_MS;
}

async function refreshSessions() {
  if (!state.ctx) return;
  try {
    const result = await state.ctx.data.query({
      resource: 'sessions',
      period: 'today',
      page: { limit: 100 },
      sort: { field: 'updatedAt', direction: 'desc' }
    });
    if (result?.availability !== 'available' || !Array.isArray(result.rows)) {
      state.sessionsRunning = 0;
      state.sessionError = result?.availability || 'unavailable';
      return;
    }
    state.sessionError = null;
    state.sessionsRunning = result.rows.filter(sessionLooksRunning).length;
  } catch (error) {
    state.sessionsRunning = 0;
    state.sessionError = String(error?.message || error);
  }
}

function decide() {
  const values = state.settings;
  const update = state.update;
  const bridge = state.bridge;
  const now = Date.now();

  if (!bridge?.installAppUpdate) return { kind: 'blocked', key: 'noBridge' };
  if (values.enabled !== true) return { kind: 'off', key: 'off' };
  if (state.installingAt) return { kind: 'wait', key: 'installing' };
  if (!update) return { kind: 'wait', key: state.updateError ? 'noState' : 'waitingHost' };
  if (update.installRetryBlocked) return { kind: 'blocked', key: 'retryBlocked' };
  if (update.installBusy || update.installStarting || update.installPhase === 'downloading') return { kind: 'wait', key: 'busy' };
  if (now < state.snoozeUntil) return { kind: 'wait', key: 'snoozed', at: state.snoozeUntil };
  if (now < state.cooldownUntil) return { kind: 'wait', key: 'cooldown', at: state.cooldownUntil };

  if (!update.downloaded) {
    if (update.hasUpdate && update.latest?.version) return { kind: 'wait', key: 'notDownloaded', latest: `v${update.latest.version}` };
    return { kind: 'wait', key: 'upToDate', latest: `v${update.currentVersion || update.latest?.version || '—'}` };
  }

  const version = `v${update.installVersion || update.latest?.version || '—'}`;
  if (values.skipWhileRunning === true && state.sessionsRunning > 0) {
    return { kind: 'wait', key: 'sessionRunning', count: state.sessionsRunning };
  }

  if (state.forced) return { kind: 'ready', key: 'readyImmediate', version };

  const trigger = values.trigger;
  if (trigger === 'schedule') {
    if (!insideWindow(values.windowStart, values.windowEnd)) {
      return { kind: 'wait', key: 'outsideWindow', start: values.windowStart, end: values.windowEnd };
    }
    return { kind: 'ready', key: 'readyWindow', version, start: values.windowStart, end: values.windowEnd };
  }
  if (trigger === 'immediate') return { kind: 'ready', key: 'readyImmediate', version };

  const idleMs = Math.max(1, Number(values.idleMinutes) || 1) * 60000;
  const idleFor = now - state.lastInputAt;
  if (idleFor < idleMs) {
    const waitMinutes = Math.max(1, Math.ceil((idleMs - idleFor) / 60000));
    return { kind: 'wait', key: 'active', minutes: waitMinutes, version, total: values.idleMinutes };
  }
  return { kind: 'ready', key: 'readyIdle', version, minutes: values.idleMinutes };
}

async function notifyOnce(version) {
  if (state.settings.notify !== true) return;
  if (!version || state.notifiedVersion === version) return;
  state.notifiedVersion = version;
  try {
    await state.ctx.host.call('notify', {
      title: t().title,
      body: locale() === 'en'
        ? `Token Monitor will restart to install ${version}.`
        : `Token Monitor 将在倒计时结束后重启，安装 ${version}。`
    });
  } catch (_) {
    /* notifications can be refused by the OS; the countdown still runs */
  }
}

async function installNow() {
  const bridge = state.bridge;
  if (!bridge?.installAppUpdate) return;
  if (state.installingAt) return;
  state.installingAt = Date.now();
  state.countdownUntil = 0;
  state.forced = false;
  pushLog('install', `install ${state.update?.installVersion || state.update?.latest?.version || ''}`.trim());
  renderAll();
  try {
    await bridge.installAppUpdate();
  } catch (error) {
    state.installingAt = 0;
    state.cooldownUntil = Date.now() + COOLDOWN_AFTER_ERROR_MS;
    pushLog('error', String(error?.message || error));
    renderAll();
  }
}

async function advance() {
  const decision = state.decision;
  const values = state.settings;
  const now = Date.now();

  if (state.installingAt) {
    if (now - state.installingAt > INSTALL_WATCHDOG_MS && decision?.key === 'installing') {
      // The host accepted the request but the process never went down: treat it
      // as a failed attempt and stop retrying for a while instead of looping.
      state.installingAt = 0;
      state.cooldownUntil = now + COOLDOWN_AFTER_SILENT_FAILURE_MS;
      pushLog('error', 'install did not restart the app');
    }
    return;
  }

  if (!decision || decision.kind !== 'ready') {
    state.countdownUntil = 0;
    return;
  }

  const seconds = Math.max(0, Math.min(600, Number(values.countdownSeconds) || 0));
  if (seconds === 0) {
    await installNow();
    return;
  }
  if (!state.countdownUntil) {
    state.countdownUntil = now + seconds * 1000;
    await notifyOnce(decision.version);
    pushLog('info', `countdown ${seconds}s for ${decision.version || ''}`.trim());
    return;
  }
  if (now >= state.countdownUntil) await installNow();
}

async function tick() {
  if (state.disposed || state.busy) return;
  state.busy = true;
  try {
    await refreshSettings();
    await refreshUpdate();
    if (state.settings.skipWhileRunning === true) await refreshSessions();
    else state.sessionsRunning = 0;
    state.decision = decide();
    await advance();
    if (state.decision && state.update) state.decision = decide();
  } catch (error) {
    state.settingsError = String(error?.message || error);
  } finally {
    state.busy = false;
    renderAll();
  }
}

function countdownSecondsLeft() {
  if (!state.countdownUntil) return 0;
  return Math.max(0, Math.ceil((state.countdownUntil - Date.now()) / 1000));
}

function describe(decision) {
  const s = t();
  const values = state.settings;
  if (!decision) return s.waitingHost;
  switch (decision.key) {
    case 'off': return s.off;
    case 'noBridge': return s.noBridge;
    case 'noState': return s.noState;
    case 'waitingHost': return s.waitingHost;
    case 'upToDate': return s.upToDate(decision.latest);
    case 'notDownloaded': return s.notDownloaded(decision.latest);
    case 'busy': return s.busy;
    case 'retryBlocked': return s.retryBlocked;
    case 'installing': return s.installing;
    case 'snoozed': return s.snoozed(nowClock(decision.at));
    case 'cooldown': return s.cooldown(nowClock(decision.at));
    case 'sessionRunning': return s.sessionRunning(decision.count);
    case 'active': return s.active(decision.minutes);
    case 'outsideWindow': return s.outsideWindow(decision.start, decision.end);
    case 'readyIdle': return s.readyIdle(decision.version, decision.minutes);
    case 'readyWindow': return s.readyWindow(decision.version, decision.start, decision.end);
    case 'readyImmediate': return s.readyImmediate(decision.version);
    default: return values.enabled ? s.waitingHost : s.off;
  }
}

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function createView(container) {
  const root = make('div', 'tmai');
  const head = make('div', 'tmai-head');
  const title = make('span', 'tmai-title', t().title);
  const badge = make('span', 'tmai-badge', '');
  head.append(title, badge);

  const line = make('p', 'tmai-line', '');
  const sub = make('p', 'tmai-sub', '');

  const actions = make('div', 'tmai-actions');
  const primary = make('button', 'tmai-btn tmai-btn-primary', t().installNow);
  primary.type = 'button';
  const secondary = make('button', 'tmai-btn', t().snooze);
  secondary.type = 'button';
  actions.append(primary, secondary);

  const foot = make('p', 'tmai-foot', '');
  root.append(head, line, sub, actions, foot);

  primary.addEventListener('click', () => {
    if (state.countdownUntil) {
      state.countdownUntil = 0;
      state.forced = false;
    } else {
      state.forced = true;
      state.snoozeUntil = 0;
      state.countdownUntil = Date.now() + MANUAL_COUNTDOWN_MS;
      pushLog('info', 'manual install requested');
    }
    void tick();
  });

  secondary.addEventListener('click', () => {
    state.countdownUntil = 0;
    state.forced = false;
    state.snoozeUntil = Date.now() + SNOOZE_MS;
    writeStore(STORE_SNOOZE, state.snoozeUntil);
    pushLog('info', 'snoozed 1h');
    renderAll();
  });

  container.append(root);

  const view = { container, root, title, badge, line, sub, primary, secondary, foot, visible: true };
  render(view);
  return view;
}

function render(view) {
  if (!view.root.isConnected) return;
  const s = t();
  const update = state.update;
  const decision = state.decision;
  const secondsLeft = countdownSecondsLeft();

  view.title.textContent = s.title;
  view.badge.textContent = update?.currentVersion ? `v${update.currentVersion}` : '';

  if (secondsLeft > 0) {
    view.line.textContent = s.countdown(secondsLeft);
    view.line.dataset.tone = 'warn';
  } else {
    view.line.textContent = describe(decision);
    view.line.dataset.tone = decision?.kind === 'ready' ? 'warn' : decision?.kind === 'off' || decision?.kind === 'blocked' ? 'muted' : '';
  }

  const parts = [];
  if (update?.downloaded && update.installVersion) parts.push(`v${update.installVersion}`);
  if (state.lastInstallAt) parts.push(s.lastInstall(new Date(state.lastInstallAt).toLocaleString()));
  if (state.log.length) parts.push(state.log[0].text);
  view.sub.textContent = parts.join(' · ');
  view.sub.classList.toggle('hidden', parts.length === 0);

  const ready = decision?.kind === 'ready';
  const canInstall = Boolean(state.bridge?.installAppUpdate)
    && Boolean(update?.downloaded)
    && !update?.installBusy
    && !update?.installRetryBlocked
    && !state.installingAt;
  view.primary.hidden = !canInstall && secondsLeft === 0;
  view.primary.disabled = !canInstall && secondsLeft === 0;
  view.primary.textContent = secondsLeft > 0 ? s.cancel : ready || state.forced ? s.installNow : s.installNow;
  view.secondary.hidden = state.installingAt > 0;
  view.foot.textContent = state.settingsError ? state.settingsError : '';

  view.root.dataset.state = secondsLeft > 0 ? 'countdown' : ready ? 'ready' : decision?.kind || 'wait';
}

function renderAll() {
  for (const view of state.views) render(view);
}

function dispose() {
  state.disposed = true;
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
  detachInputListeners();
  for (const view of state.views) view.root.remove();
  state.views.clear();
}

export function activate(ctx) {
  state.ctx = ctx;
  state.bridge = window.tokenMonitor || null;
  state.snoozeUntil = readStore(STORE_SNOOZE);
  state.lastInstallAt = readStore(STORE_INSTALL);
  state.disposed = false;
  state.lastInputAt = Date.now();

  attachInputListeners();
  if (state.timer) clearInterval(state.timer);
  state.timer = setInterval(() => { void tick(); }, TICK_MS);
  ctx.onDispose(dispose);

  const offPush = state.bridge?.onAppUpdatePush?.((payload) => {
    if (payload && typeof payload === 'object') {
      state.update = payload;
      state.decision = decide();
      void tick();
    }
  });
  if (offPush) ctx.onDispose(offPush);

  void tick();

  return {
    mount(container, context) {
      const view = createView(container);
      state.views.add(view);
      if (context && typeof context.visible === 'boolean') view.visible = context.visible;
      void tick();
      return {
        update(next) {
          if (next && typeof next.visible === 'boolean') view.visible = next.visible;
          render(view);
        },
        dispose() {
          state.views.delete(view);
          view.root.remove();
        }
      };
    },
    dispose() {
      /* module cleanup is registered through ctx.onDispose */
    }
  };
}
