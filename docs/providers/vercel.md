---
summary: "Vercel AI Gateway / Token Pass limits from the read-only credits endpoint: key-scoped identity, the Gateway wallet and two Token Pass windows, and their display boundaries."
ids: [vercel]
read_when:
  - Configuring a Vercel AI Gateway API key or changing its account identity
  - Changing Vercel AI Gateway / Token Pass parsing, window semantics or tests
---

# Vercel AI Gateway / Token Pass

`vercel` is a limits-only provider with no tracked token usage. It reads one
`GET https://ai-gateway.vercel.sh/v1/credits` per configured account. Never call
`/v1/report`: it is not used for quota monitoring.

## Identity and source

The credits response carries no team, account or user id. The configured key's
hash is therefore the account key (`hashKey('vercel', key)`), so different keys
stay separate even when they belong to the same team; the provider never guesses
or aggregates same-team keys. To switch keys in Settings, add the new key as a
separate account. The key hash is portable across devices. A fresh reading for
one key leaves another key's stale reading visible in the Hub. Failed requests
keep their key-derived account identity.

Use the API-key account form in Settings → AI Tool Limits → Vercel AI Gateway
to add one or more keys. The same explicit `vercelApiKey` value can come from
`TOKEN_MONITOR_VERCEL_API_KEY`; `VERCEL_AI_GATEWAY_API_KEY` and
`AI_GATEWAY_API_KEY` are aliases in that order. There is no automatic session or
browser-credential discovery. The request uses injected `fetch`, carries only
`Authorization: Bearer <key>` and `Accept: application/json`, omits ambient
credentials and rejects redirects.

## Windows

- **Gateway balance** is the ordinary prepaid/credit `balance` in USD. It is a
  `billing` window with `metric: 'credits'`, `label: 'Gateway balance'`,
  `showMeter: false` and `limitId: 'vercel-gateway-balance'`. It has no
  denominator, so it is drawn as money, never as an inferred percentage.
- **Token Pass monthly allowance** is `kind: 'billing'`, label `Token Pass`, with
  `limitId: 'vercel-token-pass'`. It is an ordinary quota (not a `credits`
  window). A meter exists only when `granted` is a positive allowance that
  contains `remaining`; then `limit = granted` and
  `used = granted - remaining`. Without that trusted denominator the row shows its
  USD amount and no meter. `token_pass.remaining: null` is an unreadable Pass:
  keep the row and never borrow the Gateway balance. With no earlier reading,
  each surface shows the reading as unknown locally (no English detail on the
  wire). With an earlier Pass, runtime partial-window retention keeps that old
  value and timestamp while the still-available wallet and 5-hour windows refresh.
  The desktop marks this retained reading stale. The partial update does not add
  history observations until an account reading is healthy again. A readable monthly amount is recorded in USD, separately
  from percentage history, and remains usable as a pinned Edge Dock headline.
- **Token Pass 5-hour window** is `kind: 'session'`, label `5-hour`, with
  `limitId: 'vercel-token-pass-5h'` and `windowMinutes: 300`. Its own
  `window.limit` and `window.used` are authoritative; it is a separate limit on the
  same Pass. Its reading stays separate from the monthly allowance and Gateway
  balance. A zero on either meter describes that window.
- `token_pass: null` authoritatively means there is no active Pass, even when
  the wallet cannot be read. In a synced view, a healthy same-key reading
  from another device can remain visible while the cancelled device reports
  an unreadable wallet. An absent `token_pass` field is not cancellation evidence and reports unavailable, so a
  previously good reading can stay last-good during a malformed/transient reply.
- `total_used` is cumulative spend, not a monthly or 5-hour denominator; it is
  deliberately ignored for quota math. Reset timestamps come only from valid
  `resets_at` values.

All numeric fields come as strings in the live response and are parsed through
the shared finite-number helper. A malformed 5-hour window drops only that
window; the monthly Pass and wallet still survive. A reply with no usable
remaining value is unavailable rather than a zero quota.

## Status boundaries and known gaps

HTTP 401 and 403 map to `unauthorized`, 429 to `sourceRateLimited` and other
failures to `unavailable`; `httpStatus` is retained for failure detail. A 402 is
accepted only when the same body still contains a usable monthly Token Pass.
The 402 behavior has been exercised with injected responses.

`granted` was present in the live standard-plan replies and supplies the
monthly denominator when valid. The
[published field list](https://vercel.com/docs/ai-gateway/sdks-and-apis/rest-api#check-credit-balance)
omits that field. The response exposes no plan or
team identity, so the provider does not infer a plan or a $5/$20 allowance.
Other live boundaries - a mixed 402, scoped/Pass-only 403, cancellation and
exhausted shapes - are covered by tests only. The cost/free status of
`/v1/credits` was not verified by billing history; `/v1/report` remains out of
scope.

Custom tray quota selectors currently require a meter. Use a metered Pass
window there and the Limits view or Edge Dock for amount-only readings.

## Artwork

The app mask uses the unmodified Vercel symbol from the
[official Vercel brand assets](https://vercel.com/geist/brands). The README tile
uses the supplied white symbol on the repository's rounded 640 px tile format.

## Verification

Run `node --test tests/shared/vercelLimits.test.js tests/electron/edgeDockLimitCard.test.js tests/electron/homeOverview.test.js tests/electron/dashboardModel.test.js tests/electron/notchPanel.test.js tests/shared/macWidgetSnapshot.test.js tests/electron/accountSlotsBatch.test.js`, and the native widget suite with `xcodebuild -project native/macos/TokenMonitorWidget.xcodeproj -scheme TokenMonitorWidget -destination 'platform=macOS' test CODE_SIGNING_ALLOWED=NO`.
