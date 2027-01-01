//! Read side. One range scan returns every attribution, so totals, days,
//! sessions and projects always come from the same rows and agree exactly.

use super::{legacy, Archive, Result};
use crate::TokenBreakdown;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dimension {
    Day,
    Client,
    Model,
    Provider,
    Session,
    Project,
}

/// Token buckets are the parser's, already disjoint for the wired clients, so
/// `tokens` is [`TokenBreakdown::total`] with no per-client reasoning rule.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub tokens: i64,
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    /// Part of `cache_write`, as in [`TokenBreakdown`].
    #[serde(rename = "cacheWrite1h")]
    pub cache_write_1h: i64,
    pub reasoning: i64,
    pub messages: i64,
    pub cost: f64,
    pub unpriced_tokens: i64,
}

impl Usage {
    pub(super) fn new(
        tokens: &TokenBreakdown,
        messages: i64,
        cost: f64,
        unpriced_tokens: i64,
    ) -> Self {
        Self {
            tokens: tokens.total(),
            input: tokens.input,
            output: tokens.output,
            cache_read: tokens.cache_read,
            cache_write: tokens.cache_write,
            cache_write_1h: tokens.cache_write_1h,
            reasoning: tokens.reasoning,
            messages,
            cost,
            unpriced_tokens,
        }
    }

    pub(super) fn add(&mut self, other: &Self) {
        self.tokens = self.tokens.saturating_add(other.tokens);
        self.input = self.input.saturating_add(other.input);
        self.output = self.output.saturating_add(other.output);
        self.cache_read = self.cache_read.saturating_add(other.cache_read);
        self.cache_write = self.cache_write.saturating_add(other.cache_write);
        self.cache_write_1h = self.cache_write_1h.saturating_add(other.cache_write_1h);
        self.reasoning = self.reasoning.saturating_add(other.reasoning);
        self.messages = self.messages.saturating_add(other.messages);
        self.cost += other.cost;
        self.unpriced_tokens = self.unpriced_tokens.saturating_add(other.unpriced_tokens);
    }
}

#[derive(Debug, Clone, Default)]
pub(super) struct Row {
    pub day: String,
    pub client: String,
    pub model: String,
    pub provider: String,
    pub session: String,
    pub project: String,
    pub usage: Usage,
}

impl Row {
    fn value(&self, dimension: Dimension) -> &str {
        match dimension {
            Dimension::Day => &self.day,
            Dimension::Client => &self.client,
            Dimension::Model => &self.model,
            Dimension::Provider => &self.provider,
            Dimension::Session => &self.session,
            Dimension::Project => &self.project,
        }
    }
}

/// Usage for one combination of the requested dimensions.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub day: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_label: Option<String>,
    #[serde(flatten)]
    pub usage: Usage,
}

/// One consistent reading of the archive.
#[derive(Debug)]
pub struct Projection {
    rows: Vec<Row>,
    labels: BTreeMap<String, String>,
}

/// Served by the clustered (day, scope, unit) key: a range search whose rows
/// arrive grouped, so there is no table scan and no sort.
const ROWS: &str = "
  SELECT f.day, s.client, s.model, s.provider, s.session, s.project, f.input, f.output,
         f.cache_read, f.cache_write, f.cache_write_1h, f.reasoning, f.messages, f.cost,
         f.unpriced
  FROM (SELECT day, scope, SUM(input) AS input, SUM(output) AS output,
               SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write,
               SUM(cache_write_1h) AS cache_write_1h, SUM(reasoning) AS reasoning,
               SUM(messages) AS messages, SUM(cost) AS cost, SUM(unpriced) AS unpriced
        FROM fact WHERE day BETWEEN ?1 AND ?2 GROUP BY day, scope) f
  CROSS JOIN scope s ON s.id = f.scope";

impl Archive {
    /// Read the inclusive `YYYY-MM-DD` range. `None` leaves that side open.
    pub fn project(&self, since: Option<&str>, until: Option<&str>) -> Result<Projection> {
        let range = [since.unwrap_or("0000-00-00"), until.unwrap_or("9999-99-99")];
        // One read transaction, so a concurrent commit cannot split the answer.
        let tx = self.conn.unchecked_transaction()?;
        let mut rows = tx
            .prepare(ROWS)?
            .query_map(range, |row| {
                let tokens = TokenBreakdown {
                    input: row.get(6)?,
                    output: row.get(7)?,
                    cache_read: row.get(8)?,
                    cache_write: row.get(9)?,
                    cache_write_1h: row.get(10)?,
                    reasoning: row.get(11)?,
                };
                Ok(Row {
                    day: row.get(0)?,
                    client: row.get(1)?,
                    model: display_model(row.get(2)?),
                    provider: row.get(3)?,
                    session: row.get(4)?,
                    project: row.get(5)?,
                    usage: Usage::new(&tokens, row.get(12)?, row.get(13)?, row.get(14)?),
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let floors = legacy::read_floors(&tx, range)?;
        let residue = legacy::residue(&rows, &floors);
        rows.extend(residue);
        let labels = tx
            .prepare("SELECT key, label FROM project")?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<std::result::Result<_, _>>()?;
        Ok(Projection { rows, labels })
    }
}

/// The archive stores [`crate::canonical_model_id`]. The user's aliases only
/// decide how models are shown, so they can change without rewriting history.
pub(super) fn display_model(model: String) -> String {
    crate::model_alias::global().apply(model)
}

impl Projection {
    pub fn total(&self) -> Usage {
        let mut total = Usage::default();
        for row in &self.rows {
            total.add(&row.usage);
        }
        total
    }

    /// Group by any dimensions, in key order.
    ///
    /// Usage without a session or project has no row in those groupings. It is
    /// the difference to [`Self::total`], not an invented entry.
    pub fn group_by(&self, dimensions: &[Dimension]) -> Vec<Group> {
        let mut groups: BTreeMap<Vec<&str>, Usage> = BTreeMap::new();
        for row in &self.rows {
            let key: Vec<&str> = dimensions.iter().map(|d| row.value(*d)).collect();
            let unattributed = dimensions.iter().zip(&key).any(|(dimension, value)| {
                matches!(dimension, Dimension::Session | Dimension::Project) && value.is_empty()
            });
            if !unattributed {
                groups.entry(key).or_default().add(&row.usage);
            }
        }
        groups
            .into_iter()
            .map(|(key, usage)| {
                let mut group = Group {
                    usage,
                    ..Group::default()
                };
                for (dimension, value) in dimensions.iter().zip(key) {
                    let value = value.to_string();
                    match dimension {
                        Dimension::Day => group.day = Some(value),
                        Dimension::Client => group.client = Some(value),
                        Dimension::Model => group.model = Some(value),
                        Dimension::Provider => group.provider = Some(value),
                        Dimension::Session => group.session = Some(value),
                        Dimension::Project => {
                            group.project_label = self.labels.get(&value).cloned();
                            group.project = Some(value);
                        }
                    }
                }
                group
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_range_is_searched_by_key_without_scanning_or_sorting() {
        let dir = tempfile::tempdir().unwrap();
        let archive = Archive::open(&dir.path().join("usage.sqlite")).unwrap();
        let plan: Vec<String> = archive
            .conn
            .prepare(&format!("EXPLAIN QUERY PLAN {ROWS}"))
            .unwrap()
            .query_map(["2026-03-01", "2026-03-31"], |row| row.get(3))
            .unwrap()
            .collect::<std::result::Result<_, _>>()
            .unwrap();
        let plan = plan.join("\n");
        assert!(
            plan.contains("SEARCH fact USING PRIMARY KEY (day>? AND day<?)"),
            "{plan}"
        );
        assert!(!plan.contains("SCAN fact"), "{plan}");
        assert!(!plan.contains("TEMP B-TREE"), "{plan}");
    }
}
