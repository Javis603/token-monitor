'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
const renderer = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
const { classifySettingsChange } = require('../../src/electron/runtimeConfig');

function extract(source, start, end) {
  const index = source.indexOf(start);
  const endIndex = source.indexOf(end, index + start.length);
  assert.ok(index >= 0 && endIndex > index, start);
  return source.slice(index, endIndex);
}

function hostSettings(httpsUrl, { platform = process.platform, networkInterfaces = () => ({}) } = {}) {
  const context = vm.createContext({
    URL,
    normalizeHubPort: value => value,
    settings: { hubMode: 'host', hubHostPort: 17321, hubHostSecret: 'fixture-secret', hubHostHttpsUrl: httpsUrl },
    embeddedHub: null,
    embeddedHubError: null,
    icloudRuntimeHandle: null,
    process: { platform },
    os: { networkInterfaces },
    hubDataFile: () => '/unused',
    createHub: options => ({ options }),
    lanIpv4Addresses: () => [{ address: '192.168.1.2', interface: 'Ethernet' }]
  });
  vm.runInContext([
    extract(main, 'function normalizeHubHostHttpsUrl(', '\nfunction isBoundsOnScreen('),
    extract(main, 'function sendHubPush(', '\nasync function getHubBuildStatus('),
    extract(main, 'function createEmbeddedHost(', '\nasync function stopEmbeddedHub(')
  ].join('\n'), context);
  return context;
}

test('Host HTTPS pairing publishes one explicit HTTPS origin and binds the HTTP backend to loopback', () => {
  const host = hostSettings('https://hub.example.ts.net/');
  assert.equal(host.getHubInfo().lanAddresses.length, 0);
  host.embeddedHub = host.createEmbeddedHost();
  assert.equal(host.embeddedHub.host, '127.0.0.1');
  assert.equal(host.embeddedHub.hub.options.host, host.embeddedHub.host);
  assert.equal(host.getHubInfo().httpsUrl, 'https://hub.example.ts.net:443');
  assert.equal(host.getHubInfo().listeningPort, 17321);
  assert.equal(host.getHubInfo().lanAddresses.length, 0);
});

test('Host mode keeps direct LAN hosting when the HTTPS address is blank', () => {
  const host = hostSettings('');
  host.embeddedHub = host.createEmbeddedHost();
  assert.equal(host.embeddedHub.host, '0.0.0.0');
  assert.equal(host.embeddedHub.hub.options.host, host.embeddedHub.host);
  assert.equal(host.getHubInfo().httpsUrl, '');
  assert.equal(host.getHubInfo().lanAddresses.length, 1);
});

test('direct macOS Host advertises Tailscale-range IPv4 on utun interfaces', () => {
  const ipv4 = address => ({ family: 'IPv4', address, internal: false });
  const networkInterfaces = () => ({
    utun4: [
      ipv4('100.64.20.30'), ipv4('100.127.20.30'),
      ipv4('100.63.20.30'), ipv4('100.128.20.30'), ipv4('10.8.0.20'),
      { family: 'IPv6', address: 'fd7a:115c:a1e0::20', internal: false },
    ],
    utun5: [ipv4('100.64.20.30')],
    bridge0: [ipv4('100.90.20.30')],
  });
  const addresses = host => Array.from(host.getHubInfo().lanAddresses, item => [item.address, item.interface]);
  const host = hostSettings('', { platform: 'darwin', networkInterfaces });
  assert.deepEqual(addresses(host), [
    ['192.168.1.2', 'Ethernet'], ['100.64.20.30', 'utun4'], ['100.127.20.30', 'utun4']
  ]);
  host.settings.hubHostHttpsUrl = 'https://hub.example.com:443';
  assert.deepEqual(addresses(host), []);
  assert.deepEqual(addresses(hostSettings('', { platform: 'linux', networkInterfaces })), [
    ['192.168.1.2', 'Ethernet']
  ]);
});

test('a malformed saved HTTPS origin cannot create a plaintext LAN listener', () => {
  for (const address of [
    'http://hub.example.com', 'https:hub.example.com', 'https://hub.example.com/api',
    'https://secret@hub.example.com', 'https://hub.example.com?', 'https://hub.example.com#',
    'https://hub.example.com:0', 'https://hub.example.com\\', 'https://hub.example.com:65536', null
  ]) {
    const host = hostSettings(address);
    host.createHub = () => assert.fail('must not create a listener');
    assert.throws(() => host.createEmbeddedHost(), /Enter an HTTPS Hub address/);
  }
  assert.equal(hostSettings(' https://EXAMPLE.com:8443/ ').createEmbeddedHost().httpsUrl, 'https://example.com:8443');
});

test('enabling or clearing the HTTPS origin restarts the embedded Hub', () => {
  const plain = { hubMode: 'host', hubHostHttpsUrl: '' };
  const secure = { ...plain, hubHostHttpsUrl: 'https://hub.example.com:443' };
  assert.equal(classifySettingsChange(plain, secure).modeStructural, true);
  assert.equal(classifySettingsChange(secure, plain).modeStructural, true);
  assert.equal(classifySettingsChange(secure, { ...secure }).modeStructural, false);
});

test('Host mode displays and copies the HTTPS origin instead of LAN addresses', () => {
  const children = [];
  const copied = [];
  const node = () => ({
    children: [],
    setAttribute() {},
    append(...items) { this.children.push(...items); },
    addEventListener(_event, listener) { this.click = listener; }
  });
  const context = vm.createContext({
    els: { hubAddressList: { replaceChildren() { children.length = 0; }, append(...items) { children.push(...items); } } },
    document: { createElement: node },
    copyToClipboard: address => copied.push(address),
    t: (key, values) => key + (values?.url || '')
  });
  vm.runInContext(extract(renderer, 'let hubAddressesExpanded =', '\nasync function copyToClipboard('), context);
  context.renderHubAddresses([{ address: '192.168.1.2', interface: 'Ethernet' }], 17321, 'https://hub.example.com:443');
  assert.equal(children.length, 2);
  assert.equal(children[0].textContent, 'settings.sync.connectWith');
  assert.equal(children[1].children[0].textContent, 'https://hub.example.com:443');
  assert.equal(children[1].children[1].textContent, '');
  children[1].children[2].click();
  assert.deepEqual(copied, ['https://hub.example.com:443']);
});

test('Host mode keeps the HTTPS proxy disclosure collapsed when blank and opens when configured', () => {
  const section = { dataset: {} };
  const body = { hidden: true };
  let expanded = 'false';
  const toggle = { setAttribute(name, value) { if (name === 'aria-expanded') expanded = value; } };
  const summary = { textContent: '' };
  const legacyNote = { hidden: false };
  const context = vm.createContext({
    state: { settings: { hubHostHttpsUrl: '' }, hubInfo: { listening: true, listeningPort: 17321, httpsUrl: '', lanAddresses: [] } },
    els: {
      hubStatusRow: {},
      hubAddressList: { replaceChildren() {} },
      hubHttpsSection: section,
      hubHttpsToggle: toggle,
      hubHttpsSummary: summary,
      hubHttpsBody: body,
      hubLegacyHostNote: legacyNote
    },
    renderIcloudStatus() {},
    invalidateHubPairingQr() {},
    renderHubAddresses() {},
    t: key => key
  });
  vm.runInContext(extract(renderer, 'function renderHubStatus(', '\nconst SYNC_PANEL_AGE_REFRESH_MS'), context);

  context.renderHubStatus();
  assert.equal(body.hidden, true);
  assert.equal(expanded, 'false');
  assert.equal(section.dataset.active, 'false');
  assert.equal(summary.textContent, 'settings.sync.httpsProxyOptional');
  assert.equal(legacyNote.hidden, false);

  context.state.settings.hubHostHttpsUrl = 'https://hub.example.com:443';
  context.state.hubInfo.httpsUrl = 'https://hub.example.com:443';
  context.renderHubStatus();
  assert.equal(body.hidden, false);
  assert.equal(expanded, 'true');
  assert.equal(section.dataset.active, 'true');
  assert.equal(summary.textContent, 'settings.sync.httpsProxyEnabled');
  assert.equal(legacyNote.hidden, true);

  // Manual collapse is preserved across subsequent status refreshes while the URL is unchanged.
  body.hidden = true;
  expanded = 'false';
  context.renderHubStatus();
  assert.equal(body.hidden, true);
  assert.equal(expanded, 'false');
});

test('Host mode hides the previous pairing address while the listener restarts', () => {
  const calls = [];
  const context = vm.createContext({
    state: { settings: {}, hubInfo: {} },
    els: { hubStatusRow: {}, hubAddressList: { replaceChildren() { calls.push('clear'); } } },
    renderIcloudStatus() {},
    invalidateHubPairingQr() {},
    renderHubAddresses(_addresses, _port, httpsUrl) { calls.push(httpsUrl); },
    t: key => key
  });
  vm.runInContext(extract(renderer, 'function renderHubStatus(', '\nconst SYNC_PANEL_AGE_REFRESH_MS'), context);
  const first = 'https://first.example.com:443';
  const second = 'https://second.example.com:443';
  for (const [current, saved] of [['', first], [first, second], [first, '']]) {
    context.state.hubInfo = { listening: true, httpsUrl: current };
    context.state.settings.hubHostHttpsUrl = saved;
    context.renderHubStatus();
    assert.equal(context.els.hubStatusRow.textContent, 'settings.sync.starting');
  }
  assert.deepEqual(calls, ['clear', 'clear', 'clear']);
  context.state.hubInfo.httpsUrl = second;
  context.state.settings.hubHostHttpsUrl = second;
  context.renderHubStatus();
  assert.equal(calls.at(-1), second);
});
