import test from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { readFile, readdir, stat } from "node:fs/promises";
import { imageSize } from "image-size";
import { renderReference, referenceHref, references } from "./build-docs.mjs";
import { SCRIPT_TAG } from "./app-demo/buildAppDemo.mjs";
import { DEMO_UPDATE_MS, demoStats, demoStatsWithThroughputAt, homepageDemoStats } from "./app-demo/demoFleet.js";
import { demoUsageHistory } from "./app-demo/demoHistoryData.js";
import dashboardModel from "../src/electron/renderer/dashboard/dashboardModel.js";
import historyModel from "../src/electron/renderer/limits/historyModel.js";
import tokenRate from "../src/electron/renderer/tokenRatePresentation.js";

const root = new URL("../", import.meta.url);
test("reference rendering keeps code literal, escapes raw HTML and rejects executable links", () => {
  const html = renderReference('# API\n\n<script>alert(1)</script>\n\n[x](javascript:alert)\n\n```js\nconst a = "<b>&";\n```\n', references[0].source);
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes('href="javascript:'));
  assert.ok(html.includes('const a = &quot;&lt;b&gt;&amp;&quot;;'));
  assert.ok(html.includes('class="code-head"'));
});

test("canonical document links stay local while implementation links keep repository context", () => {
  assert.equal(referenceHref('README.md#ui-lifecycle', references[1].source), 'plugin-reference.html#ui-lifecycle');
  assert.equal(referenceHref('author-ui-options.md#original-content-targets', references[0].source), 'plugin-ui-reference.html#original-content-targets');
  assert.equal(referenceHref('../../src/shared/plugins/manifest.js', references[0].source), 'https://github.com/Javis603/token-monitor/blob/main/src/shared/plugins/manifest.js');
  assert.equal(referenceHref('author-data-settings.md#plugin-settings', references[0].source), 'plugin-data-reference.html#plugin-settings');
  assert.equal(referenceHref('author-data-resources.md#live-token-rate', references[0].source), 'plugin-resources-reference.html#live-token-rate');
  assert.equal(referenceHref('publishing.md', references[0].source), 'plugin-publishing-reference.html');
  assert.equal(referenceHref('validation.md#author-self-check', references[0].source), 'plugin-testing-reference.html#author-self-check');
  assert.equal(referenceHref('//external.test', references[0].source), null);
  assert.equal(referenceHref('data:text/html,example', references[0].source), null);
  assert.equal(referenceHref('../../../escape', references[0].source), null);
});

test("built references contain current canonical content and source-context Markdown links", async () => {
  for (const reference of references) {
    const markdown = await readFile(new URL(reference.source, root), 'utf8');
    const html = await readFile(new URL(`_site/docs/${reference.page}.html`, root), 'utf8');
    assert.ok(html.includes(`href="https://raw.githubusercontent.com/Javis603/token-monitor/main/${reference.source}"`));
    assert.ok(!html.includes(`href="${reference.page}.md"`));
    assert.ok(html.includes(renderReference(markdown, reference.source).split('</h1>')[1]), reference.page);
    assert.equal((html.match(/<article /g) || []).length, 1);
    assert.ok(html.includes('data-docs-shared lang="en"'));
    assert.ok(!html.includes('src="../islands.js'));
    assert.ok(html.includes('href="../docs.css'));
  }
});

test("published Markdown bookmarks remain small canonical-source pointers", async () => {
  for (const reference of references) {
    const markdown = await readFile(new URL(`_site/docs/${reference.page}.md`, root), 'utf8');
    assert.ok(markdown.includes(`[canonical Markdown](https://raw.githubusercontent.com/Javis603/token-monitor/main/${reference.source})`));
    assert.ok(markdown.length < 512, reference.page);
    assert.equal([...markdown.matchAll(/\]\(([^)]+)\)/g)].length, 1);
  }
});

test("canonical reference edits trigger Pages and each reference has a navigation entry", async () => {
  const workflow = await readFile(new URL('.github/workflows/pages.yml', root), 'utf8');
  assert.match(workflow, /concurrency:\n  group: pages-\$\{\{ github\.ref \}\}\n  cancel-in-progress: false/);
  for (const event of ['push', 'pull_request']) {
    const section = workflow.split(`  ${event}:`)[1].split(/\n  [a-z_]+:/)[0];
    assert.ok(section.includes("'docs/plugins/author-quickstart.md'"), `${event}: quickstart parity trigger missing`);
    for (const reference of references) assert.ok(section.includes(`'${reference.source}'`));
  }
  assert.ok(workflow.includes("if: github.event_name != 'pull_request' && github.ref == 'refs/heads/main'"));
  const output = new URL('_site/docs/', root);
  for (const reference of references) {
    assert.ok(workflow.includes(`'${reference.source}'`), `Pages does not watch ${reference.source}`);
    const html = await readFile(new URL(reference.page + '.html', output), 'utf8');
    assert.ok(html.includes(`<a href="${reference.page}.html" aria-current="page"`), reference.page);
  }
});

test("agent Markdown relative links resolve to repository files in their original source context", async () => {
  const { Marked } = await import('marked');
  const marked = new Marked();
  for (const reference of references) {
    const markdown = await readFile(new URL(reference.source, root), 'utf8');
    const links = [];
    marked.walkTokens(marked.lexer(markdown), token => { if (token.type === 'link') links.push(token.href); });
    const base = new URL(reference.source, 'https://raw.githubusercontent.com/Javis603/token-monitor/main/');
    for (const href of links) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('#')) continue;
      const resolved = new URL(href, base);
      const relative = resolved.pathname.split('/main/')[1];
      assert.ok(relative, `${reference.page}: ${href}`);
      assert.ok((await stat(new URL(relative, root))).isFile(), `${reference.page}: ${href}`);
    }
  }
});

for (const scenario of [
  { name: 'success', query: async () => ({ availability: 'available', rows: [{totalTokens: 42}] }), expected: 'Today snapshot: 42 tokens' },
  { name: 'not collected', query: async () => ({ availability: 'notCollected', rows: [] }), expected: 'Today snapshot: notCollected' },
  { name: 'rejection', query: async () => { throw new Error('Plugin is disabled'); }, expected: 'Today snapshot: could not read data: Plugin is disabled' }
]) test(`standalone quickstart query labels ${scenario.name} without retaining data in the mount`, async () => {
  const markdown = await readFile(new URL('docs/plugins/author-quickstart.md', root), 'utf8');
  const blocks = [...markdown.matchAll(/```js\n([\s\S]*?)```/g)].map(match => match[1]);
  const describeToday = new Function(blocks[1] + '; return describeToday;')();
  const ctx = { data: { query: async query => {
    assert.deepEqual(query, { resource: 'usage', period: 'today' });
    return scenario.query();
  } } };
  assert.equal(await describeToday(ctx), scenario.expected);
  const module = await import('data:text/javascript,' + encodeURIComponent(blocks[0]));
  const nodes = [];
  const savedDocument = globalThis.document;
  globalThis.document = { createElement: () => ({ remove() { this.removed = true; } }) };
  try {
    const mount = module.activate(ctx).mount({ append(...children) { nodes.push(...children); } }, {surface: 'page'});
    assert.equal(nodes.length, 1, 'first UI retains only its context label');
    mount.update({surface: 'page', width: 600, height: 400});
    assert.equal(nodes[0].textContent, 'My view: page');
    mount.update({surface: 'page', period: 'month', width: 800, height: 500});
    assert.equal(nodes[0].textContent, 'My view: month');
    assert.ok(!nodes[0].textContent.includes('42'), 'no previous query result remains under the new context');
    mount.dispose();
    assert.ok(nodes.every(node => node.removed));
  } finally { globalThis.document = savedDocument; }
});

test("reference cross-links and section anchors resolve in the built pages", async () => {
  const pages = new Map(await Promise.all(references.map(async reference => {
    const html = await readFile(new URL(`_site/docs/${reference.page}.html`, root), 'utf8');
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
    assert.equal(new Set(ids).size, ids.length, `duplicate id: ${reference.page}`);
    return [reference.page + '.html', { html, ids: new Set(ids) }];
  })));
  for (const [name, page] of pages) {
    for (const match of page.html.matchAll(/href="([^"]+)"/g)) {
      const url = new URL(match[1].replaceAll('&amp;', '&'), `https://docs.test/docs/${name}`);
      if (url.origin !== 'https://docs.test') continue;
      const target = url.pathname.split('/').pop();
      const hash = decodeURIComponent(url.hash.slice(1));
      if (pages.has(target) && hash) assert.ok(pages.get(target).ids.has(hash), `${name} -> ${target}#${hash}`);
    }
  }
});


test("all built guide and reference links resolve without leaving the static site", async () => {
  const output = new URL('_site/', root);
  const files = (await readdir(new URL('docs/', output))).filter(name => name.endsWith('.html'));
  const cache = new Map();
  for (const name of files) {
    const html = await readFile(new URL('docs/' + name, output), 'utf8');
    for (const match of html.matchAll(/<(?:a|link|script|img)\b[^>]*?\b(?:href|src)="([^"]+)"/g)) {
      const url = new URL(match[1].replaceAll('&amp;', '&'), `https://docs.test/docs/${name}`);
      if (url.origin !== 'https://docs.test') continue;
      let relative = decodeURIComponent(url.pathname).slice(1);
      if (!relative || relative.endsWith('/')) relative += 'index.html';
      const target = new URL(relative, output);
      assert.ok((await stat(target)).isFile(), `${name}: missing ${relative}`);
      if (url.hash && relative.endsWith('.html')) {
        if (!cache.has(relative)) cache.set(relative, await readFile(target, 'utf8'));
        const hash = decodeURIComponent(url.hash.slice(1));
        assert.ok(cache.get(relative).includes(`id="${hash}"`), `${name}: missing ${relative}#${hash}`);
      }
    }
  }
});

test("published docs use main sources and product guidance rather than development-stage notices", async () => {
  const output = new URL('_site/', root);
  for (const name of (await readdir(new URL('docs/', output))).filter(name => name.endsWith('.html'))) {
    const html = await readFile(new URL('docs/' + name, output), 'utf8');
    assert.ok(!/PR\s*#?1164|feat\/plugin-ecosystem|callout-preview|class="docs-pager"/.test(html), name);
  }
  const script = await readFile(new URL('docs.js', output), 'utf8');
  assert.ok(!/PR\s*#?1164|feat\/plugin-ecosystem/.test(script));
  const guide = await readFile(new URL('docs/plugin-quickstart.html', output), 'utf8');
  assert.ok(guide.includes('github.com/Javis603/token-monitor/blob/main/docs/plugins/author-quickstart.md'));
});

test("author guide is continuous and compatibility routes link into its chapters", async () => {
  const html = await readFile(new URL('_site/docs/plugin-quickstart.html', root), 'utf8');
  for (const anchor of ['manifest-basics', 'interface', 'data-settings', 'test-distribute', 'create-prompt']) {
    assert.ok(html.includes(`data-anchor="${anchor}"`), anchor);
  }
  for (const route of ['plugin-ui', 'plugin-data', 'plugin-share']) {
    const legacy = await readFile(new URL(`_site/docs/${route}.html`, root), 'utf8');
    assert.ok(legacy.includes('data-docs-legacy='), route);
    assert.ok(/href="plugin-quickstart.html#[^"]+"/.test(legacy), route);
  }
});


test("generic agent prompt is readable without scripts and consistent across entry points", async () => {
  const prompts = [];
  for (const page of ['index', 'plugin-quickstart']) {
    const html = await readFile(new URL(`_site/docs/${page}.html`, root), 'utf8');
    assert.ok(!/data-prompt-builder|prompt-need|prompt-surfaces|prompt-output/.test(html));
    const articles = [...html.matchAll(/<article\b[^>]*lang="([^"]+)"[^>]*>([\s\S]*?)<\/article>/g)];
    const byLanguage = new Map();
    for (const [, language, article] of articles) {
      const prompt = article.match(/<figure class="code prompt-card">[\s\S]*?<code>([\s\S]*?)<\/code>/)?.[1];
      assert.ok(prompt, `${page}: static prompt missing for ${language}`);
      assert.ok(prompt.includes('github.com/Javis603/token-monitor/blob/main/docs/plugins/author-quickstart.md'));
      assert.ok(prompt.includes('.tmplugin'), `${page}: incomplete contract`);
      byLanguage.set(language, prompt);
    }
    assert.deepEqual([...byLanguage.keys()].sort(), ['en', 'ja', 'ko', 'pt-BR', 'zh-CN', 'zh-TW']);
    prompts.push(byLanguage);
  }
  assert.deepEqual(prompts[0], prompts[1]);
});

test("guide labels use the selected language on first load", async () => {
  const { runInNewContext } = await import("node:vm");
  const ready = [];
  const label = {
    textContent: "Docs menu",
    getAttribute: name => name === "data-i18n" ? "docs.menu" : null
  };
  const context = {
    document: {
      readyState: "interactive",
      body: { classList: { contains: () => false } },
      documentElement: { lang: "en" },
      addEventListener(event, callback) { if (event === "DOMContentLoaded") ready.push(callback); },
      querySelector: () => null,
      querySelectorAll: selector => selector === "[data-i18n], [data-i18n-attr]" ? [label] : []
    },
    window: { location: { search: "", hash: "" }, navigator: { language: "ja" }, addEventListener() {} }
  };
  for (const script of ["app.js", "docs.js"]) {
    runInNewContext(await readFile(new URL(`_site/${script}`, root), "utf8"), context);
  }
  assert.equal(ready.length, 2);
  ready[0]();
  assert.equal(label.textContent, "ドキュメントのメニュー");
});

test("topic navigation encodes fragment text and highlights the final Unicode section", async () => {
  const { runInNewContext } = await import('node:vm');
  const source = await readFile(new URL('site/scripts/docs.js', root), 'utf8');
  const nodes = [];
  function element(tag) {
    const attrs = {};
    const node = {
      tagName: tag.toUpperCase(), children: [], hidden: false,
      classList: { toggle() {} },
      setAttribute(key, value) { attrs[key] = value; },
      getAttribute(key) { return key === 'href' ? this.href : attrs[key]; },
      removeAttribute(key) { delete attrs[key]; },
      appendChild(child) { this.children.push(child); },
      contains() { return false; }, addEventListener() {},
      querySelector(selector) { return this.children.find(child => '.' + child.className === selector); },
      querySelectorAll(selector) {
        const descendants = this.children.flatMap(child => [child, ...child.querySelectorAll('*')]);
        return descendants.filter(child => selector === '*' || (selector === 'a' ? child.tagName === 'A' : '.' + child.className === selector));
      },
      getBoundingClientRect() { return { top: 500 }; }
    };
    nodes.push(node);
    return node;
  }
  const headings = ['start', '數字 / #?\"<end>'].map(anchor => {
    const heading = element('h2');
    heading.setAttribute('data-anchor', anchor);
    heading.textContent = anchor;
    return heading;
  });
  const parent = element('div');
  const document = {
    scrollingElement: { scrollHeight: 1000 }, activeElement: null,
    createElement: element,
    querySelector(selector) {
      return selector.includes('aria-current') ? { parentNode: parent } : nodes.find(node => node.className === 'docs-topic-links');
    }
  };
  const context = { document, docsMessages: () => ({ 'docs.toc': 'Contents' }), window: {
    scrollY: 500, innerHeight: 500, innerWidth: 390,
    addEventListener() {}, removeEventListener() {}, requestAnimationFrame(fn) { fn(); }, setTimeout(fn) { fn(); }
  } };
  runInNewContext(source.slice(source.indexOf('function buildTopicNav('), source.indexOf('function setupDocsCopyButtons(')), context);
  context.watchTopic(context.buildTopicNav({ querySelectorAll: () => headings }));
  const links = parent.querySelectorAll('a');
  assert.equal(links.length, 2);
  assert.equal(links[1].href, '#' + encodeURIComponent(headings[1].textContent));
  assert.equal(decodeURIComponent(new URL(links[1].href, 'https://docs.test/').hash.slice(1)), headings[1].textContent);
  assert.equal(links[1].getAttribute('aria-current'), 'location');
  assert.equal(links[0].getAttribute('aria-current'), undefined);
  assert.equal(links[1].textContent, headings[1].textContent);
});

test("legacy tutorial redirects reach real sections for every supported language", async () => {
  const { runInNewContext } = await import('node:vm');
  const source = await readFile(new URL('site/scripts/docs.js', root), 'utf8');
  const fn = source.slice(source.indexOf('function redirectLegacyGuide('), source.indexOf('function scrollToHash('));
  const sections = {
    ui: ['choose', 'example', 'lifecycle', 'reference', 'render-choice', 'rich-failures'],
    data: ['permissions', 'data-decision', 'paging', 'relations', 'settings', 'plugin-settings', 'settings-conflicts'],
    share: ['catalog', 'catalog-trust', 'package', 'reference', 'release-check', 'test']
  };
  for (const lang of ['en', 'zh-TW', 'zh-CN', 'ko', 'ja', 'pt-BR']) {
    for (const [route, anchors] of Object.entries(sections)) {
      for (const anchor of ['', ...anchors, 'unknown-bookmark', '__proto__', '%invalid']) {
        for (const unified of [false, true]) {
          let target;
          const context = { URL, document: { body: { getAttribute: () => unified ? null : route } }, window: { location: {
            href: `https://docs.test/docs/plugin-${unified ? 'quickstart' : route}.html?lang=${lang}`,
            pathname: `/docs/plugin-${unified ? 'quickstart' : route}.html`,
            search: `?lang=${lang}`, hash: '#' + (unified ? route + '-' : '') + anchor, replace(value) { target = new URL(value); }
          } } };
          runInNewContext(fn, context);
          if (unified && anchor === '%invalid') {
            assert.equal(context.redirectLegacyGuide(), false);
            continue;
          }
          assert.equal(context.redirectLegacyGuide(), true);
          assert.equal(target.searchParams.get('lang'), lang);
          const html = await readFile(new URL('_site' + target.pathname, root), 'utf8');
          assert.ok(html.includes(`id="${target.hash.slice(1)}"`), target.href);
          if (!target.pathname.includes('reference')) {
            const article = html.match(new RegExp(`<article[^>]*lang="${lang}"[^>]*>([\\s\\S]*?)</article>`))[1];
            assert.ok(article.includes(`data-anchor="${target.hash.slice(1)}"`));
          }
        }
      }
    }
    for (const page of ['plugins', 'plugin-quickstart']) {
      const html = await readFile(new URL(`site/docs/${page}.html`, root), 'utf8');
      const article = html.match(new RegExp(`<article[^>]*lang="${lang}"[^>]*>([\\s\\S]*?)</article>`))[1];
      assert.ok(article.includes('plugin-distribution-reference.html#create-a-community-catalog'));
      if (page === 'plugin-quickstart') {
        for (const link of ['plugin-data-reference.html#live-updates-with-cleanup', 'plugin-data-reference.html#plugin-settings', 'plugin-resources-reference.html#live-token-rate', 'plugin-testing-reference.html#author-self-check', 'plugin-publishing-reference.html']) {
          assert.ok(article.includes(`href="${link}"`), `${lang}: ${link}`);
        }
      }
    }
  }
});

test("catalog tutorial scripts produce packages and signatures accepted by production", async t => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const { execFileSync } = require('node:child_process');
  const { parseIndex, signingKey } = require('../src/electron/plugins/catalogSources');
  const { parsePackage } = require('../src/electron/plugins/package');
  const { createPluginCatalog } = require('../src/electron/plugins/catalog');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-doc-catalog-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const docs = await readFile(new URL('docs/plugins/distribution-design.md', root), 'utf8');
  const scripts = [...docs.matchAll(/```js\n([\s\S]*?)```/g)].map(m => m[1]);
  assert.equal(scripts.length, 3);
  const quickstart = await readFile(new URL('docs/plugins/author-quickstart.md', root), 'utf8');
  const manifest = JSON.parse(quickstart.match(/```json\n([\s\S]*?)```/)[1]);
  fs.mkdirSync(path.join(scratch, 'plugin'));
  fs.writeFileSync(path.join(scratch, 'plugin/manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(scratch, 'plugin/ui.mjs'), quickstart.match(/```js\n([\s\S]*?)```/)[1]);
  execFileSync(process.execPath, [fileURLToPath(new URL('scripts/build-plugin-package.js', root)), 'plugin', 'my-panel.tmplugin'], { cwd: scratch });
  fs.writeFileSync(path.join(scratch, 'catalog-template.json'), docs.match(/```json\n([\s\S]*?)```/)[1]);
  for (let i = 0; i < scripts.length; i++) fs.writeFileSync(path.join(scratch, `${i}.cjs`), scripts[i]);
  const run = (i, ...args) => execFileSync(process.execPath, [`${i}.cjs`, ...args], { cwd: scratch });
  run(0, 'my-panel.tmplugin', 'catalog-template.json', 'catalog.json');
  run(1, 'private.pem', 'public.pem');
  run(2, 'catalog.json', 'private.pem', 'catalog-signed.json');
  const bytes = fs.readFileSync(path.join(scratch, 'my-panel.tmplugin'));
  const plain = fs.readFileSync(path.join(scratch, 'catalog.json'));
  const signed = fs.readFileSync(path.join(scratch, 'catalog-signed.json'));
  const key = signingKey(fs.readFileSync(path.join(scratch, 'public.pem'), 'utf8')).pem;
  assert.deepEqual(parseIndex(signed, key), parseIndex(plain));
  assert.equal(parsePackage(bytes).manifest.id, manifest.id);
  assert.throws(() => parseIndex(signed), /format 1/);
  const tampered = JSON.parse(signed);
  tampered.payload = Buffer.from(plain.toString().replace('My plugins', 'Changed')).toString('base64');
  assert.throws(() => parseIndex(Buffer.from(JSON.stringify(tampered)), key), /signature is invalid/);
  for (const pinned of [false, true]) {
    let packageResponse = bytes;
    const catalog = createPluginCatalog({ root: path.join(scratch, String(pinned)), catalogDirectory: path.join(scratch, 'plugin'),
      manager: { list: () => ({ plugins: [] }) }, managed: { describe() {}, cancelSource() {}, preview(pkg) { return pkg.manifest.id; } },
      fetchImpl: async url => new Response(url.endsWith('.tmplugin') ? packageResponse : pinned ? signed : plain)
    });
    t.after(() => catalog.dispose());
    const state = await catalog.addSource({ url: 'https://example.com/catalog.json', publicKey: pinned ? key : '' });
    const source = state.sources.find(s => s.kind === 'community');
    assert.equal(source.error, '');
    assert.equal(source.signed, pinned);
    assert.equal(await catalog.preview(source.id, manifest.id, manifest.version), manifest.id);
    packageResponse = Buffer.from('tampered');
    await assert.rejects(catalog.preview(source.id, manifest.id, manifest.version), /SHA-256/);
  }
});

test("six-language plugin guides use the first API and packageable manifest examples", async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { parsePackage } = require('../src/electron/plugins/package');
  for (const page of ['index', 'plugins', 'plugin-quickstart']) {
    const html = await readFile(new URL(`_site/docs/${page}.html`, root), 'utf8');
    assert.ok(!/API 2|API 1 is incompatible|Trusted Desktop|可信 Desktop|Token Monitor Desktop/.test(html), page);
    const articles = [...html.matchAll(/<article\b[^>]*lang="([^"]+)"[^>]*>([\s\S]*?)<\/article>/g)];
    assert.equal(articles.length, 6);
    if (page !== 'plugin-quickstart') continue;
    for (const [, language, article] of articles) {
      const encoded = article.match(/<code>({&quot;tmApi&quot;[\s\S]*?)<\/code>/)?.[1];
      assert.ok(encoded, language);
      const manifest = JSON.parse(encoded.replaceAll('&quot;', '"').replaceAll('&amp;', '&'));
      const quickstart = await readFile(new URL('docs/plugins/author-quickstart.md', root), 'utf8');
      const canonicalUI = quickstart.match(/```js\n([\s\S]*?)```/)[1].trim();
      const encodedUI = article.match(/<code>(export function activate[\s\S]*?)<\/code>/)?.[1];
      assert.ok(encodedUI, `${language}: complete activate(ctx) example missing`);
      const decodedUI = encodedUI.replaceAll('&quot;', '"').replaceAll('&#x27;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
      assert.equal(decodedUI.trim(), canonicalUI, `${language}: first UI differs from canonical quickstart`);
      assert.equal(manifest.tmApi, 1);
      const files = Object.fromEntries(manifest.files.map(name => [name, Buffer.from('// author fixture').toString('base64')]));
      const bytes = Buffer.from(JSON.stringify({ format: 2, manifest, files }));
      assert.equal(parsePackage(bytes).manifest.apiMajor, 1);
      assert.throws(() => parsePackage(Buffer.from(JSON.stringify({ format: 2, manifest: { ...manifest, tmApi: 2 }, files }))), /incompatible-plugin-api/);
    }
  }
});

function checkDemoQuotaHistories(now) {
  const { stats } = demoStats(now);
  const featured = {
    codex: ["Pro", ["weekly"]],
    opencode: ["Go", ["session", "weekly", "billing"]],
    devin: ["Max", ["weekly"]]
  };
  for (const [id, [plan, kinds]] of Object.entries(featured)) {
    const account = stats.limits.providers.find(provider => provider.provider === id);
    assert.equal(account?.planLabel, plan, id);
    assert.deepEqual(account.windows.map(window => window.kind), kinds, id);
  }
  const windows = stats.limits.providers.flatMap(provider => (provider.windows || []).map(window => ({ provider, window })));
  assert.ok(windows.length >= 10);
  for (const { provider, window } of windows) {
    const name = `${provider.provider}/${window.kind}`;
    const generated = demoUsageHistory(window, provider.provider, now.getTime());
    const bounds = historyModel.trendBounds(window, now.getTime(), provider.provider);
    const shown = generated.points.filter(point => point.at >= bounds.start && point.at <= bounds.end);
    assert.equal(historyModel.segments(shown).length, 1, name);
    const currentUsed = typeof window.usedPercent === 'number' ? window.usedPercent : 100 - window.remainingPercent;
    assert.equal(generated.points.at(-1)?.value, currentUsed, name);
    const shownDistribution = historyModel.distribution(shown, { now: now.getTime() });
    assert.ok(shownDistribution.buckets.every(bucket => bucket.uncertain !== true), name);
    assert.ok(generated.distribution.buckets.every(bucket => bucket.uncertain !== true), name);
  }
}

test("demo quota histories are continuous, current and fully attributed", () => {
  checkDemoQuotaHistories(new Date(2026, 11, 3, 0, 1));
  checkDemoQuotaHistories(new Date(2026, 11, 3, 13));
});

test("completed quota curves stay stable between live updates", () => {
  const now = new Date(2026, 11, 2, 1).getTime();
  function completedCycles(at) {
    const window = { kind: "weekly", usedPercent: 45, resetsAt: new Date(at + 86400000).toISOString() };
    const { points } = demoUsageHistory(window, "claude", at);
    return points.filter(point => point.at === point.reset - 1).map(point => point.value);
  }
  const before = completedCycles(now);
  assert.ok(before.length > 0);
  assert.deepEqual(completedCycles(now + 4000), before);
});

test("overnight demo totals follow live throughput without changing yesterday's history", () => {
  // The snapshot must remain valid even after its period has expired on the host.
  const now = new Date(2024, 11, 2, 1, 0);
  const before = demoStats(now);
  const after = demoStats(new Date(now.getTime() + 4000));
  const timedDelta = after.stats.periods.today.timedTokens - before.stats.periods.today.timedTokens;
  assert.ok(timedDelta > 0);
  for (const name of ["today", "month", "allTime"]) {
    const delta = after.stats.periods[name].totalTokens - before.stats.periods[name].totalTokens;
    // Each period rounds its client and model allocations to whole tokens.
    assert.ok(Math.abs(delta - timedDelta) < 10, name);
  }
  assert.equal(after.history, before.history);
  const refreshed = demoStats(new Date(now.getTime() + 300000));
  assert.notEqual(refreshed.history, before.history);
  assert.deepEqual(refreshed.history.daily.at(-2), before.history.daily.at(-2));
});

test("demo preview speed and burn match the dashboard across variable ticks and midnight", () => {
  const entries = stats => stats.devices.map(device => ({
    id: device.deviceId,
    period: device.periods.today
  }));
  let now = new Date(2026, 11, 2, 23, 59, 51).getTime();
  const dashboard = tokenRate.createLiveTokenRateGroupTracker({ now: () => now, activeMs: 12000 });
  let snapshot = demoStats(new Date(now));
  dashboard.reset(entries(demoStatsWithThroughputAt(snapshot.stats, now - DEMO_UPDATE_MS)));
  assert.equal(snapshot.rateBaselineAt, now - DEMO_UPDATE_MS);
  for (const advance of [0, 4700, 4600, 4150]) {
    const previousAt = now;
    now += advance;
    if (advance) {
      snapshot = demoStats(new Date(now), snapshot);
      assert.equal(snapshot.rateBaselineAt, previousAt);
    }
    const expected = dashboard.observe(entries(snapshot.stats)).sample;
    if (advance === 4600) {
      assert.equal(expected, null);
      assert.equal(snapshot.liveRate, null);
      continue;
    }
    assert.ok(expected.speed > 0);
    assert.equal(snapshot.liveRate.speed, expected.speed);
    assert.equal(snapshot.liveRate.burn, expected.burn);
    assert.deepEqual(snapshot.liveRate.devices.map(device => device.models), expected.devices.map(device => device.models));
  }
});

test("the built widget demo sends a live reading when enabled and extends its chart on the next tick", async () => {
  const { runInNewContext } = await import("node:vm");
  let now = new Date(2026, 11, 2, 12).getTime();
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  let refresh;
  const window = {
    location: new URL("https://example.test/app/src/electron/renderer/index.html"),
    setTimeout() {},
    clearInterval() {},
    addEventListener() {}
  };
  let snapshot = demoStats(new Date(now));
  window.parent = { tokenMonitorSiteDemo: {
    read: () => snapshot,
    subscribe(callback) { refresh = callback; return () => {}; }
  } };
  const tick = () => { snapshot = demoStats(new Date(now), snapshot); refresh(snapshot); };
  const document = { hidden: false };
  runInNewContext(await readFile(new URL("_site/app/bridge.js", root), "utf8"), {
    window, document, URLSearchParams, Date: Clock, console
  });
  const settings = await window.tokenMonitor.getSettings();
  assert.equal(settings.deviceId, "demo");
  assert.equal(settings.hubHostSecret, "");
  assert.equal(settings.secret, "");
  const readings = [];
  window.tokenMonitor.onLiveTokenRatePush(reading => readings.push(reading));
  assert.equal(readings.length, 0, "live rate is opt-in");
  await window.tokenMonitor.updateSettings({ showLiveTokenRate: true });
  assert.equal(readings.length, 1);
  assert.ok(readings[0].sample.speed > 0);
  assert.equal(readings[0].sample.deviceCount, 1, "the local-mode footer reads this device only");
  assert.ok(readings[0].sample.devices.every(device => device.id === `device:${snapshot.stats.localDeviceId}`));
  assert.equal(readings[0].history.length, 1);
  now += DEMO_UPDATE_MS;
  tick();
  assert.equal(readings.length, 2);
  assert.equal(readings[1].history.length, 2);
  assert.equal(readings[1].history[1].speed, readings[1].sample.speed);
  refresh({ ...snapshot, liveRate: null, localLiveRate: null });
  assert.equal(readings[2].sample, null);
  assert.deepEqual(readings[2].history, readings[1].history, "a missing reading keeps recent chart points");
  await window.tokenMonitor.updateSettings({ showLiveTokenRate: false });
  now += DEMO_UPDATE_MS;
  tick();
  assert.equal(readings.length, 3);
  await window.tokenMonitor.updateSettings({ showLiveTokenRate: true });
  assert.equal(readings[3].history.length, 1);
  await window.tokenMonitor.updateSettings({ hubMode: "client" });
  assert.equal(readings[4].sample.speed, snapshot.liveRate.speed, "shared mode reads the fleet");
  assert.ok(readings[4].sample.deviceCount > 1);
  assert.equal(readings[4].history.length, 1);
  now += DEMO_UPDATE_MS;
  tick();
  assert.equal(readings[5].history.length, 2);
  await window.tokenMonitor.updateSettings({ liveTokenRateScope: "device" });
  assert.equal(readings[6].sample.deviceCount, 1);
  assert.equal(readings[6].history.length, 1, "switching scopes starts a chart for the selected scope");
});

test("the homepage Dashboard finishes its first paint before restoring normal motion", async () => {
  const { runInNewContext } = await import("node:vm");
  const frames = [];
  const messages = [];
  const listeners = new Map();
  const style = {};
  const parent = { postMessage: message => messages.push(message) };
  const window = {
    parent,
    location: new URL("https://example.test/app/src/electron/renderer/dashboard/dashboard.html?embed=hero"),
    frameElement: { closest: () => ({}) },
    addEventListener: (name, listener) => listeners.set(name, listener),
    setTimeout() {}
  };
  const document = {
    createElement: () => style,
    head: { appendChild() {} },
    addEventListener() {}
  };
  runInNewContext(await readFile(new URL("_site/app/bridge.js", root), "utf8"), {
    window, document, URLSearchParams, console, performance,
    requestAnimationFrame: callback => frames.push(callback)
  });

  const { tokenMonitor } = window;
  assert.equal((await tokenMonitor.getSettings()).reduceMotion, "on");
  tokenMonitor.dashboard.ready();
  assert.equal(messages.length, 0);
  frames.shift()();
  assert.equal(messages.length, 0, "give the populated frame a paint before revealing it");
  frames.shift()();
  assert.deepEqual(messages.map(message => message.event), ["heroReady"]);
  assert.equal((await tokenMonitor.getSettings()).reduceMotion, "on");

  listeners.get("message")({
    source: parent,
    origin: window.location.origin,
    data: { type: "tm-demo-hero-visible" }
  });
  assert.equal((await tokenMonitor.getSettings()).reduceMotion, "system");
});

test("homepage captures and new preview frames start from the same demo reading", () => {
  const capture = homepageDemoStats(new Date(2026, 11, 4, 17, 15));
  const visitorTime = new Date(2027, 0, 12, 3, 45);
  const visitor = homepageDemoStats(visitorTime);
  const readings = ({ stats, liveRate }) => ({
    total: stats.periods.today.totalTokens,
    cost: stats.periods.today.costUsd,
    models: stats.periods.today.models,
    speed: liveRate.speed
  });

  assert.deepEqual(readings(visitor), readings(capture));
  assert.equal(visitor.records[0].updatedAt, visitorTime.toISOString());
  assert.equal(visitor.records[0].periodWindows.today.key, "2027-01-12");

  const next = homepageDemoStats(new Date(visitorTime.getTime() + DEMO_UPDATE_MS), DEMO_UPDATE_MS, visitor);
  assert.ok(next.stats.periods.today.totalTokens > visitor.stats.periods.today.totalTokens);
  assert.equal(next.rateBaselineAt, visitor.sampleAt);
  assert.ok(next.liveRate.speed > 0);
});

test("homepage Live Flow has no crossing links and staggers the routes from a shared device", () => {
  const now = new Date(2026, 11, 4, 17, 15);
  const { stats, history } = homepageDemoStats(now);
  const { topology } = dashboardModel.buildScopedOverview({
    stats,
    history,
    nowMs: now.getTime(),
    settings: { dashboardFlowMode: "stagger" }
  });
  const { devices, hubs, endpoints, devToHub, hubToEnd } = topology;
  assert.deepEqual(topology.counts, { devices: 3, hubs: 3, endpoints: 5, activeEdges: 9 });
  assert.deepEqual(devices.map(({ id }) => id), ["macbook-pro", "mac-mini", "windows-pc"]);
  assert.deepEqual(hubs.map(({ name }) => name), ["checkout-web", "mobile-app", "data-pipeline"]);
  assert.deepEqual(devToHub.map(({ id }) => id).sort(), [
    "d2h:mac-mini->ws:checkout-web",
    "d2h:mac-mini->ws:mobile-app",
    "d2h:macbook-pro->ws:checkout-web",
    "d2h:windows-pc->ws:data-pipeline"
  ]);

  for (const [links, fromNodes, toNodes] of [[devToHub, devices, hubs], [hubToEnd, hubs, endpoints]]) {
    const fromRank = new Map(fromNodes.map(({ id }, index) => [id, index]));
    const toRank = new Map(toNodes.map(({ id }, index) => [id, index]));
    for (const [index, link] of links.entries()) {
      for (const other of links.slice(index + 1)) {
        const fromOrder = fromRank.get(link.from) - fromRank.get(other.from);
        const toOrder = toRank.get(link.to) - toRank.get(other.to);
        assert.ok(fromOrder * toOrder >= 0, `${link.id} crosses ${other.id}`);
      }
    }
  }

  const sharedDevice = devices.find(({ flowPhase }) => flowPhase === null);
  assert.equal(sharedDevice?.id, "mac-mini");
  const branches = devToHub.filter(({ from }) => from === sharedDevice.id);
  assert.equal(new Set(branches.map(({ flowPhase }) => flowPhase)).size, 2);
});

test("homepage daily counters reset at the visitor's midnight", () => {
  const opened = new Date(2026, 11, 4, 15, 0);
  const seed = homepageDemoStats(opened);
  const wrap = (6 * 60 + 45) * 60000;
  const before = homepageDemoStats(new Date(+opened + wrap - DEMO_UPDATE_MS), wrap - DEMO_UPDATE_MS, seed);
  const after = homepageDemoStats(new Date(+opened + wrap), wrap, before);
  assert.ok(after.stats.periods.today.totalTokens > before.stats.periods.today.totalTokens);
  assert.ok(after.liveRate.speed > 0);
  const midnight = new Date(2026, 11, 5);
  const nextDay = homepageDemoStats(midnight, +midnight - +opened, after);
  assert.equal(nextDay.stats.periods.today.totalTokens, demoStats(midnight).stats.periods.today.totalTokens);
  assert.equal(nextDay.records[0].periodWindows.today.key, "2026-12-05");
});

test("renderer bundling consumes through the actual script end tag", () => {
  const source = '<script src="demo.js"></script-extra></SCRIPT ><main></main>';
  assert.equal(source.replace(SCRIPT_TAG, ""), "<main></main>");
});

test("download prompts recommend macOS on Apple devices and a release chooser on ambiguous Linux tablets", async () => {
  const { runInNewContext } = await import("node:vm");
  const html = await readFile(new URL("_site/index.html", root), "utf8");
  const head = html.slice(0, html.indexOf('<link rel="stylesheet"'));
  const boot = head.match(/<script\s*>([\s\S]*?)<\/script(?=[\t\n\f\r />])[^>]*>/i)[1];
  for (const [navigator, platform] of [
    [{ platform: "MacIntel" }, "mac"],
    [{ userAgentData: { platform: "macOS" } }, "mac"],
    [{ platform: "Win32", maxTouchPoints: 10 }, "windows"],
    [{ platform: "Linux x86_64" }, "linux"],
    [{ platform: "Linux x86_64", userAgentData: { platform: "Linux", mobile: false }, maxTouchPoints: 5 }, "generic"],
    [{ platform: "iPhone", userAgent: "iPhone like Mac OS X" }, "mac"],
    [{ userAgentData: { platform: "iOS", mobile: true } }, "mac"],
    [{ platform: "iPad" }, "mac"],
    [{ platform: "MacIntel", maxTouchPoints: 5 }, "mac"],
    [{ platform: "Linux armv8l", userAgent: "Linux; Android 15" }, "generic"],
    [{ userAgentData: { platform: "Android", mobile: true } }, "generic"],
    [{ platform: "Linux x86_64", userAgent: "X11; CrOS x86_64" }, "generic"],
    [{}, "generic"]
  ]) {
    const documentElement = { dataset: {}, classList: { add() {} } };
    const window = { navigator, location: { search: "", hash: "" } };
    const document = { documentElement, createElement: () => ({ setAttribute() {} }), head: { append() {} } };
    runInNewContext(boot, { document, navigator, window, URLSearchParams, matchMedia: () => ({ matches: false }) });
    assert.equal(documentElement.dataset.platform, platform, JSON.stringify(navigator));
  }
});

test("the homepage preloads the poster for its viewport, platform and language", async () => {
  const { runInNewContext } = await import("node:vm");
  const html = await readFile(new URL("_site/index.html", root), "utf8");
  const boot = html.match(/<script\s*>([\s\S]*?)<\/script>/i)[1];
  const pictureScript = html.match(/<script>\s*(function createHeroPoster[\s\S]*?)\s*document\.currentScript/)[1];
  for (const [platform, compact, expected] of [
    ["Win32", false, "hero-dashboard-zh-TW-windows"],
    ["MacIntel", false, "hero-dashboard-zh-TW"],
    ["Win32", true, "hero-widget-zh-TW-windows"],
    ["MacIntel", true, "hero-widget-zh-TW"]
  ]) {
    const links = [];
    const documentElement = { dataset: {}, classList: { add() {} } };
    const navigator = { platform };
    const window = { navigator, location: { search: "?lang=zh-TW", hash: "" } };
    const document = {
      documentElement,
      createElement: () => ({
        children: [],
        setAttribute() {},
        append(element) { this.children.push(element); }
      }),
      head: { append: link => links.push(link) }
    };
    const picture = runInNewContext(boot + "\n" + pictureScript + '\ncreateHeroPoster("zh-TW")', {
      document, navigator, window, URLSearchParams, matchMedia: () => ({ matches: compact })
    });
    assert.equal(links.length, 1);
    assert.equal(links[0].href, undefined);
    const candidate = picture.children[compact ? 0 : 1];
    assert.equal(links[0].imageSrcset, candidate.srcset);
    for (const [index, [suffix, density]] of [["", "1x"], ["-2x", "2x"]].entries()) {
      const [url, descriptor] = candidate.srcset.split(", ")[index].split(" ");
      assert.equal(url.split("?")[0], `assets/${expected}${suffix}.webp`);
      assert.equal(descriptor, density);
    }
    assert.deepEqual([candidate.width, candidate.height], compact ? [340, 650] : [1180, 760]);
  }
});

test("the homepage ships dark first frames at both densities for each demo locale and size", async () => {
  const { runInNewContext } = await import("node:vm");
  const languageScript = await readFile(new URL("site/scripts/language.js", root), "utf8");
  const languages = runInNewContext(languageScript + "\nsupportedLanguages", {});
  for (const lang of languages) {
    for (const [poster, width, height] of [
      [`dashboard-${lang}`, 1180, 760],
      [`dashboard-${lang}-windows`, 1180, 760],
      [`widget-${lang}`, 340, 650],
      [`widget-${lang}-windows`, 340, 650]
    ]) {
      for (const density of [1, 2]) {
        const name = `hero-${poster}${density === 2 ? "-2x" : ""}.webp`;
        const image = await readFile(new URL(`_site/assets/${name}`, root));
        const size = imageSize(image);
        assert.deepEqual([size.type, size.width, size.height], ["webp", width * density, height * density], name);
      }
      await assert.rejects(stat(new URL(`_site/assets/hero-${poster}-light.webp`, root)), { code: "ENOENT" });
    }
  }
});

test("docs code blocks receive a single copy button when app.js and docs.js run together", async () => {
  const { runInNewContext } = await import("node:vm");
  const ready = [];
  const headChildren = [];
  const blockChildren = [];
  const copied = [];
  function node(tag) {
    const classes = new Set();
    const listeners = {};
    return {
      tagName: tag.toUpperCase(),
      className: "",
      attrs: {},
      listeners,
      classList: {
        contains: name => classes.has(name),
        add: name => classes.add(name),
        remove: name => classes.delete(name),
        toggle(name, force) { if (force === undefined ? !classes.has(name) : force) classes.add(name); else classes.delete(name); }
      },
      setAttribute(k, v) { this.attrs[k] = v; },
      getAttribute(k) { return this.attrs[k]; },
      addEventListener(event, fn) { (listeners[event] ||= []).push(fn); }
    };
  }
  const head = {
    querySelector: selector => selector === ".code-copy" ? headChildren.find(child => child.className === "code-copy") || null : null,
    appendChild(child) { headChildren.push(child); }
  };
  const pre = { hasAttribute: () => true, textContent: "prompt\n" };
  const block = {
    classList: { contains: name => name === "prompt-card" },
    querySelector: selector => selector === ".code-head" ? head : selector === "pre" ? pre : null,
    appendChild(child) { blockChildren.push(child); }
  };
  const navigator = { language: "en", clipboard: { writeText: text => { copied.push(text); return Promise.resolve(); } } };
  const context = {
    URL,
    navigator,
    setTimeout: () => 1,
    clearTimeout() {},
    document: {
      readyState: "loading",
      body: { classList: { contains: () => false }, getAttribute: () => null, hasAttribute: () => false },
      documentElement: { lang: "en" },
      createElement: node,
      addEventListener(event, callback) { if (event === "DOMContentLoaded") ready.push(callback); },
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: selector => selector === ".code" ? [block] : []
    },
    window: { location: { href: "https://docs.test/docs/", pathname: "/docs/", search: "", hash: "" }, navigator, addEventListener() {} }
  };
  for (const script of ["app.js", "docs.js"]) {
    runInNewContext(await readFile(new URL(`_site/${script}`, root), "utf8"), context);
  }
  for (const fn of ready) fn();
  const buttons = headChildren.filter(child => child.className === "code-copy");
  assert.equal(buttons.length, 1);
  assert.equal(blockChildren.length, 1);
  buttons[0].listeners.click[0]();
  await Promise.resolve();
  assert.deepEqual(copied, ["prompt"]);
  assert.equal(buttons[0].classList.contains("is-copied"), true);
});

test("homepage assets resolve from source stylesheets and from the Pages bundle", async () => {
  for (const path of ["site/styles/site/foundation.css", "site/styles/site/hero.css",
    "site/styles/site/surfaces.css", "site/styles/docs.css", "_site/site.css", "_site/docs.css"]) {
    const url = new URL(path, root);
    const css = await readFile(url, "utf8");
    const assets = [...css.matchAll(/url\((["']?)((?:\.\.\/)*assets\/[^"')]+)\1\)/g)];
    assert.ok(assets.length > 0, path);
    for (const [, , source] of assets) assert.ok((await stat(new URL(source, url))).isFile(), source);
  }
});

test("the Pages build loads the desktop preview through a separate module", async () => {
  const indexUrl = new URL("_site/index.html", root);
  const html = await readFile(indexUrl, "utf8");
  const entry = html.match(/<script type="module" src="(islands\.js\?v=[^"]+)"><\/script>/);
  assert.ok(entry);
  const script = await readFile(new URL(entry[1], indexUrl), "utf8");
  const desktop = script.match(/import\("(\.\/chunks\/LiveDesktop-[^"]+\.js)"\)/);
  assert.ok(desktop);
  assert.ok((await stat(new URL(desktop[1], indexUrl))).isFile());
});

test("the live preview pages preserve synchronous bootstrap and defer subsequent scripts in order", async () => {
  const scripts = new Set();
  const headBoots = {
    "index.html": "/index.head.js",
    "dashboard/dashboard.html": "/dashboard-dashboard.head.js"
  };
  for (const page of ["index.html", "dashboard/dashboard.html", "edgeDock/index.html", "limits/history.html"]) {
    const url = new URL(`_site/app/src/electron/renderer/${page}`, root);
    const html = await readFile(url, "utf8");
    const tags = [...html.matchAll(SCRIPT_TAG)];
    const urls = tags.map(match => new URL(match[1], url));
    assert.match(urls[0].pathname, /\/bridge(?:-dock)?\.js$/, page);
    const headBoot = headBoots[page];
    const bootIndex = headBoot ? urls.findIndex(script => script.pathname.endsWith(headBoot)) : -1;
    if (headBoot) {
      assert.ok(bootIndex > 0, page);
      assert.ok(tags[bootIndex].index < html.indexOf('<link rel="stylesheet"'), page);
      assert.ok(html.slice(0, tags[bootIndex].index).includes('<meta name="color-scheme" content="dark">'), page);
    }
    for (const [index, tag] of tags.entries()) {
      assert.equal(tag[0].includes('" defer>'), index !== bootIndex, tag[1]);
    }
    const translations = urls.filter(script => script.pathname.endsWith("/i18n.js"));
    assert.equal(translations.length, 1, page);
    assert.ok(translations[0].searchParams.get("v"), page);
    scripts.add(translations[0].href);
  }
  assert.equal(scripts.size, 1);
});

test("overnight usage stays attributed on both sides of midnight as samples arrive", () => {
  const reset = new Date(2026, 11, 3, 4, 59);
  const win = { kind: "session", resetsAt: reset.toISOString(), usedPercent: 20 };
  for (const [minute, previousDay] of [[1, 10], [4, 4], [5, 3.3]]) {
    const now = new Date(2026, 11, 3, 0, minute).getTime();
    const history = demoUsageHistory(win, "claude", now);
    const points = history.points.filter(point => point.reset === reset.getTime());
    assert.equal(points[0].value, 0);
    assert.equal(points.at(-1).value, 20);
    const distribution = historyModel.distribution(points, { now });
    assert.equal(distribution.unallocated, 0);
    assert.equal(distribution.buckets.at(-2).value, previousDay);
  }
});

test("archived periods include today's attribution and report only observed throughput", () => {
  const { stats, history } = demoStats(new Date(2026, 11, 1, 13));
  assert.equal(stats.periods.month.costUsd.toFixed(2), history.monthly.at(-1).cost.toFixed(2));
  assert.equal(stats.periods.allTime.costUsd.toFixed(2), history.monthly.reduce((sum, row) => sum + row.cost, 0).toFixed(2));
  assert.equal(stats.periods.today.capabilities.throughput, true);
  assert.equal(stats.periods.month.capabilities.throughput, false);
  assert.equal(stats.periods.allTime.capabilities.throughput, false);
});

function pngDimensions(buffer) {
  assert.equal(buffer.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(buffer.subarray(12, 16).toString("ascii"), "IHDR");
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

test("built pages include absolute social metadata, canonical links, favicons, and early js/lang boot", async () => {
  const output = new URL("_site/", root);
  const rootPkg = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
  const ogUrl = "https://javis-ai.com/token-monitor/assets/og-card.png";

  const landing = await readFile(new URL("index.html", output), "utf8");
  assert.ok(landing.includes('<link rel="canonical" href="https://javis-ai.com/token-monitor/">'));
  assert.ok(landing.includes('<meta property="og:url" content="https://javis-ai.com/token-monitor/">'));
  assert.ok(landing.includes(`<meta property="og:image" content="${ogUrl}">`));
  assert.ok(landing.includes('<meta name="twitter:card" content="summary_large_image">'));
  assert.ok(landing.includes(`<meta name="twitter:image" content="${ogUrl}">`));
  assert.ok(landing.includes('href="favicon.ico"'));
  assert.ok(landing.includes('href="assets/apple-touch-icon.png"'));
  assert.ok(landing.includes('href="site.webmanifest"'));
  assert.ok(landing.includes(`>v${rootPkg.version}</span>`));

  const ldMatch = landing.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  assert.ok(ldMatch);
  const ld = JSON.parse(ldMatch[1]);
  assert.equal(ld["@type"], "SoftwareApplication");
  assert.equal(ld.softwareVersion, rootPkg.version);
  assert.equal(ld.image, ogUrl);

  const legacyRoutes = new Set(["plugin-ui.html", "plugin-data.html", "plugin-share.html"]);
  const docsFiles = (await readdir(new URL("docs/", output))).filter(name => name.endsWith(".html"));
  for (const name of docsFiles) {
    const html = await readFile(new URL(`docs/${name}`, output), "utf8");
    assert.ok(html.includes(`<meta property="og:image" content="${ogUrl}">`), name);
    assert.ok(html.includes('<meta name="twitter:card" content="summary_large_image">'), name);
    assert.ok(html.includes('href="../favicon.ico"'), name);
    assert.ok(html.includes('href="../assets/apple-touch-icon.png"'), name);
    assert.ok(html.includes('href="../site.webmanifest"'), name);
    assert.ok(html.includes('src="../assets/brand-small.png"'), name);
    assert.ok(!html.includes("../assets/icon.png"), name);
    assert.ok(html.includes('<meta name="theme-color" content="#06070a">'), name);
    assert.ok(html.includes('<body class="docs-page"'), name);
    assert.ok(html.includes('<header class="site-header" data-site-header>'), name);
    assert.ok(html.includes('<a class="nav-cta" href="../#download"'), name);
    assert.ok(html.includes('<footer class="site-footer">'), name);
    assert.ok(!html.includes('../styles.css'), name);
    assert.ok(html.includes('href="../docs.css?v='), name);
    assert.ok(html.includes('documentElement.classList.add("js")'), name);
    assert.ok(html.includes("preferredLanguage()"), name);
    if (legacyRoutes.has(name)) {
      assert.ok(html.includes('<meta name="robots" content="noindex">'), name);
      assert.ok(html.includes('<link rel="canonical" href="https://javis-ai.com/token-monitor/docs/plugin-quickstart.html">'), name);
    } else {
      const expectedPath = name === "index.html" ? "" : name;
      assert.ok(html.includes(`<link rel="canonical" href="https://javis-ai.com/token-monitor/docs/${expectedPath}">`), name);
      assert.ok(html.includes(`<meta property="og:url" content="https://javis-ai.com/token-monitor/docs/${expectedPath}">`), name);
    }
  }

  for (const reference of references) {
    const html = await readFile(new URL(`docs/${reference.page}.html`, output), "utf8");
    const desc = html.match(/<meta name="description" content="([^"]+)">/)?.[1];
    const ogDesc = html.match(/<meta property="og:description" content="([^"]+)">/)?.[1];
    assert.ok(desc && desc !== reference.title && desc.length > reference.title.length, reference.page);
    assert.equal(ogDesc, desc, reference.page);
  }

  for (const frame of ["index.html", "dashboard/dashboard.html", "edgeDock/index.html", "limits/history.html"]) {
    const html = await readFile(new URL(`app/src/electron/renderer/${frame}`, output), "utf8");
    assert.ok(html.includes('<meta name="robots" content="noindex, nofollow">'), frame);
  }
});

test("social image, favicons, manifest, crawl metadata, 404, and trimmed docs CSS exist cleanly", async () => {
  const output = new URL("_site/", root);
  assert.deepEqual(pngDimensions(await readFile(new URL("assets/og-card.png", output))), { width: 1200, height: 630 });
  assert.deepEqual(pngDimensions(await readFile(new URL("assets/apple-touch-icon.png", output))), { width: 180, height: 180 });
  assert.deepEqual(pngDimensions(await readFile(new URL("assets/icon-192.png", output))), { width: 192, height: 192 });
  assert.deepEqual(pngDimensions(await readFile(new URL("assets/icon-512.png", output))), { width: 512, height: 512 });

  const ico = await readFile(new URL("favicon.ico", output));
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.ok(ico.readUInt16LE(4) >= 1);

  const manifest = JSON.parse(await readFile(new URL("site.webmanifest", output), "utf8"));
  assert.equal(manifest.name, "Token Monitor");
  for (const icon of manifest.icons) assert.ok((await stat(new URL(icon.src, output))).isFile(), icon.src);

  const sitemap = await readFile(new URL("sitemap.xml", output), "utf8");
  assert.ok(sitemap.includes("<loc>https://javis-ai.com/token-monitor/</loc>"));
  assert.ok(!sitemap.includes("plugin-ui.html"));
  assert.ok(!sitemap.includes("/app/"));
  for (const reference of references) assert.ok(sitemap.includes(`docs/${reference.page}.html`), reference.page);

  const llms = await readFile(new URL("llms.txt", output), "utf8");
  assert.ok(llms.split("\n").includes("- Homepage: https://javis-ai.com/token-monitor/"));
  for (const reference of references) assert.ok(llms.includes(reference.source), reference.source);

  const notFound = await readFile(new URL("404.html", output), "utf8");
  assert.ok(notFound.includes('<meta name="robots" content="noindex">'));
  assert.ok(notFound.includes('href="/token-monitor/favicon.ico"'));
  assert.ok(notFound.includes('href="/token-monitor/site.webmanifest"'));
  assert.ok(notFound.includes('href="/token-monitor/"'));

  await assert.rejects(stat(new URL("styles.css", output)), { code: "ENOENT" });
  const docsCss = await readFile(new URL("docs.css", output), "utf8");
  assert.ok(Buffer.byteLength(docsCss) < 32 * 1024);
  assert.match(docsCss, /--bg:\s*#06070a/);
  assert.ok(docsCss.includes(".docs-shell"));
  assert.match(docsCss, /html:not\(\.js\)\s+\.docs-page\s+\.site-header::before\{opacity:1\}/);
  assert.match(await readFile(new URL("site.css", output), "utf8"), /html:not\(\.js\)\s+\.desk-screen\{display:none\}/);
});
