import { buildReferences, references } from "./build-docs.mjs";
import { buildAppDemo } from "./app-demo/buildAppDemo.mjs";
import { homepageDemoStats } from "./app-demo/demoFleet.js";
import { surfaceActivity } from "./scripts/surfaceActivity.js";
import { TOOLS_DIRECTORY } from "./scripts/telemetryStore.js";
import macWidget from "../src/shared/macWidgetSnapshot.js";
import vendors from "../src/shared/vendorPresentation.js";
import { addLeaderboardLink, buildLeaderboard, landingPart } from "./build-leaderboard.mjs";
import { mkdir, rm, writeFile, copyFile, readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build as bundle, transform } from "esbuild";

const siteRoot = new URL("./", import.meta.url);
const outputRoot = new URL("../_site/", import.meta.url);
const siteOrigin = "https://javis-ai.com/token-monitor/";
// Without it the site has no leaderboard page and no link to one.
const leaderboardUrl = (process.env.TOKEN_MONITOR_LEADERBOARD_URL || "").replace(/\/+$/, "");
const rootPkg = JSON.parse(await readFile(new URL("../package.json", siteRoot), "utf8"));
const appVersion = String(rootPkg.version || "").trim();

// Landing, leaderboard and docs share foundation.css + closing.css for the same
// dark palette, typography, header and footer. The App pages embedded by the
// landing page bring their own CSS.
const siteCssFiles = ["styles/site/foundation.css", "styles/site/hero.css", "styles/site/app-window.css", "styles/site/surfaces.css", "styles/site/closing.css"];
const docsCssFiles = ["styles/site/foundation.css", "styles/site/closing.css", "styles/docs.css"];
const languageFile = "scripts/language.js";
const languageFiles = [languageFile, "scripts/i18n.js"];
// Stamped per build: the pages and the App frames they embed must never pair a
// fresh document with a bundle a browser kept from an earlier deploy.
const assetVersion = Date.now().toString(36);
// Icons are the site's own copies under site/assets/icons/ (the app's assets/icons/ stay
// mask-only currentColor and must not be mutated to serve the web). Marks the app only
// draws as ink — the brands whose art renders black — are copied verbatim and flattened
// to white by the marquee rule in styles/site/foundation.css; the rest are brand-colored.
// tray-claude / tray-codex are the real tray glyphs, masked to monochrome in the surfaces section.
const iconNames = [
  ...TOOLS_DIRECTORY.map(tool => tool.icon),
  "dsh", "newapi", "os-apple", "os-windows", "os-linux", "tray-claude", "tray-codex", "spinner", "token-monitor"
];
const viewIconNames = ["session"];
const actionIconNames = ["zap", "search", "shield-check", "check", "x"];
const deviceIconNames = ["laptop", "mini", "workstation", "server"];
const demoPosters = (await readdir(new URL("assets/", siteRoot))).filter(name =>
  /^(?:hero-dashboard|hero-widget|desktop-notch)-.+\.webp$/.test(name) || /^desktop-rail-.+\.png$/.test(name));
const assets = [
  ...demoPosters.map(name => [`assets/${name}`, `assets/${name}`]),
  ["assets/og-card.png", "assets/og-card.png"],
  ["assets/apple-touch-icon.png", "assets/apple-touch-icon.png"],
  ["assets/icon-192.png", "assets/icon-192.png"],
  ["assets/icon-512.png", "assets/icon-512.png"],
  ["assets/app-small.webp", "assets/app-small.webp"],
  ["assets/menu-quotas.png", "assets/menu-quotas.png"],
  ["assets/desktop-camera.png", "assets/desktop-camera.png"],
  ["assets/brand-small.png", "assets/brand-small.png"],
  ["assets/hero-rays.webp", "assets/hero-rays.webp"],
  ["assets/hero-rays-mobile.webp", "assets/hero-rays-mobile.webp"],
  ["assets/quota-alerts-icon.svg", "assets/quota-alerts-icon.svg"],
  ["favicon.ico", "favicon.ico"],
  ["site.webmanifest", "site.webmanifest"],
  ...(leaderboardUrl ? [] : [["404.html", "404.html"]]),
  ["THIRD_PARTY_NOTICES.md", "THIRD_PARTY_NOTICES.md"],
  ...iconNames.map((name) => [`assets/icons/${name}.svg`, `assets/icons/${name}.svg`]),
  ...viewIconNames.map((name) => [`assets/icons/views/${name}.svg`, `assets/icons/views/${name}.svg`]),
  ...actionIconNames.map((name) => [`assets/icons/actions/${name}.svg`, `assets/icons/actions/${name}.svg`]),
  ...deviceIconNames.map((name) => [`assets/icons/devices/${name}.svg`, `assets/icons/devices/${name}.svg`]),
];

const withLeaderboardLink = (page) => (leaderboardUrl ? addLeaderboardLink(page) : page);

async function concat(files) {
  const parts = [];
  for (const f of files) parts.push(await readFile(new URL(f, siteRoot), "utf8"));
  return parts.join("\n");
}
async function minifyCss(code) {
  return (await transform(code, { loader: "css", minifyWhitespace: true, charset: "utf8" })).code;
}
async function minifyJs(code) {
  return (await transform(code, { loader: "js", minify: true, charset: "utf8", target: ["es2020"] })).code;
}
function rewriteHtml(html, languageScript, heroMessages) {
  // Collapse the dev CSS links into one, then add the bundled React islands
  // beside the concatenated i18n/main script.
  return html
    .replace("/* hero-messages */{}", () => JSON.stringify(heroMessages).replaceAll("<", "\\u003c"))
    .replace(/<script src="scripts\/language\.js"><\/script>\s*<script>/, () => `<script>
${languageScript}`)
    .replace(/\s*<link rel="stylesheet" href="styles\/site\/foundation\.css(?:\?[^"]*)?">[\s\S]*?<link rel="stylesheet" href="styles\/site\/closing\.css(?:\?[^"]*)?">/, `\n    <link rel="stylesheet" href="site.css?v=${assetVersion}">`)
    .replace(/\s*<script src="scripts\/i18n\.js(?:\?[^"]*)?" defer><\/script>[\s\S]*?<script src="scripts\/main\.js(?:\?[^"]*)?" defer><\/script>/, `\n    <script src="landing.js?v=${assetVersion}" defer></script>\n    <script type="module" src="islands.js?v=${assetVersion}"></script>`)
    .replace(/<span class="release-tag" data-release-tag>v[^<]+<\/span>/, `<span class="release-tag" data-release-tag>v${appVersion}</span>`)
    .replace(/"softwareVersion":\s*"[^"]+"/, `"softwareVersion": "${appVersion}"`)
    .replaceAll("?v=hero-sample", `?v=${assetVersion}`)
    .replace(/url\((["']?)\.\.\/assets\//g, "url($1assets/");
}

await rm(outputRoot, { recursive: true, force: true });
await mkdir(new URL("assets/", outputRoot), { recursive: true }); // also creates _site/ root
await mkdir(new URL("assets/icons/", outputRoot), { recursive: true });
await mkdir(new URL("assets/icons/views/", outputRoot), { recursive: true });
await mkdir(new URL("assets/icons/actions/", outputRoot), { recursive: true });
await mkdir(new URL("assets/icons/devices/", outputRoot), { recursive: true });

const siteCss = (await concat(siteCssFiles)).replace(/url\((["']?)\.\.\/\.\.\/assets\//g, "url($1assets/");
await writeFile(new URL("site.css", outputRoot), await minifyCss(siteCss));
const mainScript = await readFile(new URL("scripts/main.js", siteRoot), "utf8");
const sharedDictionaries = await concat(languageFiles);
const landingDictionaries = sharedDictionaries + "\n" + await readFile(new URL("scripts/landingText.js", siteRoot), "utf8");
await writeFile(new URL("app.js", outputRoot), await minifyJs(sharedDictionaries + "\n" + mainScript));
await writeFile(new URL("landing.js", outputRoot), await minifyJs(landingDictionaries + "\n" + mainScript));

// Translating the title after first paint moves both lines and can push
// the downloads down. Inline just the text that sets the hero's geometry.
const messages = runInNewContext(landingDictionaries + "\ntranslations");
const heroKeys = [
  "nav.docs", "nav.star", "nav.download", "nav.leaderboard",
  "hero.release", "hero.titleA", "hero.titleB", "hero.lede",
  "cta.download.generic", "cta.download.mac", "cta.download.windows", "cta.download.linux"
];
const heroMessages = Object.fromEntries(Object.entries(messages).map(([lang, text]) =>
  [lang, Object.fromEntries(heroKeys.map(key => [key, text[key]]))]));

// Put an opening sample in the lazy card bundle. During continuous scrolling
// the visitor can see the widgets without starting a hidden App renderer.
function openingActivity() {
  const { stats, history, liveRate } = homepageDemoStats(new Date());
  const snapshot = macWidget.buildMacWidgetSnapshot(stats, { history });
  const { day, month } = snapshot.periods;
  return {
    ...surfaceActivity(stats, { ...snapshot, periods: { day, month } }, vendors.modelVendorFor),
    speed: liveRate.speed
  };
}

// islands.jsx imports src/electron/tokenNumberAnimation.js so the site's token
// readings roll with the widget's own animation instead of a second copy. The
// module is bundled here, so it is not fetched from the site root: keep its
// exported names (normalize, beginRoll, capture, duration, layoutDuration) as
// the contract this build depends on.
await bundle({
  entryPoints: ["islands.jsx", "demoHistory.js"].map(name => fileURLToPath(new URL("scripts/" + name, siteRoot))),
  outdir: fileURLToPath(outputRoot),
  chunkNames: "chunks/[name]-[hash]",
  bundle: true,
  splitting: true,
  // A literal string stays in SurfacesBento. An object define would hoist
  // the entire sample into the shared chunk imported at first paint.
  define: {
    __TM_SURFACE_PREVIEW_JSON__: JSON.stringify(JSON.stringify(openingActivity())),
    __TM_DEMO_WORKER__: JSON.stringify("demoHistory.js?v=" + assetVersion)
  },
  format: "esm",
  platform: "browser",
  target: ["es2020"],
  jsx: "automatic",
  minify: true,
  charset: "utf8",
  legalComments: "inline"
});

const rawLanguageScript = await readFile(new URL(languageFile, siteRoot), "utf8");
const languageScript = await minifyJs(rawLanguageScript);
const html = await readFile(new URL("index.html", siteRoot), "utf8");
await writeFile(new URL("index.html", outputRoot), withLeaderboardLink(rewriteHtml(html, languageScript, heroMessages)));

for (const [src, dest] of assets) await copyFile(new URL(src, siteRoot), new URL(dest, outputRoot));


// Documentation shares the landing page's foundation, header, footer and i18n,
// with a page-specific reading sheet/script. Relative paths also work under a Pages project path.
await mkdir(new URL("docs/", outputRoot), { recursive: true });
const docsCss = (await concat(docsCssFiles)).replace(/url\((["']?)(?:\.\.\/)+assets\//g, "url($1assets/");
await writeFile(new URL("docs.css", outputRoot), await minifyCss(docsCss));
await writeFile(new URL("docs.js", outputRoot), await minifyJs(await readFile(new URL("scripts/docs.js", siteRoot), "utf8")));
const docsHeader = landingPart(html, "header").replace(/href="\.\.\/docs\/"/, 'href="./" aria-current="page"');
const docsFooter = landingPart(html, "footer");
const docPages = ["index", "app", "plugins", "plugin-quickstart", "plugin-ui", "plugin-data", "plugin-share"];
for (const page of docPages) {
  const source = await readFile(new URL(`docs/${page}.html`, siteRoot), "utf8");
  const docsHtml = withLeaderboardLink(rewriteDocs(source, languageScript));
  await writeFile(new URL(`docs/${page}.html`, outputRoot), docsHtml);
}

function rewriteDocs(source, langBoot) {
  return source
    .replace(/<script src="\.\.\/scripts\/language\.js"><\/script>\s*<script>/, () => `<script>\n${langBoot}`)
    .replace(/\s*<link rel="stylesheet" href="\.\.\/styles\/site\/foundation\.css[^"]*">[\s\S]*?<link rel="stylesheet" href="\.\.\/styles\/docs\.css[^"]*">/, `\n    <link rel="stylesheet" href="../docs.css?v=${assetVersion}">`)
    .replace(/<header class="site-header"[\s\S]*?<\/header>/, () => docsHeader)
    .replace(/<footer class="site-footer"[\s\S]*?<\/footer>/, () => docsFooter)
    .replace(/\s*<script src="\.\.\/scripts\/i18n\.js[^"]*" defer><\/script>[\s\S]*?<script src="\.\.\/scripts\/docs\.js[^"]*" defer><\/script>/, `\n    <script src="../app.js?v=${assetVersion}" defer></script>\n    <script src="../docs.js?v=${assetVersion}" defer></script>`);
}

await buildReferences({ siteRoot, outputRoot, rewrite: source => withLeaderboardLink(rewriteDocs(source, languageScript)) });
// The App's own renderer pages, embedded by the landing page (see app-demo/).
await buildAppDemo({ siteRoot, outputRoot, assetVersion });
if (leaderboardUrl) await buildLeaderboard({ siteRoot, outputRoot, assetVersion, languageScript, landing: html, api: leaderboardUrl });

const sitemapPaths = [
  "",
  ...(leaderboardUrl ? ["leaderboard/"] : []),
  "docs/",
  "docs/app.html",
  "docs/plugins.html",
  "docs/plugin-quickstart.html",
  ...references.map(ref => `docs/${ref.page}.html`)
];
const sitemapXml = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ...sitemapPaths.map(rel => `  <url><loc>${siteOrigin}${rel}</loc></url>`),
  "</urlset>",
  ""
].join("\n");
await writeFile(new URL("sitemap.xml", outputRoot), sitemapXml);

const llmsTxt = [
  "# Token Monitor",
  "",
  `> Local-first desktop app that tracks live tokens, costs, limits, sessions, and usage history across ${TOOLS_DIRECTORY.length}+ AI coding tools and providers.`,
  "",
  `- Homepage: ${siteOrigin}`,
  "- Repository: https://github.com/Javis603/token-monitor",
  "- Releases: https://github.com/Javis603/token-monitor/releases/latest",
  "",
  "## Documentation",
  "",
  `- [Docs overview](${siteOrigin}docs/): Entry point for App and plugin documentation.`,
  `- [Using the App](${siteOrigin}docs/app.html): Installation, views, settings, and multi-device sync.`,
  `- [Using plugins](${siteOrigin}docs/plugins.html): Installing, configuring, and managing experimental plugins.`,
  `- [Plugin development guide](${siteOrigin}docs/plugin-quickstart.html): Manifest basics, UI, data, settings, and packaging.`,
  "",
  "## Plugin Author References (Canonical Raw Markdown)",
  "",
  ...references.map(ref => `- [${ref.title}](https://raw.githubusercontent.com/Javis603/token-monitor/main/${ref.source}) ([HTML](${siteOrigin}docs/${ref.page}.html)): ${ref.description}`),
  ""
].join("\n");
await writeFile(new URL("llms.txt", outputRoot), llmsTxt);

console.log(`Built GitHub Pages site at ${fileURLToPath(outputRoot)}`);
