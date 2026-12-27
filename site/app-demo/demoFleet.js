// Demo fleet for the website's embedded App pages. Each device is described as
// the documented ingest payload (docs/API.md, POST /api/ingest) and passed
// through the Hub's own merge and aggregation (src/shared/usage.js), so the App
// renderer receives exactly what a real Hub would hand it. Dates are relative to
// the visitor's clock, so "today" in the demo is always today.
import usage from "../../src/shared/usage.js";
import historyApi from "../../src/shared/history.js";
import tokenRate from "../../src/electron/renderer/tokenRatePresentation.js";

export const DEMO_UPDATE_MS = 4000;
const openingSample = new Date(2026, 11, 4, 17, 15);

// The homepage's captures and live counters start at the same point on the
// activity curve. Record timestamps and calendar labels still use local time.
export function homepageDemoStats(now, elapsedMs = 0, previous) {
  var openingDay = previous?.openingDay || localKey(now);
  // Subsequent visitor days follow the local clock, including the daily reset.
  if (openingDay !== localKey(now)) return { ...demoStats(now, previous), openingDay };
  var sample = new Date(openingSample.getTime() + elapsedMs);
  return { ...demoStats(now, previous, sample, openingSample), openingDay };
}

var DAY_MS = 86400000;
var HISTORY_DAYS = 548;
var FLEET_TODAY_BASELINE = 1.12e9;
var FLEET_ALL_TIME_TARGET = 520e9;

var CLIENT_MODELS = {
  claude: [["claude-fable-5-2", 0.82, 3], ["claude-sonnet-5", 0.18, 1.5]],
  codex: [["gpt-6.2-astra", 0.76, 1.25], ["gpt-5.6-mini", 0.24, 0.3]],
  cursor: [["grok-4.7", 1, 0.9]],
  opencode: [["deepseek-v4.1-flash", 0.78, 0.5], ["gpt-5.6-mini", 0.22, 0.3]],
  kimi: [["kimi-k3", 1, 0.6]],
  copilot: [["gpt-5.6-mini", 0.64, 0.3], ["claude-sonnet-5", 0.36, 1.5]],
  antigravity: [["gemini-4-neon", 1, 1.1]],
  droid: [["gpt-5.6-mini", 1, 0.3]],
  amp: [["claude-sonnet-5", 1, 1.5]]
};

// Per-device client mix (shares of the device's tokens). Sessions use the five
// first-party coding agents below; the extra clients add breadth to breakdowns.
var DEVICES = [
  {
    deviceId: "macbook-pro",
    hostname: "MacBook Pro",
    platform: "darwin-arm64",
    osName: "macOS",
    osVersion: "26.1",
    deviceKind: "laptop",
    agentRuntime: "widget",
    share: 0.66,
    todayClients: { claude: 0.61, codex: 0.39 },
    clients: { claude: 0.56, codex: 0.36, kimi: 0.04, copilot: 0.04 },
    projects: { "checkout-web": 1 },
    limits: true
  },
  {
    deviceId: "mac-mini",
    hostname: "Mac mini",
    platform: "darwin-arm64",
    osName: "macOS",
    osVersion: "26.1",
    deviceKind: "desktop",
    agentRuntime: "widget",
    share: 0.23,
    todayClients: { antigravity: 0.55, opencode: 0.45 },
    clients: { antigravity: 0.77, opencode: 0.14, codex: 0.06, amp: 0.03 },
    projects: { "checkout-web": 0.3, "mobile-app": 0.7 }
  },
  {
    deviceId: "windows-pc",
    hostname: "Windows PC",
    platform: "win32-x64",
    osName: "Windows",
    osVersion: "11 25H2",
    deviceKind: "workstation",
    agentRuntime: "widget",
    share: 0.11,
    todayClients: { cursor: 1 },
    clients: { cursor: 0.78, codex: 0.1, kimi: 0.05, copilot: 0.04, droid: 0.03 },
    projects: { "data-pipeline": 1 }
  }
];

// Keep sessions from the same workspace together in recency order. Mac mini
// runs both workspaces so the middle device shows the staggered pulses.
var SESSIONS = [
  { device: "macbook-pro", client: "claude", id: "migrate-checkout-server-actions", title: "Migrate checkout to server actions", tokens: 210000000, effort: "high", minutesAgo: 0.4, running: true, context: [612000, 1000000], project: "checkout-web", rateShare: 0.32 },
  { device: "macbook-pro", client: "codex", id: "fix-checkout-snapshot-tests", title: "Fix checkout snapshot tests", tokens: 130000000, effort: "xhigh", minutesAgo: 0.9, running: true, context: [438000, 950000], project: "checkout-web", rateShare: 0.24 },
  { device: "mac-mini", client: "opencode", id: "verify-checkout-rollback", title: "Verify checkout rollback", tokens: 20000000, minutesAgo: 1.7, running: true, context: [97000, 256000], project: "checkout-web", rateShare: 0.12 },
  { device: "mac-mini", client: "antigravity", id: "profile-android-cold-starts", title: "Profile Android cold starts", tokens: 80000000, minutesAgo: 2.4, running: true, context: [286000, 1000000], project: "mobile-app", rateShare: 0.18 },
  { device: "windows-pc", client: "cursor", id: "audit-warehouse-schema", title: "Audit warehouse schema", tokens: 42000000, minutesAgo: 3.1, running: true, context: [148000, 320000], project: "data-pipeline", rateShare: 0.14 }
];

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

function round2(value) { return Math.round(value * 100) / 100; }

function localKey(date) {
  var y = date.getFullYear();
  var m = String(date.getMonth() + 1).padStart(2, "0");
  var d = String(date.getDate()).padStart(2, "0");
  return y + "-" + m + "-" + d;
}

// Price per million tokens, blended across cache reads (which dominate agentic
// traffic) and fresh input/output, close to what the collector reports.
function costFor(tokens, perMillion) { return round2((tokens / 1e6) * perMillion * 0.72); }

// Build directly in the Hub's merge shape so historical days can be summed
// without normalizing every generated client, model and project a second time.
function periodFrom(totalTokens, clientMix, extra) {
  var period = usage.emptyPeriod();
  // Only today's live payload adds measured throughput, below.
  period.capabilities.throughput = false;
  delete period.modelThroughput;
  Object.keys(clientMix).forEach(function (client) {
    var clientTokens = Math.round(totalTokens * clientMix[client]);
    var clientCost = 0;
    period.clientModels[client] = {};
    period.clientModelCosts[client] = {};
    var cacheRead = 0, cacheWrite = 0, output = 0;
    CLIENT_MODELS[client].forEach(function (entry) {
      var tokens = Math.round(clientTokens * entry[1]);
      var cost = costFor(tokens, entry[2]);
      var read = Math.round(tokens * 0.88);
      var write = Math.round(tokens * 0.04);
      var out = Math.round(tokens * 0.05);
      period.models[entry[0]] = (period.models[entry[0]] || 0) + tokens;
      period.modelCosts[entry[0]] = round2((period.modelCosts[entry[0]] || 0) + cost);
      period.modelCacheReads[entry[0]] = (period.modelCacheReads[entry[0]] || 0) + read;
      period.modelCacheWrites[entry[0]] = (period.modelCacheWrites[entry[0]] || 0) + write;
      period.modelOutputs[entry[0]] = (period.modelOutputs[entry[0]] || 0) + out;
      period.clientModels[client][entry[0]] = tokens;
      period.clientModelCosts[client][entry[0]] = cost;
      clientCost += cost;
      cacheRead += read;
      cacheWrite += write;
      output += out;
    });
    period.clients[client] = clientTokens;
    period.clientCosts[client] = round2(clientCost);
    period.clientCacheReads[client] = cacheRead;
    period.clientCacheWrites[client] = cacheWrite;
    period.clientOutputs[client] = output;
    period.totalTokens += clientTokens;
    period.costUsd += clientCost;
    period.cacheReadTokens += cacheRead;
    period.cacheWriteTokens += cacheWrite;
    period.outputTokens += output;
  });
  period.costUsd = round2(period.costUsd);
  return Object.assign(period, extra || {});
}

function projectsFor(device, totalTokens, clientsMix = device.clients) {
  var projects = {};
  Object.keys(device.projects).forEach(function (projectId) {
    var tokens = Math.round(totalTokens * device.projects[projectId]);
    var clients = {};
    var models = {};
    var cost = 0;
    Object.keys(clientsMix).forEach(function (client) {
      var clientTokens = Math.round(tokens * clientsMix[client]);
      clients[client] = clientTokens;
      CLIENT_MODELS[client].forEach(function (entry) {
        var modelTokens = Math.round(clientTokens * entry[1]);
        models[entry[0]] = (models[entry[0]] || 0) + modelTokens;
        cost += costFor(modelTokens, entry[2]);
      });
    });
    projects[projectId] = {
      label: projectId,
      tokens: tokens,
      costUsd: round2(cost),
      clients: clients,
      models: models
    };
  });
  return projects;
}

function activeTimeFor(dayTokens, device, rand) {
  var expected = Math.max(1, device.share * FLEET_ALL_TIME_TARGET / HISTORY_DAYS);
  var intensity = Math.min(1.35, dayTokens / expected);
  return Math.round((3.2 + 6.8 * Math.min(1, intensity) + rand() * 1.4) * 3600000);
}

// Multi-year daily rows in tokscale's graph shape, normalized by the App's own
// History code so the heatmap, streaks and trends read real structures. Past
// weights are scaled to the fleet's bold lifetime target; today is exact.
function historyFor(device, now, liveToday, activityAt) {
  var rand = mulberry32(hashString("token-monitor-demo:" + device.deviceId));
  var weights = [];
  var totalWeight = 0;
  for (var back = HISTORY_DAYS - 1; back >= 1; back--) {
    var date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
    var activityDate = new Date(activityAt.getFullYear(), activityAt.getMonth(), activityAt.getDate() - back);
    if (hashString(localKey(activityDate)) % 13 === 0) continue;
    var weekday = activityDate.getDay();
    var ramp = 0.22 + 0.78 * ((HISTORY_DAYS - 1 - back) / (HISTORY_DAYS - 1));
    var weekend = weekday === 0 || weekday === 6 ? 0.48 : 1;
    var dayIndex = Date.UTC(activityDate.getFullYear(), activityDate.getMonth(), activityDate.getDate()) / DAY_MS;
    var cycle = mulberry32(hashString("activity:" + Math.floor(dayIndex / 17)));
    var center = 4 + cycle() * 9;
    var width = 0.8 + cycle() * 1.4;
    var amplitude = 0.25 + 2.8 * Math.pow(cycle(), 2);
    var peak = amplitude * Math.exp(-0.5 * Math.pow((dayIndex % 17 - center) / width, 2));
    var workload = 0.8 + 0.25 * Math.sin(dayIndex / 4.1) + 0.16 * Math.cos(dayIndex / 1.9);
    var weight = ramp * weekend * (workload + peak) * (0.9 + rand() * 0.2);
    weights.push({ date: date, weight: weight, weekend: weekend });
    totalWeight += weight;
  }
  var targetPast = Math.max(0, device.share * (FLEET_ALL_TIME_TARGET - FLEET_TODAY_BASELINE));
  var priorMonth = usage.emptyPeriod();
  var priorLifetime = usage.emptyPeriod();
  var month = localKey(now).slice(0, 7);
  var rows = weights.map(function (entry) {
    var dayTokens = Math.max(1000000, Math.round(targetPast * entry.weight / totalWeight));
    var period = periodFrom(dayTokens, device.clients, { projects: projectsFor(device, dayTokens) });
    usage.addPeriodInto(priorLifetime, period);
    if (localKey(entry.date).startsWith(month)) usage.addPeriodInto(priorMonth, period);
    return historyRow(device, entry.date, dayTokens, rand);
  });
  rows.push(historyRow(device, now, liveToday, rand, device.todayClients));
  var history = historyApi.normalizeHistory(historyApi.parseGraphResult({ contributions: rows }), { todayKey: localKey(now) });
  return { history, priorMonth, priorLifetime };
}

function historyRow(device, date, dayTokens, rand, clientsMix = device.clients) {
  var clients = [];
  Object.keys(clientsMix).forEach(function (client) {
    CLIENT_MODELS[client].forEach(function (entry) {
      var tokens = Math.round(Math.round(dayTokens * clientsMix[client]) * entry[1]);
      if (tokens <= 0) return;
      var input = Math.round(tokens * 0.03);
      var output = Math.round(tokens * 0.05);
      var write = Math.round(tokens * 0.04);
      clients.push({
        client: client,
        modelId: entry[0],
        tokens: {
          input: input,
          output: output,
          cacheRead: tokens - input - output - write,
          cacheWrite: write
        },
        cost: costFor(tokens, entry[2]),
        messages: Math.max(1, Math.round(tokens / 220000))
      });
    });
  });
  return {
    date: localKey(date),
    clients: clients,
    activeTimeMs: activeTimeFor(dayTokens, device, rand)
  };
}

function limitsFor(now) {
  function at(minutes) { return new Date(now.getTime() + minutes * 60000).toISOString(); }
  var stamp = now.toISOString();
  return {
    updatedAt: stamp,
    refreshMs: 300000,
    providers: [
      { provider: "cursor", accountKey: "sha256:demo-cursor", accountEmail: "design@example.com", planLabel: "Pro+", status: "ok", source: "web", updatedAt: stamp,
        windows: [{ kind: "billing", usedPercent: 83, resetsAt: at(11 * 1440 + 240) }] },
      { provider: "claude", accountKey: "sha256:demo-claude", accountEmail: "claire@example.com", planLabel: "Max", status: "ok", source: "cli", updatedAt: stamp,
        windows: [{ kind: "session", windowMinutes: 300, usedPercent: 64, resetsAt: at(54) }, { kind: "weekly", usedPercent: 41, resetsAt: at(2 * 1440 + 174) }] },
      { provider: "copilot", accountKey: "sha256:demo-copilot", accountEmail: "pilot@example.com", planLabel: "Pro", status: "ok", source: "api", updatedAt: stamp,
        windows: [{ kind: "billing", usedPercent: 28, resetsAt: at(15 * 1440 + 310) }] },
      { provider: "codex", accountKey: "sha256:demo-codex", accountEmail: "codex@example.com", planLabel: "Pro", status: "ok", source: "rpc", updatedAt: stamp,
        windows: [{ kind: "weekly", windowMinutes: 10080, usedPercent: 57, resetsAt: at(6 * 1440 + 600) }] },
      { provider: "antigravity", accountKey: "sha256:demo-antigravity", accountEmail: "nova@example.com", planLabel: "Pro", status: "ok", source: "rpc", updatedAt: stamp,
        windows: [{ kind: "session", windowMinutes: 300, usedPercent: 12, resetsAt: at(260) }, { kind: "weekly", usedPercent: 22, resetsAt: at(5 * 1440 + 480) }] },
      { provider: "opencode", accountKey: "sha256:demo-opencode", accountEmail: "oss@example.com", planLabel: "Go", status: "ok", source: "web", updatedAt: stamp,
        windows: [
          { kind: "session", productId: "go", windowMinutes: 300, usedPercent: 4, resetsAt: at(131) },
          { kind: "weekly", productId: "go", windowMinutes: 10080, usedPercent: 23, resetsAt: at(4 * 1440 + 1080) },
          { kind: "billing", productId: "go", windowMinutes: 43200, usedPercent: 79, resetsAt: at(16 * 1440 + 1260) }
        ] },
      { provider: "devin", accountKey: "sha256:demo-devin", accountEmail: "devin@example.com", planLabel: "Max", status: "ok", source: "web", updatedAt: stamp,
        windows: [{ kind: "weekly", windowMinutes: 10080, usedPercent: 84, resetsAt: at(4 * 1440 + 120) }] }
    ]
  };
}

// A deterministic bursty output-rate curve for one local day. The underlying
// event lattice is invisible at the 4 s demo tick: a mean-reverting base wanders
// inside 350–500 tok/s, irregular spikes reach roughly 1.8x, and short dips
// interrupt it without a repeating sawtooth. Integrating this curve gives the
// cumulative throughput counters every independently loaded frame agrees on.
var RATE_STEP_SECONDS = 4;
var rateCurves = Object.create(null);
function rateCurveFor(dayKey) {
  if (rateCurves[dayKey]) return rateCurves[dayKey];
  var rand = mulberry32(hashString("token-monitor-live-rate:" + dayKey));
  var buckets = Math.ceil(DAY_MS / 1000 / RATE_STEP_SECONDS);
  var rates = new Array(buckets + 1);
  var cumulative = new Array(buckets + 1);
  cumulative[0] = 0;
  var base = 425;
  var spikeLeft = 0, spikeLength = 0, spikePeak = 1, spikeIndex = 0, spikeGap = 0;
  var dipLeft = 0, dipLength = 0, dipFloor = 1, dipIndex = 0;
  for (var b = 0; b <= buckets; b++) {
    base += (425 - base) * 0.018 + (rand() - 0.5) * 19;
    base = Math.max(350, Math.min(500, base));
    var spikeFactor = 1;
    spikeGap++;
    if (spikeLeft > 0) {
      var spikePhase = 1 - Math.abs((spikeIndex / Math.max(1, spikeLength - 1)) * 2 - 1);
      spikeFactor = 1 + (spikePeak - 1) * (0.25 + 0.75 * spikePhase);
      spikeLeft--;
      spikeIndex++;
    } else if (rand() < 0.022 || spikeGap >= 24) {
      spikeLength = 2 + Math.floor(rand() * 4);
      spikeLeft = spikeLength - 1;
      spikeIndex = 1;
      spikeGap = 0;
      spikePeak = 1.34 + rand() * 0.46;
      spikeFactor = 1 + (spikePeak - 1) * 0.25;
    }
    var dipFactor = 1;
    if (dipLeft > 0) {
      var dipPhase = 1 - Math.abs((dipIndex / Math.max(1, dipLength - 1)) * 2 - 1);
      dipFactor = 1 - (1 - dipFloor) * (0.35 + 0.65 * dipPhase);
      dipLeft--;
      dipIndex++;
    } else if (rand() < 0.014) {
      dipLength = 1 + Math.floor(rand() * 3);
      dipLeft = dipLength - 1;
      dipIndex = 1;
      dipFloor = 0.56 + rand() * 0.24;
      dipFactor = 1 - (1 - dipFloor) * 0.35;
    }
    var rate = Math.max(90, (base + (rand() - 0.5) * 56) * spikeFactor * dipFactor);
    rates[b] = rate;
    cumulative[b + 1] = (cumulative[b] || 0) + rate * RATE_STEP_SECONDS;
  }
  var curve = { rates: rates, cumulative: cumulative };
  rateCurves[dayKey] = curve;
  return curve;
}

function secondsIntoLocalDay(now, day = now) {
  return (now.getTime() - new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime()) / 1000;
}

function fleetOutputAt(now, day = now) {
  var curve = rateCurveFor(localKey(day));
  var at = Math.max(0, secondsIntoLocalDay(now, day));
  var steps = DAY_MS / 1000 / RATE_STEP_SECONDS;
  // Repeat the curve for a long-running preview, carrying forward its totals.
  // The visitor's day, rather than the end of this curve, resets usage.
  var cycles = Math.floor(at / (DAY_MS / 1000));
  var sample = at / RATE_STEP_SECONDS - cycles * steps;
  var bucket = Math.floor(sample);
  return cycles * curve.cumulative[steps] + curve.cumulative[bucket]
    + curve.rates[bucket] * RATE_STEP_SECONDS * (sample - bucket);
}

function throughputFor(deviceId, now, day) {
  var output = fleetOutputAt(now, day);
  var duration = Math.max(1000, Math.round(secondsIntoLocalDay(now, day) * 1000));
  var modelThroughput = {};
  var totals = { timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0 };
  SESSIONS.filter(function (session) { return session.device === deviceId; }).forEach(function (session) {
    var model = CLIENT_MODELS[session.client][0][0];
    var timedOutput = Math.round(output * session.rateShare);
    var timedTokens = Math.round(timedOutput * 3.2);
    modelThroughput[model] = {
      timedTokens: timedTokens,
      timedOutputTokens: timedOutput,
      timedDurationMs: duration
    };
    totals.timedTokens += timedTokens;
    totals.timedOutputTokens += timedOutput;
    totals.timedDurationMs += duration;
  });
  return { totals: totals, modelThroughput: modelThroughput };
}

export function demoStatsWithThroughputAt(stats, at, activityDay) {
  var when = new Date(at);
  var totals = { timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0 };
  var aggregateModels = {};
  var devices = (stats.devices || []).map(function (device) {
    if (!device?.periods?.today) return device;
    var throughput = throughputFor(device.deviceId, when, activityDay);
    totals.timedTokens += throughput.totals.timedTokens;
    totals.timedOutputTokens += throughput.totals.timedOutputTokens;
    totals.timedDurationMs += throughput.totals.timedDurationMs;
    Object.keys(throughput.modelThroughput).forEach(function (model) {
      var target = aggregateModels[model] || (aggregateModels[model] = { timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0 });
      target.timedTokens += throughput.modelThroughput[model].timedTokens;
      target.timedOutputTokens += throughput.modelThroughput[model].timedOutputTokens;
      target.timedDurationMs += throughput.modelThroughput[model].timedDurationMs;
    });
    return Object.assign({}, device, {
      periods: Object.assign({}, device.periods, {
        today: Object.assign({}, device.periods.today, throughput.totals, { modelThroughput: throughput.modelThroughput })
      })
    });
  });
  return Object.assign({}, stats, {
    devices: devices,
    periods: Object.assign({}, stats.periods, {
      today: Object.assign({}, stats.periods?.today, totals, { modelThroughput: aggregateModels })
    })
  });
}

function sessionsFor(deviceId, now, activityAt, activityDay) {
  var out = {};
  var growth = fleetOutputAt(activityAt, activityDay);
  SESSIONS.filter(function (s) { return s.device === deviceId; }).forEach(function (base) {
    var tokens = Math.round(base.tokens + growth * base.rateShare * 3.2);
    var models = CLIENT_MODELS[base.client];
    var modelName = models[0][0];
    var last = new Date(now.getTime() - base.minutesAgo * 60000);
    var started = new Date(last.getTime() - (110 + tokens / 5.5e6) * 60000);
    out[base.client + ":" + base.id] = {
      client: base.client,
      sessionId: base.id,
      title: base.title,
      totalTokens: tokens,
      costUsd: costFor(tokens, models[0][2]),
      messageCount: Math.max(3, Math.round(tokens / 2.8e6)),
      inputTokens: Math.round(tokens * 0.03),
      outputTokens: Math.round(tokens * 0.05),
      cacheReadTokens: Math.round(tokens * 0.88),
      cacheWriteTokens: Math.round(tokens * 0.04),
      ...(base.effort ? { reasoningEffort: base.effort } : {}),
      reasoningTokens: Math.round(tokens * 0.01),
      timedOutputTokens: Math.round(growth * base.rateShare),
      timedDurationMs: Math.max(1000, Math.round(secondsIntoLocalDay(activityAt, activityDay) * 1000)),
      startedAt: started.toISOString(),
      lastUsedAt: last.toISOString(),
      ...(base.context ? { contextTokens: base.context[0], contextWindow: base.context[1] } : {}),
      turnEnded: false,
      projectId: "demo:" + base.project,
      projectLabel: base.project,
      models: { [modelName]: tokens },
      modelCosts: { [modelName]: costFor(tokens, models[0][2]) }
    };
  });
  return out;
}

// Devices as ingest payloads at `now`.
function demoPayloads(now, historyByDevice, activityAt, activityDay) {
  var today = localKey(now);
  var tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  var nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  var timeZone = (Intl.DateTimeFormat().resolvedOptions().timeZone) || "UTC";
  return DEVICES.map(function (device) {
    var throughput = throughputFor(device.deviceId, activityAt, activityDay);
    // Start with recorded traffic and add the very counters that drive tok/s.
    var todayTokens = Math.round(device.share * FLEET_TODAY_BASELINE) + throughput.totals.timedTokens;
    var archived = historyByDevice.get(device.deviceId);
    if (!archived) {
      archived = historyFor(device, now, todayTokens, activityDay);
      historyByDevice.set(device.deviceId, archived);
    }
    var usageToday = periodFrom(todayTokens, device.todayClients, { projects: projectsFor(device, todayTokens, device.todayClients) });
    var todayExtra = Object.assign({
      timedTokens: throughput.totals.timedTokens,
      timedOutputTokens: throughput.totals.timedOutputTokens,
      timedDurationMs: throughput.totals.timedDurationMs,
      modelThroughput: throughput.modelThroughput,
      sessions: sessionsFor(device.deviceId, now, activityAt, activityDay)
    });
    return {
      deviceId: device.deviceId,
      hostname: device.hostname,
      platform: device.platform,
      osName: device.osName,
      osVersion: device.osVersion,
      deviceKind: device.deviceKind,
      updatedAt: now.toISOString(),
      agentVersion: "0.102.0",
      agentRuntime: device.agentRuntime,
      syncUploadIntervalMs: 0,
      projectsEnabled: true,
      historyAvailable: true,
      trackedClients: Object.keys(device.clients),
      clientStatus: Object.fromEntries(Object.keys(device.clients).map(function (client) { return [client, "active"]; })),
      today: { ...usageToday, ...todayExtra, capabilities: { tokenComponents: true, throughput: true } },
      month: usage.mergePeriods(archived.priorMonth, usageToday),
      allTime: usage.mergePeriods(archived.priorLifetime, usageToday),
      periodWindows: {
        timeZone: timeZone,
        today: { key: today, endsAt: tomorrow.toISOString() },
        month: { key: today.slice(0, 7), endsAt: nextMonth.toISOString() }
      },
      history: archived.history,
      ...(device.limits ? { limits: limitsFor(now) } : {})
    };
  });
}

function annotateSessionSources(stats, records) {
  ["today", "month", "allTime"].forEach(function (periodName) {
    var aggregateSessions = stats.periods?.[periodName]?.sessions;
    if (!aggregateSessions) return;
    records.forEach(function (record) {
      var sessions = record.periods?.[periodName]?.sessions || {};
      Object.keys(sessions).forEach(function (key) {
        if (!aggregateSessions[key]) return;
        aggregateSessions[key].sourceDevice = {
          deviceId: record.deviceId,
          name: record.hostname || record.deviceId,
          deviceKind: record.deviceKind || ""
        };
      });
    });
  });
  stats.localDeviceId = "macbook-pro";
  for (var device of stats.devices) {
    device.displayName = device.hostname;
    if (device.deviceId === stats.localDeviceId) device.isLocal = true;
  }
}

// Like a collector history upload, the trend snapshot has a slower cadence
// than the live counters. Retain just the current five-minute window.
var cachedHistory;
function historyBucket(now, day) {
  return Math.floor(now.getTime() / 300000) + ":" + localKey(day);
}

function homepageActivityDay(now, openingDay) {
  return openingDay && openingDay !== localKey(now) ? now : openingSample;
}

export function hasHomepageHistory(now, openingDay) {
  return cachedHistory?.bucket === historyBucket(now, homepageActivityDay(now, openingDay));
}

export function buildHomepageHistory(now, elapsedMs, openingDay) {
  homepageDemoStats(now, elapsedMs, openingDay ? { openingDay } : undefined);
  return cachedHistory;
}

// Another preview may have populated the cache during worker startup.
export function adoptHomepageHistory(now, cache, openingDay) {
  if (!hasHomepageHistory(now, openingDay) && cache?.bucket === historyBucket(now, homepageActivityDay(now, openingDay))) {
    cachedHistory = cache;
  }
}

export function demoStats(now, previous, activityAt = now, activityDay) {
  var bucket = historyBucket(now, activityDay || activityAt);
  if (cachedHistory?.bucket !== bucket) cachedHistory = { bucket, byDevice: new Map() };
  var records = demoPayloads(now, cachedHistory.byDevice, activityAt, activityDay || activityAt).map(function (payload) {
    return usage.mergeSyncDeviceRecord(undefined, Object.assign({}, payload, { receivedAt: now.toISOString() }), { preserveSessionTitles: true });
  });
  var stats = usage.aggregateDevices(records, 30 * 60000, now.getTime());
  stats.staleAfterMs = 30 * 60000;
  annotateSessionSources(stats, records);
  if (!cachedHistory.history) {
    cachedHistory.history = fleetHistory(records);
    // These synthetic histories are immutable and always replaced together.
    // Identify that generation by its two input clocks instead of serializing
    // 548 days of aggregate and device rows just to invalidate renderer caches.
    var revision = "demo:" + now.getTime() + ":" + activityAt.getTime();
    cachedHistory.fields = {
      historyPreview: historyApi.historyPreview(cachedHistory.history),
      historyRevision: revision,
      deviceHistoryRevision: revision
    };
  }
  Object.assign(stats, cachedHistory.fields);
  // The widget and dashboard observe successive stats pushes. Derive the
  // other previews' reading from that same pair, even when a tick runs late.
  var sampleAt = activityAt.getTime();
  var rateBaselineAt = previous?.sampleAt ?? sampleAt - DEMO_UPDATE_MS;
  var baseline = previous?.stats || demoStatsWithThroughputAt(stats, rateBaselineAt, activityDay);
  function rateForScope(scope) {
    var tracker = tokenRate.createLiveTokenRateGroupTracker({ now: () => now.getTime() });
    tracker.reset(tokenRate.selectLiveTokenRatePeriods(baseline, baseline.localDeviceId, "client", scope).entries);
    return tracker.observe(tokenRate.selectLiveTokenRatePeriods(stats, stats.localDeviceId, "client", scope).entries).sample;
  }
  return {
    stats, history: cachedHistory.history, records, sampleAt, activityDay, rateBaselineAt,
    liveRate: rateForScope("all"), localLiveRate: rateForScope("device")
  };
}

function fleetHistory(records) {
  var history = usage.aggregateHistory(records);
  history.deviceHistories = records.map(function (record) {
    return {
      deviceId: record.deviceId,
      history: record.history,
      historyAvailable: true,
      periodWindows: record.periodWindows
    };
  });
  history.fixedPeriods = { historyTransportAvailable: true };
  return history;
}
