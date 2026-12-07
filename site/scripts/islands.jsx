import { createRoot } from "react-dom/client";
import ToolsDirectory from "./components/ToolsDirectory.jsx";
import SurfacesBento from "./components/SurfacesBento.jsx";
import PluginsShowcase from "./components/PluginsShowcase.jsx";
import SyncPrivacySection from "./components/SyncPrivacySection.jsx";
import { DEMO_UPDATE_MS, homepageDemoStats } from "../app-demo/demoFleet.js";

var ISLANDS = {
  "tools-directory": ToolsDirectory,
  "surfaces-bento": SurfacesBento,
  "plugins-showcase": PluginsShowcase,
  "sync-privacy": SyncPrivacySection
};

// One clock and snapshot for all the rendered App frames on this page.
var demoSnapshot;
var demoSubscribers = new Set();
var snapshotTime = 0;
function updateDemo(now) {
  snapshotTime = now;
  // The page's clock starts before any frame's fallback clock, so a late host
  // can resume shared updates without sending the demo totals backwards.
  demoSnapshot = homepageDemoStats(new Date(now), performance.now(), demoSnapshot);
}
function readDemo() {
  var now = Date.now();
  if (!demoSnapshot || (!demoSubscribers.size && now - snapshotTime >= DEMO_UPDATE_MS)) {
    updateDemo(now);
  }
  return demoSnapshot;
}
window.tokenMonitorSiteDemo = {
  read: readDemo,
  subscribe(listener, section) {
    function resume() {
      var snapshot = readDemo();
      demoSubscribers.add(listener);
      listener(snapshot);
    }
    // Observe the visible section: some frames are hidden renderers that draw
    // the tray image or other previews for the surrounding desktop.
    if (!section || !window.IntersectionObserver) {
      resume();
      return () => demoSubscribers.delete(listener);
    }
    var observer = new IntersectionObserver(entries => {
      if (entries.at(-1).isIntersecting) resume();
      else demoSubscribers.delete(listener);
    });
    observer.observe(section);
    return () => {
      observer.disconnect();
      demoSubscribers.delete(listener);
    };
  }
};
window.dispatchEvent(new Event("token-monitor-site-demo-ready"));
window.setInterval(() => {
  if (document.hidden || !demoSubscribers.size) return;
  updateDemo(Date.now());
  demoSubscribers.forEach(listener => listener(demoSnapshot));
}, DEMO_UPDATE_MS);

function mountAllIslands() {
  var nodes = document.querySelectorAll("[data-react-island]");
  nodes.forEach(function (host) {
    if (host.dataset.reactMounted === "1") return;
    var name = host.getAttribute("data-react-island");
    if (name === "live-desktop") {
      host.dataset.reactMounted = "1";
      mountDesktopOnApproach(host);
    } else {
      var Component = ISLANDS[name];
      if (!Component) return;
      host.dataset.reactMounted = "1";
      createRoot(host).render(<Component />);
    }
  });
}

function mountDesktopOnApproach(host) {
  async function mount() {
    var LiveDesktop;
    try {
      ({ default: LiveDesktop } = await import("./components/LiveDesktop.jsx"));
    } catch {
      // A reload can recover both a failed fetch and an outdated chunk URL.
      var retry = host.parentElement.querySelector(".desktop-retry");
      retry.addEventListener("click", () => window.location.reload());
      retry.hidden = false;
      return;
    }
    createRoot(host).render(<LiveDesktop />);
  }
  if (!window.IntersectionObserver) {
    mount();
    return;
  }
  // The placeholder already reserves the desktop's space. Fetch the desktop
  // code and start its renderer frames when the visitor approaches that stage.
  var observer = new IntersectionObserver(function (entries) {
    if (entries.some(entry => entry.isIntersecting)) {
      observer.disconnect();
      mount();
    }
  }, { rootMargin: "480px 0px" });
  observer.observe(host.parentElement);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", mountAllIslands, { once: true });
} else {
  mountAllIslands();
}
