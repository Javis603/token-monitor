//! `tm-engine archive`: opt-in access to the permanent usage archive.
//! Every command names its database, so nothing is created by default.

use anyhow::{bail, Context, Result};
use clap::{Args, Subcommand};
use serde_json::json;
use std::path::PathBuf;
use tm_core::archive::{reconcile_local, recover, Archive, Dimension, ReconcileOptions, LANES};
use tm_core::BucketTimezone;
use tm_sources::settings;

#[derive(Args)]
pub(super) struct ArchiveArgs {
    #[arg(long, value_name = "FILE", help = "Archive database")]
    db: PathBuf,
    #[command(subcommand)]
    command: ArchiveCommand,
}

#[derive(Subcommand)]
enum ArchiveCommand {
    #[command(about = "Scan local sources and reconcile them into the archive")]
    Reconcile {
        #[arg(
            short = 'c',
            long = "client",
            value_name = "CLIENTS",
            value_delimiter = ',',
            value_parser = LANES.map(|client| client.as_str()),
            default_values = LANES.map(|client| client.as_str()),
            help = "Clients to reconcile. Others keep their archived usage"
        )]
        clients: Vec<String>,
    },
    #[command(about = "Report archived usage as JSON")]
    Project {
        #[arg(long, value_parser = day, help = "Start date (YYYY-MM-DD)")]
        since: Option<String>,
        #[arg(long, value_parser = day, help = "End date (YYYY-MM-DD)")]
        until: Option<String>,
    },
    #[command(about = "Import daily totals from the JavaScript archive as floors")]
    ImportFloors {
        #[arg(help = "JSON array of daily totals by client and model")]
        file: PathBuf,
    },
    #[command(about = "Check the database and its internal totals")]
    Verify,
    #[command(about = "Write a verified copy to a new file")]
    Backup { file: PathBuf },
    #[command(
        about = "Replace the database with a verified backup. Stop every writer first",
        long_about = "Replace the database with a verified backup. Stop every process that writes \
                      to the archive first: a running writer would keep committing to the file \
                      being replaced. The old files are moved into a new directory next to the \
                      database, which is printed as `replaced`"
    )]
    Recover { file: PathBuf },
}

impl ArchiveArgs {
    /// Only a scan needs the full report setup, a time zone or prices.
    pub fn scans(&self) -> bool {
        matches!(self.command, ArchiveCommand::Reconcile { .. })
    }
}

pub(super) fn run(args: ArchiveArgs, home: Option<String>, zone: Option<String>) -> Result<()> {
    let db = args.db;
    let result = match args.command {
        ArchiveCommand::Reconcile { clients } => {
            let mut scanner_settings = settings::load_scanner_settings_for_home(&home);
            // A scan without a recorded zone still has to name the one it dates
            // new usage in.
            if let Some(zone) = zone {
                scanner_settings.bucket_timezone = Some(zone);
            } else if !BucketTimezone::from_scanner_settings(&scanner_settings).is_pinned() {
                scanner_settings.bucket_timezone = tm_core::bucket_tz::detect_local_iana_name();
            }
            let options = ReconcileOptions {
                use_env_roots: home.is_none(),
                home_dir: home,
                clients,
                scanner_settings,
            };
            let mut archive = Archive::open(&db)?;
            let clients = tokio::runtime::Runtime::new()?
                .block_on(reconcile_local(&mut archive, &options))?;
            json!({ "schemaVersion": 1, "clients": clients })
        }
        ArchiveCommand::Project { since, until } => {
            tm_core::model_alias::set_global(&settings::load_model_aliases_for_home(&home));
            let projection =
                Archive::open_read_only(&db)?.project(since.as_deref(), until.as_deref())?;
            use Dimension::{Client, Day, Model, Project, Session};
            json!({
                "schemaVersion": 1,
                "since": since,
                "until": until,
                "total": projection.total(),
                "days": projection.group_by(&[Day, Client]),
                "clients": projection.group_by(&[Client]),
                "models": projection.group_by(&[Client, Model]),
                "sessions": projection.group_by(&[Client, Session]),
                "projects": projection.group_by(&[Project]),
            })
        }
        ArchiveCommand::ImportFloors { file } => {
            let floors: Vec<_> = serde_json::from_slice(&std::fs::read(&file)?)
                .with_context(|| format!("{} is not a list of daily totals", file.display()))?;
            Archive::open(&db)?.import_floors(&floors)?;
            json!({ "schemaVersion": 1, "floors": floors.len() })
        }
        ArchiveCommand::Verify => {
            let problems = Archive::open_read_only(&db)?.verify()?;
            if !problems.is_empty() {
                bail!("archive failed verification: {}", problems.join("; "));
            }
            json!({ "schemaVersion": 1, "ok": true })
        }
        ArchiveCommand::Backup { file } => {
            Archive::open_read_only(&db)?.backup(&file)?;
            json!({ "schemaVersion": 1, "backup": file })
        }
        ArchiveCommand::Recover { file } => {
            json!({ "schemaVersion": 1, "replaced": recover(&db, &file)? })
        }
    };
    println!("{}", serde_json::to_string_pretty(&result)?);
    Ok(())
}

fn day(value: &str) -> std::result::Result<String, String> {
    match chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d") {
        Ok(date) if date.to_string() == value => Ok(value.to_string()),
        _ => Err("expected YYYY-MM-DD".into()),
    }
}
