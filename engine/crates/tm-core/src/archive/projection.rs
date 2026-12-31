use super::{evidence::day_string, ArchiveError, ArchiveHead, ArchiveStore, Result};
use chrono::NaiveDate;
use rusqlite::{params, Transaction, TransactionBehavior};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, Default)]
pub struct DateFilter {
    pub since_day: Option<NaiveDate>,
    pub until_day: Option<NaiveDate>,
    pub include_undated: bool,
}

/// Exact non-negative sum of SQLite REAL values. Ordinary f64 addition would
/// make the answer depend on whether a caller summed days or sessions first.
/// Sparse base-2^52 digits in units of the smallest subnormal (2^-1074).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ExactCost(BTreeMap<u16, u64>);

impl ExactCost {
    fn new(value: f64) -> Result<Self> {
        if !value.is_finite() || value < 0.0 {
            return Err(ArchiveError::InvalidEvidence("invalid persisted cost"));
        }
        let bits = value.to_bits();
        let exponent = ((bits >> 52) & 0x7ff) as u16;
        let fraction = bits & ((1 << 52) - 1);
        let significand = if exponent == 0 {
            fraction
        } else {
            fraction | (1 << 52)
        };
        let shift = exponent.saturating_sub(1);
        let mut cost = Self::default();
        cost.add_digits(shift / 52, (significand as u128) << (shift % 52));
        Ok(cost)
    }

    fn add_digits(&mut self, mut index: u16, mut carry: u128) {
        while carry != 0 {
            carry += self.0.get(&index).copied().unwrap_or_default() as u128;
            let digit = (carry & ((1 << 52) - 1)) as u64;
            if digit == 0 {
                self.0.remove(&index);
            } else {
                self.0.insert(index, digit);
            }
            index += 1;
            carry >>= 52;
        }
    }

    fn merge(&mut self, other: &Self) {
        for (&index, &digit) in &other.0 {
            self.add_digits(index, digit.into());
        }
    }

    /// Round only for display, never before combining groups.
    pub fn as_f64(&self) -> f64 {
        let Some((&index, &top)) = self.0.last_key_value() else {
            return 0.0;
        };
        if index == 0 {
            return f64::from_bits(top); // Exact subnormal.
        }

        // Retain the top 53 bits, including the implicit leading one. The
        // number of discarded bits equals the biased exponent minus one.
        let shift = u32::from(index - 1) * 52 + top.ilog2();
        if shift >= 2046 {
            return f64::INFINITY;
        }
        let digit = |i: u16| self.0.get(&i).copied().unwrap_or_default();
        let offset = shift % 52;
        let significand = (top << (52 - offset)) | (digit(index - 1) >> offset);
        let mut bits = (u64::from(shift) << 52) + significand;
        if shift != 0 {
            let guard_index = ((shift - 1) / 52) as u16;
            let guard = 1 << ((shift - 1) % 52);
            let low = digit(guard_index);
            let sticky = low & (guard - 1) != 0 || self.0.range(..guard_index).next().is_some();
            // Round to nearest, ties to even. Incrementing the encoding
            // also carries across exponent boundaries, up to infinity.
            if low & guard != 0 && (sticky || bits & 1 != 0) {
                bits += 1;
            }
        }
        f64::from_bits(bits)
    }
}

/// Optional requests and base costs contribute only their reported values.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Totals {
    pub tokens: i64,
    pub input: i64,
    pub output: i64,
    pub cr: i64,
    pub cw: i64,
    pub unknown: i64,
    pub reasoning: i64,
    pub messages: i64,
    pub requests: i64,
    pub unpriced: i64,
    pub cost: ExactCost,
    pub base_cost: ExactCost,
}

impl Totals {
    pub fn checked_add_assign(&mut self, other: &Self) -> Result<()> {
        let add = |a: i64, b| a.checked_add(b).ok_or(ArchiveError::Overflow);
        (
            self.tokens,
            self.input,
            self.output,
            self.cr,
            self.cw,
            self.unknown,
            self.reasoning,
            self.messages,
            self.requests,
            self.unpriced,
        ) = (
            add(self.tokens, other.tokens)?,
            add(self.input, other.input)?,
            add(self.output, other.output)?,
            add(self.cr, other.cr)?,
            add(self.cw, other.cw)?,
            add(self.unknown, other.unknown)?,
            add(self.reasoning, other.reasoning)?,
            add(self.messages, other.messages)?,
            add(self.requests, other.requests)?,
            add(self.unpriced, other.unpriced)?,
        );
        self.cost.merge(&other.cost);
        self.base_cost.merge(&other.base_cost);
        Ok(())
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct ArchiveSnapshot {
    pub epoch: String,
    pub rev: i64,
    pub period_totals: Totals,
    /// (client, sid)
    pub sessions: BTreeMap<(String, String), Totals>,
    pub aggregate_only_residue: Totals,
    /// Undated facts, if requested, have their own None bucket.
    pub daily_history: BTreeMap<Option<String>, Totals>,
    /// (model, provider)
    pub models: BTreeMap<(String, String), Totals>,
    pub providers: BTreeMap<String, Totals>,
    pub projects: BTreeMap<String, Totals>,
    pub unattributed_residue: Totals,
}

impl ArchiveStore {
    pub fn snapshot(&mut self, filter: DateFilter) -> Result<ArchiveSnapshot> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Deferred)?;
        let head = ArchiveHead::read(&tx)?;
        let snapshot = project(&tx, head, filter)?;
        tx.commit()?;
        Ok(snapshot)
    }
}

fn project(tx: &Transaction<'_>, head: ArchiveHead, filter: DateFilter) -> Result<ArchiveSnapshot> {
    let mut snapshot = ArchiveSnapshot {
        epoch: head.epoch,
        rev: head.rev,
        ..Default::default()
    };
    let mut query = tx.prepare(
        "
        SELECT f.client, s.sid, s.label, f.model, f.provider, f.day,
            f.tokens, f.input, f.output, f.cr, f.cw, f.unknown, f.reasoning,
            f.messages, coalesce(f.requests,0), f.unpriced, f.cost, coalesce(f.base_cost,0)
        FROM counted f LEFT JOIN session s ON s.id=f.s
        WHERE (f.day IS NULL AND ?3)
           OR (f.day IS NOT NULL AND (?1 IS NULL OR f.day>=?1) AND (?2 IS NULL OR f.day<=?2))
    ",
    )?;
    let mut rows = query.query(params![
        filter.since_day.map(day_string).transpose()?,
        filter.until_day.map(day_string).transpose()?,
        filter.include_undated
    ])?;
    while let Some(row) = rows.next()? {
        let totals = Totals {
            tokens: row.get(6)?,
            input: row.get(7)?,
            output: row.get(8)?,
            cr: row.get(9)?,
            cw: row.get(10)?,
            unknown: row.get(11)?,
            reasoning: row.get(12)?,
            messages: row.get(13)?,
            requests: row.get(14)?,
            unpriced: row.get(15)?,
            cost: ExactCost::new(row.get(16)?)?,
            base_cost: ExactCost::new(row.get(17)?)?,
        };
        let provider: String = row.get(4)?;
        let session = match row.get(1)? {
            Some(sid) => snapshot.sessions.entry((row.get(0)?, sid)).or_default(),
            None => &mut snapshot.aggregate_only_residue,
        };
        let project = match row.get(2)? {
            Some(label) => snapshot.projects.entry(label).or_default(),
            None => &mut snapshot.unattributed_residue,
        };
        let model = snapshot
            .models
            .entry((row.get(3)?, provider.clone()))
            .or_default();
        let provider = snapshot.providers.entry(provider).or_default();
        let day = snapshot.daily_history.entry(row.get(5)?).or_default();
        for group in [
            &mut snapshot.period_totals,
            session,
            project,
            model,
            provider,
            day,
        ] {
            group.checked_add_assign(&totals)?;
        }
    }
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::archive::ArchivePath;

    #[test]
    fn costs_round_once_with_ties_to_even() {
        let half = ExactCost::new(2.0_f64.powi(-53)).unwrap();
        let mut cost = ExactCost::new(1.0).unwrap();
        cost.merge(&half);
        assert_eq!(cost.as_f64(), 1.0);
        cost.merge(&ExactCost::new(2.0_f64.powi(-106)).unwrap());
        assert_eq!(cost.as_f64(), 1.0_f64.next_up());

        let mut odd = ExactCost::new(1.0_f64.next_up()).unwrap();
        odd.merge(&half);
        assert_eq!(odd.as_f64(), 1.0_f64.next_up().next_up());
        let mut overflow = ExactCost::new(f64::MAX).unwrap();
        overflow.merge(&ExactCost::new(2.0_f64.powi(970)).unwrap());
        assert_eq!(overflow.as_f64(), f64::INFINITY);
    }

    #[test]
    fn costs_merge_exactly_at_exponent_boundaries() {
        for value in [
            0.0,
            f64::from_bits(1),
            f64::MIN_POSITIVE,
            0.1,
            1.0,
            f64::MAX,
        ] {
            assert_eq!(ExactCost::new(value).unwrap().as_f64(), value);
        }
        let mut cost = ExactCost::new(0.5).unwrap();
        cost.merge(&ExactCost::new(0.5).unwrap());
        assert_eq!(cost, ExactCost::new(1.0).unwrap());
        let mut a = Totals {
            messages: i64::MAX,
            ..Default::default()
        };
        let b = Totals {
            tokens: 10,
            messages: 1,
            ..Default::default()
        };
        assert!(matches!(
            a.checked_add_assign(&b),
            Err(ArchiveError::Overflow)
        ));
        assert_eq!(a.tokens, 0);
    }

    #[test]
    fn wal_read_transaction_pins_head_and_counted_across_writer_commit() {
        let dir = tempfile::tempdir().unwrap();
        let path = ArchivePath(dir.path().join("wal.db"));
        let mut writer = ArchiveStore::open(&path).unwrap();
        let mut reader = ArchiveStore::open(&path).unwrap();
        writer
            .conn
            .execute_batch(
                "
            INSERT INTO unit VALUES(1,'r','a',X'01','stable_events',1,'active','proof',NULL);
            INSERT INTO fact(u,part,client,model,provider,day,tokens,input,output,cr,cw,unknown,
                reasoning,messages,cost,pricing,unpriced,detail)
            VALUES(1,0,'codex','m','p','2026-05-04',10,10,0,0,0,0,0,1,0,'',0,'');
            UPDATE head SET rev=1;
        ",
            )
            .unwrap();
        let tx = reader.conn.transaction().unwrap();
        let before = ArchiveHead::read(&tx).unwrap();
        let after = writer.clear().unwrap();
        let pinned = project(&tx, before, DateFilter::default()).unwrap();
        assert_ne!(pinned.epoch, after.epoch);
        assert_eq!((pinned.rev, pinned.period_totals.tokens), (1, 10));
        tx.commit().unwrap();
        let current = reader.snapshot(DateFilter::default()).unwrap();
        assert_eq!(current.epoch, after.epoch);
        assert_eq!(current.period_totals, Totals::default());
    }
}
