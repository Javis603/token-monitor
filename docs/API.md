# API

The hub exposes a small JSON HTTP API.

## Authentication

Authentication requirements differ between the Node hub and the Cloudflare Worker. `/api/health` is always unauthenticated, and the Worker can also serve `GET /api/public/stats` without a secret when `PUBLIC_STATS_ENABLED=1` (see [the Worker README](../worker/README.md)); every other data endpoint requires the shared secret when the runtime has one configured.

A Node hub with no secret configured (neither `TOKEN_MONITOR_SECRET` nor the `secret` CLI argument) authorizes every request but binds to loopback only, so it is not directly reachable from other devices. Local processes that can reach the listener can read synced account data, including email addresses, without authentication. Set a shared secret to require authentication on that listener. A Worker without a secret refuses every other data route with `503`.

Prefer a header (first-party clients already do this):

```http
Authorization: Bearer <secret>
```

or:

```http
X-Token-Monitor-Secret: <secret>
```

The Node hub is header-only. The Cloudflare Worker still accepts `?secret=` as a limited compatibility / migration path for iOS widget runtimes that cannot set `Authorization`. A secret in the URL can appear in proxy, platform, and history logs; new clients should send a header.

During Node Hub shutdown, new requests are rejected with `503`, `{ "error": "hub_stopping" }` and `Connection: close`, including requests completed on previously connected sockets. A client still sending a request body may instead observe a closed or reset connection before it receives the response. Already-admitted uploads can finish during the drain period; remaining HTTP connections are force-closed after a five-second timer target. Pending usage is saved before and after draining. This lifecycle response does not apply to the Cloudflare Worker.

## `POST /api/live-activities/register`

Registers an iOS ActivityKit push token with the authenticated Hub. The token
is stored as private Hub state and is never included in `/api/stats` or device
records. The Hub uses the registered data preferences to construct the
ActivityKit `content-state` payload when new usage data arrives. Presentation
(layout, currency, language) stays on the device: the widget extension reads it
from the app group, so the Hub never needs to know about a new layout option.

Example payload:

```json
{
  "activityID": "7C4D9D4A-0A57-4E7A-AF7B-4A2D5C3A0D8F",
  "token": "<hex ActivityKit push token>",
  "preferences": {
    "hiddenLimitProviders": ["cursor"],
    "providerIDs": ["codex"],
    "accountKeys": ["<accountKey>"]
  }
}
```

Like the desktop menu bar, each Live Activity surface pairs an appearance with a data source chosen on the device (an automatic condition or a named AI tool, an account, a quota window, remaining or used, a period and a tool scope). The Hub does not resolve those sources; it sends the records they can resolve against. `providerIDs` and `accountKeys` (at most eight each) name the providers and accounts the device layout references explicitly. Alibaba selections use `<accountKey>:<region>` to distinguish plans for one account; older unscoped account keys continue to match across regions. `hiddenLimitProviders` removes providers entirely.

Quota records are ranked "most constrained first": providers whose `status` is `ok` and that are not stale come first, ordered by their lowest canonical window remaining percent; ties and meterless rows fall back to the default catalog order, and unhealthy providers follow in the same order. Selection reserves explicit `accountKeys` first, then up to three ranked records, one record per named provider/recent client, and supplementary accounts (up to three per provider), at most eight records. The emitted records retain the health/ranking order.

The builder measures serialized UTF-8 bytes and caps `content-state` at 3,500 bytes, reserving space for the fixed Activity attributes and APNs envelope. If necessary, explicit accounts and named providers are admitted before supplementary records; optional plan labels are removed globally before any record is omitted. A record that cannot fit is absent, never substituted for an explicitly named account. Both transports also check the complete APNs body against 4,096 bytes. The device applies the same content-state budget to local updates.

Pushes carry a structured, data-only `content-state`. ActivityKit caps the whole push at 4 KB, so null and empty fields are omitted rather than sent as `null`:

- `updatedAt`, `sourceStale` — the usage feed's freshness.
- `usage.today` / `usage.month` — `tokens`, `costUSD` and `outputTPS` (timed output tokens per second, the same rule as the app's average speed).
- `recent` — the most recently used client (latest session `lastUsedAt`) as `client`, with its own `today` / `month` `tokens` and `costUSD` from the period's `clients` / `clientCosts`. Absent when no session has a timestamp.
- `quotas` — the records above, each with `providerID`, `accountKey`, an Alibaba `region` (default `cn`), `planLabel`, `updatedAt`, `stale` and at most three canonical `windows` (`label`, `kind`, `remainingPercent`, `resetsAt`, `windowMinutes`, `creditsAmount`, `creditsCurrency`). `kind` lets a source ask for a specific window; `windowMinutes` gives the window length.
- `agents` — `running` counts active conversation groups using the macOS Notch grouping rules, rather than individual accounting records. Verified T3/Codex continuations and linked subagents share one group; a group is running when any member runs, and optional `waiting` counts groups with waiting members and no running member. Background-review records are excluded; Grok Bot activity retains its own aggregate group. Missing relationship metadata leaves records independent. `clients` contains at most three distinct active client ids, waiting clients first and then running clients, newest groups first. Older Hubs may omit `waiting`; treat it as zero. When session details are omitted from the inline stats, current daily pages can supply the missing sessions. If details remain missing, `agents.incomplete` is true, counts are lower bounds, and `recent` is omitted.

All dates are seconds since the 2001-01-01 Cocoa reference date (`aps` epoch minus 978307200), including `quotas[].updatedAt` and `windows[].resetsAt`. `aps.stale-date` is `content-state.updatedAt` + 15 minutes, or earlier when the source is already flagged stale. Because a session that goes quiet writes nothing, both backends schedule the next push at the earliest transcript inactivity deadline or canonical provider activity-lease expiry (including waiting/idle observations that can fall back to running) (the Worker uses a Durable Object alarm).

A successful registration returns `{ "ok": true, "activityID": "…", "pushEnabled": true }`. `pushEnabled` reports whether the Hub has APNs configuration; it does not confirm delivery. Registering the same activity ID replaces its token and data preferences. Activity IDs must contain 1–128 ASCII letters, digits, underscores or hyphens; tokens must be even-length hexadecimal strings of 32–4096 characters. Malformed registrations return `400`. Node applies the same request-body limit as ingest and returns `413` when exceeded.

Both backends coalesce remote updates independently of SSE connections, send the latest snapshot at dispatch and serialize batches. A push that changes `agents` uses APNs priority 10; other updates use priority 5, which does not count against ActivityKit’s high-priority budget. APNs holds an undelivered update for 15 minutes. Invalid APNs tokens are removed only if that registration has not been replaced. Network failures leave registrations available for the next data update.

## `DELETE /api/live-activities/{activityID}`

Removes a previously registered ActivityKit push token. The iOS app calls this
when the Live Activity is disabled or ended.

## `GET /api/health`

Health check. Does not require authentication.

Node Hubs may report a top-level `deployment` field. `app` identifies an instance started by Token Monitor's Host mode, and `standalone` identifies an instance started by the standalone command. Clients display the generic Node Hub label when the value is missing or unrecognized. The `runtime` and `hubBuild.runtime` values for both deployments are `node-hub`.

Example response:

```json
{
  "ok": true,
  "role": "hub",
  "runtime": "cloudflare-worker",
  "version": 1,
  "hubBuild": {
    "schemaVersion": 1,
    "runtime": "cloudflare-worker",
    "coreRevision": 1,
    "coreBuildId": "sha256:…",
    "runtimeRevision": 1,
    "runtimeBuildId": "sha256:…"
  },
  "deviceCount": 2,
  "secretRequired": true,
  "liveActivityPushEnabled": true,
  "now": "2026-05-18T00:00:00.000Z"
}
```

`version` remains the legacy Hub storage/API value and is not a deployment version. `hubBuild` is the content-derived deployment identity used by Token Monitor to compare the remote Hub with the core bundled by the app. `core*` identifies shared Node/Worker aggregation logic; `runtime*` identifies the Node Hub or Cloudflare Worker adapter. Product-only version bumps do not change either build ID. This is a build marker generated from the registered source closure, not a runtime attestation: a fork that changes source without regenerating its metadata may still report the marker it started from. A health response without `hubBuild` is a legacy Hub and remains otherwise compatible; present but malformed metadata is unrecognized instead of being treated as legacy.

## `GET /api/public/stats`

Cloudflare Worker only. Served without authentication when `PUBLIC_STATS_ENABLED` is `1`, `true`, `yes`, or `on` (case-insensitive, surrounding whitespace ignored); otherwise responds `404`. The response is the shared aggregate with the `devices` list removed and identity-bearing fields stripped: account hashes, labels and plan fields under `limits.providers`, and project identity and session titles under `periods`. Session entries keep their `sessionId` and per-session usage totals. It carries no subscription version, sync-settings revisions, conversation titles or client health. See [the Worker README](../worker/README.md) for deployment settings.

## `POST /api/ingest`

Posts one device usage summary.

- [Request example](#request-example), [validation](#ingest-validation), [device metadata](#device-metadata) and [period boundaries](#period-boundaries)
- [Projects](#projects), [throughput](#throughput), [token components](#token-components) and [capabilities](#client-and-history-capabilities)
- [Client health](#client-health) and [visibility](#client-health-visibility), [partial updates](#limits-only-updates) and [history](#history-fields)
- [Limits](#limits-summary), [account identity](#limits-account-identity), [balances](#balances) and [quota windows](#quota-windows)
- [History replacement](#history-replacement), [response](#ingest-response) and [delta uploads](#post-apiingestdelta)

### Request example

```json
{
  "deviceId": "macbook",
  "hostname": "macbook.local",
  "platform": "darwin-arm64",
  "osName": "macOS",
  "osVersion": "26.0",
  "updatedAt": "2026-05-18T00:00:00.000Z",
  "agentVersion": "0.3.0",
  "agentRuntime": "headless-agent",
  "syncUploadIntervalMs": 1200000,
  "projectsEnabled": true,
  "historyAvailable": true,
  "trackedClients": ["codex"],
  "today": {
    "capabilities": {
      "tokenComponents": true,
      "throughput": true
    },
    "totalTokens": 1234,
    "costUsd": 0.01,
    "cacheReadTokens": 1100,
    "cacheWriteTokens": 0,
    "outputTokens": 34,
    "timedTokens": 1230,
    "timedOutputTokens": 34,
    "timedDurationMs": 4200,
    "clients": {
      "codex": 1234
    },
    "clientCosts": {
      "codex": 0.01
    },
    "clientCacheReads": {
      "codex": 1100
    },
    "clientCacheWrites": {
      "codex": 0
    },
    "clientOutputs": {
      "codex": 34
    },
    "models": {
      "gpt-5": 1234
    },
    "modelCosts": {
      "gpt-5": 0.01
    },
    "modelCacheReads": {
      "gpt-5": 1100
    },
    "modelCacheWrites": {
      "gpt-5": 0
    },
    "modelOutputs": {
      "gpt-5": 34
    },
    "clientModels": {
      "codex": {
        "gpt-5": 1234
      }
    },
    "clientModelCosts": {
      "codex": {
        "gpt-5": 0.01
      }
    },
    "sessions": {
      "codex:rollout-2026-05-30T11-44-50-abc": {
        "client": "codex",
        "sessionId": "rollout-2026-05-30T11-44-50-abc",
        "totalTokens": 1234,
        "costUsd": 0.01,
        "messageCount": 3,
        "inputTokens": 100,
        "outputTokens": 34,
        "cacheReadTokens": 1100,
        "cacheWriteTokens": 0,
        "reasoningTokens": 0,
        "timedOutputTokens": 34,
        "timedDurationMs": 420,
        "startedAt": "2026-05-30T03:44:50.000Z",
        "lastUsedAt": "2026-05-30T04:07:32.679Z",
        "contextTokens": 190867,
        "contextWindow": 950000,
        "turnEnded": false,
        "projectId": "sha256:opaque-project-identifier",
        "projectLabel": "token-monitor",
        "models": {
          "gpt-5": 1234
        },
        "modelCosts": {
          "gpt-5": 0.01
        },
        "providers": {
          "openai": 1234
        }
      }
    }
  },
  "month": {
    "totalTokens": 4567,
    "costUsd": 0.04,
    "clients": {},
    "clientCosts": {}
  },
  "allTime": {
    "totalTokens": 8901,
    "costUsd": 0.08,
    "clients": {},
    "clientCosts": {},
    "projects": {
      "token monitor": {
        "label": "Token Monitor",
        "tokens": 8901,
        "costUsd": 0.08,
        "clients": { "codex": 8901 },
        "models": { "gpt-5.5": 8901 }
      }
    }
  },
  "periodWindows": {
    "timeZone": "Asia/Hong_Kong",
    "today": { "key": "2026-05-18", "endsAt": "2026-05-19T00:00:00.000Z" },
    "month": { "key": "2026-05", "endsAt": "2026-06-01T00:00:00.000Z" }
  },
  "limits": {
    "updatedAt": "2026-05-18T00:00:00.000Z",
    "refreshMs": 300000,
    "providers": [
      {
        "provider": "claude",
        "accountKey": "sha256:...",
        "status": "ok",
        "updatedAt": "2026-05-18T00:00:00.000Z",
        "windows": [
          {
            "kind": "session",
            "usedPercent": 42,
            "remainingPercent": 58,
            "resetsAt": "2026-05-18T05:00:00.000Z"
          },
          {
            "kind": "weekly",
            "usedPercent": 20,
            "remainingPercent": 80,
            "resetsAt": "2026-05-25T00:00:00.000Z"
          }
        ]
      }
    ]
  }
}
```

### Ingest validation

The hub normalizes records before storing them. Node and Cloudflare Hubs accept JSON ingest bodies up to 2 MiB, enforcing the byte limit while reading and before JSON parsing; larger bodies return `413 payload_too_large`. A Worker also returns `413` when its storage key plus the merged device record would exceed the Durable Object storage budget. Custom producers that previously sent larger full uploads to a Worker must reduce their payloads to this limit. Official producers already target a smaller upload budget and retry after `413` within the legacy 1 MiB budget, so a client upgraded before its Hub still recovers.

### Projects

`projects` is a bounded rollup keyed by a canonicalized workspace-folder label. Each entry carries the deterministic display `label`, token/cost totals, and a per-client token breakdown. The optional `models` map adds token totals by normalized model ID, using the same client-normalized IDs as `period.models` (for example, `cursor-auto` for Cursor Auto). Older rollups without it remain valid, and readers leave any project tokens outside the map as unknown model usage. Older Hubs that do not retain this field also show unknown model usage until the Hub is updated. Agents upload `allTime.projects` because synchronized payloads intentionally omit the unbounded `allTime.sessions`; `today.projects` and `month.projects` are normally omitted on upload and rebuilt by the hub from their synchronized sessions. If adding the all-time rollup would exceed the safe ingest budget, the agent drops only that rollup, sets `allTimeProjectsOmitted: true`, and keeps core totals and session data uploadable. If monthly or daily session detail would still exceed the budget, the agent keeps the newest rows that fit, sends the complete project rollup for that period, and sets `sessionDetailsOmitted` to the number of omitted rows per affected period. If that project rollup cannot fit even after all session rows are removed, the agent omits it too and sets `periodProjectsOmitted`; token/cost and client/model totals remain complete while the affected project breakdown is marked incomplete. A normal later upload clears these diagnostics; limits-only updates preserve them. `projectsEnabled: false` tells the hub that project metadata collection is disabled for this device; sync payloads then remove project rollups plus session `projectId` / `projectLabel` fields.

Authenticated stats expose `projectsIncomplete: true` when a device omitted its rollup, disabled project tracking while contributing usage, or could not preserve exact all-time attribution after its tracked-client list changed. Affected device entries expose `allTimeProjectsOmitted`, `allTimeProjectsIncomplete`, or `projectsEnabled: false` as the reason. The public Worker stats endpoint removes the entire `projects` map, including both display labels and canonical keys.

### Throughput

`timedTokens`, `timedOutputTokens` and `timedDurationMs` are optional throughput inputs, summed from Tokscale's per-entry `performance` block. `timedDurationMs` is the sum of positive per-message durations, not a wall-clock span: concurrent sessions contribute their durations separately. `timedTokens` counts all token buckets of those timed messages. These are estimated output rates, not provider-side decoding measurements. Depending on the source, the interval can include queueing, network, first-output waiting or tool execution. Codex request performance timing is separate from its session/activity span.

Tokscale's `performance.timedOutputTokens` and `performance.timedReasoningTokens` contain exact subtotals accumulated before messages are grouped into report rows. Token Monitor folds timed reasoning into its public `timedOutputTokens` only for clients whose reasoning and output buckets are disjoint, following the same rule as `outputTokens`. Thus a row with 100 timed output tokens over one second and another 100 untimed output tokens contributes 200 usage tokens but only 100 timed output tokens, giving 100 tok/s. Explicit zero subtotals are authoritative, including input-only timed messages with untimed output elsewhere in the row.

`tokenCoverage` describes all token buckets and cannot apportion output. Input, cache and output coverage may differ; neither the per-entry ratio nor a ratio rebuilt from period totals determines the timed output subtotal. Older Tokscale binaries that omit the new output subtotal retain the legacy whole-row calculation when a positive duration exists; their mixed-timing readings remain approximate until the binary is upgraded. Older agent wire records are accepted as supplied, since the hub cannot reconstruct individual messages.

`modelThroughput` is an optional map keyed by normalized model name with three raw counters (`timedTokens`, `timedOutputTokens`, `timedDurationMs`). Model timed output follows session normalization: cap it at the known model output (or the period bound when unavailable), and use zero when there is no duration. Each model's timing counters are bounded by the corresponding period counters; malformed entries are skipped without discarding other models. A missing or malformed map means unavailable attribution; an empty object is an exact empty baseline. Merge and anchored deltas preserve unavailable attribution. Under upload pressure, sync drops Month and All Time timing maps first and preserves Today's complete map ahead of session detail. If Today still cannot fit, sync omits the full map so readers can re-establish a baseline. Live model rates use consecutive per-device counter deltas; the first available snapshot establishes a baseline. Both surfaces follow model aliases and share device grouping: show device names using the same resolver as the Devices view and sync settings list (first nonblank `displayName`, `deviceId` or `hostname`, then `device`) when multiple devices contribute to the headline, skip devices without model rows, and omit the heading for a single device. Model-specific ratios within a device need not sum to the headline's duration-weighted ratio.

All three are reported as raw sums rather than a pre-divided rate because a ratio cannot be summed: consumers add each field across devices and periods and divide only at the point of display, which makes a fleet-wide rate duration-weighted. Current producers also set `capabilities.throughput` to `true`. Payloads without these fields are accepted and normalize to `0` with that capability set to `false`, so a later complete snapshot cannot turn the synthetic zeroes into an all-day live-rate delta.

`timedOutputTokens ≤ outputTokens` is a physical bound: a period cannot have timed more output than it produced. The two are equal when all generated output has valid timing. Ingest enforces that bound for records from any agent by capping timed output at the record's output total. The current collector contributes zero timed output for rows without a positive duration. For compatibility, period-level ingest preserves supplied timed counters within the output cap even when duration is zero; agents remain responsible for providing matched throughput counters.

All three counters are additive over append-only messages, keeping them exact under the delta path that carries a `today` rescan into `month` and `allTime`. With the new Tokscale subtotals, a session that starts or stops reporting durations partway through remains consistent between deltas and full rescans: later untimed output changes usage but never retroactively changes the timed numerator. Updating the binary invalidates collector scan anchors and forces full scans before new accounting is propagated.

### Token components

Each native period may include `capabilities.tokenComponents`. Current producers set it to `true` when cache read/write and output were derived from individual Tokscale rows, and to `false` when any part of the period has only aggregate provenance. Partial periods retain their known components and carry the unsupported remainder in `unclassifiedTokens`, `clientUnclassifiedTokens`, and `modelUnclassifiedTokens`; consumers display that remainder as `Unclassified` instead of silently treating it as cache miss. When an aggregate remainder has no Tool or Model identity, consumers expose a synthetic `Unclassified` attribution row so the visible breakdown still adds up to the period total. Session archives preserve aggregate and Tool components, but a session spanning multiple models leaves its Model components unclassified rather than guessing a proportional split. A missing marker remains accepted for older DAY / MONTH / TOTAL payloads, but fixed-range live-day derivation requires explicit `true` or explicit unclassified fields. Device aggregation and retained client/session restoration preserve these fields and propagate incomplete provenance fail closed.

Daily History aggregation preserves explicit `unclassifiedTokens: 0` on both Tool and Model entries. Zero proves that the remaining input tokens are classified; omitting it would make fixed-range consumers treat an otherwise complete entry as unknown, including after repeated aggregation.

### Client and history capabilities

`trackedClients` is optional but recommended for agents and widgets. When it is present, the hub preserves previous usage for clients outside the list if the snapshot omits their usage. It keeps `allTime` and checks `today` and `month` independently. When both snapshots supply a period window, the end instants must match and valid local calendar keys must agree. If either window is missing, the hub compares the UTC day or month of the usage timestamps. A known deadline always prevents carrying usage past that boundary. Delayed uploads use the snapshot timestamps, regardless of when the hub receives them.

`historyAvailable` is an explicit boolean capability for retained History. Current producers send it on every usage snapshot: `true` means History collection is enabled, while `false` means disabled. Fixed-range readers require both `historyAvailable: true` and a retained `history` object; a missing capability (including records passed through an older Hub) is unavailable rather than an inferred zero. The `history` field itself remains interval-gated: omission means "no History update this tick", explicit `null` means unavailable, and an object replaces the retained History.

Current History daily rows may also carry `cacheReadTokens`, `cacheWriteTokens`, `outputTokens`, `unclassifiedTokens`, and the same fields inside each `perClient` / `perModel` entry. `tokenComponentsAvailable: true` means the entire row has exact component provenance. Missing provenance does not change the exact total tokens, cost, Tool, or Model attribution: fixed ranges retain every known cache/output component and place only the unsupported remainder in `unclassifiedTokens` instead of treating it as zero or cache miss. The local daily archive keeps component provenance permanently, while sync payloads keep detailed components only for the latest 30 days because WEEK / 7D / 30D never need older detail and `/api/ingest` has a 2 MiB ceiling. If a device payload is still over its budget after the compact calendar and older timing maps are dropped, serialization omits the oldest Month session rows before these component fields, and drops the fields only when that cannot make enough room while keeping the Month project rollup. Today's sessions are reduced last. The reduced retry after `413` always drops them.

### Device metadata

Current agents and widgets include `osName` and, when known, `osVersion` so device details can show a user-facing operating-system release. macOS uses the product version from Electron or `sw_vers`; Windows uses the product family and display version from the registry; Linux uses the distribution name and version from `os-release`. Detection failures fall back to an explicitly labelled Windows build or Linux kernel release. The hub continues to accept older payloads without these fields.

`deviceKind` is an optional hardware icon hint: `computer`, `desktop`, `laptop`, `mini`, `workstation`, `server`, `cloud`, or `linux`. Collectors detect supported hardware locally; WSL uses `linux`, and native Linux uses it when the hardware type is unavailable. Other unknown or inaccessible hardware uses the internal `computer` hint, displayed as a desktop default rather than a detected type. Hubs accept older records without the hint and retain the last reported kind for the same Device ID; an explicit `computer` resets it to generic. Unrecognized values normalize to `computer`. Desktop icon overrides are display preferences scoped to the current connection and Device ID; they do not alter uploaded records.

`syncUploadIntervalMs` is optional. A remote-hub widget includes `0` for live uploads or the selected fixed interval in milliseconds (`600000`, `1200000`, or `1800000`). The hub uses a positive interval to keep the device and its limits fresh for at least twice the upload interval; omitted or `0` values retain the configured `staleAfterMs` behavior. Local collection and embedded-host ingest remain live.

### Period boundaries

`periodWindows` is optional. Agents and widgets stamp each snapshot with the UTC instant its `today`/`month` windows end, computed in the device's own local time (`endsAt` = next local midnight / next local month start; `key` is the device-local day/month for reference). New producers also include their IANA `timeZone`, which lets retained daily History keep using that device's calendar after it goes offline. The hub uses `endsAt` to expire a device's `today`/`month` from the native aggregate once `now >= endsAt`, so an offline device does not keep contributing a stale day/month snapshot (`allTime` never expires). Payloads without `periodWindows` fall back to a UTC day/month comparison against `updatedAt`; fixed History ranges fail closed after an unzoned producer window expires.

### Client health

`clientHealth` is optional per-client diagnostics: why a tracked tool shows the number it shows. It sits alongside the older `clientStatus` map (`active` / `waiting` / `missing` per client), which agents continue to send unchanged.

```json
{
  "clientHealth": {
    "version": 1,
    "observedAt": "2026-08-04T09:15:00.000Z",
    "clients": {
      "claude": {
        "source": { "state": "detected", "detectedCount": 1, "checkedCount": 2 },
        "collection": { "state": "direct" },
        "data": { "liveTokens": 481230, "lastActivityDay": "2026-08-04" },
        "overall": "healthy"
      },
      "antigravity": {
        "source": {
          "state": "detected",
          "detectedCount": 2,
          "checkedCount": 4,
          "checks": [
            { "id": "tokscale-antigravity-cache", "exists": true },
            { "id": "antigravity-ide-source", "exists": true },
            { "id": "antigravity-cli-data", "exists": false },
            { "id": "antigravity-extension-data", "exists": false }
          ]
        },
        "collection": {
          "state": "failed",
          "syncFailureStage": "timeout",
          "syncDetailCode": "network-timeout",
          "lastAttemptAt": "2026-08-04T09:12:00.000Z",
          "lastSuccessAt": "2026-08-04T08:40:00.000Z"
        },
        "data": { "liveTokens": 0, "lastActivityDay": "2026-08-03" },
        "diagnostics": [{ "code": "sync-timeout" }],
        "overall": "attention"
      }
    }
  }
}
```

Every tracked client sends the same fixed core — `source.state`, `source.detectedCount`, `source.checkedCount`, `collection.state`, `data.liveTokens`, and `overall` — because the hub recomputes `overall` from those inputs rather than storing what the producer claimed. Detail beyond the core is sparse: `source.checks` and `diagnostics` are sent only for a client that is not `healthy`, and a client with nothing to report sends neither.

`overall` is `healthy` (usage was observed), `waiting` (sources present, nothing counted yet), `attention` (something we do on the user's behalf is failing), `unavailable` (no source found at all), or `unknown`. `source.state` is `detected`, `missing`, or `unknown`, and is **derived from the counts** on ingest rather than read from the payload, so a state that contradicts them cannot be stored; `detectedCount` is clamped to `checkedCount` first, and a client with nothing probed is `unknown` rather than `missing`. `collection.state` is `direct` for the clients whose files are parsed in place — the common case, with no fetch step to succeed or fail — and `idle` / `pending` / `ok` / `failed` for the self-synced clients (Cursor, Antigravity) whose usage is refreshed by a subprocess. A value the reader does not recognize becomes `unknown`, never `direct`: `direct` is the positive claim that there is no fetch step to fail, so collapsing a future state onto it would report a broken client as working.

A client installed only inside a running WSL distro has no host directory, and its usage is merged into the same periods before either derivation runs. Its WSL marker is therefore a source that exists, reported as the `wsl-home` check — without it the same snapshot would count the client's tokens and call its source missing.

`source.checks[].id` is a stable identifier for a *kind* of source root, never a filesystem path: one id can stand for several platform variants (a VS Code workspace-storage root has one per platform), and an absolute path contains the user's home directory. Ids outside the recognized set are dropped on ingest. A failed self-sync likewise reports a stable code in `diagnostics` (`sync-failed`, `sync-timeout`, `sync-spawn-failed`, `sync-exit-error`) and never the subprocess's stderr. The other diagnostic codes are `source-missing`, `no-usage-observed`, and `wsl-detected-no-data`; the last one states that a WSL marker was found and the scan returned nothing, which can equally mean the tool is installed in that distro and unused.

For a failed self-sync, `collection.syncFailureStage` is an optional bounded stage: `spawn`, `timeout`, `process-exit`, or `unknown`. `collection.syncDetailCode` is a conservative classification of the failure: `language-server-not-found`, `rpc-failed`, `permission-denied`, `cache-write-failed`, `invalid-response`, `network-timeout`, `network-failed`, `authentication-failed`, or `unknown`. A non-negative `collection.syncExitCode` is included only when the subprocess reported a numeric exit code. These fields add process-level evidence without exposing stderr, paths, or provider output; an exit code is not interpreted as a universal root cause.

`diagnostics` entries are objects carrying a `code`, not bare strings, even though `code` is the only field today: the extension point belongs inside the entry, matching how LSP, ESLint, SARIF, and RFC 9457 all shape a diagnostic. Adding a field to the object stays backward compatible; turning `string[]` into `object[]` would not. Severity is deliberately **not** on the wire — the same code means different things on different clients, so it is a renderer decision rather than something a collector can know. Observation time is likewise recorded once, as `clientHealth.observedAt`, rather than per diagnostic: every entry comes from the same scan. It is its own field because a limits-only ingest carries health forward while the record's `updatedAt` moves on, so `updatedAt` cannot be read as the time the diagnosis was made.

There is deliberately no code for "some roots found, others absent". A client's roots are alternatives rather than dependencies — Antigravity's IDE cache, native sources, and CLI data are three ways to have it installed — so a partial set is what a normal install looks like. `source.checks` reports which ones were found as neutral evidence; only finding nothing at all is `source-missing`.

A diagnostic the rest of the entry does not support is dropped on ingest rather than stored: `sync-*` requires a failed collection, `source-missing` a missing source, and `no-usage-observed` a *detected* source with nothing counted — "we can read this client and found nothing" is a different statement from "there is nothing to read". `source.checks` is held to the same standard: it is evidence for `detectedCount`/`checkedCount`, so an array whose length or found-count disagrees with them is dropped whole rather than allowed to overwrite the core. The hub stores a record that is internally consistent, not one that merely passes per-field range checks.

`data.liveTokens` is the collector's per-client all-time usage **as scanned**, before any archive restoration runs. It is a lower bound on the device record's `allTime.clients[<id>]`, not a copy of it. Two separate restorations run afterwards, in the widget and the agent rather than in the collector: untracked-client usage, which by definition never touches a client that has a health entry, and session usage preserved after its source files were deleted, which applies to **any** client including tracked ones. So a tracked client can legitimately report `liveTokens: 0` in a record whose `allTime` counts its tokens.

The difference between the two is therefore not a way to derive archived contribution — it mixes two archives with different rules, and consumers must not treat it as one. ClientHealth v1 deliberately describes neither archived usage nor presentation-layer data origins; attributing them belongs where the composition actually happens.

`data.lastActivityDay` is the most recent day the collector holds usage for this client, taken from the daily history buckets. It is deliberately not "last used": tokscale exposes no per-turn timestamps, and the field is omitted entirely when history is unavailable.

Every value is a closed enum and every list is capped — including the client ids themselves, which are bounded in both count and length. A hub that does not recognize a value downgrades it to `unknown` rather than storing it, so an older hub in front of a newer agent degrades instead of passing unvalidated data to renderers. `clients` must be a plain object: an array, or a prototype-sensitive key such as `__proto__`, is refused rather than stored under an invented client id.

### Limits-only updates

When a device already has usage, an ingest with `limitsOnly: true` keeps those counters, their original `updatedAt` and their original `periodWindows`. If the usage had no windows, UTC expiry still applies even when the refresh supplies windows. Omitting `trackedClients` keeps the previous list so a later usage update can restore paged sessions for a newly untracked client. An explicit list, including an empty list, replaces it.

A limits-only ingest also retains `clientHealth`, `clientStatus` and `wslStatus` when omitted. A full update that omits these fields or `trackedClients` clears them.

### Client health visibility

`clientHealth` rides on the device record and is returned by the authenticated `GET /api/stats` inside `devices[]`. It is **never** aggregated across devices and never appears on `GET /api/public/stats`, which drops `devices` wholesale — a cross-device rollup is the one shape that would place these diagnostics on the unauthenticated surface.

### Limits summary

`limits.multiAccountProviders` is an optional list of known limits-provider ids for which the device has more than one configured account. Normalization removes unknown ids and duplicates and uses catalog order; empty lists are omitted. When any device lists a provider, aggregation keeps its keyed accounts separate, including stale or unavailable accounts; a keyless row is dropped when its own lane has a configured account. This signal is retained on authenticated device sync (including iCloud), omitted from aggregate limits and public stats, and is produced by the local limits runtime for enabled providers with more than one configured account (the default credential, including its environment fallback, plus enabled extra slots). Paused/deleted slots do not count; the signal disappears when fewer than two remain. Devices that omit it and older Hubs that drop it retain the existing collapse behavior.

`limits` is optional. Agents and widgets include it when AI Tool Limits detection is enabled. Raw OAuth credentials, access tokens, refresh tokens, and provider response bodies must never be sent.

### History fields

`history` is optional and rides along on interval-gated history collection ticks. Its `daily` tier keeps the rolling 370-day window with per-client and per-model breakdowns, while `monthly` and `summary` retain lifetime rollups. Current clients also send `dailyTotals`, a compact all-time array of `{ date, tokens, cost, activeTimeMs }` rows without client/model identity. The hub unions these rows by date across devices so overlapping device activity counts as one active day and `/api/history` can support historical year heatmaps without expanding the detailed `daily` tier.

`history.summary.activeDaysComplete` is `true` only when the active-day count was derived from complete `dailyTotals`. A mixed-version hub fails closed: if any usage-contributing stored device lacks complete daily totals, the aggregate omits `dailyTotals`, marks `activeDaysComplete: false`, and computes `activeDays` from the rolling `daily` window instead of presenting a partial lifetime count. If the payload exceeds the ingest budget, the client first omits the additive compact calendar before reducing existing detail, sets `history.dailyTotalsOmitted` to the number of omitted rows, and also marks the count incomplete. History returned after a graph scan or archive I/O failure also marks the active-day count incomplete until a successful refresh. If History is disabled and an upload omits `history`, retained rows are marked incomplete; re-enabling alone does not restore completeness before a new complete History update. Explicit `history: null` still clears retained History, including disabled-collector uploads. Older hubs and clients safely ignore these optional fields. Normalized device records may carry `allTimeTokensUnavailable: true` when a producer omitted the lifetime token counter or supplied a non-numeric value. The flag preserves unknown usage across storage and limits-only updates so a synthesized zero cannot establish History completeness; a full update with a valid counter clears it. A legacy stored zero cannot prove empty usage if retained Today or Month counters show positive usage.

### Limits account identity

`limits.providers[].provider` is a registered id from `LIMIT_PROVIDER_CATALOG` in `src/shared/limits/providers.js`; the same catalog validates Node Hub and generated Worker records.
`limits.providers[].accountKey` is a stable hashed account identifier (`sha256:…`) used to dedupe the same account across devices. For Notion AI readings, the identity combines the verified user ID and explicitly selected workspace ID: sessions for that pair dedupe across devices, while different users or workspaces remain separate. No Notion cookie, raw workspace/user ID, or workspace name enters the record. OpenCode may additionally carry `webAccountKey`, a private canonical Web identity kept separately from the device-local DB-path identity, plus `accountKeyAliases`, a bounded list of private hashed legacy identities used to merge `go:` / `zen:` records from older devices with the canonical `workspace:` identity during rolling upgrades. `accountEmail` is the account email when available, and `accountName` is a sanitized display/profile name. Codex may additionally send `workspaceKind: "personal"` when the workspace has no provider-supplied name, allowing account-management UI to localize the Personal label without persisting translated text. `accountLabel` is the legacy provider-defined short label retained for mixed-version compatibility: older OpenCode renderers use it as the profile name, while existing providers may use it for the plan. `planLabel` is the explicit plan label (for example `Plus`, `Go`, or `Zen`) when identity and plan must be carried separately; readers fall back to `accountLabel` for payloads produced before `planLabel` existed. Third-party rows additionally carry a bounded `adapterId` (`newapi-account`, `newapi-token`, `sub2api`, or `custom`) so every authenticated renderer can retain that adapter's label, icon, and colour after Hub synchronization. These fields MAY be sent to the authenticated hub so devices can identify each account and its plan. The hub ingest is protected by the shared `secret`; the **public** stats endpoints (`publicLimits`) strip `accountKey`, `relatedAccountKey`, `webAccountKey`, `accountKeyAliases`, `accountEmail`, `accountName`, `accountLabel`, `planLabel`, `workspaceKind`, `usageSummary`, the third-party `balance.quotaGroup`, and `balance.tranches` so neither account identity, plan labels, detailed usage/cost data, custom group labels, nor per-grant credit detail are exposed publicly.
`limits.providers[].accountKeyPortable` is an optional Qoder flag set to `true` when the hash identifies a user on the selected Global or CN site. Hub aggregation keeps distinct Qoder account hashes separate, including cookie-only and older readings. The shared provisional slot key is scoped to the reporting device. A successful portable reading can replace a same-site cookie-only reading of comparable freshness when its alias matches that reading and identifies a single account. Custom names are display metadata. Public stats strip the flag.
`limits.providers[].relatedAccountKey` is an optional MiniMax peer account hash (`sha256:…`), linking Code and API readings after same-account confirmation. Only an `api` row carries it, pointing at its Code peer; Code rows do not store a reverse pointer. It groups product lanes for authenticated display only; it does not replace `accountKey`, alias identities, combine quotas or merge billing. Public stats strip it.
`limits.providers[].source` is one of `oauth`, `cli`, `web`, `rpc`, `local`, or `api`; `local` means the value was read from an on-disk store or app-owned local capability such as OpenCode Go usage from `opencode.db` or WorkBuddy's local app session, `web` means a browser/session cookie backed web endpoint (Cursor, OpenCode web accounts, Qoder, Command Code, MiMo, Kimi membership, Ollama cookie mode), and `api` means a provider HTTP API authenticated by an API key, access token, or AK/SK credentials (Factory, OpenRouter, DeepSeek, Minimax, Copilot, GLM/Z.ai, Volcengine, Kimi Code, WorkBuddy headless collection, Ollama API-key mode, and third-party adapters). WorkBuddy local-app monitoring follows the provider selection, runs in the Electron main process on macOS and Windows, and never places raw credentials or provider response bodies on the wire.
A provider's raw fetch output may also carry a control row — `{ provider, accountKey, removed: true }`, with no reading on it — announcing an identity the device discovered locally and can no longer see. The limits runtime consumes it to delete that identity instead of retaining it as a transient miss; one-shot collection drops it. Both strip it before normalization, so it never appears in a device record, a synced payload, or the public stats.
`limits.providers[].actionRequired` is an optional bounded action hint. `accountVerification` means the provider explicitly requires an interactive account-verification step; current Antigravity renderers direct the user to complete that step in Antigravity and then refresh. `appSessionEncrypted` means the provider's local app owns a credential it sealed with a key Token Monitor does not hold, so signing in again cannot change the outcome; WorkBuddy renderers label that row instead of prompting for a sign-in. The hint never includes the provider-supplied verification URL, raw credential material, or raw response body.

### Balances

`limits.providers[].balanceUsd` is an optional prepaid credit balance in USD (OpenCode Zen); `null` when the provider has no balance concept or none could be read. A genuine `0` (no remaining credit) is distinct from `null`. OpenCode also reports that balance as a `credits` window with `showMeter: false`, so readers that only know `windows` can render it; `balanceUsd` remains for readers that predate the window, and the two always carry the same amount.
`limits.providers[].balance` is an optional native-currency balance block. DeepSeek uses `{ amount, currency, todaySpend, monthSpend, allTimeSpend, trackingSince, monthSinceTracking }`: `amount` is the spendable balance in the account's own currency (e.g. `CNY`/`USD`); the spend fields are derived from locally observed paid-balance drawdown, `allTimeSpend` keeps accumulating after old daily buckets are pruned, `trackingSince` records when that local observation began, and `monthSinceTracking` is `true` until a full month of history has accrued. An optional stored console token can add the console-reported current-month `searchSpend` and `fetchSpend` tool fees when positive; these display-only fields are never added to local spend totals or the ledger, and the public surface strips them with `quotaGroup`/`tranches`. Z.ai uses the same field set with a different derivation: the finance report gives a provider-reported cumulative `totalSpendAmount`, and the today/week/month deltas are tracked locally as positive deltas of that total — a drop (refund, reset) moves the baseline without recording negative spend, so `allTimeSpend` here means accumulated spend since tracking began, not the provider's lifetime figure. WorkBuddy uses `{ amount, currency: "CREDITS" }`: `amount` is the current provider Credits balance from the billing snapshot; WorkBuddy does not expose official Today/Week/Month/All-time usage history because its billing API does not provide those period totals. OpenRouter uses USD: `/key` supplies `todaySpend`, `weekSpend`, `monthSpend`, and the provider-reported lifetime `allTimeSpend`; when OpenRouter authorizes `/credits` (officially documented for Management keys), `amount` and the corresponding real Credits meter are also included. Other OpenRouter keys can still report their own spend and configured key limit without inventing an account balance. MiMo may additionally send `giftBalance`, `cashBalance`, Token Plan usage fields, and `planStatus` (`active`, `expired`, or `null` when no plan applies); its `monthSpend` and `allTimeSpend` are the console's own reported cost figures, while `todaySpend` and `weekSpend` are tracked locally as positive deltas of that cumulative total — the derivation Z.ai uses, and the only way a row can state those two periods at all, because the API has no daily rollup. Because the month is the console's figure rather than a local sum, MiMo sends no `monthSinceTracking`; `trackingSince` marks when the local observation began. The wallet's meter is derived at display time as `balance / (balance + monthSpend)` — the same display-only rule as the DeepSeek and New API top-up balances, never a wire value. An expired MiMo Token Plan has no quota window even when its prepaid balance remains available. Claude uses `{ amount, currency, expiresAt, tranches }` for its prepaid usage-credit pool; it is read from claude.ai and is therefore present only for web-session accounts, never on the OAuth path. It is reported whether or not the account currently has usage credits switched on, but an account that has never funded the pool sends no balance at all rather than a zero one. `balance.tranches` is an optional array of `{ amount, currency, expiresAt }` credit grants — purchased and promotional merged, soonest expiry first, grants without an expiry last — omitted entirely when the provider has none. Claude's `credits` window is reported with `showMeter: false`: the balance is a sum of independently expiring grants with no quota denominator, so no meter percentage may be derived for it. The **public** stats endpoints strip `balance.tranches` along with `balance.quotaGroup`, so per-grant amounts and expiry dates never leave the authenticated surface. `usageSummary` is an optional normalized period-detail block containing request/token counts, standard and actual cost, and average response duration when a provider exposes them. `null` when not applicable.

`thirdparty` is an explicit adapter registry rather than a universal balance endpoint. Its New API-compatible account preset calls `/api/user/self` with an access token and adds `New-Api-User` only when a User ID is configured. New API `v1.0.0-rc.41` and later ignore that header during authentication; older New API versions still require it. `amount` is the whole account's remaining quota, `allTimeSpend` is the provider-reported used quota, `requestCount` is the non-negative lifetime request count when returned, and `quotaGroup` is the bounded account group label. The New API API-key preset calls `/api/usage/token/` with a regular API key and reports only that key's independently configured quota; `expiresAt` is included when the endpoint supplies a positive expiry timestamp. New API quota points are normalized to USD using the instance's `quota_per_unit`, and unlimited quota keeps `amount: null` instead of inventing a zero balance. The Sub2API-compatible account preset calls `/api/v1/auth/me` on the dashboard Base URL with the browser dashboard's `auth_token` as a Bearer access token. A current access token is required when saving a profile; the optional refresh token is only a renewal credential for an account that already passed its save probe. Its `balance` is already denominated in USD, so no quota conversion applies, and a non-zero business `code` returned with HTTP 200 fails closed. The preset also fetches rolling-month usage stats (`/api/v1/usage/stats?period=month`) for `monthSpend` and `/api/v1/usage/dashboard/stats` for the dashboard's cumulative `allTimeSpend`; the monthly response additionally supplies `usageSummary` requests, input/output/cache tokens, standard and actual cost, and average response duration. Both usage requests are optional enrichment, so an older deployment without either endpoint still reports the balance, and the limits meter is derived by the renderer as `balance / (balance + monthSpend)` — the same display-only rule as DeepSeek top-up balances, never written to the wire. The stable account key is derived from the normalized Base URL and `/auth/me` user ID; its canonical hash is persisted as non-secret local profile metadata so profile renames, credential rotations, transient failures, and different profile names on another device do not split one account. Dashboard access tokens are short-lived, so a profile may optionally store the rotating single-use `refresh_token`. An unauthorized balance request triggers one `POST /api/v1/auth/refresh`; both tokens in the rotated pair are required, and the pair must be accepted by the persistence callback before the balance request is retried, while an incomplete response, missing callback, or failed compare-and-swap fails closed. Because Token Monitor and the browser initially share the copied refresh token, users should prefer a dedicated dashboard session; the source browser session may need to sign in again after the first rotation. The declarative Custom preset performs one GET request on the configured Base URL, authenticates with either `Authorization: Bearer` or `x-api-key`, and maps a required remaining-balance JSON path plus optional used and total paths. Its fixed currency and divisor are local configuration; missing or non-numeric mapped values fail closed, and it never guesses a provider's billing endpoint from OpenAI or Anthropic inference compatibility. Third-party presets do not synthesize periods beyond those explicitly supplied by their selected adapter.

DeepSeek uses `source: "api"` and has no rate-limit windows; its `windows` array carries only the balance as a `credits` window. Factory reports Standard 5-hour/weekly/monthly token-rate windows and optional Core windows when the current billing API supplies them; legacy billing accounts instead report Standard/Premium billing windows. Its optional extra-usage balance is USD. OpenRouter, GLM/Z.ai, Volcengine, Qoder, Command Code, WorkBuddy, Kimi, Ollama, and third-party adapters report quota/credit windows through the same `windows` array. Command Code reports its 5-hour and weekly rolling limits as ordinary percentage windows, and ships its monthly grant (plus any rollover top-up) as `credits` windows in USD. WorkBuddy reports its provider Credits balance as a `credits` window with `currency: "CREDITS"`, preserving the existing mixed-version wire contract instead of adding a provider-specific schema marker. Third-party profile Base URLs, endpoint paths, response mappings, user IDs, and raw credentials remain local and are never added to this wire shape; only the bounded non-secret `adapterId` is synchronized for presentation.
`windows[].productId` optionally names the provider-local entitlement (for example OpenCode `go` or `zen`), independently of read source, account identity, region and window period. It is a trimmed lowercase ASCII identifier, 1–64 characters, starting with a letter and otherwise containing letters, digits or hyphens. Invalid values are omitted; legacy windows without it remain valid and are not assigned a guessed product. It contains no credentials or filesystem paths, survives authenticated and public limits projections, and does not change account keys, aliases or quota-history keys.

### Quota windows

`windows[].kind` is `session`, `daily`, `weekly`, or `billing`. `windows[].source` is optionally `web` or `local` when one provider row combines components from different origins; OpenCode uses it so a device can hide its own opt-in local DB estimate without hiding Web quota or another device's estimate. Readers must treat the field as component provenance rather than replacing `limits.providers[].source`, and older windows may omit it. Codex windows may carry the backend metered-feature identity as `windows[].limitId`; its separately metered buckets also carry `windows[].additional: true`, so compact readers can exclude them without treating the display-only `label` as an identity signal. Z.ai Start/Weekend windows carry `windows[].limitId`: a plan id for individual buckets, a deterministic `zcode-model:` identity for a model aggregate, or a `zcode-bucket:` fallback when the plan id is absent. This distinguishes them from MCP, which has no `limitId`. Aggregation adds complete token pools with the same returned model name and computes percentages from summed units; optional `meter` and `unit_type` metadata do not split a model pool. A mixed pool keeps the earliest component boundary as `resetsAt`, so scheduling and burn-rate re-baselining behave as for any other window. `windows[].boundaryKind` optionally types that timestamp as `reset`, `expiry`, or `mixed`; omitted means the legacy reset presentation. The type changes wording only, not scheduling: `expiry` renders `Expires`, while `mixed` reports a simultaneous reset and expiry without pretending either lifecycle is the other. These live HTTPS windows omit component `source: local`; local credential discovery does not imply local quota data. `windows[].metric` is an optional stable machine-readable role; `credits` identifies a provider's balance/credits meter and `spend` a money-already-consumed meter, both independently of the display label. A `credits` window's headline value is an absolute `remaining` amount in its reported `currency` (money or points such as `CREDITS`), rather than a percentage; balance providers with no fixed quota denominator report no `usedPercent`/`remainingPercent` at all, and any meter percentage for them is derived by the renderer and deliberately kept off the wire. `windows[].currency` is an optional currency code (uppercase, at most 8 characters) that applies to the window's absolute `used`/`limit`/`remaining` amounts, so a balance renders in its own currency without conversion. Normalization restores a `credits` window from a provider's `balance.amount` when the record carries a balance but no such window, so records posted by devices older than this field keep rendering; only the amount is restored, never a percentage. A collector that reports a balance and does not want that synthesized meter must emit its own `credits` window with `showMeter: false`, as Claude does. Claude may additionally report a `billing` window with `metric: "spend"` labelled `Usage credits`, carrying `used` and — only when the account has set a monthly spend limit — `limit` and a derived `usedPercent`. Without such a limit it reports `used` alone with `showMeter: false`; the upstream `spend.percent` field reports `0` rather than `null` in that state and is deliberately not forwarded. `windows[].detail` is an optional bounded display-only description for a window, such as the Kimi-vs-Code composition of the single shared monthly membership meter; it must not contain credentials or raw provider response data.

### History replacement

An omitted `history` preserves the stored History, an explicit `null` clears it, and an object replaces the complete History rather than merging date buckets. Producers may omit acknowledged unchanged History, but must periodically resend it to recover a cleared or rebuilt Hub. Live Today remains available through the period snapshot between History updates.

### Ingest response

The legacy success response contains `{ ok, deviceId, stats }`. A producer that does not consume that duplicate stats snapshot may send `x-token-monitor-response: minimal`; a supporting hub then returns only `{ ok, deviceId }`. Older hubs ignore the request header and keep returning the legacy response, so producers must accept both shapes. Stats and ingest JSON responses of at least 1 KiB use gzip when the request's `Accept-Encoding` allows it.


## `POST /api/ingest/delta`

Producers opt in by sending `x-token-monitor-upload: 1` on a normal full ingest. A supporting Hub adds `"upload": {"version": 1, "revision": "<opaque token>"}` to the successful response, including minimal responses. An older Hub ignores the header and omits `upload`; keep using the legacy ingest contract in that case. Negotiation is independent of SSE stream versions.

The next upload may send this authenticated JSON envelope to `/api/ingest/delta`:

```json
{"deviceId":"desktop","baseRevision":"<last acknowledged token>","patch":[{"op":"replace","path":"/today/totalTokens","value":123}]}
```

The patch uses RFC 6902 `add`, `remove` and `replace` with RFC 6901 paths against the last accepted **wire payload**, not `/api/devices`, normalized storage, renderer overlays or an SSE snapshot. The reconstructed device identity must match `deviceId`. Zeroes, nulls, removals and historical corrections retain full-ingest semantics. Both adapters apply the normal normalization and title-policy checks after reconstruction, and advance the opaque revision only after successful ingestion. A malformed patch returns `400` without changing the device or baseline. Request and reconstructed payloads are limited to 2 MiB; oversized deltas return `413`.

Baselines are private and bounded in memory, not durable history. Restart, eviction, a legacy/full writer or device deletion invalidates the previous token; title-policy changes discard the affected baseline, including retained text. A missing or stale token returns `409 {"error":"upload_baseline_mismatch"}` without applying anything. Send one current complete ingest to recover. Do not blindly replay a patch after an ambiguous/lost acknowledgement. Clients choose a full ingest whenever the patch envelope would be no smaller, and retain the existing reduced full-ingest retry after `413`. A downgraded Hub returning `404`/`405` also recovers through full ingest.

## `GET /api/fixed-ranges` and `PUT /api/fixed-ranges`

The authenticated Node Hub and Worker acknowledge `X-Token-Monitor-Fixed-Ranges: 1` with `fixedRanges: 1` in a successful ingest response. Fixed ranges are optional. Producers keep using ordinary ingest regardless of range support. Authenticated stats include `fixedRangeRevisions`, an object keyed by device ID, for published ranges matching the device's accepted usage snapshot.

Use `?deviceId=<id>` for all requests. A PUT includes `observedAt` matching the device's accepted `updatedAt`, an opaque `revision`, a zero-based `page` and its `rows`. Page zero also includes `ranges` and `totalPages`. Each range entry includes inclusive calendar dates `start` and `end`, exact `totals`, counts `sessions` and `projects`, and the range's `firstPage` and `pageCount`. Rows are tuples of range name, `sessions` or `projects`, accounting key and normalized detail. Each page has a 512 KiB row budget, with at most 32 pages in a publication. A publication without detail rows sends its index in page zero with empty rows.

The Hub makes an immutable revision readable after it accepts the complete publication. An identical full-page replay succeeds. A committed delta page no longer has its previous base and returns 409 on replay. A conflicting replay or a replay of a superseded revision returns 409. Each usage observation accepts at most 32 replacement revisions. Sync producers use Monday as the first day of Week in their own time zone. GET without `page` returns the index. Request the desired slice with `page=<number>&revision=<revision>` and verify the selected dates. A missing publication or page returns 404. A changed revision or mismatched observation returns 409. Changing the device’s Projects setting invalidates staged and published ranges and requires a new publication. Titles follow the same opt-in and consent generation as ordinary ingest. Conversation content stays on the originating device.

A supporting Hub also acknowledges `fixedRangeDelta: 1` in the ingest response and returns `fixedRangeRevision` with the current readable revision or `null`. A producer may send a page-sized difference from the last confirmed fixed-range revision. Use `delta: {baseRevision, basePage, upsert, remove}` in place of `rows`. `upsert` carries complete changed row tuples. `remove` carries the JSON-encoded three-element row identities (range, kind, accounting key). The Hub applies the difference to that device's published base page, validates the reconstructed page against the same limits and current sharing settings, and publishes only after all resulting pages pass validation. Producers use full pages for the first publish, for pages where the difference is larger, or for a new full publication when the baseline is rejected. Hubs without this acknowledgement continue to receive full pages.

Hubs that acknowledge `fixedRangeBatch: 1` also accept `{ "pages": [...] }` for consecutive pages of one publication, with the same observation and title consent generation. Each request has the usual 2 MiB JSON limit including the envelope. The producer batches difference uploads within that limit and sends any remaining pages in order. The Hub validates every page in a request before publishing the completed revision. A producer uses individual page requests on a Hub without batching support.

Hubs that acknowledge `fixedRangeIndexDelta: 1` also accept `indexDelta: {baseRevision, patch}` instead of `ranges` on page zero. The patch uses the same JSON Patch operations as ordinary ingest against the published ranges index. The reconstructed index must pass the full index validator. A producer sends the full index when the patch is larger or the base is rejected.

Hub ingest can also acknowledge `dailySessionRanges: 1`. A capable producer can publish one date-keyed index for 31 consecutive device-local dates ending on the accepted usage date. Each date is a separate slice in the same bounded revision. A capable reader sends `daily=1` on index and page GETs and combines the dates covered by its requested range. GETs without the query flag receive the four original fixed ranges projected from the stored dates. The Hub publishes the date index only after all pages pass validation. Once a matching daily revision is published, a producer can send an upload delta to `POST /api/ingest/compact` to restore any History calendar dropped to fit the initial ingest. The Hub keeps the accepted inline Today and Month rows for existing readers, including their omission flags, and leaves the normal upload baseline intact. A missing or mismatched daily revision returns 409 and preserves the inline fallback.

When a producer supplies a complete activity calendar, `history.dailyTotalsRevision` may identify the full `dailyTotals` array by its SHA-256 fingerprint. An upload that omits the array to fit the budget can carry the same revision and the omitted row count. The Hub retains a previously accepted complete calendar only when both match. Its ingest response then includes `historyCalendarRetained: true`, so the producer can skip the compact upload. History disablement and a changed calendar still update the record normally.

## `GET /api/all-time-projects` and `PUT /api/all-time-projects`

When the producer omits an oversized `allTime.projects` rollup, it can include `allTimeProjectsRevision`, a SHA-256 hex digest of the JSON array of project tuples sorted by project key. A supporting Hub acknowledges `allTimeProjectPages: 1` and returns the current readable revision or null as `allTimeProjectsRevision`. If the revisions differ, the producer sends pages in order with `deviceId` in the query and `{revision, page, pageCount, rows}` in the body. A page is limited to 512 KiB of rows and a publication to 32 pages. Only a complete publication matching the device's accepted revision is readable. Restart an interrupted upload at page zero. An unchanged rollup can be reused after a new usage observation. For a page whose ordered keys match the previously published page, a producer can send `baseRevision` and changed rows as `changes` in place of `rows`. A missing base returns 409. Retry with full pages starting at page zero.

Authenticated stats expose the readable revisions as `allTimeProjectRevisions`. GET with `deviceId` returns the revision and page count. Fetch each zero-based `page` with the same `revision`, then verify the digest before using the rollup. The Hub removes the stored pages when the device is deleted or turns off Projects. Legacy readers continue to use the inline rollup and its omission marker.

On an ordinary usage upload, a device may include `pendingAntigravityActivity`, a map of ACP session IDs to running observation timestamps before the first measured tokens. Authenticated stats retain up to 64 entries per device. Readers expire each observation after 30 seconds and prefer a measured session with the same identity. These observations carry no titles or accounting totals.

## `GET /api/stats`

Returns aggregate stats for the widget.

Response includes:

- `staleAfterMs`, the effective Hub threshold used to recompute device and provider freshness
- `periods.today`
- `periods.month`
- `periods.allTime`
- `periods.*.clientModels` and `periods.*.clientModelCosts` for preserving model breakdowns when a tracked tool is disabled
- `periods.*.projects` for workspace-level tokens, cost, and client attribution; the same canonical folder label aggregates across devices
- `periods.today.sessions` / `periods.month.sessions` keyed by `client:sessionId` for session-level usage when tokscale exposes session groups; widgets may use `lastUsedAt` for recent-first sorting, optional `projectId` / `projectLabel` for workspace-level aggregation, and `sessionKind: "background-review"` for non-interactive review runs. Optional Codex `nativeSessionId` is the verified UUID from the first rollout `session_meta.id` record. It identifies one native conversation across continuation files without replacing any `client:sessionId` accounting key. Consumers may collapse these files in presentation, sum each accounting member once, and count delegated conversations rather than rollout files; conflicting identities for the same accounting key are discarded. It contains no conversation text and is independent of title-sync consent. Older clients may omit it and continue showing separate records. Optional `t3ThreadId` is the verified T3 App thread identity for records whose native provider identity has an explicit accounting-client binding (including configured ACP Registry agents). It joins accepted native runs across provider switches or native-thread replacement without changing their accounting keys. It is bounded non-text metadata, survives archives and title scrubbing, and conflicting cross-device values are discarded. Consumers may group equal App identities before following parent links; human forks have distinct App identities. Older clients may omit it. Optional `parentSessionId` names the session that started this subagent or background review and is absent for top-level sessions and for forks the user made. Optional `parentClient` selects the parent's client id space and defaults to the child's `client`; the child keeps its own key and its own usage, so a consumer that groups children must sum member sessions and never add the link's target twice. Optional `usageSource: "codex-dots-local"` and `usageCoverage: "observed-only"` identify supplementary Dots local-executor observations with incomplete historical/connection coverage; they carry no conversation text, path or account identity. `contextTokens` / `contextWindow` report what the session's context window currently holds and how large the client said that window is; both are `0` unless the collecting device obtains a context reading from the client's local session data and the session was recent enough to still be open, so they describe a live session and are not a usage total. `turnEnded` is the client's own turn boundary and is deliberately three-state rather than a plain boolean: `true` means the provider reported the turn finished, `false` means it reported a turn is under way, and the field is absent when the client reports no boundary at all (or was not read). Consumers must keep `false` distinct from absent — only an explicit `false` may retire a `true` they already hold — and a client that states no boundary leaves the field unset so those readers keep their previous reading. `timedOutputTokens` / `timedDurationMs` are the session's own share of the period throughput counters described above, derived from the same timed messages, so a reader divides them into that session's tok/s. Ingest caps `timedOutputTokens` at the session's `outputTokens`; both counters are `0` when the client reported no durations for the session, which means "no reading", not zero speed. Absolute workspace paths stay on the collecting device. Canonical conversation titles remain local by default; the title-sync protocol below permits bounded titles only after independent server and device opt-in. Synchronized clients omit the unbounded `allTime.sessions` collection and may bound `today` / `month` detail when required by the ingest limit while preserving all aggregate totals and breakdowns.
- `sessionDetailsOmitted`, when one or more synchronized devices omitted session rows to stay within the ingest limit; the aggregate contains summed `today` / `month` counts and each affected device reports its own counts
- `periodProjectsOmitted`, when a daily or monthly project rollup was itself too large to fit; the aggregate and affected devices expose omitted project counts and the widget marks that period's project breakdown incomplete
- `projectsIncomplete` plus the corresponding `devices[].allTimeProjectsOmitted`, `devices[].allTimeProjectsIncomplete`, or `devices[].projectsEnabled` diagnostic
- `historyPreview.daily[].activeTimeMs`, `historyPreview.monthly[].activeTimeMs`, and `historyPreview.summary.activeTimeMs` when tokscale graph exposes session active-time metrics
- `historyRevision`, a compact invalidation hash for the aggregate History preview, and `deviceHistoryRevision`, a device-identity-aware hash used to invalidate per-device fixed-range caches when History ownership or availability changes
- `historyPreview.summary.activeDaysComplete`, which callers must require before presenting `activeDays` as a lifetime count
- `limits.providers` aggregated by provider account
- `subscriptionsUpdatedAt`, the `updatedAt` of the hub's shared subscription list, or `""` if nothing has been written to it. The version only, never the records: a device compares it against the copy it holds and re-reads `/api/subscriptions` only when it has been overtaken. This is how an edit made on one device reaches the others, so a client that does not consult it will only see the shared list as it stood when it connected. Omitted from public Worker stats. An absent field means "no news" rather than an empty list.
- `syncSettingsRevisions`, `{modelAliases: <integer>, customPricing: <integer>}` on authenticated stats/SSE only. A revision mismatch invalidates the cached shared group; its contents are fetched separately. An absent marker means no news from an older Hub.
- `devices`, including each device's normalized `periods`, `limits`, `receivedAt`, `osName` / `osVersion` when reported, optional `syncUploadIntervalMs`, and optional `periodWindows`
- stale status for devices that have not reported recently

### Account aggregation

If multiple devices report the same provider account, the hub keeps the freshest valid limits status for that account. Public Worker stats omit account identifiers.

### Session fields

Session `modelTokenComponents` is optional: `{ "<model>": { "totalTokens": 100, "inputTokens": 30, "cacheReadTokens": 40, "cacheWriteTokens": 10, "outputTokens": 20 } }`. Each entry retains the observed portion of that session/model bucket from scanner rows; `totalTokens` is coverage, not an additional token count. All five counters are nonnegative safe integers. The four components may sum to less than coverage (the remainder is unknown), never more; coverage cannot exceed the session/model total, and component sums across models cannot exceed the matching session counters. Missing or invalid evidence is not reconstructed. Legacy multi-model session components cannot be divided by model ratios. Session normalization, merge and archive persistence retain valid observations; watch deltas discard this optional map when mixed legacy/partial anchors or invalid subtraction cannot prove it. Older producers/readers may omit/ignore it. Existing sync omission of allTime sessions and payload bounding still apply. This field carries no timing, message text, path or account identity.

Session `promptCache` is optional and additive: `{ "observedAt": "<ISO timestamp>", "ttlSeconds": 300 | 1800 | 3600 }`, or `null` to clear a previous observation. It is a transcript-based estimate, not server expiry state. Merge it as one snapshot using the session’s `lastUsedAt`; do not sum it or let an older snapshot replace a newer one. Consumers must suppress it for archived sessions, clock-skewed future observations and elapsed TTLs. Missing fields on older producers are supported. Current producers emit tier-based estimates only for Claude Code. Consumers must ignore legacy estimates for other clients.

Codex and Claude session `reasoningEffort` is an optional bounded setting string, or `null` for an unknown/cleared reading. Codex uses its persisted thread catalog overridden by recent turn metadata; Claude uses recorded assistant metadata from its existing transcript index. It is not reasoning-token usage. Merge by `lastUsedAt` as a replaceable snapshot, never a sum. An omitted field on the same observation preserves the saved value, explicit `null` clears it, and a newer observation without the field must not retain an older turn's value. Older observations cannot replace newer settings. During aggregation across devices, conflicting explicit readings at the same timestamp clear it. During an ordered local refresh, the fresh provider metadata is authoritative even at the same timestamp; an omitted field still preserves the previous value. Desktop session rows display it beside the model independently of context/cache expiry, and session archives retain it. Older producers may omit the field.

Session `latestModel` optionally names the most recently observed main-session model, or is `null` when unknown. It is normalized like the session's model buckets and follows the same timestamp, omission and conflict rules as `reasoningEffort`. Codex reads persisted thread model configuration, overridden by recent `turn_context` metadata; Claude reads actual assistant response models, excluding sidechain and synthetic error records. Collection reuses existing metadata indexes and read budgets. This is recorded usage/configuration, not a guarantee about an unrecorded model selection in the client. Older producers may omit it; desktop rows then retain the model-count fallback. Grouped conversations use the latest main continuation's model and retain the entire group's usage breakdown.


### Live activity

Session `liveActivity` is optional for clients declared in portable `sessionActivityProviders.js`: `{ "state": "running" | "waiting" | "idle" | "unknown", "observedAt": "<ISO timestamp>" }`. Merge by `observedAt`, independently of token timestamps. Explicit `unknown` clears older evidence; omission supports older producers. Reject future observations and archived sessions; after thirty seconds fall back to transcript activity. Only state and observation time cross the wire. Local-only overlays and zero-token rows are never uploaded, and archives omit transient state. Local refreshes do not advance usage timestamps or enqueue sync uploads; ordinary publications may carry the latest observation.

Codex sessions may carry `waitingForInput: true | false`, derived from outstanding native question calls. Merge this boolean by `lastUsedAt`; on equal timestamps `false` wins, while omission preserves older-producer compatibility. A completed turn or archived session suppresses waiting, and the existing ten-minute activity window bounds it. This is question waiting, not an approval signal. No question content, answers or call ids cross the wire; historical session archives omit this field.

## `GET /api/stats/stream`

Returns an SSE stream. Every connection begins with a complete `snapshot` event and receives `: hb` comments every 30 seconds. Reconnecting therefore restores a complete state without relying on an earlier event.

When a connection is backpressured, both Hubs stop sending it heartbeats and queue later frames in order behind the write in flight, up to about 1 MiB of unsent output. Beyond that budget, frames are skipped until the transport drains, and the skipped updates are recovered with one complete `stats` event holding the latest state the Hub has sent. A large snapshot that takes several seconds to reach a slow client therefore does not turn the small updates that follow it into more snapshots. Other connections continue independently.

Ingests within a 100 ms window are coalesced. If usage, limits, sessions, projects, History, subscriptions, or derived stale/period state changed, the hub sends one complete `stats` event containing the newest state. An ingest that changed only the device's transport timestamps or its client-health observation time (`clientHealth.observedAt`) does not send another complete snapshot.

Clients using `x-token-monitor-stream: 3` retain the freshness protocol. A timestamp-only ingest produces a small `freshness` event with `updatedAt`, `staleAfterMs`, `limits.updatedAt`, per-device timestamps/stale state and optional `clientHealthObservedAt`. Optional `sessionActivityObservedAt` maps period names to session-key-to-observation-time maps, both under `stats` for aggregate sessions and under each device for its sessions. Apply these clocks only to existing sessions with `liveActivity`, preserving state and other session fields. State changes, added/removed observations, session membership and usage changes still produce complete `stats` events. Session leases retain their thirty-second expiry based on each observation; device receipt or usage timestamps never renew them. This changes only Hub-to-subscriber transport, not producer upload scheduling.

Official widgets request `x-token-monitor-stream: 4`. The Hub sends complete `snapshot` / `stats` events to establish or recover a baseline, then smaller `delta` events for content updates. Pure renewal updates retain compact `freshness` events, which also carry `baseRevision` / `revision` in v4 and advance the same revision chain. A delta contains `{ "type": "delta", "baseRevision": 12, "revision": 13, "patch": [...], "reason": "ingest", "at": "<ISO timestamp>" }`. `patch` uses RFC 6902 `add`, `remove` and `replace`, with RFC 6901 paths relative to the complete `stats` object. Arrays may be replaced as a whole when membership changes. This preserves explicit nulls, zeroes, deleted fields and session/device removals without changing the DeviceRecord upload contract.

Revisioned full events include `revision` alongside `stats`. Each connection must retain its own unmodified baseline independently of REST reads and local presentation overlays. Apply a versioned delta or freshness event only when `baseRevision` matches that baseline and `revision` is exactly one greater. An invalid patch or missing/duplicate/out-of-order revision requires reconnecting for a complete snapshot; do not apply a partial result. A backpressure recovery snapshot carries the current `revision`, so the next update can be a delta or freshness event. An initial snapshot can be unrevisioned, in which case the next update bootstraps the shared revision with a full `stats` event. Reconnects never depend on a previous connection's baseline. Older Hubs ignore the v4 request and send full snapshots.

The Hub computes/encodes each distinct frame once per fan-out and sends a full frame when a patch would be no smaller. Explicit mutations (including privacy changes, device deletion and shared settings/subscriptions) force full snapshots. Slow Node and Worker connections retain the write in flight plus the bounded backlog described above; heartbeats do not accumulate behind it. A skipped update is recovered with one revisioned snapshot, after which deltas resume. Other subscribers continue independently. Updates are not rate-limited on healthy connections.

Clients with stream v2 or without a supported header receive complete `stats` events for each coalesced ingest window. This fallback keeps older widgets correct when they cannot apply session clocks, at the cost of their previous timestamp-only bandwidth saving. A v3 client also works with an older Hub through its existing full-snapshot fallback. The initial `snapshot` and subsequent complete `stats` shapes are unchanged.

## `GET /api/history`

Returns the authenticated aggregate History. The detailed `daily` tier remains capped to the rolling 370-day window. When every usage-contributing stored device provides complete compact history, `dailyTotals` contains all observed dates merged across devices and `summary.activeDaysComplete` is `true`; otherwise `dailyTotals` is omitted and the flag is `false`.

## `GET /api/devices`

Returns normalized records for all stored devices.

Add `?sessions=0` to leave out each period's `sessions`, which are most of the response. Older Hubs ignore it and return them.

## `DELETE /api/devices/:id`

Deletes one device record from the hub store.

This is useful after renaming a device id.

## `GET /api/subscriptions`

Returns the hub's shared subscription list.

```json
{
  "ok": true,
  "version": 2,
  "updatedAt": "2026-08-02T09:14:11.204Z",
  "subscriptions": [
    {
      "id": "sub_1754126051204_k3xq",
      "provider": "codex",
      "kind": "subscription",
      "binding": { "profileName": "", "accountKey": "sha256:…", "accountEmail": "you@example.com" },
      "planName": "Plus",
      "amountMinor": 9000,
      "currency": "HKD",
      "interval": "month",
      "intervalCount": 1,
      "startDate": "2026-05-31",
      "topUps": [],
      "autoRenew": true,
      "nextRenewalOverride": null,
      "endDate": null,
      "note": "",
      "updatedAt": "2026-08-02T09:14:11.204Z"
    }
  ]
}
```

Unlike usage and limits, subscriptions are **not** part of a device record. A subscription describes an account rather than a machine, and account keys are not stable across platforms — the same OAuth login hashes differently on macOS and Windows — so per-device copies could not be reliably deduplicated and a two-machine setup would double its own monthly total. The hub therefore stores exactly one list, shared by every device connected to it, and a delete is a delete with no tombstone needed to stop another device resurrecting it.

Devices in `local` mode keep their own list in the widget's `settings.json` and never call these endpoints. In `client` and `host` mode `settings.json` holds only the last-known copy, so a hub that is unreachable at startup still shows the records; writes made while it is unreachable are refused rather than applied locally, which would fork the shared list.

Subscription endpoints sit behind the same `secret` gate as every other data route. The list is kept out of `publicStats` / `publicLimits`, which are built from device records alone.

`topUps[]` entries are `{ id, date, amountMinor }`, newest first. Amounts are integer hundredths of a unit in the record's own `currency`. Dates are plain `YYYY-MM-DD` calendar days, never timestamps.

`version` describes the stored shape. Version 2 includes plan history (`periods[]`), explicit unbinding (`bindingMode: "none"`), optional account names for unbound records (`customAccountName`), custom services (`customName`, `customColor`, `customIcon`, `customIconMonochrome`), and credited top-ups (`creditAmountMinor`, `creditCurrency`). `customAccountName` is display text for an individual subscription or top-up with `bindingMode: "none"`, including custom services. Custom service colors use six-digit HEX. An optional custom icon is a 64 × 64 PNG data URL limited to 24 KiB. The desktop app imports PNG and SVG as PNG thumbnails. The optional `customIconMonochrome: true` displays the thumbnail in the theme's text color while preserving its original pixels and alpha. An omitted flag displays the original colors.

## `PUT /api/v2/subscriptions`

Replaces the shared list.

```json
{
  "subscriptions": [],
  "baseUpdatedAt": "2026-08-02T09:14:11.204Z"
}
```

This route accepts version 2 writes, including additions, changes and removal of custom icons. A version 1 Hub returns `404` for this route before storing anything, and the client reports that the Hub needs an update.

`subscriptions` must be an array; anything else responds `400` and stores nothing. An empty array is a valid clear, but a malformed or truncated body would otherwise normalize to an empty list and be stored as a perfectly successful replacement.

`PUT /api/subscriptions`, the version 1 write route, responds `426` with `{ "error": "client_outdated" }` and stores nothing: a device built before version 2 would write every record back without those fields. Such a device can still read the list, and has to be updated before it can edit it.

`baseUpdatedAt` is the `updatedAt` the client last read. If it does not match the stored document the hub responds `409` with the current document and writes nothing: a device showing a stale copy would otherwise erase every record added elsewhere since it last looked, and this data exists nowhere else. An empty `baseUpdatedAt` is accepted only against a hub that has never been written to — a hub whose list is empty but whose `updatedAt` is set has had its records deleted, and re-seeding it from a stale cache would undo that.

Because `updatedAt` doubles as the concurrency token, it is guaranteed to increase strictly on every accepted write: two writes landing in the same millisecond would otherwise share a token, and a third holding the older one would pass the staleness check against a document it never read.

Records are re-normalized on ingest exactly as `POST /api/ingest` normalizes device records; unknown fields are dropped and malformed records are discarded rather than stored. `currency` is validated against the display currencies the app carries rates for, listed in [the shared currency catalogue](../src/shared/currency.js); a record naming anything else responds `400` and stores nothing, because coercing it would report an amount the user never entered. A successful write responds `200` with the stored document in the same shape as `GET`.

An accepted write also broadcasts stats to connected stream clients with `reason: "subscriptions"`, the same way an ingest does. That frame carries the new `subscriptionsUpdatedAt`, which is how the other devices learn their copy has been overtaken.

## `GET /api/sync/content`

Authenticated capability discovery (never use public health to authorize sending text):

```json
{"ok":true,"version":1,"sessionTitles":{"enabled":false,"scopedCleanup":true},"sharedSettings":true}
```

`sessionTitles.enabled` is the server permission, independent of the sending device's local consent. Node `createHub({syncSessionTitles: false})` and Worker `TOKEN_MONITOR_SYNC_SESSION_TITLES` default off. Node Hub and headless agent each accept `TOKEN_MONITOR_SYNC_SESSION_TITLES=1`, `--sync-session-titles` or `--syncSessionTitles`; explicit `=false`/`=0` overrides the environment. Set the flag separately on the server and agent. A missing/unsupported capability endpoint means no titles may be transmitted. The agent caches negotiation per destination/credentials/device/consent. Enabled consent is revalidated at most once a minute. A successfully acknowledged disabled policy is remembered until the destination or consent changes or the cache is invalidated, avoiding repeated revocation writes. Failed negotiation sends usage without text and is retried on a later upload.

## `PUT /api/sync/titles/:deviceId`

Authenticated body `{"enabled":true}` returns `{"ok":true,"enabled":true,"generation":1}`. A server whose title permission is off returns `403` for enabling. The body requires an actual boolean; malformed or unknown fields return `400` without changing policy.

The device policy is separate from its record. Enabling a disabled device advances its integer generation; enabling an already enabled device returns the same generation. An unscoped disabling request advances the generation, immediately scrubs all stored titles for that device (including offline devices), persists, and broadcasts stats. Deleting a device keeps a disabled policy tombstone with a newer generation. Turning off the server permission strips persisted titles and revokes enabled policies at startup/read time, so restarting or later re-enabling cannot revive a previously issued token.

When `sessionTitles.scopedCleanup` is true, a desktop may claim a fresh policy with `{"enabled":true,"owner":"<UUID v4>","claim":true}`. A different owner advances the generation and removes titles shared under the superseded admission, even if the policy is already enabled. An enabled request carrying an owner without `claim` renews only that owner and returns `403` with `error: "title_owner_changed"` if the owner is missing or has been replaced. The desktop then turns off title sharing until the user confirms a new admission. A disabling request with an owner scrubs titles only if that owner still matches. A stale scoped cleanup returns the current enabled flag and generation without changing either or deleting any titles. The legacy boolean-only requests remain supported.

Revocation removes titles from the active server store and invalidates connected stats caches. It cannot remove copies already exported, downloaded or retained in server backups.

The headless agent journals admission and old-destination revocation privately in `agent-sync-credentials.json` beside `agent.pid`. Changing Hub URL, authorization or device ID, or launching with title consent off, retries authenticated OFF against the saved old binding even after restart. Offline/unauthorized cleanup remains pending; a pending row for the same URL/device prevents new title admission. Cleanup credentials are removed only after acknowledgement and durable journal removal. Keep `TOKEN_MONITOR_SHARED_DIR` unchanged for that agent; use a separate directory for independent deployments. CLI/env ON remains explicit consent for the configured destination on each launch. Dry runs neither negotiate nor access the journal. Agents predating the journal require manual cleanup of historical Hub devices.

An ingest can carry `sessionTitleSyncGeneration: <integer>`. It accepts canonical `sessions[].title` only when server permission and device policy are enabled and that integer exactly matches the policy generation. Titles are whitespace-collapsed and bounded to 160 Unicode codepoints. Every ingest strips the previous record's titles before merge, so an omitted title or rejected generation clears old text, including retained period/client rows. `preview`, `firstUserMessage`, `name` and compatibility title/message fields never cross this boundary. The generation survives payload-size reduction and the one reduced 413 retry, but is not stored as part of device usage records. Worker public stats always remove titles and omit all shared configuration/version metadata even when title sync is enabled.

## `GET` / `PUT /api/sync/settings/:kind`

Authenticated shared groups are `modelAliases`, `customPricing` and `limitAccountPresentation` (described below). An uninitialized group returns:

```json
{"ok":true,"version":1,"revision":0,"updatedAt":"","value":null}
```

`null` means never initialized; an intentionally empty map/array is a written value with a positive revision. Each PUT sends `{"baseRevision":0,"value":<group>}` and returns the same document shape with a strictly increasing integer revision and an ISO `updatedAt`. Revision comparison and write are atomic within Node and within the Worker's serialized mutation lane. A stale write returns `409 {"error":"stale_write", ...<current document>}` and writes nothing. The caller must refresh/reconcile the complete group before retrying; the server never merges concurrent groups. Malformed bodies/groups return `400` without silently clearing settings.

`modelAliases` value is `{"modelAliases":{"source-model":"canonical-model"},"modelAliasGrouping":"off"}`; grouping is exactly `off`, `duplicates` or `prefix`. Aliases are trimmed, canonicalized in deterministic key order and limited to 4096 entries with model names of at most 256 characters. Duplicate normalized sources and aliases of themselves are refused.

`customPricing` value is an array of `{modelId, inputPerM?, outputPerM?, cacheReadPerM?, cacheWritePerM?, cacheWrite1hPerM?}`. Models are unique, trimmed, bounded to 256 characters, sorted by model ID and limited to 4096 entries. Rates must be finite non-negative numbers; blank string, null and omitted rates remain unknown and are omitted canonically, while numeric `0` is explicit free. At least input or output must be specified, matching the existing Tokscale override semantics. All five rate keys survive normalization.

Only these whitelisted group fields are stored: settings files, raw credentials and session messages are never accepted. Accepted writes broadcast authenticated stats with `reason: "sync-settings"` and the new `syncSettingsRevisions` marker. Neither group contents nor their revision markers are included in public Worker stats.

Optional `unpricedTokens` on periods, sessions and project rollups counts usage with unavailable catalog pricing; `costUsd` is the known subtotal. Period `clientUnpricedTokens`, `modelUnpricedTokens` and `clientModelUnpricedTokens` attribute those counts. Absent fields preserve legacy behavior and must not be inferred from zero cost. These additive counters survive Hub/Worker normalization and merging. History daily/monthly rows, their perClient/perModel buckets, previews and the lifetime summary also carry optional unpricedTokens; cost/totalCost remain known subtotals. Fixed-range projections preserve those counts from history and live-today overlays, including per-device aggregation. Legacy rows without the field retain their existing semantics; zero cost alone never implies a missing price.

### Automatic account presentation

`limitAccountPresentation` is also an authenticated sync-settings kind. Its value is `{ "deepseek": { "labels": { "accountKey": "Work" }, "order": ["accountKey"] } }`, keyed by registered limits provider. Each provider group accepts `labels` and `order`. The Antigravity group also accepts optional `planLabels`. Each field supports up to 200 entries. Keys are nonblank trimmed strings of at most 256 characters; order keys are unique. Both label maps take at most 256 input characters and 32 normalized Unicode codepoints, with URLs refused. `labels` use the same normalization as local account-slot labels and may be email addresses, which get up to 64 codepoints and which clients mask like an account email when email masking is on. `planLabels` keep the provider label rule and refuse email addresses. An empty or whitespace-only label explicitly clears a previous custom value. An account name then falls back to the provider name, email, or generic account name. Unknown providers, extra group fields and malformed or oversized replacements return `400`.

Desktop clients synchronize this group automatically in Hub client and host modes, independently of optional model/pricing sync. Local mode keeps using the local `limitAccountPresentation` store. Hub client and host modes cache the last applied shared document locally for display. Stats revision markers trigger rereads; the group and marker remain absent from unauthenticated Worker public stats. A `400` or `404` from an older Hub silently leaves the local editor usable; stats frames stop scheduling retries until the Hub advertises this group or the destination changes.

Clients replay pending rename/order operations after a `409`, refetching before each retry, up to three write attempts. A later order wins for the accounts it names, retaining other known keys afterward. Desktop surfaces use one order per provider across all source devices, including environment accounts. Unknown keys follow known keys, with local slots in stored order before remote rows in aggregate order; each move publishes the full known list. Existing local presentation can seed only a never-written document; a cache of any Hub never seeds another document. If two devices initialize together, existing remote names win and missing initial names are retained. On a device's first connection to a Hub (before it has applied that Hub's document), user-chosen credential-slot labels missing from the document are published once; explicit shared labels, including empty labels, take precedence. Account keys that differ across platforms refer to different entries, as with subscriptions.

For Hubs supporting this group, unacknowledged rename/order edits are journaled for their original Hub destination and retried on reconnection, including after restart. Switching destinations retains these edits without sending them to the new Hub; returning to the original destination resumes reconciliation. The journal retains at most 200 recent operations across destinations.

Antigravity CLI uses `planLabels[accountKey]` in this document. The Hub applies the shared value to the existing `planLabel` on matching CLI quota rows in authenticated stats, stream and device responses. Existing collectors keep submitting their own quota readings as usual. Edits take effect without another upload from the reporting device. Worker public stats continue to use the collector's quota readings.
