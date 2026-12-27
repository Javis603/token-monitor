// @ts-check
import { buildHomepageHistory } from "../app-demo/demoFleet.js";

// Only send the immutable archive. The page owns the live clock and readings.
self.onmessage = ({ data }) => {
  self.postMessage(buildHomepageHistory(new Date(data.now), data.elapsed, data.openingDay));
};
