---
summary: "Explicit DeepTutor ledger paths and separate reported and estimated usage."
ids: [deeptutor, deeptutor-estimated]
read_when:
  - Changing DeepTutor discovery, watching or token accounting
---

# DeepTutor

Enable **DeepTutor (reported)** to track provider-reported tokens or **DeepTutor (estimated)** to track DeepTutor's estimates. Both are opt-in. Selecting both counts each ledger call once, and a call updated with reported counters moves to the reported partition.

## Source

Set an absolute `TOKEN_MONITOR_DEEPTUTOR_DB_PATH` in the collector's environment, or set an absolute `DEEPTUTOR_HOME` to read `data/user/usage.sqlite3` under that directory. The explicit database path takes precedence. Token Monitor watches the selected database and its WAL. A path change invalidates the collector anchor. WSL scans exclude these sources because they use host environment paths.

Tokscale reads the [DeepTutor v1.6.14 usage ledger](https://github.com/HKUDS/DeepTutor/blob/6cf793bd868ba5ecbe64722936d4be8fab5a01df/deeptutor/services/llm/usage_ledger.py) in a read-only SQLite snapshot. Historical usage must be present in the ledger to be collected. Rows require consistent prompt and completion counters. The parser splits cache and reasoning out of inclusive counts, and Token Monitor restores inclusive display output. Estimates and identifiable subscription usage remain unpriced. Coding Plan calls stored as `OpenAICompatProvider` may show an estimated API cost because they share a ledger identity with ordinary API calls.

Tokscale reuses its last complete snapshot on a read failure. With neither a readable ledger nor a cached snapshot, DeepTutor usage is absent and other clients continue reporting. Token Monitor displays DeepTutor History and sessions from that snapshot and skips usage archiving for both DeepTutor clients. The Hub also skips retaining the counters of deselected DeepTutor clients. If you delete records from the ledger, their usage disappears when Token Monitor next successfully scans the affected period.

## Verification

The [published fork build](https://github.com/Javis603/tokscale/releases/tag/token-monitor-fe1a432f) supplies both client IDs. The standard vendor gate checks their token contracts. For local boundary tests, set `TOKEN_MONITOR_TEST_TOKSCALE` to the vendored executable and run `node --test tests/shared/deeptutorBinary.test.js tests/shared/deeptutorSources.test.js`.
