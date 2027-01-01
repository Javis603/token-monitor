//! DeepTutor's content-free per-account `llm_calls` ledger (v1.6.14).
//!
//! Reported and estimated calls are disjoint, opt-in clients. DeepTutor's
//! OAuth adapter can omit usage: its character-based estimates must never
//! silently enter the provider-reported partition. Conversation snapshots
//! are deliberately not read, avoiding duplicates and prompt access.
//!
//! DeepTutor defaults to its launch directory, not a fixed user directory.
//! Require an explicit DB path or runtime home; never search projects/users.

use super::{js, Scope};
use crate::sessions::utils::open_readonly_sqlite;
use crate::sessions::{BillingIdentityOrigin, PerformanceTiming, UnifiedMessage};
use crate::TokenBreakdown;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::fs::{File, OpenOptions};
use std::io::{self, BufWriter, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};
use tracing::warn;

pub const CLIENT_ID: &str = "deeptutor";
pub const ESTIMATED_CLIENT_ID: &str = "deeptutor-estimated";
const PAGE_ROWS: i64 = 512;
const MAX_SCAN_BYTES: usize = 128 * 1024 * 1024;
const MAX_CACHE_BYTES: usize = 128 * 1024 * 1024;
const MAX_JSON_BYTES: usize = 64 * 1024;
const MAX_ROW_BYTES: usize = 2 * MAX_JSON_BYTES;
const MAX_SAFE_TOKENS: i64 = 9_007_199_254_740_991;
const CACHE_VERSION: u32 = 3;

// Machine-readable stderr lines for Token Monitor. Never include the ledger
// path, account, error text, or usage data. A successful scan stays silent.
const STALE: &[u8] = b"TOKSCALE_DEEPTUTOR_STATUS=stale\n";
const UNAVAILABLE: &[u8] = b"TOKSCALE_DEEPTUTOR_STATUS=unavailable\n";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Row {
    id: String,
    session: String,
    model: String,
    provider: String,
    timestamp: i64,
    estimated: bool,
    tokens: TokenBreakdown,
    generation_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Fingerprint {
    database: (u64, u128),
    wal: Option<(u64, u128)>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Snapshot {
    version: u32,
    fingerprint: Fingerprint,
    /// A concurrent commit can make the scan newer than the initial stamp.
    /// Keep it for recovery, but make the next collection check the ledger.
    #[serde(default)]
    needs_rescan: bool,
    rows: Vec<Row>,
}

/// Selects an absolute ledger path only when host environment roots are allowed.
/// A nonempty explicit DB setting takes precedence even when invalid; it must
/// never fall back to a different account through the runtime home.
fn configured_path(enabled: bool, db: Option<String>, home: Option<String>) -> Option<PathBuf> {
    if !enabled {
        return None;
    }
    // Invalid explicit configuration must not silently select another account.
    if let Some(db) = db.filter(|s| !s.trim().is_empty()) {
        let path = PathBuf::from(db.trim());
        return path.is_absolute().then_some(path);
    }
    let home = PathBuf::from(home?.trim());
    home.is_absolute()
        .then(|| home.join("data").join("user").join("usage.sqlite3"))
}

/// Reads both precision partitions from the configured ledger using a path-scoped
/// cache. No configured source returns no messages; failed reads may return the
/// last complete snapshot with a warning rather than claim fresh zero usage.
pub fn parse(scope: &Scope) -> Vec<UnifiedMessage> {
    let db = std::env::var("TOKEN_MONITOR_DEEPTUTOR_DB_PATH").ok();
    let home = std::env::var("DEEPTUTOR_HOME").ok();
    let configured = db.iter().chain(&home).any(|value| !value.trim().is_empty());
    let Some(db) = configured_path(scope.use_env_roots, db, home) else {
        if scope.use_env_roots && configured {
            // An invalid path is not an empty ledger. Unconfigured and isolated
            // scans should not report a failure for an intentionally absent source.
            let _ = io::stderr().write_all(UNAVAILABLE);
        }
        return Vec::new();
    };
    let cache = crate::paths::get_cache_dir()
        .join("token-monitor")
        .join(format!("deeptutor-{}.json", js::path_namespace(&db)));
    parse_with(&db, &cache)
}

/// Returns file size and modification time in Unix nanoseconds for invalidation.
/// Rejects non-files and unavailable timestamps instead of inventing a stamp.
fn stat(path: &Path) -> io::Result<(u64, u128)> {
    let metadata = std::fs::metadata(path)?;
    if !metadata.is_file() {
        return Err(io::Error::other("ledger path is not a file"));
    }
    Ok((
        metadata.len(),
        metadata
            .modified()?
            .duration_since(UNIX_EPOCH)
            .map_err(io::Error::other)?
            .as_nanos(),
    ))
}

/// Tracks DB and optional WAL metadata without opening unrelated account files.
/// Only a missing WAL is normal; other metadata errors make the read unavailable.
fn fingerprint(db: &Path) -> io::Result<Fingerprint> {
    let mut wal = db.as_os_str().to_owned();
    wal.push("-wal");
    let wal = match stat(Path::new(&wal)) {
        Ok(stamp) => Some(stamp),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };
    Ok(Fingerprint {
        database: stat(db)?,
        wal,
    })
}

/// Reads at most the budget plus one overflow sentinel byte, failing rather than
/// returning truncated JSON when the input exceeds the budget.
fn bounded_read(reader: impl Read, max_bytes: usize) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader.take(max_bytes as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > max_bytes {
        return Err(io::Error::other("cache byte budget exceeded"));
    }
    Ok(bytes)
}

/// Attempts a nonblocking exclusive publication lock, held by the returned file.
/// A matching snapshot can still be reused on contention.
fn lock_cache(cache: &Path) -> io::Result<File> {
    if let Some(parent) = cache.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    options.mode(0o600);
    let file = options.open(cache.with_extension("lock"))?;
    // Contention must not delay collection or create competing snapshots.
    fs2::FileExt::try_lock_exclusive(&file)?;
    Ok(file)
}

/// Reuses an unchanged cache or reads a complete snapshot before publishing it.
/// Source or publication failures retain the last durable snapshot.
fn parse_with(db: &Path, cache: &Path) -> Vec<UnifiedMessage> {
    parse_reporting(db, cache, io::stderr())
}

/// Reports a failed read or publication once per shared scan.
fn parse_reporting(db: &Path, cache: &Path, mut status: impl Write) -> Vec<UnifiedMessage> {
    let cache_lock = lock_cache(cache);
    let saved = File::open(cache).ok().and_then(|file| {
        #[cfg(unix)]
        if file.metadata().ok()?.permissions().mode() & 0o077 != 0 {
            return None;
        }
        let bytes = bounded_read(file, MAX_CACHE_BYTES).ok()?;
        let snapshot: Snapshot = serde_json::from_slice(&bytes).ok()?;
        (snapshot.version == CACHE_VERSION).then_some(snapshot)
    });

    let fresh = (|| {
        let current = fingerprint(db).map_err(|e| e.to_string())?;
        if saved
            .as_ref()
            .is_some_and(|s| !s.needs_rescan && s.fingerprint == current)
        {
            // Size and mtime can stay unchanged when read access is revoked.
            let conn = open_readonly_sqlite(db).map_err(|e| e.to_string())?;
            conn.busy_timeout(Duration::from_millis(250))
                .map_err(|e| e.to_string())?;
            let mut probe = conn
                .prepare("SELECT rowid FROM llm_calls LIMIT 1")
                .map_err(|e| e.to_string())?;
            probe
                .query([])
                .and_then(|mut rows| rows.next().map(|_| ()))
                .map_err(|e| e.to_string())?;
            return Ok(None);
        }
        // Do not acknowledge a new result, including an empty ledger, until a
        // later source failure can recover that same snapshot.
        let _lock = cache_lock
            .as_ref()
            .map_err(|e| format!("cache lock unavailable: {e}"))?;
        let rows = read_db(db, PAGE_ROWS, MAX_SCAN_BYTES)?;
        let snapshot = Snapshot {
            version: CACHE_VERSION,
            needs_rescan: fingerprint(db).ok().as_ref() != Some(&current),
            fingerprint: current,
            rows,
        };
        save(cache, &snapshot).map_err(|e| format!("cache publication failed: {e}"))?;
        Ok::<_, String>(Some(snapshot))
    })();
    let snapshot = match fresh {
        Ok(Some(snapshot)) => Some(snapshot),
        Ok(None) => saved,
        Err(error) => {
            let _ = status.write_all(if saved.is_some() { STALE } else { UNAVAILABLE });
            warn!(%error, "DeepTutor collection failed; retaining last published snapshot if available");
            saved
        }
    };
    let namespace = js::path_namespace(db);
    snapshot
        .into_iter()
        .flat_map(|s| s.rows)
        .map(|row| to_message(row, &namespace))
        .collect()
}

/// Atomically replaces a cache within the byte budget, cleaning failed staging
/// writes. The caller must hold the cache lock to serialize publishers.
fn save(path: &Path, snapshot: &Snapshot) -> io::Result<()> {
    let nonce = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let temporary = path.with_extension(format!("{}.{nonce}.tmp", std::process::id()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let file = options.open(&temporary)?;
    let result = (|| {
        let mut writer = BufWriter::new(CacheWriter {
            file,
            remaining: MAX_CACHE_BYTES,
        });
        serde_json::to_writer(&mut writer, snapshot)?;
        writer.flush()?;
        writer.get_ref().file.sync_all()?;
        drop(writer);
        crate::fs_atomic::replace_file(&temporary, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

struct CacheWriter {
    file: File,
    remaining: usize,
}

impl Write for CacheWriter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > self.remaining {
            return Err(io::Error::other("cache byte budget exceeded"));
        }
        let written = self.file.write(bytes)?;
        self.remaining -= written;
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

/// Accepts nonnegative integer counters within JavaScript's safe integer range.
/// Missing or null optional counters mean zero; invalid required values reject
/// the row rather than silently undercount it.
fn count(usage: &Value, key: &str, required: bool) -> Option<i64> {
    match usage.get(key) {
        None | Some(Value::Null) if !required => Some(0),
        Some(value) => value.as_i64().filter(|n| (0..=MAX_SAFE_TOKENS).contains(n)),
        _ => None,
    }
}

/// Validates a native call and splits inclusive totals into disjoint buckets.
/// Unknown precision, inconsistent counters and invalid identities are omitted;
/// estimates never acquire measured timing. Session identity falls back to the
/// native turn, then call ID, without joining unrelated anonymous calls.
fn normalize(id: String, stamp: f64, session: String, turn: String, raw: &str) -> Option<Row> {
    if id.is_empty()
        || id.len() > 512
        || !stamp.is_finite()
        || !(0.0..253_402_300_799.0).contains(&stamp)
    {
        return None;
    }
    let usage: Value = serde_json::from_str(raw).ok()?;
    // Unknown precision is not provider-reported usage.
    let estimated = usage.get("estimated")?.as_bool()?;
    let model = usage.get("model")?.as_str()?.trim();
    let provider = usage.get("provider")?.as_str()?.trim();
    if model.is_empty() || provider.is_empty() || model.len() > 256 || provider.len() > 256 {
        return None;
    }
    let prompt = count(&usage, "prompt_tokens", true)?;
    let completion = count(&usage, "completion_tokens", true)?;
    let cached = count(&usage, "cache_read_input_tokens", false)?;
    let created = count(&usage, "cache_creation_input_tokens", false)?;
    let reasoning = count(&usage, "reasoning_tokens", false)?;
    if cached + created > prompt || reasoning > completion || prompt + completion == 0 {
        return None;
    }
    if let Some(total) = usage.get("total_tokens").filter(|v| !v.is_null()) {
        if total.as_i64()? != prompt.checked_add(completion)? {
            return None;
        }
    }
    let generation_ms = if estimated {
        None
    } else {
        usage
            .get("generation_seconds")
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite() && *n > 0.0 && *n < 86_400.0)
            .map(|n| (n * 1000.0).round() as i64)
            .filter(|n| *n > 0)
    };
    Some(Row {
        session: if !session.is_empty() {
            session
        } else if !turn.is_empty() {
            turn
        } else {
            id.clone()
        },
        id,
        model: model.to_owned(),
        provider: provider.to_owned(),
        timestamp: (stamp * 1000.0).round() as i64,
        estimated,
        tokens: TokenBreakdown {
            input: prompt - cached - created,
            output: completion - reasoning,
            cache_read: cached,
            cache_write: created,
            cache_write_1h: 0,
            reasoning,
        },
        generation_ms,
    })
}

/// Reads ordered pages through one read-only SQLite transaction, including WAL
/// commits. An oversized row fails the whole scan; malformed usage rows
/// are counted and omitted. A nonempty ledger with no usable rows fails the
/// scan. Valid calls are deduplicated and sorted in memory.
fn read_db(db: &Path, page_rows: i64, max_scan_bytes: usize) -> Result<Vec<Row>, String> {
    let conn = open_readonly_sqlite(db).map_err(|e| e.to_string())?;
    conn.busy_timeout(Duration::from_millis(250))
        .map_err(|e| e.to_string())?;
    conn.execute_batch("PRAGMA query_only=ON; BEGIN DEFERRED")
        .map_err(|e| e.to_string())?;
    // The official ledger is a rowid table. Seek by its native integer key
    // instead of repeatedly walking earlier pages with OFFSET.
    let mut statement = conn
        .prepare(
            "SELECT rowid, call_id, started_at, session_id, turn_id, usage_json
             FROM llm_calls WHERE rowid >= ? ORDER BY rowid LIMIT ?",
        )
        .map_err(|e| e.to_string())?;
    let mut output = Vec::new();
    let mut ids = HashSet::new();
    let mut skipped = 0usize;
    let mut bytes = 0usize;
    let mut next_rowid = Some(i64::MIN);
    while let Some(first_rowid) = next_rowid.take() {
        let mut cursor = statement
            .query([first_rowid, page_rows])
            .map_err(|e| e.to_string())?;
        while let Some(row) = cursor.next().map_err(|e| e.to_string())? {
            let rowid: i64 = row.get(0).map_err(|e| e.to_string())?;
            next_rowid = rowid.checked_add(1);
            let text = |index| {
                row.get_ref(index)
                    .map_err(|e| e.to_string())?
                    .as_str()
                    .map_err(|e| e.to_string())
            };
            // Check borrowed SQLite values before allocating strings or parsing
            // JSON; one oversized cell must not bypass the byte budget.
            let id = text(1)?;
            let stamp: f64 = row.get(2).map_err(|e| e.to_string())?;
            let session = text(3)?;
            let turn = text(4)?;
            let raw = text(5)?;
            let row_bytes = raw.len() + id.len() + session.len() + turn.len();
            if row_bytes > MAX_ROW_BYTES || raw.len() > MAX_JSON_BYTES {
                return Err("row byte budget exceeded".into());
            }
            bytes = bytes.saturating_add(row_bytes + std::mem::size_of::<Row>());
            if bytes > max_scan_bytes {
                return Err("scan byte budget exceeded".into());
            }
            if let Some(normalized) = normalize(id.into(), stamp, session.into(), turn.into(), raw)
            {
                if ids.insert(normalized.id.clone()) {
                    output.push(normalized);
                }
            } else {
                skipped += 1;
            }
        }
    }
    if skipped > 0 && output.is_empty() {
        return Err(format!("no usable usage rows ({skipped} omitted)"));
    }
    if skipped > 0 {
        warn!(
            skipped,
            "DeepTutor rows omitted: invalid counters or unknown precision"
        );
    }
    output.sort_unstable_by(|a, b| (a.timestamp, &a.id).cmp(&(b.timestamp, &b.id)));
    Ok(output)
}

/// Assigns the precision partition while preserving a precision-independent
/// native dedup key. Namespaces separate ledgers; unpriced provider identities
/// prevent inferred API charges for estimates and known subscription providers.
fn to_message(row: Row, namespace: &str) -> UnifiedMessage {
    // DeepTutor records either the configured binding or the provider class.
    let provider = if row.estimated
        || matches!(
            row.provider.to_ascii_lowercase().as_str(),
            "openai_codex"
                | "openaicodexprovider"
                | "github_copilot"
                | "githubcopilotprovider"
                | "codebuddy"
                | "codebuddyhttpprovider"
                | "codebuddyprovider"
                | "volcengine_coding_plan"
                | "byteplus_coding_plan"
        ) {
        format!("unpriced:{}", row.provider)
    } else {
        row.provider.clone()
    };
    let mut message = UnifiedMessage::new_with_dedup(
        if row.estimated {
            ESTIMATED_CLIENT_ID
        } else {
            CLIENT_ID
        },
        row.model,
        provider,
        format!("{}@{}", row.session, namespace),
        row.timestamp,
        row.tokens,
        0.0,
        Some(format!("deeptutor:{namespace}:{}", row.id)),
    )
    .with_billing(Some(&row.provider), BillingIdentityOrigin::ExplicitRecord);
    message.performance_timing = Some(
        row.generation_ms
            .map_or(PerformanceTiming::Unavailable, PerformanceTiming::Duration),
    );
    message
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::{params, Connection};
    use serde_json::json;

    /// Builds synthetic inclusive counters with cache and reasoning overlap.
    fn usage(estimated: bool) -> Value {
        json!({"model":"fixture-model","provider":"openai_codex","estimated":estimated,
            "prompt_tokens":120,"completion_tokens":30,"total_tokens":150,
            "cache_read_input_tokens":40,"cache_creation_input_tokens":10,"reasoning_tokens":5,
            "generation_seconds":2.5})
    }
    /// Normalizes a fixture with stable identity and fractional-second timing.
    fn row(value: Value) -> Option<Row> {
        normalize(
            "call-1".into(),
            1_792_368_000.125,
            "session-1".into(),
            "turn-1".into(),
            &value.to_string(),
        )
    }
    /// Creates a minimal local usage schema without any real account content.
    fn fixture(db: &Path) -> Connection {
        let conn = Connection::open(db).unwrap();
        conn.execute_batch("CREATE TABLE llm_calls (call_id TEXT PRIMARY KEY, started_at REAL, session_id TEXT, turn_id TEXT, source TEXT, usage_json TEXT);").unwrap();
        conn
    }
    /// Inserts a synthetic call with an explicitly chosen precision partition.
    fn insert(conn: &Connection, id: &str, estimated: bool) {
        conn.execute(
            "INSERT INTO llm_calls VALUES (?,1792368000,'session-1','turn-1','fixture',?)",
            params![id, usage(estimated).to_string()],
        )
        .unwrap();
    }

    #[test]
    fn splits_cache_and_reasoning_once_and_preserves_identity() {
        let message = to_message(row(usage(false)).unwrap(), "fixture");
        assert_eq!(message.client, CLIENT_ID);
        assert_eq!(message.timestamp, 1_792_368_000_125);
        assert_eq!(message.session_id, "session-1@fixture");
        assert_eq!(
            message.dedup_key.as_deref(),
            Some("deeptutor:fixture:call-1")
        );
        assert_eq!(
            (
                message.tokens.input,
                message.tokens.output,
                message.tokens.cache_read,
                message.tokens.cache_write,
                message.tokens.reasoning
            ),
            (70, 25, 40, 10, 5)
        );
        assert_eq!(message.performance_duration_ms(), Some(2500));
        assert!(message.provider_id.starts_with("unpriced:"));
    }
    #[test]
    fn estimates_have_a_separate_partition_and_no_measured_throughput() {
        let message = to_message(row(usage(true)).unwrap(), "fixture");
        assert_eq!(message.client, ESTIMATED_CLIENT_ID);
        assert_eq!(message.performance_duration_ms(), None);
        assert!(message.provider_id.starts_with("unpriced:"));
    }
    #[test]
    fn rejects_unknown_precision_and_inconsistent_counters() {
        for (key, value) in [
            ("estimated", Value::Null),
            ("prompt_tokens", json!(-1)),
            ("completion_tokens", json!(1.5)),
            ("total_tokens", json!(999)),
            ("cache_read_input_tokens", json!(130)),
            ("reasoning_tokens", json!(31)),
        ] {
            let mut input = usage(false);
            input[key] = value;
            assert!(row(input).is_none(), "{key}");
        }
        assert!(normalize(
            "x".into(),
            f64::INFINITY,
            "".into(),
            "".into(),
            &usage(false).to_string()
        )
        .is_none());
    }
    #[test]
    fn subscription_providers_keep_reported_usage_without_an_api_price() {
        for provider in [
            "openai_codex",
            "OpenAICodexProvider",
            "github_copilot",
            "GitHubCopilotProvider",
            "codebuddy",
            "CodeBuddyHTTPProvider",
            "CodeBuddyProvider",
            "volcengine_coding_plan",
            "byteplus_coding_plan",
        ] {
            let mut input = usage(false);
            input["provider"] = json!(provider);
            let message = to_message(row(input).unwrap(), "fixture");
            assert_eq!(message.client, CLIENT_ID);
            assert_eq!(message.tokens.total(), 150);
            assert_eq!(message.provider_id, format!("unpriced:{provider}"));
        }
    }
    #[test]
    fn empty_sessions_use_distinct_native_call_ids() {
        let normalized = normalize(
            "call-2".into(),
            1234.0,
            "".into(),
            "".into(),
            &usage(false).to_string(),
        )
        .unwrap();
        assert_eq!(normalized.session, "call-2");
    }
    #[test]
    fn explicit_paths_only_and_foreign_home_scans_ignore_host_env() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().to_string_lossy().to_string();
        let db = temp
            .path()
            .join("custom.sqlite3")
            .to_string_lossy()
            .to_string();
        assert_eq!(
            configured_path(true, Some(db.clone()), Some(home.clone())),
            Some(PathBuf::from(&db))
        );
        assert_eq!(
            configured_path(true, None, Some(home.clone())),
            Some(temp.path().join("data/user/usage.sqlite3"))
        );
        assert!(configured_path(false, Some(db), Some(home)).is_none());
        assert!(configured_path(
            true,
            Some("relative.db".into()),
            Some(temp.path().to_string_lossy().into())
        )
        .is_none());
        assert!(configured_path(true, None, None).is_none());
    }
    #[test]
    fn ledger_scan_is_readonly_and_reported_estimated_are_disjoint() {
        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("usage.sqlite3");
        let cache = temp.path().join("cache.json");
        let conn = fixture(&db);
        insert(&conn, "a", false);
        insert(&conn, "b", true);
        drop(conn);
        let before = std::fs::read(&db).unwrap();
        let messages = parse_with(&db, &cache);
        let (exact, estimated): (Vec<_>, Vec<_>) = messages
            .iter()
            .partition(|message| message.client == CLIENT_ID);
        assert_eq!((exact.len(), estimated.len()), (1, 1));
        assert_ne!(exact[0].dedup_key, estimated[0].dedup_key);
        assert_eq!(std::fs::read(&db).unwrap(), before);
        let cache_before = std::fs::metadata(&cache).unwrap().modified().unwrap();
        assert_eq!(parse_with(&db, &cache), messages);
        assert_eq!(
            std::fs::metadata(&cache).unwrap().modified().unwrap(),
            cache_before
        );
    }
    #[test]
    fn wal_commits_refresh_and_corruption_retains_last_complete_read() {
        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("usage.sqlite3");
        let cache = temp.path().join("cache.json");
        let conn = fixture(&db);
        conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;")
            .unwrap();
        insert(&conn, "a", false);
        assert_eq!(parse_with(&db, &cache).len(), 1);
        insert(&conn, "b", false);
        let full = parse_with(&db, &cache);
        assert_eq!(full.len(), 2);
        drop(conn);
        std::fs::write(&db, b"damaged database fixture").unwrap();
        assert_eq!(parse_with(&db, &cache), full);
    }
    #[test]
    fn reads_all_pages_even_when_a_page_contains_only_invalid_rows() {
        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("usage.sqlite3");
        let conn = fixture(&db);
        insert(&conn, "a", false);
        insert(&conn, "b", false);
        insert(&conn, "c", false);
        conn.execute("UPDATE llm_calls SET usage_json='{}' WHERE call_id='b'", [])
            .unwrap();
        let ids: Vec<_> = read_db(&db, 1, MAX_SCAN_BYTES)
            .unwrap()
            .into_iter()
            .map(|row| row.id)
            .collect();
        assert_eq!(ids, ["a", "c"]);
    }

    #[test]
    fn scan_budget_spans_pages_without_publishing_a_prefix() {
        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("usage.sqlite3");
        let conn = fixture(&db);
        insert(&conn, "a", false);
        let limit = std::mem::size_of::<Row>() + usage(false).to_string().len() + 22;
        assert_eq!(read_db(&db, 1, limit).unwrap().len(), 1);
        insert(&conn, "b", false);
        assert_eq!(
            read_db(&db, 1, limit).unwrap_err(),
            "scan byte budget exceeded"
        );
    }

    #[cfg(unix)]
    #[test]
    fn warm_cache_marks_a_ledger_that_lost_read_access_stale() {
        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("usage.sqlite3");
        let cache = temp.path().join("cache.json");
        let conn = fixture(&db);
        insert(&conn, "a", false);
        let snapshot = parse_with(&db, &cache);
        std::fs::set_permissions(&db, std::fs::Permissions::from_mode(0o000)).unwrap();
        // Privileged test runners can still read mode-000 files.
        if File::open(&db).is_err() {
            let mut status = Vec::new();
            assert_eq!(parse_reporting(&db, &cache, &mut status), snapshot);
            assert_eq!(status, STALE);
        }
    }

    #[cfg(unix)]
    #[test]
    fn cache_and_lock_are_private() {
        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("usage.sqlite3");
        let cache = temp.path().join("cache.json");
        let conn = fixture(&db);
        insert(&conn, "a", false);
        assert_eq!(parse_with(&db, &cache).len(), 1);
        for path in [cache.clone(), cache.with_extension("lock")] {
            assert_eq!(
                std::fs::metadata(path).unwrap().permissions().mode() & 0o077,
                0
            );
        }
    }

    #[test]
    fn source_status_distinguishes_stale_and_unavailable_from_a_valid_empty_ledger() {
        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("private-account.sqlite3");
        let cache = temp.path().join("cache.json");
        let mut status = Vec::new();
        assert!(parse_reporting(&db, &cache, &mut status).is_empty());
        assert_eq!(status, b"TOKSCALE_DEEPTUTOR_STATUS=unavailable\n");

        status.clear();
        let conn = fixture(&db);
        assert!(parse_reporting(&db, &cache, &mut status).is_empty());
        assert!(parse_reporting(&db, &cache, &mut status).is_empty());
        assert!(status.is_empty());
        insert(&conn, "a", false);
        insert(&conn, "b", true);
        let complete = parse_reporting(&db, &cache, &mut status);
        assert_eq!(complete.len(), 2);
        assert!(status.is_empty());
        drop(conn);

        std::fs::write(&db, b"invalid ledger").unwrap();
        assert_eq!(parse_reporting(&db, &cache, &mut status), complete);
        assert_eq!(status, b"TOKSCALE_DEEPTUTOR_STATUS=stale\n");
    }

    #[test]
    fn temporarily_missing_ledger_retains_last_complete_read() {
        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("usage.sqlite3");
        let cache = temp.path().join("cache.json");
        let conn = fixture(&db);
        insert(&conn, "a", false);
        drop(conn);
        let complete = parse_with(&db, &cache);
        assert_eq!(complete.len(), 1);
        std::fs::rename(&db, temp.path().join("offline.sqlite3")).unwrap();
        assert_eq!(parse_with(&db, &cache), complete);
    }

    #[test]
    fn reported_replacement_moves_one_call_without_duplicate_or_stale_partition() {
        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("usage.sqlite3");
        let cache = temp.path().join("cache.json");
        let conn = fixture(&db);
        conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;")
            .unwrap();
        insert(&conn, "a", true);
        let estimated = parse_with(&db, &cache);
        assert_eq!(estimated.len(), 1);
        assert_eq!(estimated[0].client, ESTIMATED_CLIENT_ID);
        conn.execute(
            "UPDATE llm_calls SET usage_json=? WHERE call_id='a'",
            [usage(false).to_string()],
        )
        .unwrap();
        let reported = parse_with(&db, &cache);
        assert_eq!(reported.len(), 1);
        assert_eq!(reported[0].client, CLIENT_ID);
        assert_eq!(reported[0].dedup_key, estimated[0].dedup_key);
        assert_eq!(reported[0].tokens, estimated[0].tokens);
        assert_eq!(parse_with(&db, &cache), reported);
    }

    #[test]
    fn valid_empty_ledger_clears_old_usage_but_invalid_schema_does_not() {
        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("usage.sqlite3");
        let cache = temp.path().join("cache.json");
        let conn = fixture(&db);
        insert(&conn, "a", false);
        let complete = parse_with(&db, &cache);
        conn.execute_batch("ALTER TABLE llm_calls RENAME TO unavailable;")
            .unwrap();
        assert_eq!(parse_with(&db, &cache), complete);
        conn.execute_batch("ALTER TABLE unavailable RENAME TO llm_calls; DELETE FROM llm_calls;")
            .unwrap();
        assert!(parse_with(&db, &cache).is_empty());
        assert!(parse_with(&db, &cache).is_empty());
    }

    #[test]
    fn a_nonempty_ledger_with_no_usable_rows_does_not_replace_the_cache() {
        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("usage.sqlite3");
        let cache = temp.path().join("cache.json");
        let conn = fixture(&db);
        insert(&conn, "a", false);
        insert(&conn, "b", true);
        let mut missing_precision = usage(false);
        missing_precision
            .as_object_mut()
            .unwrap()
            .remove("estimated");
        let missing_precision = missing_precision.to_string();
        conn.execute(
            "UPDATE llm_calls SET usage_json=? WHERE call_id='a'",
            [&missing_precision],
        )
        .unwrap();
        let mut status = Vec::new();
        let complete = parse_reporting(&db, &cache, &mut status);
        assert_eq!(complete.len(), 1);
        assert_eq!(complete[0].client, ESTIMATED_CLIENT_ID);
        assert!(status.is_empty());
        let cached_bytes = std::fs::read(&cache).unwrap();

        conn.execute(
            "UPDATE llm_calls SET usage_json=? WHERE call_id='b'",
            [&missing_precision],
        )
        .unwrap();
        assert_eq!(parse_reporting(&db, &cache, &mut status), complete);
        assert_eq!(status, STALE);
        assert_eq!(std::fs::read(&cache).unwrap(), cached_bytes);

        let cold_cache = temp.path().join("cold-cache.json");
        status.clear();
        assert!(parse_reporting(&db, &cold_cache, &mut status).is_empty());
        assert_eq!(status, UNAVAILABLE);
        assert!(!cold_cache.exists());

        conn.execute_batch("DELETE FROM llm_calls;").unwrap();
        status.clear();
        assert!(parse_reporting(&db, &cache, &mut status).is_empty());
        assert!(status.is_empty());
    }

    #[test]
    fn oversized_cell_retains_complete_cache_instead_of_truncating() {
        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("usage.sqlite3");
        let cache = temp.path().join("cache.json");
        let conn = fixture(&db);
        insert(&conn, "a", false);
        let complete = parse_with(&db, &cache);
        let cached_bytes = std::fs::read(&cache).unwrap();
        insert(&conn, "b", false);
        conn.execute(
            "UPDATE llm_calls SET usage_json=? WHERE call_id='b'",
            ["x".repeat(MAX_JSON_BYTES + 1)],
        )
        .unwrap();
        let mut status = Vec::new();
        assert_eq!(parse_reporting(&db, &cache, &mut status), complete);
        assert_eq!(status, STALE);
        assert_eq!(std::fs::read(&cache).unwrap(), cached_bytes);
    }

    #[test]
    fn cache_reads_stop_at_budget_and_invalid_cache_is_rebuilt() {
        let mut reader = io::Cursor::new(vec![b'x'; 1024]);
        assert!(bounded_read(&mut reader, 4).is_err());
        assert_eq!(
            reader.position(),
            5,
            "must not read an oversized cache to its end"
        );
        assert_eq!(bounded_read(io::Cursor::new(b"1234"), 4).unwrap(), b"1234");

        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("usage.sqlite3");
        let cache = temp.path().join("cache.json");
        let conn = fixture(&db);
        insert(&conn, "a", false);
        let complete = parse_with(&db, &cache);
        std::fs::write(&cache, b"{truncated cache").unwrap();
        assert_eq!(parse_with(&db, &cache), complete);
        let restored: Snapshot = serde_json::from_slice(&std::fs::read(&cache).unwrap()).unwrap();
        assert_eq!(restored.rows.len(), 1);
    }

    #[test]
    fn only_an_empty_snapshot_published_under_lock_clears_the_fallback() {
        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("usage.sqlite3");
        let cache = temp.path().join("cache.json");
        let conn = fixture(&db);
        insert(&conn, "a", false);
        let saved = parse_with(&db, &cache);
        assert_eq!(saved.len(), 1);
        let cached_bytes = std::fs::read(&cache).unwrap();
        let lock = lock_cache(&cache).unwrap();
        conn.execute("DELETE FROM llm_calls", []).unwrap();
        let mut status = Vec::new();
        assert_eq!(parse_reporting(&db, &cache, &mut status), saved);
        assert_eq!(status, STALE);
        assert_eq!(std::fs::read(&cache).unwrap(), cached_bytes);
        drop(lock);
        status.clear();
        assert!(parse_reporting(&db, &cache, &mut status).is_empty());
        assert!(status.is_empty());
        drop(conn);
        std::fs::remove_file(&db).unwrap();
        assert!(parse_reporting(&db, &cache, &mut status).is_empty());
        assert_eq!(status, STALE);
    }

    #[test]
    fn an_unwritable_cache_does_not_acknowledge_a_snapshot() {
        let temp = tempfile::tempdir().unwrap();
        let db = temp.path().join("usage.sqlite3");
        let conn = fixture(&db);
        insert(&conn, "a", false);
        let invalid_parent = temp.path().join("not-a-directory");
        std::fs::write(&invalid_parent, b"fixture").unwrap();
        let mut status = Vec::new();
        assert!(parse_reporting(&db, &invalid_parent.join("cache.json"), &mut status).is_empty());
        assert_eq!(status, UNAVAILABLE);
        assert_eq!(std::fs::read(&invalid_parent).unwrap(), b"fixture");
    }
}
