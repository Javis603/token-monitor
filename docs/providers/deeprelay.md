---
summary: "DeepRelay monthly and weekly weighted-token allowances, metered-usage backstop and web-search allowance from the subscription endpoint."
ids: [deeprelay]
read_when:
  - Configuring DeepRelay limits or interpreting its readings
---

# DeepRelay

Add a DeepRelay API key in AI Tool Limits. Each refresh reads
[`GET /v1/billing/subscription`](https://api.deeprelay.ai/v1/billing/subscription) once with
`Authorization: Bearer <key>`. A pasted `Authorization:` header or `Bearer ` prefix is stripped
before the key is stored or sent. `TOKEN_MONITOR_DEEPRELAY_API_KEY` and `DEEPRELAY_API_KEY` are the
environment fallbacks.

## Identity

The subscription endpoint exposes no team or user ID, so every configured key is its own account
view. The account key hashes that key (`hashKey('deeprelay', key)`); there is no way to merge two
keys that belong to the same account.

## Allowances

The provider shows four weighted-token windows, then the metered-usage backstop and web-search allowance when the response reports them, in a fixed order:

1. Monthly Input — `usage.weighted_input_tokens` against `quota.input_tokens_monthly`
2. Monthly Output — `usage.weighted_output_tokens` against `quota.output_tokens_monthly`
3. Weekly Input — `usage.weekly_weighted_input_tokens` against `quota.weekly_input_tokens`
4. Weekly Output — `usage.weekly_weighted_output_tokens` against `quota.weekly_output_tokens`
5. Usage backstop — `usage.cost_micro_cents` against `quota.max_usage_micro_cents`, shown in USD
   (`1e8` micro-cents per dollar) with `metric: "spend"`, when the cap is positive
6. Web searches — `usage.searches` against `quota.searches_monthly`, shown as a monthly count
   allowance when the included count is positive

The weights are the server's own metered units, not raw tokens; raw per-model counts stay display
detail in the API and are not shown here. A quota of `0` or any non-positive value means the cap
is not enforced, so that token window is unlimited rather than exhausted: it keeps its used count and
reset time without rendering a meter or a percentage. A zero or missing backstop cap / search
allowance omits that optional window. The API exposes no 5-hour window, and none is invented here.

The REST response uses snake_case while the generated SDK documents camelCase, so both spellings are
accepted. Numeric strings are accepted; missing or unreadable figures are never treated as `0`.

## Entitlement and unavailable readings

`subscribed` is the only entitlement signal; `status` does not replace it. When `subscribed` is
`false`, the response still describes the Base plan's quota and can carry no usage. The row stays
`ok` with an empty window list: the Base allowance is not shown as an active plan, no plan label is
set, and usage is not invented as zero.

When `subscribed` is `true`, a missing, null or non-object `usage`, or a missing/unreadable required
token figure in `usage` or `quota`, makes the reading `unavailable` with no windows. The runtime then
retains the last valid reading until a later refresh succeeds. Zero is displayed only when the API
actually reported zero.

Monthly resets use the body's `current_period_end`, falling back to `usage.period_end`. Weekly
resets use `usage.week_resets_at`; `usage.week_start` is not used.

## Transport and failures

Requests omit cookies, disable redirects and never log the key. Missing keys report `notConfigured`;
401/403 report `unauthorized`; 429 reports `sourceRateLimited`; 404, other HTTP errors, malformed or
non-JSON responses, network failures and timeouts report `unavailable`.

Tests use synthetic fixtures built from the published OpenAPI contract. A live account response has
been verified against the parser; its credentials are never committed.
