import os from 'node:os';
import { createElement as h, useState } from 'react';
import { render, useInput, useWindowSize } from 'ink';
import { Dashboard } from './tui/agentView.mjs';
import { HubDashboard, orderDevices, selectedDeviceId } from './tui/hubView.mjs';
import { Appearance, mint } from './tui/kit.mjs';
import { hubEvents, hubSnapshot, limitRows, localDay, printable, summarize, trend, usageEvent } from './tui/model.mjs';

export { Dashboard, HubDashboard, hubEvents, hubSnapshot, limitRows, summarize, trend, usageEvent };

const clock = () => new Date().toTimeString().slice(0, 8);
const views = ['Hub', 'This device'];

function observeHub(info, update) {
  const { hub, port, authenticated, device } = info;
  const host = hub.bindHost.includes(':') ? '[' + hub.bindHost + ']' : hub.bindHost;
  // Other machines cannot reach a wildcard address. Suggest one they can.
  const reachable = ['0.0.0.0', '::'].includes(hub.bindHost)
    && Object.values(os.networkInterfaces()).flat().find(address => address.family === 'IPv4' && !address.internal)?.address;
  let events = [{ time: clock(), message: 'Hub started', icon: '✓', color: mint }];
  let devices;
  function refresh(stats) {
    const snapshot = hubSnapshot(stats);
    if (devices) {
      const news = hubEvents(devices, snapshot.devices).map(event => ({ time: clock(), color: mint, ...event }));
      events = [...news, ...events].slice(0, 3);
    }
    devices = snapshot.devices;
    update({
      ...snapshot, events, authenticated, address: printable(host + ':' + port),
      url: 'http://' + (reachable || host) + ':' + port, combined: Boolean(device)
    });
  }
  refresh(hub.getStats());
  const unsubscribe = hub.onStats(refresh);
  // Relative times and idle devices change without any upload.
  const timer = setInterval(() => refresh(hub.getStats()), 60000);
  timer.unref();
  return () => { clearInterval(timer); unsubscribe(); };
}

function App({ state, quit }) {
  const size = useWindowSize();
  const [tab, setTab] = useState(0);
  const [showHub, setShowHub] = useState(Boolean(state.hub));
  const [selection, setSelected] = useState();
  const selected = state.hub && selectedDeviceId(state.hub.devices, tab, selection);
  if (selected !== selection) setSelected(selected);
  const [framed, setFramed] = useState(true);
  const [outline, setOutline] = useState(false);
  const combined = state.hub?.combined;
  useInput((input, key) => {
    if (input === 'q' || (key.ctrl && input === 'c')) return quit();
    if (input === 'b') setFramed(value => !value);
    if (input === 'c') setOutline(value => !value);
    if (key.tab && combined) setShowHub(value => !value);
    if (showHub && (key.upArrow || key.downArrow)) {
      const devices = orderDevices(state.hub.devices, tab);
      const index = Math.max(0, devices.findIndex(device => device.id === selected));
      const next = devices[Math.max(0, Math.min(devices.length - 1, index + (key.upArrow ? -1 : 1)))];
      if (next) setSelected(next.id);
    }
    if (key.leftArrow || key.rightArrow || /^[123]$/.test(input)) {
      setTab(i => key.leftArrow ? (i + 2) % 3 : key.rightArrow ? (i + 1) % 3 : Number(input) - 1);
    }
  });
  const agent = combined && { error: state.syncError || state.scanError, synced: state.synced, uploading: state.uploading };
  return h(Appearance.Provider, { value: { framed, outline } }, showHub ? h(HubDashboard, {
    state: { ...state.hub, latest: state.latest, local: combined && state.device, agent },
    ...size, tab, selected, views: combined && views
  }) : h(Dashboard, { state, ...size, tab, views: combined && views }));
}

export function startHubDashboard(hubInfo, quit) {
  return startDashboard({ hubInfo, quit, authenticated: true });
}

export function startDashboard({ deviceId, hubUrl, authenticated, quit, hubInfo }) {
  let state = {
    device: printable(deviceId),
    host: URL.parse(hubUrl)?.host || 'Invalid Hub URL',
    events: [{ time: clock(), message: 'Starting local scan' }]
  };
  let screen;
  const detach = hubInfo && observeHub(hubInfo, hub => {
    state = { ...state, hub };
    if (screen) screen.rerender(view());
  });
  const view = () => h(App, { state, quit });
  screen = render(view(), { alternateScreen: true, exitOnCtrlC: false, incrementalRendering: true });
  function update(patch, event) {
    state = { ...state, ...patch };
    if (event) {
      // A stream of identical successful uploads should not displace the
      // last actual change in usage.
      const repeated = state.events[0]?.message === event.message && event.icon !== '↑';
      state.events = [{ time: clock(), ...event }, ...state.events.slice(repeated ? 1 : 0, repeated ? 3 : 2)];
    }
    screen.rerender(view());
  }
  const warning = message => ({ message, icon: '!', color: '#f1d973' });
  if (!authenticated) update({}, warning('No shared secret · sending without authentication'));
  return {
    record(record, meta) {
      // Quotas ride every record, and often arrive between scans.
      const limits = limitRows(record.limits);
      if (meta.source !== 'usage') return update({ limits });
      const next = summarize(record);
      update({
        usage: next, limits, scanError: null,
        trend: trend(record.history, record.periodWindows?.today?.key || localDay(), record)
      }, usageEvent(state.usage?.[0], next[0]));
    },
    updateAvailable(latest) { update({ latest }); },
    uploading() { update({ uploading: true }); },
    synced() { update({ uploading: false, synced: clock(), syncError: null }, { message: 'Synced to Hub', icon: '✓', color: mint }); },
    error(error, reason) {
      if (reason === 'sink') {
        const code = /^Hub responded (\d{3}):/.exec(error.message)?.[1];
        const detail = ['401', '403'].includes(code) ? 'Check secret' : 'Check Hub';
        update({ uploading: false, syncError: 'Sync failed' }, warning((code ? 'HTTP ' + code : 'Sync failed') + ' · ' + detail));
      } else if (reason === 'usage') {
        update({ scanError: 'Scan failed' }, warning('Scan failed · use agent run for details'));
      } else {
        update({}, warning('Runtime warning · use agent run for details'));
      }
    },
    warn(message) { update({}, warning(printable(message))); },
    close() { detach?.(); screen.clear(); screen.unmount(); }
  };
}
