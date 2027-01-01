//! Token Monitor-owned clients.
//!
//! Clients that only Token Monitor needs live here instead of in `ClientId`,
//! so carrying them across upstream syncs never touches the contiguous client
//! index, the CLI `ClientFilter` enum, or the per-client lanes in `lib.rs`.
//! Upstream files reach this module through these hooks:
//!
//! - `lib.rs`: `pub mod token_monitor;`
//! - `lib.rs` streaming parse: [`Counted::from_messages`] after the mcode lane,
//!   and `extend_requested` before the synthetic lane
//! - `lib.rs` `parse_local_clients`: [`Counted::from_messages`] after the mcode
//!   parse, and [`requested_messages`] before the synthetic lane
//! - `tokscale-cli` `main.rs`: `mod token_monitor;`, `token_monitor::parse_cli`
//!   in place of `Cli::parse`, and `token_monitor::merge_client_filter` where
//!   the client filter is built (see `tokscale-cli/src/token_monitor.rs`)
//!
//! An owned client is requested only by name. It is never part of an
//! unfiltered scan, so it never appears in plain `tokscale` output.
//!
//! A supplement adds a second source to an upstream client under that
//! client's own id, for data upstream does not read yet; it is dropped once
//! upstream reads that data itself. The CLI never strips its id, so the
//! upstream lane runs as before, and the supplement runs wherever that lane
//! does, filtered or not, so the id means the same data in every scan.

mod catpaw;
mod deeptutor;
mod js;
mod mcode;
mod qodercn;

pub(crate) use mcode::{
    is_runtime_history as is_mcode_runtime_history,
    runtime_session_roots as mcode_runtime_session_roots,
};

use crate::sessions::UnifiedMessage;
use crate::{ClientCounts, ClientId};
use std::collections::HashMap;

/// A Token Monitor-owned source and its `--client` partitions. Shared sources
/// are parsed once, then filtered, so a changing call cannot be counted twice.
struct Client {
    ids: &'static [&'static str],
    parse: fn(&Scope) -> Vec<UnifiedMessage>,
}

/// Every Token Monitor-owned client, in the order they are parsed. Adding a
/// client is one entry here plus its module; no upstream file changes.
const CLIENTS: &[Client] = &[
    Client {
        ids: &[deeptutor::CLIENT_ID, deeptutor::ESTIMATED_CLIENT_ID],
        parse: deeptutor::parse,
    },
    Client {
        ids: &[catpaw::CLIENT_ID],
        parse: catpaw::parse,
    },
    Client {
        ids: &[qodercn::CLIENT_ID],
        parse: |scope| qodercn::parse(scope.home_dir, scope.use_env_roots),
    },
];

/// What the upstream lanes produced for the clients that have a supplement,
/// recorded in each lane right after its upstream parse. A supplement compares
/// against this actual output instead of rereading upstream's files later in
/// the scan, when they may have changed.
#[derive(Debug, Default)]
pub struct Counted {
    dedup_keys: HashMap<String, Vec<String>>,
    mcode_captures: mcode::CapturedUsage,
}

impl Counted {
    /// Records the dedup keys and capture usage of supplemented clients; other
    /// clients' messages in the same buffer are ignored.
    pub fn from_messages(messages: &[UnifiedMessage]) -> Self {
        let mut dedup_keys: HashMap<String, Vec<String>> = HashMap::new();
        for message in messages {
            if !SUPPLEMENTS
                .iter()
                .any(|supplement| supplement.id == message.client)
            {
                continue;
            }
            if let Some(key) = &message.dedup_key {
                dedup_keys
                    .entry(message.client.to_string())
                    .or_default()
                    .push(key.clone());
            }
        }
        Self {
            dedup_keys,
            mcode_captures: mcode::CapturedUsage::from_messages(messages),
        }
    }

    fn dedup_keys(&self, client: &str) -> &[String] {
        self.dedup_keys.get(client).map_or(&[], Vec::as_slice)
    }
}

/// Scan scope for owned clients and supplements: the home and env-root strategy,
/// plus upstream counts for supplements that must avoid counting a turn twice.
pub struct Scope<'a> {
    pub home_dir: &'a str,
    pub use_env_roots: bool,
    pub scanner_settings: &'a crate::scanner::ScannerSettings,
    pub counted: &'a Counted,
}

/// A source added to an upstream client: the upstream id it reports under and
/// its parser.
struct Supplement {
    id: &'static str,
    parse: fn(&Scope) -> Vec<UnifiedMessage>,
}

const SUPPLEMENTS: &[Supplement] = &[Supplement {
    id: mcode::CLIENT_ID,
    parse: mcode::parse,
}];

/// Token Monitor-owned client ids. Supplement ids are upstream ids, so they
/// are not listed here.
pub fn client_ids() -> impl Iterator<Item = &'static str> {
    CLIENTS.iter().flat_map(|client| client.ids.iter().copied())
}

/// Selects each owned source once even when several of its partitions are
/// requested, so mutable source data cannot be read twice in the same scan.
fn requested<'a>(clients: &'a [String]) -> impl Iterator<Item = &'static Client> + 'a {
    CLIENTS.iter().filter(move |owned| {
        clients
            .iter()
            .any(|client| owned.ids.contains(&client.as_str()))
    })
}

/// An empty filter scans every upstream client, so it runs every supplement.
fn requested_supplements<'a>(
    clients: &'a [String],
) -> impl Iterator<Item = &'static Supplement> + 'a {
    SUPPLEMENTS.iter().filter(move |supplement| {
        clients.is_empty() || clients.iter().any(|client| client == supplement.id)
    })
}

/// Parses owned sources once and filters their shared snapshots by partition.
/// Supplements keep their upstream client's selection rules and are appended
/// separately; an empty filter does not enable opt-in owned sources.
fn parse_requested(clients: &[String], scope: &Scope) -> Vec<UnifiedMessage> {
    requested(clients)
        .flat_map(|client| (client.parse)(scope))
        .filter(|message| clients.iter().any(|id| id == &message.client))
        .chain(requested_supplements(clients).flat_map(|supplement| (supplement.parse)(scope)))
        .collect()
}

/// Local-lane hook: unpriced messages for every requested Token Monitor client
/// and supplement. Supplement messages are added to their upstream client's
/// count.
pub fn requested_messages(
    clients: &[String],
    scope: &Scope,
    counts: &mut ClientCounts,
) -> Vec<UnifiedMessage> {
    let messages = parse_requested(clients, scope);
    for message in &messages {
        if let Some(client) = ClientId::from_str(&message.client) {
            counts.add(client, message.message_count.max(0));
        }
    }
    messages
}

/// Streaming-lane hook: parse, price and append the requested clients and
/// supplements.
pub(crate) fn extend_requested(
    clients: &[String],
    scope: &Scope,
    pricing: Option<&crate::pricing::PricingService>,
    all_messages: &mut Vec<UnifiedMessage>,
) {
    for mut message in parse_requested(clients, scope) {
        message.refresh_derived_fields();
        crate::apply_pricing_if_available(&mut message, pricing);
        all_messages.push(message);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requested_ignores_unrequested_ids() {
        assert_eq!(requested(&["claude".to_string()]).count(), 0);
        assert_eq!(
            requested(&["qodercn".to_string()])
                .flat_map(|client| client.ids.iter().copied())
                .collect::<Vec<_>>(),
            vec!["qodercn"]
        );
    }

    #[test]
    fn deeptutor_partitions_share_one_source_read() {
        assert_eq!(
            requested(&["deeptutor".to_string(), "deeptutor-estimated".to_string()]).count(),
            1,
            "a native call can change precision between two separate source reads"
        );
    }

    #[test]
    fn supplements_are_requested_by_their_upstream_id_but_never_stripped() {
        assert_eq!(
            requested_supplements(&["mcode".to_string()])
                .map(|supplement| supplement.id)
                .collect::<Vec<_>>(),
            vec!["mcode"]
        );
        assert_eq!(requested_supplements(&["claude".to_string()]).count(), 0);
        assert_eq!(requested_supplements(&[]).count(), SUPPLEMENTS.len());
        assert!(client_ids().all(|id| id != "mcode"));
        assert!(SUPPLEMENTS
            .iter()
            .all(|supplement| ClientId::from_str(supplement.id).is_some()));
    }
}
