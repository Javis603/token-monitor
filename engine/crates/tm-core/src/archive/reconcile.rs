use super::{
    ArchiveError, ArchiveHead, ArchiveStore, Coverage, Fact, LegacyEvidence, Observation, Result,
    RetentionPolicy, Unit, UnitState,
};
use rusqlite::{params, Transaction, TransactionBehavior};
use std::collections::HashMap;

#[derive(Clone, Debug)]
pub struct Reconciliation {
    pub expected_epoch: String,
    pub expected_rev: i64,
    pub request_id: String,
    pub context: String,
    pub observations: Vec<Observation>,
    pub legacy: Vec<LegacyEvidence>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Commit {
    Applied(ArchiveHead),
    AlreadyCommitted(ArchiveHead),
}

impl ArchiveStore {
    pub fn reconcile(&mut self, request: &Reconciliation) -> Result<Commit> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let head = ArchiveHead::read(&tx)?;
        // A retry after losing the acknowledgement still carries the old revision.
        if head.epoch == request.expected_epoch
            && head.request.as_ref() == Some(&request.request_id)
        {
            return Ok(Commit::AlreadyCommitted(head));
        }
        if head.epoch != request.expected_epoch || head.rev != request.expected_rev {
            return Err(ArchiveError::StaleRevision {
                epoch: head.epoch,
                rev: head.rev,
            });
        }
        if request.request_id.is_empty() {
            return Err(ArchiveError::InvalidEvidence("missing request ID"));
        }
        let rev = head.rev.checked_add(1).ok_or(ArchiveError::Overflow)?;
        let mut accepted = HashMap::new();
        let mut coverage = "complete";
        for observation in &request.observations {
            let source = &observation.source;
            let src = record_source(&tx, observation, rev)?;
            if !observation.coverage.accepts_units() {
                coverage = "incomplete";
                continue;
            }
            let evidence = match observation.coverage {
                Coverage::VerifiedAppend { previous_boundary } => serde_json::json!({
                    "previous_boundary": previous_boundary, "evidence": observation.evidence
                })
                .to_string(),
                _ => observation.evidence.clone(),
            };
            for unit in &observation.units {
                // A second witness can establish provenance but cannot win a
                // conflict by arriving last in the same scan.
                let key = (&source.realm, &unit.authority, &unit.key);
                let id = match accepted.get(&key) {
                    Some((earlier, id)) if *earlier == unit => *id,
                    Some(_) => {
                        return Err(ArchiveError::InvalidEvidence("conflicting unit witnesses"))
                    }
                    None => {
                        let id = replace_unit(&tx, &source.realm, unit, rev)?;
                        accepted.insert(key, (unit, id));
                        id
                    }
                };
                tx.prepare_cached(
                    "
                    INSERT INTO witness(src,u,rev,evidence) VALUES (?1,?2,?3,?4)
                    ON CONFLICT(src,u) DO UPDATE SET rev=excluded.rev,evidence=excluded.evidence
                ",
                )?
                .execute(params![src, id, rev, evidence])?;
            }
        }
        for item in &request.legacy {
            tx.prepare_cached("
                INSERT INTO legacy(digest,locator,payload,disposition,evidence) VALUES (?1,?2,?3,?4,?5)
                ON CONFLICT(digest,locator) DO NOTHING
            ")?.execute(params![item.digest, item.locator, item.payload, item.disposition, item.evidence])?;
        }
        tx.execute(
            "UPDATE head SET rev=?1, request=?2, context=?3, coverage=?4 WHERE id=1",
            params![rev, request.request_id, request.context, coverage],
        )?;
        let head = ArchiveHead::read(&tx)?;
        tx.commit()?;
        Ok(Commit::Applied(head))
    }
}

fn record_source(tx: &Transaction<'_>, obs: &Observation, rev: i64) -> Result<i64> {
    let s = &obs.source;
    if s.realm.is_empty()
        || s.lane.is_empty()
        || s.locator.is_empty()
        || s.lineage.is_empty()
        || s.parser.is_empty()
    {
        return Err(ArchiveError::InvalidEvidence("missing source provenance"));
    }
    Ok(tx
        .prepare_cached(
            "
        INSERT INTO source(realm,lane,locator,lineage,fingerprint,parser,status,rev)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8)
        ON CONFLICT(realm,lane,locator,lineage) DO UPDATE SET
            fingerprint=excluded.fingerprint, parser=excluded.parser,
            status=excluded.status, rev=excluded.rev
        RETURNING id
    ",
        )?
        .query_row(
            params![
                s.realm,
                s.lane,
                s.locator,
                s.lineage,
                s.fingerprint,
                s.parser,
                obs.coverage.status(),
                rev
            ],
            |row| row.get(0),
        )?)
}

// No source-wide deletion. A compacted transcript can omit historical
// events, while removed fragments within one snapshot must disappear.
fn replace_unit(tx: &Transaction<'_>, realm: &str, unit: &Unit, rev: i64) -> Result<i64> {
    if unit.authority.is_empty()
        || unit.key.is_empty()
        || unit.policy == RetentionPolicy::LegacyEvidence
    {
        return Err(ArchiveError::InvalidEvidence(
            "invalid live unit identity or policy",
        ));
    }
    if (unit.state == UnitState::Zero && !unit.facts.is_empty())
        || (unit.state == UnitState::Active && unit.facts.is_empty())
    {
        return Err(ArchiveError::InvalidEvidence(
            "explicit zero requires an empty fact set",
        ));
    }
    let id = tx
        .prepare_cached(
            "
        INSERT INTO unit(realm,authority,key,policy,rev,state,proof,checkpoint)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8)
        ON CONFLICT(realm,authority,key) DO UPDATE SET
            policy=excluded.policy,rev=excluded.rev,state=excluded.state,
            proof=excluded.proof,checkpoint=excluded.checkpoint
        RETURNING id
    ",
        )?
        .query_row(
            params![
                realm,
                unit.authority,
                unit.key,
                unit.policy.name(),
                rev,
                unit.state.name(),
                unit.proof,
                unit.checkpoint
            ],
            |row| row.get(0),
        )?;
    tx.prepare_cached("DELETE FROM fact WHERE u=?1")?
        .execute([id])?;
    for (part, fact) in unit.facts.iter().enumerate() {
        insert_fact(tx, id, unit.state, part, fact, rev)?;
    }
    Ok(id)
}

fn insert_fact(
    tx: &Transaction<'_>,
    id: i64,
    state: UnitState,
    part: usize,
    f: &Fact,
    rev: i64,
) -> Result<()> {
    f.validate()?;
    let session: Option<i64> = if let Some(s) = &f.session {
        let values = params![f.client, s.sid, s.project, s.label, s.metadata, rev];
        Some(if state == UnitState::Active {
            tx.prepare_cached(
                "INSERT INTO session(client,sid,project,label,metadata,rev)
                 VALUES (?1,?2,?3,?4,?5,?6)
                 ON CONFLICT(client,sid) DO UPDATE SET project=excluded.project,
                     label=excluded.label, metadata=excluded.metadata, rev=excluded.rev
                 RETURNING id",
            )?
            .query_row(values, |row| row.get(0))?
        } else {
            // Held and covered facts need a foreign key, but their metadata
            // must never move counted facts between projects.
            tx.prepare_cached(
                "INSERT INTO session(client,sid,project,label,metadata,rev)
                 VALUES (?1,?2,?3,?4,?5,?6)
                 ON CONFLICT(client,sid) DO NOTHING",
            )?
            .execute(values)?;
            tx.prepare_cached("SELECT id FROM session WHERE client=?1 AND sid=?2")?
                .query_row(params![f.client, s.sid], |row| row.get(0))?
        })
    } else {
        None
    };
    let day = f.day.map(super::evidence::day_string).transpose()?;
    tx.prepare_cached(
        "
        INSERT INTO fact(u,part,client,s,model,provider,day,zone,ts,duration,span_key,
            tokens,input,output,cr,cw,unknown,reasoning,messages,requests,cost,base_cost,
            pricing,unpriced,detail)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,
            ?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25)
    ",
    )?
    .execute(params![
        id,
        part,
        f.client,
        session,
        f.model,
        f.provider,
        day,
        f.zone,
        f.ts,
        f.duration,
        f.span_key,
        f.tokens,
        f.input,
        f.output,
        f.cr,
        f.cw,
        f.unknown,
        f.reasoning,
        f.messages,
        f.requests,
        f.cost,
        f.base_cost,
        f.pricing,
        f.unpriced,
        f.detail
    ])?;
    Ok(())
}
