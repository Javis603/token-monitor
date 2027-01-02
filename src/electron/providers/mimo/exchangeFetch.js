'use strict';

const { createOutboundFetch, resolveProxyConfig } = require('../../../shared/outboundFetch');

// Chromium answers with an ordered PAC route list: a direct route or one or
// more proxies followed by fallbacks. Preserve that order so an unreachable
// proxy behaves like Chromium instead of turning a valid `; DIRECT` fallback
// into an outage.
function parseProxyRoute(value) {
  if (!value || /^DIRECT$/i.test(value)) return { kind: 'direct', proxyUrl: '' };
  const socks5 = /^SOCKS5\s+(\S+)$/i.exec(value);
  if (socks5) return { kind: 'socks5', proxyUrl: `socks5://${socks5[1]}` };
  const match = /^(PROXY|HTTP|HTTPS)\s+(\S+)$/i.exec(value);
  if (!match) return { kind: 'unsupported', proxyUrl: '' };
  // `HTTPS host:port` means TLS to the proxy itself, which undici spells with an
  // `https://` proxy URL. Reading it as plain `http://` would fail against a
  // TLS-only proxy and look like an outage rather than a proxy problem.
  const scheme = /^HTTPS$/i.test(match[1]) ? 'https' : 'http';
  return { kind: 'http', proxyUrl: `${scheme}://${match[2]}` };
}

function parseProxyResolveResults(value) {
  const entries = String(value || '').split(';').map((entry) => entry.trim()).filter(Boolean);
  return (entries.length ? entries : ['DIRECT']).map(parseProxyRoute);
}

// Chromium cancels `redirect: 'manual'` with net::ERR_ABORTED, so the shared
// exchange keeps its own jar and uses this transport to inspect each hop.
// Explicit proxy environment settings win; otherwise each hop follows the
// system/PAC route Chromium resolves. The shared walker enforces HTTPS.
// `getRoute()` is read per hop because the app proxy setting (networkProxy.js)
// can change while this process-wide transport lives.
// Limits setup builds this transport for every user, so undici waits for a request.
function createMimoExchangeFetch({
  session,
  fetch: fetchImpl = (url, init) => require('undici').fetch(url, init),
  env = process.env,
  getRoute = () => ({ env, deps: {} }),
  envFetch
} = {}) {
  const agents = new Map();
  const agentFor = ({ kind, proxyUrl }) => {
    if (!agents.has(proxyUrl)) {
      const { ProxyAgent, Socks5ProxyAgent, buildConnector } = require('undici');
      const connect = buildConnector({});
      agents.set(proxyUrl, kind === 'socks5' ? new Socks5ProxyAgent(proxyUrl, {
        // The SOCKS dispatcher supplies URL.hostname, whose IPv6 literals
        // retain brackets. Node's socket connector expects a bare address.
        connect: (options, callback) => connect({
          ...options, hostname: options.hostname.replace(/^\[(.*)\]$/, '$1')
        }, callback)
      }) : new ProxyAgent(proxyUrl));
    }
    return agents.get(proxyUrl);
  };
  return async function mimoExchangeFetch(url, init = {}) {
    const route = getRoute();
    const configured = resolveProxyConfig(route.env);
    if (configured.httpProxy || configured.httpsProxy) {
      return (envFetch || createOutboundFetch(route.env, route.deps || {}))(url, init);
    }
    const routes = parseProxyResolveResults(await session.resolveProxy(String(url), { signal: init.signal }));
    let lastError = null;
    // One resolution per hop, deliberately: the proxy can differ per host under
    // a PAC script. Network failures advance through Chromium's ordered fallback
    // list; an HTTP response is the origin's answer and is returned immediately.
    for (const route of routes) {
      if (route.kind === 'unsupported') {
        lastError = new Error('MiMo exchange cannot use the resolved proxy');
        continue;
      }
      try {
        return await fetchImpl(url, route.proxyUrl ? { ...init, dispatcher: agentFor(route) } : init);
      } catch (error) {
        if (init.signal?.aborted) throw error;
        lastError = error;
      }
    }
    throw lastError || new Error('MiMo exchange has no usable proxy route');
  };
}

module.exports = { createMimoExchangeFetch, parseProxyResolveResults };
