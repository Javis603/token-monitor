'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  BLOCKING_PROXY_URL,
  ClaudeExitIPGuardError,
  DEFAULT_CLAUDE_REQUIRED_EXIT_IP,
  assertClaudeOutboundAllowed,
  resetClaudeExitIPGuardCache,
  resolveClaudeProxyRoute,
  resolveClaudeRequiredExitIP,
  withClaudeCliProxyEnvironment
} = require('../../src/shared/claudeExitIPGuard');

const REQUIRED_IP = '203.0.113.10';
const OTHER_IP = '198.51.100.20';

function response(text, ok = true, status = 200) {
  return { ok, status, text: async () => text };
}

function ipTransport(ip, calls = []) {
  return async (url) => {
    calls.push(url);
    return response(`${ip}\n`);
  };
}

async function rejectsWithCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof ClaudeExitIPGuardError);
    assert.equal(error.code, code);
    return true;
  });
}

test('exit-IP verification is opt-in by default when claudeRequiredExitIP is empty', async () => {
  assert.equal(DEFAULT_CLAUDE_REQUIRED_EXIT_IP, '');
  assert.equal(resolveClaudeRequiredExitIP({}, {}), '');
  assert.equal(resolveClaudeRequiredExitIP({ claudeRequiredExitIP: 'off' }, {}), '');
  resetClaudeExitIPGuardCache();
  const calls = [];
  const result = await assertClaudeOutboundAllowed({
    settings: {},
    env: {},
    transport: ipTransport(OTHER_IP, calls)
  });
  assert.equal(result.allowed, true);
  assert.equal(result.skipped, true);
  assert.deepEqual(calls, []);
});

test('CLAUDE_MONITOR_DISABLED, TOKEN_MONITOR_DISABLE_CLAUDE_LIMITS, and claudeOutboundDisabled block outbound requests', async () => {
  resetClaudeExitIPGuardCache();
  for (const blocked of [
    { settings: {}, env: { CLAUDE_MONITOR_DISABLED: '1' } },
    { settings: {}, env: { TOKEN_MONITOR_DISABLE_CLAUDE_LIMITS: '1' } },
    { settings: { claudeOutboundDisabled: true }, env: {} }
  ]) {
    const calls = [];
    await rejectsWithCode(assertClaudeOutboundAllowed({
      ...blocked,
      transport: ipTransport(REQUIRED_IP, calls)
    }), 'claude_outbound_disabled');
    assert.deepEqual(calls, []);
  }
});

test('a different observed exit IP is fail-closed and names both addresses', async () => {
  resetClaudeExitIPGuardCache();
  await assert.rejects(assertClaudeOutboundAllowed({
    settings: { claudeRequiredExitIP: REQUIRED_IP },
    env: {},
    transport: ipTransport(OTHER_IP)
  }), (error) => {
    assert.equal(error.code, 'exit_ip_mismatch');
    assert.equal(error.actualExitIP, OTHER_IP);
    assert.equal(error.requiredExitIP, REQUIRED_IP);
    assert.match(error.message, /198\.51\.100\.20/);
    assert.match(error.message, /203\.0\.113\.10/);
    return true;
  });
});

test('probe network failure on every endpoint is fail-closed when exit IP is required', async () => {
  resetClaudeExitIPGuardCache();
  const calls = [];
  await rejectsWithCode(assertClaudeOutboundAllowed({
    settings: { claudeRequiredExitIP: REQUIRED_IP },
    env: {},
    transport: async (url) => {
      calls.push(url);
      throw new Error('connect refused');
    }
  }), 'exit_ip_probe_failed');
  assert.deepEqual(calls, [
    'https://api.ipify.org',
    'https://ifconfig.me/ip',
    'https://icanhazip.com'
  ]);
});

test('a matching exit IP passes and is cached for sixty seconds', async () => {
  resetClaudeExitIPGuardCache();
  const calls = [];
  let now = 1_000_000;
  const options = {
    settings: { claudeRequiredExitIP: REQUIRED_IP },
    env: {},
    transport: ipTransport(REQUIRED_IP, calls),
    now: () => now
  };
  const first = await assertClaudeOutboundAllowed(options);
  assert.equal(first.allowed, true);
  assert.equal(first.actualExitIP, REQUIRED_IP);
  assert.equal(first.cached, false);
  assert.equal(calls.length, 1);

  now += 59_999;
  const cached = await assertClaudeOutboundAllowed(options);
  assert.equal(cached.cached, true);
  assert.equal(calls.length, 1);

  now += 2;
  const expired = await assertClaudeOutboundAllowed(options);
  assert.equal(expired.cached, false);
  assert.equal(calls.length, 2);
});

test('a failing probe is not cached and the next endpoint can establish the exit IP', async () => {
  resetClaudeExitIPGuardCache();
  const calls = [];
  const result = await assertClaudeOutboundAllowed({
    settings: { claudeRequiredExitIP: REQUIRED_IP },
    env: {},
    transport: async (url) => {
      calls.push(url);
      if (calls.length === 1) throw new Error('first endpoint down');
      return response(REQUIRED_IP);
    }
  });
  assert.equal(result.allowed, true);
  assert.deepEqual(calls, ['https://api.ipify.org', 'https://ifconfig.me/ip']);
});

test('invalid required exit IP and invalid claudeProxyUrl fail closed', async () => {
  resetClaudeExitIPGuardCache();
  await rejectsWithCode(assertClaudeOutboundAllowed({
    settings: { claudeRequiredExitIP: 'not-an-ip' },
    env: {},
    transport: ipTransport(REQUIRED_IP)
  }), 'invalid_required_exit_ip');

  await rejectsWithCode(assertClaudeOutboundAllowed({
    settings: { claudeProxyUrl: 'socks5://127.0.0.1:7899' },
    env: {},
    transport: ipTransport(REQUIRED_IP)
  }), 'proxy_unsupported_scheme');
});

test('claudeProxyUrl overrides the app proxy for Claude CLI traffic without touching other traffic', () => {
  const settings = {
    proxyUrl: 'http://127.0.0.1:7000',
    noProxy: 'hub.local',
    claudeProxyUrl: 'http://127.0.0.1:7899'
  };
  const route = resolveClaudeProxyRoute(settings, {});
  assert.equal(route.source, 'claude');
  assert.equal(route.proxyUrl, 'http://127.0.0.1:7899');

  const child = withClaudeCliProxyEnvironment({
    http_proxy: 'http://127.0.0.1:7000',
    https_proxy: 'http://127.0.0.1:7000',
    all_proxy: 'http://127.0.0.1:7000',
    no_proxy: 'hub.local',
    KEEP_ME: '1'
  }, settings, 'darwin');
  assert.equal(child.http_proxy, 'http://127.0.0.1:7899');
  assert.equal(child.https_proxy, 'http://127.0.0.1:7899');
  assert.equal(child.all_proxy, 'http://127.0.0.1:7899');
  assert.equal(child.HTTP_PROXY, 'http://127.0.0.1:7899');
  assert.equal(child.HTTPS_PROXY, 'http://127.0.0.1:7899');
  assert.equal(child.ALL_PROXY, 'http://127.0.0.1:7899');
  assert.equal(child.no_proxy, undefined);
  assert.equal(child.KEEP_ME, '1');

  const ordinary = resolveClaudeProxyRoute({ proxyUrl: settings.proxyUrl, noProxy: settings.noProxy }, {});
  assert.equal(ordinary.source, 'app');
  assert.equal(ordinary.proxyUrl, 'http://127.0.0.1:7000');
});

test('an invalid Claude proxy resolves to the blocking proxy instead of direct access', () => {
  const route = resolveClaudeProxyRoute({ claudeProxyUrl: 'socks5://127.0.0.1:7899' }, {});
  assert.equal(route.invalid, true);
  assert.equal(route.proxyUrl, BLOCKING_PROXY_URL);
  const child = withClaudeCliProxyEnvironment({}, { claudeProxyUrl: 'socks5://127.0.0.1:7899' }, 'darwin');
  assert.equal(child.https_proxy, BLOCKING_PROXY_URL);
});
