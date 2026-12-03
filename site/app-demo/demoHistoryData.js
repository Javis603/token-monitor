// Deterministic quota-history fixtures for the website demo. The shape is the
// renderer's stored-observation shape, but the usage curve itself is synthetic:
// monotonic inside each reset cycle, with a quiet overnight rhythm.
import windowLabels from "../../src/shared/limits/windowLabels.js";

var DAY_MS = 86400000;

function mulberry32(seed) {
  return function next() {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    var t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashString(text) {
  var hash = 2166136261;
  for (var i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function dayKey(at) {
  var date = new Date(at);
  return date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0") + "-" + String(date.getDate()).padStart(2, "0");
}

function cycleMinutes(win, provider) {
  if (Number(win.windowMinutes) > 0) return Number(win.windowMinutes);
  if (win.kind === "weekly") return 10080;
  if (win.kind === "daily") return 1440;
  if (win.kind === "session" && (provider === "claude" || windowLabels.FIVE_HOUR_WINDOW_PROVIDERS.has(provider))) return 300;
  if (win.kind === "billing" || win.kind === "monthly") return 43200;
  return 0;
}

function rhythmWeight(at) {
  var date = new Date(at);
  var hour = date.getHours() + date.getMinutes() / 60;
  if (hour < 6) return 0;
  if (hour < 8) return 0.22;
  if (hour < 12) return 1;
  if (hour < 14) return 0.72;
  if (hour < 19) return 1.08;
  if (hour < 22) return 0.42;
  return 0;
}

function sameCycle(a, b) {
  return a && b && a.reset === b.reset && b.value >= a.value;
}

function certainDistribution(points, now) {
  var start = new Date(now);
  start.setDate(start.getDate() - 13);
  start.setHours(0, 0, 0, 0);
  var buckets = [];
  for (var cursor = new Date(start); buckets.length < 14 && cursor.getTime() <= now;) {
    var next = new Date(cursor);
    next.setDate(next.getDate() + 1);
    buckets.push({ key: dayKey(cursor.getTime()), at: cursor.getTime(), end: Math.min(next.getTime(), now), value: 0, observations: 0, uncertain: false });
    cursor = next;
  }
  for (var i = 1; i < points.length; i++) {
    var previous = points[i - 1];
    var point = points[i];
    if (!sameCycle(previous, point)) continue;
    var delta = point.value - previous.value;
    if (delta <= 0) continue;
    var span = Math.max(1, point.at - previous.at);
    for (var bucket of buckets) {
      var overlap = Math.min(point.at, bucket.end) - Math.max(previous.at, bucket.at);
      if (overlap > 0) {
        bucket.value += delta * overlap / span;
        bucket.observations += 1;
      }
    }
  }
  for (var finalBucket of buckets) finalBucket.value = Math.round(finalBucket.value * 100) / 100;
  return { buckets: buckets, unallocated: 0, resets: 0 };
}

export function demoUsageHistory(win, provider, now) {
  var minutes = cycleMinutes(win, provider);
  var currentUsed = typeof win.usedPercent === "number" ? win.usedPercent : 100 - Number(win.remainingPercent || 0);
  currentUsed = Math.max(0, Math.min(100, currentUsed));
  if (!minutes || !Number.isFinite(currentUsed)) return { points: [], distribution: certainDistribution([], now) };

  var duration = minutes * 60000;
  var interval = minutes <= 300 ? 300000 : 1800000;
  var reset = Date.parse(win.resetsAt);
  if (!Number.isFinite(reset)) reset = now + duration;
  while (reset <= now) reset += duration;
  while (reset - duration > now) reset -= duration;

  var coverageStart = now - 15 * DAY_MS;
  var firstEnd = reset;
  while (firstEnd - duration > coverageStart) firstEnd -= duration;

  var points = [];
  var seed = provider + ":" + String(win.kind || "") + ":" + String(win.label || "") + ":" + String(win.limitId || "");
  for (var cycleEnd = firstEnd; cycleEnd <= reset && cycleEnd - duration < now; cycleEnd += duration) {
    var cycleStart = cycleEnd - duration;
    var end = Math.min(cycleEnd, now);
    if (cycleEnd < now) end -= 1;
    if (end < cycleStart) continue;
    var currentCycle = cycleEnd === reset;
    var random = mulberry32(hashString(seed + ":" + Math.round((reset - cycleEnd) / duration)));
    var finalUsed = currentCycle ? currentUsed : 55 + random() * 40;
    var times = [cycleStart];
    for (var at = cycleStart + interval; at < end; at += interval) times.push(at);
    if (times[times.length - 1] !== end) times.push(end);
    if (times.length < 2) continue;

    var weights = [];
    var totalWeight = 0;
    for (var index = 1; index < times.length; index++) {
      var weight = rhythmWeight(times[index] - 1) * (0.78 + random() * 0.44) * (times[index] - times[index - 1]) / interval;
      weights.push(weight);
      totalWeight += weight;
    }
    if (totalWeight === 0) {
      // Keep the renderer’s per-day increments explicit at an overnight reset.
      // Unchanged readings immediately around midnight bridge the two buckets.
      var midnight = new Date(end);
      midnight.setHours(0, 0, 0, 0);
      var boundary = midnight.getTime();
      if (cycleStart < boundary && boundary <= end) {
        times = [...new Set([...times, Math.max(cycleStart, boundary - 1), boundary])].sort((a, b) => a - b);
      }
      for (var i = 1; i < times.length; i++) {
        weights[i - 1] = times[i] === boundary ? 0 : times[i] - times[i - 1];
        totalWeight += weights[i - 1];
      }
    }
    var cumulative = 0;
    for (var pointIndex = 0; pointIndex < times.length; pointIndex++) {
      if (pointIndex > 0) cumulative += weights[pointIndex - 1];
      var raw = totalWeight > 0 ? finalUsed * cumulative / totalWeight : 0;
      var reachedTotal = totalWeight > 0 ? cumulative === totalWeight : pointIndex === times.length - 1;
      var value = reachedTotal ? finalUsed : Math.min(finalUsed, Math.round(raw * 10) / 10);
      points.push({
        at: times[pointIndex],
        value: value,
        reset: cycleEnd,
        interval: interval,
        unit: "pp",
        balance: false
      });
    }
  }
  points.sort(function (a, b) { return a.at - b.at || a.reset - b.reset; });
  return { points: points, distribution: certainDistribution(points, now) };
}
