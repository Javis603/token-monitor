/* Shared behaviour for the landing page and the guides. The landing page's
   interactive product replicas are React islands (scripts/islands.jsx). */
function reducedMotion() { return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches; }

function setupGitHubStars() {
  var el = document.querySelector("[data-github-stars]");
  if (!el || !window.fetch) return;
  var cacheKey = "token-monitor-github-stars";
  var maxAge = 60 * 60 * 1000;

  function formatCount(count) {
    var rounded = Math.round(count);
    return rounded < 10000 ? String(rounded) : rounded.toLocaleString("en-US");
  }
  function reflect(count) {
    if (!Number.isFinite(count) || count < 0) return;
    var formatted = formatCount(count);
    el.textContent = formatted;
    el.title = formatted + " GitHub stars";
  }

  try {
    var cached = JSON.parse(window.localStorage.getItem(cacheKey) || "null");
    if (cached && Number.isFinite(cached.count)) {
      reflect(cached.count);
      if (Date.now() - cached.at < maxAge) return;
    }
  } catch (e) {}

  window.fetch("https://api.github.com/repos/Javis603/token-monitor", {
    headers: { Accept: "application/vnd.github+json" }
  }).then(function (response) {
    if (!response.ok) throw new Error("GitHub returned " + response.status);
    return response.json();
  }).then(function (repo) {
    var count = Number(repo.stargazers_count);
    if (!Number.isFinite(count)) return;
    reflect(count);
    try { window.localStorage.setItem(cacheKey, JSON.stringify({ count: count, at: Date.now() })); } catch (e) {}
  }).catch(function () {
    /* The checked-in four-digit fallback keeps the navigation useful offline. */
  });
}

/* The primary download follows the visitor's OS, then upgrades itself to the
   exact latest GitHub Release asset when the API is reachable. macOS keeps the
   release chooser as its safe fallback because Safari does not reliably expose
   Apple Silicon vs Intel; Chromium's high-entropy architecture hint lets us
   select the correct .dmg without guessing. */
function setupSmartDownloads() {
  var buttons = document.querySelectorAll("[data-smart-download]");
  if (!buttons.length) return;

  var releasePage = "https://github.com/Javis603/token-monitor/releases/latest";
  var apiUrl = "https://api.github.com/repos/Javis603/token-monitor/releases/latest";
  var cacheKey = "token-monitor-latest-release-v1";
  var cacheMaxAge = 60 * 60 * 1000;
  var platform = document.documentElement.dataset.platform;
  var architecture = "";
  var assets = [];

  function messageKey(kind) {
    return "cta.download" + (kind ? "." + kind : "") + (platform === "generic" ? ".generic" : "." + platform);
  }

  function translateNode(node) {
    var messages = translations[document.documentElement.lang] || translations.en;
    translateElement(node, messages);
  }

  function assetUrlFor(key) {
    var matches = assets.filter(function (asset) {
      var name = String(asset.name || "");
      if (/\.blockmap$/i.test(name) || /\.ya?ml$/i.test(name)) return false;
      if (key === "windows") return /^Token-Monitor-Setup-.*\.exe$/i.test(name);
      if (key === "linux") return /\.AppImage$/i.test(name);
      if (key !== "mac" || !/\.dmg$/i.test(name)) return false;
      if (architecture === "arm64") return /arm64/i.test(name);
      if (architecture === "x64") return /x64/i.test(name);
      return false;
    });
    return matches.length ? matches[0].url : "";
  }

  function refreshLinks() {
    var platformLinks = document.querySelectorAll("[data-platform-download]");
    for (var i = 0; i < platformLinks.length; i++) {
      var key = platformLinks[i].getAttribute("data-platform-download");
      platformLinks[i].href = assetUrlFor(key) || releasePage;
    }
    var primaryUrl = platform === "generic" ? "" : assetUrlFor(platform);
    for (var j = 0; j < buttons.length; j++) buttons[j].href = primaryUrl || releasePage;
  }

  function refreshButtons() {
    var labelKey = messageKey("");
    var ariaKey = messageKey("aria");
    for (var i = 0; i < buttons.length; i++) {
      var label = buttons[i].querySelector("[data-smart-label]");
      if (label) {
        label.setAttribute("data-i18n", labelKey);
        translateNode(label);
      }
      buttons[i].setAttribute("data-i18n-attr", "aria-label:" + ariaKey);
      translateNode(buttons[i]);
    }
    refreshLinks();
  }

  function reflectReleaseTag(tag) {
    var value = String(tag || "").trim();
    if (!/^v?\d+\.\d+\.\d+/.test(value)) return;
    var tags = document.querySelectorAll("[data-release-tag]");
    for (var i = 0; i < tags.length; i++) tags[i].textContent = value.charAt(0) === "v" ? value : "v" + value;
  }

  function applyAssets(nextAssets) {
    if (!Array.isArray(nextAssets)) return;
    assets = nextAssets.map(function (asset) {
      return { name: String(asset.name || ""), url: String(asset.browser_download_url || asset.url || "") };
    }).filter(function (asset) { return asset.name && asset.url; });
    refreshLinks();
  }

  var cards = document.querySelectorAll("[data-platform-card]");
  for (var i = 0; i < cards.length; i++) {
    if (cards[i].getAttribute("data-platform-card") === platform) cards[i].setAttribute("data-recommended", "true");
    else cards[i].removeAttribute("data-recommended");
  }
  refreshButtons();

  try {
    var uaData = window.navigator.userAgentData;
    if (platform === "mac" && uaData && typeof uaData.getHighEntropyValues === "function") {
      uaData.getHighEntropyValues(["architecture"]).then(function (values) {
        var hint = String(values && values.architecture || "").toLowerCase();
        architecture = /arm|aarch/.test(hint) ? "arm64" : /x86|x64|amd/.test(hint) ? "x64" : "";
        refreshButtons();
      }).catch(function () {});
    }
  } catch (e) {}

  var cached = null;
  try { cached = JSON.parse(window.localStorage.getItem(cacheKey) || "null"); } catch (e) {}
  if (cached && Array.isArray(cached.assets)) applyAssets(cached.assets);
  if (cached) reflectReleaseTag(cached.tag);
  if (cached && Date.now() - Number(cached.at || 0) < cacheMaxAge) return;
  if (!window.fetch) return;

  window.fetch(apiUrl, { headers: { Accept: "application/vnd.github+json" } })
    .then(function (response) {
      if (!response.ok) throw new Error("GitHub returned " + response.status);
      return response.json();
    })
    .then(function (release) {
      var latestAssets = (release.assets || []).map(function (asset) {
        return { name: asset.name || "", url: asset.browser_download_url || "" };
      });
      applyAssets(latestAssets);
      reflectReleaseTag(release.tag_name);
      try {
        window.localStorage.setItem(cacheKey, JSON.stringify({
          at: Date.now(),
          tag: release.tag_name || "",
          assets: latestAssets
        }));
      } catch (e) {}
    })
    .catch(function () {
      /* The releases page remains a valid, architecture-safe fallback. */
    });
}

/* Language dropdown: hover opens it on desktop, while native <details>
   handles keyboard and touch. A small close delay bridges the visual
   gap between the icon and the floating menu without making it feel sticky. */
function setupLangMenu() {
  var menu = document.querySelector("[data-lang-menu]");
  if (!menu) return;
  var summary = menu.querySelector("summary");
  var hoverQuery = window.matchMedia ? window.matchMedia("(hover: hover) and (pointer: fine)") : null;
  var closeTimer = null;

  function cancelClose() {
    if (closeTimer !== null) window.clearTimeout(closeTimer);
    closeTimer = null;
  }
  function openMenu() {
    cancelClose();
    menu.setAttribute("open", "");
  }
  function closeMenu() {
    cancelClose();
    menu.removeAttribute("open");
  }
  function scheduleClose() {
    cancelClose();
    closeTimer = window.setTimeout(function () {
      if (!menu.matches(":focus-within")) closeMenu();
    }, 140);
  }

  menu.addEventListener("pointerenter", function () {
    if (hoverQuery && hoverQuery.matches) openMenu();
  });
  menu.addEventListener("pointerleave", function () {
    if (hoverQuery && hoverQuery.matches) scheduleClose();
  });
  menu.addEventListener("focusout", function () {
    window.setTimeout(function () {
      if (!menu.contains(document.activeElement)) closeMenu();
    }, 0);
  });
  if (summary) {
    summary.addEventListener("click", function (e) {
      if (hoverQuery && hoverQuery.matches && e.detail > 0) {
        e.preventDefault();
        openMenu();
      }
    });
  }
  menu.addEventListener("toggle", function () {
    if (summary) summary.setAttribute("aria-expanded", String(menu.hasAttribute("open")));
  });
  menu.addEventListener("click", function (e) {
    var t = e.target;
    while (t && t !== menu && !t.hasAttribute("data-lang")) t = t.parentElement;
    if (t && t !== menu) {
      if (menu.contains(document.activeElement)) summary?.focus();
      closeMenu();
    }
  });
  document.addEventListener("click", function (e) {
    if (menu.hasAttribute("open") && !menu.contains(e.target)) closeMenu();
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && menu.hasAttribute("open")) {
      closeMenu();
      if (summary) summary.focus();
    }
  });
}

/* Copy buttons crossfade to a check and announce the result invisibly. */
function setupCopyButtons() {
  var buttons = document.querySelectorAll("[data-copy]");
  for (var i = 0; i < buttons.length; i++) (function (button) {
    var live = button.querySelector(".copy-command-live");
    var code = button.querySelector("code");
    var timer = 0;
    button.addEventListener("click", function () {
      var text = button.getAttribute("data-copy") || "";
      var done = function (ok) {
        var messages = translations[document.documentElement.lang] || translations.en;
        if (live) live.textContent = ok ? (messages["hero.copied"] || "Copied") : (messages["hero.copyFailed"] || "Select to copy");
        button.classList.toggle("is-copied", ok);
        if (!ok && code && window.getSelection) {
          var range = document.createRange();
          range.selectNodeContents(code);
          var selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        }
        window.clearTimeout(timer);
        timer = window.setTimeout(function () {
          button.classList.remove("is-copied");
          if (live) live.textContent = "";
        }, 1600);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); });
      else done(false);
    });
    button.disabled = false;
  })(buttons[i]);
}

/* Reveal section headings once and pause decorative motion offscreen. */
function setupLandingScroll() {
  var header = document.querySelector("[data-site-header]");
  if (header) {
    var onScroll = function () { header.classList.toggle("is-scrolled", window.scrollY > 12); };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
  }
  if (!("IntersectionObserver" in window)) return;
  if (!reducedMotion()) {
    var reveals = document.querySelectorAll("[data-reveal]");
    var revealObserver = new IntersectionObserver(function (entries) {
      for (var i = 0; i < entries.length; i++) {
        if (!entries[i].isIntersecting) continue;
        entries[i].target.classList.add("is-revealed");
        revealObserver.unobserve(entries[i].target);
      }
    }, { rootMargin: "0px 0px -12% 0px" });
    for (var r = 0; r < reveals.length; r++) {
      reveals[r].classList.add("will-reveal");
      revealObserver.observe(reveals[r]);
    }
  }
  var motionObserver = new IntersectionObserver(function (entries) {
    for (var entry of entries) entry.target.classList.toggle("is-offscreen", !entry.isIntersecting);
  });
  document.querySelectorAll("[data-ambient-motion]").forEach(node => motionObserver.observe(node));
}

function setupHeroPreview() {
  var stage = document.querySelector("[data-hero-preview]");
  if (!stage) return;
  var shell = stage.querySelector(".hero-stage-window-shell");
  var view = shell.querySelector(".app-window");
  var compact = window.matchMedia("(max-width: 759px)");
  var frame;
  var frameLanguage;
  var titleKey;

  function syncLanguage() {
    var lang = document.documentElement.lang;
    frame.title = (translations[lang] || translations.en)[titleKey];
    if (frame.hasAttribute("data-loaded") && lang !== frameLanguage) {
      frameLanguage = lang;
      frame.contentWindow?.postMessage({ type: "token-monitor-demo-language", language: lang }, window.location.origin);
    }
  }

  function fit() {
    var width = Math.max(1, stage.clientWidth - (compact.matches ? 24 : 0));
    var scale = Math.min(1, width / frame.width);
    shell.style.width = Math.round(frame.width * scale) + "px";
    shell.style.height = Math.round(frame.height * scale) + "px";
    view.style.setProperty(compact.matches ? "--widget-scale" : "--app-scale", scale);
  }

  function open() {
    var widget = compact.matches;
    var kind = widget ? "widget" : "dashboard";
    var lang = document.documentElement.lang;
    var page = widget ? "index.html" : "dashboard/dashboard.html";
    titleKey = widget ? "desktop.widgetTitle" : "desktop.dashboardTitle";
    frameLanguage = lang;
    shell.className = "hero-stage-window-shell hero-stage-shell-" + kind;
    view.className = "app-window app-window--" + kind + (widget ? " hero-view-widget" : " hero-view-dash");
    frame = document.createElement("iframe");
    frame.title = (translations[lang] || translations.en)[titleKey];
    frame.width = widget ? 340 : 1180;
    frame.height = widget ? 650 : 760;
    frame.src = "app/src/electron/renderer/" + page + "?lang=" + encodeURIComponent(lang) + "&embed=" + (widget ? "hero-widget" : "hero");
    view.replaceChildren(frame);
    fit();
  }

  window.addEventListener("message", function (event) {
    if (event.origin !== window.location.origin || event.source !== frame?.contentWindow) return;
    if (event.data?.type !== "tm-demo-event" || event.data.event !== "heroReady") return;
    frame.dataset.loaded = "";
    syncLanguage();
  });
  window.addEventListener("token-monitor-languagechange", syncLanguage);
  window.addEventListener("token-monitor-site-demo-ready", function () {
    frame.contentWindow?.postMessage({ type: "tm-demo-host-ready" }, window.location.origin);
  });
  if (compact.addEventListener) compact.addEventListener("change", open);
  else compact.addListener(open);
  open();
  if (typeof ResizeObserver === "function") new ResizeObserver(fit).observe(stage);
  else window.addEventListener("resize", fit);
}

function setupSite() {
  setupLanguageButtons();
  applyLanguage(preferredLanguage());
  setupHeroPreview();
  setupLangMenu();
  setupSmartDownloads();
  setupGitHubStars();
  setupCopyButtons();
  setupLandingScroll();
}

// Start the landing preview early. Guides need the strings merged by docs.js.
if (document.readyState !== "loading" && document.body.classList.contains("landing")) {
  setupSite();
} else {
  document.addEventListener("DOMContentLoaded", setupSite, { once: true });
}
