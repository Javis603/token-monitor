// @ts-check
"use strict";

const { hashKey } = require("../../hashKey");
const { normalizeLimitProvider } = require("../../limits/core");
const {
  cleanSecret,
  errorWithStatus,
  numberOrNull,
  planLabelFromParts,
  providerStatusFromError,
  statusForHttp,
  toIso,
} = require("../../limits/providerHelpers");
const { runWithProbeDeadline } = require("../../probeDeadline");

const DEEPRELAY_SUBSCRIPTION_URL =
  "https://api.deeprelay.ai/v1/billing/subscription";
// Credits in the API are millionths of a cent, so 1e8 units make one USD.
const MICRO_CENTS_PER_USD = 100_000_000;

/** @param {any} value */
function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** @param {any} source @param {...string} names */
function field(source, ...names) {
  for (const name of names) {
    if (name in source) return source[name];
  }
  return undefined;
}

/** @param {any} value */
function text(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : "";
}

// Numeric strings and numbers are both accepted; anything else reads as absent.
// Negative and over-large values clamp to the non-negative safe-integer range.
/** @param {any} value */
function nonNegative(value) {
  const parsed = numberOrNull(value);
  if (parsed === null) return null;
  return Math.min(Math.max(parsed, 0), Number.MAX_SAFE_INTEGER);
}

// A pasted value may be a whole Authorization header or a bearer token rather
// than the bare key. Quotes and surrounding whitespace are stripped first.
/** @param {any} value */
function normalizeDeeprelayApiKey(value) {
  let raw = cleanSecret(value);
  raw = raw.replace(/^authorization\s*:\s*/i, "").trim();
  raw = raw.replace(/^bearer\s+/i, "").trim();
  return cleanSecret(raw);
}

function deeprelayApiKey(env = process.env, explicit = "") {
  for (const candidate of [
    explicit,
    env?.TOKEN_MONITOR_DEEPRELAY_API_KEY,
    env?.DEEPRELAY_API_KEY,
  ]) {
    const key = normalizeDeeprelayApiKey(candidate);
    if (key) return key;
  }
  return "";
}

/** @param {string} [message] */
function invalidResponse(
  message = "DeepRelay subscription response is unavailable",
) {
  return errorWithStatus("unavailable", message);
}

/** @param {any} source @param {...string} names */
function requiredFigure(source, ...names) {
  const value = nonNegative(field(source, ...names));
  if (value === null)
    throw invalidResponse(
      "DeepRelay subscription response is missing required token figures",
    );
  return value;
}

/** @param {any} source @param {...string} names */
function optionalFigure(source, ...names) {
  const raw = field(source, ...names);
  if (raw === undefined || raw === null || raw === "") return null;
  return nonNegative(raw);
}

/** @param {string} kind @param {string} limitId @param {string} label @param {number} used @param {number} limit @param {string | null} resetsAt */
function tokenWindow(kind, limitId, label, used, limit, resetsAt) {
  if (limit <= 0) {
    return {
      kind,
      limitId,
      label,
      used,
      detail: "Unlimited",
      showMeter: false,
      ...(resetsAt ? { resetsAt } : {}),
    };
  }
  return {
    kind,
    limitId,
    label,
    used,
    limit,
    remaining: Math.max(0, limit - used),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

/** @param {any} body */
function parseSubscription(body) {
  if (!isObject(body))
    throw invalidResponse("DeepRelay response is not a JSON object");
  if (body.error !== undefined && body.subscribed === undefined)
    throw invalidResponse("DeepRelay response is an API error envelope");
  if (typeof body.subscribed !== "boolean")
    throw invalidResponse(
      "DeepRelay response is missing the subscribed boolean",
    );
  if (!body.subscribed) return { subscribed: false, windows: [] };

  const quota = isObject(body.quota) ? body.quota : {};
  const usage = isObject(body.usage) ? body.usage : null;
  if (!usage) throw invalidResponse("DeepRelay usage is unavailable");

  const quotaFigures = {
    inputTokensMonthly: requiredFigure(
      quota,
      "input_tokens_monthly",
      "inputTokensMonthly",
    ),
    outputTokensMonthly: requiredFigure(
      quota,
      "output_tokens_monthly",
      "outputTokensMonthly",
    ),
    weeklyInputTokens: requiredFigure(
      quota,
      "weekly_input_tokens",
      "weeklyInputTokens",
    ),
    weeklyOutputTokens: requiredFigure(
      quota,
      "weekly_output_tokens",
      "weeklyOutputTokens",
    ),
  };
  const usageFigures = {
    weightedInputTokens: requiredFigure(
      usage,
      "weighted_input_tokens",
      "weightedInputTokens",
    ),
    weightedOutputTokens: requiredFigure(
      usage,
      "weighted_output_tokens",
      "weightedOutputTokens",
    ),
    weeklyWeightedInputTokens: requiredFigure(
      usage,
      "weekly_weighted_input_tokens",
      "weeklyWeightedInputTokens",
    ),
    weeklyWeightedOutputTokens: requiredFigure(
      usage,
      "weekly_weighted_output_tokens",
      "weeklyWeightedOutputTokens",
    ),
  };

  const monthlyResetsAt =
    toIso(field(body, "current_period_end", "currentPeriodEnd")) ||
    toIso(field(usage, "period_end", "periodEnd"));
  const weeklyResetsAt = toIso(field(usage, "week_resets_at", "weekResetsAt"));
  /** @type {any[]} */
  const windows = [
    tokenWindow(
      "billing",
      "deeprelay-monthly-input",
      "Monthly Input",
      usageFigures.weightedInputTokens,
      quotaFigures.inputTokensMonthly,
      monthlyResetsAt,
    ),
    tokenWindow(
      "billing",
      "deeprelay-monthly-output",
      "Monthly Output",
      usageFigures.weightedOutputTokens,
      quotaFigures.outputTokensMonthly,
      monthlyResetsAt,
    ),
    tokenWindow(
      "weekly",
      "deeprelay-weekly-input",
      "Weekly Input",
      usageFigures.weeklyWeightedInputTokens,
      quotaFigures.weeklyInputTokens,
      weeklyResetsAt,
    ),
    tokenWindow(
      "weekly",
      "deeprelay-weekly-output",
      "Weekly Output",
      usageFigures.weeklyWeightedOutputTokens,
      quotaFigures.weeklyOutputTokens,
      weeklyResetsAt,
    ),
  ];

  // The metered-usage backstop is a fifth server-enforced allowance, billed
  // in USD. Show it only when the API reports an active cap and a spend figure.
  const maxUsageMicroCents = optionalFigure(
    quota,
    "max_usage_micro_cents",
    "maxUsageMicroCents",
  );
  const costMicroCents = optionalFigure(
    usage,
    "cost_micro_cents",
    "costMicroCents",
  );
  if (
    maxUsageMicroCents !== null &&
    costMicroCents !== null &&
    maxUsageMicroCents > 0
  ) {
    const used = costMicroCents / MICRO_CENTS_PER_USD;
    const limit = maxUsageMicroCents / MICRO_CENTS_PER_USD;
    windows.push({
      kind: "billing",
      metric: "spend",
      limitId: "deeprelay-usage-backstop",
      label: "Usage backstop",
      used,
      limit,
      remaining: Math.max(0, limit - used),
      currency: "USD",
      ...(monthlyResetsAt ? { resetsAt: monthlyResetsAt } : {}),
    });
  }

  // Web searches are an informational monthly allowance; when both the
  // included count and the usage count are readable, render them as a count
  // window beside the token allowances.
  const searchesLimit = optionalFigure(
    quota,
    "searches_monthly",
    "searchesMonthly",
  );
  const searchesUsed = optionalFigure(usage, "searches");
  if (searchesLimit !== null && searchesUsed !== null && searchesLimit > 0) {
    windows.push({
      kind: "billing",
      limitId: "deeprelay-web-searches",
      label: "Web searches",
      used: searchesUsed,
      limit: searchesLimit,
      remaining: Math.max(0, searchesLimit - searchesUsed),
      ...(monthlyResetsAt ? { resetsAt: monthlyResetsAt } : {}),
    });
  }

  const plan = isObject(body.plan) ? body.plan : {};
  const planLabel = planLabelFromParts(text(plan.name), text(plan.key));
  return { subscribed: true, windows, ...(planLabel ? { planLabel } : {}) };
}

/** @param {Record<string, any>} [options] @param {Record<string, any>} [deps] */
async function fetchDeeprelayLimits(options = {}, deps = {}) {
  const key = deeprelayApiKey(deps.env || process.env, options.deeprelayApiKey);
  const base = {
    provider: "deeprelay",
    source: "api",
    updatedAt: new Date((deps.now || Date.now)()).toISOString(),
    ...(key ? { accountKey: hashKey("deeprelay", key) } : {}),
  };
  /** @param {string} status @param {any[]} [windows] @param {string} [planLabel] */
  const row = (status, windows = [], planLabel = "") =>
    normalizeLimitProvider({
      ...base,
      status,
      windows,
      ...(planLabel ? { planLabel } : {}),
    });
  if (!key) return row("notConfigured");
  try {
    const body = await runWithProbeDeadline(
      /** @param {{ signal: AbortSignal }} ctx */ async ({ signal }) => {
        const response = await (deps.fetch || fetch)(
          DEEPRELAY_SUBSCRIPTION_URL,
          {
            method: "GET",
            headers: {
              Authorization: `Bearer ${key}`,
              Accept: "application/json",
            },
            credentials: "omit",
            redirect: "error",
            signal,
          },
        );
        if (!response.ok) {
          throw Object.assign(
            errorWithStatus(
              statusForHttp(response.status),
              `DeepRelay returned ${response.status}`,
            ),
            { httpStatus: response.status },
          );
        }
        return response.json();
      },
      {
        signal: deps.signal,
        deadlineMs: Number(deps.fetchTimeoutMs) || 12_000,
      },
    );
    const parsed = parseSubscription(body);
    return row("ok", parsed.windows, parsed.planLabel || "");
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    deps.noteLimitFailure?.(error, { source: "api" });
    return row(providerStatusFromError(error));
  }
}

module.exports = {
  DEEPRELAY_SUBSCRIPTION_URL,
  deeprelayApiKey,
  fetchDeeprelayLimits,
  normalizeDeeprelayApiKey,
  parseSubscription,
};
