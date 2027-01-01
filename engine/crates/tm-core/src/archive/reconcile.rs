//! The write contract: one transaction that compares observations with what is
//! already archived and changes only what they are allowed to change.

use super::{Archive, ArchiveError, Result};
use crate::{BucketTimezone, SharedStr, TokenBreakdown};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};

/// Larger counters are corrupt input, and a few thousand of them would overflow
/// a SUM. Recovery uses the same bound.
const MAX_COUNT: i64 = 1_000_000_000_000_000;
/// 9999-12-31T00:00Z. Later instants have no four-digit year in every zone.
const MAX_INSTANT_MS: i64 = 253_402_214_400_000;

/// What a write may do to a unit that is already archived. A unit seen for the
/// first time is always inserted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteMode {
    /// The unit's own source was read completely. Its facts become exactly
    /// these, including lower counts, other days and zero.
    Replace,
    /// The evidence may be incomplete, so it can add usage but never remove
    /// any. Equal usage may still bring a fresh price.
    Grow,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Inserted,
    Updated,
    /// Same usage at a new price.
    Repriced,
    Unchanged,
    /// The archived unit won: the observation was lower, or had lost its price.
    Kept,
    /// Invalid counters. Only this unit is skipped.
    Rejected,
}

/// Usage at one instant. The archive derives the calendar day.
#[derive(Debug, Clone)]
pub struct UsageRecord {
    pub at_ms: i64,
    pub model: SharedStr,
    pub provider: SharedStr,
    /// Empty when the source does not attribute usage to a session.
    pub session: SharedStr,
    /// Empty when the source does not attribute usage to a project.
    pub project: SharedStr,
    pub tokens: TokenBreakdown,
    pub messages: i64,
    pub cost: f64,
    /// Tokens the cost does not cover.
    pub unpriced: i64,
}

#[derive(Debug, Clone, Copy)]
pub struct UnitWrite<'a> {
    /// Identity within the client. Never derived from counts, days or models.
    pub key: &'a str,
    /// The source that supplied this value, from [`Reconcile::read_source`].
    pub source: Option<i64>,
    pub mode: WriteMode,
    pub records: &'a [UsageRecord],
}

/// What the archive already holds for a unit.
#[derive(Debug, Clone, PartialEq)]
pub struct PriorUnit {
    id: i64,
    pub source: Option<i64>,
    pub zone: String,
    pub tokens: i64,
    pub messages: i64,
    pub unpriced: i64,
    usage_hash: i64,
    price_hash: i64,
}

/// One attempt to read a source file.
#[derive(Debug, Clone, Copy)]
pub struct SourceRead<'a> {
    pub key: &'a str,
    pub size: i64,
    pub modified_ms: i64,
    /// Read to the end without an error.
    pub complete: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SourceState {
    pub id: i64,
    /// Whether this read may lower units the source owns.
    pub authoritative: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientSummary {
    pub inserted: u64,
    pub updated: u64,
    pub repriced: u64,
    pub unchanged: u64,
    pub kept: u64,
    pub rejected: u64,
    /// Archived units this run did not see.
    pub retained: u64,
    pub sources: u64,
    /// Sources read incompletely, or smaller than their last accepted read.
    pub held_sources: u64,
    /// Balances without a date. They belong to no day and are not archived.
    pub undated: u64,
}

pub type Summary = BTreeMap<String, ClientSummary>;

#[derive(Clone, PartialEq, Eq, Hash)]
struct Scope {
    client: SharedStr,
    model: SharedStr,
    provider: SharedStr,
    session: SharedStr,
    project: SharedStr,
}

#[derive(Default)]
struct Fact {
    tokens: TokenBreakdown,
    messages: i64,
    cost: f64,
    unpriced: i64,
}

type Facts = BTreeMap<(String, i64), Fact>;

/// An open write transaction. Dropping it without [`Self::commit`] rolls
/// everything back.
pub struct Reconcile<'a> {
    tx: Transaction<'a>,
    zone: BucketTimezone,
    zone_name: &'static str,
    zones: HashMap<String, BucketTimezone>,
    scopes: HashMap<Scope, i64>,
    /// Units seen in this run, by client.
    seen: HashMap<String, HashSet<i64>>,
    summary: Summary,
}

impl Archive {
    /// Start reconciling. `zone` dates units seen for the first time.
    pub fn begin(&mut self, zone: &BucketTimezone) -> Result<Reconcile<'_>> {
        let zone_name = zone
            .pinned_name()
            .ok_or_else(|| ArchiveError::Invalid("the archive needs an IANA time zone".into()))?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let scopes = tx
            .prepare("SELECT id, client, model, provider, session, project FROM scope")?
            .query_map([], |row| {
                let text = |index| row.get::<_, String>(index).map(SharedStr::from);
                let scope = Scope {
                    client: text(1)?,
                    model: text(2)?,
                    provider: text(3)?,
                    session: text(4)?,
                    project: text(5)?,
                };
                Ok((scope, row.get(0)?))
            })?
            .collect::<std::result::Result<_, _>>()?;
        Ok(Reconcile {
            tx,
            zone: zone.clone(),
            zone_name,
            zones: HashMap::new(),
            scopes,
            seen: HashMap::new(),
            summary: Summary::new(),
        })
    }
}

impl Reconcile<'_> {
    /// The archived state of a unit, for choosing a [`WriteMode`].
    pub fn prior(&self, client: &str, key: &str) -> Result<Option<PriorUnit>> {
        Ok(self
            .tx
            .prepare_cached(
                "SELECT id, source, zone, tokens, messages, unpriced, usage_hash, price_hash
                 FROM unit WHERE client = ?1 AND key = ?2",
            )?
            .query_row([client, key], |row| {
                Ok(PriorUnit {
                    id: row.get(0)?,
                    source: row.get(1)?,
                    zone: row.get(2)?,
                    tokens: row.get(3)?,
                    messages: row.get(4)?,
                    unpriced: row.get(5)?,
                    usage_hash: row.get(6)?,
                    price_hash: row.get(7)?,
                })
            })
            .optional()?)
    }

    /// Record a source read and learn whether it may correct the archive.
    ///
    /// The checkpoint moves only when it may. A failed read leaves it alone, and
    /// so does a file smaller than the one last accepted: a log that lost
    /// records is not a correction of them.
    pub fn read_source(&mut self, client: &str, read: SourceRead<'_>) -> Result<SourceState> {
        let known: Option<(i64, Option<i64>, Option<i64>)> = self
            .tx
            .prepare_cached(
                "SELECT id, size, modified_ms FROM source WHERE client = ?1 AND key = ?2",
            )?
            .query_row([client, read.key], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .optional()?;
        let accepted = known.and_then(|(_, size, _)| size);
        let authoritative = read.complete && accepted.is_none_or(|size| read.size >= size);
        let id = match known {
            Some((id, ..)) => id,
            None => {
                self.tx
                    .prepare_cached("INSERT INTO source (client, key) VALUES (?1, ?2)")?
                    .execute([client, read.key])?;
                self.tx.last_insert_rowid()
            }
        };
        let moved = known.is_none_or(|(_, size, modified)| {
            (size, modified) != (Some(read.size), Some(read.modified_ms))
        });
        if authoritative && moved {
            self.tx
                .prepare_cached("UPDATE source SET size = ?2, modified_ms = ?3 WHERE id = ?1")?
                .execute(params![id, read.size, read.modified_ms])?;
        }
        let counts = self.summary.entry(client.to_string()).or_default();
        counts.sources += 1;
        counts.held_sources += u64::from(!authoritative);
        Ok(SourceState { id, authoritative })
    }

    /// Apply one observed unit. Only database errors fail the transaction.
    ///
    /// A key written twice in one run is one unit seen twice, such as a response
    /// replayed into a forked transcript. The fuller copy wins.
    pub fn write(&mut self, client: &str, unit: UnitWrite<'_>) -> Result<Outcome> {
        let outcome = self.apply(client, unit)?;
        let counts = self.summary.entry(client.to_string()).or_default();
        *match outcome {
            Outcome::Inserted => &mut counts.inserted,
            Outcome::Updated => &mut counts.updated,
            Outcome::Repriced => &mut counts.repriced,
            Outcome::Unchanged => &mut counts.unchanged,
            Outcome::Kept => &mut counts.kept,
            Outcome::Rejected => &mut counts.rejected,
        } += 1;
        Ok(outcome)
    }

    /// Remember a project's display name. `resolved` names come from a project
    /// that exists now. Others are a fallback and never replace a known name.
    pub fn label_project(&mut self, key: &str, label: &str, resolved: bool) -> Result<()> {
        self.tx
            .prepare_cached(
                "INSERT INTO project (key, label) VALUES (?1, ?2)
                 ON CONFLICT (key) DO UPDATE SET label = excluded.label
                 WHERE ?3 AND label <> excluded.label",
            )?
            .execute(params![key, label, resolved])?;
        Ok(())
    }

    pub(super) fn count_undated(&mut self, client: &str, count: u64) {
        self.summary.entry(client.to_string()).or_default().undated += count;
    }

    pub fn commit(mut self) -> Result<Summary> {
        for (client, counts) in &mut self.summary {
            let units: u64 = self.tx.query_row(
                "SELECT COUNT(*) FROM unit WHERE client = ?1",
                [client],
                |row| row.get(0),
            )?;
            counts.retained = units - self.seen.get(client).map_or(0, HashSet::len) as u64;
        }
        self.tx.commit()?;
        Ok(self.summary)
    }

    fn apply(&mut self, client: &str, unit: UnitWrite<'_>) -> Result<Outcome> {
        if unit.key.is_empty() || !unit.records.iter().all(is_valid) {
            return Ok(Outcome::Rejected);
        }
        let sum = |count: fn(&UsageRecord) -> i64| {
            unit.records
                .iter()
                .fold(0i64, |total, record| total.saturating_add(count(record)))
        };
        let tokens = sum(|record| record.tokens.total());
        let messages = sum(|record| record.messages);
        let unpriced = sum(|record| record.unpriced);
        if tokens > MAX_COUNT || messages > MAX_COUNT {
            return Ok(Outcome::Rejected);
        }

        let Some(prior) = self.prior(client, unit.key)? else {
            if tokens == 0 && messages == 0 {
                return Ok(Outcome::Unchanged);
            }
            let zone = self.zone.clone();
            let facts = self.fold(client, unit.records, &zone)?;
            let (usage_hash, price_hash) = hashes(&facts);
            self.tx
                .prepare_cached(
                    "INSERT INTO unit (client, key, source, zone, tokens, messages, unpriced,
                                       usage_hash, price_hash)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                )?
                .execute(params![
                    client,
                    unit.key,
                    unit.source,
                    self.zone_name,
                    tokens,
                    messages,
                    unpriced,
                    usage_hash,
                    price_hash
                ])?;
            let id = self.tx.last_insert_rowid();
            self.mark_seen(client, id);
            self.insert_facts(id, &facts)?;
            return Ok(Outcome::Inserted);
        };

        let first = self.mark_seen(client, prior.id);
        let replace = first && unit.mode == WriteMode::Replace;
        let grows = (tokens, messages) > (prior.tokens, prior.messages);
        if !replace && (tokens, messages) < (prior.tokens, prior.messages) {
            return Ok(Outcome::Kept);
        }
        let zone = self.zone_named(&prior.zone)?;
        let facts = self.fold(client, unit.records, &zone)?;
        let (usage_hash, price_hash) = hashes(&facts);
        let same_usage = usage_hash == prior.usage_hash;
        if same_usage && price_hash == prior.price_hash {
            return Ok(Outcome::Unchanged);
        }
        // A missing price is not a price of zero.
        let lost_price = same_usage && unpriced > prior.unpriced;
        if lost_price || !(same_usage || replace || grows) {
            return Ok(Outcome::Kept);
        }
        self.tx
            .prepare_cached("DELETE FROM fact WHERE unit = ?1")?
            .execute([prior.id])?;
        self.insert_facts(prior.id, &facts)?;
        self.tx
            .prepare_cached(
                "UPDATE unit SET source = COALESCE(?2, source), tokens = ?3, messages = ?4,
                                 unpriced = ?5, usage_hash = ?6, price_hash = ?7
                 WHERE id = ?1",
            )?
            .execute(params![
                prior.id,
                unit.source,
                tokens,
                messages,
                unpriced,
                usage_hash,
                price_hash
            ])?;
        Ok(if same_usage {
            Outcome::Repriced
        } else {
            Outcome::Updated
        })
    }

    /// Returns whether this is the first time the run sees the unit.
    fn mark_seen(&mut self, client: &str, unit: i64) -> bool {
        if let Some(units) = self.seen.get_mut(client) {
            return units.insert(unit);
        }
        self.seen.insert(client.to_string(), HashSet::from([unit]));
        true
    }

    /// Group records by day and attribution. Empty ones leave no fact behind.
    fn fold(
        &mut self,
        client: &str,
        records: &[UsageRecord],
        zone: &BucketTimezone,
    ) -> Result<Facts> {
        let client = SharedStr::from(client);
        let mut facts = Facts::new();
        for record in records {
            if record.tokens.total() == 0 && record.messages == 0 {
                continue;
            }
            let scope = self.scope(Scope {
                client: client.clone(),
                model: record.model.clone(),
                provider: record.provider.clone(),
                session: record.session.clone(),
                project: record.project.clone(),
            })?;
            let fact = facts
                .entry((zone.day_key(record.at_ms), scope))
                .or_default();
            fact.tokens += &record.tokens;
            fact.messages += record.messages;
            fact.cost += record.cost;
            fact.unpriced += record.unpriced;
        }
        Ok(facts)
    }

    fn scope(&mut self, scope: Scope) -> Result<i64> {
        if let Some(id) = self.scopes.get(&scope) {
            return Ok(*id);
        }
        self.tx
            .prepare_cached(
                "INSERT INTO scope (client, model, provider, session, project)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )?
            .execute([
                scope.client.as_str(),
                &scope.model,
                &scope.provider,
                &scope.session,
                &scope.project,
            ])?;
        let id = self.tx.last_insert_rowid();
        self.scopes.insert(scope, id);
        Ok(id)
    }

    fn insert_facts(&self, unit: i64, facts: &Facts) -> Result<()> {
        let mut insert = self.tx.prepare_cached(
            "INSERT INTO fact (day, scope, unit, input, output, cache_read, cache_write,
                               cache_write_1h, reasoning, messages, cost, unpriced)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        )?;
        for ((day, scope), fact) in facts {
            insert.execute(params![
                day,
                scope,
                unit,
                fact.tokens.input,
                fact.tokens.output,
                fact.tokens.cache_read,
                fact.tokens.cache_write,
                fact.tokens.cache_write_1h,
                fact.tokens.reasoning,
                fact.messages,
                fact.cost,
                fact.unpriced
            ])?;
        }
        Ok(())
    }

    fn zone_named(&mut self, name: &str) -> Result<BucketTimezone> {
        if name == self.zone_name {
            return Ok(self.zone.clone());
        }
        if let Some(zone) = self.zones.get(name) {
            return Ok(zone.clone());
        }
        let zone = BucketTimezone::from_pinned_name(Some(name));
        if !zone.is_pinned() {
            return Err(ArchiveError::Invalid(format!("unknown time zone {name}")));
        }
        self.zones.insert(name.to_string(), zone.clone());
        Ok(zone)
    }
}

fn is_valid(record: &UsageRecord) -> bool {
    let tokens = &record.tokens;
    (1..MAX_INSTANT_MS).contains(&record.at_ms)
        && [
            tokens.input,
            tokens.output,
            tokens.cache_read,
            tokens.cache_write,
            tokens.reasoning,
            record.messages,
        ]
        .iter()
        .all(|count| (0..=MAX_COUNT).contains(count))
        && (0..=tokens.cache_write).contains(&tokens.cache_write_1h)
        && (0..=tokens.total()).contains(&record.unpriced)
        && (0.0..=MAX_COUNT as f64).contains(&record.cost)
}

fn hashes(facts: &Facts) -> (i64, i64) {
    let (mut usage, mut price) = (Sha256::new(), Sha256::new());
    for ((day, scope), fact) in facts {
        usage.update(day);
        let tokens = &fact.tokens;
        for value in [
            *scope,
            tokens.input,
            tokens.output,
            tokens.cache_read,
            tokens.cache_write,
            tokens.cache_write_1h,
            tokens.reasoning,
            fact.messages,
        ] {
            usage.update(value.to_le_bytes());
        }
        price.update(fact.cost.to_bits().to_le_bytes());
        price.update(fact.unpriced.to_le_bytes());
    }
    let short = |hasher: Sha256| {
        let digest = hasher.finalize();
        i64::from_le_bytes(digest[..8].try_into().expect("a digest has 32 bytes"))
    };
    (short(usage), short(price))
}
