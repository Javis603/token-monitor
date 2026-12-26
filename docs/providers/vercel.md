---
summary: "Vercel AI Gateway wallet and Token Pass quotas."
ids: [vercel]
read_when:
  - Configuring Vercel limits or interpreting its readings
---

# Vercel AI Gateway

Add a standard Gateway API key (not a Token Pass-only key) in AI Tool Limits.
Each refresh reads [`/v1/credits`](https://vercel.com/docs/ai-gateway/sdks-and-apis/rest-api#check-credit-balance) once.
Keys on one team share allowances but are separate account views because the API returns no team ID.

Gateway Credits and Token Pass are separate USD amounts; the optional five-hour cap is a meter, not a plan identifier. Monthly percentages use a positive `granted`, or five times the standard five-hour limit when `granted` is omitted. If the resulting grant is unusable or remaining exceeds it, show remaining USD instead. A funded Pass is not exhausted merely because the ordinary wallet is empty. A missing `token_pass` field or unreadable Pass remainder reports `unavailable` so cached readings are retained until retry, whereas explicit `token_pass: null` ends Pass tracking.

If `balance` is missing or unreadable, the last valid Gateway Credits amount stays visible alongside the current Pass reading. The combined reading stays stale until the wallet refreshes. A numeric zero or negative balance replaces the cached amount.

Vercel, the Vercel design, Next.js and related marks, designs and logos are trademarks or registered trademarks of Vercel, Inc. or its affiliates in the US and other countries.
