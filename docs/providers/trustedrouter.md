---
ids: [trustedrouter]
summary: TrustedRouter key limits and account credits, read from two hosts.
read_when:
  - Changing TrustedRouter credentials or quota fetching, or interpreting its readings.
---

# TrustedRouter

Every refresh reads `https://api.trustedrouter.com/v1/key`, which answers for any API key. A key can have a daily, a weekly and a monthly cap next to its all-time `limit`; each one that is set becomes a window of its own. The periods follow UTC.

Account credits are on `https://trustedrouter.com/v1/credits` (the API host answers 404 there) and only a management key may read them, so the request is made only when `/key` reports `management: true`. If credits cannot be read, the key's own reading is still shown.

The reported `remaining` and `available` amounts already leave out what running requests have reserved, so they win over a figure computed from the spend.
