import { profilePage } from './profilePage.js';
import { handleMe } from './account.js';
import { accountPage, exchangeCode, gitHubCallback, joinedPage, loginPage, requireKey, signOut, webSignIn } from './auth.js';
import { BOARD_FORMAT, PUBLIC_TAG, rebuildBoards } from './boards.js';
import { deskPage } from './desk.js';
import { HttpError, bearer, errorResponse, json, networkOf, sha256 } from './http.js';
import { reportHeld } from './notify.js';
import { loadPrices, modelNames, updatePrices } from './prices.js';
import { getBoard, getMix, getPeople, getPerson, githubProfile, search } from './public.js';
import { handleUpload } from './upload.js';

// A read started before a deletion can finish after the purge. Count the read
// against the minute promised on leaving, including background revalidation.
function publicCache(started, builtAt, interval = 60_000, toolsBuiltAt) {
  const now = Date.now();
  const remaining = 60 - Math.ceil((now - started) / 1000);
  if (remaining <= 0) return {};
  // A ranking read just before the next publication must not start a new
  // minute in cache. Never revalidate a previous ranking in the background.
  if (builtAt !== undefined) {
    if (!builtAt) return {};
    // Keep simultaneous readers off D1 while the next build is late.
    // Bundled tools must expire at their own publication boundary too.
    const deadline = Math.min(builtAt + interval, toolsBuiltAt ? toolsBuiltAt + 300_000 : Infinity);
    const seconds = Math.floor((deadline - now) / 1000);
    const fresh = Math.min(remaining, seconds > 0 ? seconds : 5);
    return { 'cache-control': `public, max-age=${fresh}, stale-if-error=0`, 'cache-tag': PUBLIC_TAG };
  }
  const fresh = Math.min(30, remaining);
  // Workers Cache can otherwise serve stale data indefinitely on a failed fill.
  const stale = remaining - fresh;
  const background = stale ? `, stale-while-revalidate=${stale}` : '';
  return { 'cache-control': `public, max-age=${fresh}${background}, stale-if-error=${stale}`, 'cache-tag': PUBLIC_TAG };
}

// The daily one of the two schedules in wrangler.toml.
const PRICE_CRON = '40 19 * * *';

const signedIn = (handler) => async (call) => json(200, await handler(call, await requireKey(call.request, call.env.LEADERBOARD, call.now, call.sessionHash)));
const publicRead = (handler) => async ({ url, env, now, part }) => {
  const result = await handler(url, env.LEADERBOARD, now, part);
  // Two readers can return on either side of a rebuild in the same minute.
  // Explicit refreshes keep json()'s no-store default.
  const interval = part === 'tools' || part === 'models' ? 300_000 : 60_000;
  const headers = url.searchParams.get('refresh') === '1' ? {} : publicCache(now, result.builtAt, interval, result.toolMix?.builtAt);
  if (handler === getBoard && result.builtAt !== null) headers['x-board-format'] = BOARD_FORMAT;
  return json(200, result, headers);
};

function accountId(part) {
  const id = Number(part);
  if (!Number.isSafeInteger(id)) throw new HttpError(404, 'not_found');
  return id;
}

// Each address, the methods it takes and what answers it. `part` is what its pattern picks out.
const ROUTES = [
  [/^\/github\/([1-9]\d*)$/, 'GET', ({ part, env }) => githubProfile(accountId(part), env.LEADERBOARD)],
  [/^\/login$/, 'GET POST', ({ request, env, now }) => loginPage(request, env, now)],
  [/^\/signin$/, 'GET', ({ request, env, now }) => webSignIn(request, env, now)],
  [/^\/auth\/callback$/, 'GET', ({ request, env, now }) => gitHubCallback(request, env, now)],
  [/^\/joined$/, 'GET', ({ request, env, now }) => joinedPage(request, env, now)],
  [/^\/account$/, 'GET', ({ request, env, ctx, now }) => accountPage(request, env, ctx, '', now)],
  [/^\/account\/(delete|sign-out)$/, 'POST', ({ request, env, ctx, now, part }) => accountPage(request, env, ctx, part, now)],
  [/^\/review$/, 'GET', ({ request, env, ctx, now }) => deskPage(request, env, ctx, null, now)],
  [/^\/review\/([1-9]\d*)$/, 'GET POST', ({ request, env, ctx, now, part }) => deskPage(request, env, ctx, accountId(part), now)],
  [/^\/v1\/usage$/, 'POST', signedIn(({ request, env, now }, key) => handleUpload(request, env, key, now))],
  [/^\/v1\/token$/, 'POST DELETE', async ({ request, env, now }) => json(200, request.method === 'POST'
    ? await exchangeCode(request, env, now)
    : await signOut(request, env.LEADERBOARD))],
  [/^\/v1\/me$/, 'GET PATCH DELETE', signedIn(({ request, env, ctx }, key) => handleMe(request, env, ctx, key))],
  [/^\/v1\/board$/, 'GET', publicRead(getBoard)],
  [/^\/v1\/people$/, 'GET', publicRead(getPeople)],
  [/^\/v1\/profiles\/([1-9]\d*)$/, 'GET', publicRead((_url, db, now, part) => getPerson(accountId(part), db, now))],
  [/^\/v1\/search$/, 'GET', publicRead(search)],
  [/^\/v1\/(tools|models)$/, 'GET', publicRead((url, db, _now, kind) => getMix(url, db, kind))],
  // Names the App may send as they are; it replaces every other model name first.
  [/^\/v1\/model-names$/, 'GET', publicRead(async (_url, db) => {
    await loadPrices(db);
    return { names: modelNames() };
  })]
];

async function route(request, env, ctx, now, network, sessionHash) {
  if (request.method === 'OPTIONS') return json(200, {});
  const url = new URL(request.url);
  if (env.SITE_URL && url.origin === new URL(env.SITE_URL).origin) {
    if (request.method !== 'GET' && request.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed', { allow: 'GET, HEAD' });
    return profilePage(url, env, now, () => publicCache(now), request.method);
  }
  if (url.pathname === '/v1/session' && request.method === 'GET' && env.SESSIONS
    && request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
    // An upgrade must not activate a pending device choice. Only private
    // operations use requireKey, which also checks for revocation on every call.
    const key = bearer(request);
    if (!key || key.length > 256) throw new HttpError(401, 'signed_out');
    const hash = await sha256(key);
    const owner = await env.LEADERBOARD.prepare('SELECT account_id FROM keys WHERE hash = ?').bind(hash).first();
    if (!owner) throw new HttpError(401, 'signed_out');
    const session = env.SESSIONS.getByName(String(owner.account_id), { locationHint: 'apac' });
    return session.fetch('https://desktop.invalid/', {
      headers: { upgrade: 'websocket', 'x-key-hash': hash, 'x-network': network }
    });
  }
  // Non-website handlers (including sign-in) continue to handle HEAD as GET.
  if (request.method === 'HEAD') request = new Request(request, { method: 'GET' });
  const [address, methods, handle] = ROUTES.find(([pattern]) => pattern.test(url.pathname)) || [];
  if (!handle) throw new HttpError(404, 'not_found');
  if (!methods.split(' ').includes(request.method)) {
    throw new HttpError(405, 'method_not_allowed', { allow: methods.replace('GET', 'GET HEAD').replaceAll(' ', ', ') });
  }
  return handle({ request, env, ctx, now, url, sessionHash, part: address.exec(url.pathname)[1] });
}

async function answer(request, env, ctx, connection) {
  try {
    // Share the rate-limit key without retaining an IP in the socket attachment.
    const network = connection?.network ?? await sha256(networkOf(request));
    if (env.LIMITER && !(await env.LIMITER.limit({ key: network })).success) {
      throw new HttpError(429, 'too_often', { retryAfter: 60 });
    }
    return await route(request, env, ctx, Date.now(), network, connection?.hash);
  } catch (error) {
    return errorResponse(error);
  }
}

// One hibernating object per account. A socket belongs to one device and
// supports exactly two operations. Paths and headers never come from frames.
export class DesktopSessions {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  fetch(request) {
    const [client, server] = Object.values(new globalThis.WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ hash: request.headers.get('x-key-hash'), network: request.headers.get('x-network') });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket, frame) {
    if (typeof frame !== 'string' || (frame !== 'me' && !frame.startsWith('usage '))) return socket.close(1008, 'invalid operation');
    if (frame.length > 192 * 1024 + 6) return socket.close(1009, 'upload too large');
    const request = frame === 'me' ? new Request('https://desktop.invalid/v1/me')
      : new Request('https://desktop.invalid/v1/usage', { method: 'POST', body: frame.slice(6) });
    const response = await answer(request, this.env, this.ctx, socket.deserializeAttachment());
    const text = await response.text();
    if (socket.readyState !== 1) return;
    socket.send(JSON.stringify({ status: response.status, text, retry: response.headers.get('retry-after') }));
    if (response.status === 401) socket.close(1008, 'signed out');
  }

  webSocketClose(socket, code) {
    if (code !== 1006) socket.close();
  }
}

export default {
  async fetch(request, env, ctx) {
    const response = await answer(request, env, ctx);
    return request.method === 'HEAD' ? new Response(null, response) : response;
  },
  scheduled(controller, env, ctx) {
    if (controller.cron === PRICE_CRON) {
      ctx.waitUntil(updatePrices(env.LEADERBOARD, Date.now()));
      return;
    }
    ctx.waitUntil(rebuildBoards(env, Date.now()));
    ctx.waitUntil(reportHeld(env));
  }
};
