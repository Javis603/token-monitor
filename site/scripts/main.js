/* Shared behaviour for the landing page and the guides. The landing page's
   interactive product replicas are React islands (scripts/islands.jsx). */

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

/* Header dropdowns: hover opens them on desktop, while native <details>
   handles keyboard and touch. A small close delay bridges the visual
   gap between the icon and the floating menu without making it feel sticky. */
function setupMenu(menu) {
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
    if (e.target.closest("button")) {
      if (menu.contains(document.activeElement)) summary?.focus();
      closeMenu();
    }
  });
  document.addEventListener("click", function (e) {
    if (menu.hasAttribute("open") && !menu.contains(e.target)) closeMenu();
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && menu.hasAttribute("open")) {
      // Another menu may hold the focus while this one is only hovered.
      if (menu.contains(document.activeElement)) summary?.focus();
      closeMenu();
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

/* Observe the header threshold and pause decorative motion offscreen. */
function setupLandingScroll() {
  var header = document.querySelector("[data-site-header]");
  if (!window.IntersectionObserver) {
    if (!header) return;
    var onScroll = function () { header.classList.toggle("is-scrolled", window.scrollY > 12); };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return;
  }
  // Reading scrollY on every scroll can force layout while a section mounts.
  var threshold;
  var motionObserver = new IntersectionObserver(function (entries) {
    for (var entry of entries) {
      if (entry.target === threshold) header.classList.toggle("is-scrolled", !entry.isIntersecting);
      else entry.target.classList.toggle("is-offscreen", !entry.isIntersecting);
    }
  });
  if (header) {
    threshold = document.createElement("span");
    threshold.className = "header-threshold";
    threshold.setAttribute("aria-hidden", "true");
    header.before(threshold);
    motionObserver.observe(threshold);
  }
  document.querySelectorAll("[data-ambient-motion]").forEach(node => motionObserver.observe(node));
}

// Observe the whole gesture, including movement before the first intersection
// or the lazy demo host loads. One timer serves all waiting previews.
function createPreviewScroll() {
  var nativeEnd = "onscrollend" in document;
  var quietAt = 0;
  var pending = new Set();
  var timer;

  function flush() {
    var remaining = quietAt - performance.now();
    if (pending.size && remaining > 0) {
      timer = window.setTimeout(flush, Math.ceil(remaining));
      return;
    }
    timer = undefined;
    for (var callback of pending) {
      pending.delete(callback);
      callback();
    }
  }

  document.addEventListener("scroll", function () {
    // Native scrollend waits for finger release and momentum. Give it room
    // through slow drags, but recover if the end event never arrives.
    quietAt = performance.now() + (nativeEnd ? 2000 : 120);
  }, { passive: true });
  if (nativeEnd) document.addEventListener("scrollend", function () {
    quietAt = 0;
    window.clearTimeout(timer);
    flush();
  });

  return function after(callback) {
    if (performance.now() >= quietAt) {
      callback();
      return;
    }
    pending.add(callback);
    if (timer === undefined) flush();
    return function () {
      pending.delete(callback);
      if (!pending.size) {
        window.clearTimeout(timer);
        timer = undefined;
      }
    };
  };
}

// A populated poster remains usable during a fling. Only start the heavier
// renderer once the visitor has stopped with the preview still in view.
// Exclude the scrolled header and fractional intersections at section edges.
function whenPreviewSettles(element, start, { threshold = 0.05, rootMargin = "-60px 0px 0px", prepare } = {}) {
  if (typeof IntersectionObserver !== "function") {
    start();
    return;
  }
  var cancelWait;
  var paint;
  var preparation;
  function pause() {
    window.removeEventListener("scroll", schedule);
    cancelWait?.();
    window.cancelAnimationFrame(paint);
    preparation?.abort();
  }
  function stop() {
    pause();
    observer?.disconnect();
    observer = undefined;
  }
  function schedule() {
    pause();
    cancelWait = window.afterPreviewScroll(onIdle);
  }
  function onIdle() {
    // Only listen for a new swipe once the shared scroll wait has finished.
    window.addEventListener("scroll", schedule, { passive: true, once: true });
    var first, previous;
    paint = window.requestAnimationFrame(async function confirm(now) {
      // Avoid mounting on the first frame after a stall. Bound the wait
      // so a persistently slow display can still open the preview.
      first ??= now;
      if (previous === undefined || (now - previous >= 50 && now - first < 2000)) {
        previous = now;
        paint = window.requestAnimationFrame(confirm);
        return;
      }
      if (prepare) {
        preparation = new AbortController();
        var signal = preparation.signal;
        await prepare(signal);
        if (signal.aborted) return;
      }
      stop();
      start();
    });
  }
  var observer = new IntersectionObserver(function (entries) {
    var entry = entries[entries.length - 1];
    if (!observer) return;
    if (!entry.isIntersecting || entry.intersectionRatio < threshold) return pause();
    schedule();
  }, { threshold, rootMargin });
  observer.observe(element);
  return stop;
}

function setupHeroPreview() {
  var stage = document.querySelector("[data-hero-preview]");
  if (!stage) return;
  window.afterPreviewScroll = createPreviewScroll();
  var shell = stage.querySelector(".hero-stage-window-shell");
  var poster = shell.querySelector(".hero-poster");
  var compact = window.matchMedia("(max-width: 759px)");
  var frame;
  var frameLanguage;
  var pendingPoster;
  var activate = shell.querySelector(".hero-activate");
  var action = activate.querySelector("[data-i18n]");
  var focusFrame = false;
  var directStart = false;
  var timeout;
  var cancelStart;

  function setAction(loading, retry = false) {
    activate.hidden = !compact.matches && !retry;
    activate.disabled = loading;
    action.dataset.i18n = retry ? "hero.retry" : loading ? "hero.loading" : "hero.try";
    translateElement(action, translations[document.documentElement.lang]);
  }

  activate.addEventListener("click", function () { open(true); });

  function syncPosterLanguage() {
    var lang = document.documentElement.lang;
    if (poster.querySelector("picture").lang === lang) {
      pendingPoster = undefined;
      return;
    }
    if (pendingPoster?.lang === lang) return;
    var picture = createHeroPoster(lang);
    pendingPoster = picture;
    picture.querySelector("img").decode().then(function () {
      if (pendingPoster === picture && document.documentElement.lang === lang) poster.replaceChildren(picture);
    }).catch(function () {
      // Keep the current poster if its replacement cannot be decoded.
    }).finally(function () {
      if (pendingPoster === picture) pendingPoster = undefined;
    });
  }

  function syncLanguage() {
    if (!frame) return;
    var lang = document.documentElement.lang;
    var titleKey = compact.matches ? "desktop.widgetTitle" : "desktop.dashboardTitle";
    frame.title = (translations[lang] || translations.en)[titleKey];
    if (frame.hasAttribute("data-loaded") && lang !== frameLanguage) {
      frameLanguage = lang;
      frame.contentWindow?.postMessage({ type: "token-monitor-demo-language", language: lang }, window.location.origin);
    }
  }

  function fit() {
    if (frame) frame.style.setProperty("--app-scale", Math.min(1, shell.getBoundingClientRect().width / frame.width));
  }

  function reset() {
    window.removeEventListener("scroll", onScroll);
    cancelStart?.();
    cancelStart = undefined;
    syncPosterLanguage();
    stage.removeAttribute("data-live");
    poster.removeAttribute("aria-hidden");
    window.clearTimeout(timeout);
    frame?.remove();
    frame = undefined;
  }

  function open(direct = false) {
    reset();
    directStart = direct;
    focusFrame = activate.matches(":focus-visible");
    var widget = compact.matches;
    setAction(true);
    timeout = window.setTimeout(function () { setAction(false, true); }, 15000);
    window.dispatchEvent(new Event("tm-demo-start"));
    var page = widget ? "index" : "dashboard/dashboard";
    frameLanguage = document.documentElement.lang;
    frame = document.createElement("iframe");
    frame.width = widget ? 340 : 1180;
    frame.height = widget ? 650 : 760;
    frame.inert = true;
    frame.src = "app/src/electron/renderer/" + page + "." + frameLanguage + ".html?lang=" + encodeURIComponent(frameLanguage) + "&embed=" + (widget ? "hero-widget" : "hero");
    shell.querySelector(widget ? ".hero-view-widget" : ".hero-view-dash").append(frame);
    syncLanguage();
    fit();
  }

  window.addEventListener("message", function (event) {
    if (event.origin !== window.location.origin || event.source !== frame?.contentWindow) return;
    if (event.data?.type !== "tm-demo-event" || event.data.event !== "heroReady") return;
    window.clearTimeout(timeout);
    // A new swipe can begin before the first paint, even before the lazy
    // demo host has loaded. A direct activation always takes priority.
    function reveal() {
      if (event.source !== frame?.contentWindow) return;
      // A slow frame can finish while the keyboard is on Retry.
      var transferFocus = activate.matches(":focus-visible") || (focusFrame && document.activeElement === document.body);
      activate.hidden = true;
      frame.dataset.loaded = "";
      syncLanguage();
      frame.inert = false;
      if (transferFocus) frame.focus({ preventScroll: true });
      focusFrame = false;
      poster.setAttribute("aria-hidden", "true");
      stage.dataset.live = "";
      frame.contentWindow.postMessage({ type: "tm-demo-hero-visible" }, window.location.origin);
      window.dispatchEvent(new Event("tm-demo-visible"));
    }
    if (directStart) reveal();
    else cancelStart = window.afterPreviewScroll(reveal);
  });
  window.addEventListener("token-monitor-languagechange", function () {
    if (!frame) syncPosterLanguage();
    else if (stage.hasAttribute("data-live")) syncLanguage();
    else if (frameLanguage !== document.documentElement.lang) open(directStart);
  });
  window.addEventListener("token-monitor-site-demo-ready", function () {
    frame?.contentWindow?.postMessage({ type: "tm-demo-host-ready" }, window.location.origin);
  });

  function observeStage() {
    var cancelled = false;
    function watch() {
      if (cancelled) return;
      cancelStart = whenPreviewSettles(stage, open, {
        threshold: compact.matches ? 0.25 : 0.05,
        prepare: signal => window.prepareSiteDemo?.(signal)
      });
    }
    if (compact.matches) return watch();
    // Give the poster priority. The viewport or breakpoint may change during
    // decode, so check visibility afterwards, even if the image failed.
    cancelStart = function () { cancelled = true; };
    poster.querySelector("img").decode().then(watch, watch);
  }

  function onScroll() {
    if (window.scrollY <= 0) return;
    window.removeEventListener("scroll", onScroll);
    observeStage();
  }

  function prepare() {
    reset();
    setAction(false);
    // The widget is partly visible on tall phones at first paint. Wait for
    // scroll before observing it, so a jump past the preview also stays cheap.
    if (compact.matches && window.scrollY <= 0) window.addEventListener("scroll", onScroll, { passive: true });
    else observeStage();
  }
  if (compact.addEventListener) compact.addEventListener("change", prepare);
  else compact.addListener(prepare);
  if (typeof ResizeObserver === "function") new ResizeObserver(fit).observe(shell);
  else window.addEventListener("resize", fit);
  prepare();
}

function setupSite() {
  setupLanguageButtons();
  applyLanguage(preferredLanguage());
  setupHeroPreview();
  document.querySelectorAll("[data-lang-menu]").forEach(setupMenu);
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
