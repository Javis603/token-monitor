import { createRoot } from "react-dom/client";
import SideRays from "./components/SideRays.jsx";
import HeroStage from "./components/HeroStage.jsx";
import LiveDesktop from "./components/LiveDesktop.jsx";
import ToolsDirectory from "./components/ToolsDirectory.jsx";
import SurfacesBento from "./components/SurfacesBento.jsx";
import PluginsShowcase from "./components/PluginsShowcase.jsx";
import SyncPrivacySection from "./components/SyncPrivacySection.jsx";
import { DEMO_UPDATE_MS, demoStats } from "../app-demo/demoFleet.js";

var ISLANDS = {
  "side-rays": SideRays,
  "hero-stage": HeroStage,
  "live-desktop": LiveDesktop,
  "tools-directory": ToolsDirectory,
  "surfaces-bento": SurfacesBento,
  "plugins-showcase": PluginsShowcase,
  "sync-privacy": SyncPrivacySection
};

// One clock and snapshot for all the rendered App frames on this page.
var demoSnapshot;
var demoSubscribers = new Set();
var snapshotTime = 0;
function readDemo() {
  var now = Date.now();
  if (!demoSnapshot || (!demoSubscribers.size && now - snapshotTime >= DEMO_UPDATE_MS)) {
    snapshotTime = now;
    demoSnapshot = demoStats(new Date(now), demoSnapshot);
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
window.setInterval(() => {
  if (document.hidden || !demoSubscribers.size) return;
  snapshotTime = Date.now();
  demoSnapshot = demoStats(new Date(snapshotTime), demoSnapshot);
  demoSubscribers.forEach(listener => listener(demoSnapshot));
}, DEMO_UPDATE_MS);

function mountAllIslands() {
  var nodes = document.querySelectorAll("[data-react-island]");
  nodes.forEach(function (host) {
    if (host.dataset.reactMounted === "1") return;
    var name = host.getAttribute("data-react-island");
    var Component = ISLANDS[name];
    if (!Component) return;
    host.dataset.reactMounted = "1";
    function mount() { createRoot(host).render(<Component />); }
    if (name === "live-desktop" && window.IntersectionObserver) {
      // The renderer measures its clipped Notch before it can expose a hit target.
      // Defer the whole desktop using its visible stage as the observer target.
      var observer = new IntersectionObserver(function (entries) {
        if (entries.some(entry => entry.isIntersecting)) {
          observer.disconnect();
          mount();
        }
      }, { rootMargin: "180px" });
      observer.observe(host.parentElement);
    } else {
      mount();
    }
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", mountAllIslands, { once: true });
} else {
  mountAllIslands();
}
