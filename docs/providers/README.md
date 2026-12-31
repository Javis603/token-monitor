---
summary: "Provider-note routing, note conventions, and the registration checklists for tracked clients and limits providers."
read_when:
  - Changing code under src/shared/providers or src/electron/providers
  - Adding or renaming a tracked client or limits provider
  - Writing or restructuring a provider note
---

# Provider notes

This directory holds focused notes for providers with non-obvious data sources, identity rules, fallbacks, or security boundaries, plus the registration checklists every new integration follows. The notes supplement the code; they do not replace it.

## Finding the note for an id

Every note declares the catalog ids it covers in its front matter, so routing never depends on the filename:

```bash
grep -lE '^ids:.*[[, ]<id>[],]' docs/providers/*.md
```

A product family shares one note when splitting it would hide a coupled contract — `droid.md` covers both the `droid` tracked client and the `factory` limits provider. If no note claims an id, use the relevant shared contracts and the code/tests; do not create an empty placeholder. `tests/docs/providerGuidance.test.js` fails when a note claims an id that is in neither catalog (so a rename cannot leave a note pointing at nothing), when two notes claim the same id, or when a filename is not one of its own ids.

Use the matching note's `read_when` to select relevant guidance, and update it in the same change when its documented contract moves. Consult the [tracked-client checklist](#adding-a-tracked-client) or [limits-provider checklist](#adding-a-limits-provider) only when changing that catalog or wiring; read both only when the change spans both.

## Writing a note

Document only provider-specific decisions a reader could get wrong from the code alone. Typical cases include independent usage and quota sources, identity across devices, fallback order, privacy limits and transport exceptions. Keep shared rules in the [architecture guide](../architecture.md). Skip simple endpoint inventories and change history.

Keep `summary`, `ids` (inline catalog list) and task-oriented `read_when` entries current. Use separate headings for independent tasks. For longer notes link directly to each relevant section near the top. Include only applicable topics, in order:

1. Identity and catalog ids.
2. Authoritative sources by purpose.
3. Fallback order and failures that stop it.
4. Credential, privacy and transport boundaries.
5. Invariants and known gaps.
6. Focused tests and remaining manual checks.

## Adding a tracked client

1. Add `id`, `label`, `defaultTracked`, `forkOnly` and `native` (only when Token Monitor parses the client itself) to `CLIENT_CATALOG` in `src/shared/clientCatalog.js` in display order. Renderer and Discord labels derive from it. Update the persisted CSV expectations in `clientCatalog.test.js` and the client lists in `clientTracking.test.js`.
2. Register [source roots](#source-roots) and check [partition invariants](#partition-invariants) in both directions. Add a `normalizeClientName()` branch in `src/shared/usage.js` when tokscale spellings differ from the id. When the tokscale id itself differs, add a `TOKSCALE_CLIENT_GROUPS` entry in `src/shared/tokscaleClientMapping.js` whose `aliases` and `scanIds` list the tokscale ids. Add [metadata](#session-metadata) only for fields absent from the scan.
3. Prove the [token contract](#token-contract) using the selected binary, including for fork-only clients.
4. Add [presentation and documentation](#presentation-and-documentation), including the client CSV in `.env.example`. Follow the limits checklist only if the change also registers a quota provider.
5. After final shared changes, run `npm run sync:worker` for the Worker mirror and `npm run update:hub-build` for the Hub marker.

### Partition invariants

Targeted watch ticks make the client id a correctness surface, because the scan is keyed on it from two independent directions: `clientWatchCandidates()` decides which id a changed path maps to, and `normalizeClientName()` decides which id tokscale's rows land under. Three invariants keep them aligned:

1. the id must be a fixed point of `normalizeClientName()` (so the partition a targeted scan writes is the one it cleared);
2. every tokscale alias in `TOKSCALE_CLIENT_ALIASES` must normalize back to its parent id and be expanded by `tokscaleClientFilter()` (so targeting the parent still scans the alias, as with `antigravity` / `antigravity-cli`);
3. the filter must never emit `synthetic`.

The first two are correctness: break either and a watch tick zeroes a client's partition, feeding a negative delta into month/allTime until the next full scan. The third is performance — `synthetic` makes tokscale enable *every* client, so the targeted scan silently degrades into a full one with correct numbers and none of the saving. Don't diagnose one as the other. `tests/shared/clientPartitionInvariants.test.js` enforces all three.

### Source roots

- Check the pinned Rust `clients.rs` and `scanner.rs`. Use XDG only for `PathRoot::XdgData` or `dirs` lookups. Literal home paths stay home-relative. Binary strings and `tokscale clients` can miss these distinctions.
- Register Linux home-relative WSL markers, including alternate paths, as `{marker, client}` in `src/shared/clientSourceRegistration.js`. Add `hostCheckId` for an identical host directory. `WSL_DATA_MARKERS` and `MARKER_CLIENTS` derive from this registration.
- For exact files, alternate host roots and platform or environment variants, use `add(...)` in `clientSourceRoots()` in `src/shared/clientSources.js`. Supply `[checkId, dir]` or `[checkId, watchDir, sourcePath]`. Watch candidates and diagnostics share those roots.
- Add each check id alphabetically to `CLIENT_SOURCE_CHECK_IDS` in `src/shared/clientHealth.js`. An unknown id drops the entire checks array.
- Only self-synced clients belong in `SELF_SYNCED_CLIENTS`. Document native versus generated roots and [watch only the source](../architecture.md#watching).

### Token contract

Add a representative session to `TOKEN_CONTRACT_CASES` in `scripts/verify-vendored-tokscale.js`. Verify JSON buckets and normalized totals. Check explicit totals and whether reasoning is included in output or additive. Keep `usage.js` and `history.js` consistent. See `tests/shared/tokscaleTokenContracts.test.js`.

For fork-only parsing, add a module and `CLIENTS` entry under `crates/tokscale-core/src/token_monitor/` in the fork, test it there and update the vendor pin. Set `forkOnly: true` to use scan verification instead of help discovery and exclude custom paths. Exclude clients ignoring `--home` from WSL via `WSL_EXCLUDED_CLIENTS`. For supplemental sources, prove existing totals are unchanged and new usage counts once.

For a **native** client, Token Monitor reads the transcripts itself because neither upstream nor the fork parses them. Set `native: true` (never combined with `forkOnly`), keep the id out of tokscale argv in `runTokscale`/`runTokscaleGraph`, and merge a tokscale-shaped report before the shared decoder sees it. The client still needs source roots, health ids, watch bounds, presentation and a token contract fixture in JS. The native ids are excluded from `verify-vendored-tokscale-clients.js` and from the binary token-contract gate. See [Step Code](stepcode.md).

### Session metadata

Register a `Map<sessionId, …>` reader in `src/shared/sessionMetadata.js` only for missing metadata such as titles or session kind. Keep discovery and caching with the provider. Use the scan for timestamps and projects. Read `contextTokens` and `contextWindow` together from the transcript through `shouldReadSessionContext()` in `sessionContext.js`. Never infer them from the model.

## Adding a live activity adapter

Register only reliable identity/state/resolution evidence; missing evidence clears the prior observation to `unknown` and restores transcript fallback. Do not infer waiting from prompt text or shell arguments.

1. Add the canonical client id, `metadataDepsKey` and optional verified `t3Driver` to portable `sessionActivityProviders.js`; bind an explicit lazy loader in `sessionActivityRegistry.js`. Disabled adapters must not load or probe.
2. Implement `readActivity(summary, options)` returning `{ readings: Map<sessionId, liveActivity>, sessions: localZeroTokenRows }`, and `projectActivity(summary, activity, now)` returning a new snapshot or `null` when unchanged. Reuse `sessionActivityProjection` for bounded lookups, overlays and clearing. Share accounting maps and preserve archive exclusions. Between scans, patch-only polls see the identity and activity evidence retained by `src/shared/usage/activityBaseline.js`. Keep native-only rows intact and test any additional evidence an adapter needs on a subsequent poll.
3. If transcript events are insufficient, expose bounded `activityWatchTargets(options)` declarations: `{ target, floor, kind }` with `pid-registry` or `sqlite`. The shared watcher admits only the ancestor chain and source files, including SQLite WAL and an explicitly declared `runtimeFile`, excluding SHM. New source shapes need a bounded matcher; no adapter owns another watcher or timer.
4. Test protocol identity, pending/resolved states, stale/future observations, archives, zero-token replacement and collector cancellation. Run `npm run update:hub-build` after portable changes, then `npm run verify`.

Declarations drive common dispatch, rendering, normalization and expiry; native transcript fallbacks remain provider-specific. See [architecture](../architecture/desktop.md#live-activity) for accounting and publication boundaries.

## T3 Code session relationships

T3 delegation uses one shared relationship reader, independent of the provider. `src/shared/t3/sessionIdentity.js` binds its strong native ids to accounting clients. For a new direct driver or ACP Registry agent, verify that T3’s native id is the same id Tokscale emits before adding the binding; otherwise provide a verified conversion separately. ACP instances require the colocated T3 server configuration, not an instance-name convention or model guess. See [the architecture contract](../architecture.md#session-relationships) for ownership, historical-run and missing-parent rules. These bindings do not register a new usage source, title resolver or live-activity adapter.

## Adding a limits provider

1. Insert the id and label in `LIMIT_PROVIDER_CATALOG` in `src/shared/limits/providers.js` at the fresh-install position. Preserve existing custom order. Set `settingsLabel` only if different. Review [identity](#account-identity) before enabling portable keys.
2. Declare [sources](#connection-sources) and any credential `fields` in require-free `src/shared/providers/<id>/account.js`. Automatic providers storing nothing need no credential field. `src/electron/limits/accountSettings.js` derives fixed credential paths, normalization and projection.
3. Implement `fetchLimits` in the same folder's `limits.js` using [injected transport](../architecture/limits.md#outbound-transport). Register the leaf and lazy loader in `src/shared/limits/accounts.js` via `registerProvider(...)`. `registry.js` binds it automatically.
4. Normalize through [shared limits](../architecture/limits.md#normalization-and-display). Keep display-only data off the wire. Add [presentation and docs](#presentation-and-documentation).
5. Test provider behavior, catalog guards (`LIMIT_PROVIDER_IDS`) and any custom panel. Run `npm run update:hub-build` after final shared changes, including label and order changes.

For saved credentials see [forms](#credential-forms), [multiple accounts](#multiple-accounts) or [provider-owned login](../desktop-account-owners.md) as applicable.

### Account identity

`portableAccountKey: true` preserves distinct keys across devices. Use stable server ids or reusable credentials. Local session hashes can duplicate an account per device and different keys for one account remain separate. Put exceptional pure observation rules in provider `corePolicy.js` and register in `limits/providerPolicies.js`.

### Connection sources

Declare ordered `sources` with stable local `id`, `kind` (`cli`, `desktop`, `web`, `apiKey`, `env`, `file`, `oauth`), `relation` (`alternative`, `complement` or `single`) and localized `labelKey` and `descriptionKey`. These describe automatic dispatch. Acquisition links belong to the form.

Settings uses fresh local quota readings. Match `sourceDetail` or `source` to the id, or accept any fresh reading for a single source. Connected rows prefer owner `sourceId`, then reading provenance, then the sole non-manual source for a detected login. Login alone proves no quota freshness. If multiple sources share the same provenance, choose ids that readings never report in either field. Have the owner supply `sourceId` so fallback matching cannot select the wrong source. Missing evidence stays unknown.

### Credential forms

Declare `form` and `status` for paste-based credentials. `limitAccountFormsForRenderer()` exposes redacted display and action metadata to `renderer/limits/accountPanels.js`. Keep discovery and status logic in main. Use `LIMIT_PROVIDER_SETTINGS` for display toggles. Store panel messages in `state.accountPanelMessages` so they survive stats pushes that rebuild the DOM.

- `form.fields` accepts `password`, `text`, `textarea` and `select`. Fields are optional unless marked `required`. Non-select fields default to secret. A draft needs a secret. Clear and successful saves forget secrets. Use `prefill` for stored plain values, `saveOnChange` for immediate selections and `clears` for invalidated siblings.
- `top` stays visible after linking. `manual` hides. Both accept `field`, conditional `note` (`when`) and `steps` with dynamic `{ code: { byField, values } }`. Single-field shorthand supports `field`, `input`, `noteKey`, `steps` and `url`.
- `openUrl` accepts `{url}` or `{byField, urls, default}` / `{byStatus, urls, default}`. Every target must pass `urlPolicy` at load. `form.messages` can override `required`, `invalidFormat` and `rejected`.
- Use `limits:saveCredential` and [isolated validation](../architecture/limits.md#credential-probes). Saving selects the provider in the same settings update. `rememberProbe: { fn, field }` can reuse a confirmed result.

### Custom panels

For `kind: 'custom'`, register HTML nodes in `LIMIT_PROVIDER_ACCOUNT_NODES` in `app.js`. Keep the fixed-credential save path. Login and profile editors share `renderer/limits/accountShell.js` for status, errors, progress and expansion.

A custom **plain** `#<id>ManualPanel` in `index.html` needs `initSettingsAnimationWrappers()` (`app.js`) and matching selectors in `styles.css`; generic panels use `.credential-manual-panel` in both places. An **add-form** panel (`class="opencode-add-form"`) instead declares `accordion-animated-container` on its own `#<id>ManualDetails` / `#<id>AddDetails` child and must stay out of the JS list.

### Multiple accounts

- Generic `accountSlots: true` requires a declarative form without a separate profile store. Audit fetch state for isolation, use declared fields and avoid singleton write-backs. [Owner adapters](../desktop-account-owners.md#saved-owner-slots) additionally set `accountSlotOwner: true` and keep their own dispatch and editor.
- `accountCredentialKeys` and optional require-free `accountCredentialReady(values, key)` describe independent lanes. Preserve complementary fields. Use `credentialChoice` for mutually exclusive credentials.
- Slot labels control `accountName`, including clears on retained rows. Keep plan information in `accountLabel`. Optional `serverAccountKey` names an export `(accountKey, values, aliases) => boolean` proving server identity with the fetcher's effective credential normalization.
- Declare `accountRefresh` only when every path honors `limitRefreshScope`, including fallbacks and placeholders. Owner adapters need explicit opt-in. Rows without a key refresh the whole provider. See [account dispatch](../architecture/limits.md#account-dispatch).
- Slot providers may declare a `form.loginAction` label for a provider-owned browser login alongside paste. Main passes a producer to `accountSlotService.loginAction(providerId, produce)`; the producer returns `{ values, identity, isCurrent, label? }` after verification, while the service persists the draft and returns the save result. Only the serialized slot lane persists the draft, rechecking its fence before writing. The renderer action adapter supplies `signIn`, `cancelSignIn` and `onLoginStatus` with flow IDs; credentials remain in main. Copilot uses this hook.

Providers migrating a named credential map must import every record with a usable credential in source order, preserve its label and enabled flag, and seed the existing account key before stripping the map. OpenRouter's [provider note](openrouter.md) covers this migration and overflow collection.

## Presentation and documentation

- Add or reuse `VENDOR_PRESENTATION` in `src/shared/vendorPresentation.js`. Use catalog order and brand color, `widgetColor` or `widgetInk` for contrast, and label/color for the appearance picker. Mark-only entries can use just the id. Reuse vendor artwork or provide `assets/icons/<id>.svg` and `.github/assets/tools-icon/<id>.png`. Set `icon` or `mask` for alternate files and `trayIcon` for menu-bar artwork.
- A missing mask can render a solid square. For different limits artwork use `.limit-icon.row-icon-<id>` in `styles.css`. The macOS widget, tray picker and subscriptions retain the shared mark.
- For quotas add `settings.<id>.*` or automatic `settings.limits.connection.<id>` keys in every locale. Window rows get `limitUsageItemId` automatically. Call `tagUsageItem` for custom rows. Map folded or renamed windows in `src/shared/limits/usageItems.js` so Home and Dock agree. Check `tests/electron/edgeDockLimitCard.test.js`.
- Update the supported-tools table, counts and logo wall in every README, plus `.env.example` for credentials. Check `tests/docs/readmeConsistency.test.js`. Add a note only for [non-obvious contracts](#writing-a-note).

## Where provider code lives

One folder per vendor, not per technical role: `src/shared/providers/<id>/`, with app-layer code in `src/electron/providers/<id>/`. An id that is both a tracked client and a limits provider keeps both sides in the same folder. Helpers shared by several providers go in `src/shared/limits/providerHelpers.js`; global modules (`credentialStore.js`, `outboundFetch.js`) stay where they are. Some provider files are in the portable Hub core (`grep providers/ scripts/hub-build-manifest.js`), which is why `WORKER_SHARED_MODULES` holds paths relative to `src/shared/`.

Desktop account lifecycle and renderer ownership boundaries are documented in [Desktop account owners](../desktop-account-owners.md).
