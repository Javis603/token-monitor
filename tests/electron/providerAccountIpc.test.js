// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { registerProviderAccountIpc } = require('../../src/electron/limits/providerAccountIpc.mts');
const { createCursorAccountService } = require('../../src/electron/providers/cursor/accountService');
const { createOpencodeAccountService } = require('../../src/electron/providers/opencode/accountService');
const { createThirdpartyAccountService } = require('../../src/electron/providers/thirdparty/accountService');

/** @param {Parameters<typeof registerProviderAccountIpc>[1]} services */
function connect(services) {
  const handlers = new Map();
  registerProviderAccountIpc({ handle(channel, handler) {
    assert.ok(!handlers.has(channel), `duplicate handler for ${channel}`);
    handlers.set(channel, handler);
  } }, services);
  const event = { sender: 'main-window' };
  /** @param {string} channel @param {unknown[]} args */
  function invoke(channel, ...args) {
    assert.ok(handlers.has(channel), `missing handler for ${channel}`);
    return handlers.get(channel)(event, ...args);
  }
  const bridges = new Map();
  const preload = require.resolve('../../src/electron/preload.js');
  vm.runInNewContext(fs.readFileSync(preload, 'utf8'), {
    /** @param {string} name */
    require(name) {
      assert.equal(name, 'electron');
      return { contextBridge: { exposeInMainWorld: bridges.set.bind(bridges) }, ipcRenderer: { invoke } };
    }
  });
  return { api: bridges.get('tokenMonitor'), invoke, handlers };
}

test('account commands connect the preload to the matching lazy owner without forwarding the IPC event', async () => {
  /** @type {string[]} */
  const requests = [];
  /** @template {object} T @param {string} id @param {T} owner */
  function track(id, owner) {
    return () => {
      requests.push(id);
      return new Proxy(owner, {
        get(target, method) {
          assert.equal(typeof Reflect.get(target, method), 'function');
          return async (/** @type {unknown[]} */ ...args) => ({ channel: `${id}:${String(method)}`, args });
        }
      });
    };
  }
  const unused = () => assert.fail('IPC forwarding must not invoke provider dependencies');
  const { api, handlers } = connect({
    cursor: track('cursor', createCursorAccountService({
      getCursorDisabledAccountIds: unused, getCursorManualAccountIds: unused,
      setCursorDisabledAccountIds: unused, setCursorManualAccountIds: unused,
      saveSettings: unused, reconfigureLimits: unused, queueLimitInvalidation: unused, refreshUsage: unused
    })),
    opencode: track('opencode', createOpencodeAccountService({})),
    thirdparty: track('thirdparty', createThirdpartyAccountService({}))
  });
  assert.equal(requests.length, 0);
  const cases = {
    cursor: {
      isKeychainEnabled: [], setKeychainEnabled: [true], loginManual: ['token'], loginBrowser: [], cancelBrowserLogin: [], setAccountEnabled: ['id', false], logout: ['id'], status: [{ discover: true }]
    },
    opencode: {
      saveCookie: ['cookie'], logout: [], status: [], getProfiles: [],
      saveProfile: ['name', 'key', 'api', { merge: true }], deleteProfile: ['name'],
      renameProfile: ['name', 'next', { merge: false }], removeCredential: ['name', 'api'],
      moveCredential: ['name', 'cookie', 'next', { merge: true }],
      setProfileEnabled: ['name', false], setAmbientEnabled: [false]
    },
    thirdparty: {
      getProfiles: [], saveProfile: [{ name: 'work' }], deleteProfile: ['name'],
      renameProfile: ['name', 'next'], setProfileEnabled: ['name', false]
    }
  };
  const channels = [];
  for (const [id, methods] of Object.entries(cases)) {
    const events = id === 'cursor' ? ['onAccounts'] : [];
    assert.deepEqual(Object.keys(api[id]).sort(), [...Object.keys(methods), ...events].sort());
    for (const [method, args] of Object.entries(methods)) {
      const channel = `${id}:${method}`;
      channels.push(channel);
      assert.deepEqual(await api[id][method](...args), { channel, args });
      assert.deepEqual(requests.splice(0), [id]);
    }
  }
  assert.deepEqual([...handlers.keys()].sort(), channels.sort(), 'only public account commands are registered');
});

test('account IPC preserves a rejected service call', async () => {
  const failure = new Error('fixture unavailable');
  const { api } = connect({
    cursor: () => assert.fail(), opencode: () => assert.fail(),
    thirdparty: () => ({
      ...createThirdpartyAccountService({}),
      getProfiles: async () => { throw failure; }
    })
  });
  await assert.rejects(api.thirdparty.getProfiles(), (/** @type {unknown} */ error) => error === failure);
});

test('legacy two-argument OpenCode saves still store a cookie and return only profile metadata', async () => {
  let profiles = {};
  const service = createOpencodeAccountService({
    env: {}, getOpencodeProfiles: () => profiles, getOpencodeAmbientEnabled: () => true,
    setOpencodeProfiles: (/** @type {object} */ value) => { profiles = value; },
    saveSettings() {}, queueLimitInvalidation() {}, electronProviderDeps: () => ({}),
    goApi: { readGoApiKey: () => '', readGoCredentials: () => ({}) },
    web: {
      sanitizeCookieHeader: (/** @type {string} */ value) => value,
      fetchWeb: async () => [], summarizeLink: () => ({ expired: false })
    }
  });
  const { api, invoke } = connect({
    cursor: () => assert.fail(), thirdparty: () => assert.fail(), opencode: () => service
  });
  assert.deepEqual(await invoke('opencode:saveProfile', 'work', 'fake-cookie'), { ok: true });
  const result = await api.opencode.getProfiles();
  assert.equal(result.profiles.work.hasCookie, true);
  assert.doesNotMatch(JSON.stringify(result), /fake-cookie/);
});
