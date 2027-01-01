//! A unit's usage by day and attribution, and how two readings of it combine.

use super::reconcile::UsageRecord;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

const INPUT: usize = 0;
const OUTPUT: usize = 1;
const CACHE_READ: usize = 2;
const CACHE_WRITE: usize = 3;
/// Part of `CACHE_WRITE`, so it is not added to a token total.
const CACHE_WRITE_1H: usize = 4;
const REASONING: usize = 5;
const MESSAGES: usize = 6;

/// Indexed by the constants above.
type Counts = [i64; 7];

/// Usage by (day, scope id).
pub(super) type Facts = BTreeMap<(String, i64), Fact>;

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
        self.cost += record.cost;
        self.unpriced += record.unpriced;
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
    [INPUT, OUTPUT, CACHE_READ, CACHE_WRITE, REASONING]
        .iter()
        .fold(0, |sum: i64, index| sum.saturating_add(counts[*index]))
}

fn prompt_cache(counts: &Counts) -> i64 {
    counts[CACHE_READ] + counts[CACHE_WRITE]
}

fn covers(larger: &Counts, smaller: &Counts) -> bool {
    larger.iter().zip(smaller).all(|(l, s)| l >= s)
}

fn total(facts: &Facts) -> Counts {
    let mut total = Counts::default();
    for fact in facts.values() {
        for (sum, count) in total.iter_mut().zip(fact.counts) {
            *sum = sum.saturating_add(count);
        }
    }
    total
}

pub(super) fn same_usage(left: &Facts, right: &Facts) -> bool {
    left.len() == right.len()
        && left
            .iter()
            .zip(right)
            .all(|((left, a), (right, b))| left == right && a.counts == b.counts)
}

/// `stored` plus whatever `observed` counts beyond it.
///
/// Each counter grows on its own, by the amount the unit's total grew and no
/// more, so usage seen again under another day or session is not added twice.
/// Nothing stored is moved, lowered or left without its price.
pub(super) fn grow(stored: &Facts, observed: &Facts) -> Facts {
    let (held, seen) = (total(stored), total(observed));
    let mut room = Counts::default();
    for (index, room) in room.iter_mut().enumerate() {
        *room = (seen[index] - held[index]).max(0);
    }
    // Input is what the cache did not serve. A reading that names no cache
    // tokens has the whole prompt there, so only whole prompts compare.
    if (prompt_cache(&held) > 0) != (prompt_cache(&seen) > 0) {
        let prompt = |counts: &Counts| counts[INPUT] + prompt_cache(counts);
        let mut left = (prompt(&seen) - prompt(&held)).max(0);
        for index in [CACHE_READ, CACHE_WRITE, INPUT] {
            room[index] = room[index].min(left);
            left -= room[index];
        }
    }

    let mut grown = stored.clone();
    for (key, seen) in observed {
        let known = stored.get(key).cloned().unwrap_or_default();
        let mut fact = known.clone();
        for index in 0..room.len() {
            let mut added = (seen.counts[index] - known.counts[index]).clamp(0, room[index]);
            if index == CACHE_WRITE_1H {
                added = added.min(fact.counts[CACHE_WRITE] - known.counts[index]);
            }
            fact.counts[index] += added;
            room[index] -= added;
        }
        if fact.counts == seen.counts && seen.priced() >= known.priced() {
            (fact.cost, fact.unpriced) = (seen.cost, seen.unpriced);
        } else {
            // What was added takes its share of the price it was seen with.
            let added = i128::from(tokens(&fact.counts) - tokens(&known.counts));
            let whole = i128::from(tokens(&seen.counts));
            if added > 0 {
                let unpriced = (i128::from(seen.unpriced) * added + whole - 1) / whole;
                fact.unpriced += unpriced as i64;
                fact.cost += seen.cost * (added as f64 / whole as f64);
            }
        }
        if fact.counts != Counts::default() {
            grown.insert(key.clone(), fact);
        }
    }
    grown
}

/// Two readings from one run. One that covers the other wins whole, with its
/// own days and sessions.
pub(super) fn fuller(first: &Facts, second: &Facts) -> Facts {
    let (one, two) = (total(first), total(second));
    if one != two && covers(&two, &one) {
        second.clone()
    } else {
        grow(first, second)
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
        let total = total(facts);
        let (usage_hash, price_hash) = hashes(facts);
        Self {
            tokens: tokens(&total),
            messages: total[MESSAGES],
            unpriced: facts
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
    for ((day, scope), fact) in facts {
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
    let mut facts = Facts::new();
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
            facts.clear();
        }
        if let Some(day) = row.get::<_, Option<String>>(6)? {
            facts.insert((day, row.get(7)?), Fact::read(row, 8)?);
        }
    }
    if let Some((_, expected)) = current {
        mismatched += u64::from(expected != Sums::of(&facts));
    }
    Ok(mismatched)
}
