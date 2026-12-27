import { DEMO_UPDATE_MS, homepageDemoStats, hasHomepageHistory, adoptHomepageHistory } from "../app-demo/demoFleet.js";

// One clock and snapshot for all the rendered App frames on this page.
var demoSnapshot;
var demoSubscribers = new Set();
var snapshotTime = 0;

var afterScroll = window.afterPreviewScroll;

function whenDemoReady(callback, needsHistory) {
  var preparation;
  var cancelWait = afterScroll(() => {
    if (!needsHistory() || !needsWorker()) return callback();
    // The five-minute history cache can expire while a preview is open
    // or offscreen. Check for a new swipe when the archive comes back.
    preparation = new AbortController();
    requestHistory(preparation.signal).then(() => {
      if (!preparation.signal.aborted) cancelWait = afterScroll(callback);
    });
  });
  return () => {
    cancelWait?.();
    preparation?.abort();
  };
}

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
// The hero, desktop and surface cards can approach together. Build the
// archive once, and cancel only when the last waiting preview goes away.
var historyWorker;
var historyTimeout;
var waiting = new Set();
function finishHistory() {
  waiting.forEach(finish => finish());
}
function needsWorker() {
  return window.Worker && !hasHomepageHistory(new Date(), demoSnapshot?.openingDay);
}
function requestHistory(signal) {
  return new Promise(resolve => {
    function finish() {
      signal?.removeEventListener("abort", finish);
      waiting.delete(finish);
      if (!waiting.size) {
        window.clearTimeout(historyTimeout);
        historyWorker?.terminate();
        historyWorker = undefined;
      }
      resolve();
    }
    waiting.add(finish);
    signal?.addEventListener("abort", finish, { once: true });
    if (historyWorker) return;
    try {
      historyWorker = new Worker(__TM_DEMO_WORKER__, { type: "module" });
      historyTimeout = window.setTimeout(finishHistory, DEMO_UPDATE_MS);
      var retries = 0;
      function postHistoryRequest() {
        historyWorker.postMessage({
          now: Date.now(),
          elapsed: performance.now(),
          openingDay: demoSnapshot?.openingDay
        });
      }
      historyWorker.onmessage = event => {
        var now = new Date();
        adoptHomepageHistory(now, event.data, demoSnapshot?.openingDay);
        if (!hasHomepageHistory(now, demoSnapshot?.openingDay) && retries < 1) {
          retries++;
          postHistoryRequest();
          return;
        }
        finishHistory();
      };
      historyWorker.onerror = historyWorker.onmessageerror = finishHistory;
      postHistoryRequest();
    } catch {
      // The bridge can still compute its opening reading locally.
      finishHistory();
    }
  });
}
window.tokenMonitorSiteDemo = {
  prepare(signal) {
    if (!signal?.aborted && needsWorker()) return requestHistory(signal);
  },
  // A new swipe can arrive after the iframe has already started booting.
  waitForScroll: () => new Promise(afterScroll),
  // Match the poster's fixed opening sample while sharing the expensive
  // history cache with subsequent live samples and the other previews.
  opening: () => homepageDemoStats(new Date(), 0, demoSnapshot ? { openingDay: demoSnapshot.openingDay } : undefined),
  read: readDemo,
  subscribe(listener, section) {
    function resume() {
      var snapshot = readDemo();
      demoSubscribers.add(listener);
      listener(snapshot);
    }
    // Observe the section that presents the reading, including each tab
    // of the compact desktop separately.
    if (!section || !window.IntersectionObserver) {
      resume();
      return () => demoSubscribers.delete(listener);
    }
    var cancelResume;
    function pause() {
      cancelResume?.();
      demoSubscribers.delete(listener);
    }
    var observer = new IntersectionObserver(entries => {
      if (entries.at(-1).isIntersecting) cancelResume = whenDemoReady(resume, () => !demoSubscribers.size);
      else pause();
    }, { rootMargin: "-60px 0px 0px" }); // Match the visible area below the fixed header.
    observer.observe(section);
    return () => {
      observer.disconnect();
      pause();
    };
  }
};
window.dispatchEvent(new Event("token-monitor-site-demo-ready"));
function hasVisibleSubscribers() {
  return !document.hidden && demoSubscribers.size > 0;
}
window.setTimeout(function tick() {
  whenDemoReady(() => {
    // A renderer returning to view may already have refreshed this sample.
    if (hasVisibleSubscribers()) {
      var now = Date.now();
      var age = now - snapshotTime;
      if (age >= 0 && age < DEMO_UPDATE_MS) {
        window.setTimeout(tick, DEMO_UPDATE_MS - age);
        return;
      }
      updateDemo(now);
      demoSubscribers.forEach(listener => listener(demoSnapshot));
    }
    window.setTimeout(tick, DEMO_UPDATE_MS);
  }, hasVisibleSubscribers);
}, DEMO_UPDATE_MS);
