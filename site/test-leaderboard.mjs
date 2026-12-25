import test from "node:test";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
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
