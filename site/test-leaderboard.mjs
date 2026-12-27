import test from "node:test";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { addressOf, profileLogin } from "./scripts/leaderboardAddress.js";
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

test("only enabled builds redirect public profile visits from the Pages fallback", async () => {
  const page = await readFile(new URL("../_site/404.html", import.meta.url), "utf8");
  const redirect = page.match(/<script>([^<]*location\.replace[^<]*)<\/script>/)?.[1];
  if (!process.env.TOKEN_MONITOR_LEADERBOARD_URL) return assert.equal(redirect, undefined);
  assert.ok(redirect);
  function visit(pathname) {
    let target;
    runInNewContext(redirect, { location: { pathname, search: "?period=day", replace(url) { target = url; } } });
    return target;
  }
  assert.equal(visit("/token-monitor/u/Rin-c"), "/token-monitor/leaderboard/?period=day#u/Rin-c");
  assert.equal(visit("/token-monitor/u/123/"), "/token-monitor/leaderboard/?period=day#u/123");
  for (const path of ["/token-monitor/u/", "/token-monitor/u/x/y", "/token-monitor/leaderboard/", "/token-monitor/docs/missing"]) {
    assert.equal(visit(path), undefined);
  }
});
