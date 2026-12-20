# Hub／Plugin API Contract Audit

This report records the implementation follow-up to the read-only audit dated 2026-12-20. The audit source remains the evidence baseline. No Hub-side plugin registration, discovery endpoint, standalone plugin SDK, or plugin registry schema was added.

## Exact implementation symbols

| Contract area | Authoritative symbols |
| --- | --- |
| Plugin API major | `src/shared/plugins/contract.js:PLUGIN_API_MAJOR`, `src/shared/plugins/manifest.js:normalizeManifest` |
| `ctx.data` versions/resources/errors | `src/shared/plugins/contract.js:DATA_QUERY_VERSION`, `DATA_QUERY_SCHEMA_VERSION`, `DATA_RESOURCES`, `DATA_FAILURE_CODES`; `src/shared/plugins/businessData.js:normalizeQuery` |
| Host routing and permissions | `src/electron/plugins/runtime.js:hostCall` |
| Bounded projection and availability envelope | `src/electron/plugins/businessData.js:createBusinessDataService` |
| Hub secret and loopback policy | `src/shared/http.js:isAuthorized`, `src/hub/server.js:resolveBindHost`, `worker/src/index.js:isAuthorized` |
| Hub/Worker compatibility values | `src/shared/plugins/contract.js:HUB_*`, `src/hub/server.js:handleRequest`, `worker/src/index.js:HubDO.fetch` |

## Implemented follow-up

- Centralized the already-live plugin API, data query, Hub, SSE, and subscription compatibility values in `src/shared/plugins/contract.js`. Runtime envelopes and manifest validation consume those values without changing accepted versions or error behavior.
- Published `docs/plugins/contract.json` as a machine-readable descriptor. It explicitly records that plugin manifests have no network permission field, raw Hub secrets are not projected to plugins, data queries do not start collection, and registration/discovery endpoints are absent.
- Added `tests/shared/pluginContract.test.js` to keep the descriptor, manifest validator, and data projection versions aligned and to assert the negative Hub/plugin boundary.
- Added the compatibility matrix to `docs/plugins/README.md`, covering `tmApi`, package trust, query versions, Hub version, `hubBuild.schemaVersion`, SSE 2/3/4, and subscription writes.

## Preserved live behavior

Existing Node/Worker authentication, loopback behavior, permissions, page slots, package trust, bounded DTO projection, availability failures, and subscription compatibility remain unchanged. The App-hosted `ctx` contract remains separate from `docs/API.md` Hub HTTP. A plugin still receives no Hub secret and has no documented plugin-specific Hub HTTP bridge.

## Evidence and remaining gaps

Evidence from this checkout is `NODE_PATH='/Users/javis/Desktop/Token Monitor/node_modules' node --test tests/shared/pluginContract.test.js tests/shared/pluginManifest.test.js tests/shared/pluginBusinessDerivations.test.js tests/electron/pluginRuntime.test.js tests/electron/pluginDataCoverage.test.js tests/worker/subscriptions.test.js`, with 108 passing tests. `node --check` passed for every changed JavaScript file. Node Hub HTTP tests were not runnable in this restricted environment because localhost listen returns `EPERM`. The repository's lint/typecheck dependencies are absent from this checkout, and the fallback dependency tree lacks the project's Node/Electron type packages, so those commands remain unverified. The remaining product gap is intentionally unchanged. A future remote Hub plugin feature would need a separately designed registry/package discovery schema and an explicit remote-query bridge defining secret ownership, origin/loopback policy, resource allowlists, redaction, cursor scope, and Node/Worker parity.
