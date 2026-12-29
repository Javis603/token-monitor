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

const signedIn = (handler) => async (call) => json(200, await handler(call, await requireKey(call.request, call.env.LEADERBOARD, call.now)));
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

async function route(request, env, ctx, now) {
  if (request.method === 'OPTIONS') return json(200, {});
  const url = new URL(request.url);
  if (env.SITE_URL && url.origin === new URL(env.SITE_URL).origin) {
    if (request.method !== 'GET' && request.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed', { allow: 'GET, HEAD' });
    return profilePage(url, env, now, () => publicCache(now), request.method);
  }
  // Non-website handlers (including sign-in) continue to handle HEAD as GET.
  if (request.method === 'HEAD') request = new Request(request, { method: 'GET' });
  const [address, methods, handle] = ROUTES.find(([pattern]) => pattern.test(url.pathname)) || [];
  if (!handle) throw new HttpError(404, 'not_found');
  if (!methods.split(' ').includes(request.method)) {
    throw new HttpError(405, 'method_not_allowed', { allow: methods.replace('GET', 'GET HEAD').replaceAll(' ', ', ') });
  }
  return handle({ request, env, ctx, now, url, part: address.exec(url.pathname)[1] });
}

// Slows floods before they reach the database. Absent in tests.
async function withinLimit(request, env) {
  if (!env.LIMITER) return true;
  const { success } = await env.LIMITER.limit({ key: networkOf(request) });
  return success;
}

// Keep cron and the upgrade route on the same rollout switch.
const socketsEnabled = env => env.RANKINGS && env.RANKING_SOCKET === '1';

export async function answer(request, env, ctx) {
  try {
    if (!await withinLimit(request, env)) throw new HttpError(429, 'too_often', { retryAfter: 60 });
    if (socketsEnabled(env) && request.method === 'GET' && request.headers.get('upgrade')?.toLowerCase() === 'websocket'
      && new URL(request.url).pathname === '/v1/socket'
      && (!env.SITE_URL || new URL(request.url).origin !== new URL(env.SITE_URL).origin)) {
      // Only accept a desktop with a current key. Upgrading must not activate
      // pending device choices. Each private call rechecks the key as usual.
      const key = bearer(request);
      if (!key || !await env.LEADERBOARD.prepare('SELECT 1 FROM keys WHERE hash = ?').bind(await sha256(key)).first()) {
        throw new HttpError(401, 'signed_out');
      }
      const headers = new Headers(request.headers);
      headers.delete('authorization');
      return env.RANKINGS.getByName('public').fetch(new Request(request, { headers }));
    }
    return await route(request, env, ctx, Date.now());
  } catch (error) {
    return errorResponse(error);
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
    ctx.waitUntil(socketsEnabled(env) ? env.RANKINGS.getByName('public').publish() : rebuildBoards(env, Date.now()));
    ctx.waitUntil(reportHeld(env));
  }
};
