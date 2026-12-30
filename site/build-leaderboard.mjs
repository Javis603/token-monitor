// The public leaderboard page. It borrows the landing page's header and footer and
// the App's own translations, so neither is written down twice.
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build as bundle, transform } from "esbuild";
import appText from "../src/electron/renderer/i18n.js";
import { TEXT } from "./scripts/leaderboardText.js";

const APP_KEYS = /^(leaderboard\.|views\.leaderboard$|home\.(less|more)$|dashboard\.(period|stat|anatomy|heatmap)\.|dashboard\.(hero\.cacheHit|tooltip\.unclassified)$|trends\.(activeDays|currentStreak|longestStreak|peakDay)$)/;

/** Puts the link before the documentation link, at whichever depth the page sits. */
export function addLeaderboardLink(page) {
  return page.replace(/<a class="nav-docs-link" href="([^"]*)"/, (docs, href) =>
    `<a class="nav-docs-link" href="${href === "docs/" ? "" : "../"}leaderboard/" data-i18n="nav.leaderboard">Leaderboard</a>\n          ${docs}`);
}

// They take the download button's place. scripts/leaderboard.js fills in and shows one of the two.
const SIGN_IN = '<button type="button" class="nav-cta" id="lbSignIn" hidden></button>';
const ACCOUNT = '<details class="lang-menu" id="lbAccount" data-lang-menu hidden><summary class="nav-icon-btn" aria-haspopup="menu" aria-expanded="false"></summary><div class="lang-pop" role="menu"></div></details>';

export function landingPart(landing, tag) {
  const part = landing.match(new RegExp(`<${tag} class="site-${tag}"[\\s\\S]*?</${tag}>`))?.[0];
  if (!part) throw new Error(`The landing page has no site ${tag}`);
  return part.replace(/(href|src)="(?!https?:)([^"]*)"/g, (_, name, target) => `${name}="../${target === "#top" ? "" : target}"`);
}

export async function buildLeaderboard({ siteRoot, outputRoot, assetVersion, languageScript, landing, api }) {
  const read = (file) => readFile(new URL(file, siteRoot), "utf8");
  await mkdir(new URL("leaderboard/", outputRoot), { recursive: true });

  const messages = Object.fromEntries(Object.keys(TEXT).map(language => [language,
    Object.fromEntries(Object.entries(appText.MESSAGES[language]).filter(([key]) => APP_KEYS.test(key)))]));
  await bundle({
    entryPoints: [fileURLToPath(new URL("scripts/leaderboard.js", siteRoot))],
    outdir: fileURLToPath(new URL("leaderboard/", outputRoot)),
    splitting: true, chunkNames: "[name]-[hash]", loader: { ".ttf": "base64" },
    bundle: true, minify: true, format: "esm", platform: "browser", target: ["es2020"], charset: "utf8",
    define: { LEADERBOARD_API: JSON.stringify(api), APP_MESSAGES: JSON.stringify(messages) }
  });

  await copyFile(fileURLToPath(import.meta.resolve("@expo-google-fonts/inter/LICENSE_FONT")),
    new URL("leaderboard/Inter-OFL.txt", outputRoot));

  const icons = new URL("../src/electron/renderer/icons/", siteRoot);
  await mkdir(new URL("leaderboard/icons/actions/", outputRoot), { recursive: true });
  for (const file of ["actions/arrow-left-right.svg", "actions/play.svg", "actions/pause.svg", "THIRD_PARTY_NOTICES.md"]) {
    await copyFile(new URL(file, icons), new URL("leaderboard/icons/" + file, outputRoot));
  }

  const css = (await Promise.all(["styles/site/foundation.css", "styles/site/closing.css", "styles/leaderboard.css", "../src/electron/renderer/leaderboardReplay.css"].map(read))).join("\n")
    .replace(/url\((["']?)(?:\.\.\/)+assets\//g, "url($1../assets/");
  await writeFile(new URL("leaderboard/leaderboard.css", outputRoot), (await transform(css, { loader: "css", minifyWhitespace: true, charset: "utf8" })).code);

  const parts = {
    head: `<script>\n${languageScript}\ndocument.documentElement.lang = preferredLanguage();\n    </script>
    <link rel="preconnect" href="${new URL(api).origin}" crossorigin>
    <link rel="stylesheet" href="../leaderboard/leaderboard.css?v=${assetVersion}">
    <script src="../app.js?v=${assetVersion}" defer></script>
    <script type="module" src="../leaderboard/leaderboard.js?v=${assetVersion}"></script>`,
    header: addLeaderboardLink(landingPart(landing, "header")).replace(/href="\.\.\/leaderboard\/"/, 'href="../leaderboard/" aria-current="page"')
      .replace(/<a class="nav-cta"[^]*?<\/a>/, `${SIGN_IN}\n          ${ACCOUNT}`),
    footer: landingPart(landing, "footer").replace("docs/privacy.md", "$&#community-leaderboard")
  };
  const page = (await read("leaderboard.html")).replace(/<!-- build:(\w+) -->/g, (_, name) => parts[name]);
  await writeFile(new URL("leaderboard/index.html", outputRoot), page);
}
