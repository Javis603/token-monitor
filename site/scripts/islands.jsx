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

// All embedded renderers read the same fleet. Build it once per live tick so
// scrolling into a group of frames does not start several history builds.
var demoSnapshot;
var demoTick;
window.tokenMonitorSiteDemoStats = function (now) {
  var tick = Math.floor(now.getTime() / DEMO_UPDATE_MS);
  if (tick !== demoTick) {
    demoSnapshot = demoStats(now);
    demoTick = tick;
  }
  return demoSnapshot;
};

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
