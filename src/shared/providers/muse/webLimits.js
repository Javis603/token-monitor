'use strict';

// Subscription action discovery adapted from CodexBar.

const { normalizeLimitProvider } = require('../../limits/core');
const { errorWithStatus, statusForHttp } = require('../../limits/providerHelpers');
const { runWithProbeDeadline } = require('../../probeDeadline');

const ORIGIN = 'https://muse.ai';
const { BROWSER_USER_AGENT } = require('../../browserUserAgent');

function normalizeMuseWebCookieHeader(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value)) return '';
  const raw = value.trim().replace(/^cookie\s*:\s*/iu, '');
  const pairs = raw.split(';').map((part) => part.trim());
  if (!pairs.length || pairs.some((part) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+=[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/u.test(part))) return '';
  return pairs.join('; ');
}

function museWebCookie(env = process.env, options = {}) {
  return normalizeMuseWebCookieHeader(options.museWebCookie || env.TOKEN_MONITOR_MUSE_WEB_COOKIE || env.MUSE_WEB_COOKIE || '');
}

function invalidResponse() {
  return errorWithStatus('unavailable', 'Muse subscription response changed');
}

function parseMuseWebSubscription(text) {
  let sub;
  for (const line of text.split('\n')) {
    const match = /^[0-9a-f]+:(\{.*\})\s*$/u.exec(line);
    if (!match) continue;
    try {
      const row = JSON.parse(match[1]);
      if (row.success === true) sub = row.subscription;
    } catch { /* Other Flight rows are not subscription data. */ }
  }
  const percent = sub?.usage?.percentUsed;
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0) throw invalidResponse();
  const resetsAt = sub.usage.resetsAt;
  if (typeof resetsAt !== 'number' || resetsAt <= 0 || !Number.isFinite(new Date(resetsAt * 1000).getTime())) throw invalidResponse();
  const tokensLeft = (label) => typeof label === 'string' ? /\(([^()]+ tokens left)\)/u.exec(label)?.[1] || '' : '';
  const windows = [{
    productId: 'web', kind: 'weekly', label: 'Weekly', usedPercent: percent,
    windowMinutes: 10080, resetsAt: new Date(resetsAt * 1000).toISOString(),
    resetDescription: tokensLeft(sub.usageRowValueLabel)
  }];
  // Top-ups are micro-dollars, not raw token counts or part of the weekly quota.
  if (Number.isFinite(sub.topupBalance) && sub.topupBalance >= 0 && Number.isFinite(sub.topupTotal) && sub.topupTotal > 0) {
    windows.push({
      productId: 'web', kind: 'billing', metric: 'credits', label: 'Additional balance',
      remaining: sub.topupBalance / 1e6, currency: 'USD', showMeter: false,
      resetDescription: tokensLeft(sub.topupRowValueLabel)
    });
  }
  return { planLabel: typeof sub.tier?.name === 'string' ? sub.tier.name : '', windows };
}

const chunkPaths = (text) => [...new Set((text.match(/static\/(?:immutable\/)?chunks\/[\w~.-]+\.js/gu) || []).map((path) => `/_next/${path}`))];

function findActionId(bodies) {
  for (const body of bodies) {
    const id = /"([0-9a-f]{40,})",[^"]{0,200}"fetchSubscriptionAction"/u.exec(body)?.[1];
    if (id) return id;
  }
  return '';
}

async function fetchMuseWebLimits(options = {}, deps = {}) {
  const base = { provider: 'muse', source: 'web', updatedAt: new Date((deps.now || Date.now)()).toISOString(), windows: [] };
  const cookie = museWebCookie(deps.env || process.env, options);
  if (!cookie) return normalizeLimitProvider({ ...base, status: 'notConfigured' });
  // No portable account identity is present in this response; leave it unknown.
  const state = deps.providerRuntimeState;
  const cacheKey = 'muse:web:actionID';
  try {
    const parsed = await runWithProbeDeadline(async ({ signal }) => {
      const request = async (path, init = {}) => {
        signal.throwIfAborted();
        const response = await (deps.museWebFetch || deps.fetch || fetch)(`${ORIGIN}${path}`, {
          ...init, headers: { 'User-Agent': BROWSER_USER_AGENT, ...init.headers },
          credentials: 'omit', redirect: 'manual', signal
        });
        signal.throwIfAborted();
        const location = response.headers?.get?.('location') || '';
        // A rejected session gets the logged-out landing page with status 200.
        const loggedOut = response.headers?.get?.('x-matched-path') === '/oidc/logged-out';
        if (init.headers?.Cookie && (response.status === 401 || response.status === 403 || loggedOut || location.startsWith('https://auth.muse.ai/'))) {
          const challenge = response.headers?.get?.('cf-mitigated') === 'challenge';
          throw errorWithStatus(challenge ? 'unavailable' : 'unauthorized', 'Muse session rejected');
        }
        return { status: response.status, text: await response.text() };
      };
      const chunks = async (paths) => Promise.all(paths.map(async (path) => {
        try {
          const response = await request(path, { headers: { Accept: '*/*' } });
          return response.status === 200 ? response.text : '';
        } catch {
          signal.throwIfAborted();
          return '';
        }
      }));
      const discover = async () => {
        const page = await request('/', { headers: { Cookie: cookie, Accept: 'text/html' } });
        if (page.status !== 200) throw errorWithStatus(statusForHttp(page.status), 'Muse page unavailable');
        // Deploys move the action between page chunks and the lazy settings module,
        // so an early settings loader must not end the page-chunk scan.
        const paths = chunkPaths(page.text).slice(0, 192);
        let text = '';
        let loader;
        for (let i = 0; i < paths.length; i += 8) {
          const bodies = await chunks(paths.slice(i, i + 8));
          const id = findActionId(bodies);
          if (id) return id;
          if (loader) continue;
          text += '\n' + bodies.join('\n');
          if (text.length > 12 * 1024 * 1024) throw invalidResponse();
          const moduleId = /\.A\((\d+)\)\.then\(\(\{[^}]*Settings/u.exec(text)?.[1];
          loader = moduleId && new RegExp(`[,{\\[]${moduleId},\\w+=>\\{\\w+\\.v\\(\\w+=>Promise\\.all\\(\\[([^\\]]*)`).exec(text);
        }
        const settingsPaths = loader ? chunkPaths(loader[1]).slice(0, 32) : [];
        for (let i = 0; i < settingsPaths.length; i += 8) {
          const id = findActionId(await chunks(settingsPaths.slice(i, i + 8)));
          if (id) return id;
        }
        throw invalidResponse();
      };
      const post = (id) => request('/', {
        method: 'POST', body: JSON.stringify([{ includeAgreement: true }]),
        headers: {
          Cookie: cookie, Accept: 'text/x-component', 'Content-Type': 'text/plain;charset=UTF-8',
          'Next-Action': id, Origin: ORIGIN,
          'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty'
        }
      });
      let actionID = state?.get(cacheKey);
      let response = actionID ? await post(actionID) : null;
      // A redeployed muse.ai answers a stale action with 400, 404 or 409.
      const staleAction = (result) => [400, 404, 409].includes(result.status);
      if (!response || staleAction(response)) {
        state?.delete(cacheKey);
        actionID = await discover();
        response = await post(actionID);
        if (staleAction(response)) throw invalidResponse();
      }
      if (response.status !== 200) throw errorWithStatus(statusForHttp(response.status), 'Muse subscription unavailable');
      const result = parseMuseWebSubscription(response.text);
      signal.throwIfAborted();
      state?.set(cacheKey, actionID);
      return result;
    }, { signal: deps.signal, deadlineMs: deps.museWebFetchTimeoutMs || 20000 });
    return normalizeLimitProvider({ ...base, ...parsed, status: 'ok' });
  } catch (error) {
    return normalizeLimitProvider({ ...base, status: ['unauthorized', 'sourceRateLimited'].includes(error?.status) ? error.status : 'unavailable' });
  }
}

module.exports = { normalizeMuseWebCookieHeader, museWebCookie, parseMuseWebSubscription, fetchMuseWebLimits };
