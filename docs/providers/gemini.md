---
summary: "Gemini app 5-hour and weekly usage limits from a gemini.google.com web session."
ids: [gemini]
read_when:
  - Changing Gemini app limits, its cookie credential or account selection
  - Debugging Gemini limits that show unauthorized or unavailable
---

# Gemini (app limits)

## Identity and ids

The limits provider id is `gemini`, shared with the Gemini CLI tracked client and the Gemini model vendor. The limits side reads the **Gemini app** quotas shown at `gemini.google.com/usage`. Those quotas are not Gemini CLI quotas, and local Gemini CLI token usage does not feed into them. Detecting a Gemini CLI source still offers this provider through the usual client→provider seeding, as Mistral Vibe does for Mistral.

Gemini CLI OAuth quotas (`cloudcode-pa.googleapis.com` `retrieveUserQuota`) are deliberately not read: Google has ended consumer-tier Gemini CLI access.

## Data sources

One cookie-authenticated `GET https://gemini.google.com[/u/N]/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery` sends the persisted `UsagePageQuery` that the usage page itself sends (`query_signature` plus fixed `variables`). The reply may start with the `)]}'` XSSI guard and may be split into `@defer` chunks. The parser picks the chunk that carries `getUsageInfo`.

- Usage lives at `viewer.if_can_see_usage_limits.rpcs.getUsageInfo.pools`; `viewer.rpcs.getUsageInfo` is the older location. The credits-only `if_extra_usage_enabled` sibling never supplies windows.
- `GXU_FIVE_HOURLY` becomes the 5-hour `session` window and `GXU_WEEKLY` the `weekly` window. `percentageUsed` is a **fraction** (×100, capped at 100); `gxu.windowRefreshesAt` is the reset. A missing pool or reset stays unknown, never zero.
- `subscriptionTier: "TIER1"` is shown as plan `Pro`; other tiers show no plan label.

A null `getUsageInfo`, or a null `if_can_see_usage_limits` container, carrying only gRPC 7/16 errors on that path is ambiguous: Google answers it both for a signed-out cookie and for a default account that cannot see Gemini quotas. With no account index set, collection therefore tries `/u/0` (no prefix) and then `/u/1`–`/u/3` with the same cookie, stopping at the first account that returns usage. A set index (`0`–`9`) requests only that `/u/N`. Any other error shape is treated as query drift (`unavailable`), not a credential problem.

## Source precedence

| Answer | Status |
|---|---|
| 401/403, HTML body, `viewer: null`, every tried slot denied, or a redirect the transport returns (including `accounts.google.com`) | `unauthorized` |
| Redirect to `google.com/sorry` (browser verification) | `unavailable` (the cookie is not proven bad; complete the check in the browser) |
| 429 | `sourceRateLimited` |
| Other HTTP errors or a changed response | `unavailable` |

Only permission denials move on to the next account slot. Other failures stop at once. Chromium's `net.fetch` cancels a manual redirect instead of returning it, so on the default transport any redirect reads as `unavailable`; a signed-out cookie gets 401 here, not a redirect.

## Credentials and transport

Paste the full Cookie request header from a `gemini.google.com` request in Settings → AI Tool Limits → Gemini, or set `TOKEN_MONITOR_GEMINI_COOKIE`. It must contain `SID`, `__Secure-1PSID` or `__Secure-3PSID`. The optional account number (`TOKEN_MONITOR_GEMINI_ACCOUNT_INDEX`) matches the `/u/N` in the browser's Gemini URL; saving rejects anything but one digit. Automatic browser-cookie import is not supported.

Requests use the injected transport with `credentials: 'omit'` and `redirect: 'manual'`. The `Referer` is the same-origin `https://gemini.google.com/usage`. The reply exposes no account id, so each row is keyed by a hash of the stored cookie and account number. That key ties a reading to its saved account in Settings. It is device-local, not a cross-device identity: the provider is not `portableAccountKey`, and re-pasting a cookie starts a new key. Saved account slots each keep their own cookie and account number.

The query signature and response handling follow CodexBar's `gemini-web` plugin. If Google rotates the persisted query, every account reports `unavailable` until the signature is updated.

## Verification

`node --test tests/shared/geminiLimits.test.js tests/electron/limitAccountPanels.test.js tests/electron/limitProviderWiring.test.js` covers parsing, account traversal, status classification, the save probe and registration. The fixtures follow the upstream reply shapes. Live authentication still needs manual acceptance with a real Google account.
