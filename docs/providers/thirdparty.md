---
summary: "Third-party balance adapters and New API dashboard spend boundaries."
ids: [thirdparty]
read_when:
  - Changing New API dashboard spend parsing, date ranges or optional request deadlines
  - Changing third-party adapter fallback or account balance presentation
---

# Third-party balances

`src/shared/providers/thirdparty/limits.js` owns account, token, Sub2API and custom balance adapters. All requests use the injected outbound transport. Credentials remain in the main-process credential store; standalone collection uses its configured environment/profile inputs.

## Account titles

With two or more visible accounts, each row is titled with its account name. A sole visible account uses `soleAccountTitle()` in `src/shared/limits/accountScope.js`: the user's rename, then the profile name for the Custom adapter only, otherwise "Third-party APIs". New API and Sub2API profile names such as "work" do not identify the service, so they stay behind the provider name until renamed. Hiding accounts on a surface down to one applies the same rule. Home and Dashboard prefix the provider name when provider names are shown or tool icons are hidden, as they do for several accounts. The macOS widget receives the title through the existing `displayName`, with email renames always masked.

## Custom balance example

When an API reports both wallet funds and outstanding holds, map **Remaining balance** to the amount already available. For example, this [Kunavo balance response](https://kunavo.com/docs/usage#balance) has $5 in the wallet and $3.52 on hold.

```json
{ "balance_usd": 5, "reserved_usd": 3.52, "available_usd": 1.48 }
```

Choose the **Custom** preset in **Third-party API Accounts**. Enter the key only in the API key field. A regular key can authorize paid requests, so verify the destination before saving.

| Field | Value |
| --- | --- |
| Base URL | `https://api.kunavo.com` |
| Endpoint path | `/v1/balance` |
| Authentication | Bearer token |
| Remaining balance | `available_usd` |
| Currency | `USD` |
| Divisor | `1` |

Leave **Used amount** and **Total quota** blank. The example should show $1.48. Mapping the gross balance would overstate it, and subtracting the hold again would understate it. Separate key, group or account spending limits can still block a request. This mapping only displays the wallet.

## New API access tokens

Account mode authenticates with a named New API access token (`nap_` followed by 43 base62 characters) created under Security & Access; named tokens expire after 30 days by default, with a selectable expiry. Upstream `v1.0.0-rc.41` removed the single dashboard token and the `/api/user/token*` endpoints; the legacy `users.access_token` stays valid for 30 days after an instance first boots that version, then answers 401 `ACCESS_TOKEN_LEGACY_RETIRED`. Existing profiles must be updated with a new token before that deadline. The separate model API key used by token mode is unaffected.

The token needs `profile:read` for `/api/user/self` (balance, group, request count) and `usage:read` for `/api/data/self` (Today/Week/Month spend). The add-account check requires `profile:read`; a token without `usage:read` still saves, warns that period spend will be missing, and keeps the balance available. New API `v1.0.0-rc.41` and later ignore `New-Api-User` during authentication, so the User ID field is optional there; older New API versions still require it.

## New API dashboard spend

Account mode optionally reads `/api/data/self` for Today, the rolling week (today plus six previous local dates), and the local calendar month. These use the same `quota_per_unit` as the account balance. Token mode does not query this dashboard.

New API stores billing data in UTC-hour buckets and filters the stored `created_at` values inclusively. `default_time=day` does not rebucket those rows. A local period start must therefore align with a UTC hour; evaluate each start independently, since DST can make the month start differ from today's offset. Leave an unaligned period unknown and skip its request. Rounding down includes the previous date; rounding up or prorating loses exact accounting. The contract is present in upstream `v1.0.0-rc.37` and commit `603a5ceb55908cc24b509aca2caa6fc956c9958c` (`model/usedata.go`, `controller/usedata.go`).

Only a valid array of finite, nonnegative `quota` values can produce a spend total. Numeric strings follow the adapter's existing numeric parser. A valid empty array is zero; any malformed row or nonfinite total/conversion makes the entire affected period unknown. Forks returning another schema, such as `sumQuota`/`sumUsd` rows, must fall back rather than silently report zero; those fields do not establish compatible units or date semantics.

When `/api/status` explicitly reports `enable_data_export: false`, ignore all dashboard period totals, including empty arrays and previously recorded rows. New API stops recording quota data while this flag is disabled but still serves the dashboard endpoint, so a successful response cannot establish zero or complete spend. Keep balance and all-time spend available. A missing flag retains compatibility with forks that do not publish it.

Each New API dashboard request has a ten-second deadline covering both fetch and JSON decoding, independently of the provider deadline. The deadline accommodates slower proxy routes and also settles transports that ignore cancellation. Completed periods survive another period's timeout; successful balance and all-time spend remain available. Parent cancellation still cancels the refresh. This deadline is specific to the New API account adapter and does not change Sub2API enrichment/renewal.

For New API accounts, the shared Limits/Edge Dock view summarizes available Today and Month values. The tooltip preserves total quota, request count, group and other available account details above the period breakdown. If the Edge Dock card would clip the tooltip, it opens outside the card at its existing size. Show the full available breakdown only when it adds periods beyond the summary, with a divider when both blocks exist. Unknown periods are omitted; when only all-time spend is known, that is the summary and the tooltip retains account details without repeating all-time spend. Other third-party adapters, including Sub2API, keep their existing Month/All time summary and account or usage tooltip.
