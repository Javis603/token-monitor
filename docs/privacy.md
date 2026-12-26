# Privacy Policy

Token Monitor is local-first. It processes AI-tool usage logs on the device and does not send analytics or telemetry to the project maintainer. The project operates one hosted service, the optional [community leaderboard](#community-leaderboard), which receives usage only from people who join it.

## Network features

Token Monitor makes network requests only for documented or user-enabled features:

- Packaged builds check GitHub Releases for updates.
- Exchange-rate and service-status views fetch their public data sources.
- Enabled AI Tool Limits integrations contact the corresponding provider. Credentials are sent only to that provider.
- The optional Codex reset forecast fetches codex-resets.com, a third-party source that is not OpenAI.
- Discord Rich Presence sends the selected activity details to Discord when explicitly enabled.
- Multi-device sync sends data to the hub URL configured by the operator, or (when explicitly selected on macOS) writes sync snapshots to the user's iCloud Drive.
- Opening the community leaderboard requests the ranking from its service and profile pictures from GitHub. Joining it uploads the usage described below.

These requests are processed under the privacy policy of the service receiving them, including the [GitHub Privacy Statement](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement) for update checks and the [Discord Privacy Policy](https://discord.com/privacy) for Rich Presence. Review the applicable provider's privacy policy before enabling a provider-backed integration.

## Multi-device sync

Multi-device sync is optional and has no Token Monitor-operated default server. The operator chooses and controls the destination hub, whether it runs in the app, on a self-hosted Node server, or on Cloudflare Workers.

When enabled, sync can send device identifiers and metadata; aggregate token and cost totals; client, model, session, and project attribution; retained usage history; and normalized provider-limit status. Project attribution can include an opaque project identifier and workspace-folder label, but never an absolute workspace path. Provider limits can include a hashed account identifier, account email, and plan label so the authenticated hub can distinguish accounts.

Sync also carries manually recorded subscription metadata when any exists: the plan name, amount, currency, billing cadence, dates you entered, and the account each record is bound to. These are values you typed in, never read from a provider, and they are stored once per hub rather than per device. The Worker public stats endpoints never expose them; Node Hub stats require authentication when a secret is configured.

Optional content sync on Node Hubs and Workers can additionally share session titles, model aliases/grouping, and custom model prices. Each option defaults off on every device. Title sharing requires separate server permission and device consent; the desktop confirmation identifies the destination and warns that titles may reveal project, client or work information. The server administrator and devices with shared access can read them. Changing the saved destination, credential or device ID clears those selections. Displaying titles locally does not authorize sharing them.

Turning title sharing off immediately stops this device's title sends and requests removal of its stored server titles. Failed cleanup is shown as pending and retried. Disabling title reception on the server also scrubs records from offline devices. These operations cannot remove exports, downloads or backup copies already held elsewhere. Public Worker stats exclude titles and shared settings even when these options are enabled.

Sync does not send raw AI logs, message bodies or previews, source code, OAuth credentials, access or refresh tokens, provider cookies, API keys, or raw provider responses. See the [API documentation](API.md) for the current wire format and public-endpoint redactions.

Data retention and access on a synchronized deployment are controlled by the operator of that hub and its infrastructure provider.

### iCloud Drive sync

iCloud Drive sync is an opt-in macOS feature and does not use a Token Monitor-operated server, CloudKit, or Apple Developer service. Token Monitor writes usage summaries, limits, retained history, device metadata, and manually entered subscription metadata to `iCloud Drive/Token Monitor/sync-v1/` so other Macs using the same Apple ID can aggregate them. The files are per-device/per-writer snapshots and iCloud Drive may propagate them with a delay.

Credentials are excluded: provider API keys, cookies, OAuth access or refresh tokens, authorization headers, and raw provider responses are not written to iCloud by this feature. iCloud storage, access, retention, and deletion are governed by Apple's iCloud terms and the user's Apple ID/device permissions.

## Community leaderboard

The community leaderboard is a public ranking run by the Token Monitor maintainer on Cloudflare Workers and D1. Nothing is uploaded until you choose to join and sign in with GitHub. Builds without the leaderboard page never contact it.

**What is sent.** For each day the App sends tokens by type and the cost it shows for each tool and model, plus the message count for each tool. If synced days lack token types, the App can also send all-time tokens by type, but only when both devices allow past usage. A model name is sent only when it has a public price or is on a short public list of names that tools give their own models, such as `codex-auto-review`. Any other name is replaced before it leaves your computer, with the public model it is priced as or else with `other`. An upload also carries your UTC offset and a one-way hash that tells your devices apart, never the device name.

**Which days you share.** Before you join, the App lists your devices and shows a sample upload for the latest day. Past usage reaches back up to 370 days before each device last synced. If you leave out past usage, sharing starts today. When you sign in again, the App can continue from an earlier date it shows you only if the service confirms the same membership, device and date. Without that record, sharing starts today. The service removes earlier days for that device and keeps days within the range, even if you no longer have them locally.

**Synced devices.** A signed-in device can send days for other devices you include. Before it does, it checks their start dates with the service and applies the later of its own start date and each device's date. If the check fails, the upload waits. The service checks again on receipt, so a change while an upload is in transit can still exclude those days from the ranking. A device that starts syncing later is included until you leave it out. A device left out stays out on all your devices, and is signed out if it had signed in itself, until you include it again or sign in on it.

**What is never sent.** Conversations, prompts, source code, session titles, project names, file paths, provider accounts and credentials.

**What GitHub shares.** Sign-in asks for no GitHub permissions. The service keeps your numeric account ID, username and display name, and discards the GitHub token after reading them. It does not ask for your email address.

**What is public.** Your GitHub username, display name, account number and picture; the month you joined; your rank and its history; and your daily tokens by type, cost, messages, tools and models. Whether you are using a tool right now is shown only if you turn that on. Your UTC offset, devices and upload times are not published, but the moment your day changes on your page can show your time zone. Public cost is the cost the App shows, limited by public prices. Anyone can read or copy public data.

**What else is stored.** A hash of each device's upload key, the time and size of recent uploads, and the result of the checks for unusual usage. An account those checks flag is hidden from the ranking until the maintainer has looked at it. The maintainer can see its stored usage to do so, and is told in a private Discord channel with the GitHub username, the total tokens and the reason. That message stays in the channel if the account is deleted.

**Reading the ranking.** No sign-in is needed. Requests are counted by IP address for a minute to stop floods, and the service does not store the address. Searches send the text you enter. Opening a profile sends its GitHub username. Loading your following list sends the numeric GitHub IDs of the people you follow. The App and each browser keep separate lists locally. Signing in does not sync them. Cloudflare may cache public ranking answers for up to one minute. Explicit ranking refreshes use `no-store`. The service does not store who asked.

**Website sign-in.** Signing in on the website is optional and uploads no usage. The service passes your GitHub account number, username and display name to the page and stores nothing from this sign-in. The page keeps them in your browser until you sign out. Cloudflare processes requests as the hosting provider. It keeps the service's error messages for up to seven days, without request addresses or IP addresses. Profile pictures load from GitHub.

**Pausing and leaving.** You can pause uploads at any time. **Sign out this device** in the App keeps what was uploaded. Its start date still applies when other signed-in devices send its synced days. To stop those uploads too, leave it out or pause the other devices. **Leave and delete data** in the App, or the service's `/account` page if you no longer have the computer, deletes your account, usage, keys and past ranks at once. A copy in a browser, or in Cloudflare's cache if it cannot be cleared, stays readable for up to a minute. Leaving out one device removes its days, and the ranking follows within a few minutes. Either way, the totals by tool and model, which name nobody, follow with their next hourly count. Cloudflare's database recovery history expires after at most 30 days. If the maintainer had hidden the account, its numeric GitHub ID stays so that rejoining does not undo that. Records on your own computers are not affected.
