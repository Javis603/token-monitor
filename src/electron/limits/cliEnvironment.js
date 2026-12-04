// @ts-check
'use strict';

const { execFile } = require('node:child_process');
const { isIP } = require('node:net');
const { promisify } = require('node:util');
const { cleanProxyUrl, resolveProxyConfig } = require('../../shared/outboundFetch');
const { effectiveAppProxy, normalizeProxyUrl } = require('../networkProxy');

const execFileAsync = promisify(execFile);
const PROXY_KEYS = ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'];
// Some clients support only literal hosts; include common loopback literals
// alongside the ranges understood by clients with CIDR support.
const LOCAL_BYPASS = ['localhost', '.localhost', '127.0.0.1', '127.0.0.0/8', '169.254.0.0/16', '::1', 'fe80::/10'];

/**
 * Read only the top-level settings from scutil. Scoped interfaces and PAC
 * can select different routes per destination and cannot be exported as env.
 * @param {string} output
 */
function parseMacSystemProxy(output) {
  const values = new Map(Array.from(output.matchAll(/^ {2}(\w+) : ([^\r\n]+)$/gm), ([, key, value]) => [key, value.trim()]));
  if (values.get('ProxyAutoConfigEnable') === '1' || values.get('ProxyAutoDiscoveryEnable') === '1') return null;
  /** @param {string} scheme */
  const proxyFor = (scheme) => {
    const host = values.get(`${scheme}Proxy`);
    const port = values.get(`${scheme}Port`);
    if (values.get(`${scheme}Enable`) !== '1' || !host || !port || !/^\d+$/.test(port) || Number(port) < 1) return '';
    return normalizeProxyUrl(`http://${isIP(host) === 6 ? `[${host}]` : host}:${port}`);
  };
  const httpProxy = proxyFor('HTTP');
  const httpsProxy = proxyFor('HTTPS');
  if (!httpProxy && !httpsProxy) return null;
  const list = /^ {2}ExceptionsList : <array> \{\r?\n([\s\S]*?)^ {2}\}/m.exec(output)?.[1] || '';
  const exceptions = Array.from(list.matchAll(/^ {4}\d+ : ([^\s,]+)\s*$/gm), ([, entry]) => entry.replace(/^\*\./, '.'));
  return { httpProxy, httpsProxy, noProxy: [...new Set([...exceptions, ...LOCAL_BYPASS])].join(',') };
}

/** @param {NodeJS.ProcessEnv} env @param {{httpProxy: string, httpsProxy: string, noProxy: string}} proxy @param {NodeJS.Platform} platform */
function withProxyEnvironment(env, proxy, platform) {
  const next = { ...env };
  for (const key of Object.keys(next)) {
    if (PROXY_KEYS.includes(key.toLowerCase())) delete next[key];
  }
  for (const [key, value] of [['http_proxy', proxy.httpProxy], ['https_proxy', proxy.httpsProxy], ['no_proxy', proxy.noProxy]]) {
    if (!value) continue;
    next[key.toUpperCase()] = value;
    // On Windows the names alias each other; POSIX CLIs differ in which case they read.
    if (platform !== 'win32') next[key] = value;
  }
  return next;
}

/**
 * @param {{getSettings: () => object, platform?: NodeJS.Platform, readMacProxy?: () => Promise<string>}} options
 */
function createLimitsCliEnvironment({
  getSettings,
  platform = process.platform,
  readMacProxy = async () => (await execFileAsync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 1000, maxBuffer: 64 * 1024 })).stdout
}) {
  /** @type {Promise<ReturnType<typeof parseMacSystemProxy>> | null} */
  let reading = null;

  /** @param {NodeJS.ProcessEnv} env @param {AbortSignal} [signal] */
  return async (env, signal) => {
    signal?.throwIfAborted();
    const inherited = resolveProxyConfig(env);
    let app = effectiveAppProxy(getSettings());
    let system = null;
    if (!app && !inherited.httpProxy && !inherited.httpsProxy && platform === 'darwin') {
      // Coalesce concurrent reads but pick up OS changes on the next refresh.
      reading ??= readMacProxy().then(parseMacSystemProxy, () => null).finally(() => { reading = null; });
      system = await reading;
      signal?.throwIfAborted();
      app = effectiveAppProxy(getSettings());
    }
    if (app) {
      const entries = app.bypass.flatMap(({ host, key, ip, port }) =>
        ip || host === '*' ? [key] : [key, `.${host}${port ? `:${port}` : ''}`]);
      const noProxy = entries.includes('*') ? '*' : [...new Set([...entries, ...LOCAL_BYPASS, ...(platform === 'win32' ? ['loopback'] : [])])].join(',');
      return withProxyEnvironment(env, { httpProxy: app.url, httpsProxy: app.url, noProxy }, platform);
    }
    // Let the CLI interpret its inherited scheme-specific variables and
    // ALL_PROXY. The Node HTTP transport's fallbacks can select another route.
    if (inherited.httpProxy || inherited.httpsProxy || !system) return env;
    const next = withProxyEnvironment(env, system, platform);
    // Keep each CLI's existing case preference when both spellings are set.
    for (const name of ['NO_PROXY', 'no_proxy']) {
      const bypass = cleanProxyUrl(env[name]) || inherited.noProxy;
      if (bypass) next[name] = bypass === '*' ? '*' : `${bypass},${system.noProxy}`;
    }
    return next;
  };
}

module.exports = { createLimitsCliEnvironment };
