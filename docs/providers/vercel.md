---
summary: "Vercel AI Gateway wallet and Token Pass quotas from the credits endpoint."
ids: [vercel]
read_when:
  - Configuring a Vercel AI Gateway limits account or interpreting its readings
---

# Vercel AI Gateway

Add a standard Gateway API key (not a Token Pass-only key) in AI Tool Limits.
Each key makes one read-only request to
[`/v1/credits`](https://vercel.com/docs/ai-gateway/sdks-and-apis/rest-api#check-credit-balance) per refresh.
Keys on one team share the same allowances. Different keys appear as separate
account views because the API does not identify their team. This provider does
not send inference requests, query reporting, or read browser cookies.

The Limits card shows separate Gateway Credits in USD, the monthly Token Pass
remainder, and its optional five-hour cap. An absent window does not identify
the plan tier. A monthly percentage requires a valid positive
`granted`; without it, Limits, Home and Dashboard show the monthly amount in USD.
With credit remaining on a Pass, the separate wallet does not rank the account as exhausted.
Compact views follow their normal window caps. History is the standard window
history, not a separate raw-dollar ledger for Token Pass. If the monthly remaining
amount is unreadable (including `null`), the whole account keeps its last reading
and original timestamp until a retry succeeds. On first use with no prior reading,
the account shows as unavailable.
