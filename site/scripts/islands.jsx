import { setupReveals } from "./landingReveal.js";

const observeReveals = setupReveals();
observeReveals(document);

var ISLANDS = {
  "tools-directory": () => import("./components/ToolsDirectory.jsx"),
  "live-desktop": () => import("./components/LiveDesktop.jsx"),
  "surfaces-bento": () => import("./components/SurfacesBento.jsx"),
  "plugins-showcase": () => import("./components/PluginsShowcase.jsx"),
  "sync-privacy": () => import("./components/SyncPrivacySection.jsx")
};

function loadDemoHost() {
  return import("./demoHost.js");
}
function loadRenderer() {
  return import("./renderIsland.jsx");
}
// Automatic launches keep the poster up during cold history preparation.
// An explicit click can still start immediately with the bridge's own clock.
window.prepareSiteDemo = async signal => {
  try {
    await loadDemoHost();
    // The poster is decoded and scrolling has settled. Initialize React
    // alongside the history worker, before the marquee needs its first render.
    if (!signal.aborted && !navigator.connection?.saveData) {
      loadRenderer().catch(() => { /* mount handles loading failures. */ });
    }
    await window.tokenMonitorSiteDemo.prepare(signal);
  } catch { /* The bridge keeps its local clock. */ }
};
function joinHero() {
  loadDemoHost().catch(() => { /* The bridge keeps its local clock. */ });
}
if (document.querySelector("[data-hero-preview] iframe")) joinHero();
else window.addEventListener("tm-demo-start", joinHero, { once: true });

async function mount(host) {
  const name = host.dataset.reactIsland;
  try {
    const [{ renderIsland }, { default: Component }] = await Promise.all([
      loadRenderer(), ISLANDS[name](),
      (name === "live-desktop" || name === "surfaces-bento") && loadDemoHost()
    ]);
    renderIsland(host, Component, observeReveals);
  } catch {
    // A deploy may have retired the chunk URL while this page was open.
    const retry = host.parentElement.querySelector(".desktop-retry") || document.createElement("button");
    if (!retry.isConnected) {
      retry.className = "btn btn-primary";
      retry.dataset.i18n = "desktop.retry";
      retry.textContent = window.translations[document.documentElement.lang]["desktop.retry"];
      host.append(retry);
    }
    retry.addEventListener("click", () => window.location.reload());
    retry.hidden = false;
  }
}

// React and each interactive section load on approach. Observe the desktop's
// outer screen because its scene can be empty until React lays out the tabs.
function mountOnApproach(host) {
  if (!window.IntersectionObserver) return mount(host);
  const name = host.dataset.reactIsland;
  // Prepare content ahead of its independent entrance. Live previews still
  // wait for scrolling to settle before starting the App.
  const margin = { "live-desktop": 420, "tools-directory": 160 }[name] ?? 360;
  let cancelEarlyStart;
  function start() {
    if (!observer) return;
    observer.disconnect();
    observer = null;
    window.removeEventListener("tm-demo-visible", prepareMarquee);
    cancelEarlyStart?.();
    mount(host);
  }
  function prepareMarquee() {
    // Use the first quiet window after the hero handoff for the icon rows.
    // A fast scroll into the band still goes through the normal observer.
    cancelEarlyStart = window.whenPreviewSettles(host, start, { rootMargin: "0px 0px 640px" });
  }
  let observer = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) start();
  }, { rootMargin: `${margin}px 0px` });
  observer.observe(name === "live-desktop" ? host.parentElement : host);
  if (name === "tools-directory" && !navigator.connection?.saveData) {
    window.addEventListener("tm-demo-visible", prepareMarquee, { once: true });
  }
}

document.querySelectorAll("[data-react-island]").forEach(mountOnApproach);
