'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '../../leaderboard');
const load = (file) => import(pathToFileURL(path.join(ROOT, 'src', file)).href);

// The part of the D1 API the service uses, over an in-memory SQLite database.
function createD1() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = path.join(ROOT, 'migrations');
  for (const file of fs.readdirSync(migrations).sort()) sqlite.exec(fs.readFileSync(path.join(migrations, file), 'utf8'));
  const written = { rows: 0 };
  let roundTrips = 0;
  const statement = (sql, values = []) => {
    const run = () => {
      const prepared = sqlite.prepare(sql);
      if (/^\s*SELECT|\bRETURNING\b/i.test(sql)) return { results: prepared.all(...values).map(row => ({ ...row })), meta: { changes: 0 } };
      const { changes } = prepared.run(...values);
      written.rows += Number(changes);
      return { results: [], meta: { changes: Number(changes) } };
    };
    const execute = () => {
      roundTrips++;
      return run();
    };
    return {
      bind: (...next) => statement(sql, next),
      runSync: run,
      run: async () => execute(),
      all: async () => execute(),
      raw: async () => execute().results.map(Object.values),
      first: async () => execute().results[0] ?? null
    };
  };
  return {
    sqlite, written,
    get roundTrips() { return roundTrips; },
    prepare: (sql) => statement(sql),
    async batch(statements) {
      roundTrips++;
      sqlite.exec('BEGIN');
      try {
        const results = statements.map(item => item.runSync());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    }
  };
}

const ORIGIN = 'https://board.example';
const device = (letter) => letter.repeat(32);

// A running service with a fake GitHub. `t` restores fetch and the clock.
async function createService(t, { now = '2026-12-23T12:00:00Z' } = {}) {
  const [{ default: worker }, { rebuildBoards }] = await Promise.all([load('index.js'), load('boards.js')]);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) });
  const db = createD1();
  const env = { LEADERBOARD: db, SESSION_SECRET: 'session', MAINTAINER_ID: '99', SERVICE_URL: ORIGIN, SITE_URL: 'https://site.example/leaderboard/', GITHUB_CLIENT_ID: 'client', GITHUB_CLIENT_SECRET: 'secret' };
  const cacheCalls = [];
  const background = [];
  const ctx = { waitUntil(work) { background.push(work); }, cache: {
    async purge(options) { cacheCalls.push(options); return { success: true, errors: [] }; }
  } };
  let gitHubUser = null;
  let gitHubChallenge = '';
  // Messages the service sent to Discord. Set `status` to make Discord refuse them.
  const discord = { sent: [], status: 204 };
  // LiteLLM's public price list, for the daily job.
  const prices = { catalog: {}, status: 200 };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === env.DISCORD_WEBHOOK_URL) {
      discord.sent.push(JSON.parse(init.body));
      const { during } = discord;
      delete discord.during;
      await during?.();
      return new Response(null, { status: discord.status });
    }
    if (String(url).includes('model_prices')) return Response.json(prices.catalog, { status: prices.status });
    if (!String(url).includes('access_token')) return Response.json(gitHubUser);
    const { code_verifier: verifier } = JSON.parse(init.body);
    const fits = crypto.createHash('sha256').update(verifier).digest('base64url') === gitHubChallenge;
    return Response.json(fits ? { access_token: 'gh' } : { error: 'bad_verification_code' });
  });

  async function call(method, pathname, { key, body, headers = {} } = {}) {
    const response = await worker.fetch(new Request(ORIGIN + pathname, {
      method,
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) })
    }), env, ctx);
    const text = await response.text();
    const isJson = (response.headers.get('content-type') || '').includes('json');
    return { status: response.status, headers: response.headers, text, body: isJson && text ? JSON.parse(text) : null };
  }

  // The same service as a fetch function, for the App side to talk to.
  const appFetch = (url, init) => worker.fetch(new Request(url, init), env, ctx);

  // Browser side: signs in with GitHub starting from `pathname`, returns the cookies.
  async function signIn(pathname, user) {
    gitHubUser = user;
    const start = await call('GET', pathname);
    const asked = new URL(start.headers.get('location')).searchParams;
    const state = asked.get('state');
    if (asked.get('code_challenge_method') === 'S256') gitHubChallenge = asked.get('code_challenge');
    const stateCookie = start.headers.get('set-cookie').split(';')[0];
    const back = await call('GET', `/auth/callback?code=x&state=${encodeURIComponent(state)}`, { headers: { cookie: stateCookie } });
    return { back, cookie: back.headers.getSetCookie().find(value => value.startsWith('tm_session=')).split(';')[0] };
  }

  // App side: what the App puts in the browser, and the secret it keeps.
  function startLogin(source) {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const query = new URLSearchParams({ port: '51004', state: 'app-state-0123456789',
      challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), source });
    return { verifier, path: `/login?${query}` };
  }

  // Signs in up to the answer with the upload key, which an App may never receive.
  async function token(id, login, source, name = '', choice = {}) {
    const { verifier, path: loginPath } = startLogin(source);
    const { cookie } = await signIn(loginPath, { id, login, name });
    const done = await call('POST', loginPath, { headers: { cookie, origin: ORIGIN } });
    const code = new URL(done.headers.get('location')).searchParams.get('code');
    return (await call('POST', '/v1/token', { body: { code, verifier, ...choice } })).body.key;
  }

  // Like the App, which reads its account as soon as it has the key.
  async function join(...who) {
    const key = await token(...who);
    await call('GET', '/v1/me', { key });
    return key;
  }

  // The maintainer opens an account's review page and presses a button on it.
  async function review(id, button) {
    const { cookie } = await signIn('/review', { id: 99, login: 'maintainer' });
    const opened = await call('GET', `/review/${id}`, { headers: { cookie } });
    const field = (name) => new RegExp(`name="${name}" value="([^"]*)"`).exec(opened.text)[1].replace(/&#(\d+);/g, (_, code) => String.fromCharCode(code));
    const press = (action) => call('POST', `/review/${id}`, { headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
      body: String(new URLSearchParams({ id: field('id'), reasons: field('reasons'), action })) });
    return { cookie, opened, press, ...(button ? { answer: await press(button) } : {}) };
  }

  // Runs `work` right 'before' or 'after' the next batch, as if it arrived during another request.
  function interrupt(when, work) {
    const { batch } = db;
    db.batch = async (statements) => {
      db.batch = batch;
      if (when === 'before') await work();
      const results = await batch(statements);
      if (when === 'after') await work();
      return results;
    };
  }

  return {
    db, env, cache: ctx.cache, cacheCalls, discord, prices, review, appFetch, call, signIn, startLogin, token, join, interrupt,
    upload: (key, sources, extra = {}) => call('POST', '/v1/usage', { key, body: { offset: 480, sources, ...extra } }),
    // One run of a scheduled job, as Cloudflare starts it: every minute, or the given schedule.
    async tick(cron = '* * * * *') { worker.scheduled({ cron }, env, ctx); await Promise.all(background.splice(0)); },
    rebuild: () => rebuildBoards(env, Date.now()),
    advance: (seconds) => t.mock.timers.setTime(Date.now() + seconds * 1000)
  };
}

// One day in the upload format. tools: { id: tokens }, models: { id: tokens }.
// A tenth of the tokens is output and half is cache reads. The App reports no cost, so
// public prices apply.
function day(date, tools, models) {
  const row = (tokens) => [tokens, tokens / 10, tokens / 2, 0, 0, 0];
  const rows = (source, ...tail) => Object.fromEntries(Object.entries(source).map(([name, tokens]) => [name, [...row(tokens), ...tail]]));
  return { date, tools: rows(tools, 3), models: rows(models) };
}

// The same day as a synced device sends it after a month: the kinds of token are gone.
function dayWithoutParts(value, reported) {
  const rows = (source) => Object.fromEntries(Object.entries(source)
    .map(([name, [tokens, , , , , , ...tail]]) => [name, [tokens, 0, 0, 0, tokens, reported, ...tail]]));
  return { ...value, tools: rows(value.tools), models: rows(value.models) };
}

module.exports = { ORIGIN, createD1, createService, day, dayWithoutParts, device, load };
