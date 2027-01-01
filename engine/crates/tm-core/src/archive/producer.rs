//! Feeds real parser output into the archive.
//!
//! Messages come from the same streaming parse that reports use, after its fork
//! merging, pricing and client filtering, so there is no second copy of those
//! rules here. The only extra input is [`MessageSink::observe_source`], which
//! says which file each value came from and how much of that file was read.

use super::{Archive, ArchiveError, Result, SourceRead, Summary, UnitWrite, UsageRecord};
use super::{Reconcile, WriteMode};
use crate::{
    canonical_model_id, pricing, scanner, sessions, BucketTimezone, ClientId, MessageSink,
    SharedStr, SourceExtent, SourceObservation, TokenBreakdown, UnifiedMessage, WorkspaceLabeler,
    WorktreeRollup,
};
use std::collections::{BTreeMap, HashMap};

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
    let mut scan = Scan {
        pricing: pricing.as_deref(),
        ..Scan::default()
    };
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
struct Scan<'a> {
    pricing: Option<&'a pricing::PricingService>,
    sources: Vec<Source>,
    /// Which sources hold a Claude unit, and how much of it each has.
    holders: HashMap<String, Vec<(usize, TokenBreakdown)>>,
    units: BTreeMap<(SharedStr, String), Vec<UsageRecord>>,
    undated: BTreeMap<SharedStr, u64>,
    projects: HashMap<(SharedStr, Option<SharedStr>), SharedStr>,
    labels: BTreeMap<SharedStr, (String, bool)>,
    labeler: WorkspaceLabeler,
}

struct Source {
    client: ClientId,
    key: String,
    extent: Option<SourceExtent>,
}

impl MessageSink for Scan<'_> {
    fn observe_source(&mut self, observation: SourceObservation<'_>) {
        let SourceObservation {
            client,
            path,
            extent,
            messages,
            retained,
        } = observation;
        let index = self.sources.len();
        let key = path.to_string_lossy().into_owned();
        if client == ClientId::Reasonix {
            // An empty log is an observation too, not a missing unit.
            self.units
                .entry((client.as_str().into(), key.clone()))
                .or_default();
        } else {
            for message in messages {
                let key = claude_unit_key(message);
                if message.timestamp <= 0 || retained.contains(&key) {
                    continue;
                }
                let tokens = message.tokens.clamped_non_negative();
                let holders = self.holders.entry(key).or_default();
                match holders.last_mut() {
                    Some((last, held)) if *last == index => held.add_assign_saturating(&tokens),
                    _ => holders.push((index, tokens)),
                }
            }
        }
        self.sources.push(Source {
            client,
            key,
            extent,
        });
    }

    fn accept(&mut self, message: UnifiedMessage) {
        if message.timestamp <= 0 {
            *self.undated.entry(message.client).or_default() += 1;
            return;
        }
        let tokens = message.tokens.clamped_non_negative();
        let unpriced = self.unpriced(&message, &tokens);
        let mut record = UsageRecord {
            at_ms: message.timestamp,
            model: canonical_model_id(&message.model_id).into(),
            provider: message.provider_id.clone(),
            session: message.session_id.clone(),
            project: SharedStr::default(),
            unpriced,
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
            claude_unit_key(&message)
        };
        self.units
            .entry((message.client, key))
            .or_default()
            .push(record);
    }
}

fn claude_unit_key(message: &UnifiedMessage) -> String {
    match message.dedup_key.as_deref() {
        Some(key) if !key.is_empty() => key.to_string(),
        // Nothing tells these responses apart, so their session is the unit.
        _ => format!("unkeyed:{}", message.session_id),
    }
}

/// Tokens in the buckets that a partial price leaves out. Names come from
/// `uncovered_buckets`, where a `_tier` is the bucket's rate for long requests.
fn uncovered_tokens(buckets: &[&str], tokens: &TokenBreakdown) -> i64 {
    let missing = |name: &str| {
        buckets.iter().any(|bucket| {
            bucket
                .strip_prefix(name)
                .is_some_and(|rest| matches!(rest, "" | "_tier" | "_long_context_tier"))
        })
    };
    if missing("request") {
        return tokens.total();
    }
    [
        ("input", tokens.input),
        ("output", tokens.output + tokens.reasoning),
        ("cache_read", tokens.cache_read),
        ("cache_write", tokens.cache_write - tokens.cache_write_1h),
        ("cache_write_1h", tokens.cache_write_1h),
    ]
    .into_iter()
    .filter(|(name, _)| missing(name))
    .map(|(_, count)| count)
    .sum()
}

impl Scan<'_> {
    /// Tokens the message's cost does not cover.
    fn unpriced(&self, message: &UnifiedMessage, tokens: &TokenBreakdown) -> i64 {
        use sessions::EstimateStatus::{
            Authoritative, CurrentEstimate, PartialEstimate, StaleEstimate, Unpriced,
        };
        match message.estimate_status {
            Authoritative | CurrentEstimate => 0,
            Unpriced | StaleEstimate => tokens.total(),
            PartialEstimate => self.pricing.map_or(tokens.total(), |pricing| {
                uncovered_tokens(&pricing.explain_message(message).uncovered_buckets, tokens)
            }),
        }
    }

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
                match source.extent {
                    Some(extent) => SourceRead {
                        key: &source.key,
                        size: i64::try_from(extent.size).unwrap_or(i64::MAX),
                        modified_ms: (extent.modified_ns / 1_000_000) as i64,
                        complete: true,
                    },
                    None => SourceRead {
                        key: &source.key,
                        size: 0,
                        modified_ms: 0,
                        complete: false,
                    },
                },
            )?;
            if source.client == ClientId::Reasonix {
                logs.insert(source.key.as_str(), states.len());
            }
            states.push(state);
        }
        for ((client, key), records) in &self.units {
            let mut usage = TokenBreakdown::default();
            for record in records {
                usage.add_assign_saturating(&record.tokens);
            }
            let log = logs
                .get(key.as_str())
                .filter(|_| client == ClientId::Reasonix.as_str())
                .map(|index| [(*index, usage.clone())]);
            let holders = match &log {
                Some(holder) => holder,
                None => self.holders.get(key).map_or(&[][..], Vec::as_slice),
            };
            // The parser merges copies of a response bucket by bucket, so the
            // result can be more than any one file holds. Only a file with all
            // of it can vouch for it. The first wins a tie, as in the parser.
            let owner = holders
                .iter()
                .find(|(_, held)| *held == usage)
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
