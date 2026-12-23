import { handleAdmin, handleMe } from './account.js';
import { accountPage, claimPairing, gitHubCallback, pairPage, startPairing } from './auth.js';
import { rebuildBoards } from './boards.js';
import { HttpError, errorResponse, json } from './http.js';
import { getBoard, getMix, getPeople, getPerson, search } from './public.js';
import { handleUpload } from './upload.js';

// Deleted people must disappear quickly, so shared caches keep a page for a minute.
const PUBLIC_CACHE = { 'cache-control': 'public, max-age=60' };

async function publicRoute(request, url, path, env, ctx, now) {
  const cache = globalThis.caches?.default;
  const cached = await cache?.match(request);
  if (cached) return cached;
  const db = env.LEADERBOARD;
  const person = /^\/people\/([a-z\d][a-z\d_-]{0,49})$/i.exec(path)?.[1];
  let payload;
  if (path === '/board') payload = await getBoard(url, db, now);
  else if (path === '/people') payload = await getPeople(url, db, now);
  else if (path === '/search') payload = await search(url, db);
  else if (path === '/tools' || path === '/models') payload = await getMix(url, db, path.slice(1));
  else if (person) payload = await getPerson(person, db, now);
  else throw new HttpError(404, 'not_found');
  const response = json(200, payload, PUBLIC_CACHE);
  if (cache) ctx.waitUntil(cache.put(request, response.clone()));
  return response;
}

async function route(request, env, ctx, now) {
  const url = new URL(request.url);
  const { pathname } = url;
  const { method } = request;
  if (method === 'OPTIONS') return json(200, {});

  const pairing = /^\/pair\/([a-f0-9]{32})$/.exec(pathname)?.[1];
  if (pairing && (method === 'GET' || method === 'POST')) return pairPage(request, env, pairing, now);
  if (pathname === '/auth/callback' && method === 'GET') return gitHubCallback(request, env, now);
  const account = /^\/account(?:\/(delete|sign-out))?$/.exec(pathname);
  if (account && method === (account[1] ? 'POST' : 'GET')) return accountPage(request, env, account[1], now);

  if (!pathname.startsWith('/v1/')) throw new HttpError(404, 'not_found');
  const path = pathname.slice(3);
  if (path === '/usage' && method === 'POST') return json(200, await handleUpload(request, env, now));
  if (path === '/pair' && method === 'POST') return json(200, await startPairing(request, env, now));
  const claim = /^\/pair\/([a-f0-9]{32})\/claim$/.exec(path)?.[1];
  if (claim && method === 'POST') return claimPairing(request, env, claim, now);
  if (/^\/me(?:\/|$)/.test(path)) return json(200, await handleMe(request, env, path.slice(3)));
  if (path.startsWith('/admin/')) return json(200, await handleAdmin(request, env, path.slice(6)));
  if (method !== 'GET') throw new HttpError(404, 'not_found');
  return publicRoute(request, url, path, env, ctx, now);
}

// Slows floods before they reach the database. Absent in tests.
async function withinLimit(request, env) {
  if (!env.LIMITER) return true;
  const { success } = await env.LIMITER.limit({ key: request.headers.get('cf-connecting-ip') || 'unknown' });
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
    ctx.waitUntil(rebuildBoards(env, Date.now()));
  }
};
