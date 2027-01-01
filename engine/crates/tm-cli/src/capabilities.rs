//! Discovery uses only compiled metadata. Never initialize settings or a scanner here.
use std::collections::BTreeSet;
use std::env::consts::{ARCH, OS};

use clap::CommandFactory;
use serde_json::json;
use tm_core::{ClientId, GroupBy};

use crate::Cli;

pub(super) fn group_by_modes() -> [String; 8] {
    [
        GroupBy::Model,
        GroupBy::ClientModel,
        GroupBy::ClientProviderModel,
        GroupBy::WorkspaceModel,
        GroupBy::Session,
        GroupBy::ClientSession,
        GroupBy::MachineModel,
        GroupBy::ClientWorkspaceSession,
    ]
    .map(|mode| mode.to_string())
}

pub(super) fn print() {
    let cli = Cli::command();
    let has_command = |name: &str| cli.find_subcommand(name).is_some();
    let mut protocols = vec!["cli-v1"];
    if has_command("serve") {
        protocols.push(crate::serve::PROTOCOL);
    }
    let flags: BTreeSet<_> = cli
        .get_arguments()
        .filter_map(|arg| arg.get_long())
        .map(|name| format!("--{name}"))
        .collect();

    // Include the fork's separately registered partitions, but not filter aliases
    // or the synthetic meta-client.
    let mut clients: Vec<_> = ClientId::iter()
        .map(|id| id.as_str())
        .chain(tm_core::token_monitor::client_ids())
        .collect();
    clients.sort_unstable();

    // Only complete modes can be passed to --group-by. Dimensions alone don't
    // imply that arbitrary combinations are valid.
    let modes = group_by_modes();
    let dimensions: BTreeSet<_> = modes.iter().flat_map(|mode| mode.split(',')).collect();
    let result = json!({
        "schemaVersion": 1,
        "binary": cli.get_name(),
        "version": env!("CARGO_PKG_VERSION"),
        "sourceHash": option_env!("TM_ENGINE_SOURCE_HASH"),
        "target": { "os": OS, "arch": ARCH },
        "protocols": protocols,
        "supportedClients": clients,
        "flags": flags,
        "reportFormats": {
            "models": has_command("models"),
            "clients": has_command("clients"),
            "monthly": has_command("monthly"),
            "daily": has_command("daily"),
            "graph": has_command("graph"),
            "window": flags.contains("--window"),
            "groupBy": dimensions,
            "groupByModes": modes,
        },
        "features": {
            "offline": flags.contains("--offline"),
            "bucketTimezone": flags.contains("--bucket-timezone"),
            "window": flags.contains("--window"),
            "homeOverride": flags.contains("--home"),
            "customPricing": has_command("pricing"),
            "extraScanPaths": true,
            "sessionTitles": true,
        },
    });
    println!("{result}");
}
