// @ts-check
'use strict';

const { isIP } = require('node:net');
const { cleanProxyUrl, createOutboundFetch, resolveProxyConfig } = require('./outboundFetch');

const DEFAULT_CLAUDE_REQUIRED_EXIT_IP = '';
const CLAUDE_EXIT_IP_CACHE_TTL_MS = 60_000;
const CLAUDE_EXIT_IP_PROBE_TIMEOUT_MS = 5_000;
const BLOCKING_PROXY_URL = 'http://proxy.invalid:1';
const PROXY_ENV_KEYS = [
  'http_proxy', 'HTTP_PROXY',
  'https_proxy', 'HTTPS_PROXY',
  'all_proxy', 'ALL_PROXY',
  'no_proxy', 'NO_PROXY'
];
const CLAUDE_EXIT_IP_PROBE_URLS = Object.freeze([
  'https://api.ipify.org',
  'https://ifconfig.me/ip',
  'https://icanhazip.com'
]);

/**
 * @typedef {Record<string, any>} ClaudeGuardSettings
 * @typedef {Record<string, any>} ClaudeGuardRoute
 * @typedef {(url: string, init?: any) => Promise<any>} ClaudeGuardTransport
 * @typedef {object} ClaudeGuardOptions
 * @property {ClaudeGuardSettings} [settings]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {(file: string) => boolean} [existsSync]
 * @property {string} [homedir]
 * @property {() => number} [now]
 * @property {number} [cacheTtlMs]
 * @property {ClaudeGuardTransport} [transport]
 * @property {number} [probeTimeoutMs]
 * @property {string[]} [probeUrls]
 * @property {AbortSignal} [signal]
 * @property {(route: ClaudeGuardRoute, env: NodeJS.ProcessEnv) => ClaudeGuardTransport} [createTransport]
 * @property {Record<string, any>} [transportDeps]
 */

class ClaudeExitIPGuardError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ actualExitIP?: string, requiredExitIP?: string, cause?: unknown }} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ClaudeExitIPGuardError';
    this.code = code;
    this.status = 'unavailable';
    if (details.actualExitIP !== undefined) this.actualExitIP = details.actualExitIP;
    if (details.requiredExitIP !== undefined) this.requiredExitIP = details.requiredExitIP;
    if (details.cause !== undefined) this.cause = details.cause;
  }
}

/** @param {unknown[]} values */
function firstConfigured(values) {
  for (const value of values) {
    const clean = cleanProxyUrl(value);
    if (clean) return clean;
  }
  return '';
}

/** @param {unknown} value */
function normalizeClaudeRequiredExitIP(value) {
  const raw = cleanProxyUrl(value);
  if (!raw || raw.toLowerCase() === 'off') return '';
  return raw;
}

/** @param {ClaudeGuardSettings} [settings] @param {NodeJS.ProcessEnv} [env] */
function resolveClaudeRequiredExitIP(settings = {}, env = process.env) {
  return normalizeClaudeRequiredExitIP(firstConfigured([
    settings.claudeRequiredExitIP,
    env?.CLAUDE_REQUIRED_EXIT_IP
  ]));
}

/** @param {unknown} value */
function parseClaudeProxyUrl(value) {
  const raw = cleanProxyUrl(value);
  if (!raw) return { url: '', error: '' };
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch (_) {
    return { url: '', error: 'proxy_invalid_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { url: '', error: 'proxy_unsupported_scheme' };
  }
  if (parsed.username || parsed.password) return { url: '', error: 'proxy_credentials_unsupported' };
  if (!parsed.hostname || (parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    return { url: '', error: 'proxy_invalid_url' };
  }
  return { url: `${parsed.protocol}//${parsed.host}`, error: '' };
}

/** @param {unknown} value */
function normalizeClaudeProxyUrl(value) {
  const parsed = parseClaudeProxyUrl(value);
  return parsed.error ? '' : parsed.url;
}

/** @param {unknown} input */
function isClaudeOutboundUrl(input) {
  const raw = typeof input === 'string' ? input : /** @type {{ url?: unknown } | null | undefined} */ (input)?.url;
  if (!raw) return false;
  let host;
  try {
    host = new URL(String(raw)).hostname.toLowerCase().replace(/\.$/, '');
  } catch (_) {
    return false;
  }
  return host === 'claude.ai' || host.endsWith('.claude.ai')
    || host === 'anthropic.com' || host.endsWith('.anthropic.com');
}

/** @param {ClaudeGuardSettings} [settings] @param {NodeJS.ProcessEnv} [env] */
function resolveClaudeProxyUrl(settings = {}, env = process.env) {
  return firstConfigured([
    settings.claudeProxyUrl,
    env?.CLAUDE_PROXY_URL
  ]);
}

/**
 * Resolve the route Claude traffic will take. A Claude-specific proxy wins;
 * the desktop app proxy is next; otherwise the ordinary environment proxy is
 * the route. Invalid explicit routes are marked rather than silently dropped.
 */
/** @param {ClaudeGuardSettings} [settings] @param {NodeJS.ProcessEnv} [env] */
function resolveClaudeProxyRoute(settings = {}, env = process.env) {
  const claudeRaw = resolveClaudeProxyUrl(settings, env);
  if (claudeRaw) {
    const parsed = parseClaudeProxyUrl(claudeRaw);
    return {
      source: 'claude',
      proxyUrl: parsed.error ? BLOCKING_PROXY_URL : parsed.url,
      invalid: Boolean(parsed.error),
      error: parsed.error,
      noProxy: '',
      signature: `claude:${claudeRaw}`
    };
  }

  const appRaw = cleanProxyUrl(settings.proxyUrl);
  if (appRaw) {
    const parsed = parseClaudeProxyUrl(appRaw);
    return {
      source: 'app',
      proxyUrl: parsed.error ? BLOCKING_PROXY_URL : parsed.url,
      invalid: Boolean(parsed.error),
      error: parsed.error,
      noProxy: String(settings.noProxy || ''),
      signature: `app:${appRaw}:${String(settings.noProxy || '')}`
    };
  }

  const envProxy = resolveProxyConfig(env);
  const proxied = Boolean(envProxy.httpProxy || envProxy.httpsProxy);
  return {
    source: proxied ? 'environment' : 'direct',
    proxyUrl: envProxy.httpsProxy || envProxy.httpProxy || '',
    invalid: false,
    error: '',
    noProxy: envProxy.noProxy || '',
    envProxy,
    signature: `env:${JSON.stringify(envProxy)}`
  };
}

/** @param {NodeJS.ProcessEnv} env */
function stripProxyEnvironment(env) {
  const next = { ...env };
  for (const key of Object.keys(next)) {
    if (PROXY_ENV_KEYS.includes(key) || PROXY_ENV_KEYS.map((name) => name.toLowerCase()).includes(key.toLowerCase())) {
      delete next[key];
    }
  }
  return next;
}

/** @param {ClaudeGuardRoute} route @param {NodeJS.ProcessEnv} [env] */
function proxyEnvironmentForRoute(route, env = process.env) {
  if (route.source !== 'claude' && route.source !== 'app') return env;
  const next = stripProxyEnvironment(env);
  next.http_proxy = route.proxyUrl;
  next.https_proxy = route.proxyUrl;
  next.no_proxy = route.noProxy || '';
  return next;
}

/**
 * Apply the Claude-only proxy to a CLI child environment. Other providers are
 * deliberately untouched. An invalid configured route uses the blocking proxy
 * rather than ever falling back to a direct connection.
 */
function withClaudeCliProxyEnvironment(env = process.env, settings = {}, _platform = process.platform) {
  const route = resolveClaudeProxyRoute(settings, env);
  if (route.source !== 'claude') return env;
  const next = stripProxyEnvironment(env);
  // POSIX CLIs disagree about which spelling they read. Windows aliases the
  // two, so both are set on every platform. `_platform` stays in the signature
  // because callers already pass it.
  void _platform;
  for (const key of ['http_proxy', 'https_proxy', 'all_proxy']) {
    next[key] = route.proxyUrl;
    next[key.toUpperCase()] = route.proxyUrl;
  }
  return next;
}

/** @param {ClaudeGuardOptions} [options] */
function assertClaudeHostAllowed({ settings = {}, env = process.env } = {}) {
  if (
    env?.CLAUDE_MONITOR_DISABLED === '1'
    || env?.TOKEN_MONITOR_DISABLE_CLAUDE_LIMITS === '1'
    || settings.claudeOutboundDisabled === true
  ) {
    throw new ClaudeExitIPGuardError(
      'claude_outbound_disabled',
      'Claude outbound requests are disabled on this host',
      { requiredExitIP: resolveClaudeRequiredExitIP(settings, env) }
    );
  }
}

const successCache = new Map();

/** @param {ClaudeGuardRoute} route @param {string} requiredExitIP */
function cacheKey(route, requiredExitIP) {
  return `${route.signature}\n${requiredExitIP}`;
}

/** @param {any} response */
function responseText(response) {
  if (!response || typeof response.text !== 'function') return Promise.resolve('');
  return response.text();
}

/** @param {string} url @param {ClaudeGuardTransport} transport @param {number} timeoutMs @param {AbortSignal} [signal] */
async function probeExitIP(url, transport, timeoutMs, signal) {
  const controller = new AbortController();
  const signals = [controller.signal];
  if (signal) signals.push(signal);
  const combined = signals.length > 1 ? AbortSignal.any(signals) : controller.signal;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await transport(url, { signal: combined });
    if (!response?.ok) throw new Error(`exit IP probe returned ${response?.status || 'no response'}`);
    const text = (await responseText(response)).trim();
    if (isIP(text) === 0) throw new Error('exit IP probe returned a non-IP response');
    return text;
  } finally {
    clearTimeout(timer);
  }
}

/** @param {ClaudeGuardRoute} route @param {NodeJS.ProcessEnv} env @param {ClaudeGuardOptions} options */
function defaultGuardTransport(route, env, options) {
  if (typeof options.createTransport === 'function') return options.createTransport(route, env);
  const fetchFn = createOutboundFetch(proxyEnvironmentForRoute(route, env), options.transportDeps || {});
  return (/** @type {string} */ url, /** @type {RequestInit} */ init) => fetchFn(url, init);
}

/**
 * Fail-closed guard for every Claude network request and Claude CLI launch.
 * Successful egress-IP observations are cached for sixty seconds per exact
 * proxy route and required IP; failures are never cached.
 */
/** @param {ClaudeGuardOptions} [options] */
async function assertClaudeOutboundAllowed(options = {}) {
  const settings = options.settings || {};
  const env = options.env || process.env;
  assertClaudeHostAllowed({
    settings,
    env
  });

  const requiredExitIP = resolveClaudeRequiredExitIP(settings, env);
  const route = resolveClaudeProxyRoute(settings, env);
  if (route.invalid) {
    throw new ClaudeExitIPGuardError(
      route.error || 'proxy_invalid_url',
      'Claude proxy URL is invalid; outbound Claude traffic is blocked',
      { requiredExitIP }
    );
  }
  if (!requiredExitIP) {
    return { allowed: true, skipped: true, requiredExitIP: '', proxySource: route.source };
  }
  if (isIP(requiredExitIP) === 0) {
    throw new ClaudeExitIPGuardError(
      'invalid_required_exit_ip',
      `Claude required exit IP is not an IP address: ${requiredExitIP}`,
      { requiredExitIP }
    );
  }

  const now = options.now || Date.now;
  const ttlMs = typeof options.cacheTtlMs === 'number' && Number.isFinite(options.cacheTtlMs) ? options.cacheTtlMs : CLAUDE_EXIT_IP_CACHE_TTL_MS;
  const key = cacheKey(route, requiredExitIP);
  const hit = successCache.get(key);
  const nowMs = now();
  if (hit && nowMs - hit.checkedAt <= ttlMs) {
    return { ...hit.result, cached: true };
  }
  if (hit) successCache.delete(key);

  const transport = options.transport || defaultGuardTransport(route, env, options);
  const timeoutMs = typeof options.probeTimeoutMs === 'number' && Number.isFinite(options.probeTimeoutMs) ? options.probeTimeoutMs : CLAUDE_EXIT_IP_PROBE_TIMEOUT_MS;
  let lastError = null;
  for (const url of options.probeUrls || CLAUDE_EXIT_IP_PROBE_URLS) {
    try {
      const actualExitIP = await probeExitIP(url, transport, timeoutMs, options.signal);
      if (actualExitIP !== requiredExitIP) {
        throw new ClaudeExitIPGuardError(
          'exit_ip_mismatch',
          `Claude exit IP mismatch: actual ${actualExitIP}, required ${requiredExitIP}`,
          { actualExitIP, requiredExitIP }
        );
      }
      const result = {
        allowed: true,
        skipped: false,
        cached: false,
        actualExitIP,
        requiredExitIP,
        proxySource: route.source
      };
      successCache.set(key, { checkedAt: now(), result });
      return result;
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'exit_ip_mismatch') throw error;
      lastError = error;
    }
  }

  throw new ClaudeExitIPGuardError(
    'exit_ip_probe_failed',
    `Claude exit IP could not be verified through the configured route; required ${requiredExitIP}`,
    { requiredExitIP, cause: lastError }
  );
}


/**
 * Fetch wrapper for non-Electron callers: Claude hosts take the Claude route
 * while every other URL keeps the ordinary environment route unchanged.
 */
/** @param {NodeJS.ProcessEnv} [env] @param {{ settings?: ClaudeGuardSettings, transportDeps?: Record<string, any> }} [options] */
function createClaudeRoutedFetch(env = process.env, { settings = {}, transportDeps = {} } = {}) {
  const ordinaryFetch = createOutboundFetch(env, transportDeps);
  const route = resolveClaudeProxyRoute(settings, env);
  if (route.source !== 'claude' && route.source !== 'app') {
    return (/** @type {any} */ input, /** @type {any} */ init) => ordinaryFetch(input, init);
  }
  const claudeFetch = createOutboundFetch(proxyEnvironmentForRoute(route, env), transportDeps);
  return (/** @type {any} */ input, /** @type {any} */ init) => isClaudeOutboundUrl(input) ? claudeFetch(input, init) : ordinaryFetch(input, init);
}

function resetClaudeExitIPGuardCache() {
  successCache.clear();
}

/** @param {Record<string, any>} [options] */
function guardSettingsFromOptions(options = {}) {
  return {
    claudeProxyUrl: options.claudeProxyUrl,
    claudeRequiredExitIP: options.claudeRequiredExitIP,
    claudeOutboundDisabled: options.claudeOutboundDisabled,
    proxyUrl: options.proxyUrl,
    noProxy: options.noProxy
  };
}

/** @param {Record<string, any>} [options] @param {Record<string, any>} [deps] */
function claudeGuardOptions(options = {}, deps = {}) {
  return {
    ...deps.claudeExitIPGuard,
    settings: {
      ...guardSettingsFromOptions(options),
      ...(deps.claudeExitIPGuard?.settings || {})
    },
    env: deps.env || process.env,
    signal: deps.signal
  };
}

/** @param {Record<string, any>} [deps] @param {Record<string, any>} [options] */
function withClaudeGuardDeps(deps = {}, options = {}) {
  return {
    ...deps,
    claudeGuardSettings: guardSettingsFromOptions(options)
  };
}

/** @param {Record<string, any>} [deps] */
function guardSettingsFromDeps(deps = {}) {
  return deps.claudeGuardSettings || {};
}

module.exports = {
  BLOCKING_PROXY_URL,
  CLAUDE_EXIT_IP_CACHE_TTL_MS,
  CLAUDE_EXIT_IP_PROBE_TIMEOUT_MS,
  CLAUDE_EXIT_IP_PROBE_URLS,
  DEFAULT_CLAUDE_REQUIRED_EXIT_IP,
  ClaudeExitIPGuardError,
  assertClaudeHostAllowed,
  assertClaudeOutboundAllowed,
  claudeGuardOptions,
  createClaudeRoutedFetch,
  guardSettingsFromDeps,
  isClaudeOutboundUrl,
  normalizeClaudeProxyUrl,
  normalizeClaudeRequiredExitIP,
  parseClaudeProxyUrl,
  proxyEnvironmentForRoute,
  resetClaudeExitIPGuardCache,
  resolveClaudeProxyRoute,
  resolveClaudeProxyUrl,
  resolveClaudeRequiredExitIP,
  withClaudeCliProxyEnvironment,
  withClaudeGuardDeps
};
