import { useSyncExternalStore } from "react";

var END_DATE_UTC = Date.UTC(2026, 6, 31);
var DAY_MS = 86400000;

export var PERIOD_DATA = {
  day: { id: "day", labelKey: "widget.period.day", total: 204092066, cost: 208.36, activeTime: "8h 42m", messages: 1420, cachePct: 91 },
  yesterday: { id: "yesterday", labelKey: "widget.period.yesterday", total: 181440210, cost: 184.12, activeTime: "7h 55m", messages: 1290, cachePct: 89 },
  week: { id: "week", labelKey: "widget.period.week", total: 1384920400, cost: 1412.60, activeTime: "54h 18m", messages: 9840, cachePct: 88 },
  last7: { id: "last7", labelKey: "widget.period.last7", total: 1512880100, cost: 1546.90, activeTime: "61h 05m", messages: 10910, cachePct: 89 },
  month: { id: "month", labelKey: "widget.period.month", total: 8611540267, cost: 7177.64, activeTime: "342h 10m", messages: 64200, cachePct: 87 },
  last30: { id: "last30", labelKey: "widget.period.last30", total: 9240120000, cost: 7698.40, activeTime: "369h 40m", messages: 69100, cachePct: 87 },
  total: { id: "total", labelKey: "widget.period.total", total: 40925584294, cost: 18294.58, activeTime: "2,193h", messages: 318000, cachePct: 88 }
};

export var TOOLS_BREAKDOWN = [
  { id: "codex", name: "Codex", icon: "assets/icons/codex.svg", share: 0.46, color: "#49a3b0", cacheHitPct: 93, cacheReadRatio: 0.87, cacheMissRatio: 0.07, outputRatio: 0.06 },
  { id: "claude", name: "Claude Code", icon: "assets/icons/claude.svg", share: 0.27, color: "#cc7c5e", cacheHitPct: 91, cacheReadRatio: 0.85, cacheMissRatio: 0.08, outputRatio: 0.07 },
  { id: "kimi", name: "Kimi", icon: "assets/icons/kimi.svg", share: 0.11, color: "#4285f4", cacheHitPct: 78, cacheReadRatio: 0.70, cacheMissRatio: 0.19, outputRatio: 0.11 },
  { id: "zai", name: "ZCode", icon: "assets/icons/zai.svg", share: 0.07, color: "#8ea7bd", cacheHitPct: 74, cacheReadRatio: 0.66, cacheMissRatio: 0.23, outputRatio: 0.11 },
  { id: "opencode", name: "OpenCode", icon: "assets/icons/opencode.svg", share: 0.05, color: "#a78bfa", cacheHitPct: 84, cacheReadRatio: 0.76, cacheMissRatio: 0.15, outputRatio: 0.09 },
  { id: "cursor", name: "Cursor", icon: "assets/icons/cursor.svg", share: 0.04, color: "#6d9eeb", cacheHitPct: 81, cacheReadRatio: 0.74, cacheMissRatio: 0.17, outputRatio: 0.09 }
];

export var MODELS_BREAKDOWN = [
  { id: "codex", name: "gpt-6.2-astra", share: 0.41, color: "#49a3b0", cacheHitPct: 94, cacheReadRatio: 0.88, cacheMissRatio: 0.06, outputRatio: 0.06 },
  { id: "claude", name: "claude-fable-5-2", share: 0.28, color: "#cc7c5e", cacheHitPct: 90, cacheReadRatio: 0.84, cacheMissRatio: 0.09, outputRatio: 0.07 },
  { id: "kimi", name: "kimi-k3", share: 0.14, color: "#4285f4", cacheHitPct: 79, cacheReadRatio: 0.71, cacheMissRatio: 0.18, outputRatio: 0.11 },
  { id: "xai", name: "grok-4.7", share: 0.09, color: "#8ea7bd", cacheHitPct: 73, cacheReadRatio: 0.65, cacheMissRatio: 0.24, outputRatio: 0.11 },
  { id: "codex", name: "gpt-5.6-mini", share: 0.05, color: "#58bfca", cacheHitPct: 95, cacheReadRatio: 0.89, cacheMissRatio: 0.05, outputRatio: 0.06 },
  { id: "claude", name: "claude-sonnet-5", share: 0.03, color: "#df8b6d", cacheHitPct: 87, cacheReadRatio: 0.80, cacheMissRatio: 0.12, outputRatio: 0.08 }
];

export var PROVIDERS_LIMITS = [
  {
    id: "claude",
    name: "Claude",
    icon: "assets/icons/claude.svg",
    color: "#cc7c5e",
    plan: "Pro",
    updated: "Updated just now",
    history: [72, 68, 61, 55, 49, 44, 88, 84, 79, 75, 70, 86, 84, 83],
    windows: [
      { label: "Session", pct: 83, reset: "Reset 54m" },
      { label: "Weekly", pct: 81, reset: "Reset 2h 54m" }
    ],
    resets: { count: 1, items: ["23d 14h · Peak bonus"] }
  },
  {
    id: "codex",
    name: "Codex",
    icon: "assets/icons/codex.svg",
    color: "#49a3b0",
    plan: "2 accounts",
    updated: "Updated 1m ago",
    history: [92, 85, 79, 71, 64, 58, 52, 46, 39, 78, 72, 67, 63, 61],
    accounts: [
      {
        id: "pro",
        email: "j***3@gmail.com",
        plan: "Pro",
        updated: "Updated 1m ago",
        resetsText: "2 resets · 6d 10h · 14d 16h",
        windows: [
          { label: "Session", pct: 76, reset: "Reset 2h 15m" },
          { label: "Weekly", pct: 61, reset: "Reset 6d 10h" }
        ]
      },
      {
        id: "plus",
        email: "l***8@gmail.com",
        plan: "Plus",
        updated: "Updated 3m ago",
        resetsText: "2 resets · 6d 12h · 14d 17h",
        windows: [
          { label: "Session", pct: 18, reset: "Reset 44m", tone: "low" },
          { label: "Weekly", pct: 68, reset: "Reset 6d 10h" }
        ]
      }
    ],
    forecast: { status: "Scheduled", detail: "Expected tomorrow 1:00 AM · About 10 hours" }
  },
  {
    id: "antigravity",
    name: "Antigravity",
    icon: "assets/icons/antigravity.svg",
    color: "#5b9dff",
    plan: "Pro",
    updated: "Updated 2m ago",
    history: [100, 96, 91, 88, 94, 97, 100, 99, 95, 92, 98, 100, 100, 100],
    windows: [
      { label: "Gemini / Claude", pct: 100, reset: "Reset 4h 20m" },
      { label: "Weekly pool", pct: 94, reset: "Reset 5d 8h" }
    ]
  },
  {
    id: "cursor",
    name: "Cursor",
    icon: "assets/icons/cursor.svg",
    color: "#9aa7b8",
    plan: "Pro+",
    updated: "Updated 2m ago",
    history: [96, 94, 92, 91, 90, 89, 88, 87, 86, 85, 85, 84, 83, 83],
    windows: [
      { label: "Included usage", pct: 83, reset: "Reset 11d 4h" },
      { label: "Fast pool", pct: 97, reset: "Reset 11d 4h" }
    ]
  },
  {
    id: "commandcode",
    name: "Command Code",
    icon: "assets/icons/commandcode.svg",
    color: "#a78bfa",
    plan: "GOAT",
    updated: "Updated just now",
    history: [98, 95, 93, 91, 89, 88, 92, 90, 89, 88, 88, 87, 90, 90],
    windows: [
      { label: "5-hour", pct: 90, reset: "Reset 4h 13m" },
      { label: "Weekly", pct: 87, reset: "Reset 3d 6h" },
      { label: "Monthly", pct: 93, reset: "Reset 27d 2h", money: "$65.28 / $70.00" }
    ]
  },
  {
    id: "thirdparty",
    name: "Third-party APIs",
    icon: "assets/icons/newapi.svg",
    color: "#f2385a",
    plan: "New API",
    updated: "Updated 3m ago",
    history: [88, 87, 86, 85, 84, 83, 82, 81, 80, 79, 78, 77, 76, 75],
    balance: "$84.20",
    spend: "All time $1,246.75",
    balancePct: 68
  }
];

export var TOOLS_DIRECTORY = [
  { name: "Claude Code", icon: "claude", usage: true, limits: true, sessions: true, category: "cli", path: "~/.claude/projects/" },
  { name: "Codex", icon: "codex", usage: true, limits: true, sessions: true, category: "cli", path: "~/.codex/sessions/" },
  { name: "OpenCode", icon: "opencode", usage: true, limits: true, sessions: true, category: "cli", path: "~/.local/share/opencode/" },
  { name: "Hermes Agent", icon: "hermes-agent", usage: true, limits: false, sessions: false, category: "agent", path: "~/.hermes/state.db" },
  { name: "OpenClaw", icon: "openclaw", usage: true, limits: false, sessions: false, category: "agent", path: "~/.openclaw/agents/" },
  { name: "Cursor", icon: "cursor", usage: true, limits: true, sessions: false, category: "ide", path: "Account usage export" },
  { name: "Antigravity", icon: "antigravity", usage: true, limits: true, sessions: false, category: "ide", path: "~/.gemini/antigravity/" },
  { name: "Gemini CLI", icon: "gemini-cli", usage: true, limits: false, sessions: false, category: "cli", path: "~/.gemini/tmp/" },
  { name: "Cline", icon: "cline", usage: true, limits: true, sessions: false, category: "ide", path: "VS Code globalStorage" },
  { name: "Amp", icon: "amp", usage: true, limits: false, sessions: false, category: "cli", path: "~/.local/share/amp/threads/" },
  { name: "Factory Droid", icon: "droid", usage: true, limits: true, sessions: false, category: "agent", path: "~/.factory/sessions/" },
  { name: "Kimi", icon: "kimi", usage: true, limits: true, sessions: false, category: "cli", path: "~/.kimi/sessions/" },
  { name: "Qwen CLI", icon: "qwen", usage: true, limits: false, sessions: false, category: "cli", path: "~/.qwen/projects/" },
  { name: "Grok Build", icon: "xai", usage: true, limits: true, sessions: false, category: "cli", path: "~/.grok/sessions/" },
  { name: "GitHub Copilot", icon: "copilot", usage: true, limits: true, sessions: false, category: "ide", path: "~/.copilot/" },
  { name: "Pi", icon: "pi", usage: true, limits: false, sessions: true, category: "cli", path: "~/.pi/agent/sessions/" },
  { name: "Oh My Pi", icon: "omp", usage: true, limits: false, sessions: true, category: "cli", path: "~/.omp/agent/sessions/" },
  { name: "OmO Native", icon: "senpi", usage: true, limits: false, sessions: true, category: "agent", path: "~/.omo/agent/sessions/" },
  { name: "Goose", icon: "goose", usage: true, limits: false, sessions: false, category: "agent", path: "~/.local/share/goose/sessions/" },
  { name: "Zed", icon: "zed", usage: true, limits: true, sessions: false, category: "ide", path: "~/.local/share/zed/threads/" },
  { name: "Kilo", icon: "kilo", usage: true, limits: false, sessions: false, category: "ide", path: "~/.local/share/kilo/kilo.db" },
  { name: "Command Code", icon: "commandcode", usage: true, limits: true, sessions: false, category: "cli", path: "~/.commandcode/projects/" },
  { name: "MiMo", icon: "mimo", usage: true, limits: true, sessions: false, category: "cli", path: "~/.local/share/mimocode/" },
  { name: "Muse Code", icon: "meta", usage: true, limits: true, sessions: false, category: "cli", path: "~/.local/share/muse/sessions/" },
  { name: "ZCode / GLM", icon: "zai", usage: true, limits: true, sessions: false, category: "cli", path: "~/.zcode/projects/" },
  { name: "Kiro", icon: "kiro", usage: true, limits: true, sessions: false, category: "ide", path: "~/.kiro/sessions/cli/" },
  { name: "CodeBuddy", icon: "codebuddy", usage: true, limits: false, sessions: true, category: "ide", path: "~/.codebuddy/projects/" },
  { name: "WorkBuddy", icon: "workbuddy", usage: true, limits: true, sessions: true, category: "ide", path: "~/.workbuddy/workbuddy.db" },
  { name: "Proma", icon: "proma", usage: true, limits: false, sessions: false, category: "ide", path: "~/.proma/agent-sessions/" },
  { name: "CatPaw", icon: "catpaw", usage: true, limits: false, sessions: false, category: "ide", path: "catpaw-*.db" },
  { name: "Qoder", icon: "qoder", usage: true, limits: true, sessions: false, category: "ide", path: "~/.qoder/projects/" },
  { name: "Reasonix", icon: "reasonix", usage: true, limits: false, sessions: true, category: "cli", path: "~/.reasonix/sessions/" },
  { name: "DeepSeek Harness", icon: "deepseek", usage: true, limits: true, sessions: true, category: "cli", path: "~/.dsh/sessions/" },
  { name: "Cherry Studio", icon: "cherrystudio", usage: true, limits: false, sessions: false, category: "ide", path: "CherryStudio Agents" },
  { name: "LM Studio", icon: "lmstudio", usage: true, limits: false, sessions: false, category: "local", path: "~/.lmstudio/server-logs/" },
  { name: "Unsloth Studio", icon: "unsloth", usage: true, limits: false, sessions: false, category: "local", path: "~/.unsloth/studio/studio.db" },
  { name: "Devin", icon: "devin", usage: true, limits: true, sessions: false, category: "agent", path: "~/.local/share/devin/cli/" },
  { name: "fx", icon: "fx", usage: true, limits: false, sessions: false, category: "cli", path: "~/.fx/sessions/" },
  { name: "MiniMax", icon: "minimax", usage: true, limits: true, sessions: false, category: "cli", path: "~/.minimax/v2/sessions/" },
  { name: "Mistral Vibe", icon: "mistral", usage: true, limits: true, sessions: false, category: "cli", path: "~/.vibe/logs/session/" },
  { name: "Prime Agent", icon: "prime-agent", usage: true, limits: false, sessions: false, category: "agent", path: "~/.prime/agent/sessions/" },
  { name: "Jcode", icon: "jcode", usage: true, limits: false, sessions: false, category: "cli", path: "~/.jcode/sessions/" },
  { name: "Junie", icon: "junie", usage: true, limits: false, sessions: false, category: "ide", path: "~/.junie/sessions/" },
  { name: "OpenCodeReview", icon: "opencodereview", usage: true, limits: false, sessions: false, category: "agent", path: "~/.opencodereview/sessions/" },
  { name: "TypeSafe", icon: "typesafe", usage: false, limits: true, sessions: false, category: "cloud", path: "Console Cookie" },
  { name: "OpenRouter", icon: "openrouter", usage: false, limits: true, sessions: false, category: "cloud", path: "API Key" },
  { name: "Volcengine", icon: "volcengine", usage: false, limits: true, sessions: false, category: "cloud", path: "Ark API / AK-SK" },
  { name: "Ollama Cloud", icon: "ollama", usage: false, limits: true, sessions: false, category: "cloud", path: "API Key / Cookie" },
  { name: "Trae CN", icon: "trae", usage: false, limits: true, sessions: false, category: "ide", path: "Access token" },
  { name: "Alibaba Cloud", icon: "alibaba", usage: false, limits: true, sessions: false, category: "cloud", path: "Console Cookie" },
  { name: "StepFun", icon: "stepfun", usage: false, limits: true, sessions: false, category: "cloud", path: "Oasis-Token" },
  { name: "Notion AI", icon: "notion", usage: false, limits: true, sessions: false, category: "cloud", path: "Workspace cookie" },
  { name: "Manus", icon: "manus", usage: false, limits: true, sessions: false, category: "agent", path: "Desktop / Web session" },
  { name: "Hark", icon: "hark", usage: false, limits: true, sessions: false, category: "cloud", path: "macOS session / cookie" },
  { name: "OpenDesign", icon: "opendesign", usage: false, limits: true, sessions: false, category: "cloud", path: "Workspace cookie" },
  { name: "Third-party APIs", icon: "thirdparty", usage: false, limits: true, sessions: false, category: "cloud", path: "New API / Sub2API / Custom" }
];

function mulberry32(seed) {
  return function nextRand() {
    seed |= 0;
    seed = (seed + 0x6D2B79F5) | 0;
    var t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildYearHistory() {
  var weeks = 52;
  var totalDays = weeks * 7;
  var rand = mulberry32(603102);
  var raw = [];
  var clientDefs = [
    { id: "codex", label: "Codex", color: "#49a3b0", share: 0.48 },
    { id: "claude", label: "Claude Code", color: "#cc7c5e", share: 0.29 },
    { id: "kimi", label: "Kimi", color: "#4285f4", share: 0.13 },
    { id: "cursor", label: "Cursor", color: "#6d9eeb", share: 0.10 }
  ];
  var modelDefs = [
    { name: "gpt-6.2-astra", color: "#49a3b0", share: 0.43 },
    { name: "claude-fable-5-2", color: "#cc7c5e", share: 0.29 },
    { name: "kimi-k3", color: "#4285f4", share: 0.17 },
    { name: "grok-4.7", color: "#8ea7bd", share: 0.11 }
  ];

  for (var i = 0; i < totalDays; i++) {
    var col = Math.floor(i / 7);
    var row = i % 7;
    var fromEnd = totalDays - 1 - i;
    var ramp = 0.24 + 0.76 * (col / (weeks - 1));
    var weekend = row === 0 || row === 6 ? 0.48 : 1;
    var gap = fromEnd > 96 && rand() < 0.19;
    var v = gap ? 0 : ramp * weekend * (0.35 + rand() * 0.92);
    if (!gap && rand() < 0.26) v *= 1.52;
    raw.push(v);
  }

  var totalTarget = 40925584294;
  var peakTarget = 1285400000;
  var peakIdx = totalDays - 1 - 11;
  raw[peakIdx] = 0;
  var rest = raw.reduce(function (sum, value) { return sum + value; }, 0);
  raw[peakIdx] = (peakTarget / (totalTarget - peakTarget)) * rest;
  var scale = totalTarget / (rest + raw[peakIdx]);
  var costRate = 18294.58 / totalTarget;

  var activeVals = raw.filter(function (v) { return v > 0; }).sort(function (a, b) { return a - b; });
  function quartile(p) { return activeVals[Math.min(activeVals.length - 1, Math.floor(activeVals.length * p))] || 0; }
  var q1 = quartile(0.25);
  var q2 = quartile(0.5);
  var q3 = quartile(0.75);

  var days = [];
  var monthSeen = new Set();
  var monthLabels = [];

  for (var d = 0; d < totalDays; d++) {
    var colIdx = Math.floor(d / 7);
    var rowIdx = d % 7;
    var dt = new Date(END_DATE_UTC - (totalDays - 1 - d) * DAY_MS);
    var iso = dt.toISOString().slice(0, 10);
    var ym = iso.slice(0, 7);
    if (rowIdx === 0 && !monthSeen.has(ym)) {
      monthSeen.add(ym);
      monthLabels.push({ col: colIdx, label: ym, year: dt.getUTCFullYear(), month: dt.getUTCMonth() });
    }
    var val = raw[d];
    var tokens = Math.round(val * scale);
    var cost = Number((tokens * costRate).toFixed(2));
    var intensity = val <= 0 ? 0 : val <= q1 ? 1 : val <= q2 ? 2 : val <= q3 ? 3 : 4;

    var cParts = [];
    var cSum = 0;
    for (var ci = 0; ci < clientDefs.length; ci++) {
      var cw = clientDefs[ci].share * (0.65 + 0.7 * rand());
      cParts.push(cw);
      cSum += cw;
    }
    var clientSplit = cParts.map(function (w, idx) {
      return { id: clientDefs[idx].id, label: clientDefs[idx].label, color: clientDefs[idx].color, tokens: tokens * (w / cSum) };
    });
    var topClient = clientSplit.reduce(function (best, cur) { return cur.tokens > best.tokens ? cur : best; }, clientSplit[0]);

    var mParts = [];
    var mSum = 0;
    for (var mi = 0; mi < modelDefs.length; mi++) {
      var mw = modelDefs[mi].share * (0.68 + 0.64 * rand());
      mParts.push(mw);
      mSum += mw;
    }
    var modelSplit = mParts.map(function (w, idx) {
      return { name: modelDefs[idx].name, color: modelDefs[idx].color, tokens: tokens * (w / mSum) };
    });

    days.push({
      date: iso,
      col: colIdx,
      row: rowIdx,
      tokens: tokens,
      cost: cost,
      intensity: intensity,
      topClient: { id: topClient.id, label: topClient.label, color: topClient.color },
      clientSplit: clientSplit,
      modelSplit: modelSplit
    });
  }
  return { days: days, monthLabels: monthLabels, weeks: weeks };
}

export var HISTORY = buildYearHistory();

var state = {
  period: "day",
  liveTick: 0,
  rateMode: "speed",
  liveRate: 117,
  burstTicksLeft: 0,
  sparkSamples: [54, 62, 58, 74, 88, 92, 81, 95, 108, 102, 114, 126, 111, 104, 119, 128, 121, 115, 109, 118, 124, 117],
  activeCodexAccount: "pro",
  widgetTheme: "glass"
};

var listeners = new Set();
var tickerTimer = 0;

function emit() {
  listeners.forEach(function (fn) { fn(); });
}

var motionQuery;

function advanceTick() {
  if (typeof document !== "undefined" && document.hidden) return;
  var burst = state.burstTicksLeft > 0;
  var nextBurst = Math.max(0, state.burstTicksLeft - 1);
  var base = burst ? 310 + Math.round(Math.sin(state.liveTick * 1.4) * 42 + 34) : 104 + Math.round(Math.sin(state.liveTick * 0.9) * 18 + Math.cos(state.liveTick * 0.5) * 9);
  state = {
    ...state,
    liveTick: state.liveTick + (burst ? 4 : 1),
    liveRate: Math.max(48, base),
    burstTicksLeft: nextBurst,
    sparkSamples: state.sparkSamples.slice(1).concat(Math.max(24, base))
  };
  emit();
}

function syncTicker() {
  if (!listeners.size || motionQuery?.matches) {
    window.clearInterval(tickerTimer);
    tickerTimer = 0;
  } else if (!tickerTimer) {
    tickerTimer = window.setInterval(advanceTick, 3200);
  }
}

export function subscribeTelemetry(listener) {
  listeners.add(listener);
  if (listeners.size === 1) {
    motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    motionQuery.addEventListener("change", syncTicker);
    syncTicker();
  }
  return function unsubscribe() {
    listeners.delete(listener);
    if (!listeners.size) {
      motionQuery.removeEventListener("change", syncTicker);
      syncTicker();
    }
  };
}

export function getTelemetrySnapshot() {
  return state;
}

export function useTelemetry() {
  return useSyncExternalStore(subscribeTelemetry, getTelemetrySnapshot, getTelemetrySnapshot);
}






export function formatCompact(value) {
  var n = Number(value) || 0;
  var abs = Math.abs(n);
  if (abs >= 1e9) return (n / 1e9).toFixed(abs >= 1e10 ? 1 : 2).replace(/\.0$/, "") + "B";
  if (abs >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (abs >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "K";
  return Math.round(n).toLocaleString("en-US");
}

export function formatCurrency(value, compact = false) {
  var n = Number(value) || 0;
  if (compact && Math.abs(n) >= 1000) return "$" + (n / 1000).toFixed(1) + "K";
  return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatRateDisplay(tokPerSec, rateMode) {
  if (rateMode === "burn") {
    var tpm = tokPerSec * 60;
    return { value: formatCompact(tpm), unit: "TPM" };
  }
  return { value: String(Math.round(tokPerSec)), unit: "tok/s" };
}

export function dateLocaleFor(lang) {
  return {
    en: "en-US",
    "zh-TW": "zh-Hant-HK",
    "zh-CN": "zh-Hans-CN",
    ko: "ko-KR",
    ja: "ja-JP",
    "pt-BR": "pt-BR"
  }[lang] || "en-US";
}

function getLangSnapshot() {
  return (typeof document !== "undefined" && document.documentElement.lang) || "en";
}

function subscribeLang(listener) {
  if (typeof window === "undefined") return function noop() {};
  window.addEventListener("token-monitor-languagechange", listener);
  return function unsubscribe() {
    window.removeEventListener("token-monitor-languagechange", listener);
  };
}

export function useSiteLang() {
  var lang = useSyncExternalStore(subscribeLang, getLangSnapshot, function serverLang() { return "en"; });
  var dict = (typeof window !== "undefined" && window.translations && (window.translations[lang] || window.translations.en)) || {};
  var enDict = (typeof window !== "undefined" && window.translations && window.translations.en) || {};
  function t(key, fallback) {
    return dict[key] || enDict[key] || fallback || key;
  }
  return { lang: lang, locale: dateLocaleFor(lang), t: t };
}
