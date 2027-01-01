mod capabilities;
mod client_diagnostics;
mod filters;
mod graph;
mod models;
mod pricing;
mod serve;
mod token_monitor;

use anyhow::{bail, Result};
use clap::{parser::ValueSource, Args, FromArgMatches, Parser, Subcommand};
use filters::{build_client_filter, ClientFlags};
use tm_core::{BucketTimezone, ReportOptions, ReportWindow, ScopedLocalReport};
use tm_sources::{amp, antigravity, cursor, preflight::Preflight, settings};

#[derive(Parser)]
#[command(
    name = "tm-engine",
    version,
    about = "Token Monitor JSON collection engine"
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Commands>,
    #[arg(long, global = true)]
    offline: bool,
    #[arg(long)]
    debug: bool,
    #[command(flatten)]
    report: Models,
    #[arg(
        long = "window",
        value_name = "NAME:SINCE:UNTIL",
        requires = "json",
        conflicts_with_all = ["today", "yesterday", "week", "month", "since", "until", "year"],
        help = "Report several date windows from one scan, keyed by NAME (repeatable, --json only). SINCE and UNTIL are inclusive YYYY-MM-DD days; leave either empty for an open bound"
    )]
    windows: Vec<String>,

    #[arg(
        long,
        value_name = "PATH",
        global = true,
        help = "Read local session data from this home directory for local report commands"
    )]
    home: Option<String>,

    #[arg(
        long,
        global = true,
        value_name = "IANA",
        help = "Use this timezone for this JSON model or graph report only, without changing the saved timezone"
    )]
    bucket_timezone: Option<String>,
    #[arg(
        long,
        global = true,
        help = "Disable spinner (for AI agents and scripts)"
    )]
    no_spinner: bool,
}

#[derive(Args)]
struct Models {
    #[arg(long, help = "Output as JSON")]
    json: bool,
    #[arg(long)]
    hide_zero: bool,
    #[command(flatten)]
    clients: ClientFlags,

    #[command(flatten)]
    date: DateRangeFlags,
    #[arg(
        long,
        value_name = "STRATEGY",
        default_value = "client,model",
        help = format!("Grouping strategy for JSON output: {}", capabilities::group_by_modes().join(", "))
    )]
    group_by: String,

    #[arg(
        long = "merge-worktrees",
        help = "With --group-by workspace,model: fold git worktrees into their parent repository so each repo is one row"
    )]
    merge_worktrees: bool,
}
#[derive(Subcommand)]
enum Commands {
    Models(Models),
    #[command(about = "Describe this engine build and its supported reports as JSON")]
    Capabilities {
        #[arg(long, help = "Output as JSON (default)")]
        json: bool,
    },
    #[command(about = "Report local client counts and coverage diagnostics as JSON")]
    Clients {
        #[arg(long, required = true)]
        json: bool,
    },
    #[command(about = "Serve offline NDJSON reports on stdin and stdout (ndjson-serve-v1)")]
    Serve,
    #[command(about = "Show pricing for a model")]
    Pricing {
        #[arg(
            help = "Model ID, `refresh` (download catalogs), `list-overrides`, `validate-overrides`, or `explain` (local per-message pricing report)"
        )]
        model_id: String,
        #[arg(long, help = "Output as JSON")]
        json: bool,
        #[arg(
            long,
            help = "Force specific pricing source (custom, litellm, openrouter, or models.dev)"
        )]
        provider: Option<String>,
        #[arg(
            long,
            conflicts_with = "provider",
            help = "Pricing source (custom, litellm, openrouter, models.dev)"
        )]
        source: Option<String>,
        #[arg(
            long,
            help = "Exact log-declared billing channel; trim and ASCII case-insensitive"
        )]
        billing_provider: Option<String>,
        #[arg(
            long,
            help = "Fail validate-overrides on configuration errors (validation is always offline)"
        )]
        strict: bool,
    },
    #[command(about = "Export contribution graph data as JSON")]
    Graph {
        #[arg(long, help = "Write to file instead of stdout")]
        output: Option<String>,
        #[command(flatten)]
        clients: ClientFlags,
        #[command(flatten)]
        date: DateRangeFlags,
    },
    #[command(about = "Amp thread sync commands (exports threads via the amp CLI)")]
    Amp {
        #[command(subcommand)]
        subcommand: AmpSubcommand,
    },
    #[command(about = "Cursor API cache integration commands")]
    Cursor {
        #[command(subcommand)]
        subcommand: CursorSubcommand,
    },
    #[command(about = "Antigravity integration commands")]
    Antigravity {
        #[command(subcommand)]
        subcommand: AntigravitySubcommand,
    },
}
#[derive(Subcommand)]
enum AmpSubcommand {
    #[command(about = "Export Amp threads into the local cache via the amp CLI")]
    Sync {
        #[arg(long, help = "Output as JSON")]
        json: bool,
        #[arg(long, help = "Total sync timeout in seconds (default: 60)")]
        timeout: Option<u64>,
    },
}

#[derive(Subcommand)]
enum CursorSubcommand {
    #[cfg(target_os = "macos")]
    #[command(about = "Import the local Cursor session without prompting for a cookie")]
    ImportDesktop,
    #[command(about = "Logout from a Cursor account")]
    Logout {
        #[arg(long, help = "Account label or id")]
        name: Option<String>,
        #[arg(long, help = "Logout from all Cursor accounts")]
        all: bool,
        #[arg(long, help = "Also delete cached Cursor usage")]
        purge_cache: bool,
    },
    #[command(about = "Check Cursor authentication status")]
    Status {
        #[arg(long, help = "Account label or id")]
        name: Option<String>,
    },
    #[command(about = "List saved Cursor accounts")]
    Accounts {
        #[arg(long, help = "Output as JSON")]
        json: bool,
    },
    #[command(about = "Sync Cursor API usage into cursor-cache/usage*.json")]
    Sync {
        #[arg(long, help = "Output as JSON")]
        json: bool,
        #[arg(
            long,
            value_name = "SECONDS",
            value_parser = clap::value_parser!(u64).range(1..=cursor::CURSOR_MAX_SYNC_TIMEOUT_SECS),
            help = "Overall sync timeout in seconds, 1-86400 (overrides cursor.syncTimeoutSeconds in settings.json and the default dynamic budget)"
        )]
        timeout: Option<u64>,
        #[arg(
            long = "billing-since",
            value_name = "YYYY-MM-DD",
            help = "Start or backfill Cursor Billing V2 from this UTC date; coverage is tracked separately from the incremental watermark"
        )]
        billing_since: Option<String>,
        #[arg(
            long,
            help = "Sync only saved accounts without reading the desktop login"
        )]
        stored_only: bool,
    },
    #[command(about = "Switch active Cursor account")]
    Switch {
        #[arg(help = "Account label or id")]
        name: String,
    },
}
#[derive(Subcommand)]
enum AntigravitySubcommand {
    #[command(about = "Sync usage from running Antigravity language servers")]
    Sync {
        #[arg(
            long,
            value_name = "MS",
            value_parser = clap::value_parser!(u64).range(1..),
            help = "Stop starting new session RPCs after this wall-clock budget in milliseconds and checkpoint progress"
        )]
        budget_ms: Option<u64>,
    },
    #[command(about = "Show Antigravity sync status")]
    Status {
        #[arg(long, help = "Output as JSON")]
        json: bool,
    },
}
#[derive(Args, Clone, Debug, Default)]
pub struct DateRangeFlags {
    #[arg(
        long,
        help = "Show only today's usage",
        conflicts_with_all = ["yesterday", "week", "month", "since", "until", "year"]
    )]
    pub today: bool,
    #[arg(
        long,
        help = "Show only yesterday's usage",
        conflicts_with_all = ["week", "month", "since", "until", "year"]
    )]
    pub yesterday: bool,
    #[arg(
        long,
        help = "Show last 7 days",
        conflicts_with_all = ["month", "since", "until", "year"]
    )]
    pub week: bool,
    #[arg(
        long,
        help = "Show current month",
        conflicts_with_all = ["since", "until", "year"]
    )]
    pub month: bool,
    #[arg(long, help = "Start date (YYYY-MM-DD)")]
    pub since: Option<String>,
    #[arg(long, help = "End date (YYYY-MM-DD)")]
    pub until: Option<String>,
    #[arg(long, help = "Filter by year (YYYY)")]
    pub year: Option<String>,
}
impl Cli {
    fn parse_with_filter_placement(mut matches: clap::ArgMatches) -> Result<Self> {
        let explicit_group_by = matches.value_source("group_by") == Some(ValueSource::CommandLine);
        let cli = Self::from_arg_matches_mut(&mut matches)?;
        cli.validate_filter_placement(explicit_group_by)?;
        Ok(cli)
    }

    fn validate_filter_placement(&self, explicit_group_by: bool) -> Result<()> {
        // Only the bare command reads the root filters. Subcommands parse their own.
        let Some(command) = &self.command else {
            return Ok(());
        };
        let models = matches!(command, Commands::Models(_));
        let misplaced: Vec<_> = [
            (!self.report.clients.clients.is_empty(), "-c/--client"),
            (self.report.date.today, "--today"),
            (self.report.date.yesterday, "--yesterday"),
            (self.report.date.week, "--week"),
            (self.report.date.month, "--month"),
            (self.report.date.since.is_some(), "--since"),
            (self.report.date.until.is_some(), "--until"),
            (self.report.date.year.is_some(), "--year"),
            (self.report.json && models, "--json"),
            (explicit_group_by && models, "--group-by"),
        ]
        .into_iter()
        .filter_map(|(set, flag)| set.then_some(flag))
        .collect();
        anyhow::ensure!(
            misplaced.is_empty(),
            "Move {} after the subcommand or remove unsupported options. These options would otherwise be ignored.",
            misplaced.join(", ")
        );
        Ok(())
    }
}

fn validate_bucket_timezone(cli: &Cli) -> Result<Option<String>> {
    let Some(raw) = cli.bucket_timezone.as_deref() else {
        return Ok(None);
    };
    let allowed = match &cli.command {
        None => cli.report.json,
        Some(Commands::Models(args)) => args.json,
        Some(Commands::Graph { .. }) => true,
        _ => false,
    };
    if !allowed {
        anyhow::bail!("--bucket-timezone is supported only for JSON model reports and graph");
    }
    parse_zone(raw).map(Some)
}

fn parse_zone(raw: &str) -> Result<String> {
    let zone = tm_core::BucketTimezone::from_pinned_name(Some(raw));
    match zone.pinned_name() {
        Some(name) => Ok(name.to_owned()),
        None => anyhow::bail!("--bucket-timezone requires a valid IANA timezone name"),
    }
}

fn initialize(cli: &Cli, zone: Option<&str>) -> Result<()> {
    if cli.debug {
        tm_core::enable_codex_usage_debug();
    }
    if cli.offline {
        match &cli.command {
            None | Some(Commands::Models(_) | Commands::Graph {..} | Commands::Clients {..}) => {}
            Some(Commands::Pricing {model_id,..}) if !model_id.eq_ignore_ascii_case("refresh") => {}
            _ => bail!("This command requires online mode; omit --offline. Offline mode supports local reports, TUI, cached pricing and local imports"),
        }
        tm_core::network::go_offline();
    }
    if zone.is_none() {
        settings::pin_bucket_timezone_if_unset(&cli.home);
    }
    tm_core::model_alias::set_global(&settings::load_model_aliases_for_home(&cli.home));
    tm_core::opencode_model_name::set_global(tm_core::opencode_model_name::load_for_home(
        cli.home.as_deref().map(std::path::Path::new),
    ));
    Ok(())
}

fn main() -> Result<()> {
    let cli = token_monitor::parse_cli(std::env::args_os())?;
    let zone = validate_bucket_timezone(&cli)?;
    let windows = parse_report_windows(&cli)?;
    match cli.command {
        Some(Commands::Serve) => {
            anyhow::ensure!(
                cli.home.is_none(),
                "serve expects home in each request's params"
            );
            return serve::run();
        }
        Some(Commands::Capabilities { .. }) => {
            capabilities::print();
            return Ok(());
        }
        _ => initialize(&cli, zone.as_deref())?,
    }
    match cli.command {
        Some(Commands::Serve | Commands::Capabilities { .. }) => unreachable!(),
        None => scan(cli.report, cli.home, zone, Output::Models(windows)),
        Some(Commands::Clients { .. }) => client_diagnostics::report(cli.home),
        Some(Commands::Models(args)) => scan(args, cli.home, zone, Output::Models(windows)),
        Some(Commands::Graph {
            output,
            clients,
            date,
        }) => {
            let args = Models {
                json: true,
                hide_zero: false,
                clients,
                date,
                group_by: "client,model".into(),
                merge_worktrees: false,
            };
            scan(args, cli.home, zone, Output::Graph(output))
        }
        Some(Commands::Pricing {
            model_id,
            json,
            source,
            provider,
            billing_provider,
            strict,
        }) => {
            reject_unsupported_home_override(&cli.home, "pricing")?;
            pricing::lookup(
                &model_id,
                json,
                source.as_deref().or(provider.as_deref()),
                billing_provider.as_deref(),
                strict,
            )
        }
        Some(Commands::Amp { subcommand }) => {
            reject_unsupported_home_override(&cli.home, "amp")?;
            match subcommand {
                AmpSubcommand::Sync { json, timeout } => amp::run_amp_sync(json, timeout),
            }
        }
        Some(Commands::Cursor { subcommand }) => {
            reject_unsupported_home_override(&cli.home, "cursor")?;
            run_cursor_command(subcommand)
        }
        Some(Commands::Antigravity { subcommand }) => {
            reject_unsupported_home_override(&cli.home, "antigravity")?;
            run_antigravity_command(subcommand)
        }
    }
}

enum Output {
    Models(Vec<ReportWindow>),
    Graph(Option<String>),
}

fn scan(args: Models, home: Option<String>, zone: Option<String>, output: Output) -> Result<()> {
    let group_by = args.group_by.parse().map_err(anyhow::Error::msg)?;
    let clients = build_client_filter(args.clients, &home);
    let mut scanner_settings = settings::load_scanner_settings_for_home(&home);
    if let Some(zone) = zone {
        scanner_settings.bucket_timezone = Some(zone);
    }
    let options = report_options(
        home,
        clients,
        scanner_settings,
        &args.date,
        group_by,
        args.merge_worktrees,
    );
    let preflight = Preflight::prepare(&options.home_dir, &options.clients);
    let runtime = tokio::runtime::Runtime::new()?;
    let json = runtime.block_on(render(
        options,
        preflight,
        &output,
        Json::Pretty {
            hide_zero: args.hide_zero,
        },
    ))?;
    if let Output::Graph(Some(path)) = output {
        std::fs::write(path, json)?;
    } else {
        println!("{json}");
    }
    Ok(())
}

fn report_options(
    home: Option<String>,
    clients: Option<Vec<String>>,
    scanner_settings: tm_core::ScannerSettings,
    date: &DateRangeFlags,
    group_by: tm_core::GroupBy,
    merge_worktrees: bool,
) -> ReportOptions {
    let today = BucketTimezone::from_scanner_settings(&scanner_settings).today();
    let (since, until) = build_date_filter_for_date(date, today);
    ReportOptions {
        use_env_roots: home.is_none(),
        home_dir: home,
        clients,
        since,
        until,
        year: normalize_year_filter(date),
        group_by,
        worktree_rollup: worktree_rollup_from_flag(merge_worktrees),
        scanner_settings,
    }
}

enum Json {
    Pretty { hide_zero: bool },
    Line { session_titles: bool },
}

impl Json {
    fn encode(&self, value: &impl serde::Serialize) -> Result<String> {
        Ok(match self {
            Self::Pretty { .. } => serde_json::to_string_pretty(value)?,
            Self::Line { .. } => serde_json::to_string(value)?,
        })
    }
}

async fn render(
    options: ReportOptions,
    preflight: Preflight,
    output: &Output,
    json: Json,
) -> Result<String> {
    let identity = preflight.factory_subscription_identity.as_deref();
    match output {
        Output::Graph(_) => {
            let home = options.home_dir.clone();
            let report = ScopedLocalReport::new(options, identity);
            let result = report.graph().await.map_err(anyhow::Error::msg)?;
            preflight.emit_warnings(true);
            json.encode(&graph::format(
                &result,
                home.as_deref().map(std::path::Path::new),
            ))
        }
        Output::Models(windows) => {
            let (hide_zero, session_titles) = match json {
                Json::Pretty { hide_zero } => (hide_zero, true),
                Json::Line { session_titles } => (false, session_titles),
            };
            let formatter = models::Formatter {
                group_by: options.group_by.clone(),
                clients: options.clients.clone(),
                home: options.home_dir.clone(),
                warnings: preflight.warnings.clone(),
                hide_zero,
                session_titles,
            };
            let report = ScopedLocalReport::new(options, identity);
            let result = if windows.is_empty() {
                json.encode(&formatter.single(report.models().await.map_err(anyhow::Error::msg)?))?
            } else {
                let reports = report
                    .model_windows(windows)
                    .await
                    .map_err(anyhow::Error::msg)?;
                json.encode(&formatter.windows(windows, reports))?
            };
            preflight.emit_warnings(false);
            Ok(result)
        }
    }
}

fn reject_unsupported_home_override(home_dir: &Option<String>, command: &str) -> Result<()> {
    if home_dir.is_some() {
        return Err(anyhow::anyhow!(
            "--home is currently supported only for local report commands. It is not supported for `{}`.",
            command
        ));
    }

    Ok(())
}
pub(crate) fn build_date_filter_for_date(
    date: &DateRangeFlags,
    current_date: chrono::NaiveDate,
) -> (Option<String>, Option<String>) {
    use chrono::{Datelike, Duration};

    if date.today {
        let day = current_date.format("%Y-%m-%d").to_string();
        return (Some(day.clone()), Some(day));
    }

    if date.yesterday {
        let day = (current_date - Duration::days(1))
            .format("%Y-%m-%d")
            .to_string();
        return (Some(day.clone()), Some(day));
    }

    if date.week {
        let start = current_date - Duration::days(6);
        return (
            Some(start.format("%Y-%m-%d").to_string()),
            Some(current_date.format("%Y-%m-%d").to_string()),
        );
    }

    if date.month {
        let start = current_date.with_day(1).unwrap_or(current_date);
        return (
            Some(start.format("%Y-%m-%d").to_string()),
            Some(current_date.format("%Y-%m-%d").to_string()),
        );
    }

    (date.since.clone(), date.until.clone())
}

pub(crate) fn normalize_year_filter(date: &DateRangeFlags) -> Option<String> {
    if date.today || date.yesterday || date.week || date.month {
        None
    } else {
        date.year.clone()
    }
}
fn worktree_rollup_from_flag(merge_worktrees: bool) -> tm_core::WorktreeRollup {
    if merge_worktrees {
        tm_core::WorktreeRollup::MergeIntoRepo
    } else {
        tm_core::WorktreeRollup::Separate
    }
}
/// `--window` values for the default model report, validated at the boundary.
fn parse_report_windows(cli: &Cli) -> Result<Vec<tm_core::ReportWindow>> {
    if cli.windows.is_empty() {
        return Ok(Vec::new());
    }
    if cli.command.is_some() {
        anyhow::bail!("--window is supported only for the default JSON model report");
    }
    parse_windows(&cli.windows)
}

fn parse_windows(windows: &[String]) -> Result<Vec<ReportWindow>> {
    let mut seen = std::collections::HashSet::new();
    windows
        .iter()
        .map(|value| {
            let window = parse_report_window(value)?;
            if !seen.insert(window.name.clone()) {
                anyhow::bail!("--window name '{}' is repeated", window.name);
            }
            Ok(window)
        })
        .collect()
}

fn parse_report_window(value: &str) -> Result<tm_core::ReportWindow> {
    let mut parts = value.splitn(3, ':');
    let (Some(name), Some(since), Some(until)) = (parts.next(), parts.next(), parts.next()) else {
        anyhow::bail!("--window expects NAME:SINCE:UNTIL, got '{value}'");
    };
    if name.is_empty()
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        anyhow::bail!("--window name must be letters, digits, '_' or '-', got '{name}'");
    }
    let day = |bound: &str| -> Result<Option<String>> {
        if bound.is_empty() {
            return Ok(None);
        }
        match chrono::NaiveDate::parse_from_str(bound, "%Y-%m-%d") {
            Ok(date) if date.format("%Y-%m-%d").to_string() == bound => Ok(Some(bound.to_string())),
            _ => {
                anyhow::bail!("--window '{name}' bound must be YYYY-MM-DD or empty, got '{bound}'")
            }
        }
    };
    let since = day(since)?;
    let until = day(until)?;
    if let (Some(since), Some(until)) = (&since, &until) {
        if since > until {
            anyhow::bail!("--window '{name}' starts after it ends");
        }
    }
    Ok(tm_core::ReportWindow {
        name: name.to_string(),
        since,
        until,
    })
}
fn run_cursor_command(subcommand: CursorSubcommand) -> Result<()> {
    match subcommand {
        #[cfg(target_os = "macos")]
        CursorSubcommand::ImportDesktop => cursor::import_cursor_desktop(),
        CursorSubcommand::Logout {
            name,
            all,
            purge_cache,
        } => cursor::run_cursor_logout(name, all, purge_cache),
        CursorSubcommand::Status { name } => cursor::run_cursor_status(name),
        CursorSubcommand::Accounts { json } => cursor::run_cursor_accounts(json),
        CursorSubcommand::Sync {
            json,
            timeout,
            billing_since,
            stored_only,
        } => cursor::run_cursor_sync(json, timeout, billing_since, stored_only),
        CursorSubcommand::Switch { name } => cursor::run_cursor_switch(&name),
    }
}
fn run_antigravity_command(subcommand: AntigravitySubcommand) -> Result<()> {
    match subcommand {
        AntigravitySubcommand::Sync { budget_ms } => antigravity::run_antigravity_sync(budget_ms),
        AntigravitySubcommand::Status { json } => antigravity::run_antigravity_status(json),
    }
}
