//! Daily totals carried over from the JavaScript archive at cutover.
//!
//! The JavaScript archive still counts usage whose files are long gone. Those
//! totals have no message identity, so they cannot become units. They are kept
//! as a floor per day instead: a projection adds only what the archived units do
//! not already cover, without a session or project. The gap is worked out on
//! every read, so a source that turns up later takes its share back.
//!
//! The token and cost gap uses [`crate::recovery::merge`], which already
//! reconciles daily snapshots against native rows for reports. It compares a
//! client's whole day first, so a renamed model is not counted twice. Messages
//! are compared the same way but on their own, because a day can lack messages
//! without lacking tokens.

use super::projection::{display_model, Row, Usage};
use super::{Archive, ArchiveError, Result, LANES};
use crate::{canonical_model_id, TokenBreakdown, UnifiedMessage};
use rusqlite::{params, Connection, TransactionBehavior};
use std::collections::BTreeMap;

/// One client and model's total for one day.
#[derive(Debug, Clone, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LegacyFloor {
    pub day: String,
    pub client: String,
    pub model: String,
    #[serde(default)]
    pub input: i64,
    #[serde(default)]
    pub output: i64,
    #[serde(default)]
    pub cache_read: i64,
    #[serde(default)]
    pub cache_write: i64,
    #[serde(default)]
    pub reasoning: i64,
    #[serde(default)]
    pub messages: i64,
    #[serde(default)]
    pub cost: f64,
    #[serde(default)]
    pub unpriced_tokens: i64,
}

impl LegacyFloor {
    fn tokens(&self) -> TokenBreakdown {
        TokenBreakdown {
            input: self.input,
            output: self.output,
            cache_read: self.cache_read,
            cache_write: self.cache_write,
            cache_write_1h: 0,
            reasoning: self.reasoning,
        }
    }

    fn is_valid(&self) -> bool {
        const MAX: i64 = 1_000_000_000_000_000;
        chrono::NaiveDate::parse_from_str(&self.day, "%Y-%m-%d")
            .is_ok_and(|day| day.to_string() == self.day)
            && LANES.iter().any(|lane| lane.as_str() == self.client)
            && !self.model.is_empty()
            && [
                self.input,
                self.output,
                self.cache_read,
                self.cache_write,
                self.reasoning,
            ]
            .iter()
            .all(|count| (0..MAX).contains(count))
            && (0..=i64::from(i32::MAX)).contains(&self.messages)
            && (0..=self.tokens().total()).contains(&self.unpriced_tokens)
            && (0.0..=MAX as f64).contains(&self.cost)
    }
}

impl Archive {
    /// Store floors for clients in [`LANES`]. One invalid floor refuses the
    /// import: a partial cutover would look complete.
    ///
    /// For each day, client and model the larger floor stays. With equal tokens
    /// that is the one with fewer unpriced tokens, then the higher cost, then
    /// the larger buckets. The message count is the highest seen. Imports
    /// therefore give the same result in any order and when repeated.
    pub fn import_floors(&mut self, floors: &[LegacyFloor]) -> Result<()> {
        if let Some(bad) = floors.iter().find(|floor| !floor.is_valid()) {
            return Err(ArchiveError::Invalid(format!(
                "invalid legacy total for {} {} on {}",
                bad.client, bad.model, bad.day
            )));
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let mut insert = tx.prepare(
                "INSERT INTO legacy_floor (day, client, model, input, output, cache_read,
                                           cache_write, reasoning, messages, cost, unpriced)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                 ON CONFLICT (day, client, model) DO UPDATE SET
                   input = excluded.input, output = excluded.output,
                   cache_read = excluded.cache_read, cache_write = excluded.cache_write,
                   reasoning = excluded.reasoning, cost = excluded.cost,
                   unpriced = excluded.unpriced
                 WHERE (excluded.input + excluded.output + excluded.cache_read
                          + excluded.cache_write + excluded.reasoning,
                        -excluded.unpriced, excluded.cost, excluded.input, excluded.output,
                        excluded.cache_read, excluded.cache_write)
                     > (input + output + cache_read + cache_write + reasoning,
                        -unpriced, cost, input, output, cache_read, cache_write)",
            )?;
            let mut raise_messages = tx.prepare(
                "UPDATE legacy_floor SET messages = ?4
                 WHERE day = ?1 AND client = ?2 AND model = ?3 AND messages < ?4",
            )?;
            for floor in floors {
                let model = canonical_model_id(&floor.model);
                insert.execute(params![
                    floor.day,
                    floor.client,
                    model,
                    floor.input,
                    floor.output,
                    floor.cache_read,
                    floor.cache_write,
                    floor.reasoning,
                    floor.messages,
                    floor.cost,
                    floor.unpriced_tokens
                ])?;
                raise_messages.execute(params![floor.day, floor.client, model, floor.messages])?;
            }
        }
        Ok(tx.commit()?)
    }
}

/// Floor usage by model, for each (day, client).
pub(super) type Floors = BTreeMap<(String, String), BTreeMap<String, Usage>>;

pub(super) fn read_floors(conn: &Connection, range: [&str; 2]) -> Result<Floors> {
    let mut floors = Floors::new();
    let mut statement = conn.prepare(
        "SELECT day, client, model, input, output, cache_read, cache_write, reasoning,
                messages, cost, unpriced
         FROM legacy_floor WHERE day BETWEEN ?1 AND ?2",
    )?;
    let mut rows = statement.query(range)?;
    while let Some(row) = rows.next()? {
        let tokens = TokenBreakdown {
            input: row.get(3)?,
            output: row.get(4)?,
            cache_read: row.get(5)?,
            cache_write: row.get(6)?,
            cache_write_1h: 0,
            reasoning: row.get(7)?,
        };
        // Models that share a display name are one floor, as they are one row.
        floors
            .entry((row.get(0)?, row.get(1)?))
            .or_default()
            .entry(display_model(row.get(2)?))
            .or_default()
            .add(&Usage::new(&tokens, row.get(8)?, row.get(9)?, row.get(10)?));
    }
    Ok(floors)
}

/// The part of each floor that `rows` do not cover.
pub(super) fn residue(rows: &[Row], floors: &Floors) -> Vec<Row> {
    let mut native = Floors::new();
    for row in rows {
        let day = (row.day.clone(), row.client.clone());
        if floors.contains_key(&day) {
            let models = native.entry(day).or_default();
            models.entry(row.model.clone()).or_default().add(&row.usage);
        }
    }
    let none = BTreeMap::new();
    let mut residue = Vec::new();
    for (key, floors) in floors {
        let (day, client) = key;
        let native = native.get(key).unwrap_or(&none);
        let known = |model: &String| native.get(model).cloned().unwrap_or_default();
        // merge() applies the user's model aliases again, which could join two
        // names that are already final. Numbers stand in for them.
        let names: Vec<&String> = native.keys().chain(floors.keys()).collect();
        let messages = |usage: &BTreeMap<String, Usage>| -> Vec<UnifiedMessage> {
            usage
                .iter()
                .filter_map(|(model, usage)| {
                    let index = names.iter().position(|name| *name == model)?;
                    Some(message(day, client, &index.to_string(), usage))
                })
                .collect()
        };
        let mut merged = messages(native);
        let covered = merged.len();
        crate::recovery::merge(&mut merged, Vec::new(), messages(floors), |_| true);
        let mut gaps: BTreeMap<&String, (TokenBreakdown, f64)> = merged
            .drain(covered..)
            .filter_map(|gap| {
                let index: usize = gap.model_id.parse().ok()?;
                Some((names[index], (gap.tokens, gap.cost)))
            })
            .collect();

        let count = |usage: &BTreeMap<String, Usage>| -> i64 {
            usage.values().map(|usage| usage.messages).sum()
        };
        let mut missing_messages = (count(floors) - count(native)).max(0);
        for (model, floor) in floors {
            let known = known(model);
            let messages = (floor.messages - known.messages).clamp(0, missing_messages);
            missing_messages -= messages;
            let (tokens, cost) = gaps.remove(model).unwrap_or_default();
            if messages == 0 && tokens.total() == 0 {
                continue;
            }
            let unpriced = (floor.unpriced_tokens - known.unpriced_tokens).clamp(0, tokens.total());
            residue.push(Row {
                day: day.clone(),
                client: client.clone(),
                model: model.clone(),
                usage: Usage::new(&tokens, messages, cost, unpriced),
                ..Row::default()
            });
        }
    }
    residue
}

fn message(day: &str, client: &str, model: &str, usage: &Usage) -> UnifiedMessage {
    let tokens = TokenBreakdown {
        input: usage.input,
        output: usage.output,
        cache_read: usage.cache_read,
        cache_write: usage.cache_write,
        cache_write_1h: usage.cache_write_1h,
        reasoning: usage.reasoning,
    };
    let mut message = UnifiedMessage::new(client, model, "", "", 0, tokens, usage.cost);
    message.date = day.into();
    message.message_count = 0;
    message
}
