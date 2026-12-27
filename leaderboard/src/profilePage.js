import { HttpError } from './http.js';

// A login can remain on a previous owner's row until they sign in again.
// Check for ambiguity before filtering out hidden accounts.
export async function profilePage(url, env, cacheHeaders) {
  const root = new URL('../u/', env.SITE_URL);
  const path = url.pathname;
  const login = path.slice(root.pathname.length).replace(/\/$/, '');
  if (!path.startsWith(root.pathname) || !/^[a-z0-9][a-z0-9_-]{0,49}$/i.test(login)) {
    throw new HttpError(404, 'not_found');
  }
  if (path.endsWith('/')) {
    url.pathname = path.slice(0, -1);
    return Response.redirect(url.href, 308);
  }
  const { results } = await env.LEADERBOARD.prepare(
    "SELECT id, login, status, all_t, by_month <> '{}' AS shared FROM accounts WHERE login_key = ? LIMIT 2"
  ).bind(login.toLowerCase()).all();
  const [account] = results;
  if (results.length !== 1 || account.status !== 'ok' || !account.shared) {
    return new Response('Profile not found', { status: 404, headers: { 'cache-control': 'no-store' } });
  }

  // Only fetch the configured public shell. Never forward cookies, request
  // headers, query strings or the origin's cache lifetime to a profile.
  const page = await fetch(env.SITE_URL, { redirect: 'manual', signal: AbortSignal.timeout(10000) }).catch(() => null);
  if (page?.status !== 200 || !/^text\/html\b/i.test(page.headers.get('content-type'))) {
    throw new HttpError(502, 'website_unavailable');
  }
  const canonical = new URL(account.login, root).href;
  const title = `@${account.login} · Token Monitor`;
  const description = `${account.all_t.toLocaleString('en-US')} total tokens · View @${account.login} on the Token Monitor leaderboard.`;
  const attribute = (key, value) => ({ element(node) { node.setAttribute(key, value); } });
  const rewrite = new globalThis.HTMLRewriter()
    .on('html', attribute('data-profile-id', String(account.id)))
    .on('title', { element(node) { node.setInnerContent(title); } })
    .on('meta[property="og:title"]', attribute('content', title))
    .on('meta[name="description"], meta[property="og:description"]', attribute('content', description))
    .on('meta[property="og:url"]', attribute('content', canonical))
    .on('link[rel="canonical"]', attribute('href', canonical));
  return rewrite.transform(new Response(page.body, { headers: {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...cacheHeaders()
  } }));
}
