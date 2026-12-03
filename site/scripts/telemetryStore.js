import { useSyncExternalStore } from "react";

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
