import test from "node:test";
import { runInNewContext } from "node:vm";
import view from "../src/electron/renderer/leaderboardView.js";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { addressOf, pinProfile, profileLogin } from "./scripts/leaderboardAddress.js";
import appText from "../src/electron/renderer/i18n.js";
import { addLeaderboardLink } from "./build-leaderboard.mjs";
import { TEXT } from "./scripts/leaderboardText.js";

const script = await readFile(new URL("scripts/leaderboard.js", import.meta.url), "utf8");
const keysIn = (pattern) => [...new Set([...script.matchAll(pattern)].map(match => match[1]))];

test("every language has all the wording the leaderboard page uses", () => {
  const own = Object.keys(TEXT.en).sort();
  for (const [language, text] of Object.entries(TEXT)) {
    assert.deepEqual(Object.keys(text).sort(), own, language);
    for (const key of own) assert.deepEqual(text[key].match(/\{\w+\}/g)?.sort(), TEXT.en[key].match(/\{\w+\}/g)?.sort(), `${language} ${key}`);
    for (const key of keysIn(/"((?:leaderboard|views|home|dashboard|trends)\.[\w.]+)"/g)) assert.ok(appText.MESSAGES[language][key], `${language} ${key}`);
  }
  for (const key of keysIn(/\bsay\("(\w+)"/g)) assert.ok(own.includes(key), key);
});

test("the header link sits before the guides at either depth", () => {
  assert.match(addLeaderboardLink('<a class="nav-docs-link" href="docs/">Docs</a>'), /^<a class="nav-docs-link" href="leaderboard\/"[^>]*>Leaderboard<\/a>\s+<a class="nav-docs-link" href="docs\/">/);
  assert.match(addLeaderboardLink('<a class="nav-docs-link" href="./" aria-current="page">Docs</a>'), /^<a class="nav-docs-link" href="\.\.\/leaderboard\/"/);
});

test("a build without a service address publishes no leaderboard", { skip: Boolean(process.env.TOKEN_MONITOR_LEADERBOARD_URL) }, async () => {
  await assert.rejects(access(new URL("../_site/leaderboard/", import.meta.url)));
  for (const page of ["index.html", "docs/app.html", "sitemap.xml"]) assert.ok(!(await readFile(new URL(`../_site/${page}`, import.meta.url), "utf8")).includes("leaderboard/"), page);
});

test("public links use the GitHub login while the selected account stays numeric", () => {
  const board = "https://javis-ai.com/token-monitor/leaderboard/";
  const state = { user: 42, login: "Javis603", period: "month", sort: "tokens", view: "people", scope: "all" };
  const profile = addressOf(state, board);
  assert.equal(profile, "/token-monitor/u/Javis603");
  assert.equal(profileLogin(profile), "Javis603");
  assert.equal(profileLogin("/token-monitor/u/123"), "123");
  assert.equal(profileLogin("/token-monitor/u/name/extra"), undefined);
  const selected = new URL(profile + "?lang=en", board).href;
  assert.equal(addressOf({ ...state, period: "week" }, selected), profile + "?period=week");
  assert.equal(addressOf({ ...state, user: null }, selected), "/token-monitor/leaderboard/?lang=en");
});

test("the leaderboard shell loads its assets from both board and profile paths", { skip: !process.env.TOKEN_MONITOR_LEADERBOARD_URL }, async () => {
  const html = await readFile(new URL("../_site/leaderboard/index.html", import.meta.url), "utf8");
  for (const file of ["leaderboard.css", "leaderboard.js"]) {
    assert.ok(html.includes(`"../leaderboard/${file}?v=`));
  }
});

test("pinProfile preserves an existing history ID and seeds a fresh entry with the server ID", () => {
  const tab = { state: { opened: true, id: 42 }, replaceState(entry) { this.state = entry; } };
  pinProfile(tab, 73);
  assert.deepEqual(tab.state, { opened: true, id: 42 });
  tab.state = null;
  pinProfile(tab, NaN);
  assert.equal(tab.state, null);
  pinProfile(tab, 73);
  assert.deepEqual(tab.state, { id: 73 });
});

test("share fonts ship together on demand with their license", { skip: !process.env.TOKEN_MONITOR_LEADERBOARD_URL }, async () => {
  const root = new URL("../_site/leaderboard/", import.meta.url);
  const entry = await readFile(new URL("leaderboard.js", root), "utf8");
  const chunk = entry.match(/import\("(\.\/leaderboardFonts-[\w-]+\.js)"\)/);
  assert.ok(chunk, "load the share font module through a dynamic import");
  const fonts = await readFile(new URL(chunk[1], root), "utf8");
  for (const face of ["500Medium", "700Bold"]) {
    const bytes = await readFile(new URL(`node_modules/@expo-google-fonts/inter/${face}/Inter_${face}.ttf`, import.meta.url));
    assert.ok(!entry.includes(bytes.toString("base64")));
    assert.ok(fonts.includes(bytes.toString("base64")));
  }
  assert.match(await readFile(new URL("Inter-OFL.txt", root), "utf8"), /SIL Open Font License/);
});

function rankingFixture(fetch, id = 0, signals = AbortSignal) {
  const state = { view: "people", scope: "all", period: "month", sort: "tokens" };
  const api = runInNewContext([
    script.slice(script.indexOf("const lists ="), script.indexOf("const asked = new Map()")),
    script.slice(script.indexOf("const readingOn ="), script.indexOf("function paintHead")),
    "({ loadList, fetchNearby, refreshBoard, current: () => lists.get(listKey()) })"
  ].join("\n"), {
    view, state, document: { hidden: false }, scrollY: 500, me: () => id,
    FRESH_MS: 60000, MIX_FRESH_MS: 300000, PAGE_SIZE: 50, SCOPES: ["all", "near", "following"],
    AbortController, AbortSignal: signals, LEADERBOARD_API: "https://example.org", Date, clearTimeout, setTimeout, paintRows() {}, paintTotals() {}, paintPin() {}, resumeBoard() {},
    fetch: (url, options) => url.includes("/tools?") ? Response.json({ rows: [] }) : fetch(new URL(url).searchParams, options?.signal)
  });
  return { ...api, state };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test("closing a profile dispatches the pending correction before another Nearby read", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const rank = Promise.withResolvers();
  const requests = [];
  const api = rankingFixture(async query => {
    if (query.has("near")) {
      requests.push("near");
      if (requests.length > 2) throw new Error("second lookup unavailable");
      await rank.promise;
      return Response.json({ version: 3, builtAt: Date.now(), rows: [{ id: 120 }] });
    }
    const version = query.has("refresh") ? 3 : 2;
    requests.push(version);
    return Response.json({ version, people: 120, builtAt: Date.now(), rows: [{ id: version }] });
  }, 120);
  await api.loadList();
  api.state.user = 2;
  rank.resolve();
  await settle();
  assert.deepEqual(requests, [2, "near"]);
  api.state.user = null;
  api.refreshBoard();
  await settle();
  assert.deepEqual(requests, [2, "near", 3]);
  assert.equal(api.current().rows[0].id, 3);
});

test("a return finishing on another selection still checks the visible list after switching back", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const gate = Promise.withResolvers();
  let reads = 0;
  const api = rankingFixture(async () => {
    const version = ++reads;
    if (version === 2) await gate.promise;
    return Response.json({ version, builtAt: Date.now() - 30000, people: 1, rows: [{ id: version }] });
  });
  await api.loadList();
  t.mock.timers.setTime(Date.now() + 60000);
  const returning = api.loadList();
  api.state.period = "week";
  gate.resolve();
  await returning;
  api.state.period = "month";
  api.refreshBoard();
  t.mock.timers.tick(29999);
  assert.equal(reads, 2);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(api.current().rows[0].id, 3);
  api.state.period = "week";
  t.mock.timers.tick(60000);
  await settle();
  assert.equal(reads, 3);
});

test("a visible website list checks later removals after an unchanged expiry despite clock skew", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const builtAt = Date.now() + 10000;
  const requests = [];
  let version = 1;
  const api = rankingFixture(query => {
    const offset = Number(query.get("offset"));
    requests.push(offset);
    return Response.json({ version, builtAt, people: 100,
      rows: Array.from({ length: 50 }, (_, i) => ({ id: version + offset + i })) });
  });
  await api.loadList();
  await api.loadList({ more: true });
  t.mock.timers.tick(60000);
  await settle();
  assert.deepEqual(requests, [0, 50, 0]);
  version++;
  t.mock.timers.tick(60000);
  await settle();
  assert.deepEqual(requests, [0, 50, 0, 0, 50]);
  assert.equal(api.current().rows.length, 100);
  assert.equal(api.current().rows[0].id, 2);
});

for (const stage of ["headers", "body"]) {
  test(`a scheduled read stalled on ${stage} releases the list and retries with a new deadline`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
    const tick = async ms => { t.mock.timers.tick(ms); await settle(); };
    const signals = [];
    const api = rankingFixture((query, signal) => {
      signals.push(signal);
      if (signals.length === 2) {
        const stalled = () => new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        return stage === "headers" ? stalled() : { ok: true, json: stalled };
      }
      const version = signals.length === 1 ? 1 : 2;
      const offset = Number(query.get("offset"));
      return Response.json({ version, builtAt: Date.now(), people: 100,
        rows: Array.from({ length: 50 }, (_, i) => ({ id: offset + version + i })) });
    }, 0, {
      timeout(ms) {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), ms);
        return controller.signal;
      }
    });
    await api.loadList();
    await tick(60000);
    await tick(14999);
    assert.equal(api.current().loading, true);
    await tick(1);
    assert.equal(api.current().loading, false);
    assert.equal(api.current().failed, true);
    assert.equal(api.current().rows[0].id, 1);
    await tick(4999);
    assert.equal(signals.length, 2);
    await tick(1);
    assert.equal(signals.length, 3);
    assert.equal(signals[1].aborted, true);
    assert.equal(signals[2].aborted, false);
    assert.equal(api.current().rows[0].id, 2);
    assert.equal(api.current().failed, false);
    await api.loadList({ more: true });
    assert.equal(signals.length, 4);
    assert.equal(api.current().rows.length, 100);
  });
}

test("a build dated between dispatch and receipt cannot extend the website deadline", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  let reads = 0;
  const api = rankingFixture(() => {
    const version = ++reads;
    const builtAt = Date.now() + 5000;
    if (version === 1) t.mock.timers.tick(10000);
    return Response.json({ version, builtAt, people: 1, rows: [{ id: version }] });
  });
  await api.loadList();
  t.mock.timers.tick(49999);
  await settle();
  assert.equal(reads, 1);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(api.current().rows[0].id, 2);
});

test("a returning website read that expires in flight checks once on receipt", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const pending = Promise.withResolvers();
  const requests = [];
  const api = rankingFixture(async query => {
    requests.push(query.has("refresh"));
    const version = requests.length;
    const builtAt = Date.now() - (version === 2 ? 59999 : 0);
    if (version === 2) await pending.promise;
    return Response.json({ version, builtAt, people: 1, rows: [{ id: version }] });
  });
  await api.loadList();
  t.mock.timers.setTime(Date.now() + 90000);
  const returning = api.loadList();
  t.mock.timers.tick(2);
  pending.resolve();
  await returning;
  t.mock.timers.tick(1);
  await settle();
  assert.equal(api.current().rows[0].id, 3);
  t.mock.timers.tick(59000);
  await settle();
  assert.deepEqual(requests, [false, false, false]);
});

for (const outcome of ["recover", "offline", "switch", "replace"]) {
  test(`a fresh replacement checks at expiry and retries once on failure (${outcome})`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
    const tick = async ms => { t.mock.timers.tick(ms); await settle(); };
    const requests = [];
    let version = 1;
    const api = rankingFixture(query => {
      const offset = Number(query.get("offset"));
      requests.push(offset);
      if (requests.length === 4 || outcome === "offline" && requests.length > 4) throw new Error("offline");
      return Response.json({ version, builtAt: Date.now() - 30000, people: 120,
        rows: Array.from({ length: 50 }, (_, i) => ({ id: version + offset + i })) });
    });
    await api.loadList();
    t.mock.timers.setTime(Date.now() + 60000);
    version = 2;
    await api.loadList();
    await api.loadList({ more: true });
    await tick(29999);
    assert.deepEqual(requests, [0, 0, 50]);
    await tick(1);
    assert.equal(api.current().failed, true);
    version = 3;
    if (outcome === "switch") api.state.period = "week";
    if (outcome === "replace") await api.loadList({ force: true, scheduled: true });
    await tick(4999);
    assert.equal(requests.length, outcome === "replace" ? 6 : 4);
    await tick(1);
    await tick(outcome === "offline" ? 59999 : 24000);
    const expected = { recover: [0, 50], offline: [0], switch: [], replace: [0, 50] };
    assert.deepEqual(requests, [0, 0, 50, 0, ...expected[outcome]]);
    if (outcome === "offline") {
      await tick(1);
      assert.deepEqual(requests, [0, 0, 50, 0, 0, 0]);
    }
    if (outcome === "recover" || outcome === "replace") {
      assert.equal(api.current().rows.length, 100);
      assert.equal(api.current().rows[0].id, 3);
      assert.equal(api.current().failed, false);
    }
  });
}

test("a newer Nearby shared by two pages refreshes the loaded depth once without scrolling up", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const rank = Promise.withResolvers();
  const requests = [];
  const replaySignals = [];
  const api = rankingFixture(async (query, signal) => {
    if (query.has("refresh")) replaySignals.push(signal);
    if (query.has("near")) {
      requests.push("near");
      await rank.promise;
      return Response.json({ version: 3, rows: [{ id: 120 }] });
    }
    const offset = Number(query.get("offset"));
    const version = query.has("refresh") ? 3 : 2;
    requests.push([offset, version]);
    return Response.json({ version, people: 120, builtAt: Date.now() - 90000,
      rows: Array.from({ length: 50 }, (_, i) => ({ id: offset + i + version })) });
  }, 120);
  await api.loadList();
  await api.loadList({ more: true });
  assert.equal(api.current().rows[0].id, 2);
  rank.resolve();
  await settle();
  assert.deepEqual(requests, [[0, 2], "near", [50, 2], [0, 3], [50, 3]]);
  assert.ok(replaySignals[0] instanceof AbortSignal);
  assert.equal(replaySignals[1], replaySignals[0]);
  assert.equal(api.current().rows.length, 100);
  assert.equal(api.current().rows[0].id, 3);
  assert.equal(api.current().rows.at(-1).id, 102);
});

test("website shows the corrected first page while older pages are being replaced", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const replay = Promise.withResolvers();
  let version = 1;
  const api = rankingFixture(async query => {
    const offset = Number(query.get("offset"));
    if (offset && version === 2) await replay.promise;
    return Response.json({ version, people: 100, builtAt: Date.now(),
      rows: Array.from({ length: 50 }, (_, i) => ({ id: offset + version + i })) });
  });
  await api.loadList();
  await api.loadList({ more: true });
  version++;
  const check = api.loadList({ scheduled: true });
  await settle();
  assert.equal(api.current().rows[0].id, 2);
  assert.equal(api.current().rows.length, 50);
  replay.resolve();
  await check;
  assert.equal(api.current().rows.length, 100);
  assert.equal(api.current().rows.at(-1).id, 101);
});

for (const firstLeaves of [true, false]) {
  test(`shared Nearby waits for the remaining caller when the ${firstLeaves ? "first" : "joining"} caller times out`, async () => {
    const pending = Promise.withResolvers();
    const signals = [];
    const api = rankingFixture((query, signal) => {
      signals.push(signal);
      return pending.promise;
    }, 10);
    const first = new AbortController();
    const second = new AbortController();
    const requests = [first, second].map(({ signal }) => api.fetchNearby(api.state, 10, { refresh: true, signal }));
    const expired = firstLeaves ? 0 : 1;
    let rejected = false;
    const observed = requests[expired].catch(error => { rejected = error.name === "AbortError"; });
    (firstLeaves ? first : second).abort();
    await settle();
    assert.equal(signals.length, 1);
    assert.equal(signals[0].aborted, false);
    assert.equal(rejected, true);
    pending.resolve(Response.json({ version: 2, rows: [{ id: 10 }] }));
    await observed;
    assert.equal((await requests[1 - expired]).version, 2);
  });
}

test("Nearby aborts an abandoned transport and starts a new one for the next caller", async () => {
  let transport;
  const api = rankingFixture((query, signal) => {
    if (transport) return Response.json({ version: 2, rows: [] });
    transport = signal;
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  }, 10);
  const caller = new AbortController();
  const request = api.fetchNearby(api.state, 10, { signal: caller.signal });
  caller.abort();
  await assert.rejects(request, { name: "AbortError" });
  assert.ok(transport.aborted);
  assert.equal((await api.fetchNearby(api.state, 10)).version, 2);
});

test("a late Nearby caller keeps the original dispatch time for cache and expiry", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const pending = Promise.withResolvers();
  let calls = 0;
  const api = rankingFixture(() => ++calls === 1 ? pending.promise : Response.json({ version: 2, rows: [{ id: 10 }] }), 10);
  const first = api.fetchNearby(api.state, 10);
  t.mock.timers.tick(10000);
  api.state.scope = "near";
  const later = api.loadList();
  t.mock.timers.tick(2000);
  pending.resolve(Response.json({ builtAt: Date.now() + 10000, version: 1, rows: [{ id: 10 }] }));
  await Promise.all([first, later]);
  assert.equal(calls, 1);
  assert.equal(api.current().at, 1000000);
  t.mock.timers.tick(48000);
  await settle();
  assert.equal(calls, 2);
  assert.equal(api.current().version, 2);
});

for (const age of [-10000, 60000]) {
  test(`a cacheable website ranking outside the local publication window rechecks uncached (age ${age})`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
    const reads = [];
    const api = rankingFixture(query => {
      const refresh = query.has("refresh");
      reads.push(refresh);
      return Response.json({ version: refresh ? 3 : 2, builtAt: Date.now() - age, people: 1,
        rows: [{ id: refresh ? 2 : 1 }] }, { headers: { "cache-control": refresh ? "no-store" : "public, max-age=8, stale-if-error=0" } });
    });
    await api.loadList();
    t.mock.timers.tick(1);
    await settle();
    t.mock.timers.tick(1000);
    await settle();
    assert.deepEqual(reads, [false, true]);
    assert.equal(api.current().rows[0].id, 2);
  });
}

test("switching to Nearby preserves the public page's remaining second without a duplicate read", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const reads = [];
  const api = rankingFixture(query => {
    reads.push(query.has("near"));
    const rows = Array.from({ length: 7 }, (_, i) => ({ rank: i + 7, id: i + 7 }));
    if (reads.length > 1) rows[0].id = 20;
    return Response.json({ version: reads.length, builtAt: Date.now() - 45000, people: 50, rows },
      { headers: { "cache-control": "public, max-age=60", age: "55" } });
  }, 10);
  await api.loadList();
  t.mock.timers.tick(4000);
  api.state.scope = "near";
  await api.loadList();
  t.mock.timers.tick(999);
  await settle();
  assert.deepEqual(reads, [false]);
  assert.equal(api.current().rows[0].id, 7);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(reads, [false, true]);
  assert.equal(api.current().rows[0].id, 20);
});

test("a slow client clock cannot extend the remaining five seconds of a cached ranking", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  let version = 1;
  const api = rankingFixture(() => Response.json({ version, builtAt: Date.now() - 45000, people: 1, rows: [{ id: version }] },
    { headers: { "cache-control": "public, max-age=60, stale-if-error=0", age: "55" } }));
  await api.loadList();
  version++;
  t.mock.timers.tick(4999);
  await settle();
  assert.equal(api.current().rows[0].id, 1);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(api.current().rows[0].id, 2);
});
