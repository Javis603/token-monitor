---
summary: "Hermes Agent plan limits from the Nous Portal login Hermes stores, and why the token is never refreshed."
ids: [hermes]
read_when:
  - Changing how the Hermes limits provider finds or uses the Hermes login
  - Changing Nous Portal usage-window, monthly-credit or top-up parsing
---

# Hermes Agent limits

Hermes Agent's paid plan is a [Nous Portal](https://portal.nousresearch.com) subscription. The limits provider reads it from `GET https://portal.nousresearch.com/api/oauth/account`. This is the call Hermes's own `/usage` view makes, through `hermes_cli/nous_account.py` and `agent/account_usage_nous.py` in [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent). Token usage is a separate tracked-client source (`~/.hermes/state.db`).

## Credential

Token Monitor stores no Hermes credential and runs no login. It reads `auth.json` under the Hermes home that `resolveHermesHome()` resolves (`HERMES_HOME`, else `~/.hermes`, else the Windows native root). Like Hermes, it then falls back to the root `auth.json`. The root is `~/.hermes` (`%LOCALAPPDATA%\hermes` on Windows) for any `HERMES_HOME` inside it, `<root>` for a custom `<root>/profiles/<name>`, and otherwise `HERMES_HOME` itself. On Windows without `HERMES_HOME`, it reads `%LOCALAPPDATA%\hermes` first, because Hermes signs in there even before any `state.db` exists. The first file holding a Nous login wins, so a profile's own login, guest included, stays authoritative. Within a file it looks for a credential in this order:

1. `providers.nous`, or the legacy `systems.nous_portal`
2. The best OAuth entry in `credential_pool.nous`, chosen the way Hermes chooses one (newest agent-key expiry, then access-token expiry, then lowest priority)

A guest login (`auth_method: "anonymous"`) has no account and reads as not configured.

Hermes also copies every sign-in and token renewal to `shared/nous_auth.json` under the Hermes root (or `HERMES_SHARED_AUTH_DIR`), so its profiles can share one login. The reader applies Hermes's own adoption rule to that copy. It replaces the stored login only for the same account (JWT `sub`) and only when the copy was issued later (JWT `iat`, then `obtained_at`), using a same-account `renewal` entry first. A different account never replaces the stored login. When no home has a Nous login, the shared account is used, because plan limits belong to the account, not the profile. A guest copy is ignored, and an unreadable copy counts as absent.

The provider sends only the access token Hermes already minted. Nous Portal refresh tokens are single-use, and reusing one revokes the whole Hermes session, so this reader must never refresh or write the auth file. A token within 60 seconds of `expires_at` (or of its JWT `exp` when no stored expiry exists) reports `unauthorized` without a request. An inference call renews it, as does a running Hermes gateway or dashboard whose keepalive is enabled; `hermes --version` does not.

The bearer goes only to `https://portal.nousresearch.com`. A stored `portal_base_url` naming any other origin is ignored, because an auth file is not trusted to redirect the token.

The account key hashes the token's `sub` and `org_id` claims. Those claims stay the same when Hermes rotates the token each hour, so the key is portable across devices. A device reads one Hermes login at a time, so a healthy reading retires the signed-out placeholder and any other account this device read before. A failed reading or a credential probe retires nothing.

## Parsing

`usage_window.gauges` follows Hermes's `agent/usage_gauges.py`:

- `used_bp` must be an integer from 0 to 10000.
- `scope` must be `all` or `top_tier`.
- An entry with a repeated id or invalid fields is dropped.
- A reset more than a year ahead is treated as unknown.

Allowances are shown only when at least one `all`-scope gauge exists, as in Hermes. Known ids map to Daily, Weekly and Monthly. `top_tier` becomes an additional "Large models" window. Any other id keeps the server's label.

Usage-window plans add the top-up balance as a credits window. Accounts without usable gauges use the monthly-credit layout instead:

- A meter appears only when the grant is positive and the remaining amount is within it.
- The credits window shows `total_usable_credits`, or the purchased balance when that is absent.
