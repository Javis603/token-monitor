//! MiniMax Code session history, supplementing upstream's `mcode` client.
//!
//! Upstream reads headless captures and explicitly configured runtime stores.
//! Discover other local stores automatically. The CLI and desktop app both
//! write sessions through the shared local runtime to
//! `<data-dir>/v2/sessions/<yyyy>/<mm>/<dd>/<dir>/`:
//!
//! - `manifest.json` names the Session.
//! - `messages.jsonl` is the active history: one envelope per message, whose
//!   assistant messages carry Pi `usage` and the model that answered.
//! - `snapshots/g<generation>--<id>.jsonl` is the whole active history as it
//!   was before each compaction. Compaction keeps the identity of every message
//!   it retains, so a message id is counted once across the chain. Modern
//!   manifests use the runtime reader's validated parent links. Only older
//!   manifests without this layout use the directory listing.
//!
//! The runtime also projects usage into SQLite `local_runtime_token_usage`
//! with split cache buckets and `"<provider>/<model>"` for main turns and
//! advisor calls (`tool`, `proactive`, and `final` review modes), though early
//! releases left `model` empty. Main turns come from `messages.jsonl`;
//! `local_runtime_token_usage` supplements advisor calls after subtracting
//! main-model rows already present in `messages.jsonl`, across copies of the
//! same session in scanned stores. Advisor tool results
//! supply usage missing from SQLite, including older stores with empty models.
//!
//! A turn that upstream already counted from a headless capture is skipped
//! for main-model assistant rows; advisor calls under that turn stay counted.
//! Captured calls also cover matching SQLite rows if history is unavailable.
//! What upstream counted is taken from its lane's own output, recorded right
//! after it parsed, never by reading the captures again.
//!
//! History files hold whole conversations, tool output included, and Token
//! Monitor scans several times a minute, so the usage rows of each file are
//! cached by length and mtime, per scanned home, and a file is reparsed only
//! when it changes. A read that fails or
//! races a write is never cached. Legacy files can serve a previous read.
//! A failed modern chain is discarded as a unit.

use super::{js, Scope};
use crate::sessions::mcode::runtime;
use crate::sessions::utils::{open_readonly_sqlite_snapshot, sqlite_for_each_row_on, SqliteScan};
use crate::sessions::{normalize_workspace_key, workspace_label_from_key, UnifiedMessage};
use crate::TokenBreakdown;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const CLIENT_ID: &str = "mcode";
const CACHE_VERSION: u32 = 5;
const SESSIONS_PATH: &str = "v2/sessions";
const SESSION_DEPTH: usize = 4;
const ACTIVE_HISTORY: &str = "messages.jsonl";
const SNAPSHOTS_DIR: &str = "snapshots";

const ENV_OVERRIDES: [&str; 2] = ["MINIMAX_DATA_DIR", "MAVIS_DATA_DIR"];
/// The current default data directory and the one earlier releases used. A
/// selected profile appends `-<profile>` to either.
const DATA_DIR_BASENAMES: [&str; 2] = [".minimax", ".mavis"];

/// Data directories to read, in the order MiniMax Code would choose them.
///
/// A non-empty override replaces the home directories, as it does for MiniMax
/// Code itself; extra `mcode:` data directories from `TOKSCALE_EXTRA_DIRS` are
/// appended afterward so the original and a relocated store are read together.
/// Both environment inputs are ignored when targeting another home (`--home`).
/// Otherwise every default and profile directory under the home is read, since
/// the desktop app and each profile can write to a different one.
pub fn data_dirs(home_dir: &str, use_env_roots: bool) -> Vec<PathBuf> {
    let mut dirs = if use_env_roots {
        ENV_OVERRIDES
            .iter()
            .find_map(|name| non_empty(std::env::var(name).ok()))
            .map(|dir| vec![PathBuf::from(dir)])
            .unwrap_or_else(|| named_data_dirs(Path::new(home_dir)))
    } else {
        named_data_dirs(Path::new(home_dir))
    };
    if use_env_roots {
        if let Some(extra) = non_empty(std::env::var("TOKSCALE_EXTRA_DIRS").ok()) {
            let enabled = HashSet::from([crate::ClientId::Mcode]);
            for (_, path) in crate::scanner::parse_extra_dirs(&extra, &enabled) {
                dirs.push(PathBuf::from(path));
            }
        }
    }
    dirs
}

pub(crate) fn runtime_session_roots(home_dir: &str, use_env_roots: bool) -> HashSet<PathBuf> {
    data_dirs(home_dir, use_env_roots)
        .into_iter()
        .filter_map(|dir| std::fs::canonicalize(dir.join(SESSIONS_PATH)).ok())
        .collect()
}

/// Runtime history follows the store layout, even when an extra scan root
/// exposes both store files and genuine headless captures.
pub(crate) fn is_runtime_history(path: &Path, resolved: &Path, roots: &HashSet<PathBuf>) -> bool {
    if roots.is_empty() {
        return false;
    }
    matches_history_layout(resolved, |_, root| roots.contains(root))
        || (path != resolved
            && matches_history_layout(path, |session_dir, root| {
                // The store reader follows history-file links but skips
                // directory links when discovering sessions below its root.
                std::fs::canonicalize(root).is_ok_and(|root| roots.contains(&root))
                    && session_dir
                        .ancestors()
                        .take(SESSION_DEPTH)
                        .all(|dir| std::fs::symlink_metadata(dir).is_ok_and(|meta| meta.is_dir()))
            }))
}

fn matches_history_layout(path: &Path, owns_session: impl Fn(&Path, &Path) -> bool) -> bool {
    let Some(parent) = path.parent() else {
        return false;
    };
    let in_store = |session_dir: &Path| {
        session_dir
            .ancestors()
            .nth(SESSION_DEPTH)
            .is_some_and(|root| owns_session(session_dir, root))
    };
    (path.file_name().is_some_and(|name| name == ACTIVE_HISTORY) && in_store(parent))
        || (path.extension().is_some_and(|ext| ext == "jsonl")
            && parent.file_name().is_some_and(|name| name == SNAPSHOTS_DIR)
            && parent.parent().is_some_and(in_store))
}

/// Default and profile data directories directly under `root`.
fn named_data_dirs(root: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = DATA_DIR_BASENAMES
        .iter()
        .map(|name| root.join(name))
        .collect();
    let mut profiles: Vec<PathBuf> = std::fs::read_dir(root)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|entry| {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            DATA_DIR_BASENAMES.iter().any(|base| {
                name.strip_prefix(base)
                    .and_then(|rest| rest.strip_prefix('-'))
                    .is_some_and(|profile| !profile.is_empty())
            })
        })
        .map(|entry| entry.path())
        .collect();
    profiles.sort();
    dirs.extend(profiles);
    dirs
}

/// One assistant message with usage, as extracted from a history file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Row {
    message_id: String,
    turn_id: String,
    advisor_result: bool,
    provider: String,
    model: String,
    timestamp: i64,
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
    reasoning: i64,
}

type AssistantUsageKey = (String, i64, i64, i64, i64, i64);

impl Row {
    fn usage_buckets(&self) -> UsageBuckets {
        [self.input, self.output, self.cache_read, self.cache_write]
    }

    fn assistant_usage_key(&self) -> AssistantUsageKey {
        (
            self.turn_id.clone(),
            self.timestamp,
            self.input,
            self.output,
            self.cache_read,
            self.cache_write,
        )
    }
}

/// File length and mtime.
type Fingerprint = (u64, u128);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct CachedFile {
    fingerprint: Fingerprint,
    rows: Vec<Row>,
}

#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
struct Cache {
    version: u32,
    /// Keyed by history file path.
    files: BTreeMap<String, CachedFile>,
}

#[derive(Eq, Hash, PartialEq)]
struct AdvisorUsageKey {
    session: String,
    turn: String,
    provider: String,
    model: String,
    input_with_cache: i64,
    output: i64,
}

impl AdvisorUsageKey {
    fn new(session: &str, row: &Row) -> Self {
        Self {
            session: session.to_string(),
            turn: row.turn_id.clone(),
            provider: row.provider.clone(),
            model: row.model.clone(),
            input_with_cache: row
                .input
                .saturating_add(row.cache_read)
                .saturating_add(row.cache_write),
            output: row.output,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CaptureModelKey {
    turn: String,
    provider: String,
    model: String,
}

impl CaptureModelKey {
    fn from_row(row: &Row) -> Self {
        Self {
            turn: row.turn_id.clone(),
            provider: row.provider.clone(),
            model: row.model.clone(),
        }
    }
}

type UsageBuckets = [i64; 4];

fn add_buckets(total: &mut UsageBuckets, buckets: UsageBuckets) {
    for (total, value) in total.iter_mut().zip(buckets) {
        *total = total.saturating_add(value);
    }
}

#[derive(Debug, Clone, Default)]
struct CaptureUsage {
    remaining: HashMap<UsageBuckets, usize>,
    captured_total: UsageBuckets,
    projected_total: UsageBuckets,
    projected_count: usize,
}

#[derive(Debug, Clone, Default)]
pub(super) struct CapturedUsage(HashMap<String, HashMap<CaptureModelKey, CaptureUsage>>);

impl CapturedUsage {
    pub(super) fn from_messages(messages: &[UnifiedMessage]) -> Self {
        let is_capture = |message: &UnifiedMessage| {
            message.client == CLIENT_ID && message.agent.as_deref() == Some("headless")
        };
        let sessions: HashSet<_> = messages
            .iter()
            .filter(|message| is_capture(message))
            .map(|message| message.session_id.as_str())
            .collect();
        let mut result = Self::default();
        if sessions.is_empty() {
            return result;
        }
        // The local-client hook receives raw rows. Reuse upstream's selection
        // within captured sessions so both hooks supply the same evidence.
        let mut seen = HashSet::new();
        let candidates = messages
            .iter()
            .filter(|message| {
                message.client == CLIENT_ID && sessions.contains(message.session_id.as_str())
            })
            .filter(|message| crate::should_keep_deduped_message(&mut seen, message))
            .cloned()
            .collect();
        for message in crate::sessions::mcode::runtime::reconcile(candidates) {
            if !is_capture(&message) {
                continue;
            }
            let Some((session, turn)) = message.dedup_key.as_deref().and_then(headless_turn) else {
                continue;
            };
            let key = CaptureModelKey {
                turn,
                provider: message.provider_id.to_string(),
                model: message.model_id.to_string(),
            };
            let tokens = &message.tokens;
            let buckets = [
                tokens.input,
                tokens.output,
                tokens.cache_read,
                tokens.cache_write,
            ];
            let usage = result.0.entry(session).or_default().entry(key).or_default();
            *usage.remaining.entry(buckets).or_default() += 1;
            add_buckets(&mut usage.captured_total, buckets);
        }
        result
    }

    fn record_projection(&mut self, session: &str, row: &Row) {
        let buckets = row.usage_buckets();
        if buckets == [0; 4] {
            return;
        }
        if let Some(usage) = self
            .0
            .get_mut(session)
            .and_then(|models| models.get_mut(&CaptureModelKey::from_row(row)))
        {
            add_buckets(&mut usage.projected_total, buckets);
            usage.projected_count += 1;
        }
    }

    fn covers_projection(&self, session: &str, row: &Row) -> bool {
        // An exec.completed capture can aggregate multiple calls. Compare all
        // distinct projections for the model and turn, never a guessed subset.
        row.usage_buckets() != [0; 4]
            && self
                .0
                .get(session)
                .and_then(|models| models.get(&CaptureModelKey::from_row(row)))
                .is_some_and(|usage| {
                    usage.projected_count > 1
                        && usage.captured_total == usage.projected_total
                        && usage.remaining.values().any(|count| *count > 0)
                })
    }

    fn consume(&mut self, session: &str, row: &Row) -> bool {
        // Capture timestamps can describe the completed turn rather than the
        // assistant call. Require the same turn, provider, model and buckets.
        let Some(count) = self
            .0
            .get_mut(session)
            .and_then(|models| models.get_mut(&CaptureModelKey::from_row(row)))
            .and_then(|usage| usage.remaining.get_mut(&row.usage_buckets()))
            .filter(|count| **count > 0)
        else {
            return false;
        };
        *count -= 1;
        true
    }
}

#[derive(Default)]
struct UsageMessages {
    messages: Vec<UnifiedMessage>,
    seen: HashSet<String>,
    assistant_counts: HashMap<String, HashMap<AssistantUsageKey, usize>>,
    captures: CapturedUsage,
    sqlite_advisors: HashMap<AdvisorUsageKey, usize>,
    history_advisors: Vec<(AdvisorUsageKey, UnifiedMessage)>,
}

impl UsageMessages {
    fn finish(self) -> Vec<UnifiedMessage> {
        let Self {
            mut messages,
            mut sqlite_advisors,
            history_advisors,
            ..
        } = self;
        // The tool result folds cache buckets into input and is recorded later
        // than the usage projection. Match counts within a turn, including
        // across copied stores, so two equal calls still count twice.
        for (key, message) in history_advisors {
            if let Some(count) = sqlite_advisors.get_mut(&key).filter(|count| **count > 0) {
                *count -= 1;
            } else {
                messages.push(message);
            }
        }
        messages
    }
}

pub fn parse(scope: &Scope) -> Vec<UnifiedMessage> {
    // One cache per scanned home: a host scan and a `--home` (WSL) scan visit
    // different files, and sharing one cache would evict each other's rows.
    let namespace = js::path_namespace(Path::new(scope.home_dir));
    let cache_path = crate::paths::get_cache_dir()
        .join("token-monitor")
        .join(format!("mcode-{namespace}.json"));
    parse_with(scope, &cache_path)
}

fn parse_with(scope: &Scope, cache_path: &Path) -> Vec<UnifiedMessage> {
    let loaded = load_cache(cache_path);
    let mut next = Cache {
        version: CACHE_VERSION,
        ..Cache::default()
    };
    let captured: HashSet<(String, String)> = scope
        .counted
        .dedup_keys(CLIENT_ID)
        .iter()
        .filter_map(|key| headless_turn(key))
        .collect();
    let captured_sessions: HashSet<_> = captured
        .iter()
        .map(|(session, _)| session.as_str())
        .collect();
    // An explicit v2/sessions root selects the upstream manifest reader.
    // Never fall through to the legacy store for a rejected snapshot chain.
    let mut seen_roots: HashSet<_> = crate::scanner::extra_scan_paths_for(
        scope.scanner_settings,
        &HashSet::from([crate::ClientId::Mcode]),
    )
    .into_iter()
    .filter(|(_, root)| root.ends_with("v2/sessions"))
    .filter_map(|(_, root)| std::fs::canonicalize(root).ok())
    .collect();
    let mut messages = UsageMessages {
        captures: scope.counted.mcode_captures.clone(),
        ..UsageMessages::default()
    };
    let mut projections = Vec::new();
    for data_dir in data_dirs(scope.home_dir, scope.use_env_roots) {
        let sessions_root = data_dir.join(SESSIONS_PATH);
        // `.mavis` is often a link to `.minimax`; read each store once.
        let Ok(canonical) = std::fs::canonicalize(&sessions_root) else {
            continue;
        };
        if !seen_roots.insert(canonical) {
            continue;
        }
        let (metadata, mut usage) = runtime_db(&data_dir);
        for session_dir in session_dirs(&sessions_root) {
            let manifest_path = session_dir.join("manifest.json");
            let Some(manifest) = read_manifest(&manifest_path) else {
                continue;
            };
            let session_id = manifest.session_id;
            let session = metadata.get(&session_id).cloned().unwrap_or_default();
            if manifest.layout.as_deref() == Some("v2-final-dated-session") {
                let mut history = LinkedHistory {
                    loaded: &loaded,
                    files: Vec::new(),
                };
                // A broken chain invalidates only history. SQLite can still
                // supply usage not covered by captures or other stores.
                if runtime::history(&manifest_path, Some(&mut history)).is_some() {
                    let rows = history.files.into_iter().rev().flat_map(|(key, file)| {
                        let rows = file.rows.clone();
                        next.files.insert(key, file);
                        rows
                    });
                    // A legacy assistant row without a turn ID cannot be matched to a capture.
                    let has_capture = captured_sessions.contains(session_id.as_str());
                    let rows = rows.filter(|row| {
                        !has_capture || row.advisor_result || !row.turn_id.is_empty()
                    });
                    append_history(&session_id, &session, rows, &captured, &mut messages);
                }
            } else {
                let rows = history_files(&session_dir)
                    .into_iter()
                    .flat_map(|path| cached_rows(&path, &loaded, &mut next));
                append_history(&session_id, &session, rows, &captured, &mut messages);
            }
            if let Some(mut db_rows) = usage.remove(&session_id) {
                db_rows.retain(|row| {
                    // Copies of a projection contribute only one set of tokens.
                    if !messages.seen.insert(projection_key(&session_id, row)) {
                        return false;
                    }
                    messages.captures.record_projection(&session_id, row);
                    true
                });
                projections.push((session_id, session, db_rows));
            }
        }
    }
    // Rewrite only on a change; most scans find every file unchanged.
    if next != loaded {
        save_cache(cache_path, &next);
    }
    // All copies contribute their history before any SQLite row is classified.
    for (session_id, session, rows) in projections {
        append_projection(&session_id, &session, rows, &mut messages);
    }
    messages.finish()
}

/// Read the session and turn from the upstream JSON tuple. Older cached
/// captures put the turn (which can contain colons) before five counters.
fn headless_turn(key: &str) -> Option<(String, String)> {
    let rest = key.strip_prefix("mcode:")?;
    if rest.starts_with('[') {
        let (session, turn, _): (String, String, serde::de::IgnoredAny) =
            serde_json::from_str(rest).ok()?;
        return Some((session, turn));
    }
    let mut fields = rest.rsplitn(6, ':');
    for _ in 0..5 {
        fields.next()?.parse::<i64>().ok()?;
    }
    let (session, turn) = fields.next()?.split_once(':')?;
    Some((session.to_string(), turn.to_string()))
}

/// `<sessions>/<yyyy>/<mm>/<dd>/<dir>`, sorted so output order is stable.
fn session_dirs(sessions_root: &Path) -> Vec<PathBuf> {
    let mut level = vec![sessions_root.to_path_buf()];
    for _ in 0..SESSION_DEPTH {
        level = level
            .iter()
            .flat_map(|dir| std::fs::read_dir(dir).into_iter().flatten())
            .filter_map(Result::ok)
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
            .map(|entry| entry.path())
            .collect();
    }
    level.sort();
    level
}

#[derive(Debug, Default, Clone)]
struct SessionMetadata {
    title: Option<String>,
    workspace_key: Option<String>,
    workspace_label: Option<String>,
}

impl SessionMetadata {
    fn usage_message(&self, session_id: &str, row: Row, dedup_key: String) -> UnifiedMessage {
        let tokens = TokenBreakdown {
            input: row.input,
            output: row.output,
            cache_read: row.cache_read,
            cache_write: row.cache_write,
            cache_write_1h: 0,
            reasoning: row.reasoning,
        };
        let mut message = UnifiedMessage::new_with_dedup(
            CLIENT_ID,
            row.model,
            row.provider,
            session_id,
            row.timestamp,
            tokens,
            0.0,
            Some(dedup_key),
        );
        message.session_title = self.title.clone().map(Into::into);
        if self.workspace_key.is_some() {
            message.set_workspace(self.workspace_key.clone(), self.workspace_label.clone());
        }
        message
    }
}

/// Session labels and runtime usage projection from `runtime-state.sqlite`.
fn runtime_db(data_dir: &Path) -> (HashMap<String, SessionMetadata>, HashMap<String, Vec<Row>>) {
    let mut metadata = HashMap::new();
    let mut usage: HashMap<String, Vec<Row>> = HashMap::new();
    let path = data_dir
        .join("v2")
        .join("sqlite")
        .join("runtime-state.sqlite");
    let Some(conn) = open_readonly_sqlite_snapshot(&path) else {
        return (metadata, usage);
    };
    let _ = conn.busy_timeout(Duration::from_secs(3));
    let _ = sqlite_for_each_row_on(
        &conn,
        &path,
        "SELECT session_id, title, \
         CASE WHEN is_default_workspace = 1 THEN NULL \
              ELSE COALESCE(NULLIF(project_workspace_dir, ''), workspace_dir) END \
         FROM local_runtime_sessions",
        None,
        &mut |row| {
            let session_id: String = row.get(0)?;
            let title = non_empty(row.get::<_, Option<String>>(1)?);
            let workspace: Option<String> = row.get(2)?;
            let workspace_key = workspace.as_deref().and_then(normalize_workspace_key);
            let workspace_label = workspace_key.as_deref().and_then(workspace_label_from_key);
            metadata.insert(
                session_id,
                SessionMetadata {
                    title,
                    workspace_key,
                    workspace_label,
                },
            );
            Ok(())
        },
    );
    let usage_scan = sqlite_for_each_row_on(
        &conn,
        &path,
        "SELECT id, session_id, turn_id, model, ts, input_tokens, output_tokens, \
                reasoning_tokens, cache_read_tokens, cache_write_tokens \
         FROM local_runtime_token_usage \
         WHERE model IS NOT NULL AND TRIM(model) != '' \
         ORDER BY ts, id",
        None,
        &mut |row| {
            let col = |i| {
                row.get::<_, f64>(i)
                    .ok()
                    .filter(|v| v.is_finite())
                    .map_or(0, count)
            };
            let id: i64 = row.get(0)?;
            let session_id = row.get::<_, String>(1)?.trim().to_string();
            let turn_id = row.get::<_, Option<String>>(2)?.unwrap_or_default();
            let model_key: String = row.get(3)?;
            let timestamp = normalize_timestamp(col(4));
            let (input, output, raw_reasoning, cache_read, cache_write) =
                (col(5), col(6), col(7), col(8), col(9));
            let reasoning = if raw_reasoning > output {
                raw_reasoning
            } else {
                0
            };
            let Some((provider, model)) = split_model_key(&model_key) else {
                return Ok(());
            };
            if session_id.is_empty()
                || timestamp <= 0
                || (input == 0
                    && output == 0
                    && cache_read == 0
                    && cache_write == 0
                    && reasoning == 0)
            {
                return Ok(());
            }
            usage.entry(session_id).or_default().push(Row {
                message_id: id.to_string(),
                turn_id,
                advisor_result: false,
                provider,
                model,
                timestamp,
                input,
                output,
                cache_read,
                cache_write,
                reasoning,
            });
            Ok(())
        },
    );
    if matches!(usage_scan, SqliteScan::Incomplete) {
        usage.clear();
    }
    (metadata, usage)
}

#[derive(Deserialize)]
struct Manifest {
    #[serde(rename = "sessionId")]
    session_id: String,
    layout: Option<String>,
}

#[derive(Deserialize)]
struct Envelope {
    message_id: String,
    turn_id: String,
    message: HistoryMessage,
}

#[derive(Deserialize)]
struct HistoryMessage {
    role: String,
    #[serde(rename = "toolName")]
    tool_name: Option<String>,
    details: Option<serde_json::Value>,
    #[serde(default)]
    provider: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    usage: Option<serde_json::Value>,
    #[serde(default)]
    timestamp: Option<serde_json::Value>,
}

fn read_manifest(path: &Path) -> Option<Manifest> {
    let mut manifest: Manifest = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    manifest.session_id = non_empty(Some(manifest.session_id))?;
    Some(manifest)
}

// Files arrive active-first. Stage them until validation succeeds, then
// consume oldest-first, preserving the original placement of retained calls.
struct LinkedHistory<'a> {
    loaded: &'a Cache,
    files: Vec<(String, CachedFile)>,
}

impl runtime::HistorySink for LinkedHistory<'_> {
    fn needs_rows(&mut self, path: &Path, identity: Option<&str>) -> Option<bool> {
        let identity = identity.unwrap_or_default();
        let key = format!("linked:{}:{identity}:{}", identity.len(), path.display());
        let fingerprint = fingerprint(path)?;
        if let Some(file) = self
            .loaded
            .files
            .get(&key)
            .filter(|file| file.fingerprint == fingerprint)
        {
            self.files.push((key, file.clone()));
            return Some(false);
        }
        self.files.push((
            key,
            CachedFile {
                fingerprint,
                rows: Vec::new(),
            },
        ));
        Some(true)
    }

    fn message(&mut self, _session: &str, turn: &str, id: &str, message: &serde_json::Value) {
        let Ok(message) = HistoryMessage::deserialize(message) else {
            return;
        };
        if let Some(row) = history_row(Envelope {
            message_id: id.into(),
            turn_id: turn.into(),
            message,
        }) {
            self.files.last_mut().unwrap().1.rows.push(row);
        }
    }
}

/// Snapshots oldest generation first, then the active history, so a message
/// keeps the place it was first committed in when it reappears later.
fn history_files(session_dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(session_dir.join(SNAPSHOTS_DIR))
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "jsonl"))
        .collect();
    files.sort();
    files.push(session_dir.join(ACTIVE_HISTORY));
    files
}

/// Rows of one history file: cached while its fingerprint holds. A failed
/// read serves the last complete read instead, and a read that raced a write
/// is used once without being cached, so neither can stick.
fn cached_rows(path: &Path, loaded: &Cache, next: &mut Cache) -> Vec<Row> {
    let key = path.to_string_lossy().into_owned();
    let previous = loaded.files.get(&key);
    let Some(before) = fingerprint(path) else {
        return Vec::new();
    };
    if let Some(entry) = previous.filter(|entry| entry.fingerprint == before) {
        next.files.insert(key, entry.clone());
        return entry.rows.clone();
    }
    match read_rows(path) {
        Ok(rows) if fingerprint(path) == Some(before) => {
            next.files.insert(
                key,
                CachedFile {
                    fingerprint: before,
                    rows: rows.clone(),
                },
            );
            rows
        }
        Ok(rows) => {
            if let Some(entry) = previous {
                next.files.insert(key, entry.clone());
            }
            rows
        }
        Err(_) => match previous {
            Some(entry) => {
                next.files.insert(key, entry.clone());
                entry.rows.clone()
            }
            None => Vec::new(),
        },
    }
}

fn read_rows(path: &Path) -> std::io::Result<Vec<Row>> {
    let mut reader = BufReader::new(std::fs::File::open(path)?);
    let mut buf = Vec::new();
    let mut rows = Vec::new();
    loop {
        buf.clear();
        // Unlike a `lines()` iterator, a read error here fails the whole read
        // instead of looking like the end of the file.
        if reader.read_until(b'\n', &mut buf)? == 0 {
            break;
        }
        // An invalid byte costs only its own line.
        let line = String::from_utf8_lossy(&buf);
        let line = line.trim_start_matches('\u{feff}');
        if !line.contains("\"assistant\"") && !line.contains("\"advisor\"") {
            continue;
        }
        let Ok(envelope) = serde_json::from_str::<Envelope>(line) else {
            continue;
        };
        if let Some(row) = history_row(envelope) {
            rows.push(row);
        }
    }
    Ok(rows)
}

fn history_row(envelope: Envelope) -> Option<Row> {
    let message = envelope.message;
    let advisor_result =
        message.role == "toolResult" && message.tool_name.as_deref() == Some("advisor");
    let (provider, model, tokens) = if advisor_result {
        let details = message.details.as_ref()?;
        let identity = |key| {
            details
                .get(key)
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
        };
        let (Some(provider), Some(model)) = (identity("providerId"), identity("modelId")) else {
            return None;
        };
        let tokens = |key| details.get(key).and_then(number).map_or(0, count);
        (
            provider.to_string(),
            model.to_string(),
            TokenBreakdown {
                input: tokens("inputTokens"),
                output: tokens("outputTokens"),
                ..TokenBreakdown::default()
            },
        )
    } else if message.role == "assistant" {
        let tokens = tokens_from_usage(message.usage.as_ref()?);
        (
            non_empty(message.provider).unwrap_or_default(),
            non_empty(message.model).unwrap_or_else(|| "unknown".into()),
            tokens,
        )
    } else {
        return None;
    };
    let timestamp = normalize_timestamp(
        message
            .timestamp
            .as_ref()
            .and_then(number)
            .map(|value| value as i64)
            .unwrap_or(0),
    );
    if tokens.total() == 0 || timestamp <= 0 {
        return None;
    }
    Some(Row {
        message_id: envelope.message_id,
        turn_id: envelope.turn_id,
        advisor_result,
        provider,
        model,
        timestamp,
        input: tokens.input,
        output: tokens.output,
        cache_read: tokens.cache_read,
        cache_write: tokens.cache_write,
        reasoning: tokens.reasoning,
    })
}

fn split_model_key(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    match trimmed.split_once('/') {
        Some((provider, model)) => {
            let model = model.trim();
            (!model.is_empty()).then(|| (provider.trim().to_string(), model.to_string()))
        }
        None => Some((String::new(), trimmed.to_string())),
    }
}

/// Seconds to milliseconds, as upstream's headless parser does.
fn normalize_timestamp(timestamp: i64) -> i64 {
    if timestamp > 0 && timestamp < 10_000_000_000 {
        timestamp.saturating_mul(1_000)
    } else {
        timestamp
    }
}

fn append_history(
    session_id: &str,
    session: &SessionMetadata,
    rows: impl Iterator<Item = Row>,
    captured: &HashSet<(String, String)>,
    messages: &mut UsageMessages,
) {
    let counts = messages
        .assistant_counts
        .entry(session_id.to_string())
        .or_default();
    let mut seen = HashSet::new();
    let mut started_turns = HashSet::new();
    for row in rows {
        if !seen.insert(row.message_id.clone()) {
            continue;
        }
        let dedup_key = format!("mcode:store:{session_id}:{}", row.message_id);
        let first_copy = messages.seen.insert(dedup_key.clone());
        if row.advisor_result {
            if first_copy {
                let key = AdvisorUsageKey::new(session_id, &row);
                let mut message = session.usage_message(session_id, row, dedup_key);
                message.message_count = 0;
                message.is_turn_start = false;
                messages.history_advisors.push((key, message));
            }
            continue;
        }
        if first_copy {
            *counts.entry(row.assistant_usage_key()).or_insert(0) += 1;
            // History and capture can describe the same call. Use its exact
            // history match first and leave only extra captures as fallback.
            messages.captures.consume(session_id, &row);
        }
        if captured.contains(&(session_id.to_string(), row.turn_id.clone())) {
            continue;
        }
        let is_turn_start = started_turns.insert(row.turn_id.clone());
        if first_copy {
            let mut message = session.usage_message(session_id, row, dedup_key);
            message.is_turn_start = is_turn_start;
            messages.messages.push(message);
        }
    }
}

fn projection_key(session_id: &str, row: &Row) -> String {
    format!(
        "mcode:usage:{session_id}:{}:{}",
        row.message_id, row.timestamp
    )
}

fn append_projection(
    session_id: &str,
    session: &SessionMetadata,
    rows: Vec<Row>,
    messages: &mut UsageMessages,
) {
    let mut counts = messages.assistant_counts.get_mut(session_id);
    for row in rows {
        if let Some(count) = counts
            .as_mut()
            .and_then(|counts| counts.get_mut(&row.assistant_usage_key()))
            .filter(|count| **count > 0)
        {
            *count -= 1;
            continue;
        }
        if messages.captures.covers_projection(session_id, &row)
            || messages.captures.consume(session_id, &row)
        {
            continue;
        }
        let key = AdvisorUsageKey::new(session_id, &row);
        let dedup_key = projection_key(session_id, &row);
        let mut message = session.usage_message(session_id, row, dedup_key);
        message.message_count = 0;
        message.is_turn_start = false;
        *messages.sqlite_advisors.entry(key).or_default() += 1;
        messages.messages.push(message);
    }
}

fn load_cache(path: &Path) -> Cache {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Cache>(&bytes).ok())
        .filter(|cache| cache.version == CACHE_VERSION)
        .unwrap_or_default()
}

fn save_cache(path: &Path, cache: &Cache) {
    let Some(dir) = path.parent() else { return };
    let Ok(bytes) = serde_json::to_vec(cache) else {
        return;
    };
    if std::fs::create_dir_all(dir).is_err() {
        return;
    }
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, bytes).is_ok() {
        let _ = crate::fs_atomic::replace_file(&tmp, path);
    }
}

fn fingerprint(path: &Path) -> Option<Fingerprint> {
    let meta = std::fs::metadata(path).ok()?;
    let modified_ns = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    Some((meta.len(), modified_ns))
}

/// Pi usage as the runtime's own usage projection reads it
/// (`normalizePiUsage` in local-runtime-v2): `input` excludes cache reads, and
/// a usage with neither input nor output falls back to `total_tokens`.
///
/// Reasoning is the exception. Tokscale's `reasoning` bucket is added to the
/// total and priced on top of `output`, but MiniMax Code's providers report
/// reasoning inside `output`: in 0.6.2 none of them writes a `reasoning` field,
/// and headless captures that carry `reasoningTokens` have a `totalTokens` of
/// input plus output, which upstream's parser follows by leaving it out. So a
/// reported `reasoning` is added only when it cannot be part of `output`:
/// when it is larger, or when `totalTokens` counts it on top of the others.
fn tokens_from_usage(usage: &serde_json::Value) -> TokenBreakdown {
    let field = |key: &str| usage.get(key).and_then(number).unwrap_or(0.0);
    let nested = |outer: &str, inner: &str| {
        usage
            .get(outer)
            .and_then(|value| value.get(inner))
            .and_then(number)
    };
    let input = field("input");
    let output = field("output");
    let (input, output) = if input > 0.0 || output > 0.0 {
        (input, output)
    } else {
        (field("total_tokens"), 0.0)
    };
    let cache_read = usage
        .get("cacheRead")
        .and_then(number)
        .or_else(|| nested("cache", "read"))
        .or_else(|| usage.get("cache_read").and_then(number))
        .unwrap_or(0.0);
    let cache_write = usage
        .get("cacheWrite")
        .and_then(number)
        .or_else(|| nested("cache", "write"))
        .or_else(|| usage.get("cache_write").and_then(number))
        .unwrap_or(0.0);
    let reasoning = field("reasoning");
    let total = field("totalTokens");
    let separate = reasoning > output
        || (total > 0.0 && total == input + output + cache_read + cache_write + reasoning);
    TokenBreakdown {
        input: count(input),
        output: count(output),
        cache_read: count(cache_read),
        cache_write: count(cache_write),
        cache_write_1h: 0,
        reasoning: if separate { count(reasoning) } else { 0 },
    }
}

/// A finite number, or a string holding one (the runtime accepts both).
fn number(value: &serde_json::Value) -> Option<f64> {
    let parsed = match value {
        serde_json::Value::Number(number) => number.as_f64(),
        serde_json::Value::String(text) => text.trim().parse::<f64>().ok(),
        _ => None,
    }?;
    parsed.is_finite().then_some(parsed)
}

fn count(value: f64) -> i64 {
    if value > 0.0 {
        value as i64
    } else {
        0
    }
}

fn non_empty(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::test_env::EnvGuard;
    use crate::token_monitor::Counted;
    use serial_test::serial;
    use std::fs;

    const SESSION: &str = "mvs_0123456789abcdef0123456789abcdef";

    fn assistant(message_id: &str, turn_id: &str, timestamp: i64, input: i64) -> String {
        format!(
            r#"{{"message_id":"{message_id}","turn_id":"{turn_id}","message":{{"role":"assistant","content":[{{"type":"text","text":"ok"}}],"api":"openai-completions","provider":"minimax","model":"MiniMax-M2.5","usage":{{"input":{input},"output":20,"cacheRead":300,"cacheWrite":5,"totalTokens":0,"cost":{{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}}}},"stopReason":"stop","timestamp":{timestamp}}}}}"#
        )
    }

    fn user(message_id: &str, turn_id: &str) -> String {
        format!(
            r#"{{"message_id":"{message_id}","turn_id":"{turn_id}","message":{{"role":"user","content":"hi assistant","timestamp":1791050552261}}}}"#
        )
    }

    fn advisor(message_id: &str, tool: &str, timestamp: i64) -> String {
        serde_json::json!({
            "message_id": message_id,
            "turn_id": "turn-1",
            "message": {
                "role": "toolResult",
                "toolName": tool,
                "timestamp": timestamp,
                "details": {
                    "providerId": "custom_provider:openai-codex",
                    "modelId": "gpt-6.1-sol",
                    "inputTokens": 250,
                    "outputTokens": 20,
                },
            },
        })
        .to_string()
    }

    fn session_dir(data_dir: &Path) -> PathBuf {
        let dir = data_dir
            .join("v2/sessions/2026/10/03")
            .join("18-02-32-130-session_bXZzXzAxMjM");
        fs::create_dir_all(dir.join("snapshots")).unwrap();
        fs::write(
            dir.join("manifest.json"),
            format!(r#"{{"schemaVersion":1,"sessionId":"{SESSION}","createdAtMs":1791050552130}}"#),
        )
        .unwrap();
        dir
    }

    /// What the upstream lane would count from the captures right now.
    fn upstream_counted(home: &Path, use_env_roots: bool) -> Counted {
        let result = crate::scanner::scan_all_clients_with_env_strategy(
            home.to_str().unwrap(),
            &[CLIENT_ID.to_string()],
            use_env_roots,
        );
        let messages: Vec<UnifiedMessage> = result
            .get(crate::ClientId::Mcode)
            .iter()
            .flat_map(|path| crate::sessions::mcode::parse_mcode_file(path))
            .collect();
        Counted::from_messages(&messages)
    }

    fn scan_with(home: &Path, use_env_roots: bool, counted: &Counted) -> Vec<UnifiedMessage> {
        let scope = Scope {
            home_dir: home.to_str().unwrap(),
            use_env_roots,
            counted,
            scanner_settings: &Default::default(),
        };
        parse_with(&scope, &home.join("tm-cache/mcode.json"))
    }

    fn scan(home: &Path, use_env_roots: bool) -> Vec<UnifiedMessage> {
        scan_with(home, use_env_roots, &upstream_counted(home, use_env_roots))
    }

    fn write_capture(home: &Path, turn_id: &str) {
        let headless = home.join(".config/tokscale/headless/mcode");
        fs::create_dir_all(&headless).unwrap();
        fs::write(
            headless.join("capture.jsonl"),
            serde_json::json!({
                "schemaVersion": 1, "type": "exec.completed", "timestampMs": 1791050552292i64,
                "sessionId": SESSION, "turnId": turn_id,
                "result": {
                    "type": "exec.result", "sessionId": SESSION, "turnId": turn_id, "status": "succeeded",
                    "model": {"providerId": "minimax", "modelId": "MiniMax-M2.5"},
                    "usage": {"inputTokens": 704, "outputTokens": 20, "cacheReadTokens": 300}
                }
            })
            .to_string(),
        )
        .unwrap();
    }

    const ENV_KEYS: [&str; 4] = [
        "MINIMAX_DATA_DIR",
        "MAVIS_DATA_DIR",
        "TOKSCALE_HEADLESS_DIR",
        "TOKSCALE_EXTRA_DIRS",
    ];

    fn clear_env() -> EnvGuard {
        let mut guard = EnvGuard::capture(&ENV_KEYS);
        for name in ENV_KEYS {
            guard.remove(name);
        }
        guard
    }

    #[test]
    #[serial]
    fn reads_assistant_usage_once_across_the_compaction_chain() {
        let _env = clear_env();
        let home = tempfile::tempdir().unwrap();
        let dir = session_dir(&home.path().join(".minimax"));
        // The snapshot is the active history before compaction; the retained
        // `msg-b` keeps its identity in the new active file.
        fs::write(
            dir.join("snapshots/g000000000000--compact-1.jsonl"),
            [
                user("msg-user-1", "turn-1"),
                assistant("msg-a", "turn-1", 1791050552292, 704),
                assistant("msg-b", "turn-1", 1791050553292, 800),
            ]
            .join("\n"),
        )
        .unwrap();
        fs::write(
            dir.join("messages.jsonl"),
            [
                r#"{"message_id":"msg-summary","turn_id":"turn-2:compaction","message":{"role":"compactionSummary","summary":"…"}}"#.to_string(),
                assistant("msg-b", "turn-1", 1791050553292, 800),
                user("msg-user-2", "turn-2"),
                assistant("msg-c", "turn-2", 1791050554292, 900),
            ]
            .join("\n"),
        )
        .unwrap();

        let messages = scan(home.path(), true);

        let inputs: Vec<i64> = messages.iter().map(|m| m.tokens.input).collect();
        assert_eq!(inputs, vec![704, 800, 900]);
        let first = &messages[0];
        assert_eq!(first.client, "mcode");
        assert_eq!(first.session_id, SESSION);
        assert_eq!(first.model_id, "MiniMax-M2.5");
        assert_eq!(first.provider_id, "minimax");
        assert_eq!(first.tokens.output, 20);
        assert_eq!(first.tokens.cache_read, 300);
        assert_eq!(first.tokens.cache_write, 5);
        assert_eq!(first.timestamp, 1791050552292);
        let turn_starts: Vec<bool> = messages.iter().map(|m| m.is_turn_start).collect();
        assert_eq!(turn_starts, vec![true, false, true]);
    }

    #[test]
    #[serial]
    fn skips_turns_upstream_counted_from_a_headless_capture() {
        let _env = clear_env();
        let home = tempfile::tempdir().unwrap();
        let dir = session_dir(&home.path().join(".minimax"));
        fs::write(
            dir.join("messages.jsonl"),
            [
                assistant("msg-a", "turn-1", 1791050552292, 704),
                assistant("msg-b", "turn-2", 1791050553292, 800),
            ]
            .join("\n"),
        )
        .unwrap();
        write_capture(home.path(), "turn-1");

        let messages = scan(home.path(), true);

        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].tokens.input, 800);
        // Only an exact turn is skipped, so a capture never hides the rest of
        // a Session continued in the TUI or the desktop app.
        assert!(messages[0].is_turn_start);
    }

    #[test]
    #[serial]
    fn an_override_replaces_the_default_directories_unless_scanning_another_home() {
        let mut env = clear_env();
        let home = tempfile::tempdir().unwrap();
        let custom = tempfile::tempdir().unwrap();
        for data_dir in [home.path().join(".minimax"), custom.path().to_path_buf()] {
            let dir = session_dir(&data_dir);
            fs::write(
                dir.join("messages.jsonl"),
                assistant("msg-a", "turn-1", 1791050552292, 704),
            )
            .unwrap();
        }
        env.set("MAVIS_DATA_DIR", custom.path().to_str().unwrap());
        let home_dir = home.path().to_str().unwrap();

        assert_eq!(data_dirs(home_dir, true), vec![custom.path().to_path_buf()]);
        assert_eq!(scan(home.path(), true).len(), 1);
        assert!(data_dirs(home_dir, false)
            .iter()
            .all(|dir| dir.starts_with(home.path())));
        assert_eq!(scan(home.path(), false).len(), 1);
    }

    #[test]
    #[serial]
    fn reads_profiles_and_the_legacy_directory_once_each() {
        let _env = clear_env();
        let home = tempfile::tempdir().unwrap();
        for (name, message_id) in [
            (".minimax", "msg-a"),
            (".mavis-work", "msg-b"),
            (".minimax-code", "msg-c"),
        ] {
            let dir = session_dir(&home.path().join(name));
            fs::write(
                dir.join("messages.jsonl"),
                assistant(message_id, "turn-1", 1791050552292, 704),
            )
            .unwrap();
        }
        // `.mavis` linked to `.minimax` is the same store.
        #[cfg(unix)]
        std::os::unix::fs::symlink(home.path().join(".minimax"), home.path().join(".mavis"))
            .unwrap();

        let messages = scan(home.path(), true);

        assert_eq!(messages.len(), 3);
    }

    #[test]
    #[serial]
    fn labels_sessions_from_the_runtime_database() {
        let _env = clear_env();
        let home = tempfile::tempdir().unwrap();
        let data_dir = home.path().join(".minimax");
        let dir = session_dir(&data_dir);
        fs::write(
            dir.join("messages.jsonl"),
            assistant("msg-a", "turn-1", 1791050552292, 704),
        )
        .unwrap();
        let workspace = home.path().join("project");
        fs::create_dir_all(&workspace).unwrap();
        let db_dir = data_dir.join("v2/sqlite");
        fs::create_dir_all(&db_dir).unwrap();
        let conn = rusqlite::Connection::open(db_dir.join("runtime-state.sqlite")).unwrap();
        conn.execute_batch(
            "CREATE TABLE local_runtime_sessions (session_id TEXT PRIMARY KEY, title TEXT, \
             workspace_dir TEXT, project_workspace_dir TEXT, \
             is_default_workspace INTEGER NOT NULL DEFAULT 0)",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO local_runtime_sessions VALUES (?1, 'Fix the build', ?2, ?2, 0)",
            rusqlite::params![SESSION, workspace.to_str().unwrap()],
        )
        .unwrap();
        drop(conn);

        let messages = scan(home.path(), true);

        assert_eq!(messages[0].session_title.as_deref(), Some("Fix the build"));
        assert!(messages[0].workspace_key.is_some());
        assert_eq!(messages[0].workspace_label.as_deref(), Some("project"));
    }

    #[test]
    #[serial]
    fn unchanged_history_files_are_served_from_the_cache() {
        let _env = clear_env();
        let home = tempfile::tempdir().unwrap();
        let dir = session_dir(&home.path().join(".minimax"));
        let active = dir.join("messages.jsonl");
        let snapshot = dir.join("snapshots/g000000000000--compact-1.jsonl");
        fs::write(&snapshot, assistant("msg-a", "turn-1", 1791050552292, 704)).unwrap();
        fs::write(&active, assistant("msg-b", "turn-2", 1791050553292, 800)).unwrap();
        assert_eq!(scan(home.path(), true).len(), 2);

        // Same length and mtime: the snapshot is not read again.
        let modified = fs::metadata(&snapshot).unwrap().modified().unwrap();
        let original = fs::read(&snapshot).unwrap();
        fs::write(&snapshot, vec![b' '; original.len()]).unwrap();
        fs::File::options()
            .write(true)
            .open(&snapshot)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        // A new turn in the active file is.
        fs::write(
            &active,
            [
                assistant("msg-b", "turn-2", 1791050553292, 800),
                assistant("msg-c", "turn-3", 1791050554292, 900),
            ]
            .join("\n"),
        )
        .unwrap();

        let inputs: Vec<i64> = scan(home.path(), true)
            .iter()
            .map(|m| m.tokens.input)
            .collect();
        assert_eq!(inputs, vec![704, 800, 900]);
    }

    #[test]
    #[serial]
    fn a_captured_turn_id_containing_colons_is_skipped_whole() {
        let _env = clear_env();
        let home = tempfile::tempdir().unwrap();
        let dir = session_dir(&home.path().join(".minimax"));
        let internal = "mavis-internal:scope:id";
        fs::write(
            dir.join("messages.jsonl"),
            [
                assistant("msg-a", internal, 1791050552292, 704),
                assistant("msg-b", "mavis-internal", 1791050553292, 800),
            ]
            .join("\n"),
        )
        .unwrap();
        write_capture(home.path(), internal);

        let inputs: Vec<i64> = scan(home.path(), true)
            .iter()
            .map(|m| m.tokens.input)
            .collect();

        // The captured turn is skipped, and its first segment is not mistaken
        // for a different turn that happens to share it.
        assert_eq!(inputs, vec![800]);
    }

    #[test]
    #[serial]
    fn overlap_follows_what_upstream_counted_not_the_capture_now() {
        let _env = clear_env();
        let home = tempfile::tempdir().unwrap();
        let dir = session_dir(&home.path().join(".minimax"));
        fs::write(
            dir.join("messages.jsonl"),
            assistant("msg-a", "turn-1", 1791050552292, 704),
        )
        .unwrap();

        // Upstream read the capture before its final result was written, so
        // it counted nothing; the capture completes before the supplement runs.
        let headless = home.path().join(".config/tokscale/headless/mcode");
        fs::create_dir_all(&headless).unwrap();
        fs::write(headless.join("capture.jsonl"), "").unwrap();
        let before = upstream_counted(home.path(), true);
        write_capture(home.path(), "turn-1");
        assert_eq!(scan_with(home.path(), true, &before).len(), 1);

        // Upstream counted the turn; the capture disappears before the
        // supplement runs.
        let counted = upstream_counted(home.path(), true);
        fs::remove_file(headless.join("capture.jsonl")).unwrap();
        assert!(scan_with(home.path(), true, &counted).is_empty());
    }

    #[test]
    #[serial]
    fn a_failed_read_serves_the_last_complete_read() {
        let _env = clear_env();
        let home = tempfile::tempdir().unwrap();
        let dir = session_dir(&home.path().join(".minimax"));
        let active = dir.join("messages.jsonl");
        fs::write(&active, assistant("msg-a", "turn-1", 1791050552292, 704)).unwrap();
        assert_eq!(scan(home.path(), true).len(), 1);

        // A changed fingerprint that cannot be read keeps the cached rows,
        // and the failure is not cached under the new fingerprint.
        fs::write(&active, assistant("msg-a", "turn-1", 1791050552292, 7040)).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&active, fs::Permissions::from_mode(0o000)).unwrap();
            if fs::File::open(&active).is_ok() {
                // Running as root: permissions cannot make the read fail.
                return;
            }
            let inputs: Vec<i64> = scan(home.path(), true)
                .iter()
                .map(|m| m.tokens.input)
                .collect();
            assert_eq!(inputs, vec![704]);
            fs::set_permissions(&active, fs::Permissions::from_mode(0o644)).unwrap();
            let inputs: Vec<i64> = scan(home.path(), true)
                .iter()
                .map(|m| m.tokens.input)
                .collect();
            assert_eq!(inputs, vec![7040]);
        }
    }

    #[test]
    fn reasoning_is_added_only_when_output_cannot_hold_it() {
        // Inside output: what MiniMax Code's headless captures report.
        let inside = tokens_from_usage(&serde_json::json!({
            "input": 100, "output": 24, "reasoning": 9, "totalTokens": 124
        }));
        assert_eq!((inside.output, inside.reasoning), (24, 0));
        // No total to tell: follow upstream and keep it in output.
        let unknown =
            tokens_from_usage(&serde_json::json!({"input": 7, "output": 2, "reasoning": 1}));
        assert_eq!((unknown.output, unknown.reasoning), (2, 0));
        // The total counts it on top of the other buckets.
        let separate = tokens_from_usage(&serde_json::json!({
            "input": 100, "output": 24, "cacheRead": 10, "reasoning": 9, "totalTokens": 143
        }));
        assert_eq!((separate.output, separate.reasoning), (24, 9));
        // Larger than output, so it cannot be inside it.
        let only =
            tokens_from_usage(&serde_json::json!({"input": 0, "output": 0, "reasoning": 12}));
        assert_eq!((only.output, only.reasoning), (0, 12));
        assert_eq!(only.total(), 12);
    }

    #[test]
    fn headless_keys_split_at_the_trailing_numbers() {
        assert_eq!(
            headless_turn("mcode:mvs_1:mavis-internal:scope:id:0:10:1:0:0"),
            Some(("mvs_1".to_string(), "mavis-internal:scope:id".to_string()))
        );
        assert_eq!(
            headless_turn("mcode:mvs_1:turn-1:2:10:1:0:0"),
            Some(("mvs_1".to_string(), "turn-1".to_string()))
        );
        assert_eq!(headless_turn("mcode:store:mvs_1:msg"), None);
        assert_eq!(headless_turn("codex:mvs_1:turn-1:0:1:1:0:0"), None);
    }

    #[test]
    fn seconds_timestamps_become_milliseconds() {
        assert_eq!(normalize_timestamp(1_791_050_552), 1_791_050_552_000);
        assert_eq!(normalize_timestamp(1_791_050_552_292), 1_791_050_552_292);
        assert_eq!(normalize_timestamp(0), 0);
    }

    #[test]
    fn usage_follows_the_runtime_normalization() {
        let tokens = tokens_from_usage(&serde_json::json!({
            "input": "0", "output": 0, "total_tokens": 42,
            "cache": {"read": 7, "write": 3}
        }));
        assert_eq!(
            (
                tokens.input,
                tokens.output,
                tokens.cache_read,
                tokens.cache_write
            ),
            (42, 0, 7, 3)
        );
        let tokens = tokens_from_usage(&serde_json::json!({
            "input": -5, "output": 9, "cache_read": 2, "cache_write": 1
        }));
        assert_eq!(
            (
                tokens.input,
                tokens.output,
                tokens.cache_read,
                tokens.cache_write
            ),
            (0, 9, 2, 1)
        );
    }

    #[test]
    #[serial]
    fn extra_scan_paths_append_another_data_dir() {
        let mut env = clear_env();
        let home = tempfile::tempdir().unwrap();
        let extra_dir = tempfile::tempdir().unwrap();
        let extra = extra_dir.path().join(".minimax");
        env.set("TOKSCALE_EXTRA_DIRS", format!("mcode:{}", extra.display()));

        let dirs = data_dirs(home.path().to_str().unwrap(), true);
        assert!(dirs.contains(&home.path().join(".minimax")));
        assert!(dirs.contains(&extra));

        // --home scans ignore host TOKSCALE_EXTRA_DIRS just like MINIMAX_DATA_DIR.
        let scoped = data_dirs(home.path().to_str().unwrap(), false);
        assert!(!scoped.contains(&extra));
    }

    #[test]
    #[serial]
    fn counts_advisor_usage_from_sqlite_without_double_counting() {
        let _env = clear_env();
        let home = tempfile::tempdir().unwrap();
        let data_dir = home.path().join(".minimax");
        fs::write(
            session_dir(&data_dir).join("messages.jsonl"),
            [
                assistant("msg-a", "turn-1", 1796286644078, 26990),
                assistant("msg-b", "turn-2", 1796286645000, 704),
            ]
            .join("\n"),
        )
        .unwrap();
        let db_dir = data_dir.join("v2/sqlite");
        fs::create_dir_all(&db_dir).unwrap();
        rusqlite::Connection::open(db_dir.join("runtime-state.sqlite"))
            .unwrap()
            .execute_batch(&format!(
                "CREATE TABLE local_runtime_token_usage (id INTEGER PRIMARY KEY, session_id TEXT, turn_id TEXT, model TEXT, ts INTEGER, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER DEFAULT 0, cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0);
                 INSERT INTO local_runtime_token_usage (session_id, turn_id, model, ts, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens) VALUES
                   ('{SESSION}','turn-1','minimax/MiniMax-M2.5',1796286644078,26990,20,300,5),
                   ('{SESSION}','turn-1','custom_provider:openai-codex/gpt-6.1-sol',1796286644292,50,20,200,0),
                   ('{SESSION}','turn-2','minimax/MiniMax-M2.5',1796286645000,704,20,300,5),
                   ('{SESSION}','turn-2','custom_provider:cc-switch-open-code-go/deepseek-v4.1-flash',1796286774059,49021.0,1477,2560,0),
                   ('{SESSION}','turn-old',NULL,1791050552000,9,1,0,0),
                   ('mvs_deleted_peek','turn-1','minimax/MiniMax-M3.1-Flash',1796286850000,500,50,0,0);"
            ))
            .unwrap();
        write_capture(home.path(), "turn-2");

        let messages = scan(home.path(), true);
        let summary: Vec<_> = messages
            .iter()
            .map(|m| {
                (
                    m.provider_id.as_str(),
                    m.model_id.as_str(),
                    m.tokens.input,
                    m.tokens.cache_read,
                    m.message_count,
                    m.is_turn_start,
                )
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                ("minimax", "MiniMax-M2.5", 26990, 300, 1, true),
                (
                    "custom_provider:openai-codex",
                    "gpt-6.1-sol",
                    50,
                    200,
                    0,
                    false
                ),
                (
                    "custom_provider:cc-switch-open-code-go",
                    "deepseek-v4.1-flash",
                    49021,
                    2560,
                    0,
                    false
                ),
            ]
        );
        assert!(messages[1..].iter().all(|m| m
            .dedup_key
            .as_deref()
            .is_some_and(|k| k.starts_with(&format!("mcode:usage:{SESSION}:")))));
    }

    fn write_modern_manifest(dir: &Path, session: &str) {
        fs::write(
            dir.join("manifest.json"),
            serde_json::json!({
                "schemaVersion": 1, "source": "local-runtime",
                "layout": "v2-final-dated-session", "sessionId": session
            })
            .to_string(),
        )
        .unwrap();
    }

    #[test]
    #[serial]
    fn cached_legacy_snapshot_must_belong_to_current_manifest() {
        let _env = clear_env();
        let home = tempfile::tempdir().unwrap();
        let dir = session_dir(&home.path().join(".minimax"));
        write_modern_manifest(&dir, SESSION);
        let row: serde_json::Value =
            serde_json::from_str(&assistant("main", "turn-1", 1791050552000, 704)).unwrap();
        fs::write(
            dir.join("snapshot.json"),
            serde_json::json!({
                "schemaVersion": 1, "sessionId": SESSION, "deleted": false,
                "watermark": {"sessionId": SESSION}, "piHistory": [row["message"]]
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(scan(home.path(), false).len(), 1);
        write_modern_manifest(&dir, "another-session");
        assert!(scan(home.path(), false).is_empty());
    }

    #[test]
    #[serial]
    fn headless_mcode_capture_covers_main_sqlite_usage_without_history() {
        let _env = clear_env();
        let home = tempfile::tempdir().unwrap();
        let store = home.path().join(".minimax");
        let session = session_dir(&store);
        write_capture(home.path(), "turn-1");
        let db_dir = store.join("v2/sqlite");
        fs::create_dir_all(&db_dir).unwrap();
        let db = rusqlite::Connection::open(db_dir.join("runtime-state.sqlite")).unwrap();
        db.execute_batch(&format!(
            "CREATE TABLE local_runtime_token_usage (id INTEGER PRIMARY KEY, session_id TEXT, turn_id TEXT, model TEXT, ts INTEGER, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER DEFAULT 0, cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0);
             INSERT INTO local_runtime_token_usage (session_id, turn_id, model, ts, input_tokens, output_tokens, cache_read_tokens) VALUES
               ('{SESSION}','turn-1','minimax/MiniMax-M2.5',1791050552000,704,20,300),
               ('{SESSION}','turn-1','custom_provider:openai-codex/gpt-6.1-sol',1791050552001,704,20,300),
               ('{SESSION}','turn-1','minimax/MiniMax-M2.5',1791050552002,50,20,200);"
        )).unwrap();
        let summaries = || {
            scan(home.path(), true)
                .into_iter()
                .map(|message| {
                    (
                        message.model_id,
                        message.tokens.input,
                        message.message_count,
                    )
                })
                .collect::<Vec<_>>()
        };
        let expected = vec![
            ("gpt-6.1-sol".into(), 704, 0),
            ("MiniMax-M2.5".into(), 50, 0),
        ];
        assert_eq!(summaries(), expected);

        // A rejected modern chain must still keep SQLite supplements and
        // exclude the main row already covered by the headless capture.
        write_modern_manifest(&session, SESSION);
        fs::write(session.join("messages.jsonl"), "{").unwrap();
        assert_eq!(summaries(), expected);

        // A history row already explains the capture. An extra SQLite-only
        // call with the same counters must still survive as its own record.
        let mut history: serde_json::Value =
            serde_json::from_str(&assistant("msg-main", "turn-1", 1791050552000, 704)).unwrap();
        history["message"]["usage"]["cacheWrite"] = 0.into();
        fs::write(session.join("messages.jsonl"), history.to_string()).unwrap();
        // Only accepted history can consume the capture before the extra call.
        db.execute(
            "DELETE FROM local_runtime_token_usage WHERE session_id = ?1 AND ts = 1791050552000",
            [SESSION],
        )
        .unwrap();
        db.execute(
            "INSERT INTO local_runtime_token_usage (session_id, turn_id, model, ts, input_tokens, output_tokens, cache_read_tokens) VALUES (?1, 'turn-1', 'minimax/MiniMax-M2.5', 1791050552003, 704, 20, 300)",
            [SESSION],
        ).unwrap();
        let mut expected = expected;
        expected.push(("MiniMax-M2.5".into(), 704, 0));
        assert_eq!(summaries(), expected);
    }

    #[test]
    #[serial]
    fn mcode_aggregate_capture_covers_multiple_sqlite_calls_without_history() {
        let _env = clear_env();
        let home = tempfile::tempdir().unwrap();
        let store = home.path().join(".minimax");
        session_dir(&store);
        write_capture(home.path(), "turn-1");
        let db_dir = store.join("v2/sqlite");
        fs::create_dir_all(&db_dir).unwrap();
        let db = rusqlite::Connection::open(db_dir.join("runtime-state.sqlite")).unwrap();
        db.execute_batch(&format!(
            "CREATE TABLE local_runtime_token_usage (id INTEGER PRIMARY KEY, session_id TEXT, turn_id TEXT, model TEXT, ts INTEGER, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER DEFAULT 0, cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0);
             INSERT INTO local_runtime_token_usage (session_id, turn_id, model, ts, input_tokens, output_tokens, cache_read_tokens) VALUES
               ('{SESSION}','turn-1','minimax/MiniMax-M2.5',1791050552000,100,5,100),
               ('{SESSION}','turn-1','minimax/MiniMax-M2.5',1791050552100,604,15,200),
               ('{SESSION}','turn-1','custom_provider:openai-codex/gpt-6.1-sol',1791050552200,50,20,200);"
        )).unwrap();
        let messages = scan(home.path(), true);
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].model_id, "gpt-6.1-sol");
        assert_eq!(messages[0].tokens.total(), 270);
        assert_eq!(messages[0].message_count, 0);
    }

    #[test]
    #[serial]
    fn uses_advisor_history_for_calls_missing_from_sqlite() {
        let _env = clear_env();
        let home = tempfile::tempdir().unwrap();
        let store = home.path().join(".minimax");
        let session = session_dir(&store);
        let first = advisor("advisor-a", "advisor", 1796286644500);
        fs::write(
            session.join("messages.jsonl"),
            [
                assistant("main", "turn-1", 1796286644078, 1000),
                first.clone(),
                advisor("advisor-b", "advisor", 1796286644600),
                advisor("unrelated", "other-tool", 1796286644700),
            ]
            .join("\n"),
        )
        .unwrap();
        fs::write(session.join("snapshots/g000000000000--copy.jsonl"), first).unwrap();
        write_capture(home.path(), "turn-1");

        let check = |expected| {
            let messages = scan(home.path(), true);
            assert!(messages.iter().all(|message| {
                message.model_id == "gpt-6.1-sol"
                    && message.provider_id == "custom_provider:openai-codex"
                    && message.tokens.output == 20
                    && message.message_count == 0
                    && !message.is_turn_start
            }));
            assert_eq!(
                messages
                    .iter()
                    .map(|m| (m.tokens.input, m.tokens.cache_read))
                    .collect::<Vec<_>>(),
                expected,
            );
        };
        check(vec![(250, 0), (250, 0)]);

        // History and projection can survive in different copies of a store.
        // SQLite repeats the captured assistant and covers one consultation.
        let copied_store = home.path().join(".minimax-copy");
        session_dir(&copied_store);
        let db_dir = copied_store.join("v2/sqlite");
        fs::create_dir_all(&db_dir).unwrap();
        let db = rusqlite::Connection::open(db_dir.join("runtime-state.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TABLE local_runtime_token_usage (id INTEGER PRIMARY KEY, session_id TEXT, turn_id TEXT, model TEXT, ts INTEGER, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER DEFAULT 0, cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0);",
        ).unwrap();
        db.execute(
            "INSERT INTO local_runtime_token_usage (session_id, turn_id, model, ts, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens) VALUES (?1, 'turn-1', 'minimax/MiniMax-M2.5', 1796286644078, 1000, 20, 300, 5)",
            [SESSION],
        ).unwrap();
        db.execute(
            "INSERT INTO local_runtime_token_usage (session_id, turn_id, model, ts, input_tokens, output_tokens, cache_read_tokens) VALUES (?1, 'turn-1', ?2, 1796286644292, 50, 20, 200)",
            [SESSION, "custom_provider:openai-codex/gpt-6.1-sol"],
        ).unwrap();
        check(vec![(50, 200), (250, 0)]);

        // Replaying the same projection from another copy consumes no matches.
        drop(db);
        let second_copy = home.path().join(".minimax-second-copy");
        session_dir(&second_copy);
        let second_db_dir = second_copy.join("v2/sqlite");
        fs::create_dir_all(&second_db_dir).unwrap();
        fs::copy(
            db_dir.join("runtime-state.sqlite"),
            second_db_dir.join("runtime-state.sqlite"),
        )
        .unwrap();
        check(vec![(50, 200), (250, 0)]);
    }
}
