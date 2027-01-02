#[cfg(any(target_os = "macos", all(test, unix)))]
mod insiders;

use crate::process_liveness::pid_is_alive;
use anyhow::{Context, Result};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const DEFAULT_MAX_RPC_BODY_BYTES: usize = 128 * 1024 * 1024;
const MAX_IDENTITY_PROBE_BYTES: usize = 4096;
const ANTIGRAVITY_MANIFEST_VERSION: i32 = 1;
/// How long a database must stay unreadable before its usage is requested over
/// RPC. Locks last milliseconds, and the scanner keeps the last good reading
/// meanwhile, so only a file this process can never read should get there.
const UNREADABLE_DATABASE_GRACE: Duration = Duration::from_secs(10 * 60);

pub fn max_rpc_body_bytes() -> usize {
    std::env::var("TOKSCALE_ANTIGRAVITY_MAX_RPC_BODY_BYTES")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|&v| v > 0 && v < usize::MAX)
        .unwrap_or(DEFAULT_MAX_RPC_BODY_BYTES)
}

/// Wall clock one `sync` may waste on failed trajectory-enrichment RPCs before
/// it stops attempting them at all. See [`TrajectoryEnrichmentBudget`].
const TRAJECTORY_ENRICHMENT_BUDGET: Duration = Duration::from_secs(60);

/// Consecutive enrichment failures on one connection before that connection is
/// written off for the rest of the sync. See [`TrajectoryEnrichmentBudget`].
const TRAJECTORY_ENRICHMENT_FAILURE_THRESHOLD: u32 = 2;

/// Routine submit must not wait on a sick local language server once per
/// retained session. This deadline applies to list, metadata and trajectory
/// RPCs together; explicit `antigravity sync` remains manually controlled.
const IMPLICIT_SYNC_DEADLINE: Duration = Duration::from_secs(60);
const DEFAULT_RPC_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy)]
struct SyncDeadline {
    expires_at: Instant,
    /// Clock this deadline is measured against, always [`Instant::now`] in
    /// production. Tests substitute a clock they step by hand so that "the
    /// budget ran out during RPC X" is an ordering fact rather than a race
    /// between the runner and the wall clock.
    now: fn() -> Instant,
}

#[derive(Debug)]
struct SyncDeadlineExpiredError;

impl std::fmt::Display for SyncDeadlineExpiredError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Antigravity implicit sync deadline expired")
    }
}

impl std::error::Error for SyncDeadlineExpiredError {}

impl SyncDeadline {
    fn new(budget: Duration) -> Self {
        Self::with_clock(budget, Instant::now)
    }

    fn with_clock(budget: Duration, now: fn() -> Instant) -> Self {
        Self {
            expires_at: now() + budget,
            now,
        }
    }

    fn is_expired(&self) -> bool {
        self.expires_at
            .saturating_duration_since((self.now)())
            .is_zero()
    }

    fn remaining_timeout(&self) -> Result<Duration> {
        let remaining = self.expires_at.saturating_duration_since((self.now)());
        if remaining.is_zero() {
            return Err(SyncDeadlineExpiredError.into());
        }
        Ok(remaining.min(DEFAULT_RPC_TIMEOUT))
    }
}

static RPC_RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();

#[cfg(not(target_os = "windows"))]
static HTTPS_RPC_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

static RPC_TRANSPORT: OnceLock<Mutex<HashMap<u16, (u32, RpcTransport)>>> = OnceLock::new();

/// Which transport an Antigravity RPC port has already answered on.
///
/// `rpc_request` tries plaintext first and falls back to TLS. A DesktopAgent
/// that only speaks TLS therefore pays the doomed plaintext leg — and its full
/// 10s read timeout, since a TLS listener given plaintext may simply wait for a
/// ClientHello that never comes — on *every* RPC. `sync` issues one RPC per
/// session (`try_fetch_session_artifact`), so that cost is multiplied by the
/// user's whole history. `probe_heartbeat` already learns the answer during
/// discovery; this is where that answer is kept instead of thrown away.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RpcTransport {
    PlainHttp,
    Https,
}

fn rpc_transport_cache() -> &'static Mutex<HashMap<u16, (u32, RpcTransport)>> {
    RPC_TRANSPORT.get_or_init(|| Mutex::new(HashMap::new()))
}

/// A poisoned lock only means some other thread panicked mid-update; the cache
/// is an optimization, so treat that as "unknown" rather than propagating.
pub(crate) fn cached_rpc_transport(pid: u32, port: u16) -> Option<RpcTransport> {
    let (cached_pid, transport) = rpc_transport_cache().lock().ok()?.get(&port).copied()?;
    (cached_pid == pid).then_some(transport)
}

pub(crate) fn remember_rpc_transport(pid: u32, port: u16, transport: RpcTransport) {
    if let Ok(mut cache) = rpc_transport_cache().lock() {
        cache.insert(port, (pid, transport));
    }
}

fn home_dir() -> Result<PathBuf> {
    crate::paths::home_dir().context("Could not determine home directory")
}

/// Conversation databases current Antigravity desktop, IDE extension, and CLI
/// builds write under `<gemini home>/<app data dir>/conversations/`.
///
/// The scanner reads these SQLite files directly, so they need neither a
/// running language server nor the RPC sync cache. `status` counts them only
/// to explain where Antigravity usage already comes from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct LocalConversationDir {
    path: PathBuf,
    count: usize,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct LocalConversationDatabases {
    dirs: Vec<LocalConversationDir>,
}

impl LocalConversationDatabases {
    fn total(&self) -> usize {
        self.dirs.iter().map(|dir| dir.count).sum()
    }
}

fn local_conversation_databases() -> LocalConversationDatabases {
    match home_dir() {
        Ok(home) => local_conversation_databases_in(&home, true),
        Err(_) => LocalConversationDatabases::default(),
    }
}

/// Every directory the scanner reads Antigravity conversation databases from.
fn conversation_database_roots(home: &Path, use_env_roots: bool) -> Vec<PathBuf> {
    // Report exactly the roots the scanner scans for the two Antigravity
    // conversation-database clients: the registered client roots (which honor
    // `GEMINI_CLI_HOME`/`T3CODE_HOME` the same way scans do) plus the scanner's
    // built-in extra roots (default Insiders, env Gemini homes, T3 provider
    // homes, and Orca session dirs). Deriving the list from the scanner keeps
    // `status` from describing directories nothing reads.
    let home_str = home.to_string_lossy().to_string();
    let mut roots: Vec<PathBuf> = [
        tm_core::ClientId::AntigravityCli,
        tm_core::ClientId::AntigravityExtension,
    ]
    .into_iter()
    .map(|client| {
        PathBuf::from(
            client
                .data()
                .resolve_path_with_env_strategy(&home_str, use_env_roots),
        )
    })
    .collect();
    let enabled = std::collections::HashSet::from([
        tm_core::ClientId::AntigravityCli,
        tm_core::ClientId::AntigravityExtension,
    ]);
    roots.extend(
        tm_core::scanner::built_in_extra_scan_paths_for(&home_str, &enabled, use_env_roots)
            .into_iter()
            .map(|(_, path)| path),
    );
    roots
}

fn local_conversation_databases_in(home: &Path, use_env_roots: bool) -> LocalConversationDatabases {
    let mut seen_roots = std::collections::HashSet::new();
    let mut seen_files = std::collections::HashSet::new();
    let mut dirs = Vec::new();
    for root in conversation_database_roots(home, use_env_roots) {
        if !root.is_dir() {
            continue;
        }
        let canonical_root = fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
        if !seen_roots.insert(canonical_root) {
            continue;
        }
        let mut count = 0usize;
        // Same file filter the scanner applies, so `-wal`/`-shm` sidecars and
        // older builds' encrypted `.pb` conversations are not counted. A file
        // reachable through several roots is counted once; the first root in
        // scanner order keeps it.
        for path in tm_core::scanner::scan_directory(&root.to_string_lossy(), "*.db") {
            let key = fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
            if seen_files.insert(key) {
                count += 1;
            }
        }
        if count > 0 {
            dirs.push(LocalConversationDir { path: root, count });
        }
    }
    // Presentation order is path-stable; the scanner order above only decides
    // which root a shared file is attributed to.
    dirs.sort_by(|left, right| left.path.cmp(&right.path));
    LocalConversationDatabases { dirs }
}

fn antigravity_status_hint(
    local_conversation_databases: usize,
    cached_sessions: usize,
    detected_connections: usize,
) -> &'static str {
    if local_conversation_databases > 0 && detected_connections == 0 {
        "Local conversation databases are scanned automatically; no RPC sync is needed for them."
    } else if local_conversation_databases == 0 && cached_sessions == 0 && detected_connections == 0
    {
        "No local conversation databases or cached sessions found; start Antigravity before running `tokscale antigravity sync`."
    } else {
        "Run `tokscale antigravity sync` to refresh the local cache before reporting."
    }
}

fn antigravity_data_roots() -> Result<Vec<PathBuf>> {
    let gemini_dir = home_dir()?.join(".gemini");
    let mut roots = Vec::new();
    for name in [
        "antigravity-ide",
        "antigravity",
        "antigravity-backup",
        #[cfg(target_os = "macos")]
        "antigravity-insiders",
    ] {
        let root = gemini_dir.join(name);
        if !roots.contains(&root) {
            roots.push(root);
        }
    }
    Ok(roots)
}

pub fn get_antigravity_cache_dir() -> Result<PathBuf> {
    // Route through `paths::get_config_dir()` so `TOKSCALE_CONFIG_DIR`
    // covers the antigravity sync cache too — without this, an isolated
    // CI profile would still leak to the host's
    // `~/.config/tokscale/antigravity-cache/`. On macOS and Linux without
    // an override the resolved path is byte-identical to the historic
    // hardcoded `~/.config/tokscale/antigravity-cache/`, so existing
    // users see no path change and no data migration is required.
    Ok(crate::paths::get_config_dir().join("antigravity-cache"))
}

pub fn get_antigravity_sessions_dir() -> Result<PathBuf> {
    Ok(get_antigravity_cache_dir()?.join("sessions"))
}

pub fn get_antigravity_manifest_path() -> Result<PathBuf> {
    Ok(get_antigravity_cache_dir()?.join("manifest.json"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AntigravityManifest {
    pub version: i32,
    #[serde(rename = "syncedAt")]
    pub synced_at: Option<String>,
    pub connections: Vec<ManifestConnectionEntry>,
    pub sessions: Vec<ManifestSessionEntry>,
    #[serde(
        rename = "lastAttemptedMs",
        default,
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    last_attempted_ms: BTreeMap<String, u64>,
    /// The local files of each conversation that an RPC answer covers, including
    /// answers without usage. They are not requested again until they change,
    /// whether or not a language server currently lists the conversation.
    #[serde(
        rename = "rpcSources",
        default,
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    rpc_sources: BTreeMap<String, Vec<SourceStamp>>,
    /// The servers that answered for a conversation without covering all of its
    /// files. Only another server, or a change to the files, can add anything.
    #[serde(
        rename = "rpcServersAsked",
        default,
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    servers_asked: BTreeMap<String, ServersAsked>,
    /// Conversations whose last answer held no usage. An older
    /// export of one stays listed, and says nothing about that answer.
    #[serde(
        rename = "rpcAnswersWithoutUsage",
        default,
        skip_serializing_if = "BTreeSet::is_empty"
    )]
    answers_without_usage: BTreeSet<String>,
    /// When each currently unreadable database, by path, was first seen that way.
    #[serde(
        rename = "unreadableSinceMs",
        default,
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    unreadable_since_ms: BTreeMap<String, u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AntigravityConnection {
    pub pid: u32,
    pub port: u16,
    pub(crate) verify_peer: bool,
    pub csrf_token: String,
    pub fingerprint: String,
    /// The `~/.gemini` directory of the app this server belongs to. It serves
    /// the conversations in there. `None` when its command line does not say.
    pub(crate) data_dir: Option<PathBuf>,
}

#[derive(Debug, Clone)]
struct ProcessCandidate {
    pid: u32,
    ppid: u32,
    declared_port: Option<u16>,
    daemon_port: Option<u16>,
    csrf_token: String,
    data_dir: Option<PathBuf>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopHub {
    pid: u32,
    http_port: u16,
    csrf_token: String,
}

fn read_desktop_hubs(directory: &Path) -> HashMap<u32, DesktopHub> {
    let Ok(entries) = fs::read_dir(directory) else {
        return HashMap::new();
    };
    let mut hubs = HashMap::new();
    for entry in entries.flatten() {
        let Some(port) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.strip_prefix("hub_"))
            .and_then(|name| name.strip_suffix(".json"))
            .and_then(|port| port.parse::<u16>().ok())
            .filter(|port| *port > 0)
        else {
            continue;
        };
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if !metadata.is_file() || metadata.len() > 4096 {
            continue;
        }
        let Ok(bytes) = fs::read(entry.path()) else {
            continue;
        };
        let Ok(hub) = serde_json::from_slice::<DesktopHub>(&bytes) else {
            continue;
        };
        if hub.http_port != port || !valid_csrf_token(&hub.csrf_token) {
            continue;
        }
        let modified = metadata.modified().unwrap_or(UNIX_EPOCH);
        if hubs
            .get(&hub.pid)
            .is_none_or(|(previous, _)| modified > *previous)
        {
            hubs.insert(hub.pid, (modified, hub));
        }
    }
    hubs.into_iter().map(|(pid, (_, hub))| (pid, hub)).collect()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrajectorySummary {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "lastModifiedMs")]
    pub last_modified_ms: Option<i64>,
    #[serde(rename = "stepCount")]
    pub step_count: Option<i32>,
    #[serde(rename = "connectionFingerprint")]
    pub connection_fingerprint: String,
    #[serde(skip)]
    idle: bool,
}

impl Default for AntigravityManifest {
    fn default() -> Self {
        Self {
            version: ANTIGRAVITY_MANIFEST_VERSION,
            synced_at: None,
            connections: Vec::new(),
            sessions: Vec::new(),
            last_attempted_ms: BTreeMap::new(),
            rpc_sources: BTreeMap::new(),
            servers_asked: BTreeMap::new(),
            answers_without_usage: BTreeSet::new(),
            unreadable_since_ms: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ManifestConnectionEntry {
    pub fingerprint: String,
    pub pid: u32,
    pub port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ManifestSessionEntry {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "artifactPath")]
    pub artifact_path: String,
    #[serde(rename = "lastModifiedMs")]
    pub last_modified_ms: Option<i64>,
    #[serde(rename = "stepCount")]
    pub step_count: Option<i32>,
    #[serde(rename = "connectionFingerprint")]
    pub connection_fingerprint: String,
    #[serde(rename = "artifactHash")]
    pub artifact_hash: Option<String>,
    /// Written by earlier versions in place of `rpcSources`. Read once so an
    /// upgrade does not request every exported conversation again.
    #[serde(rename = "historicalRpcReusable", default, skip_serializing)]
    historical_rpc_reusable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct SourceStamp {
    /// The file this describes, with symlinks resolved. Another copy, or another
    /// file a link can lead to, may have the same size and time.
    #[serde(default)]
    path: String,
    modified: SystemTime,
    len: u64,
    #[serde(
        rename = "changeCounter",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    change_counter: Option<u32>,
    /// Sidecars with content the database file does not show.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    sidecars: Vec<SidecarStamp>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct SidecarStamp {
    path: PathBuf,
    modified: SystemTime,
    len: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct ServersAsked {
    /// Every file the conversation had at the time.
    source: Vec<SourceStamp>,
    /// Connection fingerprints, which change when a server restarts.
    servers: BTreeSet<String>,
}

/// What earlier syncs learned about a conversation's current files.
#[derive(Debug, Default)]
struct RpcProgress {
    covered: Vec<SourceStamp>,
    /// `None` unless some servers answered and left a file uncovered.
    asked: Option<BTreeSet<String>>,
}

/// What the local files say about getting one conversation's usage.
#[derive(Debug, Clone)]
enum LocalConversation {
    /// The scanner reads its database, or retries one that is briefly locked.
    Scanned,
    /// Only the language server can decode it.
    Encoded(EncodedConversation),
}

#[derive(Debug, Clone)]
struct EncodedConversation {
    /// The files only the language server can decode, and the conversation's
    /// `brain` directories.
    paths: Vec<PathBuf>,
    /// `None` when a file cannot be examined, so no answer can be reused.
    source: Option<Vec<SourceStamp>>,
    last_modified_ms: Option<i64>,
    /// No other directory holds this conversation, readable or not.
    sole_copy: bool,
}

#[derive(Debug, Default)]
struct LocalConversations {
    by_id: BTreeMap<String, LocalConversation>,
    unreadable_since_ms: BTreeMap<String, u64>,
}

#[derive(Debug, Serialize)]
struct AntigravityStatus {
    #[serde(rename = "cacheDir")]
    cache_dir: String,
    #[serde(rename = "manifestPath")]
    manifest_path: String,
    #[serde(rename = "cacheExists")]
    cache_exists: bool,
    #[serde(rename = "sessionsDirExists")]
    sessions_dir_exists: bool,
    #[serde(rename = "manifestExists")]
    manifest_exists: bool,
    #[serde(rename = "detectedConnections")]
    detected_connections: usize,
    #[serde(rename = "localConversationDatabases")]
    local_conversation_databases: usize,
    #[serde(rename = "localConversationDirs")]
    local_conversation_dirs: Vec<LocalConversationDir>,
    #[serde(rename = "cachedSessions")]
    cached_sessions: usize,
    #[serde(rename = "lastSyncedAt")]
    last_synced_at: Option<String>,
}

#[derive(Debug, Clone)]
struct SessionArtifact {
    /// Empty when the language server answered that the session has no usage.
    contents: String,
    uses_file_mtime: bool,
    can_reuse_rpc: bool,
    last_modified_ms: Option<i64>,
    artifact_hash: Option<String>,
}

#[derive(Debug, Clone)]
struct SessionCandidate {
    session_id: String,
    last_modified_ms: Option<i64>,
    artifact_path: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct SyncAntigravityResult {
    /// All discovered work completed without a recoverable RPC failure.
    pub synced: bool,
    /// Some fresh artifacts were persisted, but another RPC failed. The scanner
    /// can safely use the fresh and retained artifacts, but submit must warn.
    pub partial: bool,
    /// Artifacts fetched from a live language server in this run.
    pub sessions: usize,
    /// Older artifacts retained after a recoverable failure or cache reuse.
    pub retained_sessions: usize,
    /// Sessions or connection lists that could not be refreshed in this run.
    pub failed_sessions: usize,
    pub connections: usize,
    /// Nothing needed RPC, so no language server was looked for.
    pub up_to_date: bool,
    pub error: Option<String>,
}

#[derive(Debug, Default)]
struct SyncCacheOutcome {
    synced_sessions: usize,
    retained_sessions: usize,
    deferred_sessions: usize,
    failed_sessions: usize,
    budget_exhausted: bool,
    partial_error: Option<anyhow::Error>,
}

pub fn has_antigravity_cache() -> bool {
    let sessions_dir = match get_antigravity_sessions_dir() {
        Ok(dir) => dir,
        Err(_) => return false,
    };
    if !sessions_dir.exists() {
        return false;
    }
    match fs::read_dir(sessions_dir) {
        Ok(mut entries) => entries.next().is_some(),
        Err(_) => false,
    }
}

pub fn sync_antigravity_cache_with_connections(
    connections: &[AntigravityConnection],
    explicit: bool,
) -> SyncAntigravityResult {
    sync_antigravity_cache_with_connections_and_budget(connections, explicit, None)
}

pub fn sync_antigravity_cache_with_connections_and_budget(
    connections: &[AntigravityConnection],
    explicit: bool,
    budget_ms: Option<u64>,
) -> SyncAntigravityResult {
    let deadline = budget_ms.map(|ms| SyncDeadline::new(Duration::from_millis(ms)));
    sync_antigravity_cache_with_connections_and_deadline(connections, explicit, deadline)
}

fn sync_antigravity_cache_with_connections_and_deadline(
    connections: &[AntigravityConnection],
    explicit: bool,
    deadline: Option<SyncDeadline>,
) -> SyncAntigravityResult {
    if connections.is_empty() {
        return SyncAntigravityResult::default();
    }
    // Only the implicit submit timeout starts after discovery.
    let deadline =
        deadline.or_else(|| (!explicit).then(|| SyncDeadline::new(IMPLICIT_SYNC_DEADLINE)));
    match sync_antigravity_cache_impl_with_deadline(connections, explicit, deadline) {
        Ok(outcome) => {
            let partial = outcome.partial_error.is_some();
            SyncAntigravityResult {
                synced: !partial,
                partial,
                sessions: outcome.synced_sessions,
                retained_sessions: outcome.retained_sessions,
                failed_sessions: outcome.failed_sessions,
                connections: connections.len(),
                up_to_date: false,
                error: outcome.partial_error.map(|err| err.to_string()),
            }
        }
        Err(err) => SyncAntigravityResult {
            synced: false,
            partial: false,
            sessions: 0,
            retained_sessions: 0,
            failed_sessions: 0,
            connections: connections.len(),
            up_to_date: false,
            error: Some(err.to_string()),
        },
    }
}

pub fn sync_antigravity_cache_with_budget(
    explicit: bool,
    budget_ms: Option<u64>,
) -> SyncAntigravityResult {
    let deadline = budget_ms.map(|ms| SyncDeadline::new(Duration::from_millis(ms)));
    sync_antigravity_cache_with_discovery(
        explicit,
        deadline,
        detect_antigravity_connections_with_deadline,
    )
}

fn sync_antigravity_cache_with_discovery(
    explicit: bool,
    deadline: Option<SyncDeadline>,
    discover: impl FnOnce(Option<&SyncDeadline>) -> Result<Vec<AntigravityConnection>>,
) -> SyncAntigravityResult {
    // Finding a language server probes processes and ports, and asking it for a
    // conversation loads that conversation into its memory until it restarts.
    // If the local state cannot be read, fall through and report it from there.
    if matches!(local_usage_is_complete(), Ok(true)) {
        return SyncAntigravityResult {
            synced: true,
            up_to_date: true,
            ..Default::default()
        };
    }
    let discovered = discover(deadline.as_ref());
    if explicit && deadline.is_some_and(|d| d.is_expired()) {
        // No work has been exported yet. The existing manifest is the checkpoint,
        // even if we only discovered a subset of the running servers.
        return SyncAntigravityResult {
            synced: true,
            ..Default::default()
        };
    }
    match discovered {
        Ok(connections) => {
            sync_antigravity_cache_with_connections_and_deadline(&connections, explicit, deadline)
        }
        Err(err) => SyncAntigravityResult {
            error: Some(err.to_string()),
            ..Default::default()
        },
    }
}

/// Whether every local conversation is either scanned directly or already
/// answered for by RPC.
fn local_usage_is_complete() -> Result<bool> {
    let manifest = load_antigravity_manifest()?;
    let local = inspect_local_conversations(&manifest, unix_now_ms())?;
    let previous = sessions_by_id(&manifest);
    if local.by_id.iter().any(|(id, conversation)| {
        needs_rpc(
            &manifest,
            previous.get(id.as_str()).copied(),
            id,
            conversation,
        )
    }) {
        return Ok(false);
    }
    // The earlier reuse marker compares only the newest time directly inside a
    // `brain` directory, which a write further down leaves unchanged. Replace it
    // with `rpcSources` before such a write can go unnoticed.
    let reuses_earlier_marker = local.encoded().any(|(id, _)| {
        previous
            .get(id.as_str())
            .is_some_and(|entry| entry.historical_rpc_reusable)
    });
    if reuses_earlier_marker || local.unreadable_since_ms != manifest.unreadable_since_ms {
        let cache_dir = get_antigravity_cache_dir()?;
        ensure_config_dir()?;
        ensure_dir(&cache_dir)?;
        // A sync that holds the lock records the same times itself.
        if let Ok(_lock) = SyncLockGuard::acquire(&cache_dir) {
            let mut manifest = load_antigravity_manifest()?;
            // Saving drops the reuse markers of earlier versions.
            let settled: Vec<_> = local
                .encoded()
                .filter(|(id, conversation)| {
                    let previous = manifest
                        .sessions
                        .iter()
                        .find(|entry| entry.session_id == **id);
                    !encoded_needs_rpc(&manifest, previous, id, conversation)
                })
                .filter_map(|(id, conversation)| Some((id.clone(), conversation.source.clone()?)))
                .collect();
            manifest.rpc_sources.extend(settled);
            manifest.unreadable_since_ms = local.unreadable_since_ms;
            save_antigravity_manifest(&manifest)?;
        }
    }
    Ok(true)
}

fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or_default()
}

fn sessions_by_id(manifest: &AntigravityManifest) -> HashMap<&str, &ManifestSessionEntry> {
    manifest
        .sessions
        .iter()
        .map(|entry| (entry.session_id.as_str(), entry))
        .collect()
}

fn inspect_local_conversations(
    manifest: &AntigravityManifest,
    now_ms: u64,
) -> Result<LocalConversations> {
    use tm_core::sessions::antigravity_cli::{conversation_db_states, ConversationDbState};

    let mut local = LocalConversations::default();
    let mut databases: Vec<(String, PathBuf)> = conversation_database_roots(&home_dir()?, true)
        .iter()
        .flat_map(|root| tm_core::scanner::scan_directory(&root.to_string_lossy(), "*.db"))
        .filter_map(|path| Some((path.file_stem()?.to_str()?.to_string(), path)))
        .collect();
    databases.sort();
    databases.dedup();
    let (ids, paths): (Vec<String>, Vec<PathBuf>) = databases.into_iter().unzip();
    let states = conversation_db_states(&paths);

    // Copies of one conversation can differ, so each is judged on its own. What
    // one directory holds says nothing about a copy in another.
    let mut encoded: BTreeMap<String, Vec<PathBuf>> = BTreeMap::new();
    let mut databases_in: BTreeMap<PathBuf, HashMap<&str, bool>> = BTreeMap::new();
    for ((id, path), state) in ids.iter().zip(&paths).zip(states) {
        let needs_server = match state {
            ConversationDbState::Readable => false,
            ConversationDbState::Undecodable => true,
            ConversationDbState::Unreadable => {
                let key = path.to_string_lossy().into_owned();
                let since = manifest
                    .unreadable_since_ms
                    .get(&key)
                    .map_or(now_ms, |since| now_ms.min(*since));
                local.unreadable_since_ms.insert(key, since);
                now_ms - since >= UNREADABLE_DATABASE_GRACE.as_millis() as u64
            }
        };
        if needs_server {
            encoded.entry(id.clone()).or_default().push(path.clone());
        }
        local.by_id.insert(id.clone(), LocalConversation::Scanned);
        if let Some(directory) = path.parent() {
            databases_in
                .entry(directory.to_path_buf())
                .or_default()
                .insert(id, needs_server);
        }
    }
    // Two roots can lead to the same directory.
    let databases_in: HashMap<PathBuf, HashMap<&str, bool>> = databases_in
        .into_iter()
        .map(|(directory, found)| (canonical(&directory), found))
        .collect();
    let mut directories_holding: HashMap<String, BTreeSet<PathBuf>> = HashMap::new();
    for (directory, found) in &databases_in {
        for id in found.keys() {
            directories_holding
                .entry(id.to_string())
                .or_default()
                .insert(directory.clone());
        }
    }

    let mut leftovers: Vec<(String, PathBuf)> = Vec::new();
    for root in antigravity_data_roots()? {
        let conversations_dir = root.join("conversations");
        let directory = canonical(&conversations_dir);
        let databases_here = databases_in.get(&directory);
        let database_here = |id: &str| databases_here.and_then(|found| found.get(id)).copied();
        if conversations_dir.exists() {
            for entry in fs::read_dir(&conversations_dir)? {
                let path = entry?.path();
                if !path.is_file() || path.extension().and_then(|ext| ext.to_str()) != Some("pb") {
                    continue;
                }
                let Some(id) = path.file_stem().and_then(|stem| stem.to_str()) else {
                    continue;
                };
                // A database in the same directory replaced it.
                if database_here(id).is_none() {
                    directories_holding
                        .entry(id.to_string())
                        .or_default()
                        .insert(directory.clone());
                    encoded.entry(id.to_string()).or_default().push(path);
                }
            }
        }
        let brain_dir = root.join("brain");
        if brain_dir.exists() {
            for entry in fs::read_dir(&brain_dir)? {
                let entry = entry?;
                let id = entry.file_name().to_string_lossy().to_string();
                if id.trim().is_empty() || id == "tempmediaStorage" || !entry.path().is_dir() {
                    continue;
                }
                // It accompanies a database here that the scanner reads.
                if database_here(&id) != Some(false) {
                    leftovers.push((id, entry.path()));
                }
            }
        }
    }
    // Antigravity writes to a conversation's `brain` directory while it runs, so
    // a change there can precede the one to the conversation file. Without such
    // a file it counts only when no database holds the conversation.
    for (id, path) in leftovers {
        if encoded.contains_key(&id) || !local.by_id.contains_key(&id) {
            encoded.entry(id).or_default().push(path);
        }
    }
    for (id, mut paths) in encoded {
        paths.sort();
        let sole_copy = directories_holding
            .get(&id)
            .is_none_or(|found| found.len() == 1);
        let conversation = LocalConversation::Encoded(EncodedConversation::new(paths, sole_copy));
        local.by_id.insert(id, conversation);
    }
    Ok(local)
}

fn canonical(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// The `conversations` directory of the app that holds this conversation file or
/// `brain` directory.
fn conversations_dir(path: &Path) -> PathBuf {
    let parent = path.parent().unwrap_or(path);
    if path.is_dir() {
        canonical(&parent.with_file_name("conversations"))
    } else {
        canonical(parent)
    }
}

/// No app opens the backup, so whoever knows a conversation in there is the best
/// source there is. That server can still lack some of its history.
fn is_backup(conversations_dir: &Path) -> bool {
    conversations_dir
        .parent()
        .and_then(Path::file_name)
        .is_some_and(|name| name == "antigravity-backup")
}

impl AntigravityConnection {
    fn conversations_dir(&self) -> Option<PathBuf> {
        Some(canonical(&self.data_dir.as_ref()?.join("conversations")))
    }
}

impl EncodedConversation {
    fn new(paths: Vec<PathBuf>, sole_copy: bool) -> Self {
        Self {
            source: source_stamps(&paths),
            last_modified_ms: paths.iter().filter_map(|path| modified_ms(path)).max(),
            paths,
            sole_copy,
        }
    }

    fn files(&self) -> impl Iterator<Item = &PathBuf> {
        self.paths.iter().filter(|path| !path.is_dir())
    }

    /// Whether an answer from this server is the history in `path`. Each app
    /// keeps its own copy, and copies of one conversation can differ.
    fn is_served_by(&self, path: &Path, server: &AntigravityConnection) -> bool {
        let directory = conversations_dir(path);
        is_backup(&directory)
            || server
                .conversations_dir()
                .map_or(self.sole_copy, |served| served == directory)
    }

    /// Whether the scanner already reads the history this server would answer
    /// with.
    fn is_scanned_from(&self, session_id: &str, server: &AntigravityConnection) -> bool {
        let Some(directory) = server.conversations_dir() else {
            return false;
        };
        directory.join(format!("{session_id}.db")).exists()
            && !self
                .files()
                .any(|path| conversations_dir(path) == directory)
    }

    /// Whether these answers leave nothing more to learn about `path`. An answer
    /// without usage says little while another server may still have some.
    fn is_covered(&self, path: &Path, answers: &SessionAnswers<'_>, everyone_asked: bool) -> bool {
        let final_answers = everyone_asked && answers.is_final();
        let directory = conversations_dir(path);
        if !self
            .files()
            .any(|file| conversations_dir(file) == directory)
        {
            // Nothing can load a conversation that has no file left.
            return final_answers
                || answers
                    .reusable()
                    .any(|(_, found)| !found.contents.is_empty());
        }
        answers.reusable().any(|(server, found)| {
            self.is_served_by(path, server)
                && (final_answers
                    || !found.contents.is_empty()
                    || server.conversations_dir().as_ref() == Some(&directory))
        })
    }
}

/// Whether only an RPC can bring this conversation's usage up to date.
fn needs_rpc(
    manifest: &AntigravityManifest,
    previous: Option<&ManifestSessionEntry>,
    session_id: &str,
    conversation: &LocalConversation,
) -> bool {
    match conversation {
        LocalConversation::Scanned => false,
        LocalConversation::Encoded(conversation) => {
            encoded_needs_rpc(manifest, previous, session_id, conversation)
        }
    }
}

fn encoded_needs_rpc(
    manifest: &AntigravityManifest,
    previous: Option<&ManifestSessionEntry>,
    session_id: &str,
    conversation: &EncodedConversation,
) -> bool {
    rpc_progress(manifest, previous, session_id, conversation).leaves_uncovered(conversation)
}

impl RpcProgress {
    fn leaves_uncovered(&self, conversation: &EncodedConversation) -> bool {
        conversation
            .source
            .as_ref()
            .is_none_or(|source| !all_covered(source, &self.covered))
    }
}

fn all_covered(source: &[SourceStamp], covered: &[SourceStamp]) -> bool {
    source.iter().all(|stamp| covered.contains(stamp))
}

fn rpc_progress(
    manifest: &AntigravityManifest,
    previous: Option<&ManifestSessionEntry>,
    session_id: &str,
    conversation: &EncodedConversation,
) -> RpcProgress {
    let Some(source) = &conversation.source else {
        return RpcProgress::default();
    };
    let mut covered: Vec<SourceStamp> = manifest
        .rpc_sources
        .get(session_id)
        .into_iter()
        .flatten()
        .filter(|stamp| source.contains(stamp))
        .cloned()
        .collect();
    let asked = manifest
        .servers_asked
        .get(session_id)
        .filter(|asked| asked.source == *source)
        .map(|asked| asked.servers.clone());
    // The earlier marker does not say which copy the export came from.
    if conversation.sole_copy
        && previous.is_some_and(|entry| {
            entry.historical_rpc_reusable
                && conversation.last_modified_ms.is_some_and(|ms| ms > 0)
                && entry.last_modified_ms == conversation.last_modified_ms
        })
    {
        covered.clone_from(source);
    }
    if covered.is_empty() && asked.is_none() {
        return RpcProgress::default();
    }
    // Without its export, what those answers held has to be requested again.
    if !manifest.answers_without_usage.contains(session_id)
        && !previous.is_none_or(stored_artifact_matches_hash)
    {
        return RpcProgress::default();
    }
    RpcProgress { covered, asked }
}

/// The servers that may still add something to this conversation. Those that can
/// cover one of its files come first.
fn servers_to_ask<'a>(
    connections: &'a [AntigravityConnection],
    session_id: &str,
    conversation: &EncodedConversation,
    progress: &RpcProgress,
) -> Vec<&'a AntigravityConnection> {
    let uncovered: Vec<&PathBuf> = match &conversation.source {
        Some(source) => conversation
            .paths
            .iter()
            .zip(source)
            .filter(|(_, stamp)| !progress.covered.contains(stamp))
            .map(|(path, _)| path)
            .collect(),
        None => conversation.paths.iter().collect(),
    };
    let covers_a_file = |server: &AntigravityConnection| {
        uncovered
            .iter()
            .any(|path| !path.is_dir() && conversation.is_served_by(path, server))
    };
    let (mut servers, others): (Vec<_>, Vec<_>) = connections
        .iter()
        .filter(|server| {
            !progress
                .asked
                .as_ref()
                .is_some_and(|asked| asked.contains(&server.fingerprint))
        })
        .partition(|server| covers_a_file(server));
    servers.extend(
        others
            .into_iter()
            .filter(|server| !conversation.is_scanned_from(session_id, server)),
    );
    servers
}

fn sync_antigravity_cache_impl_with_deadline(
    connections: &[AntigravityConnection],
    explicit: bool,
    deadline: Option<SyncDeadline>,
) -> Result<SyncCacheOutcome> {
    use colored::Colorize;

    let cache_dir = get_antigravity_cache_dir()?;
    let sessions_dir = get_antigravity_sessions_dir()?;
    ensure_config_dir()?;
    ensure_dir(&cache_dir)?;
    ensure_dir(&sessions_dir)?;

    let _lock = SyncLockGuard::acquire(&cache_dir)?;

    let manifest = load_antigravity_manifest()?;
    let mut outcome = SyncCacheOutcome::default();
    let mut rpc = SyncRpc {
        deadline: deadline.as_ref(),
        ..SyncRpc::default()
    };
    let explicit_budget = explicit && deadline.is_some();
    let is_explicit_budget_expiry = |err: &anyhow::Error| -> bool {
        explicit_budget
            && (is_deadline_expired_error(err)
                || (deadline.is_some_and(|d| d.is_expired()) && is_rpc_timeout_error(err)))
    };
    let (summaries, listed, list_errors) =
        list_trajectory_summaries_with_errors(connections, &mut rpc);
    for err in list_errors {
        if is_explicit_budget_expiry(&err) {
            outcome.budget_exhausted = true;
        } else {
            outcome.failed_sessions += 1;
            if outcome.partial_error.is_none() {
                outcome.partial_error = Some(err);
            }
        }
    }
    let local = inspect_local_conversations(&manifest, unix_now_ms())?;
    let previous_sessions = sessions_by_id(&manifest);
    // Conversations with something left to request, and from whom. A server that
    // can add something may not be running.
    let pending: HashMap<&str, (RpcProgress, Vec<&AntigravityConnection>)> = local
        .encoded()
        .filter_map(|(id, conversation)| {
            let previous = previous_sessions.get(id.as_str()).copied();
            let progress = rpc_progress(&manifest, previous, id, conversation);
            progress.leaves_uncovered(conversation).then(|| {
                let servers = servers_to_ask(connections, id, conversation, &progress);
                (id.as_str(), (progress, servers))
            })
        })
        .collect();
    let (export_candidates, settled_candidates): (Vec<_>, Vec<_>) =
        merge_export_candidates(&manifest, &summaries, &local.encoded_candidates())
            .into_iter()
            .partition(|candidate| {
                let id = candidate.session_id.as_str();
                match local.by_id.get(id) {
                    Some(_) => pending
                        .get(id)
                        .is_some_and(|(_, servers)| !servers.is_empty()),
                    // A server can list a session from a store outside the
                    // known directories. Without a listing it was deleted, and
                    // its export is all that is left.
                    None => find_summary_for_candidate(&summaries, id).is_some(),
                }
            });
    let mut next_manifest = AntigravityManifest {
        version: ANTIGRAVITY_MANIFEST_VERSION,
        synced_at: Some(chrono::Utc::now().to_rfc3339()),
        connections: connections
            .iter()
            .map(|connection| ManifestConnectionEntry {
                fingerprint: connection.fingerprint.clone(),
                pid: connection.pid,
                port: connection.port,
            })
            .collect(),
        sessions: Vec::new(),
        last_attempted_ms: manifest.last_attempted_ms.clone(),
        rpc_sources: manifest.rpc_sources.clone(),
        servers_asked: manifest.servers_asked.clone(),
        answers_without_usage: manifest.answers_without_usage.clone(),
        unreadable_since_ms: local.unreadable_since_ms.clone(),
    };
    next_manifest
        .rpc_sources
        .retain(|id, _| matches!(local.by_id.get(id), Some(LocalConversation::Encoded(_))));
    next_manifest
        .servers_asked
        .retain(|id, _| pending.contains_key(id.as_str()));
    next_manifest.answers_without_usage.retain(|id| {
        next_manifest.rpc_sources.contains_key(id) || next_manifest.servers_asked.contains_key(id)
    });
    for candidate in &settled_candidates {
        let id = &candidate.session_id;
        if let Some(previous) = previous_sessions.get(id.as_str()).copied() {
            next_manifest.sessions.push(previous.clone());
            outcome.retained_sessions += 1;
        }
        if pending.contains_key(id.as_str()) {
            continue;
        }
        if let Some(LocalConversation::Encoded(conversation)) = local.by_id.get(id) {
            next_manifest.rpc_sources.extend(
                conversation
                    .source
                    .clone()
                    .map(|source| (id.clone(), source)),
            );
        }
    }

    let mut attempt_clock_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(1)
        .max(1);
    let mut record_attempt = |session_id: &str, map: &mut BTreeMap<String, u64>| {
        // Strictly monotonic within a sync pass so even sub-millisecond
        // attempts preserve FIFO rotation order across budgeted passes.
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(attempt_clock_ms);
        attempt_clock_ms = attempt_clock_ms.saturating_add(1).max(now_ms);
        map.insert(session_id.to_string(), attempt_clock_ms);
    };

    // One budget for the whole sync: the enrichment RPCs it bounds all run
    // under the exclusive cache lock acquired above.
    let mut enrichment = TrajectoryEnrichmentBudget::new();
    let mut visited_session_ids: std::collections::HashSet<String> =
        std::collections::HashSet::new();

    let carry_forward_deferred = |candidates: &[SessionCandidate],
                                  next_manifest: &mut AntigravityManifest,
                                  outcome: &mut SyncCacheOutcome| {
        for deferred in candidates {
            outcome.deferred_sessions += 1;
            if let Some(previous) = previous_sessions.get(deferred.session_id.as_str()).copied() {
                next_manifest.sessions.push(previous.clone());
                outcome.retained_sessions += 1;
            } else if let Some(preserved) = cached_manifest_session_entry(
                &deferred.session_id,
                deferred.last_modified_ms,
                find_summary_for_candidate(&summaries, &deferred.session_id)
                    .map(|summary| summary.connection_fingerprint.as_str())
                    .or_else(|| {
                        connections
                            .first()
                            .map(|connection| connection.fingerprint.as_str())
                    })
                    .unwrap_or_default(),
            ) {
                next_manifest.sessions.push(preserved);
                outcome.retained_sessions += 1;
            }
        }
    };

    if outcome.budget_exhausted {
        carry_forward_deferred(&export_candidates, &mut next_manifest, &mut outcome);
    } else {
        for (idx, candidate) in export_candidates.iter().enumerate() {
            let previous = previous_sessions
                .get(candidate.session_id.as_str())
                .copied();
            if explicit_budget && deadline.is_some_and(|d| d.is_expired()) {
                outcome.budget_exhausted = true;
                carry_forward_deferred(&export_candidates[idx..], &mut next_manifest, &mut outcome);
                break;
            }
            record_attempt(&candidate.session_id, &mut next_manifest.last_attempted_ms);
            let summary = find_summary_for_candidate(&summaries, &candidate.session_id)
                .cloned()
                .unwrap_or_else(|| TrajectorySummary {
                    session_id: candidate.session_id.clone(),
                    last_modified_ms: candidate.last_modified_ms,
                    step_count: None,
                    idle: false,
                    connection_fingerprint: connections
                        .first()
                        .map(|connection| connection.fingerprint.clone())
                        .unwrap_or_default(),
                });
            let id = &candidate.session_id;
            let conversation = match local.by_id.get(id) {
                Some(LocalConversation::Encoded(conversation)) => Some(conversation),
                _ => None,
            };
            let (progress, servers) = match pending.get(id.as_str()) {
                Some((progress, servers)) => (progress, servers.clone()),
                None => (&RpcProgress::default(), connections.iter().collect()),
            };
            let mut answers = fetch_session_answers(
                &summary,
                &listed,
                servers,
                conversation,
                &mut enrichment,
                &mut rpc,
            );
            let expired = answers
                .error
                .as_ref()
                .is_some_and(&is_explicit_budget_expiry);
            if expired {
                outcome.budget_exhausted = true;
                // What some servers answered in time is kept, and the next round
                // of this loop defers the other conversations.
                if answers.asked.is_empty() && answers.artifacts.is_empty() {
                    carry_forward_deferred(
                        &export_candidates[idx..],
                        &mut next_manifest,
                        &mut outcome,
                    );
                    break;
                }
            }
            visited_session_ids.insert(id.clone());

            let mut complete = answers.has_usage();
            let mut replaces_export = true;
            if let Some(conversation) = conversation {
                // What changed while the servers answered is requested again.
                let source = conversation
                    .source
                    .as_ref()
                    .filter(|source| source_stamps(&conversation.paths).as_ref() == Some(*source));
                let answered: Vec<bool> = conversation
                    .paths
                    .iter()
                    .map(|path| conversation.is_covered(path, &answers, true))
                    .collect();
                // Otherwise the export can hold a history that none of these
                // servers has.
                replaces_export = answers.error.is_none()
                    && progress.asked.is_none()
                    && conversation.paths.iter().all(|path| {
                        let mut servers = answers.artifacts.iter().map(|(server, _)| server);
                        !is_backup(&conversations_dir(path))
                            && servers.any(|server| conversation.is_served_by(path, server))
                    });
                let covered: Vec<SourceStamp> = source
                    .into_iter()
                    .flatten()
                    .zip(&answered)
                    .filter(|(stamp, answered)| **answered || progress.covered.contains(stamp))
                    .map(|(stamp, _)| stamp.clone())
                    .collect();
                complete = source.is_some_and(|source| all_covered(source, &covered));
                let mut asked = progress.asked.clone().unwrap_or_default();
                asked.append(&mut answers.asked);
                match source {
                    Some(source) if !complete && !asked.is_empty() => {
                        next_manifest.servers_asked.insert(
                            id.clone(),
                            ServersAsked {
                                source: source.clone(),
                                servers: asked,
                            },
                        );
                    }
                    _ => {
                        next_manifest.servers_asked.remove(id);
                    }
                }
                if covered.is_empty() {
                    next_manifest.rpc_sources.remove(id);
                } else {
                    next_manifest.rpc_sources.insert(id.clone(), covered);
                }
            }
            let error = answers.error.take();
            let artifact = merge_histories(
                answers.into_artifacts(),
                (!replaces_export)
                    .then(|| reusable_export(id, previous))
                    .flatten(),
            )?;
            let recorded = next_manifest.rpc_sources.contains_key(id)
                || next_manifest.servers_asked.contains_key(id);
            if artifact.is_some() || !recorded {
                next_manifest.answers_without_usage.remove(id);
            } else if progress.covered.is_empty() && progress.asked.is_none() {
                next_manifest.answers_without_usage.insert(id.clone());
            }
            if expired && !complete {
                outcome.deferred_sessions += 1;
            } else if let Some(err) = error.filter(|_| !complete) {
                outcome.failed_sessions += 1;
                if outcome.partial_error.is_none() {
                    outcome.partial_error = Some(err);
                }
            }
            if let Some(artifact) = artifact {
                let path = write_session_artifact(
                    &summary.session_id,
                    &artifact.contents,
                    artifact.uses_file_mtime,
                    artifact.last_modified_ms,
                )?;
                next_manifest.sessions.push(ManifestSessionEntry {
                    session_id: summary.session_id.clone(),
                    artifact_path: to_relative_artifact_path(&path)?,
                    last_modified_ms: summary.last_modified_ms,
                    step_count: summary.step_count,
                    connection_fingerprint: summary.connection_fingerprint.clone(),
                    artifact_hash: artifact.artifact_hash,
                    historical_rpc_reusable: false,
                });
                outcome.synced_sessions += 1;
                continue;
            }

            if let Some(previous) = previous {
                next_manifest.sessions.push(previous.clone());
                outcome.retained_sessions += 1;
            } else if let Some(preserved) = cached_manifest_session_entry(
                &candidate.session_id,
                candidate.last_modified_ms,
                &summary.connection_fingerprint,
            ) {
                next_manifest.sessions.push(preserved);
                outcome.retained_sessions += 1;
            }
        }
    }

    next_manifest
        .sessions
        .sort_by(|left, right| left.session_id.cmp(&right.session_id));
    next_manifest
        .sessions
        .dedup_by(|left, right| left.session_id == right.session_id);
    if !outcome.budget_exhausted {
        let live_candidate_ids: std::collections::HashSet<&str> = export_candidates
            .iter()
            .map(|candidate| candidate.session_id.as_str())
            .collect();
        next_manifest
            .last_attempted_ms
            .retain(|session_id, _| live_candidate_ids.contains(session_id.as_str()));
    }
    // A server that is gone never returns under the same fingerprint. The entry
    // stays, as it also says that the export may hold more than one history.
    for asked in next_manifest.servers_asked.values_mut() {
        asked.servers.retain(|fingerprint| {
            connections
                .iter()
                .any(|server| server.fingerprint == *fingerprint)
        });
    }
    save_antigravity_manifest(&next_manifest)?;
    if !outcome.budget_exhausted {
        cleanup_stale_session_artifacts(&manifest, &next_manifest)?;
    } else if !visited_session_ids.is_empty() {
        cleanup_stale_session_artifacts_for_visited(
            &manifest,
            &next_manifest,
            &visited_session_ids,
        )?;
    }

    let count = next_manifest.sessions.len();

    if explicit && outcome.partial_error.is_none() {
        println!("\n  {}", "Antigravity sync".cyan());
        println!(
            "  {}",
            "Synced local Antigravity cache from running language servers.".bright_black()
        );
        println!(
            "  {}",
            format!("cache: {}", cache_dir.display()).bright_black()
        );
        println!(
            "  {}",
            format!("known sessions: {}", manifest.sessions.len()).bright_black()
        );
        println!(
            "  {}",
            format!("detected connections: {}", connections.len()).bright_black()
        );
        println!(
            "  {}",
            format!("detected sessions: {}", summaries.len()).bright_black()
        );
        println!(
            "  {}",
            format!("local conversations: {}", local.by_id.len()).bright_black()
        );
        println!(
            "  {}",
            format!("export candidates: {}", export_candidates.len()).bright_black()
        );
        println!(
            "  {}",
            format!("cached sessions after sync: {}", count).bright_black()
        );
        if outcome.budget_exhausted {
            println!(
                "  {}",
                format!(
                    "budget reached: {} synced, {} retained, {} deferred (manifest checkpointed)",
                    outcome.synced_sessions, outcome.retained_sessions, outcome.deferred_sessions
                )
                .bright_black()
            );
        }
        println!();
    }

    Ok(outcome)
}

fn is_deadline_expired_error(err: &anyhow::Error) -> bool {
    err.chain()
        .any(|cause| cause.is::<SyncDeadlineExpiredError>())
}

fn is_rpc_timeout_error(err: &anyhow::Error) -> bool {
    err.chain().any(|cause| {
        if cause.is::<SyncDeadlineExpiredError>() {
            return true;
        }
        if let Some(io_err) = cause.downcast_ref::<std::io::Error>() {
            return matches!(
                io_err.kind(),
                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
            );
        }
        let message = cause.to_string().to_ascii_lowercase();
        message.contains("timed out") || message.contains("timeout")
    })
}

pub fn run_antigravity_sync(budget_ms: Option<u64>) -> Result<()> {
    let result = sync_antigravity_cache_with_budget(true, budget_ms);
    if let Some(err) = result.error {
        anyhow::bail!("{err}");
    }
    if result.up_to_date {
        println!("No Antigravity conversation needs an RPC sync.");
    } else if result.connections == 0 && result.synced {
        println!("Antigravity sync budget reached during discovery. Cache unchanged.");
    } else if result.connections == 0 {
        println!(
            "No Antigravity language-server connections detected. Desktop usage was not synced."
        );
        println!("Run `tokscale antigravity status` to check cached usage and local databases.");
    }
    Ok(())
}

pub fn run_antigravity_status(json: bool) -> Result<()> {
    use colored::Colorize;

    let cache_dir = get_antigravity_cache_dir()?;
    let sessions_dir = get_antigravity_sessions_dir()?;
    let manifest_path = get_antigravity_manifest_path()?;
    // Report exactly the live servers available to usage sync. This
    // uses sync discovery (including its authenticated desktop heartbeat).
    let connections = detect_antigravity_connections()?;
    let local = local_conversation_databases();
    let manifest = load_antigravity_manifest()?;

    let status = AntigravityStatus {
        cache_dir: cache_dir.display().to_string(),
        manifest_path: manifest_path.display().to_string(),
        cache_exists: cache_dir.exists(),
        sessions_dir_exists: sessions_dir.exists(),
        manifest_exists: manifest_path.exists(),
        detected_connections: connections.len(),
        local_conversation_databases: local.total(),
        local_conversation_dirs: local.dirs,
        cached_sessions: manifest.sessions.len(),
        last_synced_at: manifest.synced_at,
    };

    if json {
        println!("{}", serde_json::to_string_pretty(&status)?);
        return Ok(());
    }

    println!("\n  {}", "Antigravity status".cyan());
    println!(
        "  {}",
        format!("cache dir: {}", status.cache_dir).bright_black()
    );
    println!(
        "  {}",
        format!("sessions dir: {}", bool_label(status.sessions_dir_exists)).bright_black()
    );
    println!(
        "  {}",
        format!("manifest: {}", bool_label(status.manifest_exists)).bright_black()
    );
    println!(
        "  {}",
        format!("detected connections: {}", status.detected_connections).bright_black()
    );
    println!(
        "  {}",
        format!("cached sessions: {}", status.cached_sessions).bright_black()
    );
    if let Some(last_synced_at) = &status.last_synced_at {
        println!(
            "  {}",
            format!("last synced: {}", last_synced_at).bright_black()
        );
    }
    println!(
        "  {}",
        format!(
            "local conversation databases: {}",
            status.local_conversation_databases
        )
        .bright_black()
    );
    for dir in &status.local_conversation_dirs {
        println!(
            "    {}",
            format!("{}: {}", dir.path.display(), dir.count).bright_black()
        );
    }
    println!(
        "  {}",
        antigravity_status_hint(
            status.local_conversation_databases,
            status.cached_sessions,
            status.detected_connections,
        )
        .bright_black()
    );
    println!();
    Ok(())
}

pub fn run_antigravity_purge_cache() -> Result<()> {
    use colored::Colorize;

    let cache_dir = get_antigravity_cache_dir()?;
    let cache_lock = CacheOperationLockGuard::acquire(&cache_dir, "Antigravity cache operation")?;
    if cache_dir.exists() {
        // Hold the same legacy-visible lock as sync while purging. An old
        // binary does not know the parent lock, so a pre-delete PID check
        // alone leaves a TOCTOU window for it to create `sync.lock`.
        let _sync_lock = SyncLockGuard::acquire_with_cache_lock(&cache_dir, cache_lock)?;
        for entry in fs::read_dir(&cache_dir)? {
            let entry = entry?;
            if entry.file_name() == "sync.lock" {
                continue;
            }
            let path = entry.path();
            if path.is_dir() {
                fs::remove_dir_all(path)?;
            } else {
                fs::remove_file(path)?;
            }
        }
        println!(
            "\n  {}\n",
            format!("✓ Deleted {}", cache_dir.display()).green()
        );
    } else {
        println!("\n  {}\n", "No Antigravity cache to delete.".bright_black());
    }
    Ok(())
}

fn ensure_dir(path: &Path) -> Result<()> {
    if !path.exists() {
        fs::create_dir_all(path)?;
    }
    Ok(())
}

fn ensure_config_dir() -> Result<()> {
    let config_dir = crate::paths::get_config_dir();
    if !config_dir.exists() {
        fs::create_dir_all(&config_dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&config_dir, fs::Permissions::from_mode(0o700))?;
        }
    }
    Ok(())
}

#[derive(Debug)]
struct SyncLockGuard {
    _cache_lock: CacheOperationLockGuard,
    _os_file: std::fs::File,
    path: PathBuf,
    record: String,
}

/// Serializes operations that create or remove the cache directory itself.
///
/// `sync.lock` lives inside that directory, so it cannot protect its own
/// inode from `purge-cache`: removing the directory unlinks a held lock while
/// a later sync creates and locks a replacement. Keep this lock beside the
/// cache instead, where purge never removes it.
#[derive(Debug)]
struct CacheOperationLockGuard {
    _file: std::fs::File,
}

impl CacheOperationLockGuard {
    fn acquire(cache_dir: &Path, operation: &str) -> Result<Self> {
        let lock_path = cache_dir.with_extension("lock");
        if let Some(parent) = lock_path.parent() {
            std::fs::create_dir_all(parent).with_context(|| {
                format!(
                    "Failed to create Antigravity lock directory at {}",
                    parent.display()
                )
            })?;
        }

        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&lock_path)
            .with_context(|| {
                format!(
                    "Failed to open Antigravity cache operation lock at {}",
                    lock_path.display()
                )
            })?;

        match file.try_lock_exclusive() {
            Ok(()) => Ok(Self { _file: file }),
            Err(err) if crate::storage::is_lock_contention(&err) => {
                anyhow::bail!("Another tokscale {operation} is in progress; aborting")
            }
            Err(err) => Err(anyhow::Error::new(err)
                .context("Failed to acquire Antigravity cache operation lock")),
        }
    }
}

impl Drop for CacheOperationLockGuard {
    fn drop(&mut self) {
        // Explicitly release the OS lock before closing the descriptor. On
        // Unix, `close()` alone leaves an `flock` held while a concurrently
        // forked child still shares the open file description before `exec`.
        let _ = self._file.unlock();
    }
}

impl SyncLockGuard {
    /// Take exclusive ownership of the Antigravity sync for as long as the
    /// returned guard lives.
    ///
    /// Ownership is the kernel's exclusive lock on the file, not the bytes
    /// inside it. The previous protocol created the lock file, then wrote its
    /// pid, then probed that pid's liveness to decide whether to unlink and
    /// retry — a read-decide-unlink sequence that is not atomic. Two
    /// contenders could find the same dead owner and both proceed, a
    /// contender arriving before the pid was written read an empty file and
    /// evicted a live owner, and a recycled pid could make a stranger look
    /// like the owner. The companion OS lock prevents those races between new
    /// binaries, while the visible PID record remains readable by older
    /// binaries during a rolling upgrade.
    ///
    /// On normal release the guard removes only its own visible record while
    /// holding the companion lock. After a crash, a surviving visible record
    /// fails closed and requires the documented user-mediated recovery.
    fn acquire(cache_dir: &Path) -> Result<Self> {
        let cache_lock = CacheOperationLockGuard::acquire(cache_dir, "antigravity sync")?;
        Self::acquire_with_cache_lock(cache_dir, cache_lock)
    }

    fn acquire_with_cache_lock(
        cache_dir: &Path,
        cache_lock: CacheOperationLockGuard,
    ) -> Result<Self> {
        if !cache_dir.exists() {
            std::fs::create_dir_all(cache_dir).with_context(|| {
                format!(
                    "Failed to create Antigravity cache directory at {}",
                    cache_dir.display()
                )
            })?;
        }

        // Keep the OS-held exclusion out of the legacy PID file. On Windows,
        // locking `sync.lock` can make legacy readers fail and unlink it.
        let os_path = cache_dir.join("sync.os.lock");
        let lock_path = cache_dir.join("sync.lock");
        let os_file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&os_path)
            .with_context(|| {
                format!(
                    "Failed to open Antigravity OS sync lock at {}",
                    os_path.display()
                )
            })?;

        match os_file.try_lock_exclusive() {
            Ok(()) => {}
            Err(err) if crate::storage::is_lock_contention(&err) => {
                // Name the owner when the recorded pid is still alive. A pid
                // left by a crashed run would only mislead, and the lock is
                // already ours to wait on either way.
                let owner = read_sync_lock(&lock_path)
                    .filter(|(pid, _)| pid_is_alive(*pid))
                    .map(|(pid, _)| format!(" (pid {pid})"))
                    .unwrap_or_default();
                anyhow::bail!("Another tokscale antigravity sync is in progress{owner}; aborting");
            }
            Err(err) => {
                return Err(
                    anyhow::Error::new(err).context("Failed to acquire Antigravity sync lock")
                );
            }
        }

        // Serialize new-format publication before creating the legacy-visible
        // record. A contender that loses the OS lock has not created any PID
        // file to strand, and normal release removes the PID file before
        // releasing this companion lock.
        let record = publish_legacy_readable_lock(&lock_path)?;

        Ok(SyncLockGuard {
            _cache_lock: cache_lock,
            _os_file: os_file,
            path: lock_path,
            record,
        })
    }
}

/// Atomically publishes a complete record that old binaries recognize before
/// any new binary attempts the OS lock. Existing paths are never reclaimed:
/// a legacy process can replace them between observation and unlink.
fn publish_legacy_readable_lock(lock_path: &Path) -> Result<String> {
    if lock_path.exists() {
        return Err(existing_sync_lock_error(lock_path));
    }

    let temp_path = lock_path.with_extension(format!(
        "lock.{}.{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    let mut temp = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temp_path)
        .with_context(|| {
            format!(
                "Failed to prepare Antigravity sync lock at {}",
                temp_path.display()
            )
        })?;
    writeln!(
        temp,
        "{} {}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    )?;
    drop(temp);
    let record = std::fs::read_to_string(&temp_path)?;

    let published = fs::hard_link(&temp_path, lock_path);
    let _ = fs::remove_file(&temp_path);
    match published {
        Ok(()) => Ok(record),
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            let owner = read_sync_lock(lock_path)
                .filter(|(pid, _)| pid_is_alive(*pid))
                .map(|(pid, _)| format!(" (pid {pid})"))
                .unwrap_or_default();
            anyhow::bail!("Another tokscale antigravity sync is in progress{owner}; aborting")
        }
        Err(err) => {
            Err(anyhow::Error::new(err)
                .context("Failed to publish Antigravity sync lock atomically"))
        }
    }
}

fn existing_sync_lock_error(lock_path: &Path) -> anyhow::Error {
    if let Some((pid, _)) = read_sync_lock(lock_path).filter(|(pid, _)| pid_is_alive(*pid)) {
        anyhow::anyhow!(
            "Another tokscale Antigravity sync may be in progress (pid {pid}); do not remove '{}' until that process has stopped. If it has stopped, remove '{}' and retry.",
            lock_path.display(),
            lock_path.display()
        )
    } else {
        anyhow::anyhow!(
            "Antigravity sync lock at '{}' already exists. To avoid overlapping a possible active sync during a rolling upgrade, tokscale will not replace it automatically. Confirm no tokscale Antigravity sync is running, then remove '{}' and retry.",
            lock_path.display(),
            lock_path.display()
        )
    }
}

impl Drop for SyncLockGuard {
    fn drop(&mut self) {
        // The companion OS lock remains held while deleting. New-format
        // contenders cannot publish until this record has gone, and the
        // comparison prevents deleting an unexpected successor.
        if std::fs::read_to_string(&self.path).ok().as_deref() == Some(&self.record) {
            let _ = fs::remove_file(&self.path);
        }
        let _ = self._os_file.unlock();
    }
}

fn read_sync_lock(path: &Path) -> Option<(u32, u64)> {
    let contents = std::fs::read_to_string(path).ok()?;
    let mut parts = contents.split_whitespace();
    let pid = parts.next()?.parse::<u32>().ok()?;
    let timestamp = parts.next()?.parse::<u64>().ok()?;
    Some((pid, timestamp))
}

pub fn load_antigravity_manifest() -> Result<AntigravityManifest> {
    let manifest_path = get_antigravity_manifest_path()?;
    if !manifest_path.exists() {
        return Ok(AntigravityManifest::default());
    }

    let content = fs::read_to_string(&manifest_path).with_context(|| {
        format!(
            "Failed to read Antigravity manifest at {}",
            manifest_path.display()
        )
    })?;

    let manifest = match serde_json::from_str::<AntigravityManifest>(&content) {
        Ok(manifest) => manifest,
        Err(err) => {
            let backup_path = backup_corrupted_manifest(&manifest_path);
            eprintln!(
                "Warning: Antigravity manifest at {} is corrupted: {err}; starting fresh{}",
                manifest_path.display(),
                backup_path
                    .map(|p| format!(" (moved aside to {})", p.display()))
                    .unwrap_or_default()
            );
            return Ok(AntigravityManifest::default());
        }
    };

    if manifest.version > ANTIGRAVITY_MANIFEST_VERSION {
        anyhow::bail!(
            "Manifest from a newer tokscale version detected; refusing to overwrite (got version {}, supported {})",
            manifest.version,
            ANTIGRAVITY_MANIFEST_VERSION
        );
    }

    if manifest.version < ANTIGRAVITY_MANIFEST_VERSION {
        eprintln!(
            "Info: Antigravity manifest at {} is at version {} (current {}); starting fresh",
            manifest_path.display(),
            manifest.version,
            ANTIGRAVITY_MANIFEST_VERSION
        );
        return Ok(AntigravityManifest::default());
    }

    Ok(manifest)
}

fn backup_corrupted_manifest(manifest_path: &Path) -> Option<PathBuf> {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let file_name = manifest_path.file_name()?.to_string_lossy().to_string();
    let backup_name = format!("{file_name}.corrupt-{timestamp}");
    let backup_path = manifest_path.with_file_name(backup_name);
    fs::rename(manifest_path, &backup_path).ok()?;
    Some(backup_path)
}

pub fn save_antigravity_manifest(manifest: &AntigravityManifest) -> Result<()> {
    ensure_config_dir()?;
    let manifest_path = get_antigravity_manifest_path()?;
    let json = serde_json::to_string_pretty(manifest)?;
    atomic_write_file(&manifest_path, &json)
}

fn write_session_artifact(
    session_id: &str,
    contents: &str,
    uses_file_mtime: bool,
    last_modified_ms: Option<i64>,
) -> Result<PathBuf> {
    let file_name = session_artifact_file_stem(session_id);
    let path = get_antigravity_sessions_dir()?.join(format!("{}.jsonl", file_name));
    // Verify the artifact itself so a missing or corrupted cache is repaired
    // even when the manifest still describes the expected content. Never bump
    // mtime on an unchanged artifact: untimestamped usage falls back to file
    // mtime, so touching it would shift historical usage into today.
    if cached_artifact_matches(&path, contents.as_bytes()).unwrap_or(false) {
        return Ok(path);
    }
    let target_mtime = if uses_file_mtime {
        last_modified_ms
            .filter(|&ms| ms > 0)
            .map(|ms| UNIX_EPOCH + Duration::from_millis(ms as u64))
            .or_else(|| fs::metadata(&path).and_then(|meta| meta.modified()).ok())
    } else {
        None
    };
    atomic_write_file_with_mtime(&path, contents, target_mtime)?;
    Ok(path)
}

fn cached_artifact_matches(path: &Path, mut contents: &[u8]) -> std::io::Result<bool> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_file() || metadata.len() != contents.len() as u64 {
        return Ok(false);
    }

    let mut reader = BufReader::new(fs::File::open(path)?);
    loop {
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            return Ok(contents.is_empty());
        }
        let Some(remaining) = contents.strip_prefix(chunk) else {
            return Ok(false);
        };
        contents = remaining;
        let count = chunk.len();
        reader.consume(count);
    }
}

fn source_stamps(paths: &[PathBuf]) -> Option<Vec<SourceStamp>> {
    paths.iter().map(|path| source_stamp(path)).collect()
}

/// Identify a source's current content, following a symlink to it.
fn source_stamp(path: &Path) -> Option<SourceStamp> {
    let metadata = fs::metadata(path).ok()?;
    // A path that is not valid Unicode could not be written to the manifest.
    let resolved = fs::canonicalize(path).ok()?.to_string_lossy().into_owned();
    if metadata.is_dir() {
        return directory_stamp(path, &metadata, resolved);
    }
    let mut change_counter = None;
    let mut sidecars = Vec::new();
    if path.extension().is_some_and(|extension| extension == "db") {
        for (path, metadata) in tm_core::sqlite_sidecars::pending_sidecars(path).ok()? {
            sidecars.push(SidecarStamp {
                path,
                modified: metadata.modified().ok()?,
                len: metadata.len(),
            });
        }
        let mut header = [0; 100];
        if fs::File::open(path).ok()?.read_exact(&mut header).is_ok()
            && header.starts_with(b"SQLite format 3\0")
        {
            change_counter = Some(u32::from_be_bytes(header[24..28].try_into().ok()?));
        }
    }
    Some(SourceStamp {
        path: resolved,
        modified: metadata.modified().ok()?,
        len: metadata.len(),
        change_counter,
        sidecars,
    })
}

/// The latest change anywhere inside a `brain` directory and the size of its
/// files. Transcripts sit a few levels down, where writing to one leaves the
/// directories above it unchanged. Symlinks inside are not followed.
fn directory_stamp(root: &Path, metadata: &fs::Metadata, resolved: String) -> Option<SourceStamp> {
    /// Far beyond what one conversation holds.
    const MAX_ENTRIES: usize = 10_000;

    let mut modified = metadata.modified().ok()?;
    let mut len = 0_u64;
    let mut entries = 0;
    let mut directories = std::collections::VecDeque::from([root.to_path_buf()]);
    while let Some(directory) = directories.pop_front() {
        // An entry that cannot be read must not reopen the answer every time.
        let Ok(children) = fs::read_dir(directory) else {
            continue;
        };
        let mut children: Vec<_> = children.flatten().map(|child| child.path()).collect();
        // Sorted, so that reaching the limit gives the same stamp every time.
        children.sort();
        for child in children {
            entries += 1;
            if entries > MAX_ENTRIES {
                directories.clear();
                break;
            }
            // Windows refreshes the times in a directory listing only once a
            // file is closed, so ask the file itself.
            let Ok(metadata) = fs::symlink_metadata(&child) else {
                continue;
            };
            modified = metadata
                .modified()
                .map_or(modified, |time| modified.max(time));
            if metadata.is_dir() {
                directories.push_back(child);
            } else if metadata.is_file() {
                len = len.saturating_add(metadata.len());
            }
        }
    }
    Some(SourceStamp {
        path: resolved,
        modified,
        len,
        change_counter: None,
        sidecars: Vec::new(),
    })
}

fn stored_artifact_matches_hash(entry: &ManifestSessionEntry) -> bool {
    use sha2::{Digest, Sha256};

    let Some(hash) = entry
        .artifact_hash
        .as_deref()
        .and_then(|hash| hash.strip_prefix("sha256:"))
    else {
        return false;
    };
    let Ok(path) = resolve_cache_relative_artifact_path(&entry.artifact_path) else {
        return false;
    };
    let Ok(cache_dir) = get_antigravity_cache_dir() else {
        return false;
    };
    // The resolver follows symlinks for containment checks. Validate the
    // original directory entry so a fresh export can repair a symlink.
    let original = cache_dir.join(normalize_artifact_path_separators(&entry.artifact_path));
    if !fs::symlink_metadata(original).is_ok_and(|metadata| metadata.is_file()) {
        return false;
    }
    let Ok(mut file) = fs::File::open(&path) else {
        return false;
    };
    let mut digest = Sha256::new();
    std::io::copy(&mut file, &mut digest).is_ok() && format!("{:x}", digest.finalize()) == hash
}

fn to_relative_artifact_path(path: &Path) -> Result<String> {
    Ok(path
        .strip_prefix(get_antigravity_cache_dir()?)
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|_| path.to_string_lossy().to_string()))
}

fn delete_artifact_relative_path(relative_path: &str) -> Result<bool> {
    let artifact_path = resolve_cache_relative_artifact_path(relative_path)?;
    if artifact_path.exists() {
        fs::remove_file(&artifact_path)?;
        return Ok(true);
    }
    Ok(false)
}

/// Rewrite `\` to `/` so a stored path parses the same way on every platform.
///
/// `to_relative_artifact_path` renders with `Path::to_string_lossy`, so a
/// manifest written on Windows records `sessions\<id>.jsonl`. Normalising here
/// also tightens the Unix side: `Path` does not treat `\` as a separator
/// there, so `..\..\escape.jsonl` would otherwise reach the traversal check
/// below as one innocuous file name.
///
/// Safe against false positives because `sanitize_session_id` replaces every
/// character outside `[A-Za-z0-9._-]` with `-`, so a generated artifact name
/// can never legitimately contain a backslash.
///
/// `stale_relative_paths` keys its comparison through this same function.
/// Normalising only at deletion made the two disagree about which entries name
/// the same file, and deletion runs after the manifest has been written.
fn normalize_artifact_path_separators(relative_path: &str) -> String {
    relative_path.replace('\\', "/")
}

fn resolve_cache_relative_artifact_path(relative_path: &str) -> Result<PathBuf> {
    let normalized = normalize_artifact_path_separators(relative_path);
    let relative = Path::new(&normalized);
    if relative.is_absolute() {
        anyhow::bail!("Artifact path must stay within cache root");
    }

    if relative.components().any(|component| {
        matches!(
            component,
            std::path::Component::ParentDir
                | std::path::Component::RootDir
                | std::path::Component::Prefix(_)
        )
    }) {
        anyhow::bail!("Artifact path must stay within cache root");
    }

    let path_text = relative.to_string_lossy();
    if !path_text.starts_with("sessions/") || !path_text.ends_with(".jsonl") {
        anyhow::bail!("Artifact path must point to a session artifact");
    }

    let cache_dir = get_antigravity_cache_dir()?;
    let candidate = cache_dir.join(relative);

    let canonical_root = cache_dir
        .canonicalize()
        .unwrap_or_else(|_| cache_dir.clone());
    let canonical_sessions = canonical_root.join("sessions");

    if candidate.exists() {
        let canonical_candidate = candidate.canonicalize().with_context(|| {
            format!(
                "Failed to canonicalize artifact path {}",
                candidate.display()
            )
        })?;
        if !canonical_candidate.starts_with(&canonical_sessions) {
            anyhow::bail!("Artifact path must stay within sessions cache root");
        }
        return Ok(canonical_candidate);
    }

    Ok(candidate)
}

#[cfg(test)]
pub fn delete_session_artifact(relative_path: &str) -> Result<bool> {
    delete_artifact_relative_path(relative_path)
}

fn sanitize_session_id(session_id: &str) -> String {
    let sanitized: String = session_id
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '-'
            }
        })
        .collect();

    let trimmed = sanitized.trim_matches('-');
    if trimmed.is_empty() {
        "session".to_string()
    } else {
        trimmed.to_string()
    }
}

fn session_artifact_file_stem(session_id: &str) -> String {
    use sha2::{Digest, Sha256};

    let sanitized = sanitize_session_id(session_id);
    let hash = Sha256::digest(session_id.as_bytes());
    let hash_prefix = format!("{:x}", hash);
    format!("{}-{}", sanitized, &hash_prefix[..16])
}

/// Opens this session's cached artifact for reading, or `None` when there is
/// nothing readable at its path.
///
/// The `is_file` check matters: `File::open` succeeds on a directory, and
/// `BufReader::lines` on that handle yields `Err(EISDIR)` on every call
/// without ever terminating.
fn open_cached_artifact(session_id: &str) -> Option<BufReader<fs::File>> {
    let sessions_dir = get_antigravity_sessions_dir().ok()?;
    let file_name = session_artifact_file_stem(session_id);
    let path = sessions_dir.join(format!("{}.jsonl", file_name));
    if !path.is_file() {
        return None;
    }
    fs::File::open(&path).ok().map(BufReader::new)
}

/// The `usage` records in a cached artifact, in file order.
///
/// Reading stops at the first read error instead of skipping it: a
/// persistent error (`EISDIR`, `EIO`) is returned again on every subsequent
/// read, so skipping it would loop forever. tokscale writes these artifacts
/// itself, so a line that fails to parse is still skipped individually.
fn cached_artifact_usage_lines(reader: impl BufRead) -> impl Iterator<Item = Value> {
    reader
        .lines()
        .map_while(Result::ok)
        .filter_map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                return None;
            }
            serde_json::from_str::<Value>(trimmed).ok()
        })
        .filter(|value| value.get("type").and_then(Value::as_str) == Some("usage"))
}

fn cached_artifact_has_timestamps(session_id: &str) -> bool {
    let Some(reader) = open_cached_artifact(session_id) else {
        return false;
    };
    cached_artifact_usage_lines(reader).any(|value| {
        value
            .get("timestamp")
            .and_then(parse_timestamp_value)
            .is_some()
    })
}

/// Usage timestamps already recorded in this session's cached artifact, keyed
/// like [`usage_timestamps_from_trajectory`] so the normaliser falls back to
/// them per usage identity (`response:<id>` and `message:<id>`; the artifact
/// records both).
///
/// This is what survives a failed trajectory enrichment. Regenerating from
/// metadata alone would reset every enriched timestamp to null, while keeping
/// the whole cached artifact would drop any usage the session gained since;
/// for a trajectory that stays over the RPC body cap, that is every sync.
/// Recovering per response keeps the old timestamps and admits the new usage,
/// each exactly once.
fn cached_usage_timestamps(session_id: &str) -> HashMap<String, i64> {
    let mut timestamps = HashMap::new();
    let Some(reader) = open_cached_artifact(session_id) else {
        return timestamps;
    };
    for value in cached_artifact_usage_lines(reader) {
        if let Some(timestamp) = value.get("timestamp").and_then(parse_timestamp_value) {
            insert_usage_timestamp(&mut timestamps, &value, timestamp);
        }
    }
    timestamps
}

fn cached_manifest_session_entry(
    session_id: &str,
    last_modified_ms: Option<i64>,
    connection_fingerprint: &str,
) -> Option<ManifestSessionEntry> {
    if !cached_artifact_has_timestamps(session_id) {
        return None;
    }
    let sessions_dir = get_antigravity_sessions_dir().ok()?;
    let file_name = session_artifact_file_stem(session_id);
    let path = sessions_dir.join(format!("{}.jsonl", file_name));
    let relative_path = to_relative_artifact_path(&path).ok()?;
    let contents = fs::read_to_string(&path).ok()?;
    let artifact_hash = Some(artifact_hash(&contents));
    let step_count = contents.lines().filter(|l| !l.trim().is_empty()).count();
    Some(ManifestSessionEntry {
        session_id: session_id.to_string(),
        artifact_path: relative_path,
        last_modified_ms,
        step_count: i32::try_from(step_count).ok(),
        connection_fingerprint: connection_fingerprint.to_string(),
        artifact_hash,
        historical_rpc_reusable: false,
    })
}

fn atomic_write_file(path: &Path, contents: &str) -> Result<()> {
    atomic_write_file_with_mtime(path, contents, None)
}

fn atomic_write_file_with_mtime(
    path: &Path,
    contents: &str,
    mtime: Option<SystemTime>,
) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("Invalid cache path"))?;
    if !parent.exists() {
        fs::create_dir_all(parent)?;
    }

    let temp_name = format!(
        ".tmp-{}-{}",
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("antigravity"),
        std::process::id()
    );
    let temp_path = parent.join(temp_name);

    #[cfg(unix)]
    {
        use std::fs::OpenOptions;
        use std::os::unix::fs::OpenOptionsExt;

        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&temp_path)?;
        file.write_all(contents.as_bytes())?;
        if let Some(target_time) = mtime {
            let _ = file.set_modified(target_time);
        }
    }

    #[cfg(not(unix))]
    {
        fs::write(&temp_path, contents)?;
        if let Some(target_time) = mtime {
            let _ = fs::File::options()
                .write(true)
                .open(&temp_path)
                .and_then(|file| file.set_modified(target_time));
        }
    }

    if let Err(err) = tm_core::fs_atomic::replace_file(&temp_path, path) {
        let _ = fs::remove_file(&temp_path);
        return Err(anyhow::anyhow!(
            "Failed to persist file atomically (temp: {}, final: {}): {}",
            temp_path.display(),
            path.display(),
            err
        ));
    }

    Ok(())
}

fn bool_label(value: bool) -> &'static str {
    if value {
        "yes"
    } else {
        "no"
    }
}

pub fn detect_antigravity_connections() -> Result<Vec<AntigravityConnection>> {
    detect_antigravity_connections_with_deadline(None)
}

fn detect_antigravity_connections_with_deadline(
    deadline: Option<&SyncDeadline>,
) -> Result<Vec<AntigravityConnection>> {
    if deadline.is_some_and(SyncDeadline::is_expired) {
        return Err(SyncDeadlineExpiredError.into());
    }
    connections_from_candidates(detect_process_candidates(true, deadline)?, true, deadline)
}

fn connections_from_candidates(
    candidates: Vec<ProcessCandidate>,
    include_desktop_descriptors: bool,
    deadline: Option<&SyncDeadline>,
) -> Result<Vec<AntigravityConnection>> {
    let mut connections = Vec::new();

    for candidate in candidates {
        // The legacy quota client does not verify ownership of its socket.
        if !include_desktop_descriptors && candidate.daemon_port.is_some() {
            continue;
        }
        let listeners =
            find_listening_ports(candidate.pid, candidate.daemon_port.is_some(), deadline)?;
        let ports = candidate_probe_ports(&candidate, listeners);
        for port in ports {
            let connection = AntigravityConnection {
                pid: candidate.pid,
                port,
                verify_peer: candidate.daemon_port.is_some(),
                csrf_token: candidate.csrf_token.clone(),
                fingerprint: format!("pid:{}:port:{}", candidate.pid, port),
                data_dir: candidate.data_dir.clone(),
            };
            let reachable = if connection.verify_peer {
                let body = serde_json::json!({ "uuid": "00000000-0000-0000-0000-000000000000" });
                rpc_request_plain_http(
                    &connection,
                    "Heartbeat",
                    &body,
                    rpc_timeout_for_deadline(deadline)?,
                    MAX_IDENTITY_PROBE_BYTES,
                )
                .is_ok_and(|response| heartbeat_value_looks_well_formed(&response))
            } else {
                probe_heartbeat(candidate.pid, port, &candidate.csrf_token, deadline)?
            };
            if reachable {
                connections.push(connection);
                break;
            }
        }
    }

    #[cfg(target_os = "macos")]
    if include_desktop_descriptors {
        insiders::discover(&mut connections, deadline);
    }

    connections.sort_by(|left, right| {
        right
            .pid
            .cmp(&left.pid)
            .then_with(|| left.port.cmp(&right.port))
    });
    connections.dedup_by(|left, right| left.pid == right.pid && left.port == right.port);

    Ok(connections)
}

fn candidate_probe_ports(candidate: &ProcessCandidate, mut ports: Vec<u16>) -> Vec<u16> {
    if let Some(port) = candidate.daemon_port {
        // A stale descriptor must not send its credential to a recycled port.
        return ports.contains(&port).then_some(port).into_iter().collect();
    }
    if let Some(declared_port) = candidate.declared_port {
        if !ports.contains(&declared_port) {
            ports.push(declared_port);
        }
    }

    ports.sort_unstable();
    ports.dedup();
    ports
}

fn detect_process_candidates(
    include_desktop_descriptors: bool,
    deadline: Option<&SyncDeadline>,
) -> Result<Vec<ProcessCandidate>> {
    let desktop_hubs = if include_desktop_descriptors {
        home_dir()
            .map(|home| read_desktop_hubs(&home.join(".gemini/antigravity/daemon")))
            .unwrap_or_default()
    } else {
        HashMap::new()
    };
    #[cfg(target_os = "windows")]
    {
        detect_windows_process_candidates(&desktop_hubs, deadline)
    }

    #[cfg(not(target_os = "windows"))]
    {
        detect_unix_process_candidates(&desktop_hubs, deadline)
    }
}

#[cfg(not(target_os = "windows"))]
fn detect_unix_process_candidates(
    desktop_hubs: &HashMap<u32, DesktopHub>,
    deadline: Option<&SyncDeadline>,
) -> Result<Vec<ProcessCandidate>> {
    let output = run_command("ps", &["-ww", "-eo", "pid,ppid,args"], deadline)?;
    let mut candidates = Vec::new();

    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let parts: Vec<&str> = trimmed.split_whitespace().collect();
        if parts.len() < 3 {
            continue;
        }

        let Ok(pid) = parts[0].parse::<u32>() else {
            continue;
        };
        let Ok(ppid) = parts[1].parse::<u32>() else {
            continue;
        };
        let command = parts[2..].join(" ");
        if !is_antigravity_process(&command) {
            continue;
        }

        // Defense-in-depth: a same-user process can advertise matching CLI
        // args to poison cache discovery. When exe-path introspection is
        // available, accept the candidate only if the binary path looks
        // like a language server or an antigravity binary, since
        // `is_antigravity_process` already validated the antigravity
        // affiliation via argv (e.g. `--app_data_dir antigravity` invoked
        // against a generic `language_server` binary). Default to true on
        // platforms where exe-path lookup is unavailable so detection does
        // not regress.
        let exe_ok = process_executable_path(pid, deadline)
            .map(|path| {
                let lower = path.to_string_lossy().to_lowercase();
                lower.contains("antigravity") || is_language_server_text(&lower)
            })
            .unwrap_or(true);
        if !exe_ok {
            continue;
        }

        if let Some(candidate) = process_candidate(pid, ppid, &command, desktop_hubs) {
            candidates.push(candidate);
        }
    }

    candidates.sort_by(|left, right| {
        right
            .pid
            .cmp(&left.pid)
            .then_with(|| right.ppid.cmp(&left.ppid))
            .then_with(|| right.declared_port.cmp(&left.declared_port))
    });
    candidates.dedup_by(|left, right| left.pid == right.pid);

    Ok(candidates)
}

#[cfg(target_os = "windows")]
fn detect_windows_process_candidates(
    desktop_hubs: &HashMap<u32, DesktopHub>,
    deadline: Option<&SyncDeadline>,
) -> Result<Vec<ProcessCandidate>> {
    let script = "$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress";
    let output = run_windows_powershell(script, deadline)?;
    if output.trim().is_empty() {
        anyhow::bail!(
            "Windows process discovery returned no data; cannot discover Antigravity language servers"
        );
    }
    parse_windows_process_candidates(&output, desktop_hubs)
}

#[cfg(any(test, target_os = "windows"))]
fn parse_windows_process_candidates(
    output: &str,
    desktop_hubs: &HashMap<u32, DesktopHub>,
) -> Result<Vec<ProcessCandidate>> {
    let value: Value = serde_json::from_str(output.trim())
        .context("Failed to parse Windows process discovery JSON")?;
    let items: Vec<&Value> = match &value {
        Value::Array(values) => values.iter().collect(),
        Value::Object(_) => vec![&value],
        Value::Null => Vec::new(),
        _ => {
            anyhow::bail!("Windows process discovery JSON must be an object or array");
        }
    };
    let mut candidates = Vec::new();

    for item in items {
        let Some(pid) = item
            .get("ProcessId")
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok())
        else {
            continue;
        };
        let ppid = item
            .get("ParentProcessId")
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok())
            .unwrap_or(0);
        let command = item
            .get("CommandLine")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if !is_antigravity_process(command) {
            continue;
        }

        let executable_path = item.get("ExecutablePath").and_then(Value::as_str);
        if !windows_candidate_executable_ok(executable_path, command) {
            continue;
        }

        if let Some(candidate) = process_candidate(pid, ppid, command, desktop_hubs) {
            candidates.push(candidate);
        }
    }

    candidates.sort_by(|left, right| {
        right
            .pid
            .cmp(&left.pid)
            .then_with(|| right.ppid.cmp(&left.ppid))
            .then_with(|| right.declared_port.cmp(&left.declared_port))
    });
    candidates.dedup_by(|left, right| left.pid == right.pid);

    Ok(candidates)
}

#[cfg(any(test, target_os = "windows"))]
fn windows_candidate_executable_ok(executable_path: Option<&str>, command: &str) -> bool {
    executable_path
        .filter(|path| !path.trim().is_empty())
        .map(executable_path_looks_antigravity)
        .unwrap_or_else(|| command_line_executable_looks_antigravity(command))
}

#[cfg(any(test, target_os = "windows"))]
fn executable_path_looks_antigravity(path: &str) -> bool {
    let lower = path.to_lowercase();
    lower.contains("antigravity") || is_language_server_text(&lower)
}

#[cfg(any(test, target_os = "windows"))]
fn command_line_executable_looks_antigravity(command: &str) -> bool {
    let first = command
        .trim_start()
        .strip_prefix('"')
        .and_then(|rest| rest.split('"').next())
        .unwrap_or_else(|| command.split_whitespace().next().unwrap_or_default());
    executable_path_looks_antigravity(first)
}

fn is_language_server_text(lower: &str) -> bool {
    lower.contains("language_server") || lower.contains("language-server")
}

fn is_antigravity_process(command: &str) -> bool {
    let lower = command.to_lowercase();
    (is_language_server_text(&lower)
        && (lower.contains("antigravity") || lower.contains("--app_data_dir antigravity")))
        || lower.contains("/antigravity/")
        || lower.contains("\\antigravity\\")
}

#[cfg(not(target_os = "windows"))]
fn process_executable_path(pid: u32, _deadline: Option<&SyncDeadline>) -> Option<PathBuf> {
    #[cfg(target_os = "linux")]
    {
        let link = format!("/proc/{pid}/exe");
        std::fs::read_link(&link).ok()
    }
    #[cfg(target_os = "macos")]
    {
        let pid_str = pid.to_string();
        let output = run_command("lsof", &["-p", &pid_str, "-Fn"], _deadline).ok()?;
        for line in output.lines() {
            if let Some(rest) = line.strip_prefix('n') {
                if rest.contains(".app/Contents/MacOS/") {
                    return Some(PathBuf::from(rest));
                }
            }
        }
        None
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

fn process_candidate(
    pid: u32,
    ppid: u32,
    command: &str,
    desktop_hubs: &HashMap<u32, DesktopHub>,
) -> Option<ProcessCandidate> {
    let (csrf_token, daemon_port) = if let Some(token) = extract_csrf_token(command) {
        (token, None)
    } else {
        // Bind a desktop descriptor to a live desktop language-server process.
        // CLI and editor-extension processes can coexist under the same home.
        let lower = command.to_ascii_lowercase();
        let desktop = is_language_server_text(&lower)
            && lower
                .split_whitespace()
                .any(|arg| arg == "--read_host_bridge_token_from_stdin")
            && extract_flag_value(&lower, "--app_data_dir").as_deref() == Some("antigravity");
        if let Some(hub) = desktop.then(|| desktop_hubs.get(&pid)).flatten() {
            (hub.csrf_token.clone(), Some(hub.http_port))
        } else {
            (process_env_csrf_token(pid)?, None)
        }
    };
    Some(ProcessCandidate {
        pid,
        ppid,
        declared_port: extract_declared_port(command),
        daemon_port,
        csrf_token,
        data_dir: server_data_dir(command),
    })
}

fn server_data_dir(command: &str) -> Option<PathBuf> {
    let gemini_dir = match extract_flag_value(command, "--gemini_dir") {
        Some(directory) => PathBuf::from(directory),
        None => home_dir().ok()?.join(".gemini"),
    };
    // `ps` does not quote a path with spaces, so check what was read.
    Some(gemini_dir.join(extract_flag_value(command, "--app_data_dir")?))
        .filter(|directory| directory.is_dir())
}

fn valid_csrf_token(token: &str) -> bool {
    token.len() >= 32 && token.chars().all(|ch| ch.is_ascii_hexdigit() || ch == '-')
}

fn extract_csrf_token(command: &str) -> Option<String> {
    extract_flag_value(command, "--csrf_token").filter(|token| valid_csrf_token(token))
}

/// Reads a CSRF token from a candidate process environment on Linux.
///
/// The hub language server keeps the token that answers its loopback RPC in
/// `ANTIGRAVITY_SERVER_CSRF_TOKEN`; `agy`-spawned agent shells also carry
/// `ANTIGRAVITY_CSRF_TOKEN`. The value is validated with the same rules as an
/// argv token so unrelated environment content cannot pose as a candidate.
#[cfg(target_os = "linux")]
fn process_env_csrf_token(pid: u32) -> Option<String> {
    let environ = std::fs::read(format!("/proc/{pid}/environ")).ok()?;
    for name in ["ANTIGRAVITY_SERVER_CSRF_TOKEN", "ANTIGRAVITY_CSRF_TOKEN"] {
        let prefix = format!("{name}=");
        let token = environ
            .split(|byte| *byte == 0)
            .filter_map(|entry| std::str::from_utf8(entry).ok())
            .find_map(|entry| entry.strip_prefix(&prefix).map(str::to_string));
        if let Some(token) = token {
            if valid_csrf_token(&token) {
                return Some(token);
            }
        }
    }
    None
}

#[cfg(not(target_os = "linux"))]
fn process_env_csrf_token(_pid: u32) -> Option<String> {
    None
}

fn extract_declared_port(command: &str) -> Option<u16> {
    extract_flag_value(command, "--extension_server_port")?
        .parse::<u16>()
        .ok()
}

/// The value of `--flag value` or `--flag=value`. Windows quotes an argument with
/// spaces, which can be the value or all of `--flag=value`.
fn extract_flag_value(command: &str, flag: &str) -> Option<String> {
    const QUOTES: [char; 2] = ['"', '\''];
    command.match_indices(flag).find_map(|(start, _)| {
        let before = command[..start].chars().next_back();
        if before.is_some_and(|ch| !ch.is_whitespace() && !QUOTES.contains(&ch)) {
            return None;
        }
        let rest = &command[start + flag.len()..];
        let (value, attached) = match rest.strip_prefix('=') {
            Some(value) => (value, true),
            None if rest.starts_with(char::is_whitespace) => (rest.trim_start(), false),
            None => return None,
        };
        let quoted =
            |quote: char, value: &str| value.split_once(quote).map(|(value, _)| value.to_string());
        if let Some(quote) = value.chars().next().filter(|ch| QUOTES.contains(ch)) {
            return quoted(quote, &value[1..]);
        }
        if let Some(quote) = before.filter(|ch| attached && QUOTES.contains(ch)) {
            return quoted(quote, value);
        }
        value.split_whitespace().next().map(str::to_string)
    })
}

fn find_listening_ports(
    pid: u32,
    ipv4_loopback_only: bool,
    deadline: Option<&SyncDeadline>,
) -> Result<Vec<u16>> {
    #[cfg(target_os = "windows")]
    {
        find_windows_listening_ports(pid, ipv4_loopback_only, deadline)
    }

    #[cfg(not(target_os = "windows"))]
    {
        find_unix_listening_ports(pid, ipv4_loopback_only, deadline)
    }
}

#[cfg(not(target_os = "windows"))]
fn find_unix_listening_ports(
    pid: u32,
    ipv4_loopback_only: bool,
    deadline: Option<&SyncDeadline>,
) -> Result<Vec<u16>> {
    let pid_str = pid.to_string();
    if ipv4_loopback_only {
        return run_port_query_with_parser(
            "lsof",
            "lsof",
            &["-nP", "-a", "-p", &pid_str, "-i4TCP", "-sTCP:LISTEN", "-Fn"],
            parse_ipv4_loopback_lsof_ports,
            deadline,
        );
    }
    let mut ports = run_port_query(
        "lsof",
        "lsof",
        &["-Pan", "-p", &pid_str, "-iTCP", "-sTCP:LISTEN"],
        deadline,
    )?;

    if ports.is_empty() {
        ports = run_port_query("lsof", "lsof", &["-Pan", "-p", &pid_str, "-i"], deadline)?;
    }

    ports.sort_unstable();
    ports.dedup();
    Ok(ports)
}

#[cfg(target_os = "windows")]
fn find_windows_listening_ports(
    pid: u32,
    ipv4_loopback_only: bool,
    deadline: Option<&SyncDeadline>,
) -> Result<Vec<u16>> {
    let output = run_command_required("netstat", &["-ano", "-p", "TCP"], deadline)
        .context("Failed to discover Windows TCP listeners with netstat")?;
    Ok(parse_windows_netstat_ports(
        &output,
        pid,
        ipv4_loopback_only,
    ))
}

#[cfg(any(test, target_os = "windows"))]
fn parse_windows_netstat_ports(output: &str, pid: u32, ipv4_loopback_only: bool) -> Vec<u16> {
    let mut ports = Vec::new();
    let pid_text = pid.to_string();

    for line in output.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 5 {
            continue;
        }
        if !parts[0].eq_ignore_ascii_case("TCP") {
            continue;
        }
        if !parts[3].eq_ignore_ascii_case("LISTENING") || parts[4] != pid_text {
            continue;
        }
        if ipv4_loopback_only && !parts[1].starts_with("127.0.0.1:") {
            continue;
        }
        if let Some(port) = parse_port_from_windows_address(parts[1]) {
            ports.push(port);
        }
    }

    ports.sort_unstable();
    ports.dedup();
    ports
}

#[cfg(any(test, target_os = "windows"))]
fn parse_port_from_windows_address(address: &str) -> Option<u16> {
    let (_, port) = address.rsplit_once(':')?;
    port.parse::<u16>().ok()
}

#[cfg(not(target_os = "windows"))]
fn run_port_query(
    program: &str,
    warning_label: &str,
    args: &[&str],
    deadline: Option<&SyncDeadline>,
) -> Result<Vec<u16>> {
    run_port_query_with_parser(program, warning_label, args, parse_ports, deadline)
}

#[cfg(not(target_os = "windows"))]
fn run_port_query_with_parser(
    program: &str,
    warning_label: &str,
    args: &[&str],
    parse: fn(&str) -> Vec<u16>,
    deadline: Option<&SyncDeadline>,
) -> Result<Vec<u16>> {
    match run_command(program, args, deadline) {
        Ok(output) => Ok(parse(&output)),
        Err(err) if is_command_not_found(&err) => {
            eprintln!(
                "Warning: {} is unavailable; skipping port discovery",
                warning_label
            );
            Ok(Vec::new())
        }
        Err(err) => Err(err),
    }
}

fn is_command_not_found(err: &anyhow::Error) -> bool {
    err.chain().any(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound)
    })
}

#[cfg(not(target_os = "windows"))]
fn parse_ipv4_loopback_lsof_ports(output: &str) -> Vec<u16> {
    output
        .lines()
        .filter_map(|line| line.strip_prefix("n127.0.0.1:")?.parse().ok())
        .collect()
}

#[cfg(not(target_os = "windows"))]
fn parse_ports(output: &str) -> Vec<u16> {
    let mut ports = Vec::new();
    for line in output.lines() {
        if let Some(port) = parse_port_from_line(line) {
            ports.push(port);
        }
    }
    ports
}

#[cfg(not(target_os = "windows"))]
fn parse_port_from_line(line: &str) -> Option<u16> {
    for token in line.split_whitespace() {
        if let Some(port) = token
            .strip_prefix("127.0.0.1:")
            .or_else(|| token.strip_prefix("localhost:"))
            .or_else(|| token.strip_prefix("*:"))
            .or_else(|| token.strip_prefix("::1:"))
        {
            let cleaned = port.trim_end_matches("(LISTEN)").trim_end_matches(',');
            if let Ok(parsed) = cleaned.parse::<u16>() {
                return Some(parsed);
            }
        }
    }

    if let Some(idx) = line.rfind(':') {
        let rest = line[idx + 1..].trim();
        let digits: String = rest.chars().take_while(|ch| ch.is_ascii_digit()).collect();
        if !digits.is_empty() {
            return digits.parse::<u16>().ok();
        }
    }

    None
}

fn probe_heartbeat(
    pid: u32,
    port: u16,
    csrf_token: &str,
    deadline: Option<&SyncDeadline>,
) -> Result<bool> {
    // On a new port, a plaintext request makes TLS-only agy listeners log an
    // error in the user's terminal. Reuse a known transport across refreshes.
    let transports = match cached_rpc_transport(pid, port) {
        Some(RpcTransport::PlainHttp) => [RpcTransport::PlainHttp, RpcTransport::Https],
        _ => [RpcTransport::Https, RpcTransport::PlainHttp],
    };
    for transport in transports {
        let answered = match transport {
            RpcTransport::Https => {
                probe_https_heartbeat(port, csrf_token, rpc_timeout_for_deadline(deadline)?)
            }
            RpcTransport::PlainHttp => probe_plain_http_heartbeat(port, csrf_token, deadline),
        };
        if answered {
            remember_rpc_transport(pid, port, transport);
            return Ok(true);
        }
    }

    Ok(false)
}

fn probe_https_heartbeat(port: u16, csrf_token: &str, timeout: Duration) -> bool {
    let connection = AntigravityConnection {
        pid: 0,
        port,
        verify_peer: false,
        csrf_token: csrf_token.to_string(),
        fingerprint: format!("port:{port}"),
        data_dir: None,
    };
    let body = serde_json::json!({ "uuid": "00000000-0000-0000-0000-000000000000" });
    https_rpc_request(&connection, "Heartbeat", &body, timeout)
        .is_ok_and(|response| heartbeat_value_looks_well_formed(&response))
}

fn probe_plain_http_heartbeat(
    port: u16,
    csrf_token: &str,
    deadline: Option<&SyncDeadline>,
) -> bool {
    plain_http_probe_request(port, csrf_token, "Heartbeat", deadline)
        .is_some_and(|body| heartbeat_response_looks_well_formed(&body))
        && probe_endpoint_identity(|method| {
            identity_probe_request(port, csrf_token, method, deadline)
        })
}

fn heartbeat_value_looks_well_formed(value: &Value) -> bool {
    value.is_object() || value.is_array()
}

fn heartbeat_response_looks_well_formed(body: &str) -> bool {
    let trimmed = body.trim_start();
    let json_start = trimmed.find(['{', '[']).map(|idx| &trimmed[idx..]);
    let Some(slice) = json_start else {
        return false;
    };
    serde_json::from_str::<Value>(slice).is_ok()
}

fn probe_endpoint_identity(request: impl Fn(&str) -> Option<String>) -> bool {
    for method in [
        "GetCascadeTrajectoryGeneratorMetadata",
        "GetAllCascadeTrajectories",
    ] {
        if let Some(body) = request(method) {
            if response_contains_antigravity_marker(&body) {
                return true;
            }
        }
    }
    false
}

fn identity_probe_request(
    port: u16,
    csrf_token: &str,
    method: &str,
    deadline: Option<&SyncDeadline>,
) -> Option<String> {
    if let Some(body) = plain_http_probe_request(port, csrf_token, method, deadline) {
        return Some(body);
    }

    https_identity_probe_request(port, csrf_token, method, deadline)
}

fn https_identity_probe_request(
    port: u16,
    csrf_token: &str,
    method: &str,
    deadline: Option<&SyncDeadline>,
) -> Option<String> {
    let connection = AntigravityConnection {
        pid: 0,
        port,
        verify_peer: false,
        csrf_token: csrf_token.to_string(),
        fingerprint: format!("port:{port}"),
        data_dir: None,
    };
    let response = https_rpc_request(
        &connection,
        method,
        &serde_json::json!({}),
        rpc_timeout_for_deadline(deadline).ok()?,
    )
    .ok()?;
    serde_json::to_string(&response).ok()
}

fn plain_http_probe_request(
    port: u16,
    csrf_token: &str,
    method: &str,
    deadline: Option<&SyncDeadline>,
) -> Option<String> {
    let io_timeout = Duration::from_secs(2);
    let mut stream = if let Some(deadline) = deadline {
        let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
        TcpStream::connect_timeout(&address, deadline.remaining_timeout().ok()?.min(io_timeout))
            .ok()?
    } else {
        TcpStream::connect(("127.0.0.1", port)).ok()?
    };
    let timeout = rpc_timeout_for_deadline(deadline).ok()?.min(io_timeout);
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let heartbeat = method == "Heartbeat";
    let body = if heartbeat {
        r#"{"uuid":"00000000-0000-0000-0000-000000000000"}"#
    } else {
        "{}"
    };
    let request = format!(
        "POST /exa.language_server_pb.LanguageServerService/{} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnect-Protocol-Version: 1\r\nX-Codeium-Csrf-Token: {}\r\nConnection: close\r\n\r\n{}",
        method,
        port,
        body.len(),
        csrf_token,
        body
    );

    if stream.write_all(request.as_bytes()).is_err() {
        return None;
    }

    let mut reader = BufReader::new(stream);
    if let Some(deadline) = deadline {
        let expires_at = Instant::now() + deadline.remaining_timeout().ok()?.min(io_timeout);
        read_plain_probe_response(
            &mut DeadlineTcpReader::new(&mut reader, expires_at),
            heartbeat,
        )
    } else {
        read_plain_probe_response(&mut reader, heartbeat)
    }
}

fn read_plain_probe_response(mut reader: impl BufRead, heartbeat: bool) -> Option<String> {
    let mut status_line = String::new();
    if reader.read_line(&mut status_line).is_err() {
        return None;
    }

    let status_ok = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|value| value.parse::<u16>().ok())
        .is_some_and(|status| status == 200);

    if !status_ok {
        return None;
    }

    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).is_err() {
            return None;
        }
        let trimmed = header.trim();
        if trimmed.is_empty() {
            break;
        }

        let lower = trimmed.to_ascii_lowercase();
        if let Some(value) = lower.strip_prefix("content-length:") {
            content_length = value.trim().parse::<usize>().ok();
        }
        if lower.contains("transfer-encoding") && lower.contains("chunked") {
            chunked = true;
        }
    }

    if heartbeat {
        let mut buffer = String::new();
        let _ = reader
            .take(MAX_IDENTITY_PROBE_BYTES as u64)
            .read_to_string(&mut buffer);
        return Some(buffer);
    }

    // RFC 7230 §3.3.3: when Transfer-Encoding is present, Content-Length MUST
    // be ignored. Check chunked first so a server that sets both headers is
    // decoded correctly.
    if chunked {
        return read_chunked_body_prefix(&mut reader, MAX_IDENTITY_PROBE_BYTES).ok();
    }

    if let Some(length) = content_length {
        let read_length = length.min(MAX_IDENTITY_PROBE_BYTES);
        let mut bytes = vec![0_u8; read_length];
        reader.read_exact(&mut bytes).ok()?;
        return String::from_utf8(bytes).ok();
    }

    let mut buffer = String::new();
    reader
        .by_ref()
        .take(MAX_IDENTITY_PROBE_BYTES as u64)
        .read_to_string(&mut buffer)
        .ok()?;
    Some(buffer)
}

fn response_contains_antigravity_marker(body: &str) -> bool {
    let trimmed = body.trim_start();
    let json_start = trimmed.find(['{', '[']);
    let Some(idx) = json_start else {
        return false;
    };
    let Ok(value) = serde_json::from_str::<Value>(&trimmed[idx..]) else {
        return prefix_contains_antigravity_marker(&trimmed[idx..]);
    };
    contains_antigravity_marker(&value)
}

fn prefix_contains_antigravity_marker(body: &str) -> bool {
    let trimmed = body.trim_start();
    if !trimmed.starts_with(['{', '[']) {
        return false;
    }

    [
        "\"cascadeId\"",
        "\"cascadeTrajectories\"",
        "\"trajectorySummaries\"",
        "\"generatorMetadata\"",
        "\"serverInfo\"",
        "\"serverCapabilities\"",
    ]
    .iter()
    .any(|marker| {
        trimmed
            .split(marker)
            .skip(1)
            .any(|suffix| suffix.trim_start().starts_with(':'))
    })
}

fn contains_antigravity_marker(value: &Value) -> bool {
    const MARKERS: &[&str] = &[
        "cascadeId",
        "cascadeTrajectories",
        "trajectorySummaries",
        "generatorMetadata",
        "serverInfo",
        "serverCapabilities",
    ];
    match value {
        Value::Object(map) => {
            for (key, val) in map {
                if MARKERS.iter().any(|m| m.eq_ignore_ascii_case(key)) {
                    return true;
                }
                if contains_antigravity_marker(val) {
                    return true;
                }
            }
            false
        }
        Value::Array(items) => items.iter().any(contains_antigravity_marker),
        _ => false,
    }
}

#[cfg(not(target_os = "windows"))]
fn run_command(program: &str, args: &[&str], deadline: Option<&SyncDeadline>) -> Result<String> {
    let output = run_command_output(program, args, deadline)?;

    if !output.status.success() && output.stdout.is_empty() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        eprintln!(
            "Warning: {} {} exited with status {}{}",
            program,
            args.join(" "),
            output.status,
            if stderr.trim().is_empty() {
                String::new()
            } else {
                format!(": {}", stderr.trim())
            }
        );
        return Ok(String::new());
    }

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

#[cfg(target_os = "windows")]
fn run_command_required(
    program: &str,
    args: &[&str],
    deadline: Option<&SyncDeadline>,
) -> Result<String> {
    let output = run_command_output(program, args, deadline)?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        anyhow::bail!(
            "{} {} exited with status {}{}",
            program,
            args.join(" "),
            output.status,
            if stderr.trim().is_empty() {
                String::new()
            } else {
                format!(": {}", stderr.trim())
            }
        );
    }

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

#[cfg(target_os = "windows")]
fn run_windows_powershell(script: &str, deadline: Option<&SyncDeadline>) -> Result<String> {
    let args = [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        script,
    ];
    match run_command_required("powershell", &args, deadline) {
        Ok(output) => Ok(output),
        Err(err) if is_command_not_found(&err) => {
            run_command_required("powershell.exe", &args, deadline)
        }
        Err(err) => Err(err),
    }
}

/// Prevent Windows console windows from flashing when spawning helper
/// processes (`powershell`, `netstat`, `curl.exe`) from a headless GUI host;
/// `CREATE_NO_WINDOW` is not inherited by child processes.
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(target_os = "windows")]
fn hide_windows_console(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

fn run_command_output(
    program: &str,
    args: &[&str],
    deadline: Option<&SyncDeadline>,
) -> Result<std::process::Output> {
    if let Some(deadline) = deadline {
        return command_output_before(
            program,
            args,
            deadline.expires_at,
            "Antigravity discovery timed out",
        );
    }
    let mut cmd = Command::new(program);
    cmd.args(args);
    #[cfg(target_os = "windows")]
    hide_windows_console(&mut cmd);
    let output = cmd
        .output()
        .with_context(|| format!("Failed to run {} {}", program, args.join(" ")))?;
    Ok(output)
}

/// What each server lists, by connection fingerprint and session ID.
type ListedSummaries = HashMap<String, HashMap<String, TrajectorySummary>>;

/// The best summary of each session, and what every server lists by itself.
fn list_trajectory_summaries_with_errors(
    connections: &[AntigravityConnection],
    rpc: &mut SyncRpc<'_>,
) -> (Vec<TrajectorySummary>, ListedSummaries, Vec<anyhow::Error>) {
    let mut listed = ListedSummaries::new();
    let mut merged: HashMap<String, TrajectorySummary> = HashMap::new();
    let mut errors = Vec::new();

    for connection in connections {
        let response = match rpc.request(
            connection,
            "GetAllCascadeTrajectories",
            &serde_json::json!({}),
        ) {
            Ok(response) => response,
            Err(err) => {
                eprintln!(
                    "Warning: failed to list Antigravity trajectories for {}: {err:#}",
                    connection.fingerprint
                );
                errors.push(err);
                continue;
            }
        };

        for summary in normalize_trajectory_summaries(&response, &connection.fingerprint) {
            merge_summary(
                listed.entry(connection.fingerprint.clone()).or_default(),
                summary.clone(),
            );
            merge_summary(&mut merged, summary);
        }
    }

    let mut values: Vec<TrajectorySummary> = merged.into_values().collect();
    values.sort_by(|left, right| {
        right
            .last_modified_ms
            .unwrap_or_default()
            .cmp(&left.last_modified_ms.unwrap_or_default())
            .then_with(|| {
                right
                    .step_count
                    .unwrap_or_default()
                    .cmp(&left.step_count.unwrap_or_default())
            })
            .then_with(|| left.session_id.cmp(&right.session_id))
    });
    (values, listed, errors)
}

fn merge_summary(merged: &mut HashMap<String, TrajectorySummary>, summary: TrajectorySummary) {
    match merged.get(&summary.session_id) {
        Some(existing) if !is_better_summary(&summary, existing) => {}
        _ => {
            merged.insert(summary.session_id.clone(), summary);
        }
    }
}

impl LocalConversations {
    fn encoded(&self) -> impl Iterator<Item = (&String, &EncodedConversation)> {
        self.by_id
            .iter()
            .filter_map(|(id, conversation)| match conversation {
                LocalConversation::Scanned => None,
                LocalConversation::Encoded(conversation) => Some((id, conversation)),
            })
    }

    fn encoded_candidates(&self) -> Vec<SessionCandidate> {
        self.encoded()
            .map(|(id, conversation)| SessionCandidate {
                session_id: id.clone(),
                last_modified_ms: conversation.last_modified_ms,
                artifact_path: None,
            })
            .collect()
    }
}

fn merge_export_candidates(
    manifest: &AntigravityManifest,
    summaries: &[TrajectorySummary],
    filesystem: &[SessionCandidate],
) -> Vec<SessionCandidate> {
    let mut merged: HashMap<String, SessionCandidate> = HashMap::new();

    for summary in summaries {
        merge_candidate(
            &mut merged,
            SessionCandidate {
                session_id: summary.session_id.clone(),
                last_modified_ms: summary.last_modified_ms,
                artifact_path: None,
            },
        );
    }

    for candidate in filesystem {
        merge_candidate(&mut merged, candidate.clone());
    }

    for session in &manifest.sessions {
        merge_candidate(
            &mut merged,
            SessionCandidate {
                session_id: session.session_id.clone(),
                last_modified_ms: session.last_modified_ms,
                artifact_path: Some(session.artifact_path.clone()),
            },
        );
    }

    let summary_by_id: HashMap<&str, &TrajectorySummary> = summaries
        .iter()
        .map(|summary| (summary.session_id.as_str(), summary))
        .collect();
    let previous_by_id: HashMap<&str, &ManifestSessionEntry> = manifest
        .sessions
        .iter()
        .map(|entry| (entry.session_id.as_str(), entry))
        .collect();

    let priority_key = |candidate: &SessionCandidate| {
        let summary = summary_by_id.get(candidate.session_id.as_str()).copied();
        let previous = previous_by_id.get(candidate.session_id.as_str()).copied();
        let attempted_ms = manifest
            .last_attempted_ms
            .get(&candidate.session_id)
            .copied()
            .unwrap_or(0);
        // Prioritize active sessions and changed/new listed summaries first.
        // For background work (unchanged tier-2 summaries and historical
        // filesystem sessions), unattempted candidates run ahead of previously
        // attempted/timed-out ones, and previously attempted non-reusable work
        // rotates FIFO by `last_attempted_ms` so no slow prefix can starve later
        // sessions across budgeted passes.
        let tier: u8 = match summary {
            Some(summary) if !summary.idle => 0,
            Some(summary)
                if previous.is_none_or(|entry| {
                    entry.last_modified_ms != summary.last_modified_ms
                        || entry.step_count != summary.step_count
                }) =>
            {
                1
            }
            Some(_) if attempted_ms == 0 => 2,
            Some(_) => 4,
            None if attempted_ms == 0
                && previous
                    .is_none_or(|entry| entry.last_modified_ms != candidate.last_modified_ms) =>
            {
                3
            }
            None => 4,
        };
        let attempt_order = if tier == 0 { 0 } else { attempted_ms };
        let summary_modified = summary
            .and_then(|summary| summary.last_modified_ms)
            .unwrap_or_default();
        let candidate_modified = candidate.last_modified_ms.unwrap_or_default();
        (
            tier,
            attempt_order,
            std::cmp::Reverse(summary_modified),
            std::cmp::Reverse(candidate_modified),
        )
    };

    let mut values: Vec<SessionCandidate> = merged.into_values().collect();
    values.sort_by(|left, right| {
        priority_key(left)
            .cmp(&priority_key(right))
            .then_with(|| left.session_id.cmp(&right.session_id))
    });
    values
}

fn merge_candidate(target: &mut HashMap<String, SessionCandidate>, next: SessionCandidate) {
    match target.get(&next.session_id) {
        Some(existing)
            if existing.last_modified_ms.unwrap_or_default()
                > next.last_modified_ms.unwrap_or_default() => {}
        Some(existing)
            if existing.last_modified_ms == next.last_modified_ms
                && existing.artifact_path.is_some() => {}
        _ => {
            target.insert(next.session_id.clone(), next);
        }
    }
}

/// A file's modification time, or the latest one directly inside a directory.
fn modified_ms(path: &Path) -> Option<i64> {
    let own = file_modified_ms(path);
    let Ok(entries) = fs::read_dir(path) else {
        return own;
    };
    entries
        .flatten()
        .filter_map(|entry| file_modified_ms(&entry.path()))
        .chain(own)
        .max()
}

fn file_modified_ms(path: &Path) -> Option<i64> {
    let modified = fs::metadata(path).ok()?.modified().ok()?;
    Some(chrono::DateTime::<chrono::Utc>::from(modified).timestamp_millis())
}

fn find_summary_for_candidate<'a>(
    summaries: &'a [TrajectorySummary],
    session_id: &str,
) -> Option<&'a TrajectorySummary> {
    summaries
        .iter()
        .find(|summary| summary.session_id == session_id)
}

#[cfg(test)]
fn rpc_request(connection: &AntigravityConnection, method: &str, body: &Value) -> Result<Value> {
    SyncRpc::default().request(connection, method, body)
}

#[derive(Default)]
struct SyncRpc<'a> {
    deadline: Option<&'a SyncDeadline>,
    // Owned by one sync. Only the exact socket verified before the first
    // request is reusable, never the earlier result for a port or PID.
    desktop_sockets: HashMap<(u32, u16), BufReader<TcpStream>>,
}

impl SyncRpc<'_> {
    fn request(
        &mut self,
        connection: &AntigravityConnection,
        method: &str,
        body: &Value,
    ) -> Result<Value> {
        if !connection.verify_peer {
            return legacy_rpc_request(connection, method, body, self.deadline);
        }

        let expires_at = Instant::now() + rpc_timeout_for_deadline(self.deadline)?;
        let key = (connection.pid, connection.port);
        let request = plain_rpc_request(connection, method, &serde_json::to_string(body)?, true);
        let cap = max_rpc_body_bytes();

        // The server can close an idle socket without a Connection header.
        // These sync RPCs are read-only, so retry a disconnect once on a
        // freshly connected and independently verified socket.
        if let Some(mut reader) = self.desktop_sockets.remove(&key) {
            match exchange_desktop_rpc(&mut reader, &request, expires_at, cap, true) {
                Ok(message) => return self.finish_desktop_rpc(key, reader, message, method),
                Err(err) if retry_cached_rpc(reader.get_ref(), &err) => {}
                Err(err) => return Err(err),
            }
        }

        let stream = connect_desktop_rpc(connection, expires_at)?;
        let mut reader = BufReader::new(stream);
        let message = exchange_desktop_rpc(&mut reader, &request, expires_at, cap, true)?;
        self.finish_desktop_rpc(key, reader, message, method)
    }

    fn finish_desktop_rpc(
        &mut self,
        key: (u32, u16),
        reader: BufReader<TcpStream>,
        message: PlainRpcMessage,
        method: &str,
    ) -> Result<Value> {
        if message.reusable {
            self.desktop_sockets.insert(key, reader);
        }
        message.into_value(method)
    }
}

fn legacy_rpc_request(
    connection: &AntigravityConnection,
    method: &str,
    body: &Value,
    deadline: Option<&SyncDeadline>,
) -> Result<Value> {
    // A port already known to speak TLS will never answer plaintext, so the
    // plaintext leg here is pure latency — see [`RpcTransport`].
    if cached_rpc_transport(connection.pid, connection.port) == Some(RpcTransport::Https) {
        return https_rpc_request(
            connection,
            method,
            body,
            rpc_timeout_for_deadline(deadline)?,
        )
        .with_context(|| format!("HTTPS RPC failed for Antigravity RPC {method}"));
    }

    let plain_timeout = rpc_timeout_for_deadline(deadline)?;
    let expires_at = Instant::now() + plain_timeout;
    match open_plain_http_rpc_response(connection, method, body, expires_at) {
        Ok((mut reader, status)) => {
            // Once the peer speaks HTTP, neither an application error nor an
            // invalid response body is a reason to resend the RPC over TLS.
            remember_rpc_transport(connection.pid, connection.port, RpcTransport::PlainHttp);
            let mut deadline_reader = DeadlineTcpReader::new(&mut reader, expires_at);
            if status != 200 {
                let response_body =
                    if status == 404 && method == "GetCascadeTrajectoryGeneratorMetadata" {
                        read_plain_http_rpc_body(&mut deadline_reader).unwrap_or_default()
                    } else {
                        String::new()
                    };
                return Err(rpc_status_error(method, status, &response_body, false));
            }
            let response_body = read_plain_http_rpc_body(&mut deadline_reader)?;
            Ok(serde_json::from_str(&response_body)?)
        }
        Err(http_err) => {
            if is_rpc_cap_error(&http_err) || http_err.is::<SessionNotFoundError>() {
                remember_rpc_transport(connection.pid, connection.port, RpcTransport::PlainHttp);
                return Err(http_err);
            }
            let value = https_rpc_request(
                connection,
                method,
                body,
                rpc_timeout_for_deadline(deadline)?,
            )
            .with_context(|| {
                format!(
                    "HTTP RPC failed ({http_err:#}); HTTPS fallback also failed for Antigravity RPC {method}"
                )
            })?;
            remember_rpc_transport(connection.pid, connection.port, RpcTransport::Https);
            Ok(value)
        }
    }
}

fn rpc_timeout_for_deadline(deadline: Option<&SyncDeadline>) -> Result<Duration> {
    match deadline {
        Some(deadline) => deadline.remaining_timeout(),
        None => Ok(DEFAULT_RPC_TIMEOUT),
    }
}

/// Argument vector for the Windows `curl.exe` RPC fallback.
///
/// Split out of the `cfg(windows)` caller so the two ordering rules it has to
/// satisfy are covered by the test suite on every host instead of only by the
/// Windows CI job.
///
/// `-q` has to be the first argument: curl applies `%USERPROFILE%\_curlrc`
/// (`~/.curlrc`) before it parses anything that comes later, so `-q` anywhere
/// else no longer suppresses it. An explicit `-K` is still honored after `-q`,
/// which is what keeps the CSRF header and the body on stdin.
///
/// `--noproxy "*"` bypasses proxy resolution for every host, including the
/// `HTTPS_PROXY` / `ALL_PROXY` environment variables curl would otherwise
/// obey. Without it a request aimed at the DesktopAgent on loopback can be
/// handed to a configured remote proxy together with the CSRF token and the
/// RPC body. The non-Windows path gets the same guarantee from `reqwest`'s
/// `.no_proxy()`.
#[cfg(test)]
fn windows_curl_rpc_args(url: &str) -> Vec<&str> {
    windows_curl_rpc_args_with_timeout(url, "10")
}

#[cfg(any(target_os = "windows", test))]
fn windows_curl_rpc_args_with_timeout<'a>(url: &'a str, max_time: &'a str) -> Vec<&'a str> {
    vec![
        // Must stay first, see above.
        "-q",
        "--noproxy",
        "*",
        "-k",
        "-sS",
        "--http1.1",
        "--max-time",
        max_time,
        "-X",
        "POST",
        url,
        "-H",
        "Content-Type: application/json",
        "-H",
        "Connect-Protocol-Version: 1",
        "-K",
        "-",
        "--write-out",
        "\\n%{http_code}",
    ]
}

/// Read at most `max_bytes + 1` bytes out of `reader`.
///
/// The ceiling is applied while the bytes are being read rather than to the
/// finished buffer, so a writer that keeps producing can never make this
/// allocate past the cap. The one byte of headroom is what separates a
/// response that exactly fills the cap from one that runs past it: the caller
/// rejects anything longer than `max_bytes`.
#[cfg(any(target_os = "windows", test))]
fn read_curl_stdout_with_cap<R: Read>(reader: R, max_bytes: usize) -> std::io::Result<Vec<u8>> {
    let mut body = Vec::new();
    reader.take(max_bytes as u64 + 1).read_to_end(&mut body)?;
    Ok(body)
}

/// Keep the first `max_bytes` of `reader`, then read the remainder to EOF and
/// throw it away.
///
/// Both halves are load-bearing. The buffer is bounded because this text only
/// ever reaches a diagnostic message, so a child that talks forever must not
/// be able to grow it. The drain is unconditional because a pipe nobody reads
/// fills up and blocks its writer: with the caller reading the child's stdout
/// to EOF, a child parked on a full stderr buffer would leave both pipes stuck
/// for good. Read errors are swallowed on purpose — whatever was captured
/// before the error is still the most useful thing to report.
#[cfg(any(target_os = "windows", test))]
fn drain_curl_stderr_with_cap<R: Read>(mut reader: R, max_bytes: usize) -> Vec<u8> {
    let mut kept = Vec::new();
    let _ = reader
        .by_ref()
        .take(max_bytes as u64)
        .read_to_end(&mut kept);
    let _ = std::io::copy(&mut reader, &mut std::io::sink());
    kept
}

pub(crate) fn https_rpc_request(
    connection: &AntigravityConnection,
    method: &str,
    body: &Value,
    timeout: Duration,
) -> Result<Value> {
    // On Windows, the reqwest (rustls) request to the local DesktopAgent
    // stalls until the timeout, while the in-box curl.exe (SChannel) completes
    // the same request instantly (#1129). The mechanism is unverified, so the
    // request is handed to curl.exe instead of guessing at a rustls-side fix.
    // `--http1.1` is a defensive pin: unlike this workspace's reqwest build
    // (no `http2` feature), curl can negotiate h2 via ALPN.
    #[cfg(target_os = "windows")]
    {
        // curl config-file values are enclosed in double quotes, inside which
        // backslashes and double quotes must be backslash-escaped.
        fn curl_config_quote(value: &str) -> String {
            let mut quoted = String::with_capacity(value.len() + 2);
            quoted.push('"');
            for ch in value.chars() {
                if matches!(ch, '\\' | '"') {
                    quoted.push('\\');
                }
                quoted.push(ch);
            }
            quoted.push('"');
            quoted
        }

        let url = format!(
            "https://127.0.0.1:{}/exa.language_server_pb.LanguageServerService/{}",
            connection.port, method
        );
        let body_str = serde_json::to_string(body)?;

        // curl.exe is invoked by absolute path so a PATH lookup cannot be
        // shadowed by a user-writable directory earlier in the search order.
        // That is the whole of what the absolute path buys. The root still
        // comes from the inherited `SystemRoot`, so a parent process that
        // controls this process' environment can still point
        // `System32\curl.exe` at a binary of its choosing, which then
        // receives the CSRF token and the RPC body on stdin. Dropping that
        // assumption means resolving the system directory through
        // `GetSystemDirectoryW`, which needs a Win32 binding this workspace
        // does not depend on; until then the environment tokscale is launched
        // with is trusted.
        let system32_curl = std::env::var_os("SystemRoot")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| std::path::PathBuf::from("C:\\Windows"))
            .join("System32\\curl.exe");

        // curl.exe stderr only ever carries a short diagnostic (`-sS` drops the
        // progress meter but keeps errors), so this is already generous.
        const MAX_CURL_STDERR_BYTES: usize = 64 * 1024;

        let max_time = format!("{:.3}", timeout.as_secs_f64().max(0.001));
        let mut cmd = std::process::Command::new(&system32_curl);
        cmd.args(windows_curl_rpc_args_with_timeout(&url, &max_time))
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        hide_windows_console(&mut cmd);
        let mut child = cmd
            .spawn()
            .with_context(|| "Failed to execute curl.exe for Windows RPC fallback")?;

        let child_stdout = child
            .stdout
            .take()
            .context("curl.exe stdout unavailable for Windows RPC fallback")?;
        let child_stderr = child
            .stderr
            .take()
            .context("curl.exe stderr unavailable for Windows RPC fallback")?;

        // stderr gets its own thread, started before anything is written to
        // stdin, and that thread reads it to EOF. Reading one pipe to EOF on
        // this thread while the child sits blocked on a full buffer in the
        // other is the classic two-pipe deadlock, so neither pipe is ever left
        // unattended: stdout is read here, stderr is read there, and both keep
        // moving no matter what the child does with the other one. Only the
        // first MAX_CURL_STDERR_BYTES are retained; the rest is discarded as
        // it arrives instead of being buffered.
        let stderr_drain = std::thread::spawn(move || {
            drain_curl_stderr_with_cap(child_stderr, MAX_CURL_STDERR_BYTES)
        });

        // The CSRF token and body ride stdin (`-K -`) rather than argv, which
        // any same-user process can read.
        let config = format!(
            "header = {}\ndata = {}\n",
            curl_config_quote(&format!("X-Codeium-Csrf-Token: {}", connection.csrf_token)),
            curl_config_quote(&body_str),
        );
        child
            .stdin
            .take()
            .context("curl.exe stdin unavailable for Windows RPC fallback")?
            .write_all(config.as_bytes())
            .context("Failed to write curl.exe config for Windows RPC fallback")?;

        // The cap is enforced while curl is still transferring, not once the
        // whole response is already in memory: at most max_rpc_body_bytes() + 1
        // bytes are ever held. Loopback is fast and `--max-time` leaves a 10s
        // window, so a DesktopAgent that streams far more than the cap would
        // otherwise be allowed to allocate all of it and only then be
        // rejected. Here it is cut off at the ceiling instead.
        let cap = max_rpc_body_bytes();
        let stdout_bytes = match read_curl_stdout_with_cap(child_stdout, cap) {
            Ok(bytes) if bytes.len() <= cap => bytes,
            outcome => {
                // Either the ceiling was blown or the pipe read failed. Both
                // end the transfer: kill curl so it stops streaming into a
                // pipe nobody is reading, reap it, and only then join the
                // drain thread, which ends as soon as the child's stderr
                // handle is gone.
                let _ = child.kill();
                let _ = child.wait();
                let _ = stderr_drain.join();
                let bytes =
                    outcome.context("Failed to read curl.exe response for Windows RPC fallback")?;
                return Err(anyhow::Error::new(RpcBodyCapError {
                    length: bytes.len(),
                    cap,
                }));
            }
        };

        let status = child
            .wait()
            .with_context(|| "Failed to execute curl.exe for Windows RPC fallback")?;
        let stderr_bytes = stderr_drain.join().unwrap_or_default();

        if !status.success() {
            anyhow::bail!(
                "Windows curl.exe RPC fallback failed (exit code {}): {}",
                status
                    .code()
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "unknown".into()),
                String::from_utf8_lossy(&stderr_bytes)
            );
        }

        let stdout = String::from_utf8_lossy(&stdout_bytes);
        let (response_body, status_line) = stdout.rsplit_once('\n').with_context(|| {
            format!("curl.exe returned no HTTP status for Antigravity RPC {method}")
        })?;
        let status: u16 = status_line.trim().parse().with_context(|| {
            format!(
                "curl.exe returned unparseable HTTP status {:?} for Antigravity RPC {method}",
                status_line.trim()
            )
        })?;
        if !(200..300).contains(&status) {
            return Err(rpc_status_error(method, status, response_body, true));
        }

        serde_json::from_str(response_body).with_context(|| {
            format!("Failed to parse Antigravity RPC {method} response from curl.exe")
        })
    }

    #[cfg(not(target_os = "windows"))]
    {
        // `block_on` panics with "Cannot start a runtime from within a
        // runtime" when the calling thread already has a Tokio runtime
        // context entered (#1264): the TUI usage refresh and `tokscale
        // usage` reach this function while `has_credentials`'s own
        // current-thread runtime is mid-`block_on`, because
        // `discover_quota` reaches the IDE's language server through
        // `detect_antigravity_connections`, which is synchronous. A
        // dedicated OS thread never carries a runtime context, so the
        // nested-runtime panic is structurally impossible for every
        // caller; the scope (not `std::thread::spawn`) is what lets the
        // request keep borrowing `connection`/`method`/`body`. The
        // ~microsecond spawn cost is irrelevant next to a loopback RPC
        // with a 10s timeout, and a worker panic now degrades to `Err`
        // instead of unwinding into whatever thread called us.
        let joined: std::result::Result<Result<Value>, Box<dyn std::any::Any + Send>> =
            std::thread::scope(|scope| {
                scope
                    .spawn(|| {
                        antigravity_rpc_runtime()
                            .block_on(https_rpc_once(connection, method, body, timeout))
                    })
                    .join()
            });
        joined.unwrap_or_else(|_| {
            Err(anyhow::anyhow!(
                "Antigravity HTTPS RPC {method} worker thread panicked"
            ))
        })
    }
}

/// The HTTPS request future for [`https_rpc_request`], named so the spawned
/// worker above stays a one-liner: nested four levels deep, the unbreakable
/// URL literal overflowed rustfmt's max_width and forced a hanging layout
/// that reads as broken indentation.
#[cfg(not(target_os = "windows"))]
async fn https_rpc_once(
    connection: &AntigravityConnection,
    method: &str,
    body: &Value,
    timeout: Duration,
) -> Result<Value> {
    let url = format!(
        "https://127.0.0.1:{}/exa.language_server_pb.LanguageServerService/{}",
        connection.port, method
    );
    let response = antigravity_https_client()
        .post(url)
        .header("Content-Type", "application/json")
        .header("Connect-Protocol-Version", "1")
        .header("X-Codeium-Csrf-Token", &connection.csrf_token)
        .json(body)
        .timeout(timeout)
        .send()
        .await?;
    let status = response.status();
    let response_body = read_reqwest_response_with_cap(response, max_rpc_body_bytes()).await?;
    if !status.is_success() {
        return Err(rpc_status_error(
            method,
            status.as_u16(),
            &response_body,
            true,
        ));
    }
    Ok(serde_json::from_str(&response_body)?)
}

fn antigravity_rpc_runtime() -> &'static tokio::runtime::Runtime {
    RPC_RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("failed to create Antigravity RPC runtime")
    })
}

#[cfg(not(target_os = "windows"))]
fn antigravity_https_client() -> &'static reqwest::Client {
    HTTPS_RPC_CLIENT.get_or_init(|| {
        tm_core::http::client_builder()
            // Defensive only — this is NOT what fixed any reported hang, and the
            // earlier claim that it was (#1127) was wrong. `reqwest` is built
            // `default-features = false` without `http2`, so neither it nor
            // `hyper` links `h2` at all: this client never offers h2 over ALPN
            // and has no HTTP/2 implementation to multiplex with. The pin only
            // starts meaning anything if someone enables that feature later, and
            // it stays correct if they do, because `rpc_request` issues a single
            // unary Connect POST over loopback with nothing to multiplex.
            .http1_only()
            .danger_accept_invalid_certs(true)
            // A loopback RPC must never forward the CSRF header to a redirect target.
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(DEFAULT_RPC_TIMEOUT)
            .build()
            .expect("failed to create Antigravity HTTPS RPC client")
    })
}

/// Reads at most `max_body_bytes` of a loopback RPC response.
///
/// `Content-Length` is consulted first so an oversized body is refused before a
/// byte of it is read, but it is never the only check: the header is optional
/// and a server is free to understate it, so the loop enforces the same ceiling
/// on what actually arrives.
///
/// Shared with the `/usage` quota provider, which reaches the same language
/// server over plain HTTP and needs the same ceiling for the same reason.
pub(crate) async fn read_reqwest_response_with_cap(
    mut response: reqwest::Response,
    max_body_bytes: usize,
) -> Result<String> {
    if let Some(length) = response.content_length() {
        if length > max_body_bytes as u64 {
            return Err(anyhow::Error::new(RpcBodyCapError {
                length: length as usize,
                cap: max_body_bytes,
            }));
        }
    }

    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if body.len().saturating_add(chunk.len()) > max_body_bytes {
            return Err(anyhow::Error::new(RpcBodyCapError {
                length: body.len().saturating_add(chunk.len()),
                cap: max_body_bytes,
            }));
        }
        body.extend_from_slice(&chunk);
    }

    Ok(String::from_utf8(body)?)
}

const MAX_RPC_HEADER_BYTES: u64 = 32 * 1024;

/// Wraps a buffered `TcpStream` so every underlying socket refill clamps its
/// read timeout to the remaining wall-clock budget until `expires_at`.
struct DeadlineTcpReader<'a> {
    inner: &'a mut BufReader<TcpStream>,
    expires_at: Instant,
}

impl<'a> DeadlineTcpReader<'a> {
    fn new(inner: &'a mut BufReader<TcpStream>, expires_at: Instant) -> Self {
        Self { inner, expires_at }
    }

    fn apply_remaining_timeout(&mut self) -> std::io::Result<()> {
        let remaining = self.expires_at.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                SyncDeadlineExpiredError,
            ));
        }
        self.inner.get_mut().set_read_timeout(Some(remaining))
    }
}

impl Read for DeadlineTcpReader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.inner.buffer().is_empty() {
            self.apply_remaining_timeout()?;
        }
        self.inner.read(buf)
    }
}

impl BufRead for DeadlineTcpReader<'_> {
    fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
        if self.inner.buffer().is_empty() {
            self.apply_remaining_timeout()?;
        }
        self.inner.fill_buf()
    }

    fn consume(&mut self, amt: usize) {
        self.inner.consume(amt);
    }
}

fn open_plain_http_rpc_response(
    connection: &AntigravityConnection,
    method: &str,
    body: &Value,
    expires_at: Instant,
) -> Result<(BufReader<TcpStream>, u16)> {
    let connect_timeout = expires_at.saturating_duration_since(Instant::now());
    if connect_timeout.is_zero() {
        return Err(SyncDeadlineExpiredError.into());
    }
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], connection.port));
    let mut stream = TcpStream::connect_timeout(&address, connect_timeout).with_context(|| {
        format!(
            "Failed to connect to Antigravity RPC on port {}",
            connection.port
        )
    })?;

    let write_timeout = expires_at.saturating_duration_since(Instant::now());
    if write_timeout.is_zero() {
        return Err(SyncDeadlineExpiredError.into());
    }
    stream.set_read_timeout(Some(write_timeout))?;
    stream.set_write_timeout(Some(write_timeout.min(Duration::from_secs(5))))?;

    let body_text = serde_json::to_string(body)?;
    let request = format!(
        "POST /exa.language_server_pb.LanguageServerService/{} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnect-Protocol-Version: 1\r\nX-Codeium-Csrf-Token: {}\r\nConnection: close\r\n\r\n{}",
        method,
        connection.port,
        body_text.len(),
        connection.csrf_token,
        body_text
    );

    stream.write_all(request.as_bytes())?;

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    {
        let mut deadline_reader = DeadlineTcpReader::new(&mut reader, expires_at);
        deadline_reader
            .by_ref()
            .take(MAX_RPC_HEADER_BYTES)
            .read_line(&mut status_line)?;
    }

    let mut parts = status_line.split_ascii_whitespace();
    if !status_line.ends_with('\n') || !matches!(parts.next(), Some("HTTP/1.0" | "HTTP/1.1")) {
        anyhow::bail!("Malformed HTTP response from Antigravity RPC");
    }
    let status = parts
        .next()
        .filter(|value| value.len() == 3 && value.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|status| (100..600).contains(status))
        .ok_or_else(|| anyhow::anyhow!("Malformed HTTP response from Antigravity RPC"))?;
    Ok((reader, status))
}

fn read_plain_http_rpc_body(reader: &mut impl BufRead) -> Result<String> {
    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    let mut headers = reader.by_ref().take(MAX_RPC_HEADER_BYTES);
    let mut header = String::new();
    loop {
        header.clear();
        headers.read_line(&mut header)?;
        if !header.ends_with('\n') {
            anyhow::bail!("Incomplete or oversized headers from Antigravity RPC");
        }
        let trimmed = header.trim();
        if trimmed.is_empty() {
            break;
        }

        let lower = trimmed.to_ascii_lowercase();
        if let Some(value) = lower.strip_prefix("content-length:") {
            content_length = value.trim().parse::<usize>().ok();
        }
        if lower.contains("transfer-encoding") && lower.contains("chunked") {
            chunked = true;
        }
    }

    let cap = max_rpc_body_bytes();
    if chunked {
        read_chunked_body_with_cap(reader, cap, false)
    } else if let Some(length) = content_length {
        if length > cap {
            return Err(anyhow::Error::new(RpcBodyCapError { length, cap }));
        }
        let mut bytes = vec![0_u8; length];
        reader.read_exact(&mut bytes)?;
        Ok(String::from_utf8(bytes)?)
    } else {
        let mut text = String::new();
        reader.take(cap as u64 + 1).read_to_string(&mut text)?;
        if text.len() > cap {
            return Err(anyhow::Error::new(RpcBodyCapError {
                length: text.len(),
                cap,
            }));
        }
        Ok(text)
    }
}

// Check the server side of this connected socket before writing any bytes.
fn peer_ownership_query(pid: &str) -> (&'static str, Vec<&str>) {
    #[cfg(not(target_os = "windows"))]
    {
        (
            "lsof",
            vec!["-nP", "-a", "-p", pid, "-i4TCP", "-sTCP:ESTABLISHED", "-Fn"],
        )
    }
    #[cfg(target_os = "windows")]
    {
        let _ = pid;
        ("netstat", vec!["-ano", "-p", "TCP"])
    }
}

fn owns_connected_peer(
    output: &str,
    server: std::net::SocketAddr,
    client: std::net::SocketAddr,
    pid: &str,
) -> bool {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = pid;
        let pair = format!("n{server}->{client}");
        output.lines().any(|line| line == pair)
    }
    #[cfg(target_os = "windows")]
    {
        let server = server.to_string();
        let client = client.to_string();
        output.lines().any(|line| {
            let mut columns = line.split_whitespace();
            columns.next() == Some("TCP")
                && columns.next() == Some(server.as_str())
                && columns.next() == Some(client.as_str())
                && columns.next() == Some("ESTABLISHED")
                && columns.next() == Some(pid)
        })
    }
}

async fn command_output(program: &str, args: &[&str]) -> std::io::Result<std::process::Output> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args).kill_on_drop(true);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.output().await
}

fn command_output_before(
    program: &str,
    args: &[&str],
    expires_at: Instant,
    timeout_message: &'static str,
) -> Result<std::process::Output> {
    // Desktop discovery can run inside the quota provider's Tokio runtime.
    std::thread::scope(|scope| {
        scope
            .spawn(|| {
                antigravity_rpc_runtime().block_on(async {
                    let timeout = desktop_rpc_time_remaining(expires_at)?;
                    tokio::time::timeout(timeout, command_output(program, args))
                        .await
                        .context(timeout_message)?
                        .with_context(|| format!("Failed to run {program}"))
                })
            })
            .join()
            .unwrap_or_else(|_| Err(anyhow::anyhow!("Antigravity command worker panicked")))
    })
}

fn desktop_rpc_time_remaining(expires_at: Instant) -> Result<Duration> {
    let remaining = expires_at.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        anyhow::bail!("Antigravity desktop RPC timed out");
    }
    Ok(remaining)
}

fn connect_desktop_rpc(
    connection: &AntigravityConnection,
    expires_at: Instant,
) -> Result<TcpStream> {
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], connection.port));
    let stream = TcpStream::connect_timeout(&address, desktop_rpc_time_remaining(expires_at)?)?;
    let pid = connection.pid.to_string();
    let (program, args) = peer_ownership_query(&pid);
    let server = stream.peer_addr()?;
    let client = stream.local_addr()?;
    for attempt in 0..2 {
        let output = command_output_before(
            program,
            &args,
            expires_at,
            "Antigravity RPC socket ownership check timed out",
        )?;
        if output.status.success()
            && owns_connected_peer(
                &String::from_utf8_lossy(&output.stdout),
                server,
                client,
                &pid,
            )
        {
            return Ok(stream);
        }
        // The handshake can finish before accept() creates the server's FD.
        // Recheck only this socket, within the original RPC deadline.
        if attempt == 0 && desktop_rpc_time_remaining(expires_at)? > Duration::from_millis(20) {
            std::thread::sleep(Duration::from_millis(20));
        } else {
            break;
        }
    }
    anyhow::bail!("Antigravity no longer owns the connected RPC socket")
}

fn exchange_desktop_rpc(
    reader: &mut BufReader<TcpStream>,
    request: &str,
    expires_at: Instant,
    cap: usize,
    keep_alive: bool,
) -> Result<PlainRpcMessage> {
    let stream = reader.get_mut();
    let remaining = desktop_rpc_time_remaining(expires_at)?;
    stream.set_write_timeout(Some(remaining.min(Duration::from_secs(5))))?;
    stream.write_all(request.as_bytes())?;
    let mut deadline_reader = DeadlineTcpReader::new(reader, expires_at);
    read_plain_rpc_message(&mut deadline_reader, cap, keep_alive)
}

fn retry_cached_rpc(_socket: &TcpStream, err: &anyhow::Error) -> bool {
    // On Darwin a peer reset can detach the TCP socket before the next
    // read/write timeout is set. setsockopt then returns EINVAL while
    // SO_ERROR still holds the disconnect. EINVAL alone is not retryable.
    #[cfg(target_os = "macos")]
    if err
        .downcast_ref::<std::io::Error>()
        .and_then(std::io::Error::raw_os_error)
        == Some(libc::EINVAL)
    {
        if let Ok(Some(pending)) = _socket.take_error() {
            return rpc_socket_disconnected(&pending.into());
        }
    }
    rpc_socket_disconnected(err)
}

fn rpc_socket_disconnected(err: &anyhow::Error) -> bool {
    err.downcast_ref::<std::io::Error>().is_some_and(|error| {
        matches!(
            error.kind(),
            std::io::ErrorKind::UnexpectedEof
                | std::io::ErrorKind::BrokenPipe
                | std::io::ErrorKind::ConnectionAborted
                | std::io::ErrorKind::ConnectionReset
                | std::io::ErrorKind::NotConnected
        )
    })
}

fn rpc_request_plain_http(
    connection: &AntigravityConnection,
    method: &str,
    body: &Value,
    timeout: Duration,
    cap: usize,
) -> Result<Value> {
    let body_text = serde_json::to_string(body)?;
    let request = plain_rpc_request(connection, method, &body_text, false);
    if connection.verify_peer {
        let expires_at = Instant::now() + timeout;
        let stream = connect_desktop_rpc(connection, expires_at)?;
        return exchange_desktop_rpc(
            &mut BufReader::new(stream),
            &request,
            expires_at,
            cap,
            false,
        )?
        .into_value(method);
    }

    let expires_at = Instant::now() + timeout;
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], connection.port));
    let mut stream = TcpStream::connect_timeout(&address, timeout).with_context(|| {
        format!(
            "Failed to connect to Antigravity RPC on port {}",
            connection.port
        )
    })?;

    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout.min(Duration::from_secs(5))))?;
    stream.write_all(request.as_bytes())?;
    let mut reader = BufReader::new(stream);
    let mut deadline_reader = DeadlineTcpReader::new(&mut reader, expires_at);
    read_plain_rpc_response(&mut deadline_reader, method, cap)
}

fn plain_rpc_request(
    connection: &AntigravityConnection,
    method: &str,
    body_text: &str,
    keep_alive: bool,
) -> String {
    let connection_header = if keep_alive { "keep-alive" } else { "close" };
    format!(
        "POST /exa.language_server_pb.LanguageServerService/{} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnect-Protocol-Version: 1\r\nX-Codeium-Csrf-Token: {}\r\nConnection: {connection_header}\r\n\r\n{}",
        method,
        connection.port,
        body_text.len(),
        connection.csrf_token,
        body_text
    )
}

fn read_plain_rpc_response(mut reader: impl BufRead, method: &str, cap: usize) -> Result<Value> {
    read_plain_rpc_message(&mut reader, cap, false)?.into_value(method)
}

struct PlainRpcMessage {
    status: u16,
    body: String,
    reusable: bool,
}

impl PlainRpcMessage {
    fn into_value(self, method: &str) -> Result<Value> {
        if self.status != 200 {
            return Err(rpc_status_error(method, self.status, &self.body, false));
        }
        Ok(serde_json::from_str(&self.body)?)
    }
}

fn read_plain_rpc_message(
    reader: &mut impl BufRead,
    cap: usize,
    keep_alive: bool,
) -> Result<PlainRpcMessage> {
    let (status, mut reusable, content_length, chunked) = loop {
        let mut status_line = String::new();
        if reader.read_line(&mut status_line)? == 0 {
            return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof).into());
        }

        let mut status_fields = status_line.split_whitespace();
        let version = status_fields.next();
        let mut reusable = keep_alive && version == Some("HTTP/1.1");
        let status = status_fields
            .next()
            .and_then(|value| value.parse::<u16>().ok())
            .ok_or_else(|| anyhow::anyhow!("Malformed HTTP response from Antigravity RPC"))?;
        if status == 101 {
            anyhow::bail!("Antigravity RPC does not support switching protocols");
        }

        let mut content_length: Option<usize> = None;
        let mut chunked = false;
        loop {
            let mut header = String::new();
            if reader.read_line(&mut header)? == 0 {
                return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof).into());
            }
            let trimmed = header.trim();
            if trimmed.is_empty() {
                break;
            }

            let lower = trimmed.to_ascii_lowercase();
            if let Some(value) = lower.strip_prefix("content-length:") {
                content_length = value.trim().parse::<usize>().ok();
            }
            if let Some(value) = lower.strip_prefix("transfer-encoding:") {
                chunked |= value.split(',').any(|token| token.trim() == "chunked");
            }
            if let Some(value) = lower.strip_prefix("connection:") {
                reusable &= !value.split(',').any(|token| token.trim() == "close");
            }
        }

        if !(100..200).contains(&status) {
            break (status, reusable, content_length, chunked);
        }
    };

    reusable &= chunked || content_length.is_some();
    let response_body = if chunked {
        read_chunked_body_with_cap(reader, cap, reusable)?
    } else if let Some(length) = content_length {
        if length > cap {
            return Err(anyhow::Error::new(RpcBodyCapError { length, cap }));
        }
        let mut bytes = vec![0_u8; length];
        reader.read_exact(&mut bytes)?;
        String::from_utf8(bytes)?
    } else {
        let mut text = String::new();
        reader
            .by_ref()
            .take(cap as u64 + 1)
            .read_to_string(&mut text)?;
        if text.len() > cap {
            return Err(anyhow::Error::new(RpcBodyCapError {
                length: text.len(),
                cap,
            }));
        }
        text
    };

    Ok(PlainRpcMessage {
        status,
        body: response_body,
        reusable,
    })
}

fn read_chunked_body_prefix(reader: &mut impl BufRead, max_body_bytes: usize) -> Result<String> {
    let mut body = Vec::new();
    while body.len() < max_body_bytes {
        let mut size_line = String::new();
        let read = reader
            .by_ref()
            .take(MAX_RPC_HEADER_BYTES)
            .read_line(&mut size_line)?;
        if read == 0 || !size_line.ends_with('\n') {
            return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof).into());
        }
        let chunk_size = parse_chunk_size_line(&size_line)?;
        if chunk_size == 0 {
            break;
        }

        let remaining = max_body_bytes - body.len();
        let read_size = chunk_size.min(remaining);
        let mut chunk = vec![0_u8; read_size];
        reader.read_exact(&mut chunk)?;
        body.extend_from_slice(&chunk);

        if read_size < chunk_size {
            break;
        }

        let mut crlf = [0_u8; 2];
        reader.read_exact(&mut crlf)?;
    }

    Ok(String::from_utf8(body)?)
}

fn read_chunked_body_with_cap(
    reader: &mut impl BufRead,
    max_body_bytes: usize,
    consume_trailers: bool,
) -> Result<String> {
    let mut body = Vec::new();
    loop {
        let mut size_line = String::new();
        let mut chunk_header = reader.by_ref().take(MAX_RPC_HEADER_BYTES);
        chunk_header.read_line(&mut size_line)?;
        if !size_line.ends_with('\n') {
            if chunk_header.limit() == 0 {
                anyhow::bail!("Oversized chunk header from Antigravity RPC");
            }
            return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof).into());
        }
        let chunk_size = parse_chunk_size_line(&size_line)?;
        if chunk_size == 0 {
            if consume_trailers {
                // Leave the reader at the start of the next response.
                let mut trailers = reader.by_ref().take(MAX_RPC_HEADER_BYTES);
                loop {
                    size_line.clear();
                    trailers.read_line(&mut size_line)?;
                    if !size_line.ends_with('\n') {
                        if trailers.limit() == 0 {
                            anyhow::bail!("Oversized chunk trailers from Antigravity RPC");
                        }
                        return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof).into());
                    }
                    if size_line == "\r\n" {
                        break;
                    }
                }
            }
            break;
        }

        if chunk_size > max_body_bytes || body.len().saturating_add(chunk_size) > max_body_bytes {
            return Err(anyhow::Error::new(RpcBodyCapError {
                length: body.len().saturating_add(chunk_size),
                cap: max_body_bytes,
            }));
        }

        let mut chunk = vec![0_u8; chunk_size];
        reader.read_exact(&mut chunk)?;
        body.extend_from_slice(&chunk);

        let mut crlf = [0_u8; 2];
        reader.read_exact(&mut crlf)?;
    }

    Ok(String::from_utf8(body)?)
}

fn parse_chunk_size_line(size_line: &str) -> Result<usize> {
    let trimmed = size_line.trim();
    let chunk_size = trimmed
        .split(';')
        .next()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow::anyhow!("Missing chunk size"))?;

    usize::from_str_radix(chunk_size, 16)
        .with_context(|| format!("Invalid chunk size line: {trimmed}"))
}

fn normalize_trajectory_summaries(response: &Value, fingerprint: &str) -> Vec<TrajectorySummary> {
    let items: Vec<Value> = if let Some(array) = response
        .get("trajectorySummaries")
        .and_then(Value::as_array)
    {
        array.to_vec()
    } else if let Some(object) = response
        .get("trajectorySummaries")
        .and_then(Value::as_object)
    {
        object
            .iter()
            .map(|(key, value)| {
                let mut entry = value.clone();
                if entry.get("cascadeId").is_none() {
                    entry["cascadeId"] = Value::String(key.clone());
                }
                entry
            })
            .collect()
    } else if let Some(array) = response
        .get("cascadeTrajectories")
        .and_then(Value::as_array)
    {
        array.to_vec()
    } else {
        Vec::new()
    };

    items
        .into_iter()
        .filter_map(|item| normalize_trajectory_summary(&item, fingerprint))
        .collect()
}

/// What the servers said about one conversation.
struct SessionAnswers<'a> {
    /// An artifact without contents means the server found no usage.
    artifacts: Vec<(&'a AntigravityConnection, SessionArtifact)>,
    /// Fingerprints of the servers that have nothing more to say.
    asked: BTreeSet<String>,
    error: Option<anyhow::Error>,
}

impl<'a> SessionAnswers<'a> {
    fn reusable(&self) -> impl Iterator<Item = &(&'a AntigravityConnection, SessionArtifact)> {
        self.artifacts
            .iter()
            .filter(|(_, artifact)| artifact.can_reuse_rpc)
    }

    fn has_usage(&self) -> bool {
        self.artifacts
            .iter()
            .any(|(_, artifact)| !artifact.contents.is_empty())
    }

    /// Whether every server gave an answer that will not improve.
    fn is_final(&self) -> bool {
        self.error.is_none() && self.reusable().count() == self.artifacts.len()
    }

    /// The histories with usage, those with the most reliable times first.
    fn into_artifacts(self) -> Vec<SessionArtifact> {
        let mut artifacts: Vec<_> = self
            .artifacts
            .into_iter()
            .map(|(_, artifact)| artifact)
            .filter(|artifact| !artifact.contents.is_empty())
            .collect();
        // The rest makes the result independent of who was asked first.
        artifacts.sort_by(|left, right| {
            let key =
                |artifact: &SessionArtifact| (artifact.can_reuse_rpc, artifact.contents.len());
            key(right)
                .cmp(&key(left))
                .then_with(|| left.contents.cmp(&right.contents))
        });
        artifacts
    }
}

/// The summary for this server's own history. Another app may have changed its
/// copy later, and that time would put undated usage on the wrong day.
fn summary_of_server(
    summary: &TrajectorySummary,
    listed: &ListedSummaries,
    server: &AntigravityConnection,
    conversation: Option<&EncodedConversation>,
) -> TrajectorySummary {
    let own = listed
        .get(&server.fingerprint)
        .and_then(|sessions| sessions.get(&summary.session_id));
    let own_copy_ms = || {
        let directory = server.conversations_dir()?;
        conversation?
            .files()
            .filter(|path| conversations_dir(path) == directory)
            .filter_map(|path| modified_ms(path))
            .max()
    };
    TrajectorySummary {
        last_modified_ms: own
            .and_then(|own| own.last_modified_ms)
            .filter(|time| *time > 0)
            .or_else(own_copy_ms)
            .or(summary.last_modified_ms),
        ..own.unwrap_or(summary).clone()
    }
}

/// Ask these servers until their answers cover every copy of the conversation, as
/// two apps can hold different histories of it. Without a local copy, the first
/// usage is enough.
fn fetch_session_answers<'a>(
    summary: &TrajectorySummary,
    listed: &ListedSummaries,
    mut servers: Vec<&'a AntigravityConnection>,
    conversation: Option<&EncodedConversation>,
    budget: &mut TrajectoryEnrichmentBudget,
    rpc: &mut SyncRpc<'_>,
) -> SessionAnswers<'a> {
    // Most conversations have one copy, which the server listing it usually holds.
    if conversation.is_none_or(|found| found.sole_copy) {
        servers.sort_by_key(|server| server.fingerprint != summary.connection_fingerprint);
    }
    let mut answers = SessionAnswers {
        artifacts: Vec::new(),
        asked: BTreeSet::new(),
        error: None,
    };
    for server in servers {
        let enough = match conversation {
            Some(found) => found
                .paths
                .iter()
                .all(|path| found.is_covered(path, &answers, false)),
            None => answers.has_usage(),
        };
        if enough {
            break;
        }
        // Servers of one app read the same files.
        let answered_by_its_app = server.data_dir.is_some()
            && answers.reusable().any(|(other, artifact)| {
                other.data_dir == server.data_dir && !artifact.contents.is_empty()
            });
        if answered_by_its_app {
            answers.asked.insert(server.fingerprint.clone());
            continue;
        }
        let own_summary = summary_of_server(summary, listed, server, conversation);
        match try_fetch_session_artifact(&own_summary, server, budget, rpc) {
            Ok(artifact) => {
                if artifact.as_ref().is_none_or(|found| found.can_reuse_rpc) {
                    answers.asked.insert(server.fingerprint.clone());
                }
                answers
                    .artifacts
                    .extend(artifact.map(|artifact| (server, artifact)));
            }
            Err(err) => answers.error = Some(err),
        }
    }
    answers
}

/// How far the clock that dates an attempt may be ahead of the one that dates
/// files.
const CLOCK_TOLERANCE_MS: i64 = 60 * 60 * 1000;

/// One `usage` row of an export, with what it takes from the lines around it.
struct HistoryRow {
    meta: Option<String>,
    /// The time of its generation, for a row that does not have its own.
    meta_time: Option<i64>,
    usage: serde_json::Map<String, Value>,
}

impl HistoryRow {
    /// Read an export. Rows without a time count as used at `fallback_ms`, which
    /// each of them has to carry once the export is combined with another.
    fn read_all(contents: &str, fallback_ms: i64) -> Vec<Self> {
        let mut rows = Vec::new();
        let mut meta: Option<(String, Value)> = None;
        for line in contents.lines() {
            let Ok(row) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            if row.get("type").and_then(Value::as_str) != Some("usage") {
                meta = Some((line.to_string(), row));
                continue;
            }
            let Value::Object(mut usage) = row else {
                continue;
            };
            let of_meta = |field: &str| meta.as_ref().and_then(|(_, meta)| meta.get(field));
            let meta_time = of_meta("timestamp")
                .and_then(parse_timestamp_value)
                .filter(|_| time_of(&usage, "timestamp").is_none());
            // Only a row's own time is authoritative, so any other stays apart.
            if time_of(&usage, "timestamp").is_none()
                && time_of(&usage, "fallbackTimestamp").is_none()
            {
                let time = meta_time.unwrap_or(fallback_ms);
                usage.insert("fallbackTimestamp".into(), time.into());
            }
            // Early exports counted reasoning as output. State the current form in
            // the row, as it can end up below the `session_meta` of another.
            let is_v2 = |value: Option<&Value>| value.and_then(Value::as_u64) == Some(2);
            if !is_v2(usage.get("v")) {
                let response = usage
                    .remove("responseOutputTokens")
                    .filter(|tokens| !tokens.is_null());
                let output = match &response {
                    Some(tokens) => to_safe_i64(Some(tokens)),
                    None if is_v2(of_meta("version")) => to_safe_i64(usage.get("output")),
                    None => to_safe_i64(usage.get("output"))
                        .saturating_sub(to_safe_i64(usage.get("reasoning")))
                        .max(0),
                };
                usage.insert("output".into(), output.into());
                usage.insert("v".into(), 2.into());
            }
            if usage.get("modelId").is_none_or(Value::is_null) {
                if let Some(model) = of_meta("modelId") {
                    usage.insert("modelId".into(), model.clone());
                }
            }
            rows.push(Self {
                meta: meta.as_ref().map(|(line, _)| line.clone()),
                meta_time,
                usage,
            });
        }
        rows
    }

    fn id(&self, field: &str) -> Option<&str> {
        let id = self.usage.get(field)?.as_str()?;
        (!id.trim().is_empty()).then_some(id)
    }

    /// The model and tokens, which two copies of an attempt have in common.
    fn attempt(&self) -> (String, [i64; 5]) {
        let model = self.usage.get("modelId").and_then(Value::as_str);
        (
            model.unwrap_or_default().to_string(),
            ["input", "output", "cacheRead", "cacheWrite", "reasoning"]
                .map(|field| to_safe_i64(self.usage.get(field))),
        )
    }

    /// Whether two rows with the same model and tokens can be one attempt. An
    /// export may lack an ID or a time that another has.
    fn can_be(&self, other: &Self) -> bool {
        let agree = |left: Option<&str>, right: Option<&str>| {
            left.is_none() || right.is_none() || left == right
        };
        let time = |row: &Self| time_of(&row.usage, "timestamp").or(row.meta_time);
        // A fallback is when the export last changed, so the attempt is not newer.
        let not_after = |dated: i64, undated: &Self| {
            time_of(&undated.usage, "fallbackTimestamp")
                .is_none_or(|fallback| dated <= fallback.saturating_add(CLOCK_TOLERANCE_MS))
        };
        agree(self.id("responseId"), other.id("responseId"))
            && agree(self.id("messageId"), other.id("messageId"))
            && match (time(self), time(other)) {
                (Some(left), Some(right)) => left == right,
                (Some(dated), None) => not_after(dated, other),
                (None, Some(dated)) => not_after(dated, self),
                (None, None) => true,
            }
    }

    /// Take over what the other copy of this attempt knows in addition.
    fn complete_from(&mut self, other: Self) {
        for field in ["responseId", "messageId"] {
            if self.id(field).is_none() {
                if let Some(id) = other.id(field) {
                    self.usage.insert(field.into(), id.into());
                }
            }
        }
        if time_of(&self.usage, "timestamp").is_none() {
            if let Some(time) = time_of(&other.usage, "timestamp") {
                self.usage.insert("timestamp".into(), time.into());
            }
        }
        self.meta_time = self.meta_time.or(other.meta_time);
        let fallback = self.meta_time.or_else(|| {
            [&self.usage, &other.usage]
                .into_iter()
                .filter_map(|usage| time_of(usage, "fallbackTimestamp"))
                .min()
        });
        match fallback.filter(|_| time_of(&self.usage, "timestamp").is_none()) {
            Some(time) => self.usage.insert("fallbackTimestamp".into(), time.into()),
            None => self.usage.remove("fallbackTimestamp"),
        };
    }
}

fn time_of(usage: &serde_json::Map<String, Value>, field: &str) -> Option<i64> {
    usage.get(field).and_then(parse_timestamp_value)
}

/// The stored export and its modification time, unless it is damaged.
fn reusable_export(
    session_id: &str,
    previous: Option<&ManifestSessionEntry>,
) -> Option<(String, i64)> {
    if !previous.is_none_or(stored_artifact_matches_hash) {
        return None;
    }
    let file = open_cached_artifact(session_id)?;
    let modified = file.get_ref().metadata().ok()?.modified().ok()?;
    let modified_ms = chrono::DateTime::<chrono::Utc>::from(modified).timestamp_millis();
    Some((std::io::read_to_string(file).ok()?, modified_ms))
}

/// Combine different histories of one conversation, counting the attempts they
/// share once. Where both describe an attempt, the earlier one in the list wins.
fn merge_histories(
    artifacts: Vec<SessionArtifact>,
    export: Option<(String, i64)>,
) -> Result<Option<SessionArtifact>> {
    let mut artifacts = artifacts.into_iter();
    let Some(mut merged) = artifacts.next() else {
        return Ok(None);
    };
    let others: Vec<SessionArtifact> = artifacts.collect();
    if others.is_empty() && export.is_none() {
        return Ok(Some(merged));
    }

    let fallback_ms = |artifact: &SessionArtifact| {
        artifact
            .last_modified_ms
            .filter(|time| *time > 0)
            .or(export.as_ref().map(|(_, modified_ms)| *modified_ms))
            .unwrap_or_else(|| unix_now_ms() as i64)
    };
    let mut rows = HistoryRow::read_all(&merged.contents, fallback_ms(&merged));
    for other in &others {
        let other = HistoryRow::read_all(&other.contents, fallback_ms(other));
        rows = combine_rows(rows, other);
    }
    if let Some((contents, modified_ms)) = &export {
        rows = combine_rows(rows, HistoryRow::read_all(contents, *modified_ms));
    }

    merged.contents.clear();
    let mut last_meta = None;
    for row in rows {
        if let Some(meta) = row.meta.filter(|meta| last_meta.as_ref() != Some(meta)) {
            merged.contents.push_str(&meta);
            merged.contents.push('\n');
            last_meta = Some(meta);
        }
        merged
            .contents
            .push_str(&serde_json::to_string(&row.usage)?);
        merged.contents.push('\n');
    }
    merged.uses_file_mtime = false;
    merged.artifact_hash = Some(artifact_hash(&merged.contents));
    Ok(Some(merged))
}

fn combine_rows(mut rows: Vec<HistoryRow>, others: Vec<HistoryRow>) -> Vec<HistoryRow> {
    let mut by_id: HashMap<(&str, String), usize> = HashMap::new();
    for (index, row) in rows.iter().enumerate() {
        for field in ["responseId", "messageId"] {
            if let Some(id) = row.id(field) {
                by_id.entry((field, id.to_string())).or_insert(index);
            }
        }
    }
    let mut paired = vec![false; rows.len()];
    let mut unpaired: Vec<Option<HistoryRow>> = Vec::new();
    // An ID settles which attempt a row is.
    for other in others {
        let known = ["responseId", "messageId"]
            .into_iter()
            .find_map(|field| by_id.get(&(field, other.id(field)?.to_string())).copied());
        match known {
            Some(index) => {
                paired[index] = true;
                rows[index].complete_from(other);
            }
            None => unpaired.push(Some(other)),
        }
    }

    // Any other row matches one with the same tokens that it does not contradict.
    let mut buckets: HashMap<_, (Vec<usize>, Vec<usize>)> = HashMap::new();
    for (index, row) in rows.iter().enumerate().filter(|(index, _)| !paired[*index]) {
        buckets.entry(row.attempt()).or_default().0.push(index);
    }
    for (index, other) in unpaired.iter().enumerate() {
        if let Some(other) = other {
            if let Some(bucket) = buckets.get_mut(&other.attempt()) {
                bucket.1.push(index);
            }
        }
    }
    let undated =
        |row: &HistoryRow| time_of(&row.usage, "timestamp").is_none() && row.meta_time.is_none();
    for (mut left, mut right) in buckets.into_values() {
        // Rows with a time go first, so that equal times find each other.
        left.sort_by_key(|index| undated(&rows[*index]));
        right.sort_by_key(|index| unpaired[*index].as_ref().is_none_or(undated));
        let partners = tm_core::match_in_order(left.len(), right.len(), |row, other| {
            unpaired[right[other]]
                .as_ref()
                .is_some_and(|other| rows[left[row]].can_be(other))
        });
        for (row, partner) in left.into_iter().zip(partners) {
            if let Some(other) = partner.and_then(|partner| unpaired[right[partner]].take()) {
                rows[row].complete_from(other);
            }
        }
    }
    rows.extend(unpaired.into_iter().flatten());
    rows
}

fn artifact_hash(contents: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("sha256:{:x}", Sha256::digest(contents.as_bytes()))
}

/// Budget and per-connection circuit breaker for the OPTIONAL
/// `GetCascadeTrajectory` enrichment.
///
/// `sync` holds its exclusive cache lock while it walks every session, and each
/// session whose metadata carries usage without timestamps costs one extra
/// synchronous RPC. That call is best-effort: when it fails the session simply
/// keeps its metadata-derived timestamp, which is what
/// [`try_fetch_session_artifact`] has always done per session. But "fails"
/// means the full 10s transport timeout when the endpoint stalls rather than
/// refuses, and only after that timeout is the error discarded. With metadata
/// still answering, a few hundred affected sessions therefore turn a sync into
/// tens of minutes while the held lock blocks every other sync and purge.
///
/// Two limits bound that, and both only ever count *wasted* time. A healthy
/// enrichment over loopback finishes in milliseconds and is never charged, so a
/// large well-behaved history keeps all of its timestamps no matter how many
/// sessions it has — degrading enrichment must never be the normal outcome, and
/// must never fail the sync.
///
/// - Per connection, [`TRAJECTORY_ENRICHMENT_FAILURE_THRESHOLD`] consecutive
///   failures write that connection off for the remainder of the sync. One
///   failure is indistinguishable from a session whose trajectory genuinely is
///   not available, so tripping on the first would give up enrichment for an
///   entire history because of one bad session. Two in a row on the same
///   connection means the endpoint is the problem, not the session; the extra
///   attempt costs at most one more transport timeout per connection.
/// - Across the whole sync, [`TRAJECTORY_ENRICHMENT_BUDGET`] of accumulated
///   failure time stops enrichment outright. At the 10s transport timeout that
///   is six stalled requests for the entire run, so the worst case this
///   optional work can add to a sync is about a minute regardless of how many
///   sessions or connections are involved. It is the backstop for what the
///   per-connection breaker cannot bound on its own: many connections, or one
///   that alternates between answering and stalling so its consecutive-failure
///   count keeps resetting.
#[derive(Debug)]
struct TrajectoryEnrichmentBudget {
    budget: Duration,
    failure_threshold: u32,
    wasted: Duration,
    consecutive_failures: HashMap<String, u32>,
    metadata_consecutive_failures: HashMap<String, u32>,
}

impl TrajectoryEnrichmentBudget {
    fn new() -> Self {
        Self::with_limits(
            TRAJECTORY_ENRICHMENT_BUDGET,
            TRAJECTORY_ENRICHMENT_FAILURE_THRESHOLD,
        )
    }

    /// Split out so the budget decision is exercisable without spending real
    /// wall clock on stalled sockets.
    fn with_limits(budget: Duration, failure_threshold: u32) -> Self {
        Self {
            budget,
            failure_threshold,
            wasted: Duration::ZERO,
            consecutive_failures: HashMap::new(),
            metadata_consecutive_failures: HashMap::new(),
        }
    }

    fn should_attempt(&self, fingerprint: &str) -> bool {
        if self.wasted >= self.budget {
            return false;
        }
        self.consecutive_failures
            .get(fingerprint)
            .copied()
            .unwrap_or(0)
            < self.failure_threshold
    }

    /// A connection that answers is given its full allowance back: a single
    /// blip must not accumulate across an otherwise healthy sync.
    fn record_success(&mut self, fingerprint: &str) {
        self.consecutive_failures.remove(fingerprint);
    }

    fn record_failure(&mut self, fingerprint: &str, elapsed: Duration) {
        self.wasted = self.wasted.saturating_add(elapsed);
        *self
            .consecutive_failures
            .entry(fingerprint.to_string())
            .or_insert(0) += 1;
    }

    /// Record wasted time for a failure specific to a single session (such as exceeding
    /// the RPC body cap) without incrementing the connection's consecutive failure count,
    /// so an oversized session does not trip the connection circuit breaker for other sessions.
    fn record_session_failure(&mut self, elapsed: Duration) {
        self.wasted = self.wasted.saturating_add(elapsed);
    }

    fn metadata_should_attempt(&self, fingerprint: &str) -> bool {
        if self.wasted >= self.budget {
            return false;
        }
        self.metadata_consecutive_failures
            .get(fingerprint)
            .copied()
            .unwrap_or(0)
            < self.failure_threshold
    }

    fn record_metadata_failure(&mut self, fingerprint: &str, elapsed: Duration) {
        self.wasted = self.wasted.saturating_add(elapsed);
        *self
            .metadata_consecutive_failures
            .entry(fingerprint.to_string())
            .or_insert(0) += 1;
    }

    fn record_metadata_success(&mut self, fingerprint: &str) {
        self.metadata_consecutive_failures.remove(fingerprint);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct RpcBodyCapError {
    pub length: usize,
    pub cap: usize,
}

impl std::fmt::Display for RpcBodyCapError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Antigravity RPC body of {} bytes exceeds {} cap",
            self.length, self.cap
        )
    }
}

impl std::error::Error for RpcBodyCapError {}

fn is_rpc_cap_error(err: &anyhow::Error) -> bool {
    err.chain()
        .any(|cause| cause.downcast_ref::<RpcBodyCapError>().is_some())
}

/// Best-effort timestamps for sessions whose metadata does not carry its own.
///
/// Every failure mode logs a warning and returns Err so the caller can decide
/// whether to preserve existing valid cached data or fall back to metadata timestamps.
fn fetch_usage_timestamps(
    summary: &TrajectorySummary,
    connection: &AntigravityConnection,
    budget: &mut TrajectoryEnrichmentBudget,
    rpc: &mut SyncRpc<'_>,
) -> Result<HashMap<String, i64>> {
    if !budget.should_attempt(&connection.fingerprint) {
        let err = anyhow::anyhow!(
            "trajectory enrichment budget exhausted or circuit breaker open for connection {}",
            connection.fingerprint
        );
        return Err(err);
    }

    let started = Instant::now();
    match rpc.request(
        connection,
        "GetCascadeTrajectory",
        &serde_json::json!({ "cascadeId": summary.session_id }),
    ) {
        Ok(trajectory) => {
            budget.record_success(&connection.fingerprint);
            Ok(usage_timestamps_from_trajectory(&trajectory))
        }
        Err(err) => {
            eprintln!(
                "Warning: failed to fetch Antigravity trajectory timestamps for session {}: {err:#}",
                summary.session_id
            );
            let is_cap_error = is_rpc_cap_error(&err);
            if is_cap_error {
                budget.record_session_failure(started.elapsed());
            } else {
                budget.record_failure(&connection.fingerprint, started.elapsed());
            }
            Err(err)
        }
    }
}

#[derive(Debug)]
struct SessionNotFoundError(String);

impl std::fmt::Display for SessionNotFoundError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for SessionNotFoundError {}

fn is_missing_trajectory_message(message: &str) -> bool {
    let message = message.strip_prefix("not_found: ").unwrap_or(message);
    // The language server can append an opaque diagnostic ID to the same miss.
    let message = message
        .strip_suffix(')')
        .and_then(|message| message.split_once(" (error ID: "))
        .filter(|(_, id)| !id.trim().is_empty())
        .map_or(message, |(message, _)| message);
    matches!(
        message,
        "trajectory not found" | "trajectory not found: not found"
    )
}

fn rpc_status_error(method: &str, status: u16, body: &str, https: bool) -> anyhow::Error {
    let prefix = format!(
        "Antigravity {}RPC {method} failed with status {status}",
        if https { "HTTPS " } else { "" }
    );
    let message = if !https || body.trim().is_empty() {
        prefix
    } else {
        format!("{prefix}: {body}")
    };
    if method == "GetCascadeTrajectoryGeneratorMetadata" && status == 404 {
        if let Ok(response) = serde_json::from_str::<Value>(body) {
            if response.get("code").and_then(Value::as_str) == Some("not_found")
                && response
                    .get("message")
                    .and_then(Value::as_str)
                    .is_some_and(is_missing_trajectory_message)
            {
                return SessionNotFoundError(message).into();
            }
        }
    }
    anyhow::anyhow!(message)
}

fn try_fetch_session_artifact(
    summary: &TrajectorySummary,
    connection: &AntigravityConnection,
    budget: &mut TrajectoryEnrichmentBudget,
    rpc: &mut SyncRpc<'_>,
) -> Result<Option<SessionArtifact>> {
    if !budget.metadata_should_attempt(&connection.fingerprint) {
        let err = anyhow::anyhow!(
            "Antigravity metadata budget exhausted or circuit breaker open for connection {}",
            connection.fingerprint
        );
        return Err(err);
    }

    let metadata_started = Instant::now();
    let response = match rpc.request(
        connection,
        "GetCascadeTrajectoryGeneratorMetadata",
        &serde_json::json!({ "cascadeId": summary.session_id }),
    ) {
        Ok(value) => {
            budget.record_metadata_success(&connection.fingerprint);
            value
        }
        Err(err) => {
            if err.is::<SessionNotFoundError>() {
                budget.record_metadata_success(&connection.fingerprint);
                eprintln!(
                    "Warning: Antigravity session {} not found; skipping this connection: {err:#}",
                    summary.session_id
                );
                return Ok(None);
            }
            budget.record_metadata_failure(&connection.fingerprint, metadata_started.elapsed());
            eprintln!(
                "Warning: failed to fetch Antigravity metadata for session {}: {err:#}",
                summary.session_id
            );
            return Err(err);
        }
    };

    let metadata = response
        .get("generatorMetadata")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let empty = || SessionArtifact {
        contents: String::new(),
        uses_file_mtime: false,
        can_reuse_rpc: true,
        last_modified_ms: summary.last_modified_ms,
        artifact_hash: None,
    };
    if metadata.is_empty() {
        return Ok(Some(empty()));
    }

    let mut enrichment_failed = false;
    let usage_timestamps = if session_metadata_needs_trajectory_timestamps(&metadata) {
        match fetch_usage_timestamps(summary, connection, budget, rpc) {
            Ok(timestamps) => timestamps,
            Err(err) => {
                enrichment_failed = true;
                let cached = cached_usage_timestamps(&summary.session_id);
                if !cached.is_empty() {
                    eprintln!(
                        "Warning: failed to enrich Antigravity timestamps for session {}: {err:#}; reusing timestamps from the cached session artifact",
                        summary.session_id
                    );
                } else if cached_artifact_has_timestamps(&summary.session_id) {
                    // Timestamped usage lines that carry neither a responseId
                    // nor a messageId: artifacts written before messageId was
                    // recorded, or usage with no identity at all. Nothing can
                    // be matched back, so say so instead of resetting quietly.
                    eprintln!(
                        "Warning: failed to enrich Antigravity timestamps for session {}: {err:#}; the cached session artifact has timestamps but none carry a responseId or messageId to reuse, so timestamps come from the current metadata only",
                        summary.session_id
                    );
                }
                cached
            }
        }
    } else {
        HashMap::new()
    };
    let (lines, uses_file_mtime) = normalize_session_metadata_with_timestamps(
        &summary.session_id,
        &metadata,
        &usage_timestamps,
    )?;
    if lines.is_empty() {
        return Ok(Some(empty()));
    }

    let contents = format!("{}\n", lines.join("\n"));
    let artifact_hash = Some(artifact_hash(&contents));

    Ok(Some(SessionArtifact {
        contents,
        uses_file_mtime,
        can_reuse_rpc: !enrichment_failed,
        last_modified_ms: summary.last_modified_ms,
        artifact_hash,
    }))
}

fn session_metadata_needs_trajectory_timestamps(metadata: &[Value]) -> bool {
    metadata.iter().any(|meta| {
        let chat_model = meta.get("chatModel").unwrap_or(meta);
        let chat_created_at = chat_model
            .get("chatStartMetadata")
            .and_then(|value| value.get("createdAt"))
            .and_then(parse_timestamp_value);

        chat_model
            .get("retryInfos")
            .and_then(Value::as_array)
            .map(|retry_infos| {
                retry_infos.iter().any(|retry| {
                    let usage = retry.get("usage").unwrap_or(retry);
                    let has_usage = to_safe_i64(usage.get("inputTokens")) > 0
                        || to_safe_i64(usage.get("outputTokens")) > 0
                        || to_safe_i64(usage.get("responseOutputTokens")) > 0
                        || to_safe_i64(usage.get("cacheReadTokens")) > 0
                        || to_safe_i64(usage.get("cacheWriteTokens")) > 0
                        || to_safe_i64(usage.get("thinkingOutputTokens")) > 0;
                    let has_timestamp = usage
                        .get("createdAt")
                        .or_else(|| usage.get("timestamp"))
                        .and_then(parse_timestamp_value)
                        .or(chat_created_at)
                        .is_some();
                    has_usage && !has_timestamp
                })
            })
            .unwrap_or(false)
    })
}

fn usage_timestamp_key(prefix: &str, value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(|value| format!("{prefix}:{value}"))
}

fn insert_usage_timestamp(timestamps: &mut HashMap<String, i64>, usage: &Value, timestamp: i64) {
    for key in [
        usage_timestamp_key("response", usage.get("responseId")),
        usage_timestamp_key("message", usage.get("messageId")),
    ]
    .into_iter()
    .flatten()
    {
        timestamps
            .entry(key)
            .and_modify(|current| *current = (*current).min(timestamp))
            .or_insert(timestamp);
    }
}

fn usage_timestamps_from_trajectory(response: &Value) -> HashMap<String, i64> {
    let mut timestamps = HashMap::new();
    let trajectory = response.get("trajectory").unwrap_or(response);
    let Some(steps) = trajectory.get("steps").and_then(Value::as_array) else {
        return timestamps;
    };

    for step in steps {
        let Some(metadata) = step.get("metadata") else {
            continue;
        };
        let Some(usage) = metadata.get("modelUsage") else {
            continue;
        };
        let timestamp = [
            "createdAt",
            "startedAt",
            "completedAt",
            "finishedGeneratingAt",
            "viewableAt",
        ]
        .iter()
        .find_map(|field| metadata.get(*field).and_then(parse_timestamp_value));
        if let Some(timestamp) = timestamp {
            insert_usage_timestamp(&mut timestamps, usage, timestamp);
        }
    }

    timestamps
}

fn timestamp_for_usage(usage: &Value, timestamps: &HashMap<String, i64>) -> Option<i64> {
    [
        usage_timestamp_key("response", usage.get("responseId")),
        usage_timestamp_key("message", usage.get("messageId")),
    ]
    .into_iter()
    .flatten()
    .find_map(|key| timestamps.get(&key).copied())
}

#[cfg(test)]
fn normalize_session_metadata(session_id: &str, metadata: &[Value]) -> Result<Vec<String>> {
    normalize_session_metadata_with_timestamps(session_id, metadata, &HashMap::new())
        .map(|(lines, _)| lines)
}

fn normalize_session_metadata_with_timestamps(
    session_id: &str,
    metadata: &[Value],
    usage_timestamps: &HashMap<String, i64>,
) -> Result<(Vec<String>, bool)> {
    let mut lines = Vec::new();
    let mut uses_file_mtime = false;

    for meta in metadata {
        let chat_model = meta.get("chatModel").unwrap_or(meta);
        let model_id = resolve_model_id(chat_model);
        let created_at = chat_model
            .get("chatStartMetadata")
            .and_then(|value| value.get("createdAt"))
            .and_then(parse_timestamp_value);

        lines.push(serde_json::to_string(&serde_json::json!({
            "type": "session_meta",
            "sessionId": session_id,
            "modelId": model_id,
            "timestamp": created_at,
            "version": 2,
        }))?);

        if let Some(retry_infos) = chat_model.get("retryInfos").and_then(Value::as_array) {
            for retry in retry_infos {
                let usage = retry.get("usage").unwrap_or(retry);
                let input = to_safe_i64(usage.get("inputTokens"));
                let cache_read = to_safe_i64(usage.get("cacheReadTokens"));
                let cache_write = to_safe_i64(usage.get("cacheWriteTokens"));
                let reasoning = to_safe_i64(usage.get("thinkingOutputTokens"));
                let output =
                    parse_safe_i64(usage.get("responseOutputTokens")).unwrap_or_else(|| {
                        to_safe_i64(usage.get("outputTokens"))
                            .saturating_sub(reasoning)
                            .max(0)
                    });
                let timestamp = usage
                    .get("createdAt")
                    .or_else(|| usage.get("timestamp"))
                    .and_then(parse_timestamp_value)
                    .or_else(|| timestamp_for_usage(usage, usage_timestamps))
                    .or(created_at);

                if input == 0
                    && output == 0
                    && cache_read == 0
                    && cache_write == 0
                    && reasoning == 0
                {
                    continue;
                }
                uses_file_mtime |= timestamp.is_none();

                // Both identities go into the artifact so that
                // `cached_usage_timestamps` can key a recovered timestamp the
                // same way trajectory enrichment did. Usage that metadata
                // identifies only by messageId is enriched through the
                // trajectory's `message:<id>` key; with only responseId on
                // disk, that timestamp could never be matched back.
                lines.push(serde_json::to_string(&serde_json::json!({
                    "type": "usage",
                    "sessionId": session_id,
                    "modelId": model_id,
                    "timestamp": timestamp,
                    "input": input,
                    "output": output,
                    "cacheRead": cache_read,
                    "cacheWrite": cache_write,
                    "reasoning": reasoning,
                    "responseId": usage.get("responseId").and_then(Value::as_str),
                    "messageId": usage.get("messageId").and_then(Value::as_str),
                    "v": 2,
                }))?);
            }
        }
    }

    Ok((lines, uses_file_mtime))
}

fn resolve_model_id(chat_model: &Value) -> String {
    chat_model
        .get("responseModel")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .or_else(|| {
            chat_model
                .get("model")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
        })
        .unwrap_or("unknown")
        .to_string()
}

/// A token counter clamped to zero, or `None` when the field is absent or
/// is not a number.
fn parse_safe_i64(value: Option<&Value>) -> Option<i64> {
    let inner = value?;
    inner
        .as_i64()
        .or_else(|| inner.as_u64().and_then(|number| i64::try_from(number).ok()))
        .or_else(|| inner.as_str().and_then(|text| text.parse::<i64>().ok()))
        .map(|number| number.max(0))
}

fn to_safe_i64(value: Option<&Value>) -> i64 {
    parse_safe_i64(value).unwrap_or(0)
}

fn stale_relative_paths(previous: &AntigravityManifest, next: &AntigravityManifest) -> Vec<String> {
    // Key both sides the way `delete_artifact_relative_path` resolves them.
    // `to_relative_artifact_path` renders with the native separator, so the
    // same artifact reads `sessions\<id>.jsonl` in a manifest written on
    // Windows and `sessions/<id>.jsonl` in one written on Unix. Comparing the
    // raw strings would retire the old spelling while deletion normalises it
    // back onto the file the new manifest still points at.
    let next_paths: std::collections::HashSet<String> = next
        .sessions
        .iter()
        .map(|session| normalize_artifact_path_separators(&session.artifact_path))
        .collect();

    previous
        .sessions
        .iter()
        .filter(|session| {
            !next_paths.contains(&normalize_artifact_path_separators(&session.artifact_path))
        })
        .map(|session| session.artifact_path.clone())
        .collect()
}

fn cleanup_stale_session_artifacts(
    previous: &AntigravityManifest,
    next: &AntigravityManifest,
) -> Result<()> {
    cleanup_stale_relative_paths(stale_relative_paths(previous, next), next)
}

fn cleanup_stale_session_artifacts_for_visited(
    previous: &AntigravityManifest,
    next: &AntigravityManifest,
    visited_session_ids: &std::collections::HashSet<String>,
) -> Result<()> {
    let next_paths: std::collections::HashSet<String> = next
        .sessions
        .iter()
        .map(|session| normalize_artifact_path_separators(&session.artifact_path))
        .collect();
    let stale: Vec<String> = previous
        .sessions
        .iter()
        .filter(|session| visited_session_ids.contains(&session.session_id))
        .filter(|session| {
            !next_paths.contains(&normalize_artifact_path_separators(&session.artifact_path))
        })
        .map(|session| session.artifact_path.clone())
        .collect();
    cleanup_stale_relative_paths(stale, next)
}

fn cleanup_stale_relative_paths(
    stale_paths: Vec<String>,
    next: &AntigravityManifest,
) -> Result<()> {
    // Second gate, on the resolved path rather than the text. Cleanup runs
    // after `save_antigravity_manifest`, so a deletion here is unrecoverable
    // and unannounced: the manifest already advertises the artifact. Any future
    // spelling that `stale_relative_paths` fails to equate but resolution does
    // stops here instead of destroying live data.
    let live: std::collections::HashSet<PathBuf> = next
        .sessions
        .iter()
        .filter_map(|session| resolve_cache_relative_artifact_path(&session.artifact_path).ok())
        .collect();

    for relative_path in stale_paths {
        let resolved = resolve_cache_relative_artifact_path(&relative_path)?;
        if live.contains(&resolved) {
            continue;
        }
        delete_artifact_relative_path(&relative_path)?;
    }

    Ok(())
}

fn parse_timestamp_value(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_u64().and_then(|number| i64::try_from(number).ok()))
        .or_else(|| {
            value.as_str().and_then(|text| {
                text.parse::<i64>().ok().or_else(|| {
                    chrono::DateTime::parse_from_rfc3339(text)
                        .ok()
                        .map(|datetime| datetime.timestamp_millis())
                })
            })
        })
        .filter(|timestamp| *timestamp > 0)
}

fn normalize_trajectory_summary(item: &Value, fingerprint: &str) -> Option<TrajectorySummary> {
    let session_id = first_string(&[
        item.get("cascadeId"),
        item.get("trajectoryId"),
        item.get("id"),
        item.get("sessionId"),
    ])?;

    Some(TrajectorySummary {
        session_id,
        last_modified_ms: parse_timestamp(&[
            item.get("lastModifiedTime"),
            item.get("lastModified"),
            item.get("updatedAt"),
            item.get("modifiedAt"),
        ]),
        step_count: first_i32(&[
            item.get("stepCount"),
            item.get("numSteps"),
            item.get("totalSteps"),
        ]),
        connection_fingerprint: fingerprint.to_string(),
        idle: item.get("status").and_then(Value::as_str) == Some("CASCADE_RUN_STATUS_IDLE"),
    })
}

fn is_better_summary(next: &TrajectorySummary, current: &TrajectorySummary) -> bool {
    let next_modified = next.last_modified_ms.unwrap_or_default();
    let current_modified = current.last_modified_ms.unwrap_or_default();
    if next_modified != current_modified {
        return next_modified > current_modified;
    }

    next.step_count.unwrap_or_default() > current.step_count.unwrap_or_default()
}

fn first_string(values: &[Option<&Value>]) -> Option<String> {
    values.iter().find_map(|value| {
        value
            .and_then(|inner| inner.as_str())
            .filter(|text| !text.trim().is_empty())
            .map(|text| text.to_string())
    })
}

fn first_i32(values: &[Option<&Value>]) -> Option<i32> {
    values.iter().find_map(|value| {
        value.and_then(|inner| {
            inner
                .as_i64()
                .and_then(|number| i32::try_from(number).ok())
                .or_else(|| inner.as_u64().and_then(|number| i32::try_from(number).ok()))
                .or_else(|| inner.as_str().and_then(|text| text.parse::<i32>().ok()))
        })
    })
}

fn parse_timestamp(values: &[Option<&Value>]) -> Option<i64> {
    values.iter().find_map(|value| {
        value.and_then(|inner| {
            inner
                .as_i64()
                .or_else(|| inner.as_u64().and_then(|number| i64::try_from(number).ok()))
                .or_else(|| {
                    inner
                        .as_str()
                        .and_then(|text| chrono::DateTime::parse_from_rfc3339(text).ok())
                        .map(|datetime| datetime.timestamp_millis())
                })
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serial_test::serial;
    use std::ffi::OsString;

    /// RAII guard that redirects every tokscale config-dir lookup into a
    /// caller-supplied directory and restores the previous environment on
    /// drop (including on panic). Setting `HOME` alone is not sufficient on
    /// Linux CI runners because `dirs::config_dir()` honors
    /// `$XDG_CONFIG_HOME` first; tokscale's own `paths::get_config_dir()`
    /// short-circuits on `TOKSCALE_CONFIG_DIR`, which is the canonical
    /// hermetic override for tests.
    struct TestEnvGuard {
        prev_home: Option<OsString>,
        prev_config_dir: Option<OsString>,
    }

    impl TestEnvGuard {
        fn redirect_to(path: &Path) -> Self {
            let prev_home = std::env::var_os("HOME");
            let prev_config_dir = std::env::var_os("TOKSCALE_CONFIG_DIR");
            std::env::set_var("HOME", path);
            std::env::set_var("TOKSCALE_CONFIG_DIR", path);
            Self {
                prev_home,
                prev_config_dir,
            }
        }
    }

    impl Drop for TestEnvGuard {
        fn drop(&mut self) {
            match self.prev_home.take() {
                Some(home) => std::env::set_var("HOME", home),
                None => std::env::remove_var("HOME"),
            }
            match self.prev_config_dir.take() {
                Some(dir) => std::env::set_var("TOKSCALE_CONFIG_DIR", dir),
                None => std::env::remove_var("TOKSCALE_CONFIG_DIR"),
            }
        }
    }

    /// Panic-safe environment variable guard that captures the prior value
    /// and restores it on drop.
    struct EnvVarGuard {
        key: &'static str,
        prev: Option<OsString>,
    }

    impl EnvVarGuard {
        fn set(key: &'static str, value: &str) -> Self {
            let prev = std::env::var_os(key);
            std::env::set_var(key, value);
            Self { key, prev }
        }

        fn remove(key: &'static str) -> Self {
            let prev = std::env::var_os(key);
            std::env::remove_var(key);
            Self { key, prev }
        }
    }

    impl Drop for EnvVarGuard {
        fn drop(&mut self) {
            match self.prev.take() {
                Some(val) => std::env::set_var(self.key, val),
                None => std::env::remove_var(self.key),
            }
        }
    }

    fn sample_manifest() -> AntigravityManifest {
        AntigravityManifest {
            version: ANTIGRAVITY_MANIFEST_VERSION,
            synced_at: Some("2026-03-24T00:00:00Z".to_string()),
            connections: vec![ManifestConnectionEntry {
                fingerprint: "pid:1:port:1234".to_string(),
                pid: 1,
                port: 1234,
            }],
            sessions: vec![ManifestSessionEntry {
                session_id: "session-1".to_string(),
                artifact_path: "sessions/session-1.jsonl".to_string(),
                last_modified_ms: Some(100),
                step_count: Some(2),
                connection_fingerprint: "pid:1:port:1234".to_string(),
                artifact_hash: Some("sha256:abc".to_string()),
                historical_rpc_reusable: false,
            }],
            ..Default::default()
        }
    }

    #[test]
    fn local_conversation_databases_count_only_db_files() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(
            local_conversation_databases_in(home.path(), false),
            LocalConversationDatabases::default()
        );

        let stable = home.path().join(".gemini/antigravity/conversations");
        let insiders = home
            .path()
            .join(".gemini/antigravity-insiders/conversations");
        let cli = home.path().join(".gemini/antigravity-cli/conversations");
        for dir in [&stable, &insiders, &cli] {
            fs::create_dir_all(dir).unwrap();
        }
        for name in ["a.db", "a.db-wal", "a.db-shm", "old.pb"] {
            fs::write(stable.join(name), b"x").unwrap();
        }
        fs::write(insiders.join("b.db"), b"x").unwrap();
        fs::write(insiders.join("c.db"), b"x").unwrap();
        fs::write(cli.join("d.db"), b"x").unwrap();

        let local = local_conversation_databases_in(home.path(), false);
        assert_eq!(local.total(), 4);
        // Dirs are reported in path-sorted order (`PathBuf` component order).
        assert_eq!(
            local.dirs,
            vec![
                LocalConversationDir {
                    path: stable,
                    count: 1,
                },
                LocalConversationDir {
                    path: cli,
                    count: 1
                },
                LocalConversationDir {
                    path: insiders,
                    count: 2,
                },
            ]
        );
    }

    #[test]
    #[serial]
    fn local_conversation_databases_respect_gemini_cli_home() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let env_gemini_home = temp.path().join("env-gemini");
        let _guard = EnvVarGuard::set(
            "GEMINI_CLI_HOME",
            env_gemini_home.to_str().expect("temp paths are utf-8"),
        );

        let default_db = home.join(".gemini/antigravity/conversations/default.db");
        let env_db = env_gemini_home.join("antigravity/conversations/env.db");
        let env_cli_db = env_gemini_home.join("antigravity-cli/conversations/cli.db");
        for db in [&default_db, &env_db, &env_cli_db] {
            fs::create_dir_all(db.parent().unwrap()).unwrap();
            fs::write(db, b"x").unwrap();
        }

        let with_env = local_conversation_databases_in(&home, true);
        assert_eq!(with_env.total(), 3);
        assert!(with_env
            .dirs
            .iter()
            .any(|dir| dir.path == default_db.parent().unwrap()));
        assert!(with_env
            .dirs
            .iter()
            .any(|dir| dir.path == env_db.parent().unwrap()));
        assert!(with_env
            .dirs
            .iter()
            .any(|dir| dir.path == env_cli_db.parent().unwrap()));

        let without_env = local_conversation_databases_in(&home, false);
        assert_eq!(without_env.total(), 1);
        assert_eq!(
            without_env.dirs[0].path,
            default_db.parent().unwrap(),
            "explicit-home scans must ignore GEMINI_CLI_HOME"
        );
    }

    #[test]
    #[serial]
    #[cfg(unix)]
    fn local_conversation_databases_dedupes_canonical_gemini_homes() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let default_gemini_home = home.join(".gemini");
        let db = default_gemini_home.join("antigravity/conversations/a.db");
        fs::create_dir_all(db.parent().unwrap()).unwrap();
        fs::write(db, b"x").unwrap();

        let env_alias = temp.path().join("env-gemini-alias");
        std::os::unix::fs::symlink(&default_gemini_home, &env_alias).unwrap();
        let _guard = EnvVarGuard::set(
            "GEMINI_CLI_HOME",
            env_alias.to_str().expect("temp paths are utf-8"),
        );

        let local = local_conversation_databases_in(&home, true);
        assert_eq!(local.total(), 1);
        assert_eq!(local.dirs.len(), 1);
    }

    #[test]
    fn status_json_includes_local_conversation_database_inventory() {
        let local_dir = LocalConversationDir {
            path: PathBuf::from("gemini-home")
                .join("antigravity")
                .join("conversations"),
            count: 2,
        };
        let local_path = local_dir.path.to_string_lossy().into_owned();
        let status = AntigravityStatus {
            cache_dir: "cache".to_string(),
            manifest_path: "cache/manifest.json".to_string(),
            cache_exists: true,
            sessions_dir_exists: true,
            manifest_exists: true,
            detected_connections: 0,
            local_conversation_databases: 2,
            local_conversation_dirs: vec![local_dir],
            cached_sessions: 0,
            last_synced_at: None,
        };

        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["localConversationDatabases"], serde_json::json!(2));
        assert_eq!(
            json["localConversationDirs"][0]["path"],
            serde_json::json!(local_path)
        );
        assert_eq!(
            json["localConversationDirs"][0]["count"],
            serde_json::json!(2)
        );
    }

    #[test]
    #[serial]
    fn local_conversation_databases_env_replaces_cli_root_like_the_scanner() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let env_home = temp.path().join("env-gemini");

        let default_stale_cli = home.join(".gemini/antigravity-cli/conversations/stale.db");
        let default_ext = home.join(".gemini/antigravity/conversations/ext.db");
        let default_insiders = home.join(".gemini/antigravity-insiders/conversations/ins.db");
        let env_ext = env_home.join("antigravity/conversations/env-ext.db");
        let env_insiders = env_home.join("antigravity-insiders/conversations/env-ins.db");
        let env_cli = env_home.join("antigravity-cli/conversations/env-cli.db");
        for db in [
            &default_stale_cli,
            &default_ext,
            &default_insiders,
            &env_ext,
            &env_insiders,
            &env_cli,
        ] {
            fs::create_dir_all(db.parent().unwrap()).unwrap();
            fs::write(db, b"x").unwrap();
        }
        let _guard = EnvVarGuard::set(
            "GEMINI_CLI_HOME",
            env_home.to_str().expect("temp paths are utf-8"),
        );

        let local = local_conversation_databases_in(&home, true);
        let paths: Vec<PathBuf> = local.dirs.iter().map(|dir| dir.path.clone()).collect();
        // `GEMINI_CLI_HOME` replaces the default home for the CLI client exactly
        // like `PathRoot::EnvVar` does in the scanner: the stale default
        // `antigravity-cli` root must not be reported as scanned.
        assert!(
            !paths.contains(&default_stale_cli.parent().unwrap().to_path_buf()),
            "stale default antigravity-cli root must not be reported: {paths:?}"
        );
        assert_eq!(paths.len(), 5, "unexpected roots: {paths:?}");
        for expected in [
            default_ext.parent().unwrap(),
            default_insiders.parent().unwrap(),
            env_ext.parent().unwrap(),
            env_insiders.parent().unwrap(),
            env_cli.parent().unwrap(),
        ] {
            assert!(
                paths.contains(&expected.to_path_buf()),
                "missing scanner root {expected:?} in {paths:?}"
            );
        }
        assert_eq!(local.total(), 5);
    }

    #[cfg(unix)]
    #[test]
    fn local_conversation_databases_counts_files_shared_across_roots_once() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let stable_db = home.join(".gemini/antigravity/conversations/shared.db");
        fs::create_dir_all(stable_db.parent().unwrap()).unwrap();
        fs::write(&stable_db, b"x").unwrap();
        let insiders_dir = home.join(".gemini/antigravity-insiders/conversations");
        fs::create_dir_all(&insiders_dir).unwrap();
        std::os::unix::fs::symlink(&stable_db, insiders_dir.join("alias.db")).unwrap();

        let local = local_conversation_databases_in(home, false);
        assert_eq!(
            local.total(),
            1,
            "shared file counted per root: {:?}",
            local.dirs
        );
        assert_eq!(local.dirs.len(), 1);
        assert_eq!(local.dirs[0].path, stable_db.parent().unwrap());
    }

    #[test]
    #[serial]
    fn local_conversation_databases_uses_scanner_t3_and_orca_roots() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let t3_home = tempfile::tempdir().unwrap();
        let t3_db = t3_home
            .path()
            .join("userdata/providers/antigravity/profile-a/antigravity-acp/conversations/t3.db");
        fs::create_dir_all(t3_db.parent().unwrap()).unwrap();
        fs::write(&t3_db, b"x").unwrap();
        let orca_db = home
            .join("Library/Application Support/orca/agy-sessions/agent-1/conversations/orca.db");
        fs::create_dir_all(orca_db.parent().unwrap()).unwrap();
        fs::write(&orca_db, b"x").unwrap();
        let _t3_guard = EnvVarGuard::set(
            "T3CODE_HOME",
            t3_home.path().to_str().expect("temp paths are utf-8"),
        );

        let local = local_conversation_databases_in(home, true);
        let paths: Vec<PathBuf> = local.dirs.iter().map(|dir| dir.path.clone()).collect();
        assert!(
            paths.contains(&t3_db.parent().unwrap().to_path_buf()),
            "T3CODE_HOME provider root missing from status roots: {paths:?}"
        );
        assert!(
            paths.contains(&orca_db.parent().unwrap().to_path_buf()),
            "Orca agy-sessions root missing from status roots: {paths:?}"
        );
        assert_eq!(local.total(), 2);
    }

    #[test]
    fn status_hint_explains_direct_scan_when_local_databases_exist_without_rpc() {
        let hint = antigravity_status_hint(3, 0, 0);
        assert!(hint.contains("scanned automatically"));
        assert!(!hint.contains("Run `tokscale antigravity sync`"));
    }

    #[test]
    fn status_hint_guides_startup_when_no_local_data_exists() {
        let hint = antigravity_status_hint(0, 0, 0);
        assert!(hint.contains("No local conversation databases or cached sessions"));
        assert!(hint.contains("start Antigravity"));
    }

    #[test]
    fn extract_flag_value_supports_space_and_equals() {
        assert_eq!(
            extract_flag_value("binary --csrf_token abcd-1234", "--csrf_token"),
            Some("abcd-1234".to_string())
        );
        assert_eq!(
            extract_flag_value(
                "binary --extension_server_port=4321",
                "--extension_server_port"
            ),
            Some("4321".to_string())
        );
    }

    #[test]
    fn extract_flag_value_reads_quoted_values() {
        let expected = Some(r"C:\Users\Jane Doe\.gemini".to_string());
        for argument in [
            r#"--gemini_dir "C:\Users\Jane Doe\.gemini""#,
            r#"--gemini_dir="C:\Users\Jane Doe\.gemini""#,
            r#""--gemini_dir=C:\Users\Jane Doe\.gemini""#,
            r"--gemini_dir 'C:\Users\Jane Doe\.gemini'",
            r"--gemini_dir='C:\Users\Jane Doe\.gemini'",
        ] {
            let command = format!(r#""C:\Program Files\ls.exe" {argument} --app_data_dir "a b""#);
            assert_eq!(extract_flag_value(&command, "--gemini_dir"), expected);
            let app = extract_flag_value(&command, "--app_data_dir");
            assert_eq!(app.as_deref(), Some("a b"), "{argument}");
        }
        for command in [
            "ls --gemini_dir",
            "ls --gemini_dir \"cut off",
            "ls --gemini_dir_uri=x",
            "ls --no--gemini_dir x",
        ] {
            assert_eq!(extract_flag_value(command, "--gemini_dir"), None);
        }
    }

    #[test]
    #[cfg(not(target_os = "windows"))]
    fn parse_port_from_line_reads_lsof_output() {
        assert_eq!(
            parse_port_from_line("proc 123 user 12u IPv4 0x0 0t0 TCP 127.0.0.1:41234 (LISTEN)"),
            Some(41234)
        );
    }

    #[test]
    fn windows_process_candidates_parse_powershell_json() {
        let output = r#"[
            {
                "ProcessId": 4242,
                "ParentProcessId": 100,
                "ExecutablePath": "C:\\Users\\me\\AppData\\Local\\Programs\\Antigravity\\language_server.exe",
                "CommandLine": "\"C:\\Users\\me\\AppData\\Local\\Programs\\Antigravity\\language_server.exe\" --app_data_dir antigravity --extension_server_port=49321 --csrf_token=abcdef0123456789abcdef0123456789"
            },
            {
                "ProcessId": 5000,
                "ParentProcessId": 100,
                "ExecutablePath": "C:\\Windows\\System32\\notepad.exe",
                "CommandLine": "notepad.exe --app_data_dir antigravity --extension_server_port=49322 --csrf_token=abcdef0123456789abcdef0123456789"
            }
        ]"#;

        let candidates = parse_windows_process_candidates(output, &HashMap::new()).unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].pid, 4242);
        assert_eq!(candidates[0].ppid, 100);
        assert_eq!(candidates[0].declared_port, Some(49321));
        assert_eq!(candidates[0].csrf_token, "abcdef0123456789abcdef0123456789");
    }

    #[test]
    fn windows_process_candidates_accept_single_json_object() {
        let output = r#"{
            "ProcessId": 4243,
            "ParentProcessId": 101,
            "ExecutablePath": null,
            "CommandLine": "\"C:\\Antigravity\\language_server.exe\" --extension_server_port 49323 --csrf_token abcdef0123456789abcdef0123456789"
        }"#;

        let candidates = parse_windows_process_candidates(output, &HashMap::new()).unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].pid, 4243);
        assert_eq!(candidates[0].declared_port, Some(49323));
    }

    #[test]
    fn windows_netstat_ports_filter_listeners_by_pid() {
        let output = r#"
  Proto  Local Address          Foreign Address        State           PID
  TCP    127.0.0.1:49321        0.0.0.0:0              LISTENING       4242
  TCP    [::1]:49322            [::]:0                 LISTENING       4242
  TCP    127.0.0.1:49323        0.0.0.0:0              ESTABLISHED     4242
  TCP    127.0.0.1:49324        0.0.0.0:0              LISTENING       5000
"#;

        assert_eq!(
            parse_windows_netstat_ports(output, 4242, false),
            vec![49321, 49322]
        );
    }

    #[test]
    fn windows_parse_port_from_address_ipv4() {
        assert_eq!(
            parse_port_from_windows_address("127.0.0.1:49321"),
            Some(49321)
        );
        assert_eq!(parse_port_from_windows_address("0.0.0.0:8080"), Some(8080));
    }

    #[test]
    fn windows_parse_port_from_address_ipv6() {
        assert_eq!(parse_port_from_windows_address("[::1]:49322"), Some(49322));
        assert_eq!(parse_port_from_windows_address("[::]:0"), Some(0));
    }

    #[test]
    fn windows_parse_port_from_address_invalid() {
        assert_eq!(parse_port_from_windows_address("no-colon"), None);
        assert_eq!(parse_port_from_windows_address("127.0.0.1:notaport"), None);
        assert_eq!(parse_port_from_windows_address(""), None);
    }

    #[test]
    fn windows_executable_path_looks_antigravity_matches_case_insensitively() {
        assert!(executable_path_looks_antigravity(
            r"C:\Users\me\AppData\Local\Programs\Antigravity\language_server.exe"
        ));
        assert!(executable_path_looks_antigravity(
            r"C:\ANTIGRAVITY\LANGUAGE_SERVER.EXE"
        ));
        assert!(executable_path_looks_antigravity(
            r"D:\tools\antigravity\app.exe"
        ));
        assert!(executable_path_looks_antigravity(
            r"C:\path\to\language_server.exe"
        ));
    }

    #[test]
    fn windows_executable_path_rejects_unrelated_programs() {
        assert!(!executable_path_looks_antigravity(
            r"C:\Windows\System32\notepad.exe"
        ));
        assert!(!executable_path_looks_antigravity(
            r"C:\Program Files\SomeApp\app.exe"
        ));
        assert!(!executable_path_looks_antigravity(""));
    }

    #[test]
    fn windows_command_line_executable_extracts_quoted_path() {
        assert!(command_line_executable_looks_antigravity(
            r#""C:\Antigravity\language_server.exe" --port=1234"#
        ));
        assert!(!command_line_executable_looks_antigravity(
            r#""C:\Windows\System32\notepad.exe" somefile.txt"#
        ));
    }

    #[test]
    fn windows_command_line_executable_extracts_unquoted_path() {
        assert!(command_line_executable_looks_antigravity(
            r"C:\Antigravity\language_server.exe --flag"
        ));
        assert!(!command_line_executable_looks_antigravity(
            r"notepad.exe file.txt"
        ));
    }

    #[test]
    fn windows_candidate_executable_ok_prefers_path_when_available() {
        assert!(windows_candidate_executable_ok(
            Some(r"C:\Programs\Antigravity\language_server.exe"),
            r#"notepad.exe --csrf_token=abc"#
        ));
        assert!(!windows_candidate_executable_ok(
            Some(r"C:\Windows\notepad.exe"),
            r#""C:\Antigravity\language_server.exe" --flag"#
        ));
    }

    #[test]
    fn windows_candidate_executable_ok_falls_back_to_command_line() {
        assert!(windows_candidate_executable_ok(
            None,
            r#""C:\Antigravity\language_server.exe" --csrf_token=abc"#
        ));
        assert!(windows_candidate_executable_ok(
            Some(""),
            r#""C:\path\language_server.exe" --flag"#
        ));
        assert!(windows_candidate_executable_ok(
            Some("   "),
            r#"C:\antigravity\app.exe"#
        ));
        assert!(!windows_candidate_executable_ok(
            None,
            r"notepad.exe file.txt"
        ));
    }

    /// Spawns a `sleep` process carrying the given variables so
    /// `process_env_csrf_token` has a real `/proc/<pid>/environ` to read.
    /// The inherited harness environment is cleared first, so a developer
    /// shell or CI runner that exports the Antigravity CSRF variables cannot
    /// leak a real token into fixtures that assert on absence: the child
    /// environment is exactly the fixture's pairs.
    #[cfg(target_os = "linux")]
    fn spawn_csrf_sleeper(envs: &[(&str, &str)]) -> KillOnDrop {
        use std::process::Command;
        let mut cmd = Command::new("sleep");
        cmd.arg("30");
        cmd.env_clear();
        for (name, value) in envs {
            cmd.env(name, value);
        }
        KillOnDrop(cmd.spawn().expect("spawn sleeper"))
    }

    /// /proc/<pid>/environ can read back empty until the child's exec
    /// settles after posix_spawn, so poll until a marker variable is
    /// visible instead of asserting on the first instant.
    #[cfg(target_os = "linux")]
    fn wait_for_sleeper_environ(guard: &KillOnDrop) -> bool {
        let needle = b"TOKSCALE_TEST_ENV_SETTLED=1";
        for _ in 0..50 {
            if let Ok(environ) = std::fs::read(format!("/proc/{}/environ", guard.0.id())) {
                if environ
                    .split(|byte| *byte == 0)
                    .any(|entry| entry == needle)
                {
                    return true;
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        false
    }

    /// Regression: the fixture sleeper must run with exactly the environment
    /// the fixture specifies. `Command` otherwise inherits the whole harness
    /// environment, and a shell or CI runner that exports the Antigravity
    /// CSRF variables would hand a real token to fixtures that assert on
    /// absence. Exact equality (not mere absence of the two names) fails on
    /// every machine if the environment clearing is removed.
    #[cfg(target_os = "linux")]
    #[test]
    fn spawn_csrf_sleeper_environment_is_exactly_the_fixture() {
        let guard = spawn_csrf_sleeper(&[("TOKSCALE_TEST_ENV_SETTLED", "1")]);
        assert!(wait_for_sleeper_environ(&guard));
        assert_eq!(process_env_csrf_token(guard.0.id()), None);
        let environ = std::fs::read(format!("/proc/{}/environ", guard.0.id())).unwrap();
        let mut entries: Vec<Vec<u8>> = environ
            .split(|byte| *byte == 0)
            .filter(|entry| !entry.is_empty())
            .map(|entry| entry.to_vec())
            .collect();
        entries.sort();
        assert_eq!(
            entries,
            vec![b"TOKSCALE_TEST_ENV_SETTLED=1".to_vec()],
            "fixture sleeper inherited environment entries"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn process_env_csrf_token_reads_server_token_from_environment() {
        let guard = spawn_csrf_sleeper(&[
            ("TOKSCALE_TEST_ENV_SETTLED", "1"),
            (
                "ANTIGRAVITY_SERVER_CSRF_TOKEN",
                "48bae936-eab4-4b1d-afdb-3d20ca8ec785",
            ),
        ]);
        assert!(wait_for_sleeper_environ(&guard));
        assert_eq!(
            process_env_csrf_token(guard.0.id()).as_deref(),
            Some("48bae936-eab4-4b1d-afdb-3d20ca8ec785")
        );
        let candidate = process_candidate(
            guard.0.id(),
            1,
            "language_server --app_data_dir antigravity-ide --read_host_bridge_token_from_stdin",
            &HashMap::new(),
        )
        .expect("IDE hub must be discovered without a desktop descriptor");
        assert_eq!(candidate.csrf_token, "48bae936-eab4-4b1d-afdb-3d20ca8ec785");
        assert_eq!(candidate.daemon_port, None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn process_env_csrf_token_falls_back_to_agent_token() {
        let guard = spawn_csrf_sleeper(&[
            ("TOKSCALE_TEST_ENV_SETTLED", "1"),
            ("ANTIGRAVITY_CSRF_TOKEN", "0f1e2d3c4b5a69788796a5b4c3d2e1f0"),
        ]);
        assert!(wait_for_sleeper_environ(&guard));
        assert_eq!(
            process_env_csrf_token(guard.0.id()).as_deref(),
            Some("0f1e2d3c4b5a69788796a5b4c3d2e1f0")
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn process_env_csrf_token_prefers_server_token_over_agent_token() {
        let guard = spawn_csrf_sleeper(&[
            ("TOKSCALE_TEST_ENV_SETTLED", "1"),
            (
                "ANTIGRAVITY_SERVER_CSRF_TOKEN",
                "48bae936-eab4-4b1d-afdb-3d20ca8ec785",
            ),
            ("ANTIGRAVITY_CSRF_TOKEN", "0f1e2d3c4b5a69788796a5b4c3d2e1f0"),
        ]);
        assert!(wait_for_sleeper_environ(&guard));
        assert_eq!(
            process_env_csrf_token(guard.0.id()).as_deref(),
            Some("48bae936-eab4-4b1d-afdb-3d20ca8ec785")
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn process_env_csrf_token_rejects_short_and_non_hex_values() {
        let guard = spawn_csrf_sleeper(&[
            ("TOKSCALE_TEST_ENV_SETTLED", "1"),
            ("ANTIGRAVITY_SERVER_CSRF_TOKEN", "too-short"),
            (
                "ANTIGRAVITY_CSRF_TOKEN",
                "zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz",
            ),
        ]);
        assert!(wait_for_sleeper_environ(&guard));
        assert_eq!(process_env_csrf_token(guard.0.id()), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn process_env_csrf_token_skips_invalid_server_token_for_valid_agent_token() {
        let guard = spawn_csrf_sleeper(&[
            ("TOKSCALE_TEST_ENV_SETTLED", "1"),
            ("ANTIGRAVITY_SERVER_CSRF_TOKEN", "too-short"),
            ("ANTIGRAVITY_CSRF_TOKEN", "0f1e2d3c4b5a69788796a5b4c3d2e1f0"),
        ]);
        assert!(wait_for_sleeper_environ(&guard));
        assert_eq!(
            process_env_csrf_token(guard.0.id()).as_deref(),
            Some("0f1e2d3c4b5a69788796a5b4c3d2e1f0")
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn process_env_csrf_token_ignores_unrelated_variables() {
        let guard = spawn_csrf_sleeper(&[
            ("TOKSCALE_TEST_ENV_SETTLED", "1"),
            ("OTHER_TOKEN", "48bae936-eab4-4b1d-afdb-3d20ca8ec785"),
        ]);
        assert!(wait_for_sleeper_environ(&guard));
        assert_eq!(process_env_csrf_token(guard.0.id()), None);
    }

    #[cfg(target_os = "linux")]
    struct KillOnDrop(std::process::Child);

    #[cfg(target_os = "linux")]
    impl Drop for KillOnDrop {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    #[test]
    fn is_antigravity_process_matches_language_server_variants() {
        assert!(is_antigravity_process(
            "language_server.exe --app_data_dir antigravity --port=1234"
        ));
        assert!(is_antigravity_process(
            "/Applications/Antigravity.app/Contents/MacOS/language_server --flag"
        ));
        assert!(is_antigravity_process(
            r"C:\Users\me\AppData\Local\Antigravity\language_server.exe --flag"
        ));
    }

    #[test]
    fn is_antigravity_process_matches_directory_patterns() {
        assert!(is_antigravity_process(
            "/home/user/.config/antigravity/server"
        ));
        assert!(is_antigravity_process(
            r"C:\Programs\antigravity\server.exe"
        ));
    }

    #[test]
    fn is_antigravity_process_rejects_unrelated_commands() {
        assert!(!is_antigravity_process("notepad.exe somefile.txt"));
        assert!(!is_antigravity_process("language_server --other_app"));
        assert!(!is_antigravity_process("some_other_gravity_app"));
        assert!(!is_antigravity_process(""));
    }

    #[test]
    fn normalize_trajectory_summary_prefers_expected_fields() {
        let value = serde_json::json!({
            "cascadeId": "session-123",
            "lastModifiedTime": "2026-03-24T10:00:00Z",
            "stepCount": 9
        });

        let summary = normalize_trajectory_summary(&value, "pid:1:port:1000").unwrap();
        assert_eq!(summary.session_id, "session-123");
        assert_eq!(summary.step_count, Some(9));
        assert_eq!(summary.connection_fingerprint, "pid:1:port:1000");
        assert!(summary.last_modified_ms.is_some());
    }

    #[test]
    fn session_artifact_file_stem_avoids_collisions_for_sanitized_ids() {
        let left = session_artifact_file_stem("session/one");
        let right = session_artifact_file_stem("session:one");

        assert_ne!(left, right);
        assert!(left.starts_with("session-one-"));
        assert!(right.starts_with("session-one-"));
    }

    #[test]
    fn parse_chunk_size_line_supports_extensions() {
        assert_eq!(parse_chunk_size_line("1a;foo=bar\r\n").unwrap(), 26);
    }

    #[test]
    fn parse_chunk_size_line_rejects_invalid_sizes() {
        let err = parse_chunk_size_line("bogus\r\n").unwrap_err();
        assert!(err.to_string().contains("Invalid chunk size line"));
    }

    #[test]
    fn merge_summary_prefers_better_entries() {
        let mut merged = HashMap::new();
        merge_summary(
            &mut merged,
            TrajectorySummary {
                session_id: "session-1".to_string(),
                last_modified_ms: Some(10),
                step_count: Some(1),
                idle: false,
                connection_fingerprint: "pid:1:port:1111".to_string(),
            },
        );
        merge_summary(
            &mut merged,
            TrajectorySummary {
                session_id: "session-1".to_string(),
                last_modified_ms: Some(20),
                step_count: Some(3),
                idle: false,
                connection_fingerprint: "pid:2:port:2222".to_string(),
            },
        );

        let summary = merged.get("session-1").unwrap();
        assert_eq!(summary.last_modified_ms, Some(20));
        assert_eq!(summary.step_count, Some(3));
        assert_eq!(summary.connection_fingerprint, "pid:2:port:2222");
    }

    #[test]
    #[cfg(not(target_os = "windows"))]
    fn run_port_query_treats_missing_lsof_as_empty() {
        let ports = run_port_query(
            "__tokscale_missing_lsof__",
            "lsof",
            &["-Pan", "-p", "1", "-i"],
            None,
        )
        .unwrap();

        assert!(ports.is_empty());
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn desktop_listener_discovery_accepts_only_the_ipv4_loopback_endpoint() {
        assert_eq!(
            parse_ipv4_loopback_lsof_ports(
                "p123\nn[::1]:4242\nn192.0.2.1:4242\nn127.0.0.1:4300->127.0.0.1:4242\nn127.0.0.1:4321"
            ),
            vec![4321]
        );
    }

    #[test]
    fn desktop_descriptor_matches_hyphenated_windows_language_server() {
        let token = "ea1dbb2a-65a8-4766-a155-8e70f032f4ac";
        let hubs = HashMap::from([(
            123,
            DesktopHub {
                pid: 123,
                http_port: 4321,
                csrf_token: token.into(),
            },
        )]);
        let processes = serde_json::json!({
            "ProcessId": 123,
            "ParentProcessId": 1,
            "ExecutablePath": r"C:\Program Files\Antigravity\language-server.exe",
            "CommandLine": r#""C:\Program Files\Antigravity\language-server.exe" --app_data_dir antigravity --read_host_bridge_token_from_stdin"#
        });
        let candidates = parse_windows_process_candidates(&processes.to_string(), &hubs).unwrap();
        assert_eq!(candidates.len(), 1);
        let listeners = parse_windows_netstat_ports(
            "TCP [::1]:4242 [::]:0 LISTENING 123\nTCP 127.0.0.1:4321 0.0.0.0:0 LISTENING 123",
            123,
            true,
        );
        assert_eq!(listeners, vec![4321]);
        assert_eq!(candidate_probe_ports(&candidates[0], listeners), vec![4321]);
    }

    #[test]
    fn plain_rpc_reads_the_final_response_after_early_hints() {
        let response = b"HTTP/1.1 103 Early Hints\r\nConnection: close\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}";
        let message = read_plain_rpc_message(&mut &response[..], 1024, true).unwrap();
        assert!(message.reusable);
        assert_eq!(
            message.into_value("Heartbeat").unwrap(),
            serde_json::json!({})
        );
    }

    #[test]
    fn truncated_chunk_size_is_a_retryable_disconnect() {
        for mut bytes in [b"2\r\n{}\r\n".as_slice(), b"2\r\n{}\r\n0".as_slice()] {
            let error = read_chunked_body_with_cap(&mut bytes, 1024, true).unwrap_err();
            assert!(rpc_socket_disconnected(&error), "{error:#}");
        }
        let error = read_chunked_body_with_cap(&mut &b"zz\r\n"[..], 1024, true).unwrap_err();
        assert!(!rpc_socket_disconnected(&error));
    }

    #[test]
    fn legacy_discovery_excludes_descriptor_credentials() {
        let pid = std::process::id();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let connections = connections_from_candidates(
            vec![ProcessCandidate {
                pid,
                ppid: 0,
                declared_port: None,
                daemon_port: Some(port),
                csrf_token: "fixture-token".into(),
                data_dir: None,
            }],
            false,
            None,
        )
        .unwrap();

        assert!(connections.is_empty());
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }

    #[cfg(unix)]
    #[test]
    fn desktop_ownership_query_obeys_the_request_deadline() {
        let started = Instant::now();
        let error = command_output_before(
            "/bin/sleep",
            &["10"],
            started + Duration::from_millis(500),
            "Antigravity RPC socket ownership check timed out",
        )
        .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("socket ownership check timed out"),
            "{error:#}"
        );
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn cached_rpc_retries_a_pending_reset_but_not_an_unrelated_einval() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let mut socket = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (peer, _) = listener.accept().unwrap();
        let invalid = std::io::Error::from_raw_os_error(libc::EINVAL);
        assert!(!retry_cached_rpc(&socket, &invalid.into()));

        // Close with unread data to send a reset. Wait for the kernel to
        // detach the peer without reading and consuming the pending SO_ERROR.
        let timeout = Duration::from_secs(5);
        peer.set_read_timeout(Some(timeout)).unwrap();
        socket.write_all(b"x").unwrap();
        assert_eq!(peer.peek(&mut [0]).unwrap(), 1);
        drop(peer);
        let deadline = Instant::now() + timeout;
        while socket.peer_addr().is_ok() {
            assert!(Instant::now() < deadline, "peer did not reset the socket");
            std::thread::yield_now();
        }

        let mut reader = BufReader::new(socket);
        let err =
            exchange_desktop_rpc(&mut reader, "request", Instant::now() + timeout, 1024, true)
                .err()
                .expect("closed socket should fail the exchange");
        assert!(retry_cached_rpc(reader.get_ref(), &err), "{err:#}");
    }

    #[test]
    fn desktop_sync_reuses_the_verified_socket_and_reconnects_after_close() {
        use std::net::TcpListener;

        let pid = std::process::id().to_string();
        let (program, args) = peer_ownership_query(&pid);
        if run_command_output(program, &args, None).is_err_and(|error| is_command_not_found(&error))
        {
            return;
        }
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let read_request = |peer: &mut BufReader<TcpStream>| {
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n{}") {
                    let mut byte = [0_u8; 1];
                    peer.read_exact(&mut byte).unwrap();
                    request.push(byte[0]);
                }
                assert!(String::from_utf8(request)
                    .unwrap()
                    .contains("X-Codeium-Csrf-Token: fixture-token\r\n"));
            };
            let mut first = BufReader::new(listener.accept().unwrap().0);
            first
                .get_ref()
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            read_request(&mut first);
            first
                .get_mut()
                .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{\"n\":1}\r\n0\r\nX-Trailer: done\r\n\r\n")
                .unwrap();
            read_request(&mut first);
            first
                .get_mut()
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 7\r\n\r\n{\"n\":2}")
                .unwrap();
            drop(first); // An idle peer may close without advertising it.

            let mut second = BufReader::new(listener.accept().unwrap().0);
            second
                .get_ref()
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            read_request(&mut second);
            second
                .get_mut()
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\n{\"n\":3}",
                )
                .unwrap();
        });
        let connection = AntigravityConnection {
            pid: std::process::id(),
            port,
            verify_peer: true,
            csrf_token: "fixture-token".into(),
            fingerprint: "fixture".into(),
            data_dir: None,
        };
        let mut rpc = SyncRpc::default();
        for n in 1..=3 {
            assert_eq!(
                rpc.request(
                    &connection,
                    "GetAllCascadeTrajectories",
                    &serde_json::json!({})
                )
                .unwrap(),
                serde_json::json!({ "n": n })
            );
        }
        assert!(rpc.desktop_sockets.is_empty());
        server.join().unwrap();
    }

    #[test]
    fn desktop_rpc_sends_no_bytes_to_an_unowned_connection() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let received = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(10)))
                .unwrap();
            stream.read(&mut [0_u8; 1]).unwrap()
        });
        let connection = AntigravityConnection {
            pid: i32::MAX as u32,
            port,
            verify_peer: true,
            csrf_token: "fixture-token".into(),
            fingerprint: "fixture".into(),
            data_dir: None,
        };
        assert!(rpc_request_plain_http(
            &connection,
            "Heartbeat",
            &serde_json::json!({}),
            Duration::from_secs(5),
            MAX_IDENTITY_PROBE_BYTES,
        )
        .is_err());
        assert_eq!(received.join().unwrap(), 0);
    }

    #[test]
    fn desktop_hub_requires_a_matching_process_and_listener() {
        let dir = tempfile::tempdir().unwrap();
        let token = "ea1dbb2a-65a8-4766-a155-8e70f032f4ac";
        fs::write(
            dir.path().join("hub_4242.json"),
            serde_json::json!({"pid": 123, "httpPort": 4242, "csrfToken": token}).to_string(),
        )
        .unwrap();
        fs::write(
            dir.path().join("hub_4243.json"),
            serde_json::json!({"pid": 456, "httpPort": 4244, "csrfToken": token}).to_string(),
        )
        .unwrap();
        let hubs = read_desktop_hubs(dir.path());
        let command = "/Applications/Antigravity.app/Contents/Resources/bin/language_server --app_data_dir antigravity --read_host_bridge_token_from_stdin";
        let candidate = process_candidate(123, 1, command, &hubs).unwrap();
        assert_eq!(candidate.csrf_token, token);
        assert_eq!(
            candidate_probe_ports(&candidate, vec![4242, 9000]),
            vec![4242]
        );
        assert!(candidate_probe_ports(&candidate, vec![9000]).is_empty());
        assert!(process_candidate(456, 1, command, &hubs).is_none());
        assert!(process_candidate(456, 1, command, &HashMap::new()).is_none());
        let extension = command.replace(
            "--app_data_dir antigravity",
            "--app_data_dir antigravity-ide",
        );
        assert!(process_candidate(123, 1, &extension, &hubs).is_none());
    }

    #[test]
    fn candidate_probe_ports_falls_back_to_declared_port() {
        let candidate = ProcessCandidate {
            pid: 1,
            ppid: 0,
            declared_port: Some(4242),
            daemon_port: None,
            csrf_token: "token".to_string(),
            data_dir: None,
        };

        assert_eq!(candidate_probe_ports(&candidate, Vec::new()), vec![4242]);
        assert_eq!(candidate_probe_ports(&candidate, vec![4242]), vec![4242]);
        assert_eq!(
            candidate_probe_ports(&candidate, vec![5555]),
            vec![4242, 5555]
        );
    }

    #[test]
    fn antigravity_process_detection_accepts_antigravity_ide_language_server() {
        assert!(is_antigravity_process(
            "/opt/antigravity-ide/resources/app/extensions/antigravity/bin/language_server_linux_x64 --csrf_token abc --app_data_dir antigravity-ide"
        ));
    }

    #[test]
    fn normalize_session_metadata_emits_meta_and_usage_rows() {
        let metadata = vec![serde_json::json!({
            "chatModel": {
                "responseModel": "claude-sonnet-4.6",
                "chatStartMetadata": { "createdAt": "2026-03-24T10:00:00Z" },
                "retryInfos": [{
                    "usage": {
                        "inputTokens": 10,
                        "outputTokens": 5,
                        "cacheReadTokens": 2,
                        "thinkingOutputTokens": 1,
                        "responseId": "resp-1"
                    }
                }]
            }
        })];

        let lines = normalize_session_metadata("session-1", &metadata).unwrap();
        assert_eq!(lines.len(), 2);
        assert!(lines
            .iter()
            .any(|line| line.contains("\"type\":\"session_meta\"")));
        assert!(lines.iter().any(|line| line.contains("\"type\":\"usage\"")));
        let usage: Value = serde_json::from_str(&lines[1]).unwrap();
        // When responseOutputTokens is omitted, output falls back to outputTokens - thinkingOutputTokens.
        assert_eq!(usage.get("output").and_then(Value::as_i64), Some(4));
        assert_eq!(usage.get("reasoning").and_then(Value::as_i64), Some(1));
        assert_eq!(usage.get("cacheWrite").and_then(Value::as_i64), Some(0));
    }

    #[test]
    fn normalize_session_metadata_reads_response_output_and_cache_write_tokens() {
        let metadata = vec![serde_json::json!({
            "chatModel": {
                "responseModel": "claude-sonnet-4.6",
                "chatStartMetadata": { "createdAt": "2026-03-24T10:00:00Z" },
                "retryInfos": [{
                    "usage": {
                        "inputTokens": 100,
                        "outputTokens": 340,
                        "responseOutputTokens": 300,
                        "thinkingOutputTokens": 40,
                        "cacheReadTokens": 16000,
                        "cacheWriteTokens": 125,
                        "responseId": "resp-explicit"
                    }
                }]
            }
        })];

        let lines = normalize_session_metadata("session-1", &metadata).unwrap();
        let usage: Value = serde_json::from_str(&lines[1]).unwrap();
        assert_eq!(usage.get("input").and_then(Value::as_i64), Some(100));
        assert_eq!(usage.get("output").and_then(Value::as_i64), Some(300));
        assert_eq!(usage.get("reasoning").and_then(Value::as_i64), Some(40));
        assert_eq!(usage.get("cacheRead").and_then(Value::as_i64), Some(16000));
        assert_eq!(usage.get("cacheWrite").and_then(Value::as_i64), Some(125));
    }

    #[test]
    fn normalize_session_metadata_falls_back_when_response_output_is_not_a_number() {
        for response_output in [
            serde_json::Value::Null,
            serde_json::json!({}),
            serde_json::json!("n/a"),
            serde_json::json!([300]),
        ] {
            let metadata = vec![serde_json::json!({
                "chatModel": {
                    "responseModel": "claude-sonnet-4.6",
                    "chatStartMetadata": { "createdAt": "2026-03-24T10:00:00Z" },
                    "retryInfos": [{
                        "usage": {
                            "inputTokens": 100,
                            "outputTokens": 340,
                            "responseOutputTokens": response_output.clone(),
                            "thinkingOutputTokens": 40,
                            "responseId": "resp-no-response-output"
                        }
                    }]
                }
            })];

            let lines = normalize_session_metadata("session-1", &metadata).unwrap();
            let usage: Value = serde_json::from_str(&lines[1]).unwrap();
            assert_eq!(usage.get("input").and_then(Value::as_i64), Some(100));
            assert_eq!(
                usage.get("output").and_then(Value::as_i64),
                Some(300),
                "responseOutputTokens: {response_output}"
            );
            assert_eq!(usage.get("reasoning").and_then(Value::as_i64), Some(40));
        }
    }

    #[test]
    fn normalize_session_metadata_reads_string_response_output_tokens() {
        // int64 fields arrive as JSON strings from protobuf-backed RPCs.
        let metadata = vec![serde_json::json!({
            "chatModel": {
                "responseModel": "claude-sonnet-4.6",
                "chatStartMetadata": { "createdAt": "2026-03-24T10:00:00Z" },
                "retryInfos": [{
                    "usage": {
                        "inputTokens": "100",
                        "outputTokens": "340",
                        "responseOutputTokens": "0",
                        "thinkingOutputTokens": "40",
                        "responseId": "resp-string-out"
                    }
                }]
            }
        })];

        let lines = normalize_session_metadata("session-1", &metadata).unwrap();
        let usage: Value = serde_json::from_str(&lines[1]).unwrap();
        assert_eq!(usage.get("output").and_then(Value::as_i64), Some(0));
        assert_eq!(usage.get("reasoning").and_then(Value::as_i64), Some(40));
    }

    #[test]
    fn normalize_session_metadata_accepts_numeric_retry_timestamps() {
        let metadata = vec![serde_json::json!({
            "chatModel": {
                "responseModel": "claude-sonnet-4.6",
                "retryInfos": [{
                    "usage": {
                        "inputTokens": 10,
                        "outputTokens": 5,
                        "cacheReadTokens": 2,
                        "thinkingOutputTokens": 1,
                        "timestamp": 1_711_447_200_000_i64,
                        "responseId": "resp-1"
                    }
                }]
            }
        })];

        let lines = normalize_session_metadata("session-1", &metadata).unwrap();
        let usage: Value = serde_json::from_str(&lines[1]).unwrap();
        assert_eq!(
            usage.get("timestamp").and_then(Value::as_i64),
            Some(1_711_447_200_000)
        );
    }

    #[test]
    fn standalone_usage_uses_matching_trajectory_step_timestamp() {
        let metadata = vec![
            serde_json::json!({
                "chatModel": {
                    "responseModel": "gemini-3.7-flash",
                    "retryInfos": [{
                        "usage": {
                            "inputTokens": 10,
                            "outputTokens": 5,
                            "thinkingOutputTokens": 1,
                            "responseId": "response-1",
                            "messageId": "message-1"
                        }
                    }]
                }
            }),
            serde_json::json!({
                "chatModel": {
                    "responseModel": "gemini-3.7-flash",
                    "retryInfos": [{
                        "usage": {
                            "inputTokens": 20,
                            "outputTokens": 7,
                            "thinkingOutputTokens": 2,
                            "responseId": "response-2",
                            "messageId": "message-2"
                        }
                    }]
                }
            }),
        ];
        let trajectory = serde_json::json!({
            "trajectory": {
                "steps": [
                    {
                        "metadata": {
                            "createdAt": "2026-08-19T06:34:26.163405500Z",
                            "modelUsage": {
                                "responseId": "response-1",
                                "messageId": "message-1"
                            }
                        }
                    },
                    {
                        "metadata": {
                            "createdAt": "2026-08-19T07:16:35.787801300Z",
                            "modelUsage": {
                                "responseId": "response-2",
                                "messageId": "message-2"
                            }
                        }
                    }
                ]
            }
        });

        let timestamps = usage_timestamps_from_trajectory(&trajectory);
        let (lines, _) =
            normalize_session_metadata_with_timestamps("session-1", &metadata, &timestamps)
                .unwrap();
        let usages: Vec<Value> = lines
            .iter()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|value| value.get("type").and_then(Value::as_str) == Some("usage"))
            .collect();

        assert_eq!(usages.len(), 2);
        assert_eq!(
            usages[0].get("timestamp").and_then(Value::as_i64),
            parse_timestamp_value(&serde_json::json!("2026-08-19T06:34:26.163405500Z"))
        );
        assert_eq!(
            usages[1].get("timestamp").and_then(Value::as_i64),
            parse_timestamp_value(&serde_json::json!("2026-08-19T07:16:35.787801300Z"))
        );
    }

    #[test]
    fn standalone_usage_falls_back_to_matching_message_id() {
        let metadata = vec![serde_json::json!({
            "chatModel": {
                "responseModel": "gemini-3.7-flash",
                "retryInfos": [{
                    "usage": {
                        "inputTokens": 10,
                        "outputTokens": 5,
                        "messageId": "message-1"
                    }
                }]
            }
        })];
        let trajectory = serde_json::json!({
            "trajectory": {
                "steps": [{
                    "metadata": {
                        "createdAt": "2026-08-19T06:34:26.163405500Z",
                        "modelUsage": {
                            "responseId": "response-1",
                            "messageId": "message-1"
                        }
                    }
                }]
            }
        });

        let timestamps = usage_timestamps_from_trajectory(&trajectory);
        let (lines, _) =
            normalize_session_metadata_with_timestamps("session-1", &metadata, &timestamps)
                .unwrap();
        let usage: Value = serde_json::from_str(&lines[1]).unwrap();

        assert_eq!(
            usage.get("timestamp").and_then(Value::as_i64),
            parse_timestamp_value(&serde_json::json!("2026-08-19T06:34:26.163405500Z"))
        );
        // The identity that matched has to reach the artifact, or a later
        // sync that fails enrichment cannot key this timestamp back.
        assert_eq!(usage["messageId"], "message-1");
        assert_eq!(usage["responseId"], Value::Null);
    }

    #[test]
    fn direct_usage_timestamp_precedes_matching_trajectory_timestamp() {
        let metadata = vec![serde_json::json!({
            "chatModel": {
                "responseModel": "gemini-3.7-flash",
                "retryInfos": [{
                    "usage": {
                        "inputTokens": 10,
                        "outputTokens": 5,
                        "createdAt": "2026-08-19T06:30:00Z",
                        "responseId": "response-1"
                    }
                }]
            }
        })];
        let trajectory = serde_json::json!({
            "trajectory": {
                "steps": [{
                    "metadata": {
                        "createdAt": "2026-08-19T06:34:26.163405500Z",
                        "modelUsage": { "responseId": "response-1" }
                    }
                }]
            }
        });

        let timestamps = usage_timestamps_from_trajectory(&trajectory);
        let (lines, _) =
            normalize_session_metadata_with_timestamps("session-1", &metadata, &timestamps)
                .unwrap();
        let usage: Value = serde_json::from_str(&lines[1]).unwrap();

        assert_eq!(
            usage.get("timestamp").and_then(Value::as_i64),
            parse_timestamp_value(&serde_json::json!("2026-08-19T06:30:00Z"))
        );
    }

    #[test]
    fn trajectory_timestamp_lookup_keeps_earliest_duplicate_step() {
        let trajectory = serde_json::json!({
            "trajectory": {
                "steps": [
                    {
                        "metadata": {
                            "createdAt": "2026-08-19T06:35:00Z",
                            "modelUsage": { "responseId": "response-1" }
                        }
                    },
                    {
                        "metadata": {
                            "createdAt": "2026-08-19T06:34:00Z",
                            "modelUsage": { "responseId": "response-1" }
                        }
                    }
                ]
            }
        });
        let usage = serde_json::json!({ "responseId": "response-1" });

        let timestamps = usage_timestamps_from_trajectory(&trajectory);

        assert_eq!(
            timestamp_for_usage(&usage, &timestamps),
            parse_timestamp_value(&serde_json::json!("2026-08-19T06:34:00Z"))
        );
    }

    #[test]
    fn resolved_ide_metadata_does_not_request_trajectory_timestamps() {
        let metadata = vec![serde_json::json!({
            "chatModel": {
                "chatStartMetadata": { "createdAt": "2026-08-19T06:30:00Z" },
                "retryInfos": [{
                    "usage": { "inputTokens": 10, "outputTokens": 5 }
                }]
            }
        })];

        assert!(!session_metadata_needs_trajectory_timestamps(&metadata));
    }

    #[test]
    fn stale_relative_paths_finds_removed_artifacts() {
        let previous = sample_manifest();
        let next = AntigravityManifest::default();
        assert_eq!(
            stale_relative_paths(&previous, &next),
            vec!["sessions/session-1.jsonl".to_string()]
        );
    }

    /// The same artifact is spelled `sessions\<id>.jsonl` in a manifest written
    /// on Windows and `sessions/<id>.jsonl` in one written on Unix, so a
    /// textual compare calls the old spelling stale while the new spelling is
    /// still live. Both sides must be keyed the same way `delete_artifact_relative_path`
    /// resolves them.
    #[test]
    fn stale_relative_paths_ignores_separator_spelling() {
        let mut previous = sample_manifest();
        previous.sessions[0].artifact_path = "sessions\\session-1.jsonl".to_string();
        let next = sample_manifest();

        assert!(stale_relative_paths(&previous, &next).is_empty());
    }

    #[test]
    #[serial]
    fn cleanup_stale_session_artifacts_removes_legacy_files_after_migration() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());

        let sessions_dir = get_antigravity_sessions_dir().unwrap();
        std::fs::create_dir_all(&sessions_dir).unwrap();

        let legacy_relative = "sessions/session-one.jsonl".to_string();
        let legacy_path = get_antigravity_cache_dir().unwrap().join(&legacy_relative);
        std::fs::write(&legacy_path, "legacy\n").unwrap();

        let new_path = write_session_artifact("session/one", "new\n", false, None).unwrap();
        let new_relative = to_relative_artifact_path(&new_path).unwrap();

        let previous = AntigravityManifest {
            sessions: vec![ManifestSessionEntry {
                session_id: "session/one".to_string(),
                artifact_path: legacy_relative,
                last_modified_ms: None,
                step_count: None,
                connection_fingerprint: "pid:1:port:1111".to_string(),
                artifact_hash: None,
                historical_rpc_reusable: false,
            }],
            ..AntigravityManifest::default()
        };
        let next = AntigravityManifest {
            sessions: vec![ManifestSessionEntry {
                session_id: "session/one".to_string(),
                artifact_path: new_relative,
                last_modified_ms: None,
                step_count: None,
                connection_fingerprint: "pid:1:port:1111".to_string(),
                artifact_hash: None,
                historical_rpc_reusable: false,
            }],
            ..AntigravityManifest::default()
        };

        cleanup_stale_session_artifacts(&previous, &next).unwrap();
        assert!(!legacy_path.exists());
        assert!(new_path.exists());
    }

    /// Cleanup runs *after* `save_antigravity_manifest`, so anything it deletes
    /// is gone while the manifest still advertises it. A manifest carried from
    /// Windows spells the entry `sessions\<id>.jsonl` and the re-sync on Unix
    /// rewrites it to `sessions/<id>.jsonl`; those are the same file, and
    /// retiring the old spelling would silently destroy the artifact the new
    /// manifest points at.
    #[test]
    #[serial]
    fn cleanup_stale_session_artifacts_keeps_a_live_artifact_respelled_across_platforms() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());

        let sessions_dir = get_antigravity_sessions_dir().unwrap();
        std::fs::create_dir_all(&sessions_dir).unwrap();
        let artifact = sessions_dir.join("session-one.jsonl");
        std::fs::write(&artifact, "live\n").unwrap();

        let entry = |artifact_path: &str| ManifestSessionEntry {
            session_id: "session-one".to_string(),
            artifact_path: artifact_path.to_string(),
            last_modified_ms: None,
            step_count: None,
            connection_fingerprint: "pid:1:port:1111".to_string(),
            artifact_hash: None,
            historical_rpc_reusable: false,
        };

        let previous = AntigravityManifest {
            sessions: vec![entry("sessions\\session-one.jsonl")],
            ..AntigravityManifest::default()
        };
        let next = AntigravityManifest {
            sessions: vec![entry("sessions/session-one.jsonl")],
            ..AntigravityManifest::default()
        };

        cleanup_stale_session_artifacts(&previous, &next).unwrap();
        assert!(
            artifact.exists(),
            "cleanup deleted an artifact the new manifest still references"
        );
    }

    #[test]
    #[serial]
    fn delete_artifact_relative_path_rejects_paths_outside_cache_root() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());

        let err = delete_artifact_relative_path("../outside.jsonl").unwrap_err();
        assert!(err.to_string().contains("cache root"));

        let absolute = temp_dir.path().join("outside.jsonl");
        let err = delete_artifact_relative_path(absolute.to_str().unwrap()).unwrap_err();
        assert!(err.to_string().contains("cache root"));

        let err = delete_artifact_relative_path("manifest.json").unwrap_err();
        assert!(err.to_string().contains("session artifact"));
    }

    /// A manifest written on Windows stores `sessions\<id>.jsonl`, because
    /// `to_relative_artifact_path` renders with the native separator. Rejecting
    /// that form made `cleanup_stale_session_artifacts` — and with it the whole
    /// `antigravity sync` — fail on every run that had an artifact to retire.
    #[test]
    #[serial]
    fn delete_artifact_relative_path_accepts_windows_separators() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());

        let sessions_dir = get_antigravity_sessions_dir().unwrap();
        std::fs::create_dir_all(&sessions_dir).unwrap();
        let artifact = sessions_dir.join("session-one.jsonl");
        std::fs::write(&artifact, "{}\n").unwrap();

        assert!(delete_artifact_relative_path("sessions\\session-one.jsonl").unwrap());
        assert!(!artifact.exists());
    }

    /// Normalising separators before the component check also closes a hole on
    /// Unix, where `Path` reads `..\..\outside.jsonl` as a single file name and
    /// never sees a `ParentDir` component.
    #[test]
    #[serial]
    fn delete_artifact_relative_path_rejects_backslash_traversal() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());

        let err = delete_artifact_relative_path("..\\..\\outside.jsonl").unwrap_err();
        assert!(err.to_string().contains("cache root"));

        let err = delete_artifact_relative_path("sessions\\..\\..\\outside.jsonl").unwrap_err();
        assert!(err.to_string().contains("cache root"));
    }

    #[test]
    #[serial]
    #[cfg(unix)]
    fn delete_artifact_relative_path_rejects_symlink_escape() {
        use std::os::unix::fs::symlink;

        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());

        let cache_dir = get_antigravity_cache_dir().unwrap();
        let sessions_dir = cache_dir.join("sessions");
        std::fs::create_dir_all(&sessions_dir).unwrap();

        let outside_dir = temp_dir.path().join("escape");
        std::fs::create_dir_all(&outside_dir).unwrap();
        let outside_file = outside_dir.join("secret.jsonl");
        std::fs::write(&outside_file, "secret").unwrap();

        let symlink_path = sessions_dir.join("escape.jsonl");
        symlink(&outside_file, &symlink_path).unwrap();

        let err = delete_artifact_relative_path("sessions/escape.jsonl").unwrap_err();
        assert!(err.to_string().contains("sessions cache root"));
        assert!(outside_file.exists());
    }

    #[test]
    #[serial]
    fn filesystem_scan_finds_brain_and_conversation_candidates() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());

        let legacy_root = temp_dir.path().join(".gemini/antigravity");
        std::fs::create_dir_all(legacy_root.join("brain/session-a")).unwrap();
        std::fs::create_dir_all(legacy_root.join("brain/session-b")).unwrap();
        std::fs::create_dir_all(legacy_root.join("brain/tempmediaStorage")).unwrap();
        std::fs::create_dir_all(legacy_root.join("conversations")).unwrap();
        std::fs::write(legacy_root.join("conversations/session-c.pb"), b"pb").unwrap();

        let ide_root = temp_dir.path().join(".gemini/antigravity-ide");
        std::fs::create_dir_all(ide_root.join("brain/session-d")).unwrap();
        std::fs::create_dir_all(ide_root.join("conversations")).unwrap();
        std::fs::write(ide_root.join("conversations/session-e.pb"), b"pb").unwrap();

        let backup_root = temp_dir.path().join(".gemini/antigravity-backup");
        std::fs::create_dir_all(backup_root.join("conversations")).unwrap();
        std::fs::write(backup_root.join("conversations/session-f.pb"), b"pb").unwrap();

        // The scanner does not read databases from this directory.
        write_conversation_database(
            &backup_root.join("conversations/session-g.db"),
            &[readable_generation()],
        );

        let local = inspect_local_conversations(&AntigravityManifest::default(), 0).unwrap();
        let ids: Vec<&str> = local.by_id.keys().map(String::as_str).collect();
        assert_eq!(
            ids,
            [
                "session-a",
                "session-b",
                "session-c",
                "session-d",
                "session-e",
                "session-f"
            ]
        );
        assert!(local
            .by_id
            .values()
            .all(|conversation| matches!(conversation, LocalConversation::Encoded(_))));
    }

    #[test]
    fn merge_export_candidates_keeps_summary_filesystem_and_manifest_union() {
        let manifest = sample_manifest();
        let summaries = vec![TrajectorySummary {
            session_id: "session-2".to_string(),
            last_modified_ms: Some(200),
            step_count: Some(3),
            idle: false,
            connection_fingerprint: "pid:2:port:2222".to_string(),
        }];
        let filesystem = vec![SessionCandidate {
            session_id: "session-3".to_string(),
            last_modified_ms: Some(300),
            artifact_path: None,
        }];

        let merged = merge_export_candidates(&manifest, &summaries, &filesystem);
        let ids: Vec<String> = merged
            .into_iter()
            .map(|candidate| candidate.session_id)
            .collect();
        assert!(ids.contains(&"session-1".to_string()));
        assert!(ids.contains(&"session-2".to_string()));
        assert!(ids.contains(&"session-3".to_string()));
    }

    #[test]
    #[serial]
    fn manifest_round_trip_and_artifact_write() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());

        let manifest = sample_manifest();
        save_antigravity_manifest(&manifest).unwrap();
        let loaded = load_antigravity_manifest().unwrap();
        assert_eq!(loaded.sessions.len(), 1);
        assert_eq!(loaded.connections.len(), 1);

        let artifact_path = write_session_artifact("session/one", "{}\n", false, None).unwrap();
        assert!(artifact_path.exists());
        assert!(artifact_path
            .file_name()
            .and_then(|value| value.to_str())
            .is_some_and(|value| value.starts_with("session-one-")));

        let cache_dir = get_antigravity_cache_dir().unwrap();
        let relative = artifact_path
            .strip_prefix(cache_dir)
            .unwrap()
            .to_string_lossy()
            .to_string();
        assert!(delete_session_artifact(&relative).unwrap());
        assert!(!artifact_path.exists());
    }

    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{mpsc, Arc};
    use std::thread;

    fn serve_once(body: Vec<u8>, headers_extra: &str) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let header_owned = headers_extra.to_string();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = std::io::Read::read(&mut stream, &mut buf);
            let response = format!(
                "HTTP/1.1 200 OK\r\n{}Connection: close\r\n\r\n",
                header_owned
            );
            let _ = stream.write_all(response.as_bytes());
            let _ = stream.write_all(&body);
        });
        port
    }

    fn serve_once_with_status(status: &str, body: &str) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let _ = stream.write_all(response.as_bytes());
        });
        port
    }

    /// Listener that classifies each connection by its first byte and then
    /// closes without answering: a TLS ClientHello starts with 0x16, a
    /// plaintext Connect POST with `P`. Closing silently is what makes the
    /// wrong-transport leg expensive in production, and it lets these tests
    /// count the legs that were actually attempted.
    fn serve_transport_counter() -> (u16, Arc<AtomicUsize>, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let plaintext = Arc::new(AtomicUsize::new(0));
        let tls = Arc::new(AtomicUsize::new(0));
        let (plaintext_seen, tls_seen) = (Arc::clone(&plaintext), Arc::clone(&tls));
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                let mut first = [0_u8; 1];
                match std::io::Read::read(&mut stream, &mut first) {
                    Ok(1) if first[0] == 0x16 => tls_seen.fetch_add(1, Ordering::SeqCst),
                    Ok(1) => plaintext_seen.fetch_add(1, Ordering::SeqCst),
                    _ => 0,
                };
            }
        });
        (port, plaintext, tls)
    }

    fn wait_for_at_least(counter: &AtomicUsize, target: usize) -> usize {
        for _ in 0..100 {
            let seen = counter.load(Ordering::SeqCst);
            if seen >= target {
                return seen;
            }
            thread::sleep(Duration::from_millis(20));
        }
        counter.load(Ordering::SeqCst)
    }

    fn rpc_for_http_status(
        status: &str,
        response: &str,
        method: &str,
        request: &Value,
    ) -> Result<Value> {
        let port = serve_once_with_status(status, response);
        rpc_transport_cache().lock().unwrap().remove(&port);
        let connection = AntigravityConnection {
            pid: std::process::id(),
            port,
            verify_peer: false,
            csrf_token: String::new(),
            fingerprint: format!("http-status-fixture:{port}"),
            data_dir: None,
        };
        let result = rpc_request(&connection, method, request);
        assert_eq!(
            cached_rpc_transport(connection.pid, port),
            Some(RpcTransport::PlainHttp)
        );
        result
    }

    #[test]
    fn http_rpc_rejection_does_not_retry_over_https() {
        let method = "GetCascadeTrajectoryGeneratorMetadata";
        let body = serde_json::json!({ "cascadeId": "fixture-session" });
        for (status_line, code, response) in [
            ("401 Unauthorized", 401, ""),
            ("403 Forbidden", 403, ""),
            ("404 Not Found", 404, r#"{"code":"not_found"}"#),
            ("429 Too Many Requests", 429, ""),
            ("500 Internal Server Error", 500, ""),
        ] {
            assert_eq!(
                rpc_for_http_status(status_line, response, method, &body)
                    .unwrap_err()
                    .to_string(),
                format!("Antigravity RPC {method} failed with status {code}")
            );
        }
    }

    #[test]
    fn http_rpc_invalid_success_body_does_not_retry_over_https() {
        let error = rpc_for_http_status(
            "200 OK",
            "not json",
            "GetAllCascadeTrajectories",
            &serde_json::json!({}),
        )
        .unwrap_err();
        assert!(error.downcast_ref::<serde_json::Error>().is_some());
    }

    #[test]
    fn heartbeat_reuses_transport_only_for_the_same_process_and_port() {
        for _ in 0..2 {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            rpc_transport_cache().lock().unwrap().remove(&port);
            let (sent, received) = mpsc::channel();
            thread::spawn(move || {
                for stream in listener.incoming().take(8) {
                    let mut stream = stream.unwrap();
                    stream
                        .set_read_timeout(Some(Duration::from_secs(2)))
                        .unwrap();
                    let mut first = [0_u8; 1];
                    stream.read_exact(&mut first).unwrap();
                    if sent.send(first[0]).is_err() {
                        return;
                    }
                    if first[0] == b'P' {
                        let mut request = BufReader::new(&mut stream);
                        let mut length = 0;
                        loop {
                            let mut line = String::new();
                            if request.read_line(&mut line).unwrap() == 0 || line.trim().is_empty()
                            {
                                break;
                            }
                            if let Some(value) = line.strip_prefix("Content-Length:") {
                                length = value.trim().parse().unwrap();
                            }
                        }
                        request.read_exact(&mut vec![0; length]).unwrap();
                        let body =
                            r#"{"trajectorySummaries":[{"cascadeId":"fixture","stepCount":1}]}"#;
                        write!(
                            stream,
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        )
                        .unwrap();
                    }
                }
            });

            assert!(probe_heartbeat(1, port, "test-token", None).unwrap());
            assert_eq!(received.recv_timeout(Duration::from_secs(2)).unwrap(), 0x16);
            assert_eq!(received.recv_timeout(Duration::from_secs(2)).unwrap(), b'P');
            assert_eq!(received.recv_timeout(Duration::from_secs(2)).unwrap(), b'P');
            assert_eq!(cached_rpc_transport(1, port), Some(RpcTransport::PlainHttp));
            assert!(probe_heartbeat(1, port, "test-token", None).unwrap());
            assert_eq!(received.recv_timeout(Duration::from_secs(2)).unwrap(), b'P');
            assert_eq!(received.recv_timeout(Duration::from_secs(2)).unwrap(), b'P');
            assert!(probe_heartbeat(2, port, "test-token", None).unwrap());
            assert_eq!(received.recv_timeout(Duration::from_secs(2)).unwrap(), 0x16);
            assert_eq!(received.recv_timeout(Duration::from_secs(2)).unwrap(), b'P');
            assert_eq!(received.recv_timeout(Duration::from_secs(2)).unwrap(), b'P');
        }
    }

    #[test]
    fn rpc_request_skips_the_plaintext_leg_once_a_port_is_known_to_speak_tls() {
        // The regression this guards: `sync` issues one RPC per session, and
        // before the transport was remembered every one of them re-attempted
        // plaintext against a TLS-only DesktopAgent, paying that leg's read
        // timeout each time.
        let (port, plaintext, tls) = serve_transport_counter();
        remember_rpc_transport(1, port, RpcTransport::Https);
        let connection = AntigravityConnection {
            pid: 1,
            port,
            verify_peer: false,
            csrf_token: "abcdef0123456789abcdef0123456789".to_string(),
            fingerprint: format!("pid:1:port:{port}"),
            data_dir: None,
        };

        // Errors either way -- there is no real TLS server behind the counter.
        // What matters is which legs were attempted, not that they succeeded.
        let _ = rpc_request(&connection, "X", &serde_json::json!({}));
        let _ = rpc_request(&connection, "X", &serde_json::json!({}));

        assert!(
            wait_for_at_least(&tls, 1) >= 1,
            "the HTTPS leg must still be attempted"
        );
        assert_eq!(
            plaintext.load(Ordering::SeqCst),
            0,
            "a port known to speak TLS must never be re-probed in plaintext"
        );
    }

    #[test]
    fn rpc_request_remembers_a_port_that_answered_plain_http() {
        let body = br#"{"ok":true}"#.to_vec();
        let port = serve_once(body.clone(), &format!("Content-Length: {}\r\n", body.len()));
        let connection = AntigravityConnection {
            pid: 1,
            port,
            verify_peer: false,
            csrf_token: "abcdef0123456789abcdef0123456789".to_string(),
            fingerprint: format!("pid:1:port:{port}"),
            data_dir: None,
        };

        rpc_request(&connection, "X", &serde_json::json!({})).unwrap();

        assert_eq!(
            cached_rpc_transport(connection.pid, port),
            Some(RpcTransport::PlainHttp),
            "a working plaintext port must be remembered, so the TLS leg is not tried later"
        );
    }

    #[test]
    #[cfg(not(target_os = "windows"))]
    fn https_rpc_request_tolerates_an_entered_tokio_runtime_context() {
        // Regression for #1264: the TUI usage refresh reaches this function
        // while `has_credentials`'s own runtime is mid-`block_on`, and the
        // nested `block_on` used to panic with "Cannot start a runtime from
        // within a runtime". Entering a runtime here reproduces the caller
        // side exactly; nothing listens on the port because the point is
        // that the call returns an error instead of panicking.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let connection = AntigravityConnection {
            pid: 1,
            port,
            verify_peer: false,
            csrf_token: "abcdef0123456789abcdef0123456789".to_string(),
            fingerprint: format!("pid:1:port:{port}"),
            data_dir: None,
        };

        let error = rt
            .block_on(async {
                https_rpc_request(
                    &connection,
                    "GetUsage",
                    &serde_json::json!({}),
                    DEFAULT_RPC_TIMEOUT,
                )
            })
            .unwrap_err();

        // Asserting only the absence of "runtime" would also be satisfied by
        // the panic-catch path above, whose message ("worker thread panicked")
        // does not contain the word either -- a swallowed panic would keep this
        // test green. Pinning the connection error the request actually
        // produces means only the fixed path can pass.
        // Matched on reqwest's own predicates rather than its `Display` text:
        // that wording is an undocumented internal format a version bump can
        // reword, while a swallowed panic does not downcast to a
        // `reqwest::Error` at all, so this still separates the two paths.
        let transport = error
            .downcast_ref::<reqwest::Error>()
            .unwrap_or_else(|| panic!("the failure must be the request's own, got: {error:#}"));
        assert!(
            transport.is_connect(),
            "the request must fail connecting to the closed port, got: {error:#}"
        );
        assert_eq!(
            transport.url().and_then(|url| url.port()),
            Some(port),
            "the failure must name the closed port, got: {error:#}"
        );
    }

    /// Local Antigravity RPC listener whose answer per method a test controls.
    ///
    /// The handler receives the RPC method name and returns the JSON body to
    /// send, or `None` to close without answering — which is how a broken
    /// endpoint reaches `rpc_request` as an error without a test having to
    /// spend the 10s transport timeout to get there. Connections that do not
    /// open with a plaintext POST are the HTTPS fallback leg probing the same
    /// port; dropping them makes that leg fail immediately too.
    fn serve_rpc_methods<F>(handler: F) -> (u16, Arc<Mutex<Vec<String>>>)
    where
        F: Fn(&str) -> Option<String> + Send + 'static,
    {
        serve_rpc_requests(move |method, _body| handler(method).map(|body| (200, body)))
    }

    fn serve_rpc_requests<F>(handler: F) -> (u16, Arc<Mutex<Vec<String>>>)
    where
        F: Fn(&str, &Value) -> Option<(u16, String)> + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let methods = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&methods);
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                let mut prefix = [0_u8; 5];
                if stream.read_exact(&mut prefix).is_err() || &prefix != b"POST " {
                    continue;
                }
                let mut reader = BufReader::new(&stream);
                let mut request = String::new();
                if reader.read_line(&mut request).is_err() {
                    continue;
                }
                let method = request
                    .split_whitespace()
                    .next()
                    .and_then(|path| path.rsplit('/').next())
                    .unwrap_or_default()
                    .to_string();
                let mut content_length = 0;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some((name, value)) = line.split_once(':') {
                        if name.eq_ignore_ascii_case("content-length") {
                            content_length = value.trim().parse::<usize>().unwrap();
                        }
                    }
                }
                let mut bytes = vec![0_u8; content_length];
                if reader.read_exact(&mut bytes).is_err() {
                    continue;
                }
                let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
                    continue;
                };
                drop(reader);
                if let Ok(mut log) = seen.lock() {
                    log.push(method.clone());
                }
                let Some((status, body)) = handler(&method, &body) else {
                    continue;
                };
                let response = format!(
                    "HTTP/1.1 {status} Response\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
        });
        (port, methods)
    }

    /// Metadata carrying usage with no timestamp anywhere, which is the only
    /// shape that asks for the optional trajectory enrichment.
    fn metadata_needing_enrichment() -> String {
        serde_json::json!({
            "generatorMetadata": [{
                "chatModel": {
                    "responseModel": "gemini-3.7-flash",
                    "retryInfos": [{
                        "usage": {
                            "inputTokens": 10,
                            "outputTokens": 5,
                            "responseId": "response-1",
                            "messageId": "message-1"
                        }
                    }]
                }
            }]
        })
        .to_string()
    }

    fn enrichment_test_connection(port: u16) -> AntigravityConnection {
        AntigravityConnection {
            pid: 1,
            port,
            verify_peer: false,
            csrf_token: "abcdef0123456789abcdef0123456789".to_string(),
            fingerprint: format!("pid:1:port:{port}"),
            data_dir: None,
        }
    }

    /// A server of the app that keeps its data in `~/.gemini/<surface>`.
    fn app_server(port: u16, surface: &str) -> AntigravityConnection {
        AntigravityConnection {
            fingerprint: format!("{surface}:port:{port}"),
            data_dir: Some(home_dir().unwrap().join(".gemini").join(surface)),
            ..enrichment_test_connection(port)
        }
    }

    type History = Arc<Mutex<Vec<(&'static str, u64)>>>;

    /// An app's server that lists the conversation `shared` and answers with the
    /// response IDs and input tokens in `history`.
    fn serve_history(
        surface: &str,
        history: &[(&'static str, u64)],
        last_modified: u64,
    ) -> (AntigravityConnection, History, Arc<Mutex<Vec<String>>>) {
        let history = Arc::new(Mutex::new(history.to_vec()));
        let served = history.clone();
        let (port, seen) = serve_rpc_requests(move |method, _| match method {
            "GetAllCascadeTrajectories" => Some((
                200,
                serde_json::json!({"cascadeTrajectories": [
                    {"cascadeId": "shared", "lastModifiedTime": last_modified}
                ]})
                .to_string(),
            )),
            "GetCascadeTrajectoryGeneratorMetadata" => {
                let turns: Vec<Value> = served
                    .lock()
                    .unwrap()
                    .iter()
                    .map(|(id, input)| {
                        serde_json::json!({"chatModel": {
                            "responseModel": "gemini-3.7-flash",
                            "retryInfos": [{"usage": {
                                "inputTokens": input,
                                "createdAt": 1700000000000_i64,
                                "responseId": id,
                            }}]
                        }})
                    })
                    .collect();
                let body = serde_json::json!({ "generatorMetadata": turns });
                Some((200, body.to_string()))
            }
            _ => None,
        });
        (app_server(port, surface), history, seen)
    }

    /// The response IDs in the export of `shared`.
    fn exported_responses() -> BTreeSet<String> {
        let rows: Vec<String> = open_cached_artifact("shared")
            .into_iter()
            .flat_map(cached_artifact_usage_lines)
            .map(|row| row["responseId"].as_str().unwrap().to_string())
            .collect();
        let responses: BTreeSet<String> = rows.iter().cloned().collect();
        assert_eq!(rows.len(), responses.len(), "{rows:?}");
        responses
    }

    fn responses(ids: &[&str]) -> BTreeSet<String> {
        ids.iter().map(|id| id.to_string()).collect()
    }

    fn sync_from(connections: &[&AntigravityConnection]) -> usize {
        let connections: Vec<_> = connections.iter().copied().cloned().collect();
        let mut discoveries = 0;
        let result = sync_antigravity_cache_with_discovery(true, None, |_| {
            discoveries += 1;
            Ok(connections)
        });
        assert!(result.synced && !result.partial, "{result:?}");
        discoveries
    }

    /// One generation with 20 input and 5 output tokens.
    fn readable_generation() -> Vec<u8> {
        let usage = [0x10, 20, 0x18, 5];
        let mut chat_model = vec![0x22, usage.len() as u8];
        chat_model.extend(usage);
        let mut generation = vec![0x0a, chat_model.len() as u8];
        generation.extend(chat_model);
        generation
    }

    fn write_conversation_database(path: &Path, generations: &[Vec<u8>]) -> rusqlite::Connection {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let connection = rusqlite::Connection::open(path).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS gen_metadata (idx integer, data blob, size integer)",
            )
            .unwrap();
        for generation in generations {
            connection
                .execute(
                    "INSERT INTO gen_metadata VALUES ((SELECT count(*) FROM gen_metadata), ?1, 0)",
                    [generation],
                )
                .unwrap();
        }
        connection
    }

    /// How the manifest names a database, with the separators of the platform.
    fn manifest_key(path: &Path) -> String {
        let path: PathBuf = path.components().collect();
        path.to_string_lossy().into_owned()
    }

    fn metadata_requests(seen: &Mutex<Vec<String>>) -> usize {
        seen.lock()
            .unwrap()
            .iter()
            .filter(|method| *method == "GetCascadeTrajectoryGeneratorMetadata")
            .count()
    }

    /// Sync as the command does. Returns how often it looked for a language
    /// server and how many conversations it requested.
    fn sync_and_count(
        connections: &[AntigravityConnection],
        seen: &Mutex<Vec<String>>,
    ) -> (usize, usize) {
        seen.lock().unwrap().clear();
        let mut discoveries = 0;
        let result = sync_antigravity_cache_with_discovery(true, None, |_| {
            discoveries += 1;
            Ok(connections.to_vec())
        });
        assert!(result.synced && !result.partial, "{result:?}");
        assert_eq!(result.up_to_date, discoveries == 0);
        (discoveries, metadata_requests(seen))
    }

    fn cached_input(session_id: &str) -> Option<u64> {
        cached_artifact_usage_lines(open_cached_artifact(session_id)?).next()?["input"].as_u64()
    }

    #[test]
    #[serial]
    fn readable_databases_never_start_discovery() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let conversations = temp.path().join(".gemini/antigravity/conversations");
        write_conversation_database(&conversations.join("idle.db"), &[readable_generation()]);
        write_conversation_database(&conversations.join("empty.db"), &[]);
        let active =
            write_conversation_database(&conversations.join("active.db"), &[readable_generation()]);
        active.pragma_update(None, "journal_mode", "wal").unwrap();
        active
            .execute(
                "INSERT INTO gen_metadata VALUES (1, ?1, 0)",
                [readable_generation()],
            )
            .unwrap();
        assert!(
            fs::metadata(conversations.join("active.db-wal"))
                .unwrap()
                .len()
                > 0
        );
        // What is left of an older export and its plan files changes nothing.
        fs::write(conversations.join("idle.pb"), b"older").unwrap();
        fs::create_dir_all(temp.path().join(".gemini/antigravity/brain/idle")).unwrap();
        #[cfg(unix)]
        {
            let target = temp.path().join("elsewhere/linked.db");
            write_conversation_database(&target, &[readable_generation()]);
            std::os::unix::fs::symlink(&target, conversations.join("linked.db")).unwrap();
        }

        let artifact = write_session_artifact("idle", "{}\n", false, None).unwrap();
        let mut manifest = sample_manifest();
        manifest.sessions[0].session_id = "idle".to_string();
        manifest.sessions[0].artifact_path = to_relative_artifact_path(&artifact).unwrap();
        save_antigravity_manifest(&manifest).unwrap();
        let saved = fs::read(get_antigravity_manifest_path().unwrap()).unwrap();

        for _restart in 0..2 {
            let result = sync_antigravity_cache_with_discovery(true, None, |_| {
                panic!("looked for a language server")
            });
            assert!(result.synced && result.up_to_date, "{result:?}");
        }
        assert_eq!(fs::read_to_string(&artifact).unwrap(), "{}\n");
        assert_eq!(
            fs::read(get_antigravity_manifest_path().unwrap()).unwrap(),
            saved
        );

        // Another conversation that needs RPC must not pull these in, even
        // while the server lists them.
        fs::write(conversations.join("encoded.pb"), b"encoded").unwrap();
        let summaries: Vec<Value> = ["idle", "empty", "active", "encoded"]
            .iter()
            .map(|id| serde_json::json!({"cascadeId": id, "lastModifiedTime": 1700000000000_i64}))
            .collect();
        let summaries = serde_json::json!({ "cascadeTrajectories": summaries }).to_string();
        let (port, seen) = serve_rpc_requests(move |method, request| match method {
            "GetAllCascadeTrajectories" => Some((200, summaries.clone())),
            "GetCascadeTrajectoryGeneratorMetadata" => {
                assert_eq!(request["cascadeId"], "encoded");
                Some((200, timestamped_test_metadata(10, 5)))
            }
            _ => None,
        });
        let connections = [enrichment_test_connection(port)];
        assert_eq!(sync_and_count(&connections, &seen), (1, 1));
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
        assert_eq!(fs::read_to_string(&artifact).unwrap(), "{}\n");
    }

    #[test]
    #[serial]
    fn encoded_conversations_are_requested_once_per_file_change() {
        use std::sync::atomic::AtomicU64;

        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let conversations = temp.path().join(".gemini/antigravity/conversations");
        let database = conversations.join("database.db");
        drop(write_conversation_database(&database, &[vec![0xff; 64]]));
        let export = conversations.join("export.pb");
        fs::write(&export, b"first").unwrap();

        let listed = Arc::new(AtomicBool::new(true));
        let unavailable = Arc::new(AtomicBool::new(false));
        let input = Arc::new(AtomicU64::new(10));
        let (rpc_listed, rpc_unavailable, rpc_input) =
            (listed.clone(), unavailable.clone(), input.clone());
        let (port, seen) = serve_rpc_requests(move |method, _| match method {
            "GetAllCascadeTrajectories" => {
                let summaries = if rpc_listed.load(Ordering::SeqCst) {
                    serde_json::json!([
                        {"cascadeId": "export", "lastModifiedTime": 1700000000000_i64},
                        {"cascadeId": "database", "lastModifiedTime": 1700000000000_i64},
                    ])
                } else {
                    serde_json::json!([])
                };
                Some((
                    200,
                    serde_json::json!({ "cascadeTrajectories": summaries }).to_string(),
                ))
            }
            "GetCascadeTrajectoryGeneratorMetadata" => {
                if rpc_unavailable.load(Ordering::SeqCst) {
                    return Some((503, r#"{"message":"unavailable"}"#.to_string()));
                }
                let input = rpc_input.load(Ordering::SeqCst);
                Some((200, timestamped_test_metadata(input, 5)))
            }
            _ => None,
        });
        let connection = enrichment_test_connection(port);
        let restarted = AntigravityConnection {
            fingerprint: format!("pid:2:port:{port}"),
            ..connection.clone()
        };
        let sync = || sync_and_count(std::slice::from_ref(&connection), &seen);

        assert_eq!(sync(), (1, 2));
        assert_eq!(sync(), (0, 0));
        // Neither a restarted server nor one that stopped or started listing
        // the conversations is a reason to ask again.
        for listing in [false, true, false, true] {
            listed.store(listing, Ordering::SeqCst);
            seen.lock().unwrap().clear();
            let result =
                sync_antigravity_cache_with_connections(std::slice::from_ref(&restarted), true);
            assert!(result.synced && !result.partial, "{result:?}");
            assert_eq!(metadata_requests(&seen), 0, "listed={listing}");
            assert_eq!(result.retained_sessions, 2);
        }

        input.store(11, Ordering::SeqCst);
        fs::write(&export, b"second export").unwrap();
        assert_eq!(sync(), (1, 1));
        assert_eq!(cached_input("export"), Some(11));
        assert_eq!(cached_input("database"), Some(10));

        // The main file does not show what its WAL holds.
        input.store(12, Ordering::SeqCst);
        let wal = conversations.join("database.db-wal");
        fs::write(&wal, b"pending write").unwrap();
        assert_eq!(sync(), (1, 1));
        assert_eq!(cached_input("database"), Some(12));
        // It can stay that way for as long as a writer keeps it open.
        assert_eq!(sync(), (0, 0));
        fs::write(&wal, b"another pending write").unwrap();
        assert_eq!(sync(), (1, 1));
        assert_eq!(sync(), (0, 0));
        fs::remove_file(&wal).unwrap();
        assert_eq!(sync(), (1, 1));
        assert_eq!(sync(), (0, 0));

        // A failed request keeps the last export and is tried again.
        unavailable.store(true, Ordering::SeqCst);
        fs::write(&export, b"the third export").unwrap();
        let failed =
            sync_antigravity_cache_with_connections(std::slice::from_ref(&connection), true);
        assert!(failed.partial, "{failed:?}");
        assert_eq!(cached_input("export"), Some(11));
        unavailable.store(false, Ordering::SeqCst);
        assert_eq!(sync(), (1, 1));
        assert_eq!(cached_input("export"), Some(12));

        // So is a cached export that no longer holds what was written.
        let manifest = load_antigravity_manifest().unwrap();
        let entry = manifest
            .sessions
            .iter()
            .find(|entry| entry.session_id == "export")
            .unwrap();
        let artifact = resolve_cache_relative_artifact_path(&entry.artifact_path).unwrap();
        let cached = fs::read(&artifact).unwrap();
        fs::write(&artifact, vec![b'x'; cached.len()]).unwrap();
        assert_eq!(sync(), (1, 1));
        assert_eq!(fs::read(&artifact).unwrap(), cached);
        #[cfg(unix)]
        {
            let target = temp.path().join("export.jsonl");
            fs::rename(&artifact, &target).unwrap();
            std::os::unix::fs::symlink(&target, &artifact).unwrap();
            assert_eq!(sync(), (1, 1));
            assert!(fs::symlink_metadata(&artifact).unwrap().is_file());
        }

        // Once the database decodes, its export is no longer kept current.
        write_conversation_database(&database, &[readable_generation()]);
        assert_eq!(sync(), (0, 0));
        assert_eq!(cached_input("database"), Some(12));
    }

    #[test]
    #[serial]
    fn conversations_without_usage_are_not_requested_again_until_they_change() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let root = temp.path().join(".gemini/antigravity");
        let export = root.join("conversations/empty.pb");
        fs::create_dir_all(root.join("conversations")).unwrap();
        fs::create_dir_all(root.join("brain/deleted")).unwrap();
        fs::write(&export, b"first").unwrap();
        let (port, seen) = serve_rpc_requests(move |method, request| match method {
            "GetAllCascadeTrajectories" => Some((200, r#"{"cascadeTrajectories":[]}"#.into())),
            "GetCascadeTrajectoryGeneratorMetadata" if request["cascadeId"] == "empty" => {
                Some((200, r#"{"generatorMetadata":[]}"#.into()))
            }
            "GetCascadeTrajectoryGeneratorMetadata" => Some((
                404,
                r#"{"code":"not_found","message":"not_found: trajectory not found"}"#.into(),
            )),
            _ => None,
        });
        let connections = [enrichment_test_connection(port)];

        assert_eq!(sync_and_count(&connections, &seen), (1, 2));
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
        assert!(load_antigravity_manifest().unwrap().sessions.is_empty());
        fs::write(&export, b"second export").unwrap();
        assert_eq!(sync_and_count(&connections, &seen), (1, 1));
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));

        // An older export stays, in whatever state, without reopening the answer.
        let artifact = write_session_artifact("empty", "{}\n", false, None).unwrap();
        let mut manifest = load_antigravity_manifest().unwrap();
        manifest.sessions = sample_manifest().sessions;
        manifest.sessions[0].session_id = "empty".to_string();
        manifest.sessions[0].artifact_path = to_relative_artifact_path(&artifact).unwrap();
        save_antigravity_manifest(&manifest).unwrap();
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
        fs::write(&export, b"the third export").unwrap();
        assert_eq!(sync_and_count(&connections, &seen), (1, 1));
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
        assert_eq!(fs::read_to_string(&artifact).unwrap(), "{}\n");
        assert_eq!(load_antigravity_manifest().unwrap().sessions.len(), 1);

        // Another app's server may know a file this one does not, so the sync
        // keeps looking for one without asking the same server again.
        let unknown = root.join("conversations/unknown.pb");
        fs::write(&unknown, b"unknown").unwrap();
        assert_eq!(sync_and_count(&connections, &seen), (1, 1));
        assert_eq!(sync_and_count(&connections, &seen), (1, 0));
        fs::write(&unknown, b"still unknown").unwrap();
        assert_eq!(sync_and_count(&connections, &seen), (1, 1));
        assert_eq!(sync_and_count(&connections, &seen), (1, 0));
        let [first] = connections;
        let second = AntigravityConnection {
            pid: 2,
            fingerprint: format!("pid:2:port:{port}"),
            ..first.clone()
        };
        let both = [first, second];
        assert_eq!(sync_and_count(&both, &seen), (1, 1), "only the new one");
        assert_eq!(sync_and_count(&both, &seen), (1, 0));
    }

    #[test]
    #[serial]
    fn an_answer_with_usage_replaces_one_without() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let export = temp
            .path()
            .join(".gemini/antigravity/conversations/export.pb");
        fs::create_dir_all(export.parent().unwrap()).unwrap();
        fs::write(&export, b"first").unwrap();
        let used = Arc::new(AtomicBool::new(false));
        let rpc_used = used.clone();
        let (port, seen) = serve_rpc_requests(move |method, _| match method {
            "GetAllCascadeTrajectories" => Some((200, r#"{"cascadeTrajectories":[]}"#.into())),
            "GetCascadeTrajectoryGeneratorMetadata" if rpc_used.load(Ordering::SeqCst) => {
                Some((200, timestamped_test_metadata(10, 5)))
            }
            "GetCascadeTrajectoryGeneratorMetadata" => {
                Some((200, r#"{"generatorMetadata":[]}"#.into()))
            }
            _ => None,
        });
        let connections = [enrichment_test_connection(port)];
        assert_eq!(sync_and_count(&connections, &seen), (1, 1));
        used.store(true, Ordering::SeqCst);
        fs::write(&export, b"second export").unwrap();
        assert_eq!(sync_and_count(&connections, &seen), (1, 1));
        assert_eq!(cached_input("export"), Some(10));

        // The usage it holds now is checked again.
        let manifest = load_antigravity_manifest().unwrap();
        let artifact =
            resolve_cache_relative_artifact_path(&manifest.sessions[0].artifact_path).unwrap();
        fs::write(artifact, b"damaged").unwrap();
        assert_eq!(sync_and_count(&connections, &seen), (1, 1));
        assert_eq!(cached_input("export"), Some(10));
    }

    #[test]
    #[serial]
    fn brain_changes_request_an_encoded_conversation_again() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let root = temp.path().join(".gemini/antigravity");
        fs::create_dir_all(root.join("conversations")).unwrap();
        fs::write(root.join("conversations/export.pb"), b"export").unwrap();
        let transcripts = ["export", "leftover"].map(|id| {
            let logs = root.join("brain").join(id).join(".system_generated/logs");
            fs::create_dir_all(&logs).unwrap();
            fs::write(logs.join("transcript.jsonl"), b"{}\n").unwrap();
            logs.join("transcript.jsonl")
        });
        let (port, seen) = serve_rpc_requests(move |method, _| match method {
            "GetAllCascadeTrajectories" => Some((200, r#"{"cascadeTrajectories":[]}"#.into())),
            "GetCascadeTrajectoryGeneratorMetadata" => {
                Some((200, timestamped_test_metadata(10, 5)))
            }
            _ => None,
        });
        let connections = [enrichment_test_connection(port)];
        assert_eq!(sync_and_count(&connections, &seen), (1, 2));
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
        for transcript in &transcripts {
            let mut file = fs::File::options().append(true).open(transcript).unwrap();
            file.write_all(b"{}\n").unwrap();
            drop(file);
            assert_eq!(sync_and_count(&connections, &seen), (1, 1));
            assert_eq!(sync_and_count(&connections, &seen), (0, 0));
        }

        #[cfg(unix)]
        {
            // A link, even to its own parent, counts as itself.
            let outside = temp.path().join("outside");
            fs::create_dir_all(&outside).unwrap();
            let brain = root.join("brain/export");
            std::os::unix::fs::symlink(&outside, brain.join("outside")).unwrap();
            std::os::unix::fs::symlink(&brain, brain.join("loop")).unwrap();
            assert_eq!(sync_and_count(&connections, &seen), (1, 1));
            fs::write(outside.join("unrelated"), b"unrelated").unwrap();
            assert_eq!(sync_and_count(&connections, &seen), (0, 0));
        }
    }

    #[test]
    #[serial]
    fn a_readable_copy_does_not_speak_for_an_undecodable_or_locked_one() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let copy = |surface: &str, id: &str| {
            temp.path()
                .join(format!(".gemini/{surface}/conversations/{id}.db"))
        };
        for id in ["encoded", "locked"] {
            write_conversation_database(&copy("antigravity", id), &[readable_generation()]);
        }
        write_conversation_database(&copy("antigravity-cli", "encoded"), &[vec![0xff; 64]]);
        let locked = copy("antigravity-cli", "locked");
        let writer = write_conversation_database(&locked, &[readable_generation()]);
        writer.execute_batch("BEGIN EXCLUSIVE").unwrap();
        let (port, seen) = serve_rpc_requests(move |method, _| match method {
            "GetAllCascadeTrajectories" => Some((200, r#"{"cascadeTrajectories":[]}"#.into())),
            "GetCascadeTrajectoryGeneratorMetadata" => {
                Some((200, timestamped_test_metadata(10, 5)))
            }
            _ => None,
        });
        let connections = [app_server(port, "antigravity-cli")];

        // The locked copy gets its usual time to become readable.
        assert_eq!(sync_and_count(&connections, &seen), (1, 1));
        assert_eq!(cached_input("encoded"), Some(10));
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
        let mut manifest = load_antigravity_manifest().unwrap();
        let key = manifest_key(&locked);
        assert_eq!(
            manifest.unreadable_since_ms.keys().collect::<Vec<_>>(),
            [&key]
        );
        manifest.unreadable_since_ms.insert(key, 1);
        save_antigravity_manifest(&manifest).unwrap();
        assert_eq!(sync_and_count(&connections, &seen), (1, 1));
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));

        // A write to the readable copy is the scanner's to pick up.
        write_conversation_database(&copy("antigravity", "encoded"), &[readable_generation()]);
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
    }

    #[test]
    #[serial]
    fn exports_of_deleted_conversations_are_kept_without_discovery() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let artifact = write_session_artifact("deleted", "{}\n", false, None).unwrap();
        let mut manifest = sample_manifest();
        manifest.sessions[0].session_id = "deleted".to_string();
        manifest.sessions[0].artifact_path = to_relative_artifact_path(&artifact).unwrap();
        save_antigravity_manifest(&manifest).unwrap();

        let result = sync_antigravity_cache_with_discovery(true, None, |_| {
            panic!("looked for a language server")
        });
        assert!(result.synced && result.up_to_date, "{result:?}");
        assert_eq!(fs::read_to_string(&artifact).unwrap(), "{}\n");
        assert_eq!(load_antigravity_manifest().unwrap().sessions.len(), 1);
    }

    #[test]
    #[serial]
    fn locked_databases_are_requested_only_after_staying_unreadable() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let database = temp
            .path()
            .join(".gemini/antigravity/conversations/locked.db");
        let writer = write_conversation_database(&database, &[readable_generation()]);
        writer.execute_batch("BEGIN EXCLUSIVE").unwrap();
        let (port, seen) = serve_rpc_requests(move |method, _| match method {
            "GetAllCascadeTrajectories" => Some((200, r#"{"cascadeTrajectories":[]}"#.into())),
            "GetCascadeTrajectoryGeneratorMetadata" => {
                Some((200, timestamped_test_metadata(10, 5)))
            }
            _ => None,
        });
        let connections = [enrichment_test_connection(port)];
        let key = manifest_key(&database);
        let since = || {
            load_antigravity_manifest()
                .unwrap()
                .unreadable_since_ms
                .get(&key)
                .copied()
        };

        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
        let first_seen = since().expect("the first failure is recorded");
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
        assert_eq!(since(), Some(first_seen));

        let mut manifest = load_antigravity_manifest().unwrap();
        let expired = first_seen - UNREADABLE_DATABASE_GRACE.as_millis() as u64;
        manifest.unreadable_since_ms.insert(key.clone(), expired);
        save_antigravity_manifest(&manifest).unwrap();
        assert_eq!(sync_and_count(&connections, &seen), (1, 1));
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));

        writer.execute_batch("ROLLBACK").unwrap();
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
        assert_eq!(since(), None, "the next lock starts a new wait");
    }

    #[test]
    #[serial]
    fn each_copy_waits_for_its_own_time_to_become_readable() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let [first, second] = ["antigravity-cli", "antigravity"].map(|surface| {
            let path = temp
                .path()
                .join(format!(".gemini/{surface}/conversations/copied.db"));
            let connection = write_conversation_database(&path, &[readable_generation()]);
            (manifest_key(&path), connection)
        });
        let (port, seen) = serve_rpc_requests(move |method, _| match method {
            "GetAllCascadeTrajectories" => Some((200, r#"{"cascadeTrajectories":[]}"#.into())),
            "GetCascadeTrajectoryGeneratorMetadata" => {
                Some((200, timestamped_test_metadata(10, 5)))
            }
            _ => None,
        });
        let connections =
            ["antigravity-cli", "antigravity"].map(|surface| app_server(port, surface));
        let waiting = || load_antigravity_manifest().unwrap().unreadable_since_ms;

        // A time recorded for the conversation does not say which copy it was.
        let mut manifest = AntigravityManifest::default();
        manifest.unreadable_since_ms.insert("copied".to_string(), 1);
        save_antigravity_manifest(&manifest).unwrap();
        first.1.execute_batch("BEGIN EXCLUSIVE").unwrap();
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
        assert_eq!(waiting().keys().collect::<Vec<_>>(), [&first.0]);
        assert!(waiting()[&first.0] > 1);

        let mut manifest = load_antigravity_manifest().unwrap();
        manifest.unreadable_since_ms.insert(first.0.clone(), 1);
        save_antigravity_manifest(&manifest).unwrap();
        assert_eq!(sync_and_count(&connections, &seen), (1, 1));

        first.1.execute_batch("ROLLBACK").unwrap();
        second.1.execute_batch("BEGIN EXCLUSIVE").unwrap();
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
        assert_eq!(waiting().keys().collect::<Vec<_>>(), [&second.0]);
        assert!(waiting()[&second.0] > 1);

        // Its own time still runs out.
        let mut manifest = load_antigravity_manifest().unwrap();
        manifest.unreadable_since_ms.insert(second.0.clone(), 1);
        save_antigravity_manifest(&manifest).unwrap();
        assert_eq!(sync_and_count(&connections, &seen), (1, 1));
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
    }

    #[test]
    #[serial]
    fn a_server_cannot_answer_for_the_copy_of_another_app() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let conversations =
            |surface: &str| temp.path().join(format!(".gemini/{surface}/conversations"));
        write_conversation_database(
            &conversations("antigravity").join("shared.db"),
            &[readable_generation()],
        );
        let export = conversations("antigravity-ide").join("shared.pb");
        fs::create_dir_all(export.parent().unwrap()).unwrap();
        fs::write(&export, b"first").unwrap();
        // The desktop app lists the newer conversation, so it is preferred.
        let (desktop, _, desktop_seen) =
            serve_history("antigravity", &[("common", 1), ("desktop", 2)], 2_000);
        let (ide, ide_history, ide_seen) =
            serve_history("antigravity-ide", &[("common", 1), ("ide", 3)], 1_000);

        // Alone, the desktop app has nothing the scanner does not read already.
        assert_eq!(sync_from(&[&desktop]), 1);
        assert_eq!(sync_from(&[&desktop]), 1, "the IDE may start any time");
        assert_eq!(exported_responses(), responses(&[]));

        assert_eq!(sync_from(&[&desktop, &ide]), 1);
        assert_eq!(exported_responses(), responses(&["common", "ide"]));
        assert_eq!(metadata_requests(&desktop_seen), 0);
        assert_eq!(metadata_requests(&ide_seen), 1);
        assert_eq!(sync_from(&[&desktop, &ide]), 0);

        // New turns in the IDE wait for its server and keep the earlier export.
        ide_history.lock().unwrap().push(("later", 4));
        fs::write(&export, b"another turn").unwrap();
        assert_eq!(sync_from(&[&desktop]), 1);
        assert_eq!(exported_responses(), responses(&["common", "ide"]));
        assert_eq!(sync_from(&[&desktop, &ide]), 1);
        assert_eq!(exported_responses(), responses(&["common", "ide", "later"]));
        assert_eq!(metadata_requests(&desktop_seen), 0);
        assert_eq!(sync_from(&[]), 0);
    }

    #[test]
    #[serial]
    fn different_histories_of_one_conversation_are_combined() {
        for together in [true, false] {
            let temp = tempfile::tempdir().unwrap();
            let _env = TestEnvGuard::redirect_to(temp.path());
            let export = |surface: &str| {
                temp.path()
                    .join(format!(".gemini/{surface}/conversations/shared.pb"))
            };
            for (surface, contents) in [("antigravity", "desktop"), ("antigravity-ide", "ide")] {
                fs::create_dir_all(export(surface).parent().unwrap()).unwrap();
                fs::write(export(surface), contents).unwrap();
            }
            let (desktop, desktop_history, desktop_seen) =
                serve_history("antigravity", &[("common", 1), ("desktop", 2)], 2_000);
            let (ide, _, ide_seen) =
                serve_history("antigravity-ide", &[("common", 1), ("ide", 3)], 1_000);

            if together {
                assert_eq!(sync_from(&[&desktop, &ide]), 1);
            } else {
                assert_eq!(sync_from(&[&desktop]), 1);
                assert_eq!(exported_responses(), responses(&["common", "desktop"]));
                assert_eq!(sync_from(&[&desktop]), 1, "the IDE has its own copy");
                assert_eq!(metadata_requests(&desktop_seen), 1, "asked once");
                assert_eq!(sync_from(&[&ide]), 1);
            }
            let both = responses(&["common", "desktop", "ide"]);
            assert_eq!(exported_responses(), both, "together={together}");
            assert_eq!(metadata_requests(&desktop_seen), 1);
            assert_eq!(metadata_requests(&ide_seen), 1);
            assert_eq!(sync_from(&[&desktop, &ide]), 0);

            // A change to one copy does not need the other app.
            desktop_history.lock().unwrap().push(("later", 4));
            fs::write(export("antigravity"), "another turn").unwrap();
            assert_eq!(sync_from(&[&desktop]), 1);
            assert_eq!(
                exported_responses(),
                responses(&["common", "desktop", "ide", "later"])
            );
            assert_eq!(sync_from(&[]), 0);
        }
    }

    #[test]
    #[serial]
    fn a_failing_server_keeps_its_own_copy_pending() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        for surface in ["antigravity", "antigravity-ide"] {
            let conversations = temp.path().join(format!(".gemini/{surface}/conversations"));
            fs::create_dir_all(&conversations).unwrap();
            fs::write(conversations.join("shared.pb"), surface).unwrap();
        }
        let (desktop, _, _) = serve_history("antigravity", &[("desktop", 2)], 2_000);
        let (ide, _, _) = serve_history("antigravity-ide", &[("ide", 3)], 1_000);
        let (port, _) = serve_rpc_requests(|method, _| match method {
            "GetAllCascadeTrajectories" => Some((200, r#"{"cascadeTrajectories":[]}"#.into())),
            _ => Some((500, "broken".into())),
        });
        let broken = app_server(port, "antigravity-ide");

        let result = sync_antigravity_cache_with_connections(&[desktop.clone(), broken], true);
        assert!(result.partial, "{result:?}");
        assert_eq!((result.sessions, result.failed_sessions), (1, 1));
        assert_eq!(exported_responses(), responses(&["desktop"]));
        assert_eq!(sync_from(&[&desktop, &ide]), 1);
        assert_eq!(exported_responses(), responses(&["desktop", "ide"]));
        assert_eq!(sync_from(&[]), 0);
    }

    #[test]
    #[serial]
    fn an_answer_given_before_the_budget_ran_out_is_kept() {
        static CLOCK_START: OnceLock<Instant> = OnceLock::new();
        static ELAPSED_MS: AtomicUsize = AtomicUsize::new(0);
        fn clock() -> Instant {
            *CLOCK_START.get_or_init(Instant::now)
                + Duration::from_millis(ELAPSED_MS.load(Ordering::SeqCst) as u64)
        }
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        for surface in ["antigravity", "antigravity-ide"] {
            let conversations = temp.path().join(format!(".gemini/{surface}/conversations"));
            fs::create_dir_all(&conversations).unwrap();
            fs::write(conversations.join("shared.pb"), surface).unwrap();
            fs::write(conversations.join("waiting.pb"), surface).unwrap();
            let file = fs::File::options()
                .write(true)
                .open(conversations.join("waiting.pb"))
                .unwrap();
            file.set_modified(UNIX_EPOCH + Duration::from_secs(1))
                .unwrap();
        }
        // The first answer uses up the time of the one after it.
        let (port, seen) = serve_rpc_requests(|method, _| match method {
            "GetAllCascadeTrajectories" => Some((200, r#"{"cascadeTrajectories":[]}"#.into())),
            "GetCascadeTrajectoryGeneratorMetadata" => {
                ELAPSED_MS.store(200, Ordering::SeqCst);
                Some((200, timestamped_test_metadata(10, 5)))
            }
            _ => None,
        });
        let desktop = app_server(port, "antigravity");
        let (ide, _, ide_seen) = serve_history("antigravity-ide", &[("ide", 3)], 0);

        let outcome = sync_antigravity_cache_impl_with_deadline(
            &[desktop.clone(), ide.clone()],
            true,
            Some(SyncDeadline::with_clock(Duration::from_millis(100), clock)),
        )
        .unwrap();
        assert!(outcome.budget_exhausted && outcome.partial_error.is_none());
        assert_eq!((outcome.synced_sessions, outcome.deferred_sessions), (1, 2));
        assert_eq!(exported_responses(), responses(&["response-1"]));
        let manifest = load_antigravity_manifest().unwrap();
        assert_eq!(manifest.rpc_sources["shared"].len(), 1);
        assert_eq!(metadata_requests(&ide_seen), 0);

        assert_eq!(sync_from(&[&desktop, &ide]), 1);
        assert_eq!(exported_responses(), responses(&["response-1", "ide"]));
        assert_eq!(metadata_requests(&seen), 2, "one for each conversation");
        assert_eq!(sync_from(&[]), 0);
    }

    #[test]
    #[serial]
    fn a_damaged_export_of_several_copies_is_requested_in_full() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        for surface in ["antigravity", "antigravity-ide"] {
            let conversations = temp.path().join(format!(".gemini/{surface}/conversations"));
            fs::create_dir_all(&conversations).unwrap();
            fs::write(conversations.join("shared.pb"), surface).unwrap();
        }
        let (desktop, _, _) = serve_history("antigravity", &[("desktop", 2)], 2_000);
        let (ide, _, _) = serve_history("antigravity-ide", &[("ide", 3)], 1_000);
        sync_from(&[&desktop]);
        let export = get_antigravity_sessions_dir()
            .unwrap()
            .join(format!("{}.jsonl", session_artifact_file_stem("shared")));
        fs::write(&export, "damaged").unwrap();
        assert_eq!(sync_from(&[&desktop]), 1);
        assert_eq!(exported_responses(), responses(&["desktop"]));
        sync_from(&[&ide]);
        fs::write(&export, "damaged").unwrap();
        assert_eq!(sync_from(&[&desktop, &ide]), 1);
        assert_eq!(exported_responses(), responses(&["desktop", "ide"]));
        assert_eq!(sync_from(&[]), 0);
    }

    #[test]
    #[serial]
    fn an_earlier_export_does_not_speak_for_several_copies() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let export = temp
            .path()
            .join(".gemini/antigravity-ide/conversations/shared.pb");
        fs::create_dir_all(export.parent().unwrap()).unwrap();
        fs::write(&export, b"ide").unwrap();
        let (ide, _, seen) = serve_history("antigravity-ide", &[("ide", 3)], 1_000);
        sync_from(&[&ide]);
        let path = get_antigravity_manifest_path().unwrap();
        let mut earlier = serde_json::to_value(load_antigravity_manifest().unwrap()).unwrap();
        earlier.as_object_mut().unwrap().remove("rpcSources");
        earlier["sessions"][0]["historicalRpcReusable"] = true.into();
        earlier["sessions"][0]["lastModifiedMs"] = modified_ms(&export).unwrap().into();
        fs::write(&path, earlier.to_string()).unwrap();
        assert_eq!(sync_from(&[]), 0);

        write_conversation_database(
            &temp
                .path()
                .join(".gemini/antigravity/conversations/shared.db"),
            &[readable_generation()],
        );
        fs::write(&path, earlier.to_string()).unwrap();
        assert_eq!(sync_from(&[&ide]), 1);
        assert_eq!(metadata_requests(&seen), 2);
        assert_eq!(sync_from(&[]), 0);
    }

    /// Input tokens, time, fallback time and response ID.
    type CombinedRow = (u64, Option<i64>, Option<i64>, Option<String>);

    /// Combine histories of (input, timestamp, response ID) rows, the first as a
    /// server's answer and the second as the stored export.
    fn combine(
        answer: &[(u64, Option<i64>, Option<&str>)],
        export: &[(u64, Option<i64>, Option<&str>)],
    ) -> Vec<CombinedRow> {
        let contents = |rows: &[(u64, Option<i64>, Option<&str>)]| -> String {
            rows.iter()
                .map(|(input, timestamp, id)| {
                    let row = serde_json::json!({
                        "type": "usage", "input": input, "timestamp": timestamp, "responseId": id,
                    });
                    format!("{{\"type\":\"session_meta\"}}\n{row}\n")
                })
                .collect()
        };
        let artifact = SessionArtifact {
            contents: contents(answer),
            uses_file_mtime: false,
            can_reuse_rpc: true,
            last_modified_ms: Some(ANSWERED),
            artifact_hash: None,
        };
        let merged = merge_histories(vec![artifact], Some((contents(export), EXPORTED)))
            .unwrap()
            .unwrap();
        assert!(!merged.uses_file_mtime);
        assert_eq!(merged.artifact_hash, Some(artifact_hash(&merged.contents)));
        let mut rows: Vec<_> = cached_artifact_usage_lines(merged.contents.as_bytes())
            .map(|row| {
                (
                    row["input"].as_u64().unwrap(),
                    row["timestamp"].as_i64(),
                    row["fallbackTimestamp"].as_i64(),
                    row["responseId"].as_str().map(str::to_string),
                )
            })
            .collect();
        rows.sort();
        rows
    }

    const DAY: i64 = 24 * 60 * 60 * 1000;
    const EXPORTED: i64 = 1_700_000_000_000;
    const ANSWERED: i64 = EXPORTED + 3 * DAY;

    #[test]
    fn combined_histories_keep_equal_attempts_from_different_days() {
        let monday = [(30, Some(EXPORTED - DAY), None)];
        let thursday = [(30, Some(EXPORTED + 2 * DAY), None)];
        for (answer, export) in [(&monday, &thursday), (&thursday, &monday)] {
            assert_eq!(
                combine(answer, export),
                [
                    (30, Some(EXPORTED - DAY), None, None),
                    (30, Some(EXPORTED + 2 * DAY), None, None)
                ]
            );
        }
        // Without a time, the age of the export still rules out the later one.
        assert_eq!(
            combine(&thursday, &[(30, None, None)]),
            [
                (30, None, Some(EXPORTED), None),
                (30, Some(EXPORTED + 2 * DAY), None, None)
            ]
        );
        let repeated = [monday[0], monday[0]];
        assert_eq!(combine(&repeated, &monday).len(), 2);
        assert_eq!(combine(&monday, &repeated).len(), 2);
    }

    #[test]
    fn an_attempt_counts_once_when_one_history_lacks_its_id_or_time() {
        let time = Some(EXPORTED - DAY);
        let full = (30, time, Some("a"));
        for partial in [(30, time, None), (30, None, Some("a")), (30, None, None)] {
            for (answer, export) in [(full, partial), (partial, full)] {
                assert_eq!(
                    combine(&[answer], &[export]),
                    [(30, time, None, Some("a".to_string()))],
                    "{answer:?} {export:?}"
                );
            }
        }
        // Each row pairs with the one it can be, whichever comes first.
        let named = [(30, time, Some("a")), (30, time, Some("b"))];
        let mixed = [(30, time, None), (30, time, Some("b"))];
        let reversed = [mixed[1], mixed[0]];
        for other in [mixed, reversed] {
            assert_eq!(combine(&named, &other).len(), 2);
            assert_eq!(combine(&other, &named).len(), 2);
        }
        let other_id = [(30, time, Some("c"))];
        assert_eq!(combine(&named, &other_id).len(), 3);
        assert_eq!(combine(&other_id, &named).len(), 3);
    }

    #[test]
    fn answers_of_several_servers_combine_in_any_order() {
        let artifact = |input: u64| SessionArtifact {
            contents: format!("{{\"type\":\"usage\",\"input\":{input},\"responseId\":\"a\"}}\n"),
            uses_file_mtime: true,
            can_reuse_rpc: true,
            last_modified_ms: Some(ANSWERED),
            artifact_hash: None,
        };
        let server = enrichment_test_connection(1);
        let combined = [[1, 2], [2, 1]].map(|inputs| {
            let answers = SessionAnswers {
                artifacts: inputs
                    .into_iter()
                    .map(|input| (&server, artifact(input)))
                    .collect(),
                asked: BTreeSet::new(),
                error: None,
            };
            let merged = merge_histories(answers.into_artifacts(), None).unwrap();
            merged.unwrap().contents
        });
        assert_eq!(combined[0], combined[1]);
        assert_eq!(combined[0].lines().count(), 1);
    }

    /// An app's server with one attempt of 30 tokens in `shared`, which has neither
    /// a time nor an ID.
    fn serve_undated(surface: &str, last_modified: Option<i64>) -> AntigravityConnection {
        let (port, _) = serve_rpc_requests(move |method, _| match method {
            "GetAllCascadeTrajectories" => Some((
                200,
                match last_modified {
                    Some(time) => serde_json::json!({"cascadeTrajectories": [
                        {"cascadeId": "shared", "lastModifiedTime": time}
                    ]}),
                    None => serde_json::json!({"cascadeTrajectories": []}),
                }
                .to_string(),
            )),
            "GetCascadeTrajectoryGeneratorMetadata" => Some((
                200,
                serde_json::json!({"generatorMetadata": [{"chatModel": {
                    "responseModel": "gemini-3.7-flash",
                    "retryInfos": [{"usage": {"inputTokens": 30}}]
                }}]})
                .to_string(),
            )),
            "GetCascadeTrajectory" => Some((200, r#"{"trajectory":{"steps":[]}}"#.into())),
            _ => None,
        });
        app_server(port, surface)
    }

    /// How many rows of `shared` have a time, and the tokens and day of the rest.
    fn undated_usage() -> (usize, Vec<(i64, i64)>) {
        let path = get_antigravity_sessions_dir()
            .unwrap()
            .join(format!("{}.jsonl", session_artifact_file_stem("shared")));
        // The day is only a fallback, so the row still counts as undated.
        let (dated, undated) =
            tm_core::sessions::antigravity::parse_antigravity_file_partitioned(&path);
        let undated = undated.iter();
        let undated = undated.map(|row| (row.tokens.input, row.timestamp));
        (dated.len(), undated.collect())
    }

    #[test]
    #[serial]
    fn undated_usage_keeps_its_day_when_another_history_is_added() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let export = |surface: &str| {
            temp.path()
                .join(format!(".gemini/{surface}/conversations/shared.pb"))
        };
        for surface in ["antigravity", "antigravity-ide"] {
            fs::create_dir_all(export(surface).parent().unwrap()).unwrap();
            fs::write(export(surface), surface).unwrap();
        }
        let ide = serve_undated("antigravity-ide", Some(EXPORTED));
        let (desktop, history, _) =
            serve_history("antigravity", &[("desktop", 2)], ANSWERED as u64);

        sync_from(&[&ide]);
        assert_eq!(undated_usage(), (0, vec![(30, EXPORTED)]));
        sync_from(&[&desktop]);
        assert_eq!(undated_usage(), (1, vec![(30, EXPORTED)]));
        history.lock().unwrap().push(("later", 3));
        fs::write(export("antigravity"), "another turn").unwrap();
        sync_from(&[&desktop]);
        assert_eq!(undated_usage(), (2, vec![(30, EXPORTED)]));
    }

    #[test]
    #[serial]
    fn servers_running_together_date_their_own_undated_usage() {
        // Without a listing, the time of the app's own file counts.
        for listed in [true, false] {
            let temp = tempfile::tempdir().unwrap();
            let _env = TestEnvGuard::redirect_to(temp.path());
            for (surface, time) in [("antigravity", ANSWERED), ("antigravity-ide", EXPORTED)] {
                let conversations = temp.path().join(format!(".gemini/{surface}/conversations"));
                fs::create_dir_all(&conversations).unwrap();
                let export = conversations.join("shared.pb");
                fs::write(&export, surface).unwrap();
                let file = fs::File::options().write(true).open(&export).unwrap();
                let time = UNIX_EPOCH + Duration::from_millis(time as u64);
                file.set_modified(time).unwrap();
            }
            let ide = serve_undated("antigravity-ide", listed.then_some(EXPORTED));
            // An equal attempt of the other app, three days later.
            let thursday = serde_json::json!({"generatorMetadata": [{"chatModel": {
                "responseModel": "gemini-3.7-flash",
                "retryInfos": [{"usage": {"inputTokens": 30, "createdAt": ANSWERED}}]
            }}]})
            .to_string();
            let (port, _) = serve_rpc_requests(move |method, _| match method {
                "GetAllCascadeTrajectories" => Some((
                    200,
                    serde_json::json!({"cascadeTrajectories": [
                        {"cascadeId": "shared", "lastModifiedTime": ANSWERED}
                    ]})
                    .to_string(),
                )),
                "GetCascadeTrajectoryGeneratorMetadata" => Some((200, thursday.clone())),
                _ => None,
            });
            let desktop = app_server(port, "antigravity");

            assert_eq!(sync_from(&[&desktop, &ide]), 1);
            assert_eq!(
                undated_usage(),
                (1, vec![(30, EXPORTED)]),
                "listed={listed}"
            );
            assert_eq!(sync_from(&[]), 0);
        }
    }

    /// Combine a stored export with an answer, and read the result as the scanner
    /// does: the rows with a time, those without and those of the v1 accounting.
    fn scan_combined(answer: &str, export: &str) -> [Vec<(i64, tm_core::TokenBreakdown)>; 3] {
        let artifact = SessionArtifact {
            contents: answer.to_string(),
            uses_file_mtime: false,
            can_reuse_rpc: true,
            last_modified_ms: Some(ANSWERED),
            artifact_hash: None,
        };
        let merged = merge_histories(vec![artifact], Some((export.to_string(), EXPORTED)))
            .unwrap()
            .unwrap();
        let file = tempfile::NamedTempFile::new().unwrap();
        fs::write(file.path(), merged.contents).unwrap();
        let (dated, undated, v1, _) =
            tm_core::sessions::antigravity::parse_antigravity_file_with_v1_partitioned(file.path());
        [dated, undated, v1].map(|rows| {
            rows.into_iter()
                .map(|row| (row.timestamp, row.tokens))
                .collect()
        })
    }

    fn tokens(input: i64, output: i64, reasoning: i64) -> tm_core::TokenBreakdown {
        tm_core::TokenBreakdown {
            input,
            output,
            reasoning,
            ..Default::default()
        }
    }

    const ANSWER: &str = r#"{"type":"session_meta","sessionId":"s","modelId":"m","timestamp":null,"version":2}
{"type":"usage","sessionId":"s","modelId":"m","timestamp":1700259200000,"input":5,"output":5,"reasoning":0,"v":2}
"#;

    #[test]
    fn the_time_of_a_generation_stays_a_fallback_when_histories_combine() {
        let time = EXPORTED - 2 * DAY;
        let export = format!(
            r#"{{"type":"session_meta","sessionId":"s","modelId":"m","timestamp":{time}}}
{{"type":"usage","sessionId":"s","timestamp":null,"input":30,"output":4,"reasoning":1}}
"#
        );
        let [dated, undated, v1] = scan_combined(ANSWER, &export);
        assert_eq!(dated, [(ANSWERED, tokens(5, 5, 0))]);
        assert_eq!(undated, [(time, tokens(30, 3, 1))]);
        assert_eq!(v1, [(ANSWERED, tokens(5, 5, 0))]);

        // It still identifies the attempt, and tells it from one on another day.
        let answer = |time: i64| {
            format!(
                r#"{{"type":"usage","sessionId":"s","modelId":"m","timestamp":{time},"input":30,"output":3,"reasoning":1,"v":2}}"#
            )
        };
        let [dated, undated, _] = scan_combined(&answer(time), &export);
        assert_eq!(dated, [(time, tokens(30, 3, 1))]);
        assert!(undated.is_empty());
        let [dated, undated, _] = scan_combined(&answer(time - DAY), &export);
        assert_eq!((dated.len(), undated.len()), (1, 1));
    }

    #[test]
    fn an_early_export_matches_an_attempt_without_its_reasoning_in_the_output() {
        let time = EXPORTED - DAY;
        let legacy = format!(
            r#"{{"type":"usage","sessionId":"s","modelId":"m","timestamp":{time},"input":30,"output":4,"reasoning":1}}"#
        );
        let current = format!(
            r#"{{"type":"usage","sessionId":"s","modelId":"m","timestamp":{time},"input":30,"output":3,"reasoning":1,"v":2}}"#
        );
        for (answer, export) in [(&legacy, &current), (&current, &legacy)] {
            let [dated, undated, v1] = scan_combined(answer, export);
            assert_eq!(dated, [(time, tokens(30, 3, 1))]);
            assert!(undated.is_empty());
            assert_eq!(v1, [(time, tokens(30, 4, 1))]);
        }
        // Below the newer `session_meta` of another row, it still counts the same.
        let [dated, _, v1] = scan_combined(ANSWER, &legacy);
        assert_eq!(
            dated,
            [(ANSWERED, tokens(5, 5, 0)), (time, tokens(30, 3, 1))]
        );
        assert_eq!(v1[1], (time, tokens(30, 4, 1)));
    }

    #[test]
    #[serial]
    fn copies_with_the_same_size_and_time_are_covered_separately() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let time = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        for surface in ["antigravity", "antigravity-ide"] {
            let conversations = temp.path().join(format!(".gemini/{surface}/conversations"));
            fs::create_dir_all(&conversations).unwrap();
            let export = conversations.join("shared.pb");
            fs::write(&export, b"same size").unwrap();
            let file = fs::File::options().write(true).open(&export).unwrap();
            file.set_modified(time).unwrap();
        }
        let (desktop, _, _) = serve_history("antigravity", &[("desktop", 2)], 2_000);
        let (ide, _, _) = serve_history("antigravity-ide", &[("ide", 3)], 1_000);

        assert_eq!(sync_from(&[&desktop]), 1);
        assert_eq!(sync_from(&[&desktop]), 1, "the IDE has not answered");
        assert_eq!(sync_from(&[&desktop, &ide]), 1);
        assert_eq!(exported_responses(), responses(&["desktop", "ide"]));
        assert_eq!(sync_from(&[]), 0);
    }

    #[test]
    #[serial]
    fn servers_that_are_gone_are_forgotten() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let conversations = temp.path().join(".gemini/antigravity-ide/conversations");
        fs::create_dir_all(&conversations).unwrap();
        fs::write(conversations.join("shared.pb"), b"ide").unwrap();
        let (running, _, seen) = serve_history("antigravity", &[("desktop", 2)], 2_000);
        let restarted = |pid: u32| AntigravityConnection {
            pid,
            fingerprint: format!("pid:{pid}"),
            ..running.clone()
        };
        for pid in 10..13 {
            sync_from(&[&running, &restarted(pid)]);
            let asked = &load_antigravity_manifest().unwrap().servers_asked["shared"];
            let expected = [running.fingerprint.clone(), format!("pid:{pid}")];
            assert_eq!(asked.servers, BTreeSet::from(expected));
        }
        let requests = metadata_requests(&seen);
        sync_from(&[&running, &restarted(12)]);
        assert_eq!(metadata_requests(&seen), requests, "both were asked");
        sync_from(&[&running]);
        assert_eq!(metadata_requests(&seen), requests);
    }

    #[test]
    #[serial]
    fn the_history_of_a_backup_is_added_to_and_never_replaced() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let backup = temp
            .path()
            .join(".gemini/antigravity-backup/conversations/shared.pb");
        fs::create_dir_all(backup.parent().unwrap()).unwrap();
        fs::write(&backup, b"first").unwrap();
        let (ide, _, _) = serve_history("antigravity-ide", &[("common", 1), ("ide", 3)], 1_000);
        let (desktop, _, _) = serve_history("antigravity", &[("common", 1), ("desktop", 2)], 2_000);
        sync_from(&[&ide]);
        assert_eq!(exported_responses(), responses(&["common", "ide"]));
        fs::write(&backup, b"restored").unwrap();
        sync_from(&[&desktop]);
        assert_eq!(
            exported_responses(),
            responses(&["common", "desktop", "ide"])
        );
        assert_eq!(sync_from(&[]), 0);
    }

    #[test]
    #[serial]
    fn a_server_names_the_directory_of_its_app() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let gemini = temp.path().join(".gemini");
        let elsewhere = temp.path().join("Jane Doe").join(".gemini");
        for directory in [&gemini, &elsewhere] {
            fs::create_dir_all(directory.join("antigravity-ide")).unwrap();
        }
        let expected = Some(gemini.join("antigravity-ide"));
        for command in [
            "language_server --app_data_dir antigravity-ide --port 1",
            "language_server --app_data_dir=antigravity-ide",
            r#"language_server --app_data_dir "antigravity-ide""#,
        ] {
            assert_eq!(server_data_dir(command), expected, "{command}");
        }
        let command = format!(
            r#"language_server --gemini_dir "{}" --app_data_dir antigravity-ide"#,
            elsewhere.display()
        );
        assert_eq!(
            server_data_dir(&command),
            Some(elsewhere.join("antigravity-ide"))
        );
        for command in [
            "language_server --port 1",
            "language_server --app_data_dir missing",
            "language_server --gemini_dir /cut off --app_data_dir antigravity-ide",
        ] {
            assert_eq!(server_data_dir(command), None, "{command}");
        }
    }

    #[test]
    #[serial]
    fn a_readable_database_does_not_hide_an_export_in_another_root() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let root = |surface: &str| temp.path().join(".gemini").join(surface);
        let (port, seen) = serve_rpc_requests(move |method, _| match method {
            "GetAllCascadeTrajectories" => Some((200, r#"{"cascadeTrajectories":[]}"#.into())),
            "GetCascadeTrajectoryGeneratorMetadata" => {
                Some((200, timestamped_test_metadata(10, 5)))
            }
            _ => None,
        });
        let connections = [app_server(port, "antigravity")];
        for (id, readable, exported) in [
            ("cli", "antigravity-cli", "antigravity"),
            ("backup", "antigravity", "antigravity-backup"),
        ] {
            let database = root(readable).join(format!("conversations/{id}.db"));
            write_conversation_database(&database, &[readable_generation()]);
            let brain = root(readable).join("brain").join(id);
            fs::create_dir_all(&brain).unwrap();
            // One beside the database itself is an older form of it.
            fs::write(database.with_extension("pb"), b"older").unwrap();
            assert_eq!(sync_and_count(&connections, &seen), (0, 0), "{id}");

            let export = root(exported).join(format!("conversations/{id}.pb"));
            fs::create_dir_all(export.parent().unwrap()).unwrap();
            fs::write(&export, b"first").unwrap();
            assert_eq!(sync_and_count(&connections, &seen), (1, 1), "{id}");
            assert_eq!(cached_input(id), Some(10));
            assert_eq!(sync_and_count(&connections, &seen), (0, 0), "{id}");
            fs::write(&export, b"another turn").unwrap();
            assert_eq!(sync_and_count(&connections, &seen), (1, 1), "{id}");
            assert_eq!(sync_and_count(&connections, &seen), (0, 0), "{id}");

            // What happens around the readable copy is the scanner's concern.
            write_conversation_database(&database, &[readable_generation()]);
            fs::write(brain.join("plan.md"), b"plan").unwrap();
            assert_eq!(sync_and_count(&connections, &seen), (0, 0), "{id}");
        }
    }

    #[cfg(unix)]
    #[test]
    #[serial]
    fn a_link_to_another_file_of_the_same_size_and_age_is_requested_again() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let root = temp.path().join(".gemini/antigravity");
        let conversations = root.join("conversations");
        fs::create_dir_all(&conversations).unwrap();
        fs::create_dir_all(root.join("brain")).unwrap();
        let time = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let targets = ["first", "second"].map(|name| {
            let target = temp.path().join(name);
            let plans = target.join("plans");
            fs::create_dir_all(&plans).unwrap();
            drop(write_conversation_database(
                &target.join("encoded.db"),
                &[name.as_bytes().repeat(6)[..30].to_vec()],
            ));
            fs::write(target.join("encoded.pb"), &name.as_bytes()[..5]).unwrap();
            for path in [target.join("encoded.db"), target.join("encoded.pb"), plans] {
                fs::File::open(path).unwrap().set_modified(time).unwrap();
            }
            target
        });
        let links = [
            (conversations.join("database.db"), "encoded.db"),
            (conversations.join("export.pb"), "encoded.pb"),
            (root.join("brain/leftover"), "plans"),
        ];
        let point_to = |target: &Path, (link, name): &(PathBuf, &str)| {
            let _ = fs::remove_file(link);
            std::os::unix::fs::symlink(target.join(name), link).unwrap();
        };
        let (port, seen) = serve_rpc_requests(move |method, _| match method {
            "GetAllCascadeTrajectories" => Some((200, r#"{"cascadeTrajectories":[]}"#.into())),
            "GetCascadeTrajectoryGeneratorMetadata" => {
                Some((200, timestamped_test_metadata(10, 5)))
            }
            _ => None,
        });
        let connections = [enrichment_test_connection(port)];
        links.iter().for_each(|link| point_to(&targets[0], link));
        assert_eq!(sync_and_count(&connections, &seen), (1, 3));
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
        for link in &links {
            let before = source_stamp(&link.0).unwrap();
            point_to(&targets[1], link);
            let after = source_stamp(&link.0).unwrap();
            assert_ne!(before.path, after.path);
            assert_eq!(
                SourceStamp {
                    path: String::new(),
                    ..before
                },
                SourceStamp {
                    path: String::new(),
                    ..after
                },
                "only the target tells the two apart"
            );
            assert_eq!(sync_and_count(&connections, &seen), (1, 1), "{}", link.1);
            assert_eq!(sync_and_count(&connections, &seen), (0, 0), "{}", link.1);
        }
    }

    #[test]
    #[serial]
    fn repeated_sync_reuses_only_matching_session_artifacts() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::sync::Arc;

        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());
        let active_input = Arc::new(AtomicU64::new(10));
        let rpc_input = Arc::clone(&active_input);
        let summaries: Vec<Value> = ["active", "idle", "undated"]
            .iter()
            .map(|id| serde_json::json!({"cascadeId": id, "lastModifiedTime": 1700000000000_i64}))
            .collect();
        let summaries = serde_json::json!({ "cascadeTrajectories": summaries }).to_string();
        let (port, _) = serve_rpc_requests(move |method, request| match method {
            "GetAllCascadeTrajectories" => Some((200, summaries.clone())),
            "GetCascadeTrajectoryGeneratorMetadata" => {
                let metadata = match request["cascadeId"].as_str()? {
                    "active" => timestamped_test_metadata(rpc_input.load(Ordering::Relaxed), 5),
                    "idle" => timestamped_test_metadata(20, 5),
                    "undated" => metadata_needing_enrichment(),
                    _ => return None,
                };
                Some((200, metadata))
            }
            "GetCascadeTrajectory" => Some((200, r#"{"trajectory":{"steps":[]}}"#.to_string())),
            _ => None,
        });
        let connections = [enrichment_test_connection(port)];
        let sync = || {
            let result = sync_antigravity_cache_with_connections(&connections, true);
            assert!(result.synced && !result.partial, "{result:?}");
            assert_eq!(result.sessions, 3);
        };
        sync();

        let cache_dir = get_antigravity_cache_dir().unwrap();
        let manifest = load_antigravity_manifest().unwrap();
        let artifact_path = |id| {
            let entry = manifest
                .sessions
                .iter()
                .find(|entry| entry.session_id == id)
                .unwrap();
            cache_dir.join(&entry.artifact_path)
        };
        let active = artifact_path("active");
        let idle = artifact_path("idle");
        let undated = artifact_path("undated");
        let idle_usage = fs::read(&idle).unwrap();
        let initial_usage = fs::read_to_string(&active).unwrap();
        let marker = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let stamp = |path: &Path| {
            fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(marker)
                .unwrap();
        };
        let reused = |path: &Path| fs::metadata(path).unwrap().modified().unwrap() == marker;

        stamp(&active);
        stamp(&idle);
        stamp(&undated);
        // The linked file can observe an mtime change, but not an atomic replacement.
        let undated_link = temp_dir.path().join("undated-link");
        fs::hard_link(&undated, &undated_link).unwrap();
        sync();
        assert!(
            reused(&active) && reused(&idle),
            "unchanged sync rewrote a session artifact"
        );
        assert_eq!(fs::read_to_string(&active).unwrap(), initial_usage);
        assert!(
            reused(&undated) && reused(&undated_link),
            "unchanged uses_file_mtime artifact must not have its mtime bumped"
        );

        // Token changes still replace the artifact even when the RPC summary
        // and the serialized length remain unchanged.
        active_input.store(11, Ordering::Relaxed);
        sync();
        assert!(!reused(&active) && reused(&idle));
        let updated_usage = fs::read_to_string(&active).unwrap();
        assert_eq!(
            updated_usage,
            initial_usage.replace("\"input\":10", "\"input\":11")
        );
        assert_ne!(updated_usage, initial_usage);

        fs::remove_file(&active).unwrap();
        fs::write(&idle, vec![b'x'; idle_usage.len()]).unwrap();
        sync();
        assert_eq!(fs::read_to_string(&active).unwrap(), updated_usage);
        assert_eq!(fs::read(&idle).unwrap(), idle_usage);
    }

    #[test]
    #[serial]
    fn deleted_sessions_keep_cached_usage_without_failing_sync_or_blocking_live_sessions() {
        for (deleted_still_listed, missing_message) in [
            (false, "not_found: trajectory not found"),
            (true, "not_found: trajectory not found"),
            (
                false,
                "not_found: trajectory not found (error ID: 0123456789abcdef0123456789abcdef)",
            ),
            (
                true,
                "not_found: trajectory not found (error ID: 0123456789abcdef0123456789abcdef)",
            ),
            (
                false,
                "not_found: trajectory not found: not found (error ID: 0123456789abcdef0123456789abcdef)",
            ),
        ] {
            let temp_dir = tempfile::tempdir().unwrap();
            let _env = TestEnvGuard::redirect_to(temp_dir.path());
            let mut manifest = sample_manifest();
            manifest.sessions.clear();
            let mut cached = Vec::new();
            for (session_id, modified) in [("deleted-a", 3), ("deleted-b", 2), ("active", 1)] {
                let metadata: Value =
                    serde_json::from_str(&timestamped_test_metadata(10, 5)).unwrap();
                let lines = normalize_session_metadata(
                    session_id,
                    metadata["generatorMetadata"].as_array().unwrap(),
                )
                .unwrap();
                let contents = format!("{}\n", lines.join("\n"));
                let path = write_session_artifact(session_id, &contents, false, None).unwrap();
                if session_id.starts_with("deleted-") {
                    cached.push((path.clone(), contents));
                }
                manifest.sessions.push(ManifestSessionEntry {
                    session_id: session_id.to_string(),
                    artifact_path: to_relative_artifact_path(&path).unwrap(),
                    last_modified_ms: Some(modified),
                    step_count: Some(1),
                    connection_fingerprint: String::new(),
                    artifact_hash: None,
                    historical_rpc_reusable: false,
                });
            }
            save_antigravity_manifest(&manifest).unwrap();
            let mut summaries = vec![serde_json::json!({
                "cascadeId": "active", "lastModifiedTime": 1
            })];
            if deleted_still_listed {
                for (session_id, modified) in [("deleted-a", 3), ("deleted-b", 2)] {
                    summaries.push(serde_json::json!({
                        "cascadeId": session_id, "lastModifiedTime": modified
                    }));
                }
            }
            let summaries = serde_json::json!({ "cascadeTrajectories": summaries }).to_string();
            let missing_response = serde_json::json!({
                "code": "not_found", "message": missing_message
            })
            .to_string();
            let (port, seen) = serve_rpc_requests(move |method, body| match method {
                "GetAllCascadeTrajectories" => Some((200, summaries.clone())),
                "GetCascadeTrajectoryGeneratorMetadata" if body["cascadeId"] == "active" => {
                    Some((200, timestamped_test_metadata(22, 8)))
                }
                "GetCascadeTrajectoryGeneratorMetadata" => Some((404, missing_response.clone())),
                _ => None,
            });
            let connection = enrichment_test_connection(port);
            let result = sync_antigravity_cache_with_connections(&[connection], true);
            assert!(result.synced, "listed={deleted_still_listed}: {result:?}");
            assert!(!result.partial);
            assert!(result.error.is_none());
            assert_eq!(result.failed_sessions, 0);
            assert_eq!(result.sessions, 1);
            assert_eq!(result.retained_sessions, 2);
            for (path, contents) in cached {
                assert_eq!(fs::read_to_string(path).unwrap(), contents);
            }
            let saved = load_antigravity_manifest().unwrap();
            assert_eq!(saved.sessions.len(), 3);
            let mut input = 0;
            let mut output = 0;
            for session in &saved.sessions {
                let path = get_antigravity_cache_dir()
                    .unwrap()
                    .join(&session.artifact_path);
                for line in fs::read_to_string(path).unwrap().lines() {
                    let row: Value = serde_json::from_str(line).unwrap();
                    if row["type"] == "usage" {
                        input += row["input"].as_i64().unwrap();
                        output += row["output"].as_i64().unwrap();
                    }
                }
            }
            assert_eq!((input, output), (42, 18));
            assert_eq!(
                seen.lock()
                    .unwrap()
                    .iter()
                    .filter(|method| *method == "GetCascadeTrajectoryGeneratorMetadata")
                    .count(),
                if deleted_still_listed { 3 } else { 1 }
            );
        }
    }

    #[test]
    fn missing_session_classification_uses_the_actual_status_and_json_body() {
        for https in [false, true] {
            for body in [
                r#"{"code":"not_found","message":"trajectory not found"}"#,
                r#"{ "message": "not_found: trajectory not found", "code": "not_found" }"#,
                r#"{"code":"not_found","message":"trajectory not found (error ID: 0123456789abcdef0123456789abcdef)"}"#,
                r#"{"code":"not_found","message":"not_found: trajectory not found (error ID: 0123456789abcdef0123456789abcdef)"}"#,
                r#"{"code":"not_found","message":"trajectory not found: not found"}"#,
                r#"{"code":"not_found","message":"not_found: trajectory not found: not found (error ID: 0123456789abcdef0123456789abcdef)"}"#,
            ] {
                let err =
                    rpc_status_error("GetCascadeTrajectoryGeneratorMetadata", 404, body, https)
                        .context("metadata request failed");
                assert!(err.is::<SessionNotFoundError>(), "{err:#}");
                for status in [400, 401, 403, 429, 500, 503] {
                    let err = rpc_status_error(
                        "GetCascadeTrajectoryGeneratorMetadata",
                        status,
                        body,
                        https,
                    );
                    assert!(!err.is::<SessionNotFoundError>(), "{err:#}");
                }
                for method in ["GetAllCascadeTrajectories", "GetCascadeTrajectory"] {
                    let err = rpc_status_error(method, 404, body, https);
                    assert!(!err.is::<SessionNotFoundError>(), "{err:#}");
                }
            }
            for body in [
                "<html>Not Found</html>",
                "trajectory not found",
                r#"{"code":"not_found","message":"RPC route not found"}"#,
                r#"{"code":"not_found","message":"RPC route not found (error ID: 0123456789abcdef0123456789abcdef)"}"#,
                r#"{"code":"not_found","message":"trajectory not found (error ID: )"}"#,
                r#"{"code":"not_found","message":"trajectory not found: not found (error ID: )"}"#,
                r#"{"code":"internal","message":"trajectory not found"}"#,
                r#"{"code":"not_found","message":null}"#,
            ] {
                let err =
                    rpc_status_error("GetCascadeTrajectoryGeneratorMetadata", 404, body, https);
                assert!(!err.is::<SessionNotFoundError>(), "{err:#}");
            }
        }
        for failure in [
            "TLS handshake failed",
            "connection refused",
            "request timed out",
        ] {
            let err = anyhow::anyhow!(failure).context(
                r#"HTTP RPC failed with status 404: {"code":"not_found","message":"trajectory not found"}; HTTPS fallback failed"#,
            );
            assert!(!err.is::<SessionNotFoundError>(), "{err:#}");
        }
        let err = rpc_status_error("GetCascadeTrajectoryGeneratorMetadata", 500, "internal error", true)
            .context(r#"HTTP RPC failed with status 404: {"code":"not_found","message":"trajectory not found"}"#);
        assert!(!err.is::<SessionNotFoundError>(), "{err:#}");
    }

    #[test]
    #[serial]
    fn missing_session_response_breaks_consecutive_metadata_failures() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());
        let (port, _) = serve_rpc_requests(|_, _| {
            Some((
                404,
                r#"{"code":"not_found","message":"trajectory not found"}"#.to_string(),
            ))
        });
        let connection = enrichment_test_connection(port);
        let summary = TrajectorySummary {
            session_id: "deleted".to_string(),
            last_modified_ms: None,
            step_count: None,
            idle: false,
            connection_fingerprint: connection.fingerprint.clone(),
        };
        let mut budget = TrajectoryEnrichmentBudget::with_limits(Duration::from_secs(60), 2);
        budget.record_metadata_failure(&connection.fingerprint, Duration::ZERO);
        assert!(try_fetch_session_artifact(
            &summary,
            &connection,
            &mut budget,
            &mut SyncRpc::default()
        )
        .unwrap()
        .is_none());
        budget.record_metadata_failure(&connection.fingerprint, Duration::ZERO);
        assert!(budget.metadata_should_attempt(&connection.fingerprint));
        assert_eq!(
            cached_rpc_transport(connection.pid, port),
            Some(RpcTransport::PlainHttp)
        );
    }

    fn timestamped_test_metadata(input: u64, output: u64) -> String {
        serde_json::json!({
            "generatorMetadata": [{
                "chatModel": {
                    "responseModel": "gemini-3.7-flash",
                    "retryInfos": [{"usage": {
                        "inputTokens": input,
                        "outputTokens": output,
                        "createdAt": 1700000000000_i64,
                        "responseId": "response-1"
                    }}]
                }
            }]
        })
        .to_string()
    }

    #[test]
    #[serial]
    fn missing_session_does_not_hide_another_connections_failure_or_usage() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());
        let (missing_port, _) = serve_rpc_requests(|_, _| {
            Some((
                404,
                r#"{"code":"not_found","message":"trajectory not found"}"#.to_string(),
            ))
        });
        let missing = enrichment_test_connection(missing_port);
        let summary = TrajectorySummary {
            session_id: "session-a".to_string(),
            last_modified_ms: Some(1),
            step_count: Some(1),
            idle: false,
            connection_fingerprint: missing.fingerprint.clone(),
        };
        let (broken_port, _) = serve_rpc_methods(|_| None);
        let broken = enrichment_test_connection(broken_port);
        let answers = fetch_session_answers(
            &summary,
            &ListedSummaries::new(),
            vec![&missing, &broken],
            None,
            &mut TrajectoryEnrichmentBudget::new(),
            &mut SyncRpc::default(),
        );
        assert!(
            answers.error.is_some(),
            "a missing session must not mask a broken connection"
        );

        let (healthy_port, _) = serve_rpc_methods(|_| Some(timestamped_test_metadata(22, 8)));
        let healthy = enrichment_test_connection(healthy_port);
        let answers = fetch_session_answers(
            &summary,
            &ListedSummaries::new(),
            vec![&missing, &healthy],
            None,
            &mut TrajectoryEnrichmentBudget::new(),
            &mut SyncRpc::default(),
        );
        let (_, artifact) = answers
            .artifacts
            .first()
            .expect("another connection can still hold this session");
        let usage: Value = artifact
            .contents
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .find(|row| row["type"] == "usage")
            .unwrap();
        assert_eq!(usage["input"], 22);
        assert_eq!(usage["output"], 8);
    }

    #[test]
    #[serial]
    fn routing_and_server_errors_remain_failures_while_other_sessions_sync() {
        for (status, body) in [
            (404, "<html>Not Found</html>"),
            (
                404,
                r#"{"code":"not_found","message":"RPC route not found"}"#,
            ),
            (
                401,
                r#"{"code":"not_found","message":"trajectory not found"}"#,
            ),
            (403, "Forbidden"),
            (429, "upstream failed with status 404"),
            (
                500,
                r#"{"code":"not_found","message":"trajectory not found"}"#,
            ),
        ] {
            let temp_dir = tempfile::tempdir().unwrap();
            let _env = TestEnvGuard::redirect_to(temp_dir.path());
            let (port, _) = serve_rpc_requests(move |method, request| match method {
                "GetAllCascadeTrajectories" => Some((
                    200,
                    serde_json::json!({
                        "cascadeTrajectories": [
                            {"cascadeId": "unavailable", "lastModifiedTime": 2},
                            {"cascadeId": "active", "lastModifiedTime": 1}
                        ]
                    })
                    .to_string(),
                )),
                "GetCascadeTrajectoryGeneratorMetadata" if request["cascadeId"] == "active" => {
                    Some((200, timestamped_test_metadata(22, 8)))
                }
                "GetCascadeTrajectoryGeneratorMetadata" => Some((status, body.to_string())),
                _ => None,
            });
            let connection = enrichment_test_connection(port);
            let result = sync_antigravity_cache_with_connections(&[connection], true);
            assert!(!result.synced, "{status}: {result:?}");
            assert!(result.partial);
            assert!(result.error.is_some());
            assert_eq!(result.failed_sessions, 1);
            assert_eq!(result.sessions, 1);
            let manifest = load_antigravity_manifest().unwrap();
            assert_eq!(manifest.sessions.len(), 1);
            assert_eq!(manifest.sessions[0].session_id, "active");
        }
    }

    #[test]
    #[serial]
    fn sync_ignores_tempmedia_storage_and_exports_normal_sessions() {
        for with_tempmedia in [false, true] {
            let temp_dir = tempfile::tempdir().unwrap();
            let _env = TestEnvGuard::redirect_to(temp_dir.path());
            let brain = temp_dir.path().join(".gemini/antigravity/brain");
            fs::create_dir_all(brain.join("session-a")).unwrap();
            if with_tempmedia {
                fs::create_dir_all(brain.join("tempmediaStorage")).unwrap();
            }

            let metadata = metadata_needing_enrichment();
            let (port, seen) = serve_rpc_methods(move |method| match method {
                "GetAllCascadeTrajectories" => Some(r#"{"cascadeTrajectories":[]}"#.to_string()),
                "GetCascadeTrajectoryGeneratorMetadata" => Some(metadata.clone()),
                "GetCascadeTrajectory" => Some(r#"{"trajectory":{"steps":[]}}"#.to_string()),
                _ => None,
            });
            let connection = enrichment_test_connection(port);
            let result = sync_antigravity_cache_with_connections(&[connection], true);
            assert!(result.synced, "with_tempmedia={with_tempmedia}: {result:?}");
            assert!(!result.partial);
            assert_eq!(result.failed_sessions, 0);
            assert_eq!(result.sessions, 1);
            assert!(result.error.is_none());

            let manifest = load_antigravity_manifest().unwrap();
            assert_eq!(manifest.sessions.len(), 1);
            assert_eq!(manifest.sessions[0].session_id, "session-a");
            let artifact_path = get_antigravity_cache_dir()
                .unwrap()
                .join(&manifest.sessions[0].artifact_path);
            let contents = fs::read_to_string(artifact_path).unwrap();
            let usage = contents
                .lines()
                .map(|line| serde_json::from_str::<Value>(line).unwrap())
                .find(|row| row["type"] == "usage")
                .expect("the normal session must retain its usage");
            assert_eq!(usage["input"], 10);
            assert_eq!(usage["output"], 5);
            assert_eq!(
                seen.lock()
                    .unwrap()
                    .iter()
                    .filter(|method| *method == "GetCascadeTrajectoryGeneratorMetadata")
                    .count(),
                1,
                "tempmediaStorage must not trigger a metadata request"
            );
        }
    }

    #[test]
    fn trajectory_enrichment_stops_after_a_connection_keeps_failing() {
        // The regression this guards: `sync` walks every session under its
        // exclusive cache lock, and each session whose metadata lacks usage
        // timestamps used to issue a `GetCascadeTrajectory` whose error was
        // only discarded after it returned. With metadata still answering and
        // the trajectory endpoint stalling, that is one full transport timeout
        // per session with the lock held.
        let metadata = metadata_needing_enrichment();
        let (port, seen) = serve_rpc_methods(move |method| match method {
            "GetCascadeTrajectoryGeneratorMetadata" => Some(metadata.clone()),
            _ => None,
        });
        // The transport cache outlives individual tests,
        // so pin it rather than depend on which leg a recycled port last used.
        remember_rpc_transport(1, port, RpcTransport::PlainHttp);
        let connection = enrichment_test_connection(port);
        let mut budget = TrajectoryEnrichmentBudget::new();

        const SESSIONS: usize = 5;
        for index in 0..SESSIONS {
            let summary = TrajectorySummary {
                session_id: format!("session-{index}"),
                last_modified_ms: Some(1),
                step_count: Some(1),
                idle: false,
                connection_fingerprint: connection.fingerprint.clone(),
            };
            let artifact = try_fetch_session_artifact(
                &summary,
                &connection,
                &mut budget,
                &mut SyncRpc::default(),
            )
            .expect("a failed enrichment must never fail the sync")
            .expect("the session must still be written from its metadata");
            assert!(
                artifact.contents.contains(&format!("session-{index}")),
                "the metadata-derived artifact is the documented fallback: {}",
                artifact.contents
            );
        }

        let methods = seen.lock().unwrap();
        let metadata_calls = methods
            .iter()
            .filter(|method| *method == "GetCascadeTrajectoryGeneratorMetadata")
            .count();
        let trajectory_calls = methods
            .iter()
            .filter(|method| *method == "GetCascadeTrajectory")
            .count();

        assert_eq!(
            metadata_calls, SESSIONS,
            "metadata is not the optional part and must still be fetched per session"
        );
        assert_eq!(
            trajectory_calls, TRAJECTORY_ENRICHMENT_FAILURE_THRESHOLD as usize,
            "the breaker must write the connection off after \
             {TRAJECTORY_ENRICHMENT_FAILURE_THRESHOLD} consecutive failures instead of paying \
             for every one of the {SESSIONS} sessions"
        );
    }

    #[test]
    fn trajectory_enrichment_keeps_running_while_the_endpoint_answers() {
        // The breaker must not cost a healthy history its timestamps.
        let metadata = metadata_needing_enrichment();
        let trajectory = serde_json::json!({
            "trajectory": {
                "steps": [{
                    "metadata": {
                        "createdAt": "2026-08-19T06:34:26.163405500Z",
                        "modelUsage": { "responseId": "response-1", "messageId": "message-1" }
                    }
                }]
            }
        })
        .to_string();
        let (port, seen) = serve_rpc_methods(move |method| match method {
            "GetCascadeTrajectoryGeneratorMetadata" => Some(metadata.clone()),
            "GetCascadeTrajectory" => Some(trajectory.clone()),
            _ => None,
        });
        remember_rpc_transport(1, port, RpcTransport::PlainHttp);
        let connection = enrichment_test_connection(port);
        let mut budget = TrajectoryEnrichmentBudget::new();

        const SESSIONS: usize = 5;
        for index in 0..SESSIONS {
            let summary = TrajectorySummary {
                session_id: format!("session-{index}"),
                last_modified_ms: Some(1),
                step_count: Some(1),
                idle: false,
                connection_fingerprint: connection.fingerprint.clone(),
            };
            let artifact = try_fetch_session_artifact(
                &summary,
                &connection,
                &mut budget,
                &mut SyncRpc::default(),
            )
            .unwrap()
            .expect("the session must be written");
            let usage: Value = artifact
                .contents
                .lines()
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                .find(|value| value.get("type").and_then(Value::as_str) == Some("usage"))
                .expect("the artifact must carry a usage line");
            assert_eq!(
                usage.get("timestamp").and_then(Value::as_i64),
                parse_timestamp_value(&serde_json::json!("2026-08-19T06:34:26.163405500Z")),
                "an answering endpoint must keep enriching every session"
            );
        }

        let trajectory_calls = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|method| *method == "GetCascadeTrajectory")
            .count();
        assert_eq!(
            trajectory_calls, SESSIONS,
            "a working endpoint must not be rate limited by the breaker"
        );
    }

    #[test]
    fn enrichment_budget_trips_only_on_consecutive_failures() {
        let mut budget = TrajectoryEnrichmentBudget::with_limits(Duration::from_secs(60), 2);

        assert!(budget.should_attempt("a"));
        budget.record_failure("a", Duration::from_millis(1));
        assert!(
            budget.should_attempt("a"),
            "one failure is indistinguishable from a session with no trajectory"
        );

        budget.record_success("a");
        budget.record_failure("a", Duration::from_millis(1));
        assert!(
            budget.should_attempt("a"),
            "an answering connection gets its full allowance back"
        );

        budget.record_failure("a", Duration::from_millis(1));
        assert!(
            !budget.should_attempt("a"),
            "two failures in a row mean the endpoint, not the session, is broken"
        );
        assert!(
            budget.should_attempt("b"),
            "the breaker is per connection, not global"
        );
    }

    #[test]
    fn enrichment_budget_stops_every_connection_once_it_is_spent() {
        // Simulated elapsed time: the real path charges what a stalled RPC
        // actually took, and no test should spend a transport timeout to prove
        // the arithmetic.
        let mut budget = TrajectoryEnrichmentBudget::with_limits(Duration::from_secs(60), 2);

        for index in 0..6 {
            let fingerprint = format!("connection-{index}");
            assert!(
                budget.should_attempt(&fingerprint),
                "a fresh connection is attempted while budget remains"
            );
            budget.record_failure(&fingerprint, Duration::from_secs(10));
        }

        assert!(
            !budget.should_attempt("connection-6"),
            "six stalled requests at the 10s transport timeout spend the whole sync budget, \
             so a seventh connection must not be attempted either"
        );
    }

    #[test]
    #[serial]
    fn rpc_request_rejects_oversized_content_length_body() {
        let _guard = EnvVarGuard::set("TOKSCALE_ANTIGRAVITY_MAX_RPC_BODY_BYTES", "1024");
        let cap = max_rpc_body_bytes();
        let port = serve_once(vec![b'a'; 32], &format!("Content-Length: {}\r\n", cap + 1));
        let connection = AntigravityConnection {
            pid: 1,
            port,
            verify_peer: false,
            csrf_token: "abcdef0123456789abcdef0123456789".to_string(),
            fingerprint: format!("pid:1:port:{port}"),
            data_dir: None,
        };
        let err = rpc_request(&connection, "X", &serde_json::json!({})).unwrap_err();
        assert!(is_rpc_cap_error(&err), "expected cap error, got: {err:#}");
    }

    #[test]
    #[serial]
    fn read_chunked_body_rejects_oversized_accumulated_chunks() {
        let _guard = EnvVarGuard::set("TOKSCALE_ANTIGRAVITY_MAX_RPC_BODY_BYTES", "1024");
        let cap = max_rpc_body_bytes();
        let chunk_size = cap / 4 + 1;
        let mut body = Vec::new();
        for _ in 0..5 {
            body.extend_from_slice(format!("{:x}\r\n", chunk_size).as_bytes());
            body.extend(std::iter::repeat_n(b'a', chunk_size));
            body.extend_from_slice(b"\r\n");
        }
        body.extend_from_slice(b"0\r\n\r\n");
        let port = serve_once(body, "Transfer-Encoding: chunked\r\n");
        let connection = AntigravityConnection {
            pid: 1,
            port,
            verify_peer: false,
            csrf_token: "abcdef0123456789abcdef0123456789".to_string(),
            fingerprint: format!("pid:1:port:{port}"),
            data_dir: None,
        };
        let err = rpc_request(&connection, "X", &serde_json::json!({})).unwrap_err();
        assert!(is_rpc_cap_error(&err), "expected cap error, got: {err:#}");
    }

    #[test]
    #[serial]
    fn max_rpc_body_bytes_respects_env_var() {
        let _guard = EnvVarGuard::remove("TOKSCALE_ANTIGRAVITY_MAX_RPC_BODY_BYTES");
        assert_eq!(max_rpc_body_bytes(), DEFAULT_MAX_RPC_BODY_BYTES);
        assert_eq!(DEFAULT_MAX_RPC_BODY_BYTES, 128 * 1024 * 1024);

        let _guard = EnvVarGuard::set("TOKSCALE_ANTIGRAVITY_MAX_RPC_BODY_BYTES", "65536");
        assert_eq!(max_rpc_body_bytes(), 65536);

        // Non-positive or unparseable values fall back to the default.
        let _guard = EnvVarGuard::set("TOKSCALE_ANTIGRAVITY_MAX_RPC_BODY_BYTES", "0");
        assert_eq!(max_rpc_body_bytes(), DEFAULT_MAX_RPC_BODY_BYTES);

        let _guard = EnvVarGuard::set("TOKSCALE_ANTIGRAVITY_MAX_RPC_BODY_BYTES", "invalid");
        assert_eq!(max_rpc_body_bytes(), DEFAULT_MAX_RPC_BODY_BYTES);

        // usize::MAX cannot be safely incremented by readers and must fall back.
        let _guard = EnvVarGuard::set(
            "TOKSCALE_ANTIGRAVITY_MAX_RPC_BODY_BYTES",
            &usize::MAX.to_string(),
        );
        assert_eq!(max_rpc_body_bytes(), DEFAULT_MAX_RPC_BODY_BYTES);
    }

    #[test]
    fn cap_error_detected_across_error_context_chain() {
        let root = anyhow::Error::new(RpcBodyCapError {
            length: 5000,
            cap: 1024,
        });
        let wrapped = root.context("HTTPS RPC failed for Antigravity RPC GetCascadeTrajectory");
        assert!(is_rpc_cap_error(&wrapped));
        assert_eq!(
            wrapped
                .chain()
                .find_map(|c| c.downcast_ref::<RpcBodyCapError>().copied()),
            Some(RpcBodyCapError {
                length: 5000,
                cap: 1024,
            })
        );

        // Non-cap server errors containing "exceeds" or "cap" must not be misclassified.
        let server_status_err = anyhow::anyhow!(
            "Antigravity HTTPS RPC GetCascadeTrajectory failed with status 429: Rate limit quota exceeds allowed ceiling"
        );
        assert!(!is_rpc_cap_error(&server_status_err));

        let server_cap_err = anyhow::anyhow!(
            "Antigravity HTTPS RPC GetCascadeTrajectory failed with status 400: Monthly cap reached"
        );
        assert!(!is_rpc_cap_error(&server_cap_err));
    }

    #[test]
    fn enrichment_budget_does_not_trip_breaker_on_session_failure() {
        let mut budget = TrajectoryEnrichmentBudget::with_limits(Duration::from_secs(60), 2);

        assert!(budget.should_attempt("a"));
        budget.record_session_failure(Duration::from_millis(10));
        budget.record_session_failure(Duration::from_millis(10));
        budget.record_session_failure(Duration::from_millis(10));

        assert!(
            budget.should_attempt("a"),
            "session-specific failures like cap errors must not trip the connection circuit breaker"
        );
    }

    #[test]
    #[serial]
    fn cached_artifact_has_timestamps_checks_valid_usage_timestamp() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());

        assert!(!cached_artifact_has_timestamps("nonexistent-session"));

        let session_with_null = serde_json::json!({
            "type": "usage",
            "sessionId": "null-session",
            "timestamp": null,
        })
        .to_string()
            + "\n";
        write_session_artifact("null-session", &session_with_null, false, None).unwrap();
        assert!(!cached_artifact_has_timestamps("null-session"));

        let session_with_ts = serde_json::json!({
            "type": "usage",
            "sessionId": "ts-session",
            "timestamp": 1700000000000_i64,
        })
        .to_string()
            + "\n";
        write_session_artifact("ts-session", &session_with_ts, false, None).unwrap();
        assert!(cached_artifact_has_timestamps("ts-session"));
    }

    /// Runs `f` on its own thread and returns its result, or `None` if it has
    /// not returned within `timeout`. A helper that spins forever fails the
    /// test instead of hanging the whole test binary.
    fn finishes_within<T: Send + 'static>(
        timeout: Duration,
        f: impl FnOnce() -> T + Send + 'static,
    ) -> Option<T> {
        let (tx, rx) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let _ = tx.send(f());
        });
        rx.recv_timeout(timeout).ok()
    }

    #[test]
    #[serial]
    fn cached_usage_timestamps_returns_when_artifact_path_is_a_directory() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());

        // A directory at the artifact path: `File::open` succeeds on it, and
        // `BufReader::lines` then yields `Err(EISDIR)` on every call without
        // ever terminating, so skipping read errors spins forever.
        let session_id = "directory-session";
        let artifact_path = get_antigravity_sessions_dir()
            .unwrap()
            .join(format!("{}.jsonl", session_artifact_file_stem(session_id)));
        fs::create_dir_all(&artifact_path).unwrap();
        assert!(artifact_path.is_dir());

        assert!(!cached_artifact_has_timestamps(session_id));

        let timestamps = finishes_within(Duration::from_secs(3), move || {
            cached_usage_timestamps(session_id)
        })
        .expect("cached_usage_timestamps must return when the artifact path is a directory");
        assert!(timestamps.is_empty());
    }

    /// Serves `prefix`, then fails every read with the same error, the way a
    /// device or directory read keeps failing.
    struct PersistentReadError {
        prefix: std::io::Cursor<Vec<u8>>,
    }

    impl Read for PersistentReadError {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            match self.prefix.read(buf)? {
                0 => Err(std::io::Error::other("persistent read error")),
                read => Ok(read),
            }
        }
    }

    #[test]
    fn cached_artifact_usage_lines_stop_at_first_read_error() {
        let prefix = concat!(
            "{\"type\":\"usage\",\"responseId\":\"response-1\",\"timestamp\":1700000000000}\n",
            "not json\n",
            "\n",
            "{\"type\":\"model\",\"responseId\":\"response-2\"}\n",
            "{\"type\":\"usage\",\"responseId\":\"response-3\",\"timestamp\":1700000001000}\n",
        );
        let reader = BufReader::new(PersistentReadError {
            prefix: std::io::Cursor::new(prefix.as_bytes().to_vec()),
        });

        let usage = finishes_within(Duration::from_secs(3), move || {
            cached_artifact_usage_lines(reader).collect::<Vec<_>>()
        })
        .expect("reading must stop at the first persistent read error");

        let response_ids: Vec<&str> = usage
            .iter()
            .filter_map(|value| value.get("responseId").and_then(Value::as_str))
            .collect();
        assert_eq!(
            response_ids,
            ["response-1", "response-3"],
            "unparseable and non-usage lines are skipped; usage lines before the error are kept"
        );
    }

    #[test]
    #[serial]
    fn trajectory_enrichment_preserves_existing_cached_timestamps_on_failure() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());

        let session_id = "preserve-session";
        let existing_content = serde_json::json!({
            "type": "usage",
            "sessionId": session_id,
            "modelId": "gemini-3.7-flash",
            "timestamp": 1700000000000_i64,
            "input": 100,
            "output": 50,
            "cacheRead": 0,
            "cacheWrite": 0,
            "reasoning": 0,
            "responseId": "response-1",
        })
        .to_string()
            + "\n";
        let session_file =
            write_session_artifact(session_id, &existing_content, false, None).unwrap();
        assert!(session_file.exists());
        assert!(cached_artifact_has_timestamps(session_id));

        let metadata = metadata_needing_enrichment();
        let (port, _) = serve_rpc_methods(move |method| match method {
            "GetCascadeTrajectoryGeneratorMetadata" => Some(metadata.clone()),
            _ => None, // GetCascadeTrajectory fails
        });
        remember_rpc_transport(1, port, RpcTransport::PlainHttp);
        let connection = enrichment_test_connection(port);
        let mut budget = TrajectoryEnrichmentBudget::new();

        let summary = TrajectorySummary {
            session_id: session_id.to_string(),
            last_modified_ms: Some(1),
            step_count: Some(1),
            idle: false,
            connection_fingerprint: connection.fingerprint.clone(),
        };

        let artifact =
            try_fetch_session_artifact(&summary, &connection, &mut budget, &mut SyncRpc::default())
                .unwrap()
                .expect("enrichment failure must still regenerate the artifact");
        let usage: Vec<Value> = artifact
            .contents
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .filter(|value| value.get("type").and_then(Value::as_str) == Some("usage"))
            .collect();
        assert_eq!(usage.len(), 1, "{}", artifact.contents);
        assert_eq!(usage[0]["responseId"], "response-1");
        assert_eq!(
            usage[0]["timestamp"], 1700000000000_i64,
            "the cached timestamp must survive rather than reset to null"
        );
    }

    #[test]
    #[serial]
    fn trajectory_enrichment_failure_keeps_cached_timestamps_and_admits_new_usage() {
        // Session growth under a persistent enrichment failure. The cache
        // holds r1 with an enriched timestamp; the session has since gained
        // r2, which carries its own timestamp in metadata. r1 still asks for
        // enrichment, and the trajectory is over the RPC body cap, so the
        // enrichment fails on every sync without tripping the connection
        // breaker. Freezing the whole cached artifact in that state drops r2
        // forever; regenerating from metadata alone resets r1 to null. Both
        // must come out, each exactly once, on every sync.
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());
        let _cap = EnvVarGuard::set("TOKSCALE_ANTIGRAVITY_MAX_RPC_BODY_BYTES", "1024");

        let session_id = "growing-session";
        let cached_content = serde_json::json!({
            "type": "usage",
            "sessionId": session_id,
            "modelId": "gemini-3.7-flash",
            "timestamp": 1700000000000_i64,
            "input": 10,
            "output": 5,
            "cacheRead": 0,
            "cacheWrite": 0,
            "reasoning": 0,
            "responseId": "response-1",
        })
        .to_string()
            + "\n";
        write_session_artifact(session_id, &cached_content, false, None).unwrap();

        let metadata = serde_json::json!({
            "generatorMetadata": [{
                "chatModel": {
                    "responseModel": "gemini-3.7-flash",
                    "retryInfos": [
                        {
                            "usage": {
                                "inputTokens": 10,
                                "outputTokens": 5,
                                "responseId": "response-1",
                                "messageId": "message-1"
                            }
                        },
                        {
                            "usage": {
                                "inputTokens": 20,
                                "outputTokens": 8,
                                "responseId": "response-2",
                                "messageId": "message-2",
                                "createdAt": 1700000100000_i64
                            }
                        }
                    ]
                }
            }]
        })
        .to_string();
        // Past the 1024-byte cap pinned above, so GetCascadeTrajectory fails
        // with RpcBodyCapError rather than a transport error.
        let oversized_trajectory = format!(
            r#"{{"trajectory":{{"steps":[],"padding":"{}"}}}}"#,
            "x".repeat(4096)
        );
        let (port, seen) = serve_rpc_methods(move |method| match method {
            "GetCascadeTrajectoryGeneratorMetadata" => Some(metadata.clone()),
            "GetCascadeTrajectory" => Some(oversized_trajectory.clone()),
            _ => None,
        });
        remember_rpc_transport(1, port, RpcTransport::PlainHttp);
        let connection = enrichment_test_connection(port);
        let mut budget = TrajectoryEnrichmentBudget::new();
        let summary = TrajectorySummary {
            session_id: session_id.to_string(),
            last_modified_ms: Some(2),
            step_count: Some(2),
            idle: false,
            connection_fingerprint: connection.fingerprint.clone(),
        };

        for round in 1..=2 {
            let artifact = try_fetch_session_artifact(
                &summary,
                &connection,
                &mut budget,
                &mut SyncRpc::default(),
            )
            .unwrap()
            .unwrap_or_else(|| {
                panic!("round {round}: a grown session must still produce an artifact")
            });
            let usage: Vec<(Option<String>, Option<i64>)> = artifact
                .contents
                .lines()
                .filter(|line| !line.trim().is_empty())
                .map(|line| serde_json::from_str::<Value>(line).unwrap())
                .filter(|value| value.get("type").and_then(Value::as_str) == Some("usage"))
                .map(|value| {
                    (
                        value
                            .get("responseId")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        value.get("timestamp").and_then(Value::as_i64),
                    )
                })
                .collect();
            assert_eq!(
                usage,
                vec![
                    (Some("response-1".to_string()), Some(1700000000000)),
                    (Some("response-2".to_string()), Some(1700000100000)),
                ],
                "round {round}: r1 keeps its cached timestamp, r2 keeps its own, no duplicates"
            );
            // `sync` writes the artifact back, so the next round reads this one.
            write_session_artifact(
                session_id,
                &artifact.contents,
                artifact.uses_file_mtime,
                artifact.last_modified_ms,
            )
            .unwrap();
        }

        let seen = seen.lock().unwrap();
        assert_eq!(
            seen.iter()
                .filter(|method| *method == "GetCascadeTrajectory")
                .count(),
            2,
            "a cap error must not trip the breaker, so every sync retries enrichment"
        );
    }

    #[test]
    #[serial]
    fn trajectory_enrichment_failure_keeps_cached_timestamp_for_message_only_usage() {
        // Usage that metadata identifies only by messageId (the #1151 shape
        // `standalone_usage_falls_back_to_matching_message_id` supports) is
        // enriched through the trajectory's `message:<id>` key. The cached
        // artifact has to carry that id too, or the timestamp recovered on
        // an earlier sync cannot be keyed back to the usage when enrichment
        // later fails, and the row silently resets to null.
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());
        let _cap = EnvVarGuard::set("TOKSCALE_ANTIGRAVITY_MAX_RPC_BODY_BYTES", "1024");

        let session_id = "message-only-session";
        let metadata = serde_json::json!({
            "generatorMetadata": [{
                "chatModel": {
                    "responseModel": "gemini-3.7-flash",
                    "retryInfos": [{
                        "usage": {
                            "inputTokens": 10,
                            "outputTokens": 5,
                            "messageId": "message-1"
                        }
                    }]
                }
            }]
        })
        .to_string();
        let trajectory = serde_json::json!({
            "trajectory": {
                "steps": [{
                    "metadata": {
                        "createdAt": 1700000000000_i64,
                        "modelUsage": {
                            "responseId": "response-1",
                            "messageId": "message-1"
                        }
                    }
                }]
            }
        })
        .to_string();
        // Past the 1024-byte cap pinned above: RpcBodyCapError, no breaker.
        let oversized_trajectory = format!(
            r#"{{"trajectory":{{"steps":[],"padding":"{}"}}}}"#,
            "x".repeat(4096)
        );
        let trajectory_over_cap = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&trajectory_over_cap);
        let (port, _seen) = serve_rpc_methods(move |method| match method {
            "GetCascadeTrajectoryGeneratorMetadata" => Some(metadata.clone()),
            "GetCascadeTrajectory" if flag.load(Ordering::SeqCst) => {
                Some(oversized_trajectory.clone())
            }
            "GetCascadeTrajectory" => Some(trajectory.clone()),
            _ => None,
        });
        remember_rpc_transport(1, port, RpcTransport::PlainHttp);
        let connection = enrichment_test_connection(port);
        let mut budget = TrajectoryEnrichmentBudget::new();
        let summary = TrajectorySummary {
            session_id: session_id.to_string(),
            last_modified_ms: Some(1),
            step_count: Some(1),
            idle: false,
            connection_fingerprint: connection.fingerprint.clone(),
        };
        let usage_rows = |artifact: &SessionArtifact| -> Vec<Value> {
            artifact
                .contents
                .lines()
                .filter(|line| !line.trim().is_empty())
                .map(|line| serde_json::from_str::<Value>(line).unwrap())
                .filter(|value| value.get("type").and_then(Value::as_str) == Some("usage"))
                .collect()
        };

        // Round 1: enrichment succeeds and the usage is timestamped through
        // its messageId. `sync` writes that artifact back.
        let artifact =
            try_fetch_session_artifact(&summary, &connection, &mut budget, &mut SyncRpc::default())
                .unwrap()
                .expect("round 1 must produce an artifact");
        let usage = usage_rows(&artifact);
        assert_eq!(usage.len(), 1, "round 1: {}", artifact.contents);
        assert_eq!(usage[0]["timestamp"], 1700000000000_i64, "round 1");
        write_session_artifact(
            session_id,
            &artifact.contents,
            artifact.uses_file_mtime,
            artifact.last_modified_ms,
        )
        .unwrap();
        assert!(cached_artifact_has_timestamps(session_id));

        // Round 2: the trajectory has grown past the cap, so enrichment
        // fails; the timestamp recovered last time must survive.
        trajectory_over_cap.store(true, Ordering::SeqCst);
        let artifact =
            try_fetch_session_artifact(&summary, &connection, &mut budget, &mut SyncRpc::default())
                .unwrap()
                .expect("round 2 must still regenerate the artifact");
        let usage = usage_rows(&artifact);
        assert_eq!(usage.len(), 1, "round 2: {}", artifact.contents);
        assert_eq!(
            usage[0]["timestamp"], 1700000000000_i64,
            "round 2: the cached timestamp must survive an enrichment failure: {}",
            artifact.contents
        );

        // What makes that recoverable: the artifact line carries the
        // messageId, so the cache keys the timestamp the way the trajectory
        // enrichment does.
        assert_eq!(usage[0]["messageId"], "message-1");
        assert_eq!(usage[0]["responseId"], Value::Null);
        assert_eq!(
            cached_usage_timestamps(session_id).get("message:message-1"),
            Some(&1700000000000),
            "the cached artifact must key the timestamp by messageId"
        );
    }

    #[test]
    fn identity_probe_request_decodes_chunked_antigravity_response() {
        let json = r#"{"trajectorySummaries":{"session-1":{"cascadeId":"session-1"}}}"#;
        let mut body = Vec::new();
        body.extend_from_slice(format!("{:x}\r\n", json.len()).as_bytes());
        body.extend_from_slice(json.as_bytes());
        body.extend_from_slice(b"\r\n0\r\n\r\n");

        let port = serve_once(body, "Transfer-Encoding: chunked\r\n");
        let response = identity_probe_request(
            port,
            "abcdef0123456789abcdef0123456789",
            "GetAllCascadeTrajectories",
            None,
        )
        .unwrap();

        assert!(response_contains_antigravity_marker(&response));
    }

    #[test]
    fn identity_probe_request_uses_probe_cap_for_large_bodies() {
        let prefix = r#"{"trajectorySummaries":{"session-1":{"cascadeId":"session-1"}}}"#;
        let mut content_length_body = prefix.as_bytes().to_vec();
        content_length_body.resize(MAX_IDENTITY_PROBE_BYTES + 1, b'a');
        let content_length_port = serve_once(
            content_length_body,
            &format!("Content-Length: {}\r\n", MAX_IDENTITY_PROBE_BYTES + 1),
        );
        let content_length_response = identity_probe_request(
            content_length_port,
            "abcdef0123456789abcdef0123456789",
            "GetAllCascadeTrajectories",
            None,
        )
        .unwrap();
        assert_eq!(content_length_response.len(), MAX_IDENTITY_PROBE_BYTES);
        assert!(response_contains_antigravity_marker(
            &content_length_response
        ));

        let chunk_size = MAX_IDENTITY_PROBE_BYTES + 1;
        let mut chunked_body = Vec::new();
        chunked_body.extend_from_slice(format!("{:x}\r\n", chunk_size).as_bytes());
        chunked_body.extend_from_slice(prefix.as_bytes());
        chunked_body.extend(std::iter::repeat_n(b'a', chunk_size - prefix.len()));
        chunked_body.extend_from_slice(b"\r\n0\r\n\r\n");
        let chunked_port = serve_once(chunked_body, "Transfer-Encoding: chunked\r\n");
        let chunked_response = identity_probe_request(
            chunked_port,
            "abcdef0123456789abcdef0123456789",
            "GetAllCascadeTrajectories",
            None,
        )
        .unwrap();
        assert_eq!(chunked_response.len(), MAX_IDENTITY_PROBE_BYTES);
        assert!(response_contains_antigravity_marker(&chunked_response));
    }

    #[test]
    fn identity_probe_request_prefers_chunked_over_content_length() {
        let json = r#"{"trajectorySummaries":{"session-1":{"cascadeId":"session-1"}}}"#;
        let mut body = Vec::new();
        body.extend_from_slice(format!("{:x}\r\n", json.len()).as_bytes());
        body.extend_from_slice(json.as_bytes());
        body.extend_from_slice(b"\r\n0\r\n\r\n");

        let port = serve_once(body, "Transfer-Encoding: chunked\r\nContent-Length: 1\r\n");
        let response = identity_probe_request(
            port,
            "abcdef0123456789abcdef0123456789",
            "GetAllCascadeTrajectories",
            None,
        )
        .unwrap();

        assert!(response_contains_antigravity_marker(&response));
    }

    #[test]
    fn contains_antigravity_marker_accepts_known_keys() {
        let v: Value = serde_json::json!({
            "trajectorySummaries": [{"cascadeId": "abc"}]
        });
        assert!(contains_antigravity_marker(&v));

        let nested: Value = serde_json::json!({
            "data": {"serverInfo": {"name": "x"}}
        });
        assert!(contains_antigravity_marker(&nested));
    }

    #[test]
    fn contains_antigravity_marker_rejects_html_and_arbitrary_json() {
        assert!(!response_contains_antigravity_marker(
            "<html><body>not json"
        ));
        assert!(!response_contains_antigravity_marker(r#"{"foo":"bar"}"#));
        assert!(!response_contains_antigravity_marker(r#"[]"#));
    }

    #[test]
    fn response_contains_antigravity_marker_accepts_real_shape() {
        let body = r#"{"trajectorySummaries":[{"cascadeId":"sess-1","stepCount":3}]}"#;
        assert!(response_contains_antigravity_marker(body));
    }

    #[test]
    #[serial]
    fn load_antigravity_manifest_rejects_newer_version() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());

        ensure_config_dir().unwrap();
        let cache_dir = get_antigravity_cache_dir().unwrap();
        std::fs::create_dir_all(&cache_dir).unwrap();
        let manifest_path = get_antigravity_manifest_path().unwrap();
        std::fs::write(
            &manifest_path,
            r#"{"version":2,"syncedAt":null,"connections":[],"sessions":[]}"#,
        )
        .unwrap();

        let err = load_antigravity_manifest().unwrap_err();
        assert!(err.to_string().contains("newer tokscale version"));
    }

    #[test]
    #[serial]
    fn load_antigravity_manifest_treats_older_version_as_fresh_start() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());

        ensure_config_dir().unwrap();
        let cache_dir = get_antigravity_cache_dir().unwrap();
        std::fs::create_dir_all(&cache_dir).unwrap();
        let manifest_path = get_antigravity_manifest_path().unwrap();
        std::fs::write(
            &manifest_path,
            r#"{"version":0,"syncedAt":null,"connections":[],"sessions":[]}"#,
        )
        .unwrap();

        let manifest = load_antigravity_manifest().unwrap();
        assert_eq!(manifest.version, ANTIGRAVITY_MANIFEST_VERSION);
        assert!(manifest.sessions.is_empty());
    }

    #[test]
    #[serial]
    fn load_antigravity_manifest_recovers_from_corrupted_json() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());

        ensure_config_dir().unwrap();
        let cache_dir = get_antigravity_cache_dir().unwrap();
        std::fs::create_dir_all(&cache_dir).unwrap();
        let manifest_path = get_antigravity_manifest_path().unwrap();
        std::fs::write(&manifest_path, "{ this is not valid json").unwrap();

        let manifest = load_antigravity_manifest().unwrap();
        assert_eq!(manifest.version, ANTIGRAVITY_MANIFEST_VERSION);
        assert!(manifest.sessions.is_empty());

        let parent = manifest_path.parent().unwrap();
        let backups: Vec<_> = std::fs::read_dir(parent)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("manifest.json.corrupt-")
            })
            .collect();
        assert_eq!(backups.len(), 1, "expected one backup file");
    }

    /// Regression (#1010): a lock file exists before it means anything. The
    /// old protocol created it, then wrote the pid on the next line, so a
    /// contender arriving in that window read an empty file, concluded nobody
    /// owned it, and unlinked a lock a live process had just taken. Ownership
    /// has to come from the OS, not from the bytes in the file.
    #[test]
    #[serial]
    fn sync_lock_guard_refuses_a_held_lock_that_has_no_pid_written_yet() {
        use fs2::FileExt;

        let temp_dir = tempfile::tempdir().unwrap();
        let cache_dir = temp_dir.path().to_path_buf();
        let lock_path = cache_dir.join("sync.lock");

        let holder = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&lock_path)
            .unwrap();
        holder.try_lock_exclusive().unwrap();

        let err = SyncLockGuard::acquire(&cache_dir).unwrap_err();
        assert!(
            err.to_string().contains("already exists"),
            "a held lock must never be evicted, got: {err:#}"
        );

        FileExt::unlock(&holder).unwrap();
    }

    /// A second sync must be refused for as long as the first guard lives,
    /// and must succeed once it is dropped. This is the property the lock
    /// exists for; the previous protocol could only approximate it by probing
    /// a recorded pid.
    #[test]
    #[serial]
    fn sync_lock_guard_excludes_a_second_sync_until_the_first_is_dropped() {
        let temp_dir = tempfile::tempdir().unwrap();
        let cache_dir = temp_dir.path().to_path_buf();

        let guard = SyncLockGuard::acquire(&cache_dir).unwrap();
        let err = SyncLockGuard::acquire(&cache_dir).unwrap_err();
        assert!(err.to_string().contains("in progress"), "got: {err:#}");

        drop(guard);
        SyncLockGuard::acquire(&cache_dir)
            .expect("the lock must be free once the guard is dropped");
    }

    /// A contender must take the companion lock before publishing the legacy
    /// PID path. When it loses, no visible record is left behind.
    #[test]
    #[serial]
    fn sync_lock_guard_losing_contender_leaves_no_orphan_after_release() {
        let temp_dir = tempfile::tempdir().unwrap();
        let cache_dir = temp_dir.path().to_path_buf();
        let lock_path = cache_dir.join("sync.lock");

        let owner = SyncLockGuard::acquire(&cache_dir).unwrap();
        let err = SyncLockGuard::acquire(&cache_dir).unwrap_err();
        assert!(err.to_string().contains("in progress"));
        assert!(lock_path.exists(), "only the owner's record is visible");

        drop(owner);
        assert!(!lock_path.exists(), "owner release removes its record");
        let successor = SyncLockGuard::acquire(&cache_dir).unwrap();
        drop(successor);
        assert!(!lock_path.exists(), "no contender record is stranded");
    }

    #[test]
    #[serial]
    fn sync_lock_guard_acquires_when_no_lock_present() {
        let temp_dir = tempfile::tempdir().unwrap();
        let cache_dir = temp_dir.path().to_path_buf();
        let lock_path = cache_dir.join("sync.lock");
        {
            let _guard = SyncLockGuard::acquire(&cache_dir).unwrap();
            assert!(lock_path.exists());
        }
        assert!(!lock_path.exists(), "normal release removes its own lock");
    }

    /// Existing lock paths are not reclaimed: a legacy process can replace
    /// them between observation and deletion.
    #[test]
    #[serial]
    fn sync_lock_guard_refuses_to_reclaim_a_stale_lock_file() {
        let temp_dir = tempfile::tempdir().unwrap();
        let cache_dir = temp_dir.path().to_path_buf();
        let lock_path = cache_dir.join("sync.lock");
        std::fs::write(&lock_path, "999999 1776000000").unwrap();

        let err = SyncLockGuard::acquire(&cache_dir).unwrap_err();
        assert!(err.to_string().contains("already exists"));
        assert!(lock_path.exists());
    }

    #[test]
    fn existing_sync_lock_error_names_the_exact_stale_lock_path() {
        let temp_dir = tempfile::tempdir().unwrap();
        let lock_path = temp_dir.path().join("sync.lock");
        std::fs::write(&lock_path, "999999 1\n").unwrap();

        let err = existing_sync_lock_error(&lock_path).to_string();
        let quoted_path = format!("'{}'", lock_path.display());
        assert!(err.contains(&quoted_path));
        assert!(err.contains("Confirm no tokscale Antigravity sync is running"));
        assert!(err.contains("remove"));
    }

    /// During a rolling upgrade an older binary still uses `sync.lock` as a
    /// PID-file lock. The new OS lock is not evidence that the old owner has
    /// stopped, so its live record must prevent takeover.
    #[test]
    #[serial]
    fn sync_lock_guard_preserves_a_live_legacy_pid_lock() {
        let temp_dir = tempfile::tempdir().unwrap();
        let cache_dir = temp_dir.path().to_path_buf();
        let lock_path = cache_dir.join("sync.lock");
        std::fs::write(&lock_path, format!("{} 1\n", std::process::id())).unwrap();

        let err = SyncLockGuard::acquire(&cache_dir).unwrap_err();
        assert!(
            err.to_string()
                .contains("Another tokscale Antigravity sync may be in progress"),
            "a live legacy owner must be preserved, got: {err:#}"
        );
        assert_eq!(
            read_sync_lock(&lock_path).map(|(pid, _)| pid),
            Some(std::process::id()),
            "the new binary must not overwrite the legacy owner's record"
        );
    }

    /// An old binary's create-new acquisition must recognize a live new
    /// owner, then leave its inode alone.
    #[test]
    #[serial]
    fn sync_lock_guard_remains_readable_to_the_legacy_protocol() {
        let temp_dir = tempfile::tempdir().unwrap();
        let cache_dir = temp_dir.path().to_path_buf();
        let lock_path = cache_dir.join("sync.lock");
        let guard = SyncLockGuard::acquire(&cache_dir).unwrap();

        let legacy_open = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&lock_path)
            .unwrap_err();
        assert_eq!(legacy_open.kind(), std::io::ErrorKind::AlreadyExists);
        let (pid, _) = read_sync_lock(&lock_path).expect("legacy PID record");
        assert_eq!(pid, std::process::id());
        assert!(pid_is_alive(pid), "legacy sync would preserve a live owner");
        assert!(
            lock_path.exists(),
            "legacy sync must not unlink the live inode"
        );
        drop(guard);
    }

    #[test]
    fn publish_lock_never_exposes_an_empty_inode_to_legacy_acquire() {
        let temp_dir = tempfile::tempdir().unwrap();
        let lock_path = temp_dir.path().join("sync.lock");

        publish_legacy_readable_lock(&lock_path).unwrap();
        let legacy_open = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&lock_path)
            .unwrap_err();
        assert_eq!(legacy_open.kind(), std::io::ErrorKind::AlreadyExists);
        let (pid, timestamp) = read_sync_lock(&lock_path).expect("complete legacy record");
        assert_eq!(pid, std::process::id());
        assert!(timestamp > 0);
    }

    /// An old binary creates its PID-file before writing the record. It may be
    /// paused in that exact interval and holds no OS lock, so new code must
    /// still fail closed rather than unlink its pending inode.
    #[test]
    #[serial]
    fn sync_lock_guard_refuses_an_empty_legacy_inode_without_an_os_lock() {
        let temp_dir = tempfile::tempdir().unwrap();
        let cache_dir = temp_dir.path();
        let lock_path = cache_dir.join("sync.lock");
        std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&lock_path)
            .unwrap();

        let err = SyncLockGuard::acquire(cache_dir).unwrap_err();
        assert!(err.to_string().contains("already exists"));
        assert!(lock_path.exists(), "the pending legacy inode must survive");
    }

    /// `purge-cache` must use a lock outside the cache directory. Otherwise
    /// it can unlink a sync's held `sync.lock` inode and let another sync lock
    /// a new file at the same path.
    #[test]
    #[serial]
    fn purge_cache_refuses_while_sync_holds_the_parent_lock() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());
        let cache_dir = get_antigravity_cache_dir().unwrap();
        std::fs::create_dir_all(&cache_dir).unwrap();
        std::fs::write(cache_dir.join("manifest.json"), "{}").unwrap();

        let sync = SyncLockGuard::acquire(&cache_dir).unwrap();
        let err = run_antigravity_purge_cache().unwrap_err();
        assert!(
            err.to_string()
                .contains("Another tokscale Antigravity cache operation is in progress"),
            "purge must not unlink an active sync lock, got: {err:#}"
        );
        assert!(cache_dir.join("sync.lock").exists());
        assert!(cache_dir.join("manifest.json").exists());
        drop(sync);
    }

    #[test]
    #[serial]
    fn purge_cache_refuses_a_live_legacy_pid_lock() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp_dir.path());
        let cache_dir = get_antigravity_cache_dir().unwrap();
        std::fs::create_dir_all(&cache_dir).unwrap();
        std::fs::write(cache_dir.join("manifest.json"), "{}").unwrap();
        std::fs::write(
            cache_dir.join("sync.lock"),
            format!("{} 1\n", std::process::id()),
        )
        .unwrap();

        let err = run_antigravity_purge_cache().unwrap_err();
        assert!(
            err.to_string()
                .contains("Another tokscale Antigravity sync may be in progress"),
            "purge must preserve a live legacy sync, got: {err:#}"
        );
        assert!(cache_dir.join("manifest.json").exists());
        assert!(cache_dir.join("sync.lock").exists());
    }

    /// The Windows fallback is compiled out on this host, but the argument
    /// vector is not: `windows_curl_rpc_args` is built on every target under
    /// `cfg(test)` so the two rules that make it safe are actually checked.
    #[test]
    fn windows_curl_rpc_args_ignore_curlrc_and_every_proxy() {
        let url = "https://127.0.0.1:4321/exa.language_server_pb.LanguageServerService/GetUsage";
        let args = windows_curl_rpc_args(url);

        // curl only honors `-q` in the first position; anywhere later and the
        // user's curlrc has already been applied by the time it is parsed.
        assert_eq!(
            args.first().copied(),
            Some("-q"),
            "-q must be the first argument, got: {args:?}"
        );

        // The loopback RPC carries the CSRF token, so it must never be routed
        // through HTTPS_PROXY / ALL_PROXY / a curlrc proxy directive.
        let noproxy = args
            .iter()
            .position(|arg| *arg == "--noproxy")
            .expect("--noproxy is missing from the curl.exe fallback arguments");
        assert_eq!(
            args.get(noproxy + 1).copied(),
            Some("*"),
            "--noproxy must bypass every host, got: {args:?}"
        );

        // The hardening must not have displaced the rest of the invocation:
        // the config (and with it the CSRF header and the body) still arrives
        // on stdin, the timeout is still set, and the status code is still
        // appended to the response.
        let config = args
            .iter()
            .position(|arg| *arg == "-K")
            .expect("-K is missing from the curl.exe fallback arguments");
        assert_eq!(args.get(config + 1).copied(), Some("-"));
        let max_time = args
            .iter()
            .position(|arg| *arg == "--max-time")
            .expect("--max-time is missing from the curl.exe fallback arguments");
        assert_eq!(args.get(max_time + 1).copied(), Some("10"));
        assert!(args.contains(&"\\n%{http_code}"), "{args:?}");
        assert!(args.contains(&url), "{args:?}");
    }

    /// The Windows fallback itself is compiled out on this host, but the two
    /// readers that give it its memory bound are not: both are built on every
    /// target under `cfg(test)`, so the properties that matter are checked
    /// here instead of only by the Windows CI job.
    #[test]
    fn curl_stdout_cap_stops_the_read_instead_of_measuring_the_result() {
        // `io::repeat` never ends. Anything that buffered the response first
        // and compared its length afterwards would run until it exhausted
        // memory; stopping at the ceiling is the only way this returns at all.
        let body = read_curl_stdout_with_cap(std::io::repeat(b'x'), 64).unwrap();
        assert_eq!(
            body.len(),
            65,
            "the read must stop one byte past the cap, not at whatever the writer sends"
        );
        assert!(
            body.len() > 64,
            "that extra byte is what the caller tests to reject an over-cap response"
        );
    }

    #[test]
    fn curl_stdout_exactly_at_the_cap_survives_intact() {
        // The headroom byte must not turn a response that merely fills the cap
        // into a rejected one.
        let source = vec![b'x'; 64];
        let body = read_curl_stdout_with_cap(source.as_slice(), 64).unwrap();
        assert_eq!(
            body, source,
            "a response at the cap is passed through whole"
        );
        assert!(body.len() <= 64, "and is not seen as over the cap");
    }

    #[test]
    fn curl_stderr_keeps_a_prefix_but_still_consumes_everything() {
        let mut source = std::io::Cursor::new(vec![b'e'; 4096]);
        let kept = drain_curl_stderr_with_cap(&mut source, 128);
        assert_eq!(
            kept.len(),
            128,
            "only the prefix is buffered for diagnostics"
        );
        assert_eq!(
            source.position(),
            4096,
            "the remainder is still consumed; bytes left in the pipe are what block the child"
        );
    }

    /// Virtual clock for the implicit sync deadline tests.
    ///
    /// The deadline is wall-clock state the test cannot steer. A loaded
    /// runner that preempts the test thread used to let a small budget expire
    /// before the first RPC was even issued, which is how
    /// `implicit_sync_deadline_bounds_stalled_metadata_and_reports_partial_cache`
    /// failed on Windows CI while the production path was healthy. Time here
    /// advances per reading instead of with the wall clock, so "the budget ran
    /// out during the metadata RPC" is an ordering fact rather than a race.
    const DEADLINE_TEST_BUDGET: Duration = Duration::from_secs(5);
    /// What is left of the budget when the metadata RPC is issued, which is
    /// also what the stalled socket below really costs: the deadline hands
    /// exactly this to the transport as its connect and read timeout.
    const DEADLINE_TEST_METADATA_REMAINING: Duration = Duration::from_millis(300);
    /// Deadline readings in the order the sync takes them: the `SyncDeadline`
    /// constructor, the list RPC, the stalled metadata RPC, and that RPC's
    /// HTTPS fallback. A reading past the end stays expired.
    const DEADLINE_TEST_SCHEDULE: [Duration; 4] = [
        Duration::ZERO,
        Duration::ZERO,
        DEADLINE_TEST_BUDGET.saturating_sub(DEADLINE_TEST_METADATA_REMAINING),
        DEADLINE_TEST_BUDGET,
    ];
    /// Only ever reached by a sync that stopped bounding the stalled socket;
    /// without it such a regression hangs the whole test binary instead of
    /// failing this one test. A 30x margin over what the deadline allows the
    /// stalled RPC is far too loose for a slow runner to trip, and still
    /// nowhere near the 10s a transport timeout would cost if a regression
    /// stopped handing the remaining budget to the transport.
    const DEADLINE_TEST_WATCHDOG: Duration = DEADLINE_TEST_METADATA_REMAINING.saturating_mul(30);

    static DEADLINE_TEST_CLOCK_START: OnceLock<Instant> = OnceLock::new();
    static DEADLINE_TEST_CLOCK_READS: AtomicUsize = AtomicUsize::new(0);

    fn deadline_test_clock() -> Instant {
        let start = *DEADLINE_TEST_CLOCK_START.get_or_init(Instant::now);
        let reading = DEADLINE_TEST_CLOCK_READS.fetch_add(1, Ordering::SeqCst);
        start + DEADLINE_TEST_SCHEDULE[reading.min(DEADLINE_TEST_SCHEDULE.len() - 1)]
    }

    /// Wait for the server thread to have logged `target` methods.
    ///
    /// The client closes a stalled request as soon as its own deadline fires,
    /// so on a loaded runner the server can still be between `accept` and its
    /// log when the sync returns. The request bytes are already in the
    /// server's receive buffer by then — a close with nothing left unread
    /// sends FIN, not RST — so this only waits for the logging thread to be
    /// scheduled rather than for anything that can be lost.
    fn wait_for_logged_methods(seen: &Mutex<Vec<String>>, target: usize) -> Vec<String> {
        for _ in 0..500 {
            let methods = seen.lock().unwrap().clone();
            if methods.len() >= target {
                return methods;
            }
            thread::sleep(Duration::from_millis(20));
        }
        seen.lock().unwrap().clone()
    }

    #[test]
    #[serial]
    fn implicit_sync_deadline_bounds_stalled_metadata_and_reports_partial_cache() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _guard = TestEnvGuard::redirect_to(temp_dir.path());
        DEADLINE_TEST_CLOCK_READS.store(0, Ordering::SeqCst);
        let summaries = serde_json::json!({
            "cascadeTrajectories": [{
                "cascadeId": "stalled-session",
                "lastModifiedTime": 1,
                "stepCount": 1
            }]
        })
        .to_string();
        let (release_metadata_tx, release_metadata_rx) = mpsc::channel::<()>();
        let (port, seen) = serve_rpc_methods(move |method| match method {
            "GetAllCascadeTrajectories" => Some(summaries.clone()),
            "GetCascadeTrajectoryGeneratorMetadata" => {
                // Stalled rather than refused: the request is never answered
                // and the socket stays open until the test has its result, so
                // only the client-side deadline can end this RPC.
                let _ = release_metadata_rx.recv();
                None
            }
            _ => None,
        });
        remember_rpc_transport(1, port, RpcTransport::PlainHttp);
        let connection = enrichment_test_connection(port);
        let deadline = SyncDeadline::with_clock(DEADLINE_TEST_BUDGET, deadline_test_clock);

        let (outcome_tx, outcome_rx) = mpsc::sync_channel(1);
        let outcome = thread::scope(|scope| {
            scope.spawn(move || {
                let _ = outcome_tx.send(sync_antigravity_cache_impl_with_deadline(
                    &[connection],
                    false,
                    Some(deadline),
                ));
            });
            let outcome = outcome_rx.recv_timeout(DEADLINE_TEST_WATCHDOG);
            // Release the server before anything can panic, so the scope can
            // always join its sync thread. Dropping the sender rather than
            // sending once also unblocks a second handler call, which is what
            // a regression that retries the stalled RPC would make.
            drop(release_metadata_tx);
            outcome.expect("the sync must return while the metadata RPC is still stalled")
        })
        .expect("a recoverable RPC timeout must preserve and persist the cache");

        let partial_error = outcome
            .partial_error
            .as_ref()
            .expect("an expired deadline must be reported as a partial sync");
        // Formatted with `{:#}` so the whole chain is searched: the bail
        // currently happens before the HTTPS leg adds its context, and a
        // refactor that wraps it must not silently pass this assertion.
        assert!(
            format!("{partial_error:#}").contains("Antigravity implicit sync deadline expired"),
            "the stalled metadata RPC must be what spends the shared deadline, got: {partial_error:#}"
        );
        assert_eq!(outcome.synced_sessions, 0);
        assert_eq!(outcome.failed_sessions, 1);
        assert_eq!(
            wait_for_logged_methods(&seen, 2),
            [
                "GetAllCascadeTrajectories",
                "GetCascadeTrajectoryGeneratorMetadata"
            ],
            "the budget must survive the list RPC and be spent on the metadata stall"
        );
        assert_eq!(
            DEADLINE_TEST_CLOCK_READS.load(Ordering::SeqCst),
            DEADLINE_TEST_SCHEDULE.len(),
            "the schedule above describes every deadline reading this sync takes; update it when the sync changes which RPCs it bounds"
        );
        assert!(
            get_antigravity_manifest_path().unwrap().exists(),
            "a partial sync must still persist the cache manifest"
        );
    }

    #[test]
    fn sync_deadline_clamps_each_rpc_to_what_is_left_of_the_budget() {
        // What the stalled-metadata test above cannot observe without timing
        // the run: a long budget never extends a single RPC past the
        // transport timeout, a short remainder shortens it, and an exhausted
        // budget refuses the next RPC outright.
        static CLAMP_CLOCK_START: OnceLock<Instant> = OnceLock::new();
        static CLAMP_CLOCK_ELAPSED_MS: AtomicUsize = AtomicUsize::new(0);

        fn clamp_test_clock() -> Instant {
            *CLAMP_CLOCK_START.get_or_init(Instant::now)
                + Duration::from_millis(CLAMP_CLOCK_ELAPSED_MS.load(Ordering::SeqCst) as u64)
        }

        let budget = DEFAULT_RPC_TIMEOUT * 3;
        CLAMP_CLOCK_ELAPSED_MS.store(0, Ordering::SeqCst);
        let deadline = SyncDeadline::with_clock(budget, clamp_test_clock);
        assert_eq!(
            deadline.remaining_timeout().unwrap(),
            DEFAULT_RPC_TIMEOUT,
            "a budget larger than the transport timeout must not lengthen one RPC"
        );

        CLAMP_CLOCK_ELAPSED_MS.store(
            (budget - Duration::from_millis(250)).as_millis() as usize,
            Ordering::SeqCst,
        );
        assert_eq!(
            deadline.remaining_timeout().unwrap(),
            Duration::from_millis(250),
            "what is left of the budget must bound the next RPC"
        );

        CLAMP_CLOCK_ELAPSED_MS.store(budget.as_millis() as usize, Ordering::SeqCst);
        let expired = deadline
            .remaining_timeout()
            .expect_err("an exhausted budget must refuse the next RPC");
        assert!(
            expired
                .to_string()
                .contains("Antigravity implicit sync deadline expired"),
            "the refusal must name the deadline, got: {expired:#}"
        );
    }

    #[test]
    #[serial]
    fn sync_antigravity_cache_non_explicit_short_circuits_without_connections() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _guard = TestEnvGuard::redirect_to(temp_dir.path());

        let result = sync_antigravity_cache_with_connections(&[], false);
        assert!(!result.synced);
        assert_eq!(result.sessions, 0);
        assert_eq!(result.connections, 0);
        assert!(result.error.is_none());
    }

    #[test]
    #[serial]
    fn explicit_budget_exhausted_during_discovery_preserves_checkpoint() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _guard = TestEnvGuard::redirect_to(temp_dir.path());
        save_antigravity_manifest(&sample_manifest()).unwrap();
        let path = get_antigravity_manifest_path().unwrap();
        let previous = fs::read(&path).unwrap();
        let conversations = temp_dir.path().join(".gemini/antigravity/conversations");
        fs::create_dir_all(&conversations).unwrap();
        fs::write(conversations.join("pending.pb"), b"pending").unwrap();

        // Process discovery used 24.9s. The first probe gets 100ms and the
        // fallback must not start after the deadline.
        static START: OnceLock<Instant> = OnceLock::new();
        static READS: AtomicUsize = AtomicUsize::new(0);
        fn clock() -> Instant {
            let elapsed_ms = match READS.fetch_add(1, Ordering::SeqCst) {
                0 => 0,
                1 => 24_900,
                _ => 25_000,
            };
            *START.get_or_init(Instant::now) + Duration::from_millis(elapsed_ms)
        }

        // Leave the TLS handshake unanswered so only the client timeout can end it.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        remember_rpc_transport(1, port, RpcTransport::Https);
        let deadline = SyncDeadline::with_clock(Duration::from_secs(25), clock);
        let started = Instant::now();
        let result = sync_antigravity_cache_with_discovery(true, Some(deadline), |deadline| {
            assert!(!probe_heartbeat(1, port, "fixture-token", deadline)?);
            // A server found before the stall must not start a new export budget.
            Ok(vec![enrichment_test_connection(port)])
        });
        assert!(started.elapsed() < Duration::from_secs(5));
        listener.set_nonblocking(true).unwrap();
        let _first = listener.accept().expect("expected a heartbeat");
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );

        assert!(
            result.synced && !result.partial && result.error.is_none(),
            "{result:?}"
        );
        assert_eq!(result.connections, 0);
        assert_eq!(fs::read(path).unwrap(), previous);
    }

    #[test]
    #[serial]
    fn explicit_sync_without_connections_preserves_the_manifest() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _guard = TestEnvGuard::redirect_to(temp_dir.path());
        fs::create_dir_all(get_antigravity_cache_dir().unwrap()).unwrap();
        save_antigravity_manifest(&AntigravityManifest {
            version: ANTIGRAVITY_MANIFEST_VERSION,
            synced_at: Some("2026-01-01T00:00:00Z".to_owned()),
            connections: Vec::new(),
            sessions: Vec::new(),
            ..Default::default()
        })
        .unwrap();
        let path = get_antigravity_manifest_path().unwrap();
        let previous = fs::read(&path).unwrap();

        let result = sync_antigravity_cache_with_connections(&[], true);

        assert_eq!(fs::read(&path).unwrap(), previous);
        assert!(!result.synced);
        assert_eq!(result.connections, 0);
        assert!(result.error.is_none());
    }

    #[test]
    #[serial]
    fn has_antigravity_cache_detects_empty_and_populated_states() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _guard = TestEnvGuard::redirect_to(temp_dir.path());

        assert!(!has_antigravity_cache());

        let sessions_dir = get_antigravity_sessions_dir().unwrap();
        fs::create_dir_all(&sessions_dir).unwrap();
        assert!(!has_antigravity_cache());

        let dummy_file = sessions_dir.join("test-session.jsonl");
        fs::write(&dummy_file, "{\"type\":\"session_meta\"}\n").unwrap();
        assert!(has_antigravity_cache());
    }

    #[test]
    #[serial]
    fn write_session_artifact_sets_summary_mtime_for_new_uses_file_mtime_and_preserves_when_unchanged(
    ) {
        let temp_dir = tempfile::tempdir().unwrap();
        let _guard = TestEnvGuard::redirect_to(temp_dir.path());

        let historical_ms: i64 = 1_732_406_400_000; // 2024-11-24T00:00:00Z
        let expected_mtime = UNIX_EPOCH + Duration::from_millis(historical_ms as u64);
        let contents = "{\"type\":\"usage\",\"timestamp\":null,\"input\":10}\n";

        let path =
            write_session_artifact("old-undated", contents, true, Some(historical_ms)).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().modified().unwrap(),
            expected_mtime
        );

        // Re-writing identical contents must NOT bump mtime to SystemTime::now().
        let path_again =
            write_session_artifact("old-undated", contents, true, Some(historical_ms + 999_000))
                .unwrap();
        assert_eq!(path_again, path);
        assert_eq!(
            fs::metadata(&path).unwrap().modified().unwrap(),
            expected_mtime
        );

        // Rewriting with new contents updates mtime to the new summary last_modified_ms.
        let updated_ms = historical_ms + 3_600_000;
        let updated_contents = "{\"type\":\"usage\",\"timestamp\":null,\"input\":25}\n";
        write_session_artifact("old-undated", updated_contents, true, Some(updated_ms)).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().modified().unwrap(),
            UNIX_EPOCH + Duration::from_millis(updated_ms as u64)
        );
    }

    #[test]
    #[serial]
    fn exports_from_earlier_versions_are_reused_after_an_upgrade() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _guard = TestEnvGuard::redirect_to(temp_dir.path());
        let export = temp_dir
            .path()
            .join(".gemini/antigravity/conversations/upgraded.pb");
        fs::create_dir_all(export.parent().unwrap()).unwrap();
        fs::write(&export, b"export").unwrap();
        let (port, seen) = serve_rpc_requests(move |method, _| match method {
            "GetAllCascadeTrajectories" => Some((200, r#"{"cascadeTrajectories":[]}"#.into())),
            "GetCascadeTrajectoryGeneratorMetadata" => Some((200, metadata_needing_enrichment())),
            "GetCascadeTrajectory" => Some((200, r#"{"trajectory":{"steps":[]}}"#.into())),
            _ => None,
        });
        let connections = [enrichment_test_connection(port)];
        assert_eq!(sync_and_count(&connections, &seen), (1, 1));

        // An export without timestamps is reused like any other.
        let manifest = load_antigravity_manifest().unwrap();
        let mut earlier = serde_json::to_value(&manifest).unwrap();
        earlier
            .as_object_mut()
            .unwrap()
            .remove("rpcSources")
            .unwrap();
        earlier["sessions"][0]["historicalRpcReusable"] = true.into();
        fs::write(
            get_antigravity_manifest_path().unwrap(),
            earlier.to_string(),
        )
        .unwrap();
        let earlier = fs::read(get_antigravity_manifest_path().unwrap()).unwrap();
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));

        seen.lock().unwrap().clear();
        let result = sync_antigravity_cache_with_connections(&connections, true);
        assert!(result.synced && !result.partial, "{result:?}");
        assert_eq!(metadata_requests(&seen), 0);
        let upgraded = load_antigravity_manifest().unwrap();
        assert_eq!(upgraded.rpc_sources, manifest.rpc_sources);

        // Recording a locked database rewrites the manifest without an RPC sync.
        fs::write(get_antigravity_manifest_path().unwrap(), earlier).unwrap();
        let locked = export.with_file_name("locked.db");
        let writer = write_conversation_database(&locked, &[readable_generation()]);
        writer.execute_batch("BEGIN EXCLUSIVE").unwrap();
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
        let upgraded = load_antigravity_manifest().unwrap();
        let key = manifest_key(&locked);
        assert!(upgraded.unreadable_since_ms.contains_key(&key));
        assert_eq!(upgraded.rpc_sources, manifest.rpc_sources);
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
    }

    #[test]
    #[serial]
    fn exports_from_earlier_versions_follow_nested_changes_without_an_rpc_sync() {
        let temp = tempfile::tempdir().unwrap();
        let _env = TestEnvGuard::redirect_to(temp.path());
        let logs = temp
            .path()
            .join(".gemini/antigravity/brain/upgraded/.system_generated/logs");
        fs::create_dir_all(&logs).unwrap();
        let transcript = logs.join("transcript.jsonl");
        fs::write(&transcript, b"{}\n").unwrap();
        let (port, seen) = serve_rpc_requests(move |method, _| match method {
            "GetAllCascadeTrajectories" => Some((200, r#"{"cascadeTrajectories":[]}"#.into())),
            "GetCascadeTrajectoryGeneratorMetadata" => {
                Some((200, timestamped_test_metadata(10, 5)))
            }
            _ => None,
        });
        let connections = [enrichment_test_connection(port)];
        assert_eq!(sync_and_count(&connections, &seen), (1, 1));
        let manifest = load_antigravity_manifest().unwrap();
        let path = get_antigravity_manifest_path().unwrap();
        let mut earlier = serde_json::to_value(&manifest).unwrap();
        earlier.as_object_mut().unwrap().remove("rpcSources");
        earlier["sessions"][0]["historicalRpcReusable"] = true.into();
        fs::write(&path, earlier.to_string()).unwrap();

        // Nothing is locked and nothing needs RPC.
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
        let upgraded = load_antigravity_manifest().unwrap();
        assert_eq!(upgraded.rpc_sources, manifest.rpc_sources);
        assert!(!upgraded.sessions[0].historical_rpc_reusable);
        let saved = fs::read(&path).unwrap();
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
        assert_eq!(fs::read(&path).unwrap(), saved, "upgraded only once");

        let mut file = fs::File::options().append(true).open(&transcript).unwrap();
        file.write_all(b"{}\n").unwrap();
        drop(file);
        assert_eq!(sync_and_count(&connections, &seen), (1, 1));
        assert_eq!(sync_and_count(&connections, &seen), (0, 0));
    }

    #[test]
    #[serial]
    fn explicit_budget_checkpoints_manifest_without_pruning_unvisited_and_finishes_on_next_pass() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _guard = TestEnvGuard::redirect_to(temp_dir.path());

        // Seed an existing manifest with an older session ("session-old") whose
        // artifact must NOT be pruned when a budgeted sync stops early.
        let old_contents = "{\"type\":\"usage\",\"timestamp\":1700000000000,\"input\":7}\n";
        let old_path = write_session_artifact("session-old", old_contents, false, None).unwrap();
        let initial_manifest = AntigravityManifest {
            version: ANTIGRAVITY_MANIFEST_VERSION,
            synced_at: Some("2026-12-01T00:00:00Z".to_string()),
            connections: Vec::new(),
            sessions: vec![ManifestSessionEntry {
                session_id: "session-old".to_string(),
                artifact_path: to_relative_artifact_path(&old_path).unwrap(),
                last_modified_ms: Some(100),
                step_count: Some(1),
                connection_fingerprint: "pid:1:port:1".to_string(),
                artifact_hash: None,
                historical_rpc_reusable: false,
            }],
            ..Default::default()
        };
        save_antigravity_manifest(&initial_manifest).unwrap();

        let summaries = serde_json::json!({
            "cascadeTrajectories": [
                {"cascadeId": "session-first", "lastModifiedTime": 300, "stepCount": 2},
                {"cascadeId": "session-second", "lastModifiedTime": 200, "stepCount": 2},
                {"cascadeId": "session-old", "lastModifiedTime": 100, "stepCount": 1}
            ]
        })
        .to_string();

        static BUDGET_CLOCK_START: OnceLock<Instant> = OnceLock::new();
        static BUDGET_CLOCK_ELAPSED_MS: AtomicUsize = AtomicUsize::new(0);
        fn budget_test_clock() -> Instant {
            *BUDGET_CLOCK_START.get_or_init(Instant::now)
                + Duration::from_millis(BUDGET_CLOCK_ELAPSED_MS.load(Ordering::SeqCst) as u64)
        }
        BUDGET_CLOCK_ELAPSED_MS.store(0, Ordering::SeqCst);

        let (port, _) = serve_rpc_requests(move |method, body| match method {
            "GetAllCascadeTrajectories" => Some((200, summaries.clone())),
            "GetCascadeTrajectoryGeneratorMetadata" => {
                if body["cascadeId"] == "session-first" {
                    // Simulate exhausting the 100ms budget right after syncing session-first.
                    BUDGET_CLOCK_ELAPSED_MS.store(200, Ordering::SeqCst);
                    Some((200, timestamped_test_metadata(10, 5)))
                } else {
                    Some((200, timestamped_test_metadata(20, 5)))
                }
            }
            _ => None,
        });
        let connection = enrichment_test_connection(port);
        let deadline = SyncDeadline::with_clock(Duration::from_millis(100), budget_test_clock);

        let first_pass = sync_antigravity_cache_impl_with_deadline(
            std::slice::from_ref(&connection),
            true,
            Some(deadline),
        )
        .unwrap();
        assert!(first_pass.budget_exhausted);
        assert!(
            first_pass.partial_error.is_none(),
            "explicit budget expiry must exit cleanly without partial_error"
        );
        assert_eq!(first_pass.synced_sessions, 1);
        assert_eq!(first_pass.deferred_sessions, 2);
        assert!(
            old_path.exists(),
            "unvisited artifact must not be pruned on a partial budgeted pass"
        );

        let checkpointed = load_antigravity_manifest().unwrap();
        let ids: Vec<&str> = checkpointed
            .sessions
            .iter()
            .map(|entry| entry.session_id.as_str())
            .collect();
        assert!(ids.contains(&"session-first"));
        assert!(ids.contains(&"session-old"));

        // Second pass with no budget completes the remaining sessions cleanly.
        let second_pass =
            sync_antigravity_cache_with_connections(std::slice::from_ref(&connection), true);
        assert!(second_pass.synced && !second_pass.partial);
        let final_manifest = load_antigravity_manifest().unwrap();
        assert_eq!(final_manifest.sessions.len(), 3);
    }

    #[test]
    fn merge_export_candidates_prioritizes_active_and_changed_summaries_over_brain_mtime_bumps() {
        let manifest = AntigravityManifest {
            version: ANTIGRAVITY_MANIFEST_VERSION,
            synced_at: None,
            connections: Vec::new(),
            sessions: vec![
                ManifestSessionEntry {
                    session_id: "old-idle-brain-touched".to_string(),
                    artifact_path: "sessions/old.jsonl".to_string(),
                    last_modified_ms: Some(1_000),
                    step_count: Some(50),
                    connection_fingerprint: "pid:1:port:1".to_string(),
                    artifact_hash: None,
                    historical_rpc_reusable: false,
                },
                ManifestSessionEntry {
                    session_id: "idle-changed".to_string(),
                    artifact_path: "sessions/changed.jsonl".to_string(),
                    last_modified_ms: Some(2_000),
                    step_count: Some(5),
                    connection_fingerprint: "pid:1:port:1".to_string(),
                    artifact_hash: None,
                    historical_rpc_reusable: false,
                },
            ],
            ..Default::default()
        };
        let summaries = vec![
            TrajectorySummary {
                session_id: "old-idle-brain-touched".to_string(),
                last_modified_ms: Some(1_000),
                step_count: Some(50),
                idle: true,
                connection_fingerprint: "pid:1:port:1".to_string(),
            },
            TrajectorySummary {
                session_id: "idle-changed".to_string(),
                last_modified_ms: Some(3_000),
                step_count: Some(6),
                idle: true,
                connection_fingerprint: "pid:1:port:1".to_string(),
            },
            TrajectorySummary {
                session_id: "active-session".to_string(),
                last_modified_ms: Some(2_500),
                step_count: Some(3),
                idle: false,
                connection_fingerprint: "pid:1:port:1".to_string(),
            },
        ];
        // Simulate Antigravity touching brain/old-idle-brain-touched/.system_generated
        // at a huge timestamp (9_999_999) well above both active and changed sessions.
        let filesystem = vec![SessionCandidate {
            session_id: "old-idle-brain-touched".to_string(),
            last_modified_ms: Some(9_999_999),
            artifact_path: None,
        }];

        let merged = merge_export_candidates(&manifest, &summaries, &filesystem);
        let ordered_ids: Vec<&str> = merged
            .iter()
            .map(|candidate| candidate.session_id.as_str())
            .collect();
        assert_eq!(
            ordered_ids,
            vec!["active-session", "idle-changed", "old-idle-brain-touched"]
        );
    }

    #[test]
    #[serial]
    fn explicit_budget_classifies_in_flight_rpc_timeout_as_clean_checkpoint() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _guard = TestEnvGuard::redirect_to(temp_dir.path());

        let summaries = serde_json::json!({
            "cascadeTrajectories": [
                {"cascadeId": "session-fast", "lastModifiedTime": 300, "stepCount": 1},
                {"cascadeId": "session-stalled", "lastModifiedTime": 200, "stepCount": 1},
                {"cascadeId": "session-later", "lastModifiedTime": 100, "stepCount": 1}
            ]
        })
        .to_string();

        let (release_tx, release_rx) = mpsc::channel::<()>();
        let (port, _) = serve_rpc_requests(move |method, body| match method {
            "GetAllCascadeTrajectories" => Some((200, summaries.clone())),
            "GetCascadeTrajectoryGeneratorMetadata" if body["cascadeId"] == "session-fast" => {
                Some((200, timestamped_test_metadata(10, 5)))
            }
            "GetCascadeTrajectoryGeneratorMetadata" if body["cascadeId"] == "session-stalled" => {
                // Stall until the explicit budget expires so the in-flight transport
                // returns an I/O timeout (not SyncDeadlineExpiredError).
                let _ = release_rx.recv_timeout(Duration::from_secs(5));
                None
            }
            _ => None,
        });
        remember_rpc_transport(1, port, RpcTransport::PlainHttp);
        let connection = enrichment_test_connection(port);

        let result = sync_antigravity_cache_with_connections_and_budget(
            std::slice::from_ref(&connection),
            true,
            Some(250),
        );
        drop(release_tx);

        assert!(
            result.synced && !result.partial && result.error.is_none(),
            "in-flight RPC timeout at explicit budget expiry must checkpoint cleanly without partial_error: {result:?}"
        );
        assert_eq!(result.sessions, 1);
        assert_eq!(result.failed_sessions, 0);

        let checkpointed = load_antigravity_manifest().unwrap();
        assert_eq!(checkpointed.sessions.len(), 1);
        assert_eq!(checkpointed.sessions[0].session_id, "session-fast");
    }

    #[test]
    #[serial]
    fn repeated_budgeted_syncs_complete_historical_filesystem_sessions_past_first_prefix() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _guard = TestEnvGuard::redirect_to(temp_dir.path());

        let brain_dir = temp_dir.path().join(".gemini/antigravity/brain");
        fs::create_dir_all(&brain_dir).unwrap();
        for (idx, session_id) in ["hist-1", "hist-2", "hist-3"].iter().enumerate() {
            let dir = brain_dir.join(session_id);
            fs::create_dir_all(&dir).unwrap();
            let marker = dir.join("note.txt");
            fs::write(&marker, "x").unwrap();
            let ts = UNIX_EPOCH + Duration::from_secs(1_700_000_000 + (3 - idx) as u64 * 100);
            fs::File::options()
                .write(true)
                .open(&marker)
                .unwrap()
                .set_modified(ts)
                .unwrap();
        }

        // RPC summary list omits all historical filesystem-discovered sessions.
        let empty_summaries = serde_json::json!({ "cascadeTrajectories": [] }).to_string();

        static HIST_CLOCK_START: OnceLock<Instant> = OnceLock::new();
        static HIST_CLOCK_ELAPSED_MS: AtomicUsize = AtomicUsize::new(0);
        fn hist_test_clock() -> Instant {
            *HIST_CLOCK_START.get_or_init(Instant::now)
                + Duration::from_millis(HIST_CLOCK_ELAPSED_MS.load(Ordering::SeqCst) as u64)
        }

        let (port, seen) = serve_rpc_requests(move |method, _| match method {
            "GetAllCascadeTrajectories" => Some((200, empty_summaries.clone())),
            "GetCascadeTrajectoryGeneratorMetadata" => {
                // Exhaust the 100ms budget after each single historical metadata fetch.
                HIST_CLOCK_ELAPSED_MS.store(200, Ordering::SeqCst);
                Some((200, timestamped_test_metadata(10, 5)))
            }
            _ => None,
        });
        let connection = enrichment_test_connection(port);

        // Pass 1: syncs 1 historical session, defers the other 2.
        HIST_CLOCK_ELAPSED_MS.store(0, Ordering::SeqCst);
        let pass1 = sync_antigravity_cache_impl_with_deadline(
            std::slice::from_ref(&connection),
            true,
            Some(SyncDeadline::with_clock(
                Duration::from_millis(100),
                hist_test_clock,
            )),
        )
        .unwrap();
        assert!(pass1.budget_exhausted && pass1.partial_error.is_none());
        assert_eq!(pass1.synced_sessions, 1);
        assert_eq!(load_antigravity_manifest().unwrap().sessions.len(), 1);

        // Pass 2: skips the already-checkpointed session and advances to the 2nd.
        HIST_CLOCK_ELAPSED_MS.store(0, Ordering::SeqCst);
        let pass2 = sync_antigravity_cache_impl_with_deadline(
            std::slice::from_ref(&connection),
            true,
            Some(SyncDeadline::with_clock(
                Duration::from_millis(100),
                hist_test_clock,
            )),
        )
        .unwrap();
        assert!(pass2.budget_exhausted && pass2.partial_error.is_none());
        assert_eq!(pass2.synced_sessions, 1);
        assert_eq!(load_antigravity_manifest().unwrap().sessions.len(), 2);

        // Pass 3: advances to the 3rd and finishes all historical sessions.
        HIST_CLOCK_ELAPSED_MS.store(0, Ordering::SeqCst);
        let pass3 = sync_antigravity_cache_impl_with_deadline(
            std::slice::from_ref(&connection),
            true,
            Some(SyncDeadline::with_clock(
                Duration::from_millis(100),
                hist_test_clock,
            )),
        )
        .unwrap();
        assert!(!pass3.budget_exhausted && pass3.partial_error.is_none());
        assert_eq!(pass3.synced_sessions, 1);
        assert_eq!(pass3.retained_sessions, 2);
        assert_eq!(load_antigravity_manifest().unwrap().sessions.len(), 3);

        // Pass 4: all 3 unchanged historical sessions reuse cache with 0 metadata RPCs.
        seen.lock().unwrap().clear();
        HIST_CLOCK_ELAPSED_MS.store(0, Ordering::SeqCst);
        let pass4 = sync_antigravity_cache_impl_with_deadline(
            std::slice::from_ref(&connection),
            true,
            Some(SyncDeadline::with_clock(
                Duration::from_millis(100),
                hist_test_clock,
            )),
        )
        .unwrap();
        assert!(!pass4.budget_exhausted && pass4.partial_error.is_none());
        assert_eq!(pass4.synced_sessions, 0);
        assert_eq!(pass4.retained_sessions, 3);
        assert_eq!(
            seen.lock()
                .unwrap()
                .iter()
                .filter(|m| *m == "GetCascadeTrajectoryGeneratorMetadata")
                .count(),
            0
        );
    }

    #[test]
    #[serial]
    fn historical_session_with_failed_enrichment_retries_and_does_not_starve_unvisited() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _guard = TestEnvGuard::redirect_to(temp_dir.path());

        let brain_dir = temp_dir.path().join(".gemini/antigravity/brain");
        fs::create_dir_all(&brain_dir).unwrap();
        // `hist-a` has the newer mtime so it runs first; `hist-b` is unvisited until pass 2.
        // Use timestamps strictly after directory creation so `latest_modified_in_dir`
        // picks each marker's mtime rather than the parent directory's creation time.
        let base_time = SystemTime::now();
        for (session_id, offset_secs) in [("hist-a", 200u64), ("hist-b", 100u64)] {
            let dir = brain_dir.join(session_id);
            fs::create_dir_all(&dir).unwrap();
            let marker = dir.join("note.txt");
            fs::write(&marker, "x").unwrap();
            let ts = base_time + Duration::from_secs(offset_secs);
            fs::File::options()
                .write(true)
                .open(&marker)
                .unwrap()
                .set_modified(ts)
                .unwrap();
        }

        let empty_summaries = serde_json::json!({ "cascadeTrajectories": [] }).to_string();
        let fail_enrichment = Arc::new(AtomicBool::new(true));
        let fail_enrichment_srv = Arc::clone(&fail_enrichment);

        static ENRICH_CLOCK_START: OnceLock<Instant> = OnceLock::new();
        static ENRICH_CLOCK_ELAPSED_MS: AtomicUsize = AtomicUsize::new(0);
        fn enrich_test_clock() -> Instant {
            *ENRICH_CLOCK_START.get_or_init(Instant::now)
                + Duration::from_millis(ENRICH_CLOCK_ELAPSED_MS.load(Ordering::SeqCst) as u64)
        }

        let recovered_ts: i64 = 1_712_345_678_000;
        let recovered_trajectory = serde_json::json!({
            "trajectory": {
                "steps": [{
                    "metadata": {
                        "createdAt": recovered_ts,
                        "modelUsage": {
                            "responseId": "response-1",
                            "messageId": "message-1"
                        }
                    }
                }]
            }
        })
        .to_string();

        let (port, seen) = serve_rpc_requests(move |method, body| match method {
            "GetAllCascadeTrajectories" => Some((200, empty_summaries.clone())),
            "GetCascadeTrajectoryGeneratorMetadata" => {
                // Exhaust the 100ms budget after each historical session so pass 1
                // only visits hist-a and pass 2 must prioritize unvisited hist-b.
                ENRICH_CLOCK_ELAPSED_MS.store(200, Ordering::SeqCst);
                if body["cascadeId"] == "hist-a" {
                    Some((200, metadata_needing_enrichment()))
                } else {
                    Some((200, timestamped_test_metadata(10, 5)))
                }
            }
            "GetCascadeTrajectory" => {
                if fail_enrichment_srv.load(Ordering::SeqCst) {
                    Some((500, "temporary enrichment error".to_string()))
                } else {
                    Some((200, recovered_trajectory.clone()))
                }
            }
            _ => None,
        });
        let connection = enrichment_test_connection(port);

        // Pass 1: hist-a exports with failed enrichment -> not remembered as answered.
        ENRICH_CLOCK_ELAPSED_MS.store(0, Ordering::SeqCst);
        let pass1 = sync_antigravity_cache_impl_with_deadline(
            std::slice::from_ref(&connection),
            true,
            Some(SyncDeadline::with_clock(
                Duration::from_millis(100),
                enrich_test_clock,
            )),
        )
        .unwrap();
        assert!(pass1.budget_exhausted && pass1.partial_error.is_none());
        let manifest1 = load_antigravity_manifest().unwrap();
        assert!(
            manifest1.sessions.iter().any(|e| e.session_id == "hist-a"),
            "hist-a should be checkpointed"
        );
        assert!(
            !manifest1.rpc_sources.contains_key("hist-a"),
            "failed enrichment must not mark historical session reusable"
        );

        // Pass 2 (budgeted, enrichment still failing): unvisited hist-b MUST run ahead of
        // hist-a so a failing historical session never starves unvisited sessions.
        ENRICH_CLOCK_ELAPSED_MS.store(0, Ordering::SeqCst);
        let pass2 = sync_antigravity_cache_impl_with_deadline(
            std::slice::from_ref(&connection),
            true,
            Some(SyncDeadline::with_clock(
                Duration::from_millis(100),
                enrich_test_clock,
            )),
        )
        .unwrap();
        assert!(pass2.budget_exhausted && pass2.partial_error.is_none());
        let manifest2 = load_antigravity_manifest().unwrap();
        assert!(
            manifest2.sessions.iter().any(|e| e.session_id == "hist-b"),
            "unvisited hist-b must not be starved by hist-a's enrichment retry"
        );
        assert!(manifest2.rpc_sources.contains_key("hist-b"));

        // Pass 3 (enrichment endpoint recovered, unbounded): hist-a is retried and recovers
        // real timestamps, while hist-b is reused without another metadata RPC.
        fail_enrichment.store(false, Ordering::SeqCst);
        seen.lock().unwrap().clear();
        let pass3 =
            sync_antigravity_cache_with_connections(std::slice::from_ref(&connection), true);
        assert!(pass3.synced && !pass3.partial);
        assert_eq!(pass3.sessions, 1, "only hist-a should be re-fetched");
        assert_eq!(pass3.retained_sessions, 1, "hist-b should be reused");
        let manifest3 = load_antigravity_manifest().unwrap();
        let entry_a_recovered = manifest3
            .sessions
            .iter()
            .find(|e| e.session_id == "hist-a")
            .unwrap();
        assert!(
            manifest3.rpc_sources.contains_key("hist-a"),
            "hist-a should become reusable once enrichment succeeds"
        );
        let artifact_a_path =
            resolve_cache_relative_artifact_path(&entry_a_recovered.artifact_path).unwrap();
        let usage_row =
            cached_artifact_usage_lines(BufReader::new(fs::File::open(artifact_a_path).unwrap()))
                .next()
                .expect("usage row present");
        assert_eq!(
            usage_row["timestamp"].as_i64(),
            Some(recovered_ts),
            "hist-a must recover real usage timestamp after enrichment recovers"
        );
    }

    #[test]
    #[serial]
    fn rewritten_uses_file_mtime_without_summary_timestamp_preserves_prior_mtime() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _guard = TestEnvGuard::redirect_to(temp_dir.path());

        let historical_ms: i64 = 1_732_406_400_000;
        let expected_mtime = UNIX_EPOCH + Duration::from_millis(historical_ms as u64);
        let initial = "{\"type\":\"usage\",\"timestamp\":null,\"input\":10}\n";
        let path =
            write_session_artifact("undated-preserve", initial, true, Some(historical_ms)).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().modified().unwrap(),
            expected_mtime
        );

        // Rewriting with changed contents when summary last_modified_ms is None
        // (or <= 0) must preserve the existing file's mtime instead of dating it now().
        let updated = "{\"type\":\"usage\",\"timestamp\":null,\"input\":25}\n";
        write_session_artifact("undated-preserve", updated, true, None).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), updated);
        assert_eq!(
            fs::metadata(&path).unwrap().modified().unwrap(),
            expected_mtime,
            "rewritten uses_file_mtime artifact with None last_modified_ms must preserve prior mtime"
        );

        let updated_zero = "{\"type\":\"usage\",\"timestamp\":null,\"input\":30}\n";
        write_session_artifact("undated-preserve", updated_zero, true, Some(0)).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().modified().unwrap(),
            expected_mtime,
            "rewritten uses_file_mtime artifact with <=0 last_modified_ms must preserve prior mtime"
        );
    }

    #[test]
    fn plaintext_rpc_multi_chunk_read_enforces_total_deadline() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut req_buf = [0u8; 1024];
            let _ = stream.read(&mut req_buf);
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            );
            // Trickle 1-byte chunks every 70ms so each individual read is faster than
            // the 180ms total budget, while the full transfer exceeds it.
            for _ in 0..8 {
                if stream.write_all(b"1\r\na\r\n").is_err() {
                    return;
                }
                let _ = stream.flush();
                thread::sleep(Duration::from_millis(70));
            }
            let _ = stream.write_all(b"0\r\n\r\n");
        });

        let connection = enrichment_test_connection(port);
        let started = Instant::now();
        let err = rpc_request_plain_http(
            &connection,
            "GetCascadeTrajectory",
            &serde_json::json!({}),
            Duration::from_millis(180),
            64 * 1024,
        )
        .unwrap_err();
        let elapsed = started.elapsed();
        let _ = server.join();

        assert!(
            is_deadline_expired_error(&err) || is_rpc_timeout_error(&err),
            "expected deadline/timeout error on slow multi-chunk transfer, got: {err:#}"
        );
        assert!(
            elapsed < Duration::from_millis(500),
            "multi-chunk read must enforce total deadline rather than per-read timeout; elapsed={elapsed:?}"
        );
    }

    #[test]
    #[serial]
    fn slow_uncached_historical_session_does_not_starve_faster_historical_session() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _guard = TestEnvGuard::redirect_to(temp_dir.path());

        let brain_dir = temp_dir.path().join(".gemini/antigravity/brain");
        fs::create_dir_all(&brain_dir).unwrap();
        let base_time = SystemTime::now();
        // `hist-slow` is newer than `hist-fast` so pass 1 attempts `hist-slow` first.
        for (session_id, offset_secs) in [("hist-slow", 200u64), ("hist-fast", 100u64)] {
            let dir = brain_dir.join(session_id);
            fs::create_dir_all(&dir).unwrap();
            let marker = dir.join("note.txt");
            fs::write(&marker, "x").unwrap();
            fs::File::options()
                .write(true)
                .open(&marker)
                .unwrap()
                .set_modified(base_time + Duration::from_secs(offset_secs))
                .unwrap();
        }

        let empty_summaries = serde_json::json!({ "cascadeTrajectories": [] }).to_string();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let (port, _) = serve_rpc_requests(move |method, body| match method {
            "GetAllCascadeTrajectories" => Some((200, empty_summaries.clone())),
            "GetCascadeTrajectoryGeneratorMetadata" if body["cascadeId"] == "hist-slow" => {
                let _ = release_rx.recv_timeout(Duration::from_secs(2));
                None
            }
            "GetCascadeTrajectoryGeneratorMetadata" if body["cascadeId"] == "hist-fast" => {
                Some((200, timestamped_test_metadata(10, 5)))
            }
            _ => None,
        });
        remember_rpc_transport(1, port, RpcTransport::PlainHttp);
        let connection = enrichment_test_connection(port);

        // Pass 1: attempts `hist-slow`, times out cleanly on explicit budget, and persists
        // its attempt timestamp in `manifest.last_attempted_ms`.
        let pass1 = sync_antigravity_cache_with_connections_and_budget(
            std::slice::from_ref(&connection),
            true,
            Some(150),
        );
        // Unblock the single-threaded mock server's pass-1 handler before starting pass 2.
        let _ = release_tx.send(());
        assert!(
            pass1.synced && !pass1.partial && pass1.error.is_none(),
            "pass 1 should checkpoint cleanly: {pass1:?}"
        );
        assert_eq!(pass1.sessions, 0);

        // Pass 2: `hist-fast` (unattempted) MUST sort ahead of `hist-slow` and complete.
        let pass2 = sync_antigravity_cache_with_connections_and_budget(
            std::slice::from_ref(&connection),
            true,
            Some(250),
        );
        drop(release_tx);
        assert!(
            pass2.synced && !pass2.partial && pass2.error.is_none(),
            "pass 2 should checkpoint cleanly: {pass2:?}"
        );
        assert_eq!(pass2.sessions, 1);
        let manifest = load_antigravity_manifest().unwrap();
        assert!(
            manifest
                .sessions
                .iter()
                .any(|e| e.session_id == "hist-fast"),
            "hist-fast must advance on pass 2 instead of being starved by hist-slow"
        );
    }

    #[test]
    #[serial]
    fn non_reusable_tier2_summaries_rotate_fairly_and_do_not_starve_later_or_historical_sessions() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _guard = TestEnvGuard::redirect_to(temp_dir.path());

        // Seed 2 unchanged idle listed summaries (no desktop DB -> non-reusable tier 2)
        // plus 1 unvisited historical session under `brain/`.
        let mut initial_manifest = AntigravityManifest::default();
        for (id, ts) in [("tier2-a", 300i64), ("tier2-b", 200i64)] {
            let contents = "{\"type\":\"usage\",\"timestamp\":1700000000000,\"input\":1}\n";
            let path = write_session_artifact(id, contents, false, None).unwrap();
            initial_manifest.sessions.push(ManifestSessionEntry {
                session_id: id.to_string(),
                artifact_path: to_relative_artifact_path(&path).unwrap(),
                last_modified_ms: Some(ts),
                step_count: Some(1),
                connection_fingerprint: "pid:1:port:1".to_string(),
                artifact_hash: None,
                historical_rpc_reusable: false,
            });
        }
        save_antigravity_manifest(&initial_manifest).unwrap();

        let hist_dir = temp_dir.path().join(".gemini/antigravity/brain/hist-c");
        fs::create_dir_all(&hist_dir).unwrap();
        fs::write(hist_dir.join("note.txt"), "x").unwrap();

        let summaries = serde_json::json!({
            "cascadeTrajectories": [
                {"cascadeId": "tier2-a", "lastModifiedTime": 300, "stepCount": 1, "status": "CASCADE_RUN_STATUS_IDLE"},
                {"cascadeId": "tier2-b", "lastModifiedTime": 200, "stepCount": 1, "status": "CASCADE_RUN_STATUS_IDLE"}
            ]
        })
        .to_string();

        static ROT_CLOCK_START: OnceLock<Instant> = OnceLock::new();
        static ROT_CLOCK_ELAPSED_MS: AtomicUsize = AtomicUsize::new(0);
        fn rot_test_clock() -> Instant {
            *ROT_CLOCK_START.get_or_init(Instant::now)
                + Duration::from_millis(ROT_CLOCK_ELAPSED_MS.load(Ordering::SeqCst) as u64)
        }

        let visited_order = Arc::new(Mutex::new(Vec::<String>::new()));
        let visited_srv = Arc::clone(&visited_order);
        let (port, _) = serve_rpc_requests(move |method, body| match method {
            "GetAllCascadeTrajectories" => Some((200, summaries.clone())),
            "GetCascadeTrajectoryGeneratorMetadata" => {
                if let Some(id) = body["cascadeId"].as_str() {
                    visited_srv.lock().unwrap().push(id.to_string());
                }
                ROT_CLOCK_ELAPSED_MS.store(200, Ordering::SeqCst);
                Some((200, timestamped_test_metadata(10, 5)))
            }
            _ => None,
        });
        let connection = enrichment_test_connection(port);

        // Run 3 single-session budgeted passes: must visit tier2-a, then tier2-b, then hist-c.
        for _ in 0..3 {
            ROT_CLOCK_ELAPSED_MS.store(0, Ordering::SeqCst);
            let outcome = sync_antigravity_cache_impl_with_deadline(
                std::slice::from_ref(&connection),
                true,
                Some(SyncDeadline::with_clock(
                    Duration::from_millis(100),
                    rot_test_clock,
                )),
            )
            .unwrap();
            assert!(outcome.partial_error.is_none());
        }

        assert_eq!(
            *visited_order.lock().unwrap(),
            vec!["tier2-a", "tier2-b", "hist-c"],
            "non-reusable tier-2 summaries must rotate fairly and let unvisited historical sessions run"
        );
    }

    #[test]
    #[serial]
    fn partial_budgeted_pass_cleans_superseded_path_for_visited_session_only() {
        let temp_dir = tempfile::tempdir().unwrap();
        let _guard = TestEnvGuard::redirect_to(temp_dir.path());

        let sessions_dir = get_antigravity_sessions_dir().unwrap();
        fs::create_dir_all(&sessions_dir).unwrap();
        // Legacy artifact path for a visited session whose path changes on rewrite.
        let legacy_visited = sessions_dir.join("session_visited_legacy.jsonl");
        fs::write(&legacy_visited, "{\"type\":\"usage\",\"input\":1}\n").unwrap();
        let unvisited_artifact = sessions_dir.join("session_unvisited_legacy.jsonl");
        fs::write(&unvisited_artifact, "{\"type\":\"usage\",\"input\":2}\n").unwrap();

        let initial_manifest = AntigravityManifest {
            version: ANTIGRAVITY_MANIFEST_VERSION,
            synced_at: Some("2026-12-01T00:00:00Z".to_string()),
            connections: Vec::new(),
            sessions: vec![
                ManifestSessionEntry {
                    session_id: "session/visited".to_string(),
                    artifact_path: to_relative_artifact_path(&legacy_visited).unwrap(),
                    last_modified_ms: Some(100),
                    step_count: Some(1),
                    connection_fingerprint: "pid:1:port:1".to_string(),
                    artifact_hash: None,
                    historical_rpc_reusable: false,
                },
                ManifestSessionEntry {
                    session_id: "session/unvisited".to_string(),
                    artifact_path: to_relative_artifact_path(&unvisited_artifact).unwrap(),
                    last_modified_ms: Some(50),
                    step_count: Some(1),
                    connection_fingerprint: "pid:1:port:1".to_string(),
                    artifact_hash: None,
                    historical_rpc_reusable: false,
                },
            ],
            ..Default::default()
        };
        save_antigravity_manifest(&initial_manifest).unwrap();

        let summaries = serde_json::json!({
            "cascadeTrajectories": [
                {"cascadeId": "session/visited", "lastModifiedTime": 300, "stepCount": 2},
                {"cascadeId": "session/unvisited", "lastModifiedTime": 200, "stepCount": 2}
            ]
        })
        .to_string();

        static PARTIAL_CLEAN_START: OnceLock<Instant> = OnceLock::new();
        static PARTIAL_CLEAN_ELAPSED_MS: AtomicUsize = AtomicUsize::new(0);
        fn partial_clean_clock() -> Instant {
            *PARTIAL_CLEAN_START.get_or_init(Instant::now)
                + Duration::from_millis(PARTIAL_CLEAN_ELAPSED_MS.load(Ordering::SeqCst) as u64)
        }
        PARTIAL_CLEAN_ELAPSED_MS.store(0, Ordering::SeqCst);

        let (port, _) = serve_rpc_requests(move |method, _| match method {
            "GetAllCascadeTrajectories" => Some((200, summaries.clone())),
            "GetCascadeTrajectoryGeneratorMetadata" => {
                PARTIAL_CLEAN_ELAPSED_MS.store(200, Ordering::SeqCst);
                Some((200, timestamped_test_metadata(10, 5)))
            }
            _ => None,
        });
        let connection = enrichment_test_connection(port);

        let outcome = sync_antigravity_cache_impl_with_deadline(
            std::slice::from_ref(&connection),
            true,
            Some(SyncDeadline::with_clock(
                Duration::from_millis(100),
                partial_clean_clock,
            )),
        )
        .unwrap();
        assert!(outcome.budget_exhausted && outcome.partial_error.is_none());
        assert!(
            !legacy_visited.exists(),
            "superseded artifact path for visited session should be cleaned up on partial pass"
        );
        assert!(
            unvisited_artifact.exists(),
            "unvisited session artifact must never be pruned on partial pass"
        );
    }
}
