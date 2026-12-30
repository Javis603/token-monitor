// @ts-check

export function setupReveals() {
  // Native timelines own both position and opacity, including on reversal.
  if (window.CSS?.supports("(animation-timeline: view(block 0px)) and (animation-range: cover 0px exit calc(100% - 1px))")) {
    return () => {};
  }

  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  if (motion.matches || !window.IntersectionObserver) return () => {};

  // Only prepare items first seen below the viewport. A late mount or a
  // restored page can already be visible between the fold and the trigger.
  const inset = Math.min(64, Math.round(window.innerHeight * 0.06));
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting, boundingClientRect, rootBounds } of entries) {
      const top = boundingClientRect.top;
      if (!isIntersecting && rootBounds && top >= rootBounds.bottom + inset) {
        target.setAttribute("data-reveal-state", "pending");
        continue;
      }
      observer.unobserve(target);
      if (!target.hasAttribute("data-reveal-state")) continue;

      // A jump into the reading area should settle immediately.
      if (isIntersecting && rootBounds && top >= rootBounds.bottom - 64 &&
          !motion.matches && !target.matches(":focus-within, :target, :target *")) {
        target.setAttribute("data-reveal-state", "entering");
      } else {
        target.removeAttribute("data-reveal-state");
      }
    }
  }, { rootMargin: `0px 0px -${inset}px` });

  /** @param {TransitionEvent} event */
  function complete({ target, propertyName }) {
    if (propertyName === "transform" && target instanceof Element && target.getAttribute("data-reveal-state") === "entering") {
      target.removeAttribute("data-reveal-state");
    }
  }
  document.addEventListener("transitionend", complete);
  document.addEventListener("transitioncancel", complete);

  /** @param {ParentNode} root */
  function observeReveals(root) {
    root.querySelectorAll("[data-reveal-item]").forEach(item => observer.observe(item));
  }
  return observeReveals;
}
