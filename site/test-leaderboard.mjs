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

test("a newer Nearby shared by two pages refreshes the loaded depth once without scrolling up", async () => {
  const rank = Promise.withResolvers();
  const requests = [];
  const state = { view: "people", scope: "all", period: "month", sort: "tokens" };
  const api = runInNewContext([
    script.slice(script.indexOf("const lists ="), script.indexOf("const asked = new Map()")),
    script.slice(script.indexOf("const readingOn ="), script.indexOf("function paintHead")),
    "({ loadList, current: () => lists.get(listKey()) })"
  ].join("\n"), {
    view, state, document: { hidden: false }, scrollY: 500, me: () => 120,
    FRESH_MS: 60000, PAGE_SIZE: 50, SCOPES: ["all", "near", "following"],
    AbortSignal, LEADERBOARD_API: "https://example.org", clearTimeout, paintRows() {},
    async fetch(url) {
      const query = new URL(url).searchParams;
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
    }
  });
  await api.loadList();
  await api.loadList({ more: true });
  assert.equal(api.current().rows[0].id, 2);
  rank.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, [[0, 2], "near", [50, 2], [0, 3], [50, 3]]);
  assert.equal(api.current().rows.length, 100);
  assert.equal(api.current().rows[0].id, 3);
  assert.equal(api.current().rows.at(-1).id, 102);
});
