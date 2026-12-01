import { createRoot } from "react-dom/client";
import SideRays from "./components/SideRays.jsx";
import HeroStage from "./components/HeroStage.jsx";
import LiveDesktop from "./components/LiveDesktop.jsx";
import ToolsDirectory from "./components/ToolsDirectory.jsx";
import SurfacesBento from "./components/SurfacesBento.jsx";
import PluginsShowcase from "./components/PluginsShowcase.jsx";
import SyncPrivacySection from "./components/SyncPrivacySection.jsx";

var ISLANDS = {
  "side-rays": SideRays,
  "hero-stage": HeroStage,
  "live-desktop": LiveDesktop,
  "tools-directory": ToolsDirectory,
  "surfaces-bento": SurfacesBento,
  "plugins-showcase": PluginsShowcase,
  "sync-privacy": SyncPrivacySection
};

function mountAllIslands() {
  var nodes = document.querySelectorAll("[data-react-island]");
  nodes.forEach(function (host) {
    if (host.dataset.reactMounted === "1") return;
    var name = host.getAttribute("data-react-island");
    var Component = ISLANDS[name];
    if (!Component) return;
    host.dataset.reactMounted = "1";
    createRoot(host).render(<Component />);
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", mountAllIslands, { once: true });
} else {
  mountAllIslands();
}
