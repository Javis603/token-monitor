<p align="right">
   <strong>EN</strong> | <a href="./wsl-sqlite-setup.zh-CN.md">简</a> | <a href="./wsl-sqlite-setup.zh-TW.md">繁</a>
</p>

# WSL SQLite usage setup

## When this setup is needed

On Windows, WSL scanning is off by default. Enable **Settings → Collection → Scan tools inside WSL** to scan supported tools inside running WSL distributions through `\\wsl$` and merge their usage about every five minutes. Scanning may increase WSL memory use. Previously saved on/off choices are preserved. File-based sources such as Codex JSONL sessions work well with this path.

SQLite-backed tools such as OpenCode, Hermes, ZCode, and Antigravity store current usage in SQLite databases. A Windows process can discover those databases through `\\wsl$` while SQLite still cannot reliably coordinate locks or an active WAL across the WSL 9P boundary. Token Monitor may therefore show the tool under **Settings → Collection → WSL detection** with no usage.

Do not copy a live `.db` file as a workaround. Recent transactions may still be in `-wal`, and copying the database and sidecars separately does not guarantee a consistent snapshot.

The reliable setup is:

```text
WSL headless agent → Windows host hub → Token Monitor widget
```

The agent runs the Linux tokscale binary next to the database, then sends only the normalized usage summary to the hub.

## 1. Start the hub on Windows

In Token Monitor, open **Settings → Multi-device Sync** and select **Host hub on this device**. Record the hub URL and shared secret.

Keep the hub on a trusted network and retain the generated secret. If WSL cannot reach the displayed hostname, use the Windows host IP while keeping the same port, which defaults to `17321`.

## 2. Install the headless agent in WSL

Token Monitor requires Node.js 22.22.0 or newer. Verify Node.js and npm inside WSL before installing; upgrade Node.js first if the reported version is older.

```bash
node --version
npm --version
git clone https://github.com/Javis603/token-monitor.git
cd token-monitor
npm ci
```

Run `npm run agent -- setup` **inside WSL**. Choose a unique device ID such as `wsl-agent`, enter the Windows Hub address and secret, and use the default tools. Run only the widget on Windows. For an unattended setup, create `token-monitor/.env` inside WSL instead.

```env
TOKEN_MONITOR_HUB_URL=http://WINDOWS_HOST_IP:17321
TOKEN_MONITOR_SECRET=YOUR_SHARED_SECRET
TOKEN_MONITOR_DEVICE_ID=wsl-agent
```

`TOKEN_MONITOR_DEVICE_ID` must differ from the Windows widget device ID. The hub treats matching IDs as the same device, so a duplicate ID would make the latest post replace the previous record.

## 3. Choose one collection boundary

The hub adds device totals; it does not deduplicate the same session across devices. Choose one of these configurations:

- Recommended: collect WSL usage with the agent inside WSL and turn off **Settings → Collection → Scan tools inside WSL** in the Windows widget.
- Alternative: keep Windows WSL scanning enabled and restrict the WSL agent to SQLite-backed tools that Windows cannot read reliably, for example `TOKEN_MONITOR_CLIENTS=opencode,hermes,zcode,antigravity`.

Do not let both collectors report the same Codex, Claude Code, or other file-based sessions.

## 4. Verify and keep it running

Send one snapshot first:

```bash
npm run agent:once
```

Confirm that a second device appears in Token Monitor and that the SQLite-backed tool has usage. Then run the continuous agent:

```bash
npm run agent
```

For unattended use, start it from a service manager as described in [Run continuously](headless-agent.md#run-continuously).

## Troubleshooting

- **No second device:** verify the hub URL, shared secret, and Windows firewall access to the hub port.
- **Request goes through a proxy:** add the Windows host IP to `NO_PROXY` and `no_proxy`, or unset the proxy variables for the agent process.
- **Totals are doubled:** narrow `TOKEN_MONITOR_CLIENTS`, or disable the Windows widget's built-in WSL scan when the agent owns all WSL tools.
- **WSL detection still says no data:** the Windows-side status describes its own `\\wsl$` scan. The WSL agent appears as a separate synced device and is the authoritative source for these SQLite-backed tools.
