//! A unit's usage by day and attribution, and how two readings of it combine.

use super::reconcile::UsageRecord;
use crate::SharedStr;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};

const INPUT: usize = 0;
const OUTPUT: usize = 1;
const CACHE_READ: usize = 2;
const CACHE_WRITE: usize = 3;
/// Part of `CACHE_WRITE`, so it is not added to a token total.
const CACHE_WRITE_1H: usize = 4;
const REASONING: usize = 5;
const MESSAGES: usize = 6;

/// The disjoint token buckets, in the order of `Buckets`.
const BUCKETS: [usize; 5] = [INPUT, OUTPUT, CACHE_READ, CACHE_WRITE, REASONING];

/// Indexed by the constants above.
type Counts = [i64; 7];

/// (day, scope id)
pub(super) type Key = (String, i64);
/// Model and provider by scope id.
pub(super) type Models = HashMap<i64, (SharedStr, SharedStr)>;

#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct Facts {
    pub rows: BTreeMap<Key, Fact>,
    /// The input count may include tokens that are also in a cache count, left
    /// by combining a reading that names its cache with one that does not. Only
    /// whole prompts can be compared with it.
    pub whole_prompt: bool,
}

/// One reading of a unit, with the price of each bucket.
pub(super) struct Observed {
    pub facts: Facts,
    pub prices: BTreeMap<Key, Price>,
}

#[derive(Debug, Clone, Copy, Default)]
pub(super) struct Price {
    cost: [f64; BUCKETS.len()],
    unpriced: [i64; BUCKETS.len()],
}

impl Price {
    pub fn add(&mut self, record: &UsageRecord) {
        self.add_buckets(&Self {
            cost: record.cost.to_array(),
            unpriced: record.unpriced.to_array(),
        });
    }

    fn add_buckets(&mut self, other: &Self) {
        for bucket in 0..BUCKETS.len() {
            self.cost[bucket] += other.cost[bucket];
            self.unpriced[bucket] += other.unpriced[bucket];
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct Fact {
    pub counts: Counts,
    pub cost: f64,
    pub unpriced: i64,
}

impl Fact {
    pub fn add(&mut self, record: &UsageRecord) {
        let tokens = &record.tokens;
        let added = [
            tokens.input,
            tokens.output,
            tokens.cache_read,
            tokens.cache_write,
            tokens.cache_write_1h,
            tokens.reasoning,
            record.messages,
        ];
        for (count, added) in self.counts.iter_mut().zip(added) {
            *count += added;
        }
        self.cost += record.cost.to_array().iter().sum::<f64>();
        self.unpriced += record.unpriced.to_array().iter().sum::<i64>();
    }

    /// Nine columns from `first`, in the order of the `fact` table.
    pub fn read(row: &rusqlite::Row<'_>, first: usize) -> rusqlite::Result<Self> {
        let mut counts = Counts::default();
        for (index, count) in counts.iter_mut().enumerate() {
            *count = row.get(first + index)?;
        }
        Ok(Self {
            counts,
            cost: row.get(first + 7)?,
            unpriced: row.get(first + 8)?,
        })
    }

    fn priced(&self) -> i64 {
        tokens(&self.counts) - self.unpriced
    }

    /// Keep `known`'s price when this covers the same usage and prices less of
    /// it. The tokens that price does not reach are unpriced.
    pub fn keep_price_of(&mut self, known: &Fact) {
        if covers(&self.counts, &known.counts) && self.priced() < known.priced() {
            self.cost = known.cost;
            self.unpriced = tokens(&self.counts) - known.priced();
        }
    }
}

// Sums saturate because `verify` also reads damaged files.
fn tokens(counts: &Counts) -> i64 {
    BUCKETS
        .iter()
        .fold(0, |sum: i64, index| sum.saturating_add(counts[*index]))
}

fn prompt_cache(counts: &Counts) -> i64 {
    counts[CACHE_READ] + counts[CACHE_WRITE]
}

fn covers(larger: &Counts, smaller: &Counts) -> bool {
    larger.iter().zip(smaller).all(|(l, s)| l >= s)
}

/// Whether one price fits both. A cache write costs more for an hour, so how
/// many were that long matters here although it is no bucket of its own.
fn same_tokens(left: &Counts, right: &Counts) -> bool {
    left[..MESSAGES] == right[..MESSAGES]
}

fn total<'a>(facts: impl IntoIterator<Item = &'a Fact>) -> Counts {
    let mut total = Counts::default();
    for fact in facts {
        for (sum, count) in total.iter_mut().zip(fact.counts) {
            *sum = sum.saturating_add(count);
        }
    }
    total
}

pub(super) fn same_usage(left: &Facts, right: &Facts) -> bool {
    left.rows.len() == right.rows.len()
        && left
            .rows
            .iter()
            .zip(&right.rows)
            .all(|((left, a), (right, b))| left == right && a.counts == b.counts)
}

/// `stored` plus whatever `observed` counts beyond it.
///
/// Each counter grows on its own, by the amount the unit's total grew and no
/// more, so usage seen again under another day or session is not added twice.
/// Nothing stored is moved, lowered or left without its price. Seeing the same
/// reading again changes nothing.
pub(super) fn grow(stored: &Facts, observed: &Observed, models: &Models) -> Facts {
    let (held, seen) = (
        total(stored.rows.values()),
        total(observed.facts.rows.values()),
    );
    let mut room = Counts::default();
    for (index, room) in room.iter_mut().enumerate() {
        *room = (seen[index] - held[index]).max(0);
    }
    // Input is what the cache did not serve. A reading that names no cache
    // tokens has the whole prompt there, so only whole prompts compare.
    let bare = |one: &Counts, other: &Counts| {
        one[INPUT] > 0 && prompt_cache(one) == 0 && prompt_cache(other) > 0
    };
    let mut whole_prompt = stored.whole_prompt;
    if whole_prompt || bare(&held, &seen) || bare(&seen, &held) {
        let prompt = |counts: &Counts| counts[INPUT] + prompt_cache(counts);
        let mut left = (prompt(&seen) - prompt(&held)).max(0);
        whole_prompt |= left > 0;
        for index in [CACHE_READ, CACHE_WRITE, INPUT] {
            room[index] = room[index].min(left);
            left -= room[index];
        }
    }

    let mut grown = stored.clone();
    for (key, seen) in &observed.facts.rows {
        let known = stored.rows.get(key).cloned().unwrap_or_default();
        let mut fact = known.clone();
        for index in 0..room.len() {
            let mut added = (seen.counts[index] - known.counts[index]).clamp(0, room[index]);
            if index == CACHE_WRITE_1H {
                added = added.min(fact.counts[CACHE_WRITE] - known.counts[index]);
            }
            fact.counts[index] += added;
            room[index] -= added;
        }
        if fact.counts == known.counts {
            continue;
        }
        // Each bucket's growth takes its share of that bucket's price.
        let price = &observed.prices[key];
        for (bucket, index) in BUCKETS.into_iter().enumerate() {
            let added = fact.counts[index] - known.counts[index];
            if added > 0 {
                let whole = seen.counts[index];
                fact.cost += price.cost[bucket] * (added as f64 / whole as f64);
                fact.unpriced += share(price.unpriced[bucket], added, whole);
            }
        }
        grown.rows.insert(key.clone(), fact);
    }
    refresh_prices(&mut grown, observed, models);
    grown.whole_prompt = whole_prompt;
    grown
}

/// `count * part / whole`, rounded up.
pub(super) fn share(count: i64, part: i64, whole: i64) -> i64 {
    let product = i128::from(count) * i128::from(part);
    ((product + i128::from(whole) - 1) / i128::from(whole)) as i64
}

/// Take the observed price wherever it is for the same tokens and covers at
/// least as many of them.
///
/// Usage can be archived under other days or sessions than it is observed
/// under now. Those rows are compared per model as a whole, and each bucket's
/// price is divided among them by their tokens.
fn refresh_prices(facts: &mut Facts, observed: &Observed, models: &Models) {
    let same_row = |key: &Key, fact: &Fact| {
        let seen = observed.facts.rows.get(key);
        seen.filter(|seen| same_tokens(&seen.counts, &fact.counts))
    };
    let mut elsewhere: BTreeMap<&(SharedStr, SharedStr), (Vec<&mut Fact>, Counts, Price)> =
        BTreeMap::new();
    for (key, seen) in &observed.facts.rows {
        let placed = facts.rows.get(key);
        if placed.is_none_or(|fact| same_row(key, fact).is_none()) {
            let (_, counts, price) = elsewhere.entry(&models[&key.1]).or_default();
            *counts = total([
                &Fact {
                    counts: *counts,
                    ..Fact::default()
                },
                seen,
            ]);
            price.add_buckets(&observed.prices[key]);
        }
    }
    for (key, fact) in &mut facts.rows {
        if let Some(seen) = same_row(key, fact) {
            if seen.priced() >= fact.priced() {
                (fact.cost, fact.unpriced) = (seen.cost, seen.unpriced);
            }
        } else if let Some((rows, ..)) = elsewhere.get_mut(&models[&key.1]) {
            rows.push(fact);
        }
    }
    for (mut rows, seen, price) in elsewhere.into_values() {
        let held = total(rows.iter().map(|fact| &**fact));
        let known: i64 = rows.iter().map(|fact| fact.priced()).sum();
        let priced = tokens(&seen) - price.unpriced.iter().sum::<i64>();
        if !same_tokens(&held, &seen) || priced < known {
            continue;
        }
        let (mut tokens_left, mut unpriced_left) = (seen, price.unpriced);
        for fact in &mut rows {
            (fact.cost, fact.unpriced) = (0.0, 0);
            for (bucket, index) in BUCKETS.into_iter().enumerate() {
                let count = fact.counts[index];
                if count > 0 {
                    fact.cost += price.cost[bucket] * (count as f64 / seen[index] as f64);
                    // Shares of what is left add up to exactly the whole.
                    let unpriced = share(unpriced_left[bucket], count, tokens_left[index]);
                    fact.unpriced += unpriced;
                    unpriced_left[bucket] -= unpriced;
                    tokens_left[index] -= count;
                }
            }
        }
    }
}

/// Two readings from one run. One that covers the other wins whole, with its
/// own days and sessions.
pub(super) fn fuller(first: &Facts, second: &Observed, models: &Models) -> Facts {
    let (one, two) = (
        total(first.rows.values()),
        total(second.facts.rows.values()),
    );
    if one != two && covers(&two, &one) {
        second.facts.clone()
    } else {
        grow(first, second, models)
    }
}

/// What a unit row repeats about its facts.
#[derive(Debug, PartialEq)]
pub(super) struct Sums {
    pub tokens: i64,
    pub messages: i64,
    pub unpriced: i64,
    pub usage_hash: i64,
    pub price_hash: i64,
}

impl Sums {
    pub fn of(facts: &Facts) -> Self {
        let total = total(facts.rows.values());
        let (usage_hash, price_hash) = hashes(facts);
        Self {
            tokens: tokens(&total),
            messages: total[MESSAGES],
            unpriced: facts
                .rows
                .values()
                .fold(0, |sum, fact| sum.saturating_add(fact.unpriced)),
            usage_hash,
            price_hash,
        }
    }
}

/// (usage, price)
pub(super) fn hashes(facts: &Facts) -> (i64, i64) {
    let (mut usage, mut price) = (Sha256::new(), Sha256::new());
    for ((day, scope), fact) in &facts.rows {
        usage.update(day);
        usage.update(scope.to_le_bytes());
        for count in fact.counts {
            usage.update(count.to_le_bytes());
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

/// Units whose own row does not match their facts.
pub(super) fn count_mismatched(conn: &rusqlite::Connection) -> rusqlite::Result<u64> {
    let mut statement = conn.prepare(
        "SELECT u.id, u.tokens, u.messages, u.unpriced, u.usage_hash, u.price_hash,
                f.day, f.scope, f.input, f.output, f.cache_read, f.cache_write,
                f.cache_write_1h, f.reasoning, f.messages, f.cost, f.unpriced
         FROM unit u LEFT JOIN fact f ON f.unit = u.id ORDER BY u.id",
    )?;
    let mut rows = statement.query([])?;
    let mut mismatched = 0;
    let mut current: Option<(i64, Sums)> = None;
    let mut facts = Facts::default();
    while let Some(row) = rows.next()? {
        let id = row.get(0)?;
        if current.as_ref().is_none_or(|(unit, _)| *unit != id) {
            let sums = Sums {
                tokens: row.get(1)?,
                messages: row.get(2)?,
                unpriced: row.get(3)?,
                usage_hash: row.get(4)?,
                price_hash: row.get(5)?,
            };
            if let Some((_, expected)) = current.replace((id, sums)) {
                mismatched += u64::from(expected != Sums::of(&facts));
            }
            facts.rows.clear();
        }
        if let Some(day) = row.get::<_, Option<String>>(6)? {
            facts.rows.insert((day, row.get(7)?), Fact::read(row, 8)?);
        }
    }
    if let Some((_, expected)) = current {
        mismatched += u64::from(expected != Sums::of(&facts));
    }
    Ok(mismatched)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A small generator, so a failure repeats.
    struct Random(u64);

    impl Random {
        fn below(&mut self, limit: i64) -> i64 {
            self.0 = self
                .0
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            (self.0 >> 33) as i64 % limit
        }

        /// Up to three rows over two days, two sessions and two models.
        fn reading(&mut self) -> Observed {
            let mut facts = Facts::default();
            let mut prices = BTreeMap::new();
            for _ in 0..=self.below(3) {
                let key = (format!("2026-03-3{}", self.below(2)), self.below(4));
                let (mut fact, mut price) = (Fact::default(), Price::default());
                for (bucket, index) in BUCKETS.into_iter().enumerate() {
                    fact.counts[index] = [0, self.below(50)][self.below(2) as usize];
                    price.cost[bucket] = self.below(10) as f64;
                    price.unpriced[bucket] = self.below(fact.counts[index] + 1);
                }
                fact.counts[CACHE_WRITE_1H] = self.below(fact.counts[CACHE_WRITE] + 1);
                fact.counts[MESSAGES] = 1 + self.below(3);
                fact.cost = price.cost.iter().sum();
                fact.unpriced = price.unpriced.iter().sum();
                facts.rows.insert(key.clone(), fact);
                prices.insert(key, price);
            }
            Observed { facts, prices }
        }
    }

    #[test]
    fn growth_keeps_what_is_stored_and_settles() {
        let models: Models = (0..4)
            .map(|scope| {
                let model = if scope < 2 { "one" } else { "two" };
                (scope, (model.into(), "provider".into()))
            })
            .collect();
        let mut random = Random(1);
        for _ in 0..20_000 {
            let mut facts = random.reading().facts;
            let readings: Vec<Observed> = (0..3).map(|_| random.reading()).collect();
            for reading in &readings {
                let grown = grow(&facts, reading, &models);
                for (key, before) in &facts.rows {
                    assert!(covers(&grown.rows[key].counts, &before.counts));
                }
                let priced = |facts: &Facts| facts.rows.values().map(Fact::priced).sum::<i64>();
                assert!(priced(&grown) >= priced(&facts));
                for fact in grown.rows.values() {
                    assert!(fact.counts[CACHE_WRITE_1H] <= fact.counts[CACHE_WRITE]);
                    assert!((0..=tokens(&fact.counts)).contains(&fact.unpriced));
                    assert!(fact.cost >= 0.0);
                }
                // No bucket ends up above the larger of the two readings.
                let (held, seen, now) = (
                    total(facts.rows.values()),
                    total(reading.facts.rows.values()),
                    total(grown.rows.values()),
                );
                assert!((0..now.len()).all(|index| now[index] <= held[index].max(seen[index])));
                assert_eq!(grow(&grown, reading, &models).rows, grown.rows);
                facts = grown;
            }
            // Nothing seen before adds usage again, in whatever order it returns.
            let usage = |facts: &Facts| {
                let total = total(facts.rows.values());
                (tokens(&total), total[MESSAGES])
            };
            for reading in &readings {
                let again = grow(&facts, reading, &models);
                assert_eq!(
                    usage(&again),
                    usage(&facts),
                    "{:?} + {:?}",
                    facts,
                    reading.facts
                );
            }
        }
    }
}
