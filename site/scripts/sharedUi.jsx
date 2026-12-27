import { useEffect, useState } from "react";

export function useMediaQuery(query) {
  var [matches, setMatches] = useState(function () {
    return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches;
  });
  useEffect(function watch() {
    if (typeof window.matchMedia !== "function") return undefined;
    var media = window.matchMedia(query);
    function update() { setMatches(media.matches); }
    update();
    if (typeof media.addEventListener === "function") media.addEventListener("change", update);
    else media.addListener(update);
    return function cleanup() {
      if (typeof media.removeEventListener === "function") media.removeEventListener("change", update);
      else media.removeListener(update);
    };
  }, [query]);
  return matches;
}

// Keep controls responsive even while the still preview is on screen.
// A direct selection can start the live renderer before scrolling settles.
export function usePreviewStart(sectionRef, enabled = true) {
  const [started, setStarted] = useState(false);
  useEffect(() => {
    if (enabled && !started) {
      return window.whenPreviewSettles(sectionRef.current, () => setStarted(true), {
        prepare: window.tokenMonitorSiteDemo.prepare
      });
    }
  }, [sectionRef, started, enabled]);
  return [started, () => setStarted(true)];
}

export function useVisibleDemo(sectionRef, enabled = true) {
  var [snapshot, setSnapshot] = useState(null);
  useEffect(() => {
    if (enabled) return window.tokenMonitorSiteDemo.subscribe(setSnapshot, sectionRef.current);
  }, [sectionRef, enabled]);
  return snapshot;
}

export function prefersReducedMotion() {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function IconMask({ src, className = "", size }) {
  var style = {
    WebkitMaskImage: `url(${src})`,
    maskImage: `url(${src})`
  };
  if (size) {
    style.width = `${size}px`;
    style.height = `${size}px`;
  }
  return <span className={`tm-mask-icon ${className}`.trim()} style={style} aria-hidden="true" />;
}

export function BrandIcon({ src, className = "" }) {
  return <img className={`tm-brand-img ${className}`.trim()} src={src} alt="" loading="lazy" />;
}


// A sibling material layer samples the desktop outside an iframe's clip-path.
export function silhouetteMask(shape) {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + shape.width + ' ' + shape.height + '"><path d="' + shape.d + '"/></svg>';
  const mask = 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '")';
  return { WebkitMaskImage: mask, maskImage: mask };
}
