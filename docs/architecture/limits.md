# Limits and accounts

For registration start with the [limits checklist](../providers/README.md#adding-a-limits-provider). Shared [storage and redaction](../architecture.md#settings-and-credentials) apply to every provider.

## Refresh and retention

`LimitsRuntime` uses a latest-wins queue per provider under bounded concurrency, deadlines and backoff. Fixed/adaptive mode is independent of interval. Usage activity never triggers probes. Burn rate cannot bypass cooldowns. Manual app refresh waits for usage while limits run in the background.

Scope row refresh to a known account only when the provider supports it. Respect manual cooldowns and report whether data will follow. Publish the complete set of active probes using provider and matched identity fields from `limits/accountScope.js`. Never put credentials in progress events.

- During desktop runtime replacement, queue account changes by provider, source and account. A standalone account clear (`clear: true, refresh: false`) cancels an earlier refresh for that account. Later account or provider refreshes must preserve the clear's original scope and reason. An Antigravity switch queues a CLI source clear independently of the provider refresh so a successor never reuses anonymous readings. Antigravity CLI clears a removed profile only on the active runtime. A successor refreshes from the current login inventory so that an intervening sign-in cannot be cleared. Sources that share an account key must specify `scope.source` independently.
- Missing identities in mixed results retain last-good data. Only explicit internal removal markers retire known accounts; consume those before normalization so they never enter the wire record. Source-replacement markers identify the replacement account and retire the old row only after that replacement commits successfully. Ordinary disappearance markers keep their existing semantics. An anonymous removal may retire the provider-wide placeholder only alongside a successful replacement in a provider-wide probe; failed or account-scoped probes cannot erase it.
- Account-keyed probe results may supply internal `invalidateCachedWindowLabels` to discard specific last-good windows whose interpretation is no longer trustworthy. Consume it before normalization; it never enters snapshots or the wire record. When such a partial result supplies current windows, retain non-invalidated cached windows absent from it; an explicit empty label list retains all absent windows. Retaining a credits window also retains its associated balance when the current result has none. If any cached windows remain, the combined row keeps the old `updatedAt` and reports `unavailable`: row-level freshness must not promote retained values to new measurements. Retry and burn sampling use the committed status. Ordinary transient failures keep the remaining last-good windows, and generic failures cannot invalidate a provider lane.
- The published status collapses outages, Cloudflare challenges, timeouts and network errors into `unavailable`; the diagnostic report tells them apart through `limits/failureDetail.js`. Thrown probe errors and the HTTP error statuses/network codes seen by the injected transport are recorded automatically. A provider that turns a caught failure into a row (one account of several, a fallback source) passes the cause to `deps.noteLimitFailure(error, { source })`, and tags request steps with `.catch(limitStage('<step>'))`. Only the latest committed attempt's detail is kept, and it stays diagnostic-only: enums, HTTP statuses and platform error codes, never URLs, messages or account values.

## Account dispatch

- Without generic slots, pass unscoped fetches through unchanged. Persist successful default identities without rewriting rows. Keep `entry.fetchLimits` available for single-draft probes.
- The generic adapter in `limits/registry.js` wraps collector dispatch only. Generic slots call the single-account fetch sequentially under one scaled deadline. Isolate fields, environment and prior rows. Bind failures to identities, deduplicate resolved accounts and retire replaced identities explicitly.
- A remote row can request refresh too. File a scoped answer under its requested key only if it reports that key. Bind keyless failures to locally held keys and recover provisional keys in place until a provider-wide pass.
- Bind `deps.providerRuntimeState` resolutions to the dispatched credential/config fingerprint. Serialize desktop writes with slot mutations. Discard results for removed, paused or changed slots. Persisted identities bind keyless failures after restart. Environment-only and headless fixed credentials retain raw failure behavior.

## Account storage

Main stores saved accounts in `providers.<id>.accountSlots` in the credential store. Keep the [saved account limit](../architecture.md#settings-and-credentials) independent of read-only environment and discovered rows. Use one serialized lane for mutations, including [provider-owned accounts](../desktop-account-owners.md#saved-owner-slots).

### Migration

Migrate stored fixed credentials once per provider (`migrations.accountSlots`). Require a ready primary credential, credential choice or independent lane. Leave stored companions of environment credentials in place. Insert the former fixed account first. Preserve matching identities, aliases and server proof, otherwise retain the provisional key. Verify writes from disk before stripping the old fields and fingerprint-bound identity. Reuse matching values after a crash. Older versions cannot read migrated accounts.

- [Provider-owned accounts](../desktop-account-owners.md#saved-owner-slots) can retry migration at startup even after the completion marker is set if legacy account records remain. For example, when Claude Web slots are full, keep remaining accounts available and retry after space is freed.
- Qoder retains the site for its environment lane.
- OpenRouter imports profiles in order with labels, pause state and API-key hashes.
- Copilot keeps enterprise hosts and exact account keys for profiles and unmatched legacy tokens. Server login names are separate from user labels.

### Discovery and presentation

Keep one ephemeral environment account using existing credential precedence. `discoveredAccounts` descriptors and fetch dependencies stay in main. Remove discovered rows when sign-in disappears. Persist only identity, rename, pause and order controls in `ambientAccounts`.

Lists expose public identity metadata and non-secret values. Resolve names from label, provider name/email, then fingerprint. `limitAccountPresentation` orders local, remote, discovered and environment rows together. Preserve local positions offline and carry names and positions to resolved keys. Reproject retained readings on rename, clear or reorder without probing.

Pausing or removing a row retires only keys that no enabled account still owns. Retain old keys as history aliases on replacement. A different proven server account requires a separate entry.

## Credential probes

Only registry-declared forms may save credentials. Probes use the injected transport with write-backs disabled. Reject incomplete, invalid or unauthorized drafts; persist a probe-renewed credential instead of its stale input. Forms declaring mutually exclusive credentials replace saved siblings in main; other multi-credential forms retain partial-write semantics. Fixed-credential saves use `applySettingsPatch()` for ordinary invalidation/reconfiguration; managed account services can reuse the same validator with an injected commit callback, then own credential/metadata transactions and account-scoped invalidation. Discard probes superseded by a newer write to the same form.

Use isolated drafts with a fresh runtime state and blank omitted secrets. Read fallback credentials only through the injected `deps.env`, empty during a probe, so a stored sibling or process variable cannot validate a bad draft. Skip persistent bookkeeping under `deps.probe`. A fixed credential that could not be confirmed due to throttling, transport or malformed replies can still be saved as unconfirmed. Classify actual credential rejection as `unauthorized` in the fetcher. A superseded rejection must never appear as a verdict.

## Normalization and display

`limits/core.js` owns normalization. It has no directory index because the Worker imports it as ESM. `limits/providers.js` and `limits/balanceDisplay.js` also support renderer script loading; keep that portable boundary.

Desktop plan abbreviations belong to each provider's `planLabel` presentation policy. A provider can declare where it reports a legacy plan label. `statsPublisher.js` applies these rules to aggregate and device rows in desktop payloads, including the immediate Settings refresh. The shared Limits renderer uses the same policies for rows passed directly to it. Provider readings and synced user-defined names keep their original values.

## Outbound transport

`src/electron/limits/fetch.js` injects the same transport into collection and credential probes, with app settings taking precedence over environment proxies, then OS routing. `src/electron/networkProxy.js` owns the app proxy policy: while set, it replaces environment proxy and bypass settings with consistent Node/Chromium routes, preserving native local-host bypasses and supported app bypass entries. Empty settings preserve existing env/OS routing. Providers must preserve the injected transport; custom transports must document their exceptions in the provider note.

Desktop limits subprocesses receive the app proxy and bypass list through their own environment. With the app proxy empty, they use inherited proxy variables, then the fixed macOS system HTTP/HTTPS settings if present. The macOS fallback combines inherited bypass entries with the system exceptions. Proxy environment variables cannot express PAC, automatic discovery or interface-scoped routes. Each CLI interprets bypass entries and supported proxy schemes itself. Local RPCs stay on loopback.

Routes are read per request, including MiMo exchange hops and desktop Hub requests. Desktop Hub sync also reconnects its live stream when proxy settings change. Hub addresses on the local or private network use the direct transport: loopback, link-local, private IPv4, Tailscale (100.64.0.0/10), unique local IPv6, single-label names, `.local` and `.ts.net`. Protected Chromium requests wait for proxy changes and connection cleanup; failed applies block those requests and remain retryable, and waits must support cancellation. Invalid persisted proxy URLs block traffic except for the retained bypasses. This setting does not cover external browser/CLI sign-ins, usage collection, the headless agent or GitHub release checks.

Under Chromium, never set `Host`, keep `credentials: 'omit'` so browser cookies cannot shadow provider-managed cookies, and expect cross-origin `Referer` paths to be cancelled without a suitable `referrerPolicy`.

## Balance quotas

`windows[].metric === 'credits'` identifies a monetary or points balance with `remaining` and `currency` (`CREDITS` for points). `src/shared/limits/balanceDisplay.js` owns display across Home, tray and limits views; use the marker, never a provider whitelist. Derived top-up percentages remain display-only, outside the wire shape. Callers may explicitly disable balance inference for wallets without a quota denominator; `showMeter: false` alone does not change existing display-layer estimates such as Sub2API's.
