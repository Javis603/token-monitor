use crate::{capy, cursor, devin_cloud, factory_cloud, hindsight, warp};
use std::path::PathBuf;

/// Keep account lookup and cache refresh outside the scanner. In particular,
/// take the Cursor snapshot before attempting a refresh, and bind Factory
/// reports to the identity verified during this same preflight.
pub struct Preflight {
    pub warnings: Vec<String>,
    pub factory_subscription_identity: Option<String>,
    cursor_sync: Option<cursor::SyncCursorResult>,
    had_cursor_cache: bool,
    explicit_cursor_filter: bool,
}
impl Preflight {
    pub fn prepare(home: &Option<String>, clients: &Option<Vec<String>>) -> Self {
        let had_cursor_cache = has_cursor_usage_cache_for_report(home);
        let explicit_cursor_filter = client_filter_explicitly_requests_cursor(clients);
        let cursor_sync = auto_sync_cursor_for_local_report(home, clients);
        auto_sync_capy_for_local_report(home, clients);
        auto_sync_devin_cloud_for_local_report(home, clients);
        let factory_subscription_identity = auto_sync_factory_cloud_for_local_report(home, clients);
        Self {
            warnings: setup_warnings_for_report(home, clients),
            factory_subscription_identity,
            cursor_sync,
            had_cursor_cache,
            explicit_cursor_filter,
        }
    }

    pub fn emit_warnings(&self, graph: bool) {
        emit_cursor_sync_warning(
            self.cursor_sync.as_ref(),
            self.had_cursor_cache,
            self.explicit_cursor_filter,
        );
        if graph {
            emit_cursor_setup_warnings(&self.warnings);
        }
    }
}
fn client_filter_includes_cursor(clients: &Option<Vec<String>>) -> bool {
    clients
        .as_ref()
        .is_none_or(|sources| sources.iter().any(|source| source == "cursor"))
}

fn client_filter_explicitly_requests_cursor(clients: &Option<Vec<String>>) -> bool {
    clients
        .as_ref()
        .is_some_and(|sources| sources.iter().any(|source| source == "cursor"))
}

fn client_filter_explicitly_requests_warp(clients: &Option<Vec<String>>) -> bool {
    clients
        .as_ref()
        .is_some_and(|sources| sources.iter().any(|source| source == "warp"))
}

fn client_filter_explicitly_requests_hindsight(clients: &Option<Vec<String>>) -> bool {
    clients
        .as_ref()
        .is_some_and(|sources| sources.iter().any(|source| source == "hindsight"))
}

#[derive(Debug)]
struct CursorSetupState {
    has_credentials: bool,
    has_cache: bool,
    cache_glob: String,
    home_override: bool,
}

fn cursor_setup_state(home_dir: &Option<String>) -> Option<CursorSetupState> {
    let (home_path, home_override) = match home_dir {
        Some(home) => (PathBuf::from(home), true),
        None => (crate::paths::home_dir()?, false),
    };
    let has_credentials = if home_override {
        cursor::has_active_credentials_in_home(&home_path)
    } else {
        cursor::is_cursor_logged_in()
    };
    let has_cache = cursor::has_cursor_usage_cache_in_home(&home_path, !home_override);
    let cache_glob = cursor::usage_cache_glob(&home_path, !home_override);

    Some(CursorSetupState {
        has_credentials,
        has_cache,
        cache_glob,
        home_override,
    })
}

fn has_cursor_usage_cache_for_report(home_dir: &Option<String>) -> bool {
    cursor_setup_state(home_dir).is_some_and(|state| state.has_cache)
}

fn cursor_setup_warnings_for_report(
    home_dir: &Option<String>,
    clients: &Option<Vec<String>>,
) -> Vec<String> {
    if !client_filter_explicitly_requests_cursor(clients) {
        return Vec::new();
    }

    let Some(state) = cursor_setup_state(home_dir) else {
        return vec![
            "Cursor usage requires Tokscale's Cursor API cache, but the home directory could not be resolved. Run `tokscale cursor login` (auto-detects Cursor desktop when signed in) and `tokscale cursor sync --json`. Tokscale does not parse local `~/.cursor` session data.".to_string(),
        ];
    };
    if state.has_cache {
        return Vec::new();
    }

    let action = if state.home_override {
        "run `tokscale cursor login` (auto-detects Cursor desktop when signed in) and `tokscale cursor sync --json`, or populate that cache before running a report with --home"
    } else if state.has_credentials {
        "run `tokscale cursor sync --json`"
    } else {
        "run `tokscale cursor login` (auto-detects Cursor desktop when signed in) and `tokscale cursor sync --json`"
    };

    vec![format!(
        "Cursor usage requires Tokscale's Cursor API cache at `{}`; {}. Tokscale does not parse local `~/.cursor` session data.",
        state.cache_glob, action
    )]
}

fn emit_cursor_setup_warnings(warnings: &[String]) {
    if warnings.is_empty() {
        return;
    }

    use colored::Colorize;
    for warning in warnings {
        eprintln!("{}", format!("  Warning: {}", warning).yellow());
    }
}

fn warp_setup_warnings_for_report(
    home_dir: &Option<String>,
    clients: &Option<Vec<String>>,
) -> Vec<String> {
    if !client_filter_explicitly_requests_warp(clients) {
        return Vec::new();
    }

    let (home_path, home_override) = match home_dir {
        Some(home) => (PathBuf::from(home), true),
        None => match crate::paths::home_dir() {
            Some(home) => (home, false),
            None => {
                return vec![
                    "Warp usage requires Tokscale's Warp aggregate cache, but the home directory could not be resolved. Tokscale does not parse local Warp transcripts.".to_string(),
                ];
            }
        },
    };
    let has_cache = if home_override {
        warp::has_usage_cache_in_home(&home_path)
    } else {
        warp::load_usage_cache().is_some()
    };
    if has_cache {
        return Vec::new();
    }

    let cache_glob = if home_override {
        home_path
            .join(".config/tokscale/warp-cache/usage*.json")
            .to_string_lossy()
            .to_string()
    } else {
        "~/.config/tokscale/warp-cache/usage*.json".to_string()
    };
    let action = if home_override {
        "run `tokscale warp sync` for the default profile or populate that cache before running a report with --home"
    } else if warp::has_credentials() {
        "run `tokscale warp sync`"
    } else {
        "run `tokscale warp login` and `tokscale warp sync`"
    };

    vec![format!(
        "Warp usage requires Tokscale's aggregate API cache at `{}`; {}. Tokscale does not parse local Warp/Oz session transcripts and does not infer tokens from request counts.",
        cache_glob, action
    )]
}

fn hindsight_setup_warnings_for_report(
    home_dir: &Option<String>,
    clients: &Option<Vec<String>>,
) -> Vec<String> {
    if !client_filter_explicitly_requests_hindsight(clients) {
        return Vec::new();
    }

    let (home_path, home_override) = match home_dir {
        Some(home) => (Some(PathBuf::from(home)), true),
        None => (crate::paths::home_dir(), false),
    };

    let Some(home_ref) = home_path.as_deref() else {
        return vec![
            "Hindsight usage requires Tokscale's Hindsight API cache, but the home directory could not be resolved. Run `tokscale hindsight sync`. Tokscale does not parse the local Hindsight database.".to_string(),
        ];
    };

    let has_cache = hindsight::has_hindsight_usage_cache_in_home(if home_override {
        Some(home_ref)
    } else {
        None
    });

    if has_cache {
        return Vec::new();
    }

    let cache_glob = if home_override {
        home_ref
            .join(".hindsight/usage/*.jsonl")
            .to_string_lossy()
            .to_string()
    } else if let Ok(val) = std::env::var("HINDSIGHT_HOME") {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            format!("{}/usage/*.jsonl", trimmed)
        } else {
            "~/.hindsight/usage/*.jsonl".to_string()
        }
    } else {
        "~/.hindsight/usage/*.jsonl".to_string()
    };

    let action = if home_override {
        "run `tokscale hindsight sync` or populate that cache before running a report with --home"
    } else {
        "run `tokscale hindsight sync`"
    };

    vec![format!(
        "Hindsight usage requires Tokscale's Hindsight ledger cache at `{}`; {}. Tokscale does not parse the local Hindsight database.",
        cache_glob, action
    )]
}

fn setup_warnings_for_report(
    home_dir: &Option<String>,
    clients: &Option<Vec<String>>,
) -> Vec<String> {
    let mut warnings = cursor_setup_warnings_for_report(home_dir, clients);
    warnings.extend(warp_setup_warnings_for_report(home_dir, clients));
    warnings.extend(hindsight_setup_warnings_for_report(home_dir, clients));
    warnings
}

fn should_auto_sync_cursor_for_local_report(
    home_dir: &Option<String>,
    clients: &Option<Vec<String>>,
) -> bool {
    !tm_core::network::is_offline() && home_dir.is_none() && client_filter_includes_cursor(clients)
}

fn auto_sync_cursor_for_local_report(
    home_dir: &Option<String>,
    clients: &Option<Vec<String>>,
) -> Option<cursor::SyncCursorResult> {
    if !should_auto_sync_cursor_for_local_report(home_dir, clients)
        || !cursor::ensure_cursor_session_for_sync()
    {
        return None;
    }

    // Skip the implicit refresh when each expected Cursor account cache is
    // recent enough — running `tokscale models` 30× in a script must not
    // produce 30 Cursor API calls. The manual `tokscale cursor sync` command
    // bypasses this gate.
    if cursor::cursor_usage_cache_is_fresh(cursor::CURSOR_AUTO_SYNC_FRESHNESS) {
        return None;
    }

    Some(run_best_effort_cursor_sync_with_runtime_factory(
        tokio::runtime::Runtime::new,
    ))
}

fn run_best_effort_cursor_sync_with_runtime_factory<F>(build_runtime: F) -> cursor::SyncCursorResult
where
    F: FnOnce() -> std::io::Result<tokio::runtime::Runtime>,
{
    match build_runtime() {
        Ok(rt) => rt.block_on(async { cursor::sync_cursor_cache(false).await }),
        Err(error) => cursor::SyncCursorResult {
            synced: false,
            rows: 0,
            error: Some(format!(
                "Failed to initialize Cursor sync runtime: {}",
                error
            )),
        },
    }
}

fn client_filter_includes_source(clients: &Option<Vec<String>>, client: &str) -> bool {
    clients
        .as_ref()
        .is_none_or(|sources| sources.iter().any(|source| source == client))
}

fn client_filter_includes_capy(clients: &Option<Vec<String>>) -> bool {
    client_filter_includes_source(clients, "capy")
}

/// Refreshes the Capy usage cache before a local report when a key is saved.
/// Capy keeps no local token record, so a stale cache silently undercounts.
fn auto_sync_capy_for_local_report(home_dir: &Option<String>, clients: &Option<Vec<String>>) {
    if home_dir.is_some() || !client_filter_includes_capy(clients) {
        return;
    }
    if let Some(warning) = capy::auto_sync_for_local_report() {
        use colored::Colorize;
        eprintln!("{}", warning.yellow());
    }
}

fn auto_sync_devin_cloud_for_local_report(
    home_dir: &Option<String>,
    clients: &Option<Vec<String>>,
) {
    if home_dir.is_some() || !client_filter_includes_source(clients, "devin-cloud") {
        return;
    }
    if let Some(warning) = devin_cloud::auto_sync_for_local_report() {
        use colored::Colorize;
        eprintln!("{}", warning.yellow());
    }
}

fn auto_sync_factory_cloud_for_local_report(
    home_dir: &Option<String>,
    clients: &Option<Vec<String>>,
) -> Option<String> {
    if home_dir.is_some() || !client_filter_includes_source(clients, "factory-cloud") {
        return None;
    }
    let preflight = factory_cloud::auto_sync_for_local_report();
    if let Some(warning) = preflight.warning {
        use colored::Colorize;
        eprintln!("{}", warning.yellow());
    }
    preflight.subscription_identity
}

fn emit_cursor_sync_warning(
    sync: Option<&cursor::SyncCursorResult>,
    had_cursor_cache: bool,
    explicit_cursor_filter: bool,
) {
    let Some(sync) = sync else {
        return;
    };
    let Some(error) = sync.error.as_ref() else {
        return;
    };
    if sync.synced || had_cursor_cache || explicit_cursor_filter {
        use colored::Colorize;
        let prefix = if sync.synced {
            "Cursor sync warning"
        } else if had_cursor_cache {
            "Cursor sync failed; using cached data"
        } else {
            "Cursor sync failed"
        };
        eprintln!("{}", format!("  {}: {}", prefix, error).yellow());
    }
}
