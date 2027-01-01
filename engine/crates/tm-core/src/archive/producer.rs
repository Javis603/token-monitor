//! Feeds real parser output into the archive.
//!
//! Messages come from the same streaming parse that reports use, after its fork
//! merging, pricing and client filtering, so there is no second copy of those
//! rules here. The only extra input is [`MessageSink::observe_source`], which
//! says which file each value came from and whether that file was readable.

use super::{Archive, ArchiveError, Result, SourceRead, Summary, UnitWrite, UsageRecord};
use super::{Reconcile, WriteMode};
use crate::{
    has_positive_token_usage, model_name_for_grouping, scanner, sessions, BucketTimezone, ClientId,
    MessageSink, SharedStr, SourceObservation, UnifiedMessage, WorkspaceLabeler, WorktreeRollup,
};
use std::collections::{BTreeMap, HashMap};
use std::fs::File;

/// Clients with a wired lane. Any other id is refused: archiving it under the
/// wrong identity rules would be permanent.
pub const LANES: [ClientId; 2] = [ClientId::Claude, ClientId::Reasonix];

#[derive(Debug, Clone, Default)]
pub struct ReconcileOptions {
    pub home_dir: Option<String>,
    pub use_env_roots: bool,
    /// Ids from [`LANES`]. A client left out keeps its archived usage.
    pub clients: Vec<String>,
    /// `bucket_timezone` must name a zone.
    pub scanner_settings: scanner::ScannerSettings,
}

/// Scan the local sources of `options.clients` and reconcile them.
///
/// Parsing finishes before the write transaction starts. A scan never holds the
/// write lock, and a failed one leaves the archive untouched.
pub async fn reconcile_local(archive: &mut Archive, options: &ReconcileOptions) -> Result<Summary> {
    if let Some(client) = options
        .clients
        .iter()
        .find(|client| !LANES.iter().any(|lane| lane.as_str() == client.as_str()))
    {
        return Err(ArchiveError::Invalid(format!(
            "{client} has no archive lane"
        )));
    }
    if options.clients.is_empty() {
        // The parser reads an empty filter as every client.
        return Err(ArchiveError::Invalid("no client to reconcile".into()));
    }
    let home = crate::get_home_dir_string(&options.home_dir).map_err(ArchiveError::Invalid)?;
    let pricing = crate::load_pricing_for_local_parse().await;
    let mut scan = Scan::default();
    // The recovery overlay is skipped. It fills gaps left by deleted sources,
    // which the archive does itself.
    crate::parse_all_messages_streaming(
        &home,
        &options.clients,
        pricing.as_deref(),
        options.use_env_roots,
        &options.scanner_settings,
        crate::SourceCachePolicy::Persistent,
        None,
        &mut crate::CustomPricingSink {
            sink: &mut scan,
            pricing: pricing.as_deref(),
        },
    );
    let zone = BucketTimezone::from_scanner_settings(&options.scanner_settings);
    let mut run = archive.begin(&zone)?;
    scan.write(&mut run)?;
    run.commit()
}

/// Everything one parse observed, held until the transaction opens.
#[derive(Default)]
struct Scan {
    sources: Vec<Source>,
    /// Which sources hold a Claude response, and how much of it each has.
    holders: HashMap<String, Vec<(usize, i64)>>,
    units: BTreeMap<(SharedStr, String), Vec<UsageRecord>>,
    undated: BTreeMap<SharedStr, u64>,
    projects: HashMap<(SharedStr, Option<SharedStr>), SharedStr>,
    labels: BTreeMap<SharedStr, (String, bool)>,
    labeler: WorkspaceLabeler,
}

struct Source {
    client: ClientId,
    key: String,
    size: i64,
    modified_ms: i64,
    complete: bool,
}

impl MessageSink for Scan {
    fn observe_source(&mut self, observation: SourceObservation<'_>) {
        let SourceObservation {
            client,
            path,
            read_failed,
            messages,
            retained,
        } = observation;
        // A failed Claude read is served from the source cache without a mark,
        // so check that the file itself can be opened.
        let metadata = File::open(path).and_then(|file| file.metadata());
        let index = self.sources.len();
        let key = path.to_string_lossy().into_owned();
        if client == ClientId::Reasonix {
            // An empty log is an observation too, not a missing unit.
            self.units
                .entry((client.as_str().into(), key.clone()))
                .or_default();
        } else {
            for message in messages {
                if let Some(key) = response_key(message).filter(|key| !retained.contains(*key)) {
                    self.holders
                        .entry(key.to_string())
                        .or_default()
                        .push((index, message.tokens.total()));
                }
            }
        }
        self.sources.push(Source {
            client,
            key,
            size: metadata
                .as_ref()
                .map_or(0, |found| i64::try_from(found.len()).unwrap_or(i64::MAX)),
            modified_ms: sessions::utils::file_modified_timestamp_ms(path),
            complete: !read_failed && metadata.is_ok(),
        });
    }

    fn accept(&mut self, message: UnifiedMessage) {
        if message.timestamp <= 0 {
            *self.undated.entry(message.client).or_default() += 1;
            return;
        }
        let tokens = message.tokens.clamped_non_negative();
        let unpriced = has_positive_token_usage(&tokens)
            && matches!(
                message.estimate_status,
                sessions::EstimateStatus::Unpriced | sessions::EstimateStatus::StaleEstimate
            );
        let mut record = UsageRecord {
            at_ms: message.timestamp,
            model: model_name_for_grouping(
                &message.client,
                &message.provider_id,
                &message.model_id,
            )
            .into(),
            provider: message.provider_id.clone(),
            session: message.session_id.clone(),
            project: SharedStr::default(),
            unpriced: if unpriced { tokens.total() } else { 0 },
            tokens,
            messages: i64::from(message.message_count.max(0)),
            cost: message.cost,
        };
        let key = if message.client == ClientId::Reasonix.as_str() {
            // Reasonix logs requests without a session, project or message id.
            // The parser's synthetic session is the log's path, and its counter
            // is requests, which History does not report as messages.
            let path = record.session.strip_prefix("reasonix-stats:");
            let key = path.unwrap_or(&record.session).to_string();
            record.session = SharedStr::default();
            record.messages = 0;
            key
        } else {
            record.project = self.project(&message);
            match response_key(&message) {
                Some(key) => key.to_string(),
                // Nothing tells these apart, so their session is the unit.
                None => format!("unkeyed:{}", message.session_id),
            }
        };
        self.units
            .entry((message.client, key))
            .or_default()
            .push(record);
    }
}

fn response_key(message: &UnifiedMessage) -> Option<&str> {
    message.dedup_key.as_deref().filter(|key| !key.is_empty())
}

impl Scan {
    /// The project key reports group by, remembering its label on the way.
    fn project(&mut self, message: &UnifiedMessage) -> SharedStr {
        let Some(workspace) = message.workspace_key.clone() else {
            return SharedStr::default();
        };
        let lookup = (workspace, message.workspace_label.clone());
        if let Some(project) = self.projects.get(&lookup) {
            return project.clone();
        }
        let (key, _, label) =
            crate::workspace_bucket(message, WorktreeRollup::Separate, &mut self.labeler);
        // Claude's folder names decode to a path only while that path exists.
        let resolved = self.labeler.path(&key).is_some();
        let project = SharedStr::from(key);
        self.labels.insert(project.clone(), (label, resolved));
        self.projects.insert(lookup, project.clone());
        project
    }

    fn write(self, run: &mut Reconcile<'_>) -> Result<()> {
        let mut states = Vec::with_capacity(self.sources.len());
        let mut logs = HashMap::new();
        for source in &self.sources {
            let state = run.read_source(
                source.client.as_str(),
                SourceRead {
                    key: &source.key,
                    size: source.size,
                    modified_ms: source.modified_ms,
                    complete: source.complete,
                },
            )?;
            if source.client == ClientId::Reasonix {
                logs.insert(source.key.as_str(), states.len());
            }
            states.push(state);
        }
        for ((client, key), records) in &self.units {
            let log = logs
                .get(key.as_str())
                .filter(|_| client == ClientId::Reasonix.as_str())
                .map(|index| [(*index, 0)]);
            let holders: &[(usize, i64)] = match &log {
                Some(holder) => holder,
                None => self.holders.get(key).map_or(&[], Vec::as_slice),
            };
            // The fullest copy is the source that can vouch for the value. The
            // first one wins a tie, as it does in the parser.
            let owner = holders
                .iter()
                .rev()
                .max_by_key(|(_, tokens)| *tokens)
                .map(|(index, _)| states[*index].id);
            // A fork that holds five tokens of a response whose original is gone
            // says nothing about the original, however well the fork was read.
            let mode = if let Some(owner) = run.prior(client, key)?.and_then(|unit| unit.source) {
                if holders
                    .iter()
                    .any(|(index, _)| states[*index].id == owner && states[*index].authoritative)
                {
                    WriteMode::Replace
                } else {
                    WriteMode::Grow
                }
            } else {
                WriteMode::Grow
            };
            run.write(
                client,
                UnitWrite {
                    key,
                    source: owner,
                    mode,
                    records,
                },
            )?;
        }
        for (key, (label, resolved)) in &self.labels {
            run.label_project(key, label, *resolved)?;
        }
        for (client, count) in &self.undated {
            run.count_undated(client, *count);
        }
        Ok(())
    }
}
