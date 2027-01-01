//! Daily totals carried over from the JavaScript archive at cutover.
//!
//! The JavaScript archive still counts usage whose files are long gone. Those
//! totals have no message identity, so they cannot become units. They are kept
//! as a floor per day instead: a projection adds only what the archived units do
//! not already cover, without a session or project. The gap is worked out on
//! every read, so a source that turns up later takes its share back.
//!
//! The gap uses [`crate::recovery::merge`], which already reconciles daily
//! snapshots against native rows for reports. It compares a client's whole day
//! first, so a renamed model is not counted twice.

use super::projection::{Row, Usage};
use super::{Archive, ArchiveError, Result};
use crate::{TokenBreakdown, UnifiedMessage};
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
            && !self.client.is_empty()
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
    /// Store floors, keeping the larger one for each day, client and model, so
    /// importing twice changes nothing. One invalid floor refuses the import:
    /// a partial cutover would look complete.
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
                   reasoning = excluded.reasoning, messages = excluded.messages,
                   cost = excluded.cost, unpriced = excluded.unpriced
                 WHERE excluded.input + excluded.output + excluded.cache_read
                         + excluded.cache_write + excluded.reasoning
                     > input + output + cache_read + cache_write + reasoning",
            )?;
            for floor in floors {
                insert.execute(params![
                    floor.day,
                    floor.client,
                    model_name(&floor.client, &floor.model),
                    floor.input,
                    floor.output,
                    floor.cache_read,
                    floor.cache_write,
                    floor.reasoning,
                    floor.messages,
                    floor.cost,
                    floor.unpriced_tokens
                ])?;
            }
        }
        Ok(tx.commit()?)
    }
}

pub(super) fn read_floors(conn: &Connection, range: [&str; 2]) -> Result<Vec<LegacyFloor>> {
    Ok(conn
        .prepare(
            "SELECT day, client, model, input, output, cache_read, cache_write, reasoning,
                    messages, cost, unpriced
             FROM legacy_floor WHERE day BETWEEN ?1 AND ?2",
        )?
        .query_map(range, |row| {
            Ok(LegacyFloor {
                day: row.get(0)?,
                client: row.get(1)?,
                model: row.get(2)?,
                input: row.get(3)?,
                output: row.get(4)?,
                cache_read: row.get(5)?,
                cache_write: row.get(6)?,
                reasoning: row.get(7)?,
                messages: row.get(8)?,
                cost: row.get(9)?,
                unpriced_tokens: row.get(10)?,
            })
        })?
        .collect::<std::result::Result<_, _>>()?)
}

/// The part of each floor that `rows` do not cover.
pub(super) fn residue(rows: &[Row], floors: Vec<LegacyFloor>) -> Vec<Row> {
    // merge() is quadratic in the days it is given, so hand it one at a time.
    let mut days: BTreeMap<(String, String), (Vec<UnifiedMessage>, Vec<LegacyFloor>)> =
        BTreeMap::new();
    for floor in floors {
        days.entry((floor.day.clone(), floor.client.clone()))
            .or_default()
            .1
            .push(floor);
    }
    if days.is_empty() {
        return Vec::new();
    }
    let mut covered: BTreeMap<(String, String, String), i64> = BTreeMap::new();
    for row in rows {
        let Some((native, _)) = days.get_mut(&(row.day.clone(), row.client.clone())) else {
            continue;
        };
        let usage = &row.usage;
        native.push(message(
            &row.day,
            &row.client,
            &row.model,
            TokenBreakdown {
                input: usage.input,
                output: usage.output,
                cache_read: usage.cache_read,
                cache_write: usage.cache_write,
                cache_write_1h: 0,
                reasoning: usage.reasoning,
            },
            usage.messages,
            usage.cost,
        ));
        *covered
            .entry((row.day.clone(), row.client.clone(), row.model.clone()))
            .or_default() += usage.unpriced_tokens;
    }
    let mut residue = Vec::new();
    for ((day, client), (mut messages, floors)) in days {
        let native = messages.len();
        let targets = floors
            .iter()
            .map(|floor| {
                message(
                    &day,
                    &client,
                    &floor.model,
                    floor.tokens(),
                    floor.messages,
                    floor.cost,
                )
            })
            .collect();
        crate::recovery::merge(&mut messages, Vec::new(), targets, |_| true);
        residue.extend(messages.drain(native..).map(|gap| {
            let model = gap.model_id.to_string();
            let unpriced = floors
                .iter()
                .find(|floor| floor.model == model)
                .map_or(0, |floor| floor.unpriced_tokens);
            let known = covered
                .get(&(day.clone(), client.clone(), model.clone()))
                .copied()
                .unwrap_or(0);
            let unpriced = (unpriced - known).clamp(0, gap.tokens.total());
            Row {
                day: day.clone(),
                client: client.clone(),
                model,
                usage: Usage::new(
                    &gap.tokens,
                    i64::from(gap.message_count),
                    gap.cost,
                    unpriced,
                ),
                ..Row::default()
            }
        }));
    }
    residue
}

fn model_name(client: &str, model: &str) -> String {
    crate::model_name_for_grouping(client, "", model)
}

fn message(
    day: &str,
    client: &str,
    model: &str,
    tokens: TokenBreakdown,
    messages: i64,
    cost: f64,
) -> UnifiedMessage {
    let mut message = UnifiedMessage::new(client, model, "", "", 0, tokens, cost);
    message.date = day.into();
    message.message_count = i32::try_from(messages).unwrap_or(i32::MAX);
    message
}
