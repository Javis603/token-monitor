---
summary: "Raven telemetry discovery and token accounting."
ids: [raven]
read_when:
  - Troubleshooting Raven usage collection.
  - Changing Raven telemetry discovery, watching, or token accounting.
---

# Raven

Token Monitor reads daily `usage-YYYY-MM-DD.jsonl` files directly under
`$RAVEN_HOME/telemetry`. An unset or blank `RAVEN_HOME` uses
`~/.raven/telemetry`. WSL discovery uses the Linux user's default home path.

Tokscale skips the copies Raven logs for delegated subagent calls and splits
reasoning tokens out of the recorded output count. Token Monitor includes the
separate reasoning bucket once in generated output and total usage. Version 2
telemetry can supply its own USD cost. Unversioned telemetry uses Tokscale
pricing where available.
