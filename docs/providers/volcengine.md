---
summary: "Volcengine explicit credentials and local arkcli personal-plan discovery."
ids: [volcengine]
read_when:
  - Changing Volcengine credentials, CLI detection or quota mapping
---

# Volcengine

In automatic default-account mode, the enabled Volcengine provider uses `arkcli usage plan --format json` once per refresh when no API credentials are configured. The command discovers active subscriptions and queries quota using the active CLI profile. Sign in once with `arkcli auth login`. The CLI manages its session and the quota command needs no model selection. [Official quota command](https://github.com/volcengine/ark-cli/blob/v1.0.74/skills/arkcli-usage/references/arkcli-usage-plan.md)

Use the default automatic discovery mode. An explicit `--product` query can report `subscribed: true` with zero usage for a plan the account never bought.

A missing executable, signed-out CLI or account without personal subscriptions shows as unconfigured. Each personal Coding Plan and Agent Plan has its own quota row. A failed or malformed plan entry keeps its last successful quota marked unavailable and allows a healthy sibling to update. A failed command or unusable response keeps cached quota marked unavailable.

On a successful response, an omitted or explicitly unsubscribed product retires the cached row only for the matching viewer and product. A response must identify the viewer before it can retire any cached row.

Recognized windows are 5h/session, daily, weekly and monthly; a period omitted by arkcli cannot be displayed. Percentage-only periods (including Coding Plan) use the reported `percent` without inventing absolute used/total amounts. Absolute-quota periods require a positive total; arkcli can omit `used` after a window resets, but a missing `used` is zero only when `percent` is the number `0`. An absent reset time stays unknown. Other unknown or malformed amounts, including explicit `null` usage, are not treated as zero.

Account identity hashes the CLI viewer's account/user/region and product, not profile name or tier. Existing Agent Plan identities stay unchanged. In automatic default-account mode, the CLI and explicit credential paths are exclusive so two accounts are never silently combined; even incomplete explicit credentials block fallback. Slot snapshots instead collect local CLI and explicit credential owners independently. For automatic discovery without saved slots, clear any default Volcengine keys and corresponding credential environment variables, or select the CLI source explicitly; run `arkcli auth login` as the same local user. An Ark inference API key alone is not equivalent to a logged-in CLI subscription query and does not guarantee the console's session/weekly/monthly quota windows.

When migrating a saved Volcengine credential that needs an environment-supplied companion, the desktop app keeps the local fields editable under **Saved credential** in the Volcengine account panel. Blank password fields keep existing local values. Clearing this form removes the local fixed credentials; saved account slots and environment variables are unaffected.

Discovery is on by default when the Volcengine provider is enabled; no extra arkcli opt-in is required. Token Monitor checks the inherited PATH first, then common npm, Homebrew, Bun, and local-bin locations. Set `TOKEN_MONITOR_VOLCENGINE_ARKCLI=0` to disable discovery, or `TOKEN_MONITOR_ARKCLI_COMMAND` to an explicit executable path for another installation.

For a headless deployment, enable `volcengine` in `TOKEN_MONITOR_LIMIT_PROVIDERS`, run the service as the logged-in user, and preserve that user's HOME. No extra polling service is needed.

The subprocess runs without a shell or stdin, with implicit arkcli updates disabled, bounded output and execution time, and cancellation/termination handling. Standard error is used only to classify CLI login failures. Raw stdout and stderr stay out of logs and Hub payloads.

## Saved accounts

Saved accounts preserve independent Coding and Agent Plan rows and the existing Ark fallback. An AKLT key requires its secret before it constitutes a configured primary lane; an independent Ark API key can answer when that pair is incomplete. The legacy combined key field continues to accept Ark API keys. With saved slots, local arkcli discovery remains a separate default lane alongside saved and environment credentials.

## Collection sources

Without saved accounts, collection uses configured API credentials, or the arkcli login when none are configured; existing CLI disablement still applies. API retains its existing Coding/Agent composition and Ark fallback. With saved accounts, a slot snapshot reads arkcli once per refresh, not once per saved account, and saved accounts and environment credentials remain independent API owners that are never authenticated using the CLI login. Save-time probes validate only the submitted credentials.
