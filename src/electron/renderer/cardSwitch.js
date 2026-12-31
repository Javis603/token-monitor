'use strict';

(function expose(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorCardSwitch = api;
})(typeof window !== 'undefined' ? window : globalThis, () => {
  // The outgoing reading is gone before a shorter card could cut it off.
  const SWEEP_OUT = { duration: 95, easing: 'cubic-bezier(0.33, 1, 0.68, 1)', fill: 'both' };
  const SWEEP_IN = { duration: 195, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'both' };
  const SWEEP_OUT_PX = 10;
  const SWEEP_IN_PX = 13;
  const RESTING = { opacity: 1, transform: 'translate3d(0px, 0, 0)', filter: 'blur(0px)' };

  function createCardSwitch({ contentLayer, scrollSelector, enabled = () => true, reducedMotion,
    isHidden = () => document.visibilityState === 'hidden', readOpacity = node => getComputedStyle(node).opacity,
    readStyle = node => getComputedStyle(node) }) {
    let cardSwitchMotion = null;

    function clearCardSwitch() {
      const motion = cardSwitchMotion;
      cardSwitchMotion = null;
      if (!motion) return;
      motion.incoming.cancel();
      dropOutgoing(motion);
    }

    function dropOutgoing(motion) {
      motion.outgoing?.cancel();
      motion.ghost?.remove();
    }

    // With a `sweep` the readings also move, `direction` being 1 toward later cells, -1
    // toward earlier ones and 0 for neither. A `light` one brings the new reading in only.
    function captureCardSwitch(previous, sameCard, opening = false, sweep = null) {
      if (!enabled() || !previous || opening || reducedMotion() || isHidden()) {
        clearCardSwitch();
        return null;
      }
      if (sameCard) {
        if (!cardSwitchMotion) return null;
        // A live reading can rebuild this card halfway through the switch. Carry
        // the existing timeline onto its replacement instead of snapping/restarting.
        cardSwitchMotion.elapsed = cardSwitchMotion.incoming.currentTime;
        cardSwitchMotion.incoming.cancel();
        return cardSwitchMotion;
      }
      if (sweep?.light) {
        clearCardSwitch();
        return { sweep, elapsed: 0 };
      }
      if (sweep) {
        // What is on screen leaves from where it is, part way in or not.
        const { opacity, transform, filter } = readStyle(previous);
        const leaving = { opacity, transform: transform === 'none' ? RESTING.transform : transform, filter: filter === 'none' ? RESTING.filter : filter };
        const motion = { sweep, elapsed: 0, ...copyOf(previous), leaving };
        clearCardSwitch();
        return motion;
      }
      if (cardSwitchMotion) {
        // A rapid selection takes over immediately. Restarting from the partially
        // transparent incoming card would discard the still-visible outgoing one.
        clearCardSwitch();
        return null;
      }
      const opacity = readOpacity(previous);
      const copy = copyOf(previous);
      clearCardSwitch();
      return { ...copy, opacity, elapsed: 0 };
    }

    function copyOf(previous) {
      const ghost = previous.cloneNode(true);
      const scrollTops = [...previous.querySelectorAll(scrollSelector)].map(list => list.scrollTop);
      ghost.inert = true;
      ghost.setAttribute('aria-hidden', 'true');
      ghost.removeAttribute('id');
      for (const node of ghost.querySelectorAll('[id]')) node.removeAttribute('id');
      // offsetLeft/Top already include layout margins; do not apply them twice.
      Object.assign(ghost.style, { position: 'absolute', top: `${previous.offsetTop || 0}px`, left: `${previous.offsetLeft || 0}px`, margin: '0', pointerEvents: 'none' });
      return { ghost, scrollTops };
    }

    function animateCardSwitch(card, motion) {
      if (!motion) return;
      if (motion.sweep) {
        sweepCard(card, motion);
        return;
      }
      // Both readings travel together with the painted frame.
      // Crossfade the content without scaling its text.
      showCopy(motion);
      const timing = { duration: 160, easing: 'ease-in-out', fill: 'both' };
      motion.incoming = card.animate([{ opacity: 0 }, { opacity: 1 }], timing);
      motion.incoming.currentTime = motion.elapsed;
      if (!motion.outgoing) {
        motion.outgoing = motion.ghost.animate([{ opacity: motion.opacity }, { opacity: 0 }], timing);
        motion.outgoing.finished.then(() => {
          if (cardSwitchMotion === motion) clearCardSwitch();
        }, () => {});
      }
      cardSwitchMotion = motion;
    }

    function showCopy(motion) {
      contentLayer.append(motion.ghost);
      [...motion.ghost.querySelectorAll(scrollSelector)].forEach((list, index) => {
        list.scrollTop = motion.scrollTops[index];
      });
    }

    function sweepCard(card, motion) {
      const { direction, light } = motion.sweep;
      const entering = { opacity: 0, transform: `translate3d(${direction * SWEEP_IN_PX}px, 0, 0)`, ...(light ? {} : { filter: 'blur(3px)' }) };
      const { opacity, transform, filter } = RESTING;
      motion.incoming = card.animate([entering, { opacity, transform, ...(light ? {} : { filter }) }], SWEEP_IN);
      motion.incoming.currentTime = motion.elapsed;
      const { incoming } = motion;
      incoming.finished.then(() => {
        if (cardSwitchMotion === motion && motion.incoming === incoming) clearCardSwitch();
      }, () => {});
      if (motion.ghost && !motion.outgoing) {
        showCopy(motion);
        motion.outgoing = motion.ghost.animate([motion.leaving,
          { opacity: 0, transform: `translate3d(${-direction * SWEEP_OUT_PX}px, 0, 0)`, filter: 'blur(2px)' }], SWEEP_OUT);
        motion.outgoing.finished.then(() => dropOutgoing(motion), () => {});
      }
      cardSwitchMotion = motion;
    }

    return { capture: captureCardSwitch, play: animateCardSwitch, cancel: clearCardSwitch };
  }
  return { createCardSwitch };
});
