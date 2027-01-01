//! Daily totals carried over from the JavaScript archive at cutover.
//!
//! The JavaScript archive still counts usage whose files are long gone. Those
//! totals have no message identity, so they cannot become units. They are kept
//! as a floor per day instead: a projection adds only what the archived units do
//! not already cover, without a session or project. The gap is worked out on
//! every read, so a source that turns up later takes its share back.
//!
//! A client's whole day is compared first, so a renamed model is not counted
//! twice. What is missing then goes to the models that count more in the floor
//! than in the archive, each with its own buckets and its own cost. Messages are
//! compared the same way but on their own, because a day can lack messages
//! without lacking tokens.

use super::facts::share;
use super::projection::{display_model, Row, Usage};
use super::{Archive, ArchiveError, Result, LANES};
use crate::{canonical_model_id, TokenBreakdown};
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
        let native = native.get(key).unwrap_or(&none);
        let missing = |count: fn(&Usage) -> i64| {
            let day = |models: &BTreeMap<String, Usage>| models.values().map(count).sum::<i64>();
            let by_model: Vec<i64> = floors
                .iter()
                .map(|(model, floor)| (count(floor) - native.get(model).map_or(0, count)).max(0))
                .collect();
            let parts = divide((day(floors) - day(native)).max(0), &by_model);
            (by_model, parts)
        };
        let (gaps, tokens) = missing(|usage| usage.tokens);
        let (_, messages) = missing(|usage| usage.messages);
        for (index, (model, floor)) in floors.iter().enumerate() {
            let (gap, tokens, messages) = (gaps[index], tokens[index], messages[index]);
            if tokens == 0 && messages == 0 {
                continue;
            }
            let known = native.get(model).cloned().unwrap_or_default();
            let buckets = divide(
                tokens,
                &[
                    (floor.input - known.input).max(0),
                    (floor.output - known.output).max(0),
                    (floor.cache_read - known.cache_read).max(0),
                    (floor.cache_write - known.cache_write).max(0),
                    (floor.reasoning - known.reasoning).max(0),
                ],
            );
            // Only part of a model's gap is left when other models cover the
            // rest of the day. Its cost shrinks with it.
            let (mut cost, mut unpriced) = (0.0, 0);
            if tokens > 0 {
                cost = (floor.cost - known.cost).max(0.0) * (tokens as f64 / gap as f64);
                let uncovered = floor.unpriced_tokens - known.unpriced_tokens;
                unpriced = share(uncovered.clamp(0, gap), tokens, gap);
            }
            let tokens = TokenBreakdown {
                input: buckets[0],
                output: buckets[1],
                cache_read: buckets[2],
                cache_write: buckets[3],
                cache_write_1h: 0,
                reasoning: buckets[4],
            };
            residue.push(Row {
                day: key.0.clone(),
                client: key.1.clone(),
                model: model.clone(),
                usage: Usage::new(&tokens, messages, cost, unpriced),
                ..Row::default()
            });
        }
    }
    residue
}

/// Split `amount` by `weights`, none of which gets more than its weight. The
/// parts add up to `amount`, which must not exceed the weights together.
fn divide(amount: i64, weights: &[i64]) -> Vec<i64> {
    let (mut amount, mut left) = (amount, weights.iter().sum::<i64>());
    weights
        .iter()
        .map(|&weight| {
            if weight == 0 {
                return 0;
            }
            let part = share(amount, weight, left);
            amount -= part;
            left -= weight;
            part
        })
        .collect()
}
