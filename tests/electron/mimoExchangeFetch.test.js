'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const test = require('node:test');

const {
  createMimoExchangeFetch,
  parseProxyResolveResults
} = require('../../src/electron/providers/mimo/exchangeFetch');

test('a PAC result preserves supported routes and their fallback order', () => {
  assert.deepEqual(parseProxyResolveResults('DIRECT'), [{ kind: 'direct', proxyUrl: '' }]);
  assert.deepEqual(parseProxyResolveResults('PROXY 127.0.0.1:7890'), [{ kind: 'http', proxyUrl: 'http://127.0.0.1:7890' }]);
  assert.deepEqual(parseProxyResolveResults('PROXY 127.0.0.1:7890; DIRECT'), [
    { kind: 'http', proxyUrl: 'http://127.0.0.1:7890' },
    { kind: 'direct', proxyUrl: '' }
  ]);
  assert.deepEqual(parseProxyResolveResults(''), [{ kind: 'direct', proxyUrl: '' }]);
  assert.deepEqual(parseProxyResolveResults('SOCKS5 127.0.0.1:1080'), [{ kind: 'socks5', proxyUrl: 'socks5://127.0.0.1:1080' }]);
  // TLS to the proxy is a different scheme, not a different host.
  assert.deepEqual(parseProxyResolveResults('HTTPS proxy.example:8443'), [{ kind: 'http', proxyUrl: 'https://proxy.example:8443' }]);
  assert.deepEqual(parseProxyResolveResults('HTTP proxy.example:8080'), [{ kind: 'http', proxyUrl: 'http://proxy.example:8080' }]);
});

// Empty env keeps system-proxy tests independent of the runner's proxy variables.
test('a direct resolution reaches the origin without a dispatcher', async () => {
  const seen = [];
  const fetch = createMimoExchangeFetch({
    env: {},
    session: { resolveProxy: async () => 'DIRECT' },
    fetch: async (url, init) => { seen.push(init); return { status: 200 }; }
  });
  await fetch('https://platform.xiaomimimo.com/api/v1/balance', { redirect: 'manual' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].dispatcher, undefined);
  assert.equal(seen[0].redirect, 'manual', 'the walk’s own request options survive');
});

test('an explicit proxy environment wins before Chromium proxy resolution', async () => {
  let resolutions = 0;
  const seen = [];
  const fetch = createMimoExchangeFetch({
    session: { resolveProxy: async () => { resolutions += 1; return 'DIRECT'; } },
    env: { HTTPS_PROXY: 'http://env-proxy.example:8080' },
    envFetch: async (url, init) => { seen.push({ url, init }); return { status: 200 }; }
  });
  await fetch('https://platform.xiaomimimo.com/api/v1/balance', { redirect: 'manual' });
  assert.equal(resolutions, 0);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].init.redirect, 'manual');
});

// The transport lives for the whole process, so the app proxy setting saved
// after it was built has to take effect on the next hop, both ways, and the
// route's outboundFetch deps (the app proxy's dispatcher) have to come along.
test('the proxy route is re-read on every hop', async () => {
  let resolutions = 0;
  const viaEnv = [];
  let route = { env: { HTTPS_PROXY: 'http://app-a.example:8080' }, deps: {} };
  const fetch = createMimoExchangeFetch({
    session: { resolveProxy: async () => { resolutions += 1; return 'DIRECT'; } },
    getRoute: () => route,
    envFetch: async (url) => { viaEnv.push(url); return { status: 200 }; },
    fetch: async () => ({ status: 200 })
  });
  await fetch('https://platform.xiaomimimo.com/api/v1/balance');
  assert.deepEqual([viaEnv.length, resolutions], [1, 0]);
  route = { env: {}, deps: {} };
  await fetch('https://platform.xiaomimimo.com/api/v1/balance');
  assert.deepEqual([viaEnv.length, resolutions], [1, 1]);
});

test('the app route hands its dispatcher to the env transport', async () => {
  const built = [];
  class RecordingAgent {
    constructor(config) { built.push(config); }
    dispatch() { throw new Error('dispatched'); }
  }
  const fetch = createMimoExchangeFetch({
    session: { resolveProxy: async () => { throw new Error('Chromium must not be asked'); } },
    getRoute: () => ({
      env: { https_proxy: 'http://app.example:8080', http_proxy: 'http://app.example:8080', no_proxy: '' },
      deps: { EnvHttpProxyAgent: RecordingAgent }
    })
  });
  await assert.rejects(fetch('https://platform.xiaomimimo.com/api/v1/balance'));
  assert.deepEqual(built, [{ httpProxy: 'http://app.example:8080', httpsProxy: 'http://app.example:8080', noProxy: '' }]);
});

test('a resolved proxy becomes a dispatcher on the request', async () => {
  const seen = [];
  const fetch = createMimoExchangeFetch({
    env: {},
    session: { resolveProxy: async () => 'PROXY 127.0.0.1:7890' },
    fetch: async (url, init) => { seen.push(init); return { status: 200 }; }
  });
  await fetch('https://mimo-server-cn.xiaomimimo.com/api/user/xiaomi/me', {});
  assert.equal(seen[0].dispatcher?.constructor?.name, 'ProxyAgent');
});

test('a proxy undici cannot speak fails closed instead of going direct', async () => {
  let fetched = false;
  const fetch = createMimoExchangeFetch({
    env: {},
    session: { resolveProxy: async () => 'SOCKS4 127.0.0.1:1080' },
    fetch: async () => { fetched = true; return { status: 200 }; }
  });
  await assert.rejects(fetch('https://platform.xiaomimimo.com/api/v1/balance', {}), /cannot use the resolved proxy/u);
  assert.equal(fetched, false, 'a configured proxy is never silently skipped');
});

test('a failed PAC proxy advances to Chromium’s direct fallback', async () => {
  const attempts = [];
  const fetch = createMimoExchangeFetch({
    env: {},
    session: { resolveProxy: async () => 'SOCKS5 127.0.0.1:1; DIRECT' },
    fetch: async (url, init) => {
      attempts.push(Boolean(init.dispatcher));
      if (init.dispatcher) throw new Error('proxy unavailable');
      return { status: 200 };
    }
  });
  assert.equal((await fetch('https://platform.xiaomimimo.com/api/v1/balance', {})).status, 200);
  assert.deepEqual(attempts, [true, false]);
});

for (const { host, authority } of [
  { host: '127.0.0.1', authority: '127.0.0.1' },
  { host: '::1', authority: '[::1]' }
]) {
  test(`a SOCKS5-only PAC result sends a real SOCKS5 greeting to ${authority}`, async () => {
    let greeting;
    const proxy = net.createServer((socket) => {
      socket.once('data', (chunk) => {
        greeting = chunk;
        socket.end(Buffer.from([5, 255]));
      });
    });
    await new Promise((resolve, reject) => proxy.once('error', reject).listen(0, host, resolve));
    const fetch = createMimoExchangeFetch({
      env: {},
      session: { resolveProxy: async () => `SOCKS5 ${authority}:${proxy.address().port}` }
    });
    try {
      await assert.rejects(fetch('https://example.invalid/', { signal: AbortSignal.timeout(5000) }));
      assert.equal(greeting?.[0], 5);
    } finally {
      proxy.close();
    }
  });
}

// Verify routing through a real CONNECT tunnel, beyond the dispatcher type.
function startConnectProxy() {
  const tunnels = [];
  const server = net.createServer((socket) => {
    socket.once('data', (chunk) => {
      const request = chunk.toString('utf8');
      const match = /^CONNECT\s+([^\s]+)\s+HTTP\/1\.1/u.exec(request);
      if (!match) {
        socket.destroy();
        return;
      }
      tunnels.push(match[1]);
      const [host, port] = match[1].split(':');
      const upstream = net.connect(Number(port), host, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(chunk.slice(request.indexOf('\r\n\r\n') + 4));
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      upstream.on('error', () => socket.destroy());
    });
    socket.on('error', () => {});
  });
  return { server, tunnels };
}

test('a request resolved to a proxy really travels through it', async () => {
  const origin = http.createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ code: 0, path: request.url }));
  });
  await new Promise((resolve) => origin.listen(0, '127.0.0.1', resolve));
  const proxy = startConnectProxy();
  await new Promise((resolve) => proxy.server.listen(0, '127.0.0.1', resolve));

  const originPort = origin.address().port;
  const proxyPort = proxy.server.address().port;
  const fetch = createMimoExchangeFetch({
    env: {},
    session: { resolveProxy: async (url) => (String(url).includes(`:${originPort}`) ? `PROXY 127.0.0.1:${proxyPort}` : 'DIRECT') }
  });
  try {
    const response = await fetch(`http://127.0.0.1:${originPort}/api/user/xiaomi/me`, { redirect: 'manual' });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.path, '/api/user/xiaomi/me', 'the request arrived at the origin through the tunnel');
    assert.deepEqual(proxy.tunnels, [`127.0.0.1:${originPort}`]);
  } finally {
    origin.close();
    proxy.server.close();
  }
});
