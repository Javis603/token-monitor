'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLimitsCliEnvironment } = require('../../src/electron/limits/cliEnvironment');
const { createLimitsRuntime } = require('../../src/shared/limits/runtime');

const staticProxy = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 10.0.0.0/8
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7891
  HTTPSProxy : ::1
  __SCOPED__ : <dictionary> {
    en0 : <dictionary> {
      HTTPSProxy : 192.0.2.1
    }
  }
}`;

test('quota child proxy follows app, environment, then fixed macOS settings', async () => {
  let settings = { proxyUrl: '127.0.0.1:1234', noProxy: '*.example.net:443' };
  let systemReads = 0;
  const resolve = createLimitsCliEnvironment({
    getSettings: () => settings,
    platform: 'darwin',
    readMacProxy: async () => { systemReads++; return staticProxy; }
  });
  const parent = Object.freeze({ HOME: '/home/test', https_proxy: 'http://low:1', HTTPS_PROXY: 'http://high:2',
    ALL_PROXY: 'http://all:3', NO_PROXY: 'shell.example' });
  const app = await resolve(parent);
  assert.equal(app.HOME, parent.HOME);
  assert.equal(app.HTTP_PROXY, 'http://127.0.0.1:1234');
  assert.equal(app.HTTPS_PROXY, app.https_proxy);
  assert.equal(app.ALL_PROXY, undefined);
  assert.equal(app.NO_PROXY, app.no_proxy);
  assert.deepEqual(app.NO_PROXY.split(',').slice(0, 2), ['example.net:443', '.example.net:443']);
  assert.match(app.NO_PROXY, /\blocalhost\b/);
  assert.doesNotMatch(app.NO_PROXY, /shell\.example/);
  settings = {};
  const env = await resolve(parent);
  assert.equal(env, parent);
  const separateRoutes = Object.freeze({ http_proxy: 'http://http-only:4', ALL_PROXY: 'socks5h://socks:5' });
  assert.equal(await resolve(separateRoutes), separateRoutes, 'the CLI keeps its own per-scheme environment rules');
  assert.equal(systemReads, 0);
  const system = await resolve({ PATH: '/usr/bin', NO_PROXY: 'shell.example' });
  assert.equal(system.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(system.HTTPS_PROXY, 'http://[::1]:7891');
  assert.deepEqual(system.NO_PROXY.split(',').slice(0, 3), ['shell.example', '.local', '10.0.0.0/8']);
  assert.equal(systemReads, 1);
  assert.equal((await resolve({ NO_PROXY: '*' })).NO_PROXY, '*');
  const mixed = await resolve({ NO_PROXY: '*', no_proxy: 'lower.example' });
  assert.equal(mixed.NO_PROXY, '*');
  assert.deepEqual(mixed.no_proxy.split(',').slice(0, 3), ['lower.example', '.local', '10.0.0.0/8']);
  const reversed = await resolve({ NO_PROXY: 'upper.example', no_proxy: '*' });
  assert.equal(reversed.no_proxy, '*');
  assert.deepEqual(reversed.NO_PROXY.split(',').slice(0, 3), ['upper.example', '.local', '10.0.0.0/8']);
});

test('invalid app proxies block quota traffic and Windows receives one casing', async () => {
  const resolve = createLimitsCliEnvironment({
    getSettings: () => ({ proxyUrl: 'socks5://invalid', noProxy: '*' }),
    platform: 'win32',
    readMacProxy: () => assert.fail('macOS lookup on Windows')
  });
  assert.deepEqual(await resolve({ Path: 'fixture', https_proxy: 'http://ambient:3', NO_PROXY: 'ambient' }), {
    Path: 'fixture', HTTP_PROXY: 'http://proxy.invalid:1', HTTPS_PROXY: 'http://proxy.invalid:1', NO_PROXY: '*'
  });
});

test('PAC is left to the CLI and a cancelled system lookup cannot start a quota child', async () => {
  let complete;
  const resolve = createLimitsCliEnvironment({
    getSettings: () => ({}), platform: 'darwin',
    readMacProxy: () => new Promise((done) => { complete = done; })
  });
  const parent = { PATH: '/usr/bin' };
  const controller = new AbortController();
  const cancelled = resolve(parent, controller.signal);
  const live = resolve(parent);
  controller.abort(new Error('superseded'));
  complete(staticProxy.replace('  HTTPEnable', '  ProxyAutoConfigEnable : 1\n  HTTPEnable'));
  await assert.rejects(cancelled, /superseded/);
  assert.equal(await live, parent);
});

test('the Antigravity Limits runtime passes resolved proxies to the real quota subprocess', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-proxy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy'), '');
  const parent = { PATH: dir, HTTPS_PROXY: 'http://shell:1' };
  const envs = [];
  let expected = 'http://app:2';
  let settings = { proxyUrl: expected };
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], antigravityQuotaSource: 'cli' }, {
    env: parent,
    autoRetry: false,
    startAntigravityStatusLine: () => null,
    resolveLimitsCliEnv: createLimitsCliEnvironment({ getSettings: () => settings }),
    execFile(_command, args, options, cb) {
      envs.push(options.env);
      return execFile(process.execPath, ['-e', `
        if (process.env.HTTPS_PROXY !== process.argv[1]) process.exit(2);
        const report = { status: 'SUCCESS', num_turns: 0, command: { data: { groups: [
          { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.75 }] }
        ] } } };
        console.log(process.argv[2] === '--version' ? '1.5.22' : JSON.stringify(report));
      `, expected, args[0]], options, cb);
    }
  });
  t.after(() => runtime.stop());
  await runtime.refresh({ provider: 'antigravity' }, 'manual');
  assert.equal(runtime.getSnapshot().providers[0].windows[0]?.remainingPercent, 75);
  assert.equal(envs[1].HTTPS_PROXY, expected);
  settings = {};
  expected = parent.HTTPS_PROXY;
  await runtime.refresh({ provider: 'antigravity' }, 'settings-change');
  assert.equal(envs[3].HTTPS_PROXY, expected);
  assert.equal(parent.HTTPS_PROXY, 'http://shell:1');
});
