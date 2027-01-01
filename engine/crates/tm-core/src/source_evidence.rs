//! Pure parser-to-archive evidence. No scan, storage, or retention side effects.
//!
//! A source is a witness, not necessarily the owner of a unit. Parsers must
//! supply native identifiers and attest continuity/revisions themselves. Never
//! substitute a generic UnifiedMessage dedup key: some include prices, token
//! totals, dates or paths. Only the validated envelope is a serialization
//! boundary. In particular there is no unchecked deserializer for identities.

use crate::{CostSource, UnifiedMessage};
use chrono::{Datelike, NaiveDate};
use serde::{Serialize, Serializer};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
#[error("invalid source evidence: {0}")]
pub struct EvidenceError(&'static str);

type Result<T> = std::result::Result<T, EvidenceError>;

fn require(condition: bool, reason: &'static str) -> Result<()> {
    condition.then_some(()).ok_or(EvidenceError(reason))
}

// Length framing separates e.g. ("a:b", "c") from ("a", "b:c").
fn digest(domain: &str, parts: &[&str]) -> Result<String> {
    let mut hash = Sha256::new();
    for part in std::iter::once(&domain).chain(parts) {
        require(!part.trim().is_empty(), "empty identity component")?;
        hash.update((part.len() as u64).to_be_bytes());
        hash.update(part.as_bytes());
    }
    Ok(format!("{:x}", hash.finalize()))
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct SourceRealm(String);

impl SourceRealm {
    pub fn host() -> Self {
        Self("host".into())
    }

    /// The scanner supplies the canonical Linux home (case sensitive).
    pub fn wsl(distro: &str, home: &str) -> Result<Self> {
        let id = digest("wsl", &[&distro.trim().to_ascii_lowercase(), home])?;
        Ok(Self(format!("wsl:{id}")))
    }

    /// Use a stable owner id, never a credential. A new account generation
    /// fences a reused cache even if its event identifiers are unchanged.
    pub fn account(&self, owner: &str, generation: &str) -> Result<Self> {
        let id = digest("account", &[&self.0, owner.trim(), generation])?;
        Ok(Self(format!("account:{id}")))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SourceLineage {
    locator: String,
    lineage: String,
    pub fingerprint: Option<Vec<u8>>,
    pub parser_generation: u64,
}

impl SourceLineage {
    /// Keep the logical generation on verified replacement. A reused path
    /// without continuity gets a new birth/generation id. A content hash or
    /// parser upgrade alone never establishes a new accounting generation.
    pub fn new(
        locator: &str,
        lineage: &str,
        fingerprint: Option<Vec<u8>>,
        parser_generation: u64,
    ) -> Result<Self> {
        Ok(Self {
            locator: digest("locator", &[locator])?,
            lineage: digest("lineage", &[lineage])?,
            fingerprint,
            parser_generation,
        })
    }

    pub fn locator(&self) -> &str {
        &self.locator
    }

    pub fn lineage(&self) -> &str {
        &self.lineage
    }
}

/// Reasons are diagnostic codes supplied by the scanner, free of raw paths or credentials.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub enum SourceCompleteness {
    Complete,
    VerifiedAppend { previous_boundary: u64 },
    Partial { reason: String },
    Missing,
    Unreadable { reason: String },
    NotScanned,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum RetentionPolicy {
    StableEvents,
    CompleteSnapshot,
    CumulativeBalance,
    LegacyEvidence,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum UnitDisposition {
    Active,
    ExplicitZero,
    Covered,
    Held,
}

/// An ordinary event observation is evidence of presence only.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum Change {
    Observed,
    VerifiedRevision,
    VerifiedSnapshot,
    ExplicitZero,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum SourceLane {
    ClaudeCode,
    ClaudeDesktop,
    Codex,
    CodexDots,
    Reasonix,
    Zed,
    Droid,
    Cursor,
    Antigravity,
    Pi,
    Omp,
    Qoder,
    Proma,
    Recovery,
}

impl SourceLane {
    fn authority(self) -> &'static str {
        match self {
            Self::ClaudeCode | Self::ClaudeDesktop => "claude",
            Self::Codex => "codex",
            Self::CodexDots => "codex-dots-local",
            Self::Reasonix => "reasonix",
            Self::Zed => "zed",
            Self::Droid => "droid",
            Self::Cursor => "cursor",
            Self::Antigravity => "antigravity",
            Self::Pi => "pi",
            Self::Omp => "omp",
            Self::Qoder => "qoder",
            Self::Proma => "proma",
            Self::Recovery => "recovery",
        }
    }

    pub fn policy(self) -> Option<RetentionPolicy> {
        use RetentionPolicy::*;
        Some(match self {
            Self::CodexDots => return None, // Separate JS ledger owns retention.
            Self::Reasonix | Self::Qoder => CompleteSnapshot,
            Self::Zed | Self::Droid => CumulativeBalance,
            Self::Recovery => LegacyEvidence,
            _ => StableEvents,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct AllocationSlice {
    pub day: NaiveDate,
    /// Identity of the observation that established this allocation.
    pub checkpoint_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct CumulativeCheckpoint {
    pub payload: Vec<u8>,
    /// One entry per dated fact, in fact order. The payload is a balance,
    /// never another additive fact.
    pub allocations: Vec<AllocationSlice>,
}

/// Response IDs read while this conversation was live. A file listing
/// cannot supply this witness.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LiveConversation {
    pub session: String,
    pub responses: BTreeSet<String>,
}

/// Bound to an existing response by [`SourceEvidenceEnvelope::antigravity_revision_proof`].
/// The current scan cannot establish the prior session from its own facts.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PriorAntigravityResponse {
    realm: SourceRealm,
    response_id: String,
    session: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum PiGeneration {
    PreSplit,
    Native,
}

/// Both session headers must have been resolved under the OMP sessions root.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ResolvedOmpFork {
    pub fork: String,
    pub parent: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub enum DeduplicationProof {
    ResponseRequest {
        message_id: String,
        request_id: Option<String>,
    },
    VerifiedSessionTurn {
        session: String,
        turn: String,
    },
    VerifiedTrace {
        trace_id: String,
    },
    FileGeneration,
    Balance {
        session: String,
        checkpoint: CumulativeCheckpoint,
    },
    CursorEvent {
        event_id: String,
        /// Candidates for a legacy event in this exact account generation.
        /// Only a unique match permits reassignment to a conversation.
        legacy_link: Option<BTreeSet<String>>,
    },
    AntigravityResponse {
        response_id: String,
        /// Empty for a native observation. Otherwise parent through live successor.
        replacement_chain: Vec<LiveConversation>,
    },
    AntigravityNativeRevision(PriorAntigravityResponse),
    PiEvent {
        generation: PiGeneration,
        response_id: String,
        covered_by: Option<ResolvedOmpFork>,
    },
    QoderSession {
        session: String,
    },
    MessageUuid {
        session: String,
        uuid: String,
    },
    /// A floor can fill a gap after native usage and recovered requests;
    /// it must never enter the additive native stream.
    RecoveryFloor {
        ledger_id: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct UnitIdentity {
    realm: SourceRealm,
    authority: &'static str,
    stable_key: Vec<u8>,
}

impl UnitIdentity {
    pub fn realm(&self) -> &SourceRealm {
        &self.realm
    }

    pub fn authority(&self) -> &'static str {
        self.authority
    }

    pub fn stable_key(&self) -> &[u8] {
        &self.stable_key
    }

    fn antigravity(realm: &SourceRealm, response_id: &str) -> Result<Self> {
        Ok(Self {
            realm: realm.clone(),
            authority: SourceLane::Antigravity.authority(),
            stable_key: digest("response", &[response_id])?.into_bytes(),
        })
    }

    /// No fact values, fingerprints, or parser versions enter this function.
    pub fn from_proof(
        realm: &SourceRealm,
        source: &SourceLineage,
        lane: SourceLane,
        proof: &DeduplicationProof,
    ) -> Result<Self> {
        use DeduplicationProof::*;
        use SourceLane::*;
        let key = match (lane, proof) {
            (
                ClaudeCode | ClaudeDesktop,
                ResponseRequest {
                    message_id,
                    request_id,
                },
            ) => {
                require(
                    crate::sessions::claudecode::dedup_key_is_globally_stable(message_id)
                        && !message_id.starts_with("claude-desktop-total:"),
                    "expected a native Claude response",
                )?;
                match request_id {
                    Some(request) => digest("response-request", &[message_id, request])?,
                    None => digest("message", &[message_id])?,
                }
            }
            (Codex, VerifiedSessionTurn { session, turn }) => digest("turn", &[session, turn])?,
            (Codex, VerifiedTrace { trace_id }) => digest("trace", &[trace_id])?,
            (Reasonix, FileGeneration) => digest("file", &[source.locator(), source.lineage()])?,
            (Zed | Droid, Balance { session, .. }) => digest("balance", &[session])?,
            (Cursor, CursorEvent { event_id, .. }) => {
                require(
                    realm.as_str().starts_with("account:"),
                    "missing Cursor owner generation",
                )?;
                digest("cursor-event", &[event_id])?
            }
            (Antigravity, AntigravityResponse { response_id, .. }) => {
                return Self::antigravity(realm, response_id);
            }
            (Antigravity, AntigravityNativeRevision(prior)) => {
                require(&prior.realm == realm, "Antigravity realm mismatch")?;
                return Self::antigravity(realm, &prior.response_id);
            }
            (
                Pi | Omp,
                PiEvent {
                    generation,
                    response_id,
                    ..
                },
            ) => {
                let domain = match generation {
                    PiGeneration::PreSplit if lane == Pi => "pre-split",
                    PiGeneration::PreSplit => {
                        return Err(EvidenceError("pre-split rows belong to Pi"))
                    }
                    PiGeneration::Native => "native",
                };
                digest(domain, &[response_id])?
            }
            (Qoder, QoderSession { session }) => digest("snapshot", &[session])?,
            (Proma, MessageUuid { session, uuid }) => digest("message", &[session, uuid])?,
            (Recovery, RecoveryFloor { ledger_id }) => {
                // The overlay's generated daily key contains a mutable date and model.
                require(
                    !ledger_id.starts_with("local-recovery:daily:"),
                    "expected a stable ledger id",
                )?;
                digest("floor", &[ledger_id])?
            }
            _ => return Err(EvidenceError("proof does not belong to this lane")),
        };
        Ok(Self {
            realm: realm.clone(),
            authority: lane.authority(),
            stable_key: key.into_bytes(),
        })
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct FactEvidence {
    pub client: String,
    pub session: Option<String>,
    pub project: Option<String>,
    pub model: String,
    pub provider: String,
    pub day: Option<NaiveDate>,
    pub timestamp: i64,
    pub duration_ms: Option<i64>,
    pub tokens: i64,
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub unknown: i64,
    pub reasoning: i64,
    pub messages: i64,
    pub requests: Option<i64>,
    pub cost: f64,
    pub base_cost: Option<f64>,
    pub pricing: CostSource,
    pub unpriced: i64,
    recovered: bool,
}

// Mirror hasDisjointReasoning in src/shared/history.js, including the raw
// Antigravity and Mistral aliases. Recovery can supply any parser's client id.
fn has_disjoint_reasoning(client: &str) -> bool {
    const CLIENTS: &[&str] = &[
        "antigravity",
        "antigravity-cli",
        "antigravity-extension",
        "cherrystudio",
        "codebuddy",
        "codex",
        "droid",
        "dsh",
        "gemini",
        "grok",
        "hermes",
        "jcode",
        "junie",
        "mistral",
        "muse",
        "opencode",
        "qoder",
        "qodercn",
        "raven",
        "reasonix",
        "vibe",
        "workbuddy",
        "zcode",
    ];
    let client = client.trim();
    CLIENTS.iter().any(|id| client.eq_ignore_ascii_case(id))
}

impl FactEvidence {
    pub fn from_message(message: &UnifiedMessage) -> Result<Self> {
        require(
            message.client != "reasonix",
            "Reasonix requires original request count",
        )?;
        Self::convert(message, None)
    }

    /// Accept parser aggregates and verified daily floors. Never copy a path,
    /// workspace, dedup key or clamped message_count into the archive.
    pub fn reasonix(message: &UnifiedMessage, requests: i64) -> Result<Self> {
        require(
            message.client == "reasonix"
                && (message.session_id.is_empty()
                    || message.session_id.starts_with("reasonix-stats:")
                    || crate::recovery::is_daily(message)),
            "unexpected Reasonix session",
        )?;
        Self::convert(message, Some(requests))
    }

    fn convert(m: &UnifiedMessage, requests: Option<i64>) -> Result<Self> {
        let t = &m.tokens;
        require(
            t.output >= 0 && t.reasoning >= 0 && (0..=t.cache_write).contains(&t.cache_write_1h),
            "invalid parser token bucket",
        )?;
        // JS exposes reasoning-inclusive output. Pi/OMP's reasoning, for
        // example, is already a subset of output.
        let output = if has_disjoint_reasoning(&m.client) {
            t.output
                .checked_add(t.reasoning)
                .ok_or(EvidenceError("output overflow"))?
        } else {
            t.output
        };
        let aggregate = requests.is_some() || crate::recovery::is_daily(m);
        let day = match &*m.date {
            "unknown" if m.timestamp == 0 => None,
            date => Some(date.parse().map_err(|_| EvidenceError("invalid day"))?),
        };
        let fact = Self {
            client: m.client.to_string(),
            session: (!aggregate && !m.session_id.is_empty()).then(|| m.session_id.to_string()),
            project: if aggregate {
                None
            } else {
                m.workspace_key.as_ref().map(ToString::to_string)
            },
            model: m.model_id.to_string(),
            provider: m.provider_id.to_string(),
            day,
            timestamp: m.timestamp,
            duration_ms: m.duration_ms,
            tokens: total([t.input, output, t.cache_read, t.cache_write, 0])?,
            input: t.input,
            output,
            cache_read: t.cache_read,
            cache_write: t.cache_write,
            unknown: 0,
            reasoning: t.reasoning,
            messages: if aggregate {
                0
            } else {
                i64::from(m.message_count)
            },
            requests,
            cost: m.cost,
            base_cost: None,
            pricing: m.cost_source,
            unpriced: 0,
            recovered: m
                .dedup_key
                .as_deref()
                .is_some_and(|key| key.starts_with("local-recovery:")),
        };
        fact.validate()?;
        Ok(fact)
    }

    pub fn validate(&self) -> Result<()> {
        require(
            !self.client.trim().is_empty() && self.client != "reasonix-stats",
            "invalid client",
        )?;
        if let Some(session) = &self.session {
            let id = session.trim().to_ascii_lowercase();
            require(
                !id.is_empty()
                    && !id.starts_with("reasonix-stats:")
                    && !id.starts_with("reasonix:"),
                "invalid session",
            )?;
        }
        if self.client == "reasonix" {
            require(
                self.session.is_none()
                    && self.project.is_none()
                    && self.messages == 0
                    && self.requests.is_some(),
                "Reasonix is aggregate only",
            )?;
        }
        require(
            self.day.is_none_or(|d| (0..=9999).contains(&d.year())),
            "invalid archive year",
        )?;
        require(
            (0..=self.output).contains(&self.reasoning)
                && self.messages >= 0
                && self.requests.is_none_or(|v| v >= 0)
                && self.duration_ms.is_none_or(|v| v >= 0)
                && (0..=self.tokens).contains(&self.unpriced),
            "invalid count",
        )?;
        require(
            total([
                self.input,
                self.output,
                self.cache_read,
                self.cache_write,
                self.unknown,
            ])? == self.tokens,
            "token breakdown mismatch",
        )?;
        require(
            [Some(self.cost), self.base_cost]
                .into_iter()
                .flatten()
                .all(|v| v.is_finite() && v >= 0.0),
            "invalid cost",
        )
    }
}

fn total(buckets: [i64; 5]) -> Result<i64> {
    require(buckets.iter().all(|&v| v >= 0), "negative token bucket")?;
    buckets
        .into_iter()
        .try_fold(0_i64, i64::checked_add)
        .ok_or(EvidenceError("token overflow"))
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ObservedUnit {
    pub identity: UnitIdentity,
    pub policy: RetentionPolicy,
    pub disposition: UnitDisposition,
    pub proof: DeduplicationProof,
    pub change: Change,
    /// One indivisible replacement, including every model in a snapshot.
    pub facts: Vec<FactEvidence>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct SourceEvidenceEnvelope {
    realm: SourceRealm,
    lane: SourceLane,
    source: SourceLineage,
    completeness: SourceCompleteness,
    #[serde(serialize_with = "serialize_units")]
    units: BTreeMap<UnitIdentity, ObservedUnit>,
}

fn serialize_units<S: Serializer>(
    units: &BTreeMap<UnitIdentity, ObservedUnit>,
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    serializer.collect_seq(units.values())
}

impl SourceEvidenceEnvelope {
    pub fn new(
        realm: SourceRealm,
        lane: SourceLane,
        source: SourceLineage,
        completeness: SourceCompleteness,
    ) -> Self {
        Self {
            realm,
            lane,
            source,
            completeness,
            units: BTreeMap::new(),
        }
    }

    pub fn realm(&self) -> &SourceRealm {
        &self.realm
    }
    pub fn lane(&self) -> SourceLane {
        self.lane
    }
    pub fn source(&self) -> &SourceLineage {
        &self.source
    }
    pub fn completeness(&self) -> &SourceCompleteness {
        &self.completeness
    }
    pub fn units(&self) -> impl ExactSizeIterator<Item = &ObservedUnit> {
        self.units.values()
    }

    /// Take the witness from the prior accepted observation. A move to a
    /// different conversation still needs the live response containment chain.
    pub fn antigravity_revision_proof(&self, response_id: &str) -> Result<DeduplicationProof> {
        let identity = UnitIdentity::antigravity(&self.realm, response_id)?;
        let prior = self
            .units
            .get(&identity)
            .filter(|unit| unit.disposition == UnitDisposition::Active)
            .ok_or(EvidenceError("missing prior Antigravity response"))?;
        // An append can establish a new response, but cannot ratify a move.
        require(
            matches!(
                (&self.completeness, prior.change),
                (SourceCompleteness::Complete, _)
                    | (SourceCompleteness::VerifiedAppend { .. }, Change::Observed)
            ),
            "incomplete prior observation",
        )?;
        let session = prior
            .facts
            .first()
            .and_then(|fact| fact.session.as_deref())
            .ok_or(EvidenceError("missing prior Antigravity session"))?;
        require(
            prior
                .facts
                .iter()
                .all(|fact| fact.session.as_deref() == Some(session)),
            "ambiguous prior Antigravity session",
        )?;
        Ok(DeduplicationProof::AntigravityNativeRevision(
            PriorAntigravityResponse {
                realm: self.realm.clone(),
                response_id: response_id.into(),
                session: session.into(),
            },
        ))
    }

    /// Evidence may be recorded even when the read was incomplete. It is
    /// never sufficient to replace an accepted unit in that case.
    pub fn observe(
        &mut self,
        proof: DeduplicationProof,
        change: Change,
        facts: Vec<FactEvidence>,
    ) -> Result<&ObservedUnit> {
        let policy = self
            .lane
            .policy()
            .ok_or(EvidenceError("Dots is a separate ledger"))?;
        let identity = UnitIdentity::from_proof(&self.realm, &self.source, self.lane, &proof)?;
        for fact in &facts {
            fact.validate()?;
            require(
                self.lane == SourceLane::Recovery
                    || (fact.client == self.lane.authority() && !fact.recovered),
                "wrong fact provenance",
            )?;
        }
        use Change::*;
        use RetentionPolicy::*;
        require(
            matches!(
                (policy, change),
                (_, Observed)
                    | (StableEvents, VerifiedRevision | ExplicitZero)
                    | (CompleteSnapshot, VerifiedSnapshot | ExplicitZero)
            ),
            "unsupported change for policy",
        )?;
        require(
            facts.is_empty() == (change == ExplicitZero),
            "only an explicit zero has no facts",
        )?;
        if matches!(change, VerifiedRevision | VerifiedSnapshot) {
            require(
                facts.iter().any(|f| {
                    f.tokens > 0 || f.messages > 0 || f.requests.unwrap_or(0) > 0 || f.cost > 0.0
                }),
                "empty replacement requires explicit zero proof",
            )?;
        }
        let disposition = self.disposition(&proof, change, &facts)?;
        let unit = ObservedUnit {
            identity: identity.clone(),
            policy,
            disposition,
            proof,
            change,
            facts,
        };
        use std::collections::btree_map::Entry;
        match self.units.entry(identity) {
            Entry::Vacant(slot) => Ok(slot.insert(unit)),
            Entry::Occupied(slot) if slot.get() == &unit => Ok(slot.into_mut()),
            Entry::Occupied(_) => Err(EvidenceError("conflicting witnesses for one unit")),
        }
    }

    fn disposition(
        &self,
        proof: &DeduplicationProof,
        change: Change,
        facts: &[FactEvidence],
    ) -> Result<UnitDisposition> {
        use DeduplicationProof::*;
        use UnitDisposition::*;
        let matches_session =
            |session: &str| facts.iter().all(|f| f.session.as_deref() == Some(session));
        match proof {
            VerifiedSessionTurn { session, .. } | QoderSession { session } => {
                require(matches_session(session), "session mismatch")?
            }
            Balance {
                session,
                checkpoint,
            } => {
                require(
                    matches_session(session)
                        && !checkpoint.payload.is_empty()
                        && checkpoint.allocations.len() == facts.len()
                        && facts
                            .iter()
                            .zip(&checkpoint.allocations)
                            .all(|(fact, slice)| {
                                fact.day == Some(slice.day)
                                    && !slice.checkpoint_id.trim().is_empty()
                            }),
                    "missing or mismatched cumulative allocation",
                )?;
            }
            CursorEvent {
                legacy_link: None, ..
            } if change == Change::VerifiedRevision => {
                return Err(EvidenceError("missing unique Cursor link"));
            }
            CursorEvent {
                legacy_link: Some(candidates),
                ..
            } => {
                require(
                    candidates.len() == 1
                        && candidates
                            .iter()
                            .all(|id| !id.trim().is_empty() && matches_session(id)),
                    "ambiguous Cursor conversation",
                )?;
            }
            AntigravityNativeRevision(prior) => require(
                change == Change::VerifiedRevision && matches_session(&prior.session),
                "native Antigravity revision must stay in the prior session",
            )?,
            AntigravityResponse {
                response_id,
                replacement_chain,
            } if !replacement_chain.is_empty() || change == Change::VerifiedRevision => {
                require(
                    change == Change::VerifiedRevision && replacement_chain.len() >= 2,
                    "missing replacement evidence",
                )?;
                let mut sessions = BTreeSet::new();
                for witness in replacement_chain {
                    require(
                        !witness.session.trim().is_empty()
                            && sessions.insert(&witness.session)
                            && witness.responses.contains(response_id)
                            && witness.responses.iter().all(|id| !id.trim().is_empty()),
                        "invalid live response witness",
                    )?;
                }
                require(
                    replacement_chain
                        .windows(2)
                        .all(|pair| pair[0].responses.is_subset(&pair[1].responses))
                        && replacement_chain
                            .last()
                            .is_some_and(|live| matches_session(&live.session)),
                    "unverified response containment",
                )?;
            }
            PiEvent {
                generation,
                covered_by: Some(link),
                ..
            } => {
                require(
                    self.completeness == SourceCompleteness::Complete
                        && *generation == PiGeneration::PreSplit
                        && change == Change::Observed
                        && !link.parent.trim().is_empty()
                        && link.parent != link.fork
                        && matches_session(&link.fork),
                    "unverified Pi fork coverage",
                )?;
                return Ok(Covered);
            }
            MessageUuid { session, .. } => {
                require(matches_session(session), "Proma session mismatch")?;
                // Same scope as providers/proma/sessionGuard.js.
                if session.split_once('@').is_some_and(|(stem, suffix)| {
                    !stem.is_empty()
                        && suffix.len() == 12
                        && suffix
                            .bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                }) {
                    return Ok(Held);
                }
            }
            RecoveryFloor { .. } => return Ok(Held),
            _ => {}
        }
        Ok(if change == Change::ExplicitZero {
            ExplicitZero
        } else {
            Active
        })
    }
}

/// Applies only to the exact identity witnessed by this envelope. Absence,
/// even from a complete compacted transcript, is never a tombstone. Balance
/// allocations and recovery floors require their own reconciliation rules.
pub fn can_supersede_prior_facts(envelope: &SourceEvidenceEnvelope, unit: &ObservedUnit) -> bool {
    use Change::*;
    use RetentionPolicy::*;
    envelope.completeness == SourceCompleteness::Complete
        && envelope.units.get(&unit.identity) == Some(unit)
        && matches!(
            unit.disposition,
            UnitDisposition::Active | UnitDisposition::ExplicitZero
        )
        && matches!(
            (unit.policy, unit.change),
            (StableEvents, VerifiedRevision | ExplicitZero)
                | (CompleteSnapshot, VerifiedSnapshot | ExplicitZero)
        )
}
