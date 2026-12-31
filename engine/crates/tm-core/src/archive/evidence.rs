use super::{ArchiveError, Result};
use chrono::{Datelike, NaiveDate};

/// The scanner, not the archive, verifies continuity at the byte boundary.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Coverage {
    Complete,
    VerifiedAppend {
        previous_boundary: u64,
    },
    Partial,
    Missing,
    Unreadable,
    /// Also used for a disabled client. No facts are consumed.
    NotScanned,
}

impl Coverage {
    pub(super) fn status(self) -> &'static str {
        match self {
            Self::Complete => "complete",
            Self::VerifiedAppend { .. } => "verified_append",
            Self::Partial => "partial",
            Self::Missing => "unavailable",
            Self::Unreadable => "unreadable",
            Self::NotScanned => "not_scanned",
        }
    }

    pub(super) fn accepts_units(self) -> bool {
        matches!(self, Self::Complete | Self::VerifiedAppend { .. })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RetentionPolicy {
    StableEvents,
    CompleteSnapshot,
    CumulativeBalance,
    /// Imported separately via LegacyEvidence, never a live unit.
    LegacyEvidence,
}

impl RetentionPolicy {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::StableEvents => "stable_events",
            Self::CompleteSnapshot => "complete_snapshot",
            Self::CumulativeBalance => "cumulative_balance",
            Self::LegacyEvidence => "legacy_evidence",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnitState {
    Active,
    Zero,
    Covered,
    Held,
}

impl UnitState {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Zero => "zero",
            Self::Covered => "covered",
            Self::Held => "held",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Source {
    pub realm: String,
    pub lane: String,
    pub locator: Vec<u8>,
    pub lineage: String,
    pub fingerprint: Option<Vec<u8>>,
    pub parser: String,
}

#[derive(Clone, Debug)]
pub struct Observation {
    pub source: Source,
    pub coverage: Coverage,
    pub evidence: String,
    pub units: Vec<Unit>,
}

/// A whole logical replacement. Stable events have individual keys. A
/// snapshot uses one stable key and puts all its fragments in `facts`.
#[derive(Clone, Debug, PartialEq)]
pub struct Unit {
    pub authority: String,
    pub key: Vec<u8>,
    pub policy: RetentionPolicy,
    pub state: UnitState,
    pub proof: String,
    pub checkpoint: Option<Vec<u8>>,
    pub facts: Vec<Fact>,
}

#[derive(Clone, Debug)]
pub struct LegacyEvidence {
    pub digest: Vec<u8>,
    pub locator: String,
    pub payload: Vec<u8>,
    pub disposition: String,
    pub evidence: String,
}

/// Scoped by the enclosing fact's client.
#[derive(Clone, Debug, PartialEq)]
pub struct Session {
    pub sid: String,
    pub project: Option<String>,
    pub label: Option<String>,
    pub metadata: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Fact {
    pub client: String,
    pub session: Option<Session>,
    pub model: String,
    pub provider: String,
    pub day: Option<NaiveDate>,
    pub zone: Option<String>,
    pub ts: Option<i64>,
    pub duration: Option<i64>,
    pub span_key: Option<Vec<u8>>,
    pub tokens: i64,
    pub input: i64,
    pub output: i64,
    pub cr: i64,
    pub cw: i64,
    pub unknown: i64,
    pub reasoning: i64,
    pub messages: i64,
    pub requests: Option<i64>,
    pub cost: f64,
    pub base_cost: Option<f64>,
    pub pricing: String,
    pub unpriced: i64,
    pub detail: String,
}

pub(super) fn day_string(day: NaiveDate) -> Result<String> {
    // SQLite compares the persisted ISO dates lexicographically.
    if !(0..=9999).contains(&day.year()) {
        return Err(ArchiveError::InvalidEvidence("expected YYYY-MM-DD"));
    }
    Ok(day.to_string())
}

impl Fact {
    pub fn validate(&self) -> Result<()> {
        use ArchiveError::InvalidEvidence;
        if self.client.is_empty() || self.session.as_ref().is_some_and(|s| s.sid.is_empty()) {
            return Err(InvalidEvidence("missing client or session identity"));
        }
        if self.client == "reasonix" && (self.session.is_some() || self.messages != 0) {
            return Err(InvalidEvidence("reasonix is aggregate-only"));
        }
        let buckets = [self.input, self.output, self.cr, self.cw, self.unknown];
        if buckets.iter().any(|&v| v < 0)
            || self.reasoning < 0
            || self.messages < 0
            || self.requests.is_some_and(|v| v < 0)
            || self.duration.is_some_and(|v| v < 0)
            || self.unpriced < 0
            || self.unpriced > self.tokens
        {
            return Err(InvalidEvidence("negative count or invalid unpriced tokens"));
        }
        if buckets.into_iter().try_fold(0_i64, i64::checked_add) != Some(self.tokens) {
            return Err(InvalidEvidence("token breakdown mismatch or overflow"));
        }
        if [Some(self.cost), self.base_cost]
            .into_iter()
            .flatten()
            .any(|v| v < 0.0 || !v.is_finite())
        {
            return Err(InvalidEvidence("costs must be finite and non-negative"));
        }
        Ok(())
    }
}
