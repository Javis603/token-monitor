import { handleMe } from './account.js';
import { accountPage, exchangeCode, gitHubCallback, joinedPage, loginPage, requireKey, webSignIn } from './auth.js';
import { PUBLIC_TAG, rebuildBoards } from './boards.js';
import { deskPage } from './desk.js';
import { HttpError, errorResponse, json, networkOf } from './http.js';
import { reportHeld } from './notify.js';
import { loadPrices, modelNames, updatePrices } from './prices.js';
import { getBoard, getMix, getPeople, getPerson, search } from './public.js';
import { handleUpload } from './upload.js';

// Workers Cache answers repeat reads without running this Worker, and runs it once
// when many people ask for the same thing. An answer lives as long as a ranking does.
// Do not keep it longer and count on a rebuild to refresh it: on the real service
// invalidate() from the scheduled job left answers from several rankings ago.
const PUBLIC_CACHE = { 'cache-control': 'public, max-age=60', 'cache-tag': PUBLIC_TAG };
// The daily one of the two schedules in wrangler.toml.
const PRICE_CRON = '40 19 * * *';

async function publicRoute(url, path, env, now) {
  const db = env.LEADERBOARD;
  const person = /^\/people\/([a-z\d][a-z\d_-]{0,49})$/i.exec(path)?.[1];
  let payload;
  if (path === '/board') payload = await getBoard(url, db, now);
  else if (path === '/people') payload = await getPeople(url, db, now);
  else if (path === '/search') payload = await search(url, db);
  else if (path === '/tools' || path === '/models') payload = await getMix(url, db, path.slice(1));
  // Names the App may send as they are; it replaces every other model name first.
  else if (path === '/model-names') {
    await loadPrices(db);
    payload = { names: modelNames() };
  }
  else if (person) payload = await getPerson(person, db, now);
  else throw new HttpError(404, 'not_found');
  return json(200, payload, PUBLIC_CACHE);
}

async function route(request, env, ctx, now) {
  const url = new URL(request.url);
  const { pathname } = url;
  const { method } = request;
  if (method === 'OPTIONS') return json(200, {});

  if (pathname === '/login' && (method === 'GET' || method === 'POST')) return loginPage(request, env, now);
  if (pathname === '/signin' && method === 'GET') return webSignIn(request, env, now);
  if (pathname === '/auth/callback' && method === 'GET') return gitHubCallback(request, env, now);
  if (pathname === '/joined' && method === 'GET') return joinedPage(request, env, now);
  const account = /^\/account(?:\/(delete|sign-out))?$/.exec(pathname);
  if (account && method === (account[1] ? 'POST' : 'GET')) return accountPage(request, env, ctx, account[1], now);
  const desk = /^\/review(?:\/([\w-]{1,50}))?$/.exec(pathname);
  if (desk && (method === 'GET' || desk[1] && method === 'POST')) return deskPage(request, env, ctx, desk[1], now);

  if (!pathname.startsWith('/v1/')) throw new HttpError(404, 'not_found');
  const path = pathname.slice(3);
  if (path === '/usage' && method === 'POST') return json(200, await handleUpload(request, env, await requireKey(request, env.LEADERBOARD, now), now));
  if (path === '/token' && method === 'POST') return json(200, await exchangeCode(request, env, now));
  if (/^\/me(?:\/|$)/.test(path)) return json(200, await handleMe(request, env, ctx, await requireKey(request, env.LEADERBOARD, now), path.slice(3)));
  if (method !== 'GET') throw new HttpError(404, 'not_found');
  return publicRoute(url, path, env, now);
}

// Slows floods before they reach the database. Absent in tests.
async function withinLimit(request, env) {
  if (!env.LIMITER) return true;
  const { success } = await env.LIMITER.limit({ key: networkOf(request) });
  return success;
}

export default {
  async fetch(request, env, ctx) {
    try {
      if (!await withinLimit(request, env)) throw new HttpError(429, 'too_often', { retryAfter: 60 });
      return await route(request, env, ctx, Date.now());
    } catch (error) {
      return errorResponse(error);
    }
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
