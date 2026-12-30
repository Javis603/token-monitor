import test from "node:test";
import { runInNewContext } from "node:vm";
import view from "../src/electron/renderer/leaderboardView.js";
import leaderboardRead from "../src/shared/leaderboardRead.js";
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
  const toolsReads = [];
  const api = runInNewContext([
    script.slice(script.indexOf("const lists ="), script.indexOf("const asked = new Map()")),
    script.slice(script.indexOf("const currentPages ="), script.indexOf("function paintHead")),
    script.slice(script.indexOf("function refreshPerson()"), script.indexOf("const TIPPED")),
    script.slice(script.indexOf("const asked = new Map()"), script.indexOf("function go(")),
    "function paintPerson() {}",
    `let paintedRows;
    function paintRows() { paintedRows = lists.get(listKey())?.rows; }
    function scrollTo({ top }) { scrollY = top; }
    ({ loadList, fetchNearby, refreshBoard, document, top: () => scrollY, painted: () => paintedRows,
      select(period) { state = { ...state, period }; },
      scrollToTop() { state.offset = 0; scrollY = 0; document.dispatchEvent(new Event("scroll")); },
      current: () => lists.get(listKey()), totals: () => scopeTotals() || lists.get(listKey(everyone())) })`
  ].join("\n"), {
    view: { ...view, visiblePages: () => state.offsets ?? [state.offset || 0] }, state, byId: () => null, document: Object.assign(new EventTarget(), { hidden: false, defaultView: new EventTarget() }), scrollY: 500, me: () => id,
    FRESH_MS: 60000, MIX_FRESH_MS: 300000, PAGE_SIZE: 50, SCOPES: ["all", "near", "following"], following: () => [2, 3],
    leaderboardRead, AbortController, AbortSignal: signals, LEADERBOARD_API: "https://example.org", Date, Event, clearTimeout, setTimeout, paintTotals() {}, paintPin() {}, paintAccount() {},
    fetch: (url, options) => {
      if (!url.includes("/tools?")) return fetch(new URL(url).searchParams, options?.signal);
      toolsReads.push(url);
      return Response.json({ rows: [] });
    }
  });
  return { ...api, state, toolsReads, signIn(next) { id = next; } };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test("a visible personal profile refreshes every five minutes without reading the list or Nearby", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  let reads = 0;
  const api = rankingFixture(() => { reads++; return Response.json({ id: 10 }); }, 10);
  api.state.user = 10;
  api.document.defaultView.dispatchEvent(new Event("focus"));
  await settle();
  assert.equal(reads, 1);
  t.mock.timers.tick(300000);
  await settle();
  assert.equal(reads, 2);
  api.document.hidden = true;
  api.document.dispatchEvent(new Event("visibilitychange"));
  t.mock.timers.tick(300000);
  assert.equal(reads, 2);
});

test("the website refreshes a visible list every five minutes and resumes on return", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  let reads = 0;
  const api = rankingFixture(() => Response.json({ version: ++reads, builtAt: Date.now(), people: 1, rows: [{ id: reads }] }));
  const tick = async ms => { t.mock.timers.tick(ms); await settle(); };
  api.refreshBoard();
  await settle();
  await tick(299999);
  assert.equal(reads, 1);
  await tick(1);
  await tick(300000);
  assert.equal(reads, 3);
  api.document.hidden = true;
  api.document.dispatchEvent(new Event("visibilitychange"));
  await tick(600000);
  assert.equal(reads, 3);
  api.document.hidden = false;
  api.document.dispatchEvent(new Event("visibilitychange"));
  await settle();
  assert.equal(reads, 4);
});

test("a Nearby retry keeps the original account when another tab signs in", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const ids = [];
  const api = rankingFixture(query => {
    const id = Number(query.get("near"));
    ids.push(id);
    if (ids.length === 2) api.signIn(20);
    return Response.json({ version: ids.length === 2 ? 2 : 3, builtAt: Date.now(), people: 120, rows: [{ id }] });
  }, 10);
  api.state.scope = "near";
  await api.loadList();
  t.mock.timers.tick(60000);
  await api.loadList();
  api.signIn(10);
  await api.loadList();
  assert.deepEqual(ids, [10, 10, 10]);
  assert.equal(api.current().rows[0].id, 10);
});

test("a replaced Nearby list can be reused after All invalidates its previous version", async () => {
  const api = rankingFixture(query => Response.json({
    version: query.has("near") ? 1 : 2, builtAt: Date.now(), people: 100,
    rows: Array.from({ length: 7 }, (_, i) => ({ id: i + 1, rank: i + 1 }))
  }), 4);
  api.state.scope = "near";
  await api.loadList();
  api.state.scope = "all";
  await api.loadList();
  api.state.scope = "near";
  await api.loadList();
  assert.equal(api.current().version, 2);
  assert.ok(view.hasRanking(api.current()));
});

test("returning to All rejects a cached website ranking older than Nearby", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const reads = [];
  const api = rankingFixture(query => {
    const version = query.has("refresh") ? 3 : 2;
    reads.push(version);
    return Response.json({ version, people: 120, builtAt: Date.now(), rows: [{ id: 10, rank: 1 }] });
  }, 10);
  await api.loadList();
  api.state.scope = "near";
  await api.loadList({ force: true });
  api.state.scope = "all";
  await api.loadList();
  assert.deepEqual(reads, [2, 3, 2, 3]);
  assert.equal(api.current().version, 3);
});

test("a late website Nearby response renews the visible All list", async () => {
  const pending = Promise.withResolvers();
  let version = 2;
  const api = rankingFixture(query => query.has("near") ? pending.promise
    : Response.json({ version, people: 120, builtAt: Date.now(), rows: [{ id: 10, rank: 1 }] }), 10);
  await api.loadList();
  const loading = api.loadList({ of: { ...api.state, scope: "near" }, force: true });
  version++;
  pending.resolve(Response.json({ version, people: 120, builtAt: Date.now(), rows: [{ id: 10, rank: 1 }] }));
  await loading;
  await settle();
  assert.equal(api.current().version, version);
  assert.equal(api.current().rows?.length, 1);
});

test("hidden website rows disappear when Nearby supersedes them, before the return read settles", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const rank = Promise.withResolvers();
  const replacement = Promise.withResolvers();
  let reads = 0;
  const api = rankingFixture(query => {
    if (query.has("near")) return rank.promise;
    if (++reads > 1) return replacement.promise;
    return Response.json({ version: 2, rows: [{ id: 1 }], people: 120 });
  }, 80);
  await api.loadList();
  assert.equal(api.painted()[0].id, 1);
  api.document.hidden = true;
  rank.resolve(Response.json({ version: 3, builtAt: Date.now(), rows: [{ id: 80 }] }));
  await settle();
  assert.equal(reads, 1);
  api.document.hidden = false;
  api.document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(reads, 2);
  assert.equal(api.painted(), null);
  replacement.resolve(Response.json({ version: 3, rows: [{ id: 2 }], people: 119 }));
  await settle();
  assert.equal(api.painted()[0].id, 2);
});

test("an inactive list rejects a stale cache hit on return and retries only once", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const retry = Promise.withResolvers();
  const reads = [];
  const api = rankingFixture(query => {
    if (query.has("near") && query.has("refresh")) return retry.promise;
    if (query.has("near")) {
      reads.push("near");
      return Response.json({ version: reads.length === 2 ? 1 : 4, rows: [{ id: 120 }] });
    }
    const version = query.has("refresh") ? 4 : 2;
    reads.push(version);
    return Response.json({ version, people: 120, builtAt: Date.now(), rows: [{ id: version }] });
  }, 120);
  await api.loadList();
  await settle();
  await api.loadList({ more: true });
  api.select("week");
  await settle();
  retry.resolve(Response.json({ version: 3, rows: [{ id: 120 }] }));
  await settle();
  assert.deepEqual(reads, [2, "near", 2, "near"]);
  api.select("month");
  assert.equal(api.current().version, 4);
  assert.equal(api.current().rows.length, 100);
  assert.ok(api.current().rows.every(row => row.placeholder && !row.id));
  api.refreshBoard();
  await settle();
  assert.deepEqual(reads, [2, "near", 2, "near", 2, 4]);
  assert.equal(api.current().version, 4);
});

test("a profile’s newer Nearby retires All without a second rank lookup on return", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const reads = [];
  let version = 1;
  const api = rankingFixture(query => {
    if (!query.has("period")) return Response.json({ id: 2 });
    const near = query.has("near");
    reads.push(near ? "near" : "all");
    return Response.json({ version, people: 200, builtAt: 1000000, rows: [{ id: near ? 120 : 1 }] },
      { headers: { "cache-control": near && version === 1 ? "max-age=59" : "max-age=60" } });
  }, 120);
  await api.loadList();
  await settle();
  t.mock.timers.tick(59100);
  api.state.user = 2;
  version++;
  api.document.defaultView.dispatchEvent(new Event("focus"));
  await settle();
  api.state.user = null;
  api.refreshBoard();
  await settle();
  assert.deepEqual(reads, ["all", "near", "near", "all"]);
  assert.equal(api.current().version, 2);
});

test("closing a profile accepts a corrected shared page without another Nearby read", async t => {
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
    const version = requests.length ? 3 : 2;
    requests.push(query.has("refresh") ? "uncached" : version);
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
  api.refreshBoard();
  await settle();
  assert.equal(api.current().rows[0].id, 3);
  api.state.period = "week";
  t.mock.timers.tick(60000);
  await settle();
  assert.equal(reads, 3);
});

test("website replay restores focus only when the focused list control is about to disappear", () => {
  const document = { activeElement: null };
  const launch = { setAttribute() {}, focus() { document.activeElement = this; } };
  const nodes = { lbReplay: launch, lbHead: {}, lbRows: {} };
  const byId = id => nodes[id];
  for (const node of [nodes.lbHead, nodes.lbRows]) node.contains = el => el?.parent === node;
  let reveal;
  const paint = runInNewContext(script.slice(script.indexOf("let replay;"), script.indexOf("function paintRows()")) + "paintReplay", {
    listKey: () => "all", state: { period: "month", sort: "tokens" },
    view: { ...view, openReplay(...args) { reveal = args.at(-1).beforeReveal; } },
    document, byId, hasTrend: () => true, locale: () => "en", me: () => 0, app: key => key, tokens: String, cost: String
  });
  paint({ rows: [{ id: 1 }] });
  launch.onclick();
  for (const parent of [nodes.lbHead, nodes.lbRows]) {
    document.activeElement = { parent };
    reveal();
    assert.equal(document.activeElement, launch);
  }
  const search = {};
  document.activeElement = search;
  reveal();
  assert.equal(document.activeElement, search);
});

test("website replay skips unloaded places and hides when no people are loaded", () => {
  const launch = { setAttribute() {} };
  const list = { rows: Array.from({ length: 50 }, (_, i) => ({ placeholder: true, rank: i + 1 })) };
  const selected = [];
  const paint = runInNewContext(script.slice(script.indexOf("let replay;"), script.indexOf("function paintRows()")) + "paintReplay", {
    listKey: () => "all", state: { period: "month", sort: "tokens" },
    view: { ...view, openReplay: (_, ids) => selected.push(...ids) },
    byId: () => launch, hasTrend: () => true, locale: () => "en", me: () => 0, app: key => key, tokens: String, cost: String
  });
  paint(list);
  assert.equal(launch.hidden, true);
  list.rows.push(...Array.from({ length: 60 }, (_, i) => ({ id: 51 + i })));
  paint(list);
  assert.equal(launch.hidden, false);
  launch.onclick();
  assert.deepEqual(selected, Array.from({ length: 50 }, (_, i) => 51 + i));
});

test("an open website list refreshes only the current block and fills gaps on scroll", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  let version = 1;
  const requests = [];
  const api = rankingFixture(query => {
    const offset = Number(query.get("offset"));
    requests.push(offset);
    return Response.json({ version, builtAt: Date.now(), people: 400,
      rows: Array.from({ length: 50 }, (_, i) => ({ id: offset + i + 1 })) });
  });
  api.refreshBoard();
  await settle();
  for (let i = 1; i < 6; i++) await api.loadList({ more: true });
  api.state.offset = 250;
  for (let i = 0; i < 5; i++) {
    version++;
    t.mock.timers.tick(60000);
    await settle();
  }
  assert.deepEqual(requests, [0, 50, 100, 150, 200, 250, 250]);
  assert.equal(api.current().rows.length, 300);
  api.scrollToTop();
  t.mock.timers.tick(100);
  await settle();
  assert.deepEqual(requests, [0, 50, 100, 150, 200, 250, 250, 0]);
  assert.equal(api.current().version, version);
});

test("the website shares cold pages, bundles the pin on return and supports older Workers", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  for (const bundled of [true, false]) {
    const queries = [];
    const api = rankingFixture(query => {
      queries.push(query);
      const rows = [{ id: 1, rank: 1 }];
      const mine = [{ id: 90, rank: 90 }];
      const toolMix = { builtAt: Date.now(), rows: [{ name: "codex", tokens: 90 }] };
      return Response.json({ version: 1, builtAt: Date.now(), people: 100, rows: query.has("near") ? mine : rows,
        ...(bundled && query.has("tools") && { toolMix }),
        ...(bundled && query.has("around") && { around: { id: 90, version: 1, rows: mine } }) });
    }, 90);
    api.refreshBoard();
    await settle();
    assert.equal(queries[0].get("tools"), "1");
    assert.equal(queries[0].has("around"), false);
    assert.equal(queries.length, 2);
    assert.equal(api.toolsReads.length, bundled ? 0 : 1);
    assert.equal(api.current().rows[0].id, 1);
    t.mock.timers.tick(300000);
    await settle();
    assert.equal(queries[2].get("around"), "90");
    assert.equal(queries.length, bundled ? 3 : 4);
    assert.equal(api.toolsReads.length, bundled ? 0 : 2);
    api.document.hidden = true;
    api.document.dispatchEvent(new Event("visibilitychange"));
  }
});

test("the totals above Following can share one read even before opening All", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  for (const supported of [true, false]) {
    const queries = [];
    const api = rankingFixture(query => {
      queries.push(query);
      const toolMix = { builtAt: Date.now(), rows: [{ name: "codex", tokens: 90 }] };
      return Response.json({ version: 1, builtAt: Date.now(), people: 1, rows: [{ id: 2 }],
        ...(supported && query.has("tools") && { toolMix }) });
    });
    api.state.scope = "following";
    api.refreshBoard();
    await settle();
    assert.deepEqual(queries.map(q => [q.get("ids"), q.get("tools")]), [["2,3", null], [null, "1"]]);
    assert.equal(api.toolsReads.length, supported ? 0 : 1);
    api.state.scope = "all";
    api.refreshBoard();
    await settle();
    assert.equal(queries.length, 2);
    assert.equal(api.toolsReads.length, supported ? 0 : 1);
    api.document.hidden = true;
    api.document.dispatchEvent(new Event("visibilitychange"));
  }
});

test("a retried first block keeps its bundled tool totals when the second block was newer", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const reads = [];
  const api = rankingFixture(query => {
    const offset = Number(query.get("offset"));
    const version = offset || query.has("refresh") ? 2 : 1;
    reads.push([offset, version, query.has("tools")]);
    return Response.json({ version, builtAt: Date.now(), people: 100, rows: [{ id: offset + 1, rank: offset + 1 }],
      ...(query.has("tools") && { servedAt: Date.now(), toolMix: { builtAt: Date.now(), rows: [] } }) });
  });
  api.state.offsets = [0, 50];
  await api.loadList();
  await settle();
  assert.deepEqual(reads, [[0, 1, true], [50, 2, false], [0, 2, true]]);
  assert.equal(api.current().version, 2);
  assert.equal(api.toolsReads.length, 0);
});

test("Nearby and Following refresh their own totals without reading All again", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  for (const scope of ["near", "following"]) {
    const reads = [];
    let version = 1;
    const api = rankingFixture(query => {
      const kind = query.has("near") ? "near" : query.has("ids") ? "following" : "all";
      reads.push(kind);
      return Response.json({ version, builtAt: Date.now(), people: 100, tokens: version * 10, cost: 0,
        rows: [{ id: kind === "all" ? 1 : 2 }], toolMix: { builtAt: Date.now(), rows: [] } });
    }, scope === "near" ? 2 : 0);
    api.state.scope = scope;
    api.refreshBoard();
    await settle();
    assert.deepEqual(reads, [scope, "all"]);
    version++;
    t.mock.timers.tick(61000);
    api.refreshBoard();
    await settle();
    assert.deepEqual(reads, [scope, "all", scope]);
    assert.equal(api.totals().tokens, 20);
    assert.equal(api.toolsReads.length, 0);
    api.state.scope = "all";
    api.refreshBoard();
    await settle();
    assert.equal(reads.at(-1), "all");
    assert.equal(api.current().rows[0].id, 1);
    api.document.hidden = true;
    api.document.dispatchEvent(new Event("visibilitychange"));
  }
});

test("a pending Nearby refresh that loses its totals falls back to All once", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const pending = Promise.withResolvers();
  const reads = [];
  let version = 1;
  const api = rankingFixture(query => {
    if (!query.has("period")) return Response.json({ id: 2 });
    const near = query.has("near");
    reads.push(near ? "near" : "all");
    if (near && version === 2) return pending.promise;
    return Response.json({ version, builtAt: Date.now(), people: 1, tokens: version * 10, cost: 1,
      rows: [{ id: 2, rank: 1 }], toolMix: { builtAt: Date.now(), rows: [] } });
  }, 2);
  api.state.scope = "near";
  api.refreshBoard();
  await settle();
  t.mock.timers.tick(61000);
  version++;
  const reading = api.loadList();
  api.refreshBoard();
  await settle();
  assert.deepEqual(reads, ["near", "all", "near"]);
  pending.resolve(Response.json({ error: "not_ranked", version, builtAt: Date.now(), people: 1 }, { status: 404 }));
  await reading;
  await settle();
  assert.deepEqual(reads, ["near", "all", "near", "all"]);
  assert.equal(api.totals().tokens, 20);
  assert.deepEqual(Array.from(api.current().rows), []);
  api.document.hidden = true;
  api.document.dispatchEvent(new Event("visibilitychange"));
});

test("a failed or incomplete scope refresh falls back to the public totals", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  for (const fail of [true, false]) {
    let version = 1;
    const api = rankingFixture(query => {
      if (version === 2 && query.has("ids")) {
        if (fail) throw new Error("offline");
        return Response.json({ version, builtAt: Date.now(), people: 1, rows: [] });
      }
      return Response.json({ version, builtAt: Date.now(), people: 1, tokens: version * 10, cost: 1, rows: [] });
    });
    api.state.scope = "following";
    api.refreshBoard();
    await settle();
    version++;
    t.mock.timers.tick(61000);
    api.refreshBoard();
    await settle();
    assert.equal(api.totals().tokens, 20);
    api.document.hidden = true;
    api.document.dispatchEvent(new Event("visibilitychange"));
  }
});

test("a failed combined lookup drops both extras and reads Nearby separately", async () => {
  const queries = [];
  const api = rankingFixture(query => {
    queries.push(query);
    if (query.has("around")) return Response.json({ error: "internal" }, { status: 500 });
    const id = query.has("near") ? 90 : 1;
    return Response.json({ version: 2, builtAt: Date.now(), people: 100, rows: [{ id, rank: id }] });
  }, 90);
  await api.loadList({ force: true });
  await settle();
  assert.deepEqual(queries.map(q => [q.get("around"), q.has("tools"), q.get("near")]),
    [["90", true, null], [null, false, null], [null, false, "90"]]);
  assert.equal(api.painted()[0].id, 1);
  assert.equal(api.toolsReads.length, 1);
});

test("a stalled bundle leaves time to read the ranking alone", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(AbortSignal, "timeout", timedSignals.timeout);
  const api = rankingFixture((query, signal) => {
    if (query.has("tools")) return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    signal.throwIfAborted();
    return Response.json({ version: 2, builtAt: Date.now(), people: 1, rows: [{ id: 1 }] });
  });
  void api.loadList();
  t.mock.timers.tick(7500);
  await settle();
  assert.equal(api.current().loading, false);
  assert.equal(api.painted()[0].id, 1);
});

test("a failed tool bundle retries the ranking alone within its original deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(AbortSignal, "timeout", timedSignals.timeout);
  const reads = [];
  const api = rankingFixture((query, signal) => {
    reads.push({ query, signal });
    if (query.has("tools")) return Response.json({ error: "internal" }, { status: 500 });
    return Response.json({ version: 2, builtAt: Date.now(), people: 1, rows: [{ id: 1 }] });
  });
  await api.loadList();
  assert.deepEqual(reads.map(({ query }) => query.has("tools")), [true, false]);
  t.mock.timers.tick(7500);
  assert.equal(reads[0].signal.aborted, true);
  assert.equal(reads[1].signal.aborted, false);
  t.mock.timers.tick(7500);
  assert.equal(reads[1].signal.aborted, true);
  assert.equal(api.painted()[0].id, 1);
  assert.equal(api.toolsReads.length, 1);
});

test("rate limits and ranking rebuilds do not trigger an unbundled board retry", async () => {
  for (const status of [429, 503]) {
    let reads = 0;
    const api = rankingFixture(() => { reads++; return new Response(null, { status }); });
    await api.loadList();
    assert.equal(reads, 1);
    assert.equal(api.current().failed, "refresh");
  }
});

test("bundled tools keep their own publication deadline even at the end of a cached ranking", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  for (const age of [0, 50]) {
    const reads = [];
    const servedAt = Date.now() - age * 1000;
    const builtAt = servedAt - 10000;
    const api = rankingFixture(query => {
      reads.push(query.has("tools"));
      return Response.json({ version: 1, builtAt: servedAt, servedAt, people: 1, rows: [{ id: 1 }],
        ...(query.has("tools") && { toolMix: { builtAt, rows: [{ name: "codex" }] } }) },
      { headers: { "cache-control": "public, max-age=50", age: String(age) } });
    });
    api.refreshBoard();
    await settle();
    assert.equal(api.toolsReads.length, 0);
    t.mock.timers.tick(61000);
    api.refreshBoard();
    await settle();
    assert.deepEqual(reads, [true, false]);
    t.mock.timers.tick(229000 - age * 1000);
    api.refreshBoard();
    await settle();
    assert.deepEqual(reads, [true, false, true]);
    api.document.hidden = true;
    api.document.dispatchEvent(new Event("visibilitychange"));
  }
});

test("bundled tools expire on server time including cache age when the client clock is behind", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const reads = [];
  const api = rankingFixture(query => {
    reads.push(query.has("tools"));
    return Response.json({ version: 1, builtAt: 1260000, servedAt: 1300000, people: 1, rows: [{ id: 1 }],
      toolMix: { builtAt: 1020000, rows: [] } }, { headers: { "cache-control": "public, max-age=20", age: "10" } });
  });
  api.refreshBoard();
  await settle();
  t.mock.timers.tick(9999);
  api.refreshBoard();
  await settle();
  assert.deepEqual(reads, [true]);
  assert.equal(api.toolsReads.length, 0);
  t.mock.timers.tick(1);
  api.refreshBoard();
  await settle();
  assert.deepEqual(reads, [true, true]);
});

test("refreshing during a list-only read still fetches due tool totals", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const gate = Promise.withResolvers();
  const api = rankingFixture(async query => {
    if (!query.has("tools")) await gate.promise;
    return Response.json({ version: 1, builtAt: Date.now(), people: 1, rows: [{ id: 1 }],
      ...(query.has("tools") && { toolMix: { builtAt: Date.now() - 230000, rows: [] } }) });
  });
  await api.loadList();
  t.mock.timers.tick(61000);
  const pending = api.loadList();
  t.mock.timers.tick(10000);
  api.refreshBoard();
  gate.resolve();
  await pending;
  await settle();
  assert.equal(api.toolsReads.length, 1);
});

test("a same-version response without a neighbourhood cannot renew a previous one", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const reads = [];
  const api = rankingFixture(query => {
    reads.push(query.has("near") ? "near" : query.get("offset"));
    const me = { id: 111, rank: 111 };
    const rows = query.has("near") ? [me] : [{ id: Number(query.get("offset")) + 1 }];
    return Response.json({ version: 1, people: 130, builtAt: 1000000, rows,
      ...(query.has("refresh") && query.has("around") && { around: { id: 111, version: 1, rows: [{ id: 110 }, me] } }) });
  }, 111);
  await api.loadList({ force: true });
  assert.equal(api.current().around.id, 111);
  t.mock.timers.tick(61000);
  api.state.offsets = [0, 50];
  await api.loadList();
  await settle();
  assert.deepEqual(reads, ["0", "0", "50", "near"]);
  assert.equal(api.current().around, undefined);
});

test("the website shares the first page and bundles the deep pin without adding it to scroll requests", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const queries = [];
  const api = rankingFixture(query => {
    queries.push(query);
    const offset = Number(query.get("offset"));
    const rows = Array.from({ length: 50 }, (_, i) => ({ id: offset + i + 1, rank: offset + i + 1 }));
    const version = query.has("around") && offset === 200 ? 2 : 1;
    const around = version === 2 ? { version, id: 10, rows: [{ id: 10, rank: 9 }] } : undefined;
    return Response.json({ version, people: 400, builtAt: Date.now(), rows, around });
  }, 10);
  await api.loadList();
  for (let i = 1; i < 5; i++) await api.loadList({ more: true });
  api.state.offset = 200;
  t.mock.timers.tick(300000);
  await api.loadList();
  await settle();
  assert.deepEqual(queries.map(q => q.get("around")), [null, null, null, null, null, "10"]);
  assert.equal(queries.at(-1).get("offset"), "200");
  assert.equal(api.current().version, 2);
});

test("a forced refresh spanning ranks 50 and 51 loads both blocks and the pin once", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const reads = [];
  const api = rankingFixture(query => {
    reads.push([query.get("offset"), query.get("limit"), query.get("around"), query.get("near")]);
    const start = Number(query.get("offset"));
    const limit = Number(query.get("limit")) || 50;
    const rows = Array.from({ length: limit }, (_, i) => ({ id: start + i + 1, rank: start + i + 1 }));
    const around = query.has("around") ? { id: 120, version: 2, rows: [{ id: 120, rank: 120 }] } : undefined;
    return Response.json({ version: 2, people: 120, builtAt: Date.now(), rows, around, limit });
  }, 120);
  api.state.offsets = [0, 50];
  await api.loadList({ force: true });
  await settle();
  assert.deepEqual(reads, [["0", "100", "120", null]]);
  assert.equal(api.current().pages.get(0).at(-1).rank, 50);
  assert.equal(api.current().pages.get(50)[0].rank, 51);
  assert.equal(api.current().around.rows[0].rank, 120);
});

for (const paired of [true, false]) test(`deep blocks preserve their ranks across a hidden row (paired ${paired})`, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const reads = [];
  const api = rankingFixture(query => {
    const start = Number(query.get("offset"));
    reads.push([start, query.get("limit"), query.get("around")]);
    const limit = paired ? Number(query.get("limit")) : undefined;
    const rows = Array.from({ length: limit ?? 50 }, (_, i) => ({ id: start + i + 1, rank: start + i + 1 }))
      .filter(row => row.rank !== 175);
    const around = query.has("around") ? { id: 8, version: 2, rows: [{ id: 8, rank: 8 }] } : undefined;
    return Response.json({ version: 2, people: 300, builtAt: Date.now(), rows, around, limit });
  }, 8);
  api.state.offsets = [150, 200];
  await api.loadList({ force: true });
  await settle();
  assert.deepEqual(reads, paired ? [[150, "100", "8"]] : [[150, "100", "8"], [200, null, null]]);
  assert.equal(api.current().pages.get(150).at(-1).rank, 200);
  assert.equal(api.current().pages.get(200)[0].rank, 201);
  assert.equal(api.current().around.rows[0].rank, 8);
});

test("a partial website refresh hides old rows only when another block proves a newer publication", async () => {
  let version = 2;
  const api = rankingFixture(query => {
    if (query.has("refresh") && query.get("offset") === "50") throw new Error("offline");
    return Response.json({ version, people: 100, rows: [{ id: version }] });
  });
  await api.loadList();
  await api.loadList({ more: true });
  api.state.offsets = [0, 50];
  await api.loadList({ force: true });
  assert.equal(api.painted()[0].id, 2);
  version++;
  await api.loadList({ force: true });
  assert.equal(api.current().failed, "refresh");
  assert.equal(api.current().version, 3);
  assert.equal(api.painted().length, 100);
  assert.ok(api.painted().every(row => row.placeholder && !row.id));
});

test("a retired website page cannot restore an older list after switching scopes", async () => {
  const intermediate = Promise.withResolvers();
  const started = Promise.withResolvers();
  let version = 2;
  const response = v => Response.json({ version: v, builtAt: Date.now(), people: 300, rows: [{ id: v }] });
  const api = rankingFixture(query => {
    if (version === 3 && Number(query.get("offset")) === 100) {
      started.resolve();
      return intermediate.promise;
    }
    return response(version);
  }, 10);
  await api.loadList();
  await api.loadList({ more: true });
  version = 3;
  const more = api.loadList({ more: true });
  await started.promise;
  version = 4;
  api.state.scope = "near";
  await api.loadList({ force: true });
  intermediate.resolve(response(3));
  await more;
  api.state.scope = "all";
  assert.equal(api.current().version, 4);
  assert.equal(api.current().rows.length, 100);
  assert.ok(api.current().rows.every(row => row.placeholder && !row.id));
  await api.loadList();
  assert.equal(api.current().rows[0].id, 4);
});

test("a website reader keeps their place across a publication on page three", async () => {
  const reads = [];
  let version = 1;
  const api = rankingFixture(query => {
    reads.push(Number(query.get("offset")));
    return Response.json({ version, people: 400, rows: [{ id: version }] });
  });
  await api.loadList();
  await api.loadList({ more: true });
  assert.equal(api.top(), 500);
  api.state.offset = 50;
  version++;
  await api.loadList({ more: true });
  assert.equal(api.top(), 500);
  assert.deepEqual(reads, [0, 50, 100, 50]);
  assert.equal(api.current().pages.get(50)[0].id, 2);
  assert.equal(api.current().rows.at(-1).id, 2);
  assert.equal(api.current().rows[0].placeholder, true);
});

const timedSignals = {
  timeout(ms) {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  }
};

test("a Nearby retry respects the list deadline without cancelling another reader", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const delayed = Promise.withResolvers();
  const retry = Promise.withResolvers();
  const board = version => Response.json({ version, builtAt: Date.now(), people: 100, rows: [{ id: 10, rank: 10 }] });
  let calls = 0;
  const api = rankingFixture((query, signal) => {
    if (++calls === 1) return board(3);
    if (!query.has("refresh")) return delayed.promise;
    signal.addEventListener("abort", () => retry.reject(signal.reason), { once: true });
    return retry.promise;
  }, 10, timedSignals);
  api.state.scope = "near";
  await api.loadList();
  t.mock.timers.tick(60000);
  const reading = api.loadList();
  t.mock.timers.tick(14000);
  delayed.resolve(board(2));
  await settle();
  assert.equal(calls, 3);
  const other = api.fetchNearby(api.state, 10, { refresh: true });
  t.mock.timers.tick(999);
  await settle();
  assert.equal(api.current().loading, true);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(api.current().loading, false);
  assert.equal(api.current().failed, "refresh");
  retry.resolve(board(4));
  assert.equal((await other).version, 4);
  await reading;
  assert.equal(calls, 3);
  assert.equal(api.current().version, 3);
});

for (const stage of ["headers", "body"]) {
  test(`a return stalled on ${stage} releases the list for a later retry`, async t => {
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
    }, 0, timedSignals);
    await api.loadList();
    await tick(60000);
    void api.loadList();
    await tick(14999);
    assert.equal(api.current().loading, true);
    await tick(1);
    assert.equal(api.current().loading, false);
    assert.equal(api.current().failed, "refresh");
    assert.equal(api.current().rows[0].id, 1);
    await tick(60000);
    assert.equal(signals.length, 2);
    await api.loadList();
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

test("a complete list retries the first page after a failed refresh, while pagination retries its offset", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const offsets = [];
  const api = rankingFixture(query => {
    const offset = Number(query.get("offset"));
    offsets.push(offset);
    if (offsets.length === 2 || offsets.length === 4) throw new Error("offline");
    const version = offsets.length === 1 ? 1 : 2;
    return Response.json({ version, people: version === 1 ? 50 : 100, builtAt: Date.now(),
      rows: Array.from({ length: 50 }, (_, i) => ({ id: offset + version + i })) });
  });
  await api.loadList();
  assert.equal(api.current().done, true);
  t.mock.timers.tick(60000);
  await api.loadList();
  assert.equal(api.current().failed, "refresh");
  assert.equal(api.current().done, true);
  await api.loadList();
  assert.equal(api.current().rows[0].id, 2);
  await api.loadList({ more: true });
  assert.equal(api.current().failed, "more");
  await api.loadList({ more: true });
  assert.deepEqual(offsets, [0, 0, 0, 50, 50]);
  assert.equal(api.current().rows.length, 100);
  assert.equal(api.current().failed, false);
});

test("a newer Nearby shared by two pages corrects the first page once without replaying the rest", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const rank = Promise.withResolvers();
  const requests = [];

  const api = rankingFixture(async query => {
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
  assert.deepEqual(requests, [[0, 2], "near", [50, 2], [0, 3]]);
  assert.equal(api.current().rows.length, 100);
  assert.ok(api.current().rows.slice(50).every(row => row.placeholder && !row.id));
  assert.equal(api.current().rows[0].id, 3);
});

test("an obsolete page cannot delay or undo a newer website ranking", async () => {
  const rank = Promise.withResolvers();
  const page = Promise.withResolvers();
  const reads = [];
  const api = rankingFixture(query => {
    if (query.has("near")) return rank.promise;
    const offset = Number(query.get("offset"));
    const version = query.has("refresh") ? 3 : 2;
    reads.push([offset, version]);
    if (offset) return page.promise;
    return Response.json({ version, people: 120, builtAt: Date.now(), rows: [{ id: version }] });
  }, 120);
  await api.loadList();
  const more = api.loadList({ more: true });
  rank.resolve(Response.json({ version: 3, rows: [{ id: 120 }] }));
  await settle();
  assert.equal(api.current().rows[0].id, 3);
  page.resolve(Response.json({ version: 2, rows: [{ id: 51 }] }));
  await more;
  assert.deepEqual(reads, [[0, 2], [50, 2], [0, 3]]);
  assert.deepEqual(api.current().rows.map(row => row.id), [3]);
});

test("a failed first-page correction cannot restore a superseded website ranking", async () => {
  let version = 2;
  const api = rankingFixture(query => {
    if (query.has("near")) return Response.json({ version: 3, rows: [{ id: 120 }] });
    return Response.json({ version, people: 120, builtAt: Date.now(), rows: [{ id: version }] });
  }, 120);
  await api.loadList({ of: { ...api.state, scope: "following" } });
  await api.loadList();
  await settle();
  assert.equal(api.current().failed, "refresh");
  assert.equal(api.current().rows, null);
  await api.loadList();
  assert.equal(api.current().rows, null);
  api.state.scope = "following";
  assert.equal(api.current().rows, null, "Following also retired the withdrawn account");
  version = 3;
  await api.loadList();
  assert.equal(api.current().rows[0].id, 3);
  api.state.scope = "all";
  await api.loadList();
  assert.equal(api.current().rows[0].id, 3);
});

test("a timed out shared Nearby lookup releases both callers and allows another read", async () => {
  let calls = 0;
  const controllers = [];
  const api = rankingFixture((query, signal) => {
    signal.throwIfAborted();
    if (++calls > 1) return Response.json({ version: 2, rows: [] });
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  }, 10, { timeout() {
    const controller = new AbortController();
    controllers.push(controller);
    return controller.signal;
  } });
  const pending = [api.fetchNearby(api.state, 10), api.fetchNearby(api.state, 10)];
  controllers[0].abort();
  assert.deepEqual((await Promise.allSettled(pending)).map(result => result.status), ["rejected", "rejected"]);
  assert.equal(calls, 1);
  assert.equal((await api.fetchNearby(api.state, 10)).version, 2);
  assert.equal(controllers.length, 2);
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
  await api.loadList();
  assert.equal(calls, 2);
  assert.equal(api.current().version, 2);
});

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
  await api.loadList();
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
  await api.loadList();
  assert.equal(api.current().rows[0].id, 2);
});
