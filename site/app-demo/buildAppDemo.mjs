// Publishes the App's own renderer pages under _site/app/ so the landing page
// can embed the real UI rather than a copy of it. Each page keeps its markup and
// stylesheets. The demo bridge loads first in place of Electron's preload.
// Page-specific scripts load in their original order around the shared i18n bundle.
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { build as bundle, transform } from "esbuild";
import appText from "../../src/electron/renderer/i18n.js";
import { createDefaultSettings } from "../../src/electron/settings/defaults.mts";

const PAGES = [
  "src/electron/renderer/index.html",
  "src/electron/renderer/dashboard/dashboard.html",
  "src/electron/renderer/edgeDock/index.html",
  "src/electron/renderer/limits/history.html"
];
// Bundles sit beside rowIconMasks.js and pluginViews.js, which resolve the
// shared icon directory from document.currentScript.
const BUNDLE_DIR = "src/electron/renderer";
export const SCRIPT_TAG = /[ \t]*<script src="([^"]+)"(?: data-surfaces="([^"]+)")?(?: defer)?>[\s\S]*?<\/script(?=[\t\n\f\r />])[^>]*>\n?/gi;

function bundleName(page) {
  return page.replace(/^src\/electron\/renderer\//, "").replace(/\.html$/, "").replace(/\//g, "-");
}

async function concatScripts(repoRoot, pageDir, sources) {
  const parts = [];
  for (const source of sources) {
    const file = path.join(pageDir, source);
    const code = await readFile(file, "utf8");
    // Chrome's unload Permissions-Policy deprecation does not apply to the
    // Electron shell; in the browser demo use pagehide for the same cleanup.
    parts.push(`/* ${path.relative(repoRoot, file)} */\n${code.replaceAll("addEventListener('unload'", "addEventListener('pagehide'")}\n;`);
  }
  // `void 0` keeps the first file's 'use strict' from becoming the whole
  // bundle's directive. Minifying a plain script keeps top-level names, which
  // the files share as globals.
  const result = await transform(`void 0;\n${parts.join("\n")}`, { loader: "js", minify: true, charset: "utf8", target: "es2022", legalComments: "none" });
  return result.code;
}

// Keep the App's lookup, interpolation and English fallback. Embedded frames
// share the runtime and the selected dictionary, in the same order as the
// original deferred script. Standalone URLs still support every locale.
async function buildFrameLanguages(rendererDir, bundleDir) {
  const source = await readFile(path.join(rendererDir, "i18n.js"), "utf8");
  const runtime = source.replace(
    /const dictionaries = \{[\s\S]*?\n  \};/,
    "const dictionaries = { en: () => (__TM_EN_MESSAGES__) };"
  );
  if (runtime === source) throw new Error("Cannot split renderer dictionaries");
  const result = await transform(runtime, {
    minify: true,
    charset: "utf8",
    target: "es2022",
    define: { __TM_EN_MESSAGES__: JSON.stringify(appText.MESSAGES.en) }
  });
  await writeFile(path.join(bundleDir, "i18n-base.js"), result.code);
  for (const [lang, messages] of Object.entries(appText.MESSAGES)) {
    if (lang === "en") continue;
    const localized = await transform("window.TokenMonitorI18n.MESSAGES[__TM_LANG__]=__TM_MESSAGES__;", {
      minify: true,
      charset: "utf8",
      target: "es2022",
      define: {
        __TM_LANG__: JSON.stringify(lang),
        __TM_MESSAGES__: JSON.stringify(messages)
      }
    });
    await writeFile(path.join(bundleDir, `i18n-${lang}.js`), localized.code);
  }
}

export async function buildAppDemo({ siteRoot, outputRoot, assetVersion }) {
  const repoRoot = fileURLToPath(new URL("../", siteRoot));
  const appRoot = fileURLToPath(new URL("app/", outputRoot));
  await mkdir(appRoot, { recursive: true });

  // Stylesheets and the images they reference, plus the shared icon set.
  const bundleDir = path.join(appRoot, BUNDLE_DIR);
  const rendererDir = path.join(repoRoot, BUNDLE_DIR);
  const stylesheets = [];
  await cp(rendererDir, bundleDir, {
    recursive: true,
    filter(source, dest) {
      if (source.endsWith(".css")) {
        stylesheets.push({ source, dest });
        return false;
      }
      return !/\.(js|cjs|mjs|md|html)$/.test(source);
    }
  });
  // Retain each stylesheet's original path so relative icons and @imports
  // keep resolving and frames can reuse the same cached styles.
  for (const { source, dest } of stylesheets) {
    let css = await readFile(source, "utf8");
    if (source === path.join(rendererDir, "styles.css")) {
      css += "\n" + await readFile(new URL("widget.css", import.meta.url), "utf8");
    }
    const result = await transform(css, { loader: "css", minifyWhitespace: true, charset: "utf8" });
    await writeFile(dest, result.code);
  }
  await cp(path.join(repoRoot, "assets/icons"), path.join(appRoot, "assets/icons"), { recursive: true });

  // All four frames use the same translation dictionaries. Keep one cacheable
  // script and retain its original position among each renderer's globals.
  await writeFile(path.join(bundleDir, "i18n.js"), await concatScripts(repoRoot, rendererDir, ["i18n.js"]));
  await buildFrameLanguages(rendererDir, bundleDir);
  for (const page of PAGES) {
    const pagePath = path.join(repoRoot, page);
    const pageDir = path.dirname(pagePath);
    const html = await readFile(pagePath, "utf8");
    const [head, body] = html.split("</head>");
    const headScripts = [...head.matchAll(SCRIPT_TAG)].map((match) => match[1]);
    const bodyTags = [...body.matchAll(SCRIPT_TAG)];
    const bodyScripts = bodyTags.map(match => match[1]);
    const name = bundleName(page);
    const relBundle = path.relative(path.dirname(path.join(appRoot, page)), bundleDir) || ".";
    // The Edge Dock page also renders the Notch, whose data the App builds in
    // its main process; only that page carries those builders.
    const bridgeFile = page.includes("/edgeDock/") ? "bridge-dock.js" : "bridge.js";
    const relBridge = path.relative(path.dirname(path.join(appRoot, page)), path.join(appRoot, bridgeFile));
    const i18nIndex = bodyScripts.findIndex(src => path.resolve(pageDir, src) === path.join(rendererDir, "i18n.js"));
    if (i18nIndex < 0) throw new Error("Missing renderer translations in " + page);
    async function writePart(suffix, sources) {
      if (!sources.length) return null;
      const file = `${name}.${suffix}.js`;
      await writeFile(path.join(bundleDir, file), await concatScripts(repoRoot, pageDir, sources));
      return file;
    }
    const headBoot = await writePart("head", headScripts);
    const scripts = [
      await writePart("before-i18n", bodyScripts.slice(0, i18nIndex)),
      "i18n.js",
      await writePart("body", bodyScripts.slice(i18nIndex + 1))
    ].filter(Boolean);
    // Head bootstrap sets appearance classes before the stylesheets load.
    // The bridge and body bundles defer in order and share the same globals.
    // overlayScrollbar.js checks document.currentScript to pick the surface.
    // Keep that attribute on the deferred bundle containing the script.
    const surfaceTag = bodyTags.find(match => match[2]);
    const surfacePart = bodyTags.indexOf(surfaceTag) < i18nIndex ? "before-i18n" : "body";
    const script = (file, deferred = true) => {
      const surface = surfaceTag && file.endsWith(`/${name}.${surfacePart}.js`)
        ? ` data-surfaces="${surfaceTag[2]}"` : "";
      return `    <script src="${file}?v=${assetVersion}"${surface}${deferred ? " defer" : ""}></script>\n`;
    };
    const firstBodyScript = body.search(SCRIPT_TAG);
    const rewrittenBody = body.slice(0, firstBodyScript)
      + scripts.map(file => script(`${relBundle}/${file}`)).join("")
      + body.slice(firstBodyScript).replace(SCRIPT_TAG, "");
    const rewrittenHead = head.replace(/(<link rel="stylesheet" href="[^"]+\.css)"/g, '$1?v=' + assetVersion + '"').replace(SCRIPT_TAG, "")
      .replace(/(<head>\n?)/, `$1    <meta name="robots" content="noindex, nofollow">\n    <meta name="color-scheme" content="dark">\n${script(relBridge)}${headBoot ? script(`${relBundle}/${headBoot}`, false) : ""}`);
    await mkdir(path.dirname(path.join(appRoot, page)), { recursive: true });
    const document = `${rewrittenHead}</head>${rewrittenBody}`;
    await writeFile(path.join(appRoot, page), document);
    for (const lang of Object.keys(appText.MESSAGES)) {
      const localized = document.replace(script(`${relBundle}/i18n.js`),
        script(`${relBundle}/i18n-base.js`) + (lang === "en" ? "" : script(`${relBundle}/i18n-${lang}.js`)));
      await writeFile(path.join(appRoot, page.replace(".html", `.${lang}.html`)), localized);
    }
  }

  // Only synthetic inputs belong in this public bundle.
  const defaults = createDefaultSettings({ env: {}, platform: "darwin", getDefaultDeviceId: () => "demo" });
  for (const [entry, out] of [["app-demo/bridge.js", "bridge.js"], ["app-demo/bridgeDock.js", "bridge-dock.js"]]) await bundle({
    entryPoints: [fileURLToPath(new URL(entry, siteRoot))],
    outfile: path.join(appRoot, out),
    bundle: true,
    format: "iife",
    platform: "browser",
    target: ["es2020"],
    minify: true,
    logLevel: "warning",
    define: { __TM_DEFAULT_SETTINGS__: JSON.stringify(defaults) }
  });
}
