use chrono::NaiveDate;
use rusqlite::Connection;
use std::fs;
use tempfile::TempDir;
use tm_core::archive::*;

const MON: &str = "2026-05-04";
const TUE: &str = "2026-05-05";

fn date(day: &str) -> Option<NaiveDate> {
    Some(day.parse().unwrap())
}

fn fact(tokens: i64, day: &str) -> Fact {
    Fact {
        client: "codex".into(),
        session: Some(Session {
            sid: "s".into(),
            project: Some("/work".into()),
            label: Some("work".into()),
            metadata: "{}".into(),
        }),
        model: "m".into(),
        provider: "p".into(),
        day: date(day),
        input: tokens,
        tokens,
        ..Default::default()
    }
}

fn unit(key: u8, facts: Vec<Fact>) -> Unit {
    Unit {
        authority: "native".into(),
        key: vec![key],
        policy: RetentionPolicy::StableEvents,
        state: if facts.is_empty() {
            UnitState::Zero
        } else {
            UnitState::Active
        },
        proof: "event id".into(),
        checkpoint: None,
        facts,
    }
}

fn scan(coverage: Coverage, units: Vec<Unit>) -> Observation {
    Observation {
        source: Source {
            realm: "local".into(),
            lane: "jsonl".into(),
            locator: vec![0xff],
            lineage: "generation".into(),
            fingerprint: Some(vec![1]),
            parser: "v1".into(),
        },
        coverage,
        evidence: "scan".into(),
        units,
    }
}

struct Db {
    store: ArchiveStore,
    path: ArchivePath,
    dir: TempDir,
}

impl Db {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = ArchivePath(dir.path().join("usage.db"));
        let store = ArchiveStore::open(&path).unwrap();
        Self { store, path, dir }
    }

    fn sql<T: rusqlite::types::FromSql>(&self, sql: &str) -> T {
        Connection::open(&self.path.0)
            .unwrap()
            .query_row(sql, [], |r| r.get(0))
            .unwrap()
    }

    fn request(&self, observations: Vec<Observation>) -> Reconciliation {
        let head = self.store.head().unwrap();
        Reconciliation {
            expected_epoch: head.epoch,
            expected_rev: head.rev,
            request_id: format!("scan-{}", head.rev),
            context: "UTC".into(),
            observations,
            legacy: vec![],
        }
    }

    fn apply(&mut self, observations: Vec<Observation>) {
        let request = self.request(observations);
        assert!(matches!(
            self.store.reconcile(&request),
            Ok(Commit::Applied(_))
        ));
    }

    fn complete(&mut self, units: Vec<Unit>) {
        self.apply(vec![scan(Coverage::Complete, units)]);
    }

    fn snapshot(&mut self) -> ArchiveSnapshot {
        let result = self
            .store
            .snapshot(DateFilter {
                include_undated: true,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            result.period_totals.tokens,
            self.sql::<i64>("SELECT coalesce(sum(tokens),0) FROM counted")
        );
        assert_equal_groups(&result);
        result
    }
}

fn assert_equal_groups(s: &ArchiveSnapshot) {
    fn sum<'a>(values: impl Iterator<Item = &'a Totals>) -> Totals {
        let mut total = Totals::default();
        for value in values {
            total.checked_add_assign(value).unwrap();
        }
        total
    }
    assert_eq!(
        s.period_totals,
        sum(s.sessions.values().chain([&s.aggregate_only_residue]))
    );
    assert_eq!(
        s.period_totals,
        sum(s.projects.values().chain([&s.unattributed_residue]))
    );
    assert_eq!(s.period_totals, sum(s.providers.values()));
    assert_eq!(s.period_totals, sum(s.models.values()));
    assert_eq!(s.period_totals, sum(s.daily_history.values()));
}

#[test]
fn archive_excluded_units_cannot_relabel_an_active_session() {
    let mut db = Db::new();
    db.complete(vec![unit(1, vec![fact(100, MON)])]);
    let mut other = fact(50, TUE);
    let session = other.session.as_mut().unwrap();
    session.label = Some("other".into());
    session.project = Some("/other".into());
    session.metadata = "excluded".into();
    for state in [UnitState::Held, UnitState::Covered] {
        db.complete(vec![Unit {
            state,
            ..unit(2, vec![other.clone()])
        }]);
        let snapshot = db.snapshot();
        assert_eq!(snapshot.projects.len(), 1);
        assert_eq!(snapshot.projects["work"].tokens, 100);
        assert_eq!(db.sql::<String>("SELECT project FROM session"), "/work");
        assert_eq!(db.sql::<String>("SELECT metadata FROM session"), "{}");
        assert_eq!(db.sql::<i64>("SELECT rev FROM session"), 1);
    }
    db.complete(vec![unit(2, vec![other])]);
    assert_eq!(db.snapshot().projects["other"].tokens, 150);
}

#[test]
fn archive_moves_whole_events_across_days_models_providers_and_projects() {
    let mut db = Db::new();
    db.complete(vec![
        unit(1, vec![fact(120, MON)]),
        unit(2, vec![fact(10, TUE)]),
    ]);
    let mut moved = fact(120, TUE);
    moved.model = "new".into();
    moved.provider = "other".into();
    moved.session.as_mut().unwrap().label = Some("renamed".into());
    db.complete(vec![unit(1, vec![moved])]); // event 2 compacted out
    let s = db.snapshot();
    assert_eq!(s.period_totals.tokens, 130);
    assert_eq!(s.daily_history.len(), 1);
    assert_eq!(s.daily_history[&Some(TUE.into())].tokens, 130);
    assert_eq!(s.projects["renamed"].tokens, 130);
    assert_eq!(s.providers["p"].tokens, 10);
    assert_eq!(s.models[&("new".into(), "other".into())].tokens, 120);
    assert_eq!(s.sessions[&("codex".into(), "s".into())].tokens, 130);
}

#[test]
fn archive_zero_token_messages_and_costs_move_and_survive() {
    let mut db = Db::new();
    for day in [MON, TUE] {
        db.complete(vec![
            unit(
                1,
                vec![Fact {
                    messages: 3,
                    ..fact(0, day)
                }],
            ),
            unit(
                2,
                vec![Fact {
                    cost: 0.25,
                    ..fact(0, day)
                }],
            ),
        ]);
        let s = db.snapshot();
        assert_eq!(s.daily_history.len(), 1);
        let total = &s.daily_history[&Some(day.into())];
        assert_eq!(
            (total.tokens, total.messages, total.cost.as_f64()),
            (0, 3, 0.25)
        );
    }
}

#[test]
fn archive_snapshot_replaces_fragments_and_persists_downward_and_zero_revisions() {
    let mut db = Db::new();
    for (facts, expected) in [
        (vec![fact(90, MON), fact(10, TUE)], 100),
        (vec![fact(4, TUE)], 4),
        (vec![], 0),
    ] {
        db.complete(vec![Unit {
            policy: RetentionPolicy::CompleteSnapshot,
            ..unit(1, facts)
        }]);
        drop(db.store);
        db.store = ArchiveStore::open(&db.path).unwrap();
        db.complete(vec![]);
        assert_eq!(db.snapshot().period_totals.tokens, expected);
    }
    assert_eq!(db.sql::<String>("SELECT state FROM unit"), "zero");
    assert_eq!(db.sql::<i64>("SELECT count(*) FROM fact"), 0);
}

#[test]
fn archive_incomplete_and_disabled_sources_keep_history_until_reenabled() {
    let mut db = Db::new();
    db.complete(vec![unit(1, vec![fact(30, MON)])]);
    for (coverage, status) in [
        (Coverage::Missing, "unavailable"),
        (Coverage::Unreadable, "unreadable"),
        (Coverage::Partial, "partial"),
        (Coverage::NotScanned, "not_scanned"),
    ] {
        db.apply(vec![scan(
            coverage,
            vec![unit(1, vec![]), unit(2, vec![fact(50, MON)])],
        )]);
        assert_eq!(db.store.head().unwrap().coverage, "incomplete");
        assert_eq!(db.sql::<String>("SELECT status FROM source"), status);
        assert_eq!(db.sql::<i64>("SELECT rev FROM witness"), 1);
        assert_eq!(db.sql::<i64>("SELECT rev FROM unit"), 1);
        assert_eq!(db.snapshot().period_totals.tokens, 30);
    }
    db.complete(vec![unit(1, vec![fact(20, MON)])]);
    assert_eq!(db.snapshot().period_totals.tokens, 20);
    db.apply(vec![scan(
        Coverage::VerifiedAppend {
            previous_boundary: 82,
        },
        vec![unit(2, vec![fact(7, TUE)])],
    )]);
    assert_eq!(db.snapshot().period_totals.tokens, 27);
    assert_eq!(
        db.sql::<i64>("SELECT json_extract(evidence,'$.previous_boundary') FROM witness WHERE u=2"),
        82
    );
}

#[test]
fn archive_multiple_witnesses_count_once_and_conflicts_roll_back() {
    let mut db = Db::new();
    let a = scan(Coverage::Complete, vec![unit(1, vec![fact(100, MON)])]);
    let mut b = a.clone();
    b.source.locator = vec![2];
    db.apply(vec![a.clone(), b.clone()]);
    assert_eq!(db.sql::<i64>("SELECT count(*) FROM witness"), 2);
    assert_eq!(db.sql::<i64>("SELECT count(*) FROM source"), 2);
    let before = db.snapshot();
    assert_eq!(before.period_totals.tokens, 100);
    b.units[0].facts[0] = fact(12, TUE);
    let conflict = db.request(vec![b, a]);
    assert!(matches!(
        db.store.reconcile(&conflict),
        Err(ArchiveError::InvalidEvidence(_))
    ));
    assert_eq!(db.snapshot(), before);
}

#[test]
fn archive_reasonix_is_only_residue_and_rejects_session_or_message() {
    let mut db = Db::new();
    let aggregate = Fact {
        client: "reasonix".into(),
        session: None,
        ..fact(55, MON)
    };
    db.complete(vec![Unit {
        policy: RetentionPolicy::CumulativeBalance,
        ..unit(1, vec![aggregate.clone()])
    }]);
    let s = db.snapshot();
    assert_eq!(s.aggregate_only_residue.tokens, 55);
    assert_eq!(s.unattributed_residue.tokens, 55);
    assert!(s.sessions.is_empty() && s.projects.is_empty());
    assert_eq!(db.sql::<i64>("SELECT count(*) FROM session"), 0);
    for bad in [
        Fact {
            messages: 1,
            ..aggregate.clone()
        },
        Fact {
            session: fact(1, MON).session,
            ..aggregate
        },
    ] {
        let request = db.request(vec![scan(Coverage::Complete, vec![unit(1, vec![bad])])]);
        assert!(matches!(
            db.store.reconcile(&request),
            Err(ArchiveError::InvalidEvidence(_))
        ));
        assert_eq!(db.snapshot(), s);
    }
}

#[test]
fn archive_invalid_facts_roll_back_the_entire_batch() {
    let mut db = Db::new();
    db.complete(vec![unit(1, vec![fact(12, MON)])]);
    let before = db.snapshot();
    let base = fact(1, TUE);
    for invalid in [
        Fact {
            input: -1,
            output: 2,
            ..base.clone()
        },
        Fact {
            tokens: -1,
            ..base.clone()
        },
        Fact {
            tokens: 2,
            ..base.clone()
        },
        Fact {
            input: i64::MAX,
            output: 1,
            ..base.clone()
        },
        Fact {
            reasoning: -1,
            ..base.clone()
        },
        Fact {
            requests: Some(-1),
            ..base.clone()
        },
        Fact {
            messages: -1,
            ..base.clone()
        },
        Fact {
            duration: Some(-1),
            ..base.clone()
        },
        Fact {
            unpriced: 2,
            ..base.clone()
        },
        Fact {
            unpriced: -1,
            ..base.clone()
        },
        Fact {
            cost: -1.0,
            ..base.clone()
        },
        Fact {
            cost: f64::NAN,
            ..base.clone()
        },
        Fact {
            cost: f64::INFINITY,
            ..base.clone()
        },
        Fact {
            base_cost: Some(-0.1),
            ..base.clone()
        },
        Fact {
            base_cost: Some(f64::NEG_INFINITY),
            ..base.clone()
        },
        Fact {
            base_cost: Some(f64::NAN),
            ..base.clone()
        },
    ] {
        let request = db.request(vec![scan(
            Coverage::Complete,
            vec![unit(1, vec![]), unit(2, vec![invalid])],
        )]);
        assert!(matches!(
            db.store.reconcile(&request),
            Err(ArchiveError::InvalidEvidence(_))
        ));
        assert_eq!(db.snapshot(), before);
        assert_eq!(db.sql::<i64>("SELECT rev FROM source"), 1);
    }
}

#[test]
fn archive_concurrent_writers_retry_and_reject_stale_epoch_or_revision() {
    let mut db = Db::new();
    let mut other = ArchiveStore::open(&db.path).unwrap();
    let mut req = db.request(vec![scan(
        Coverage::Complete,
        vec![unit(1, vec![fact(10, MON)])],
    )]);
    db.store.reconcile(&req).unwrap();
    let head = db.store.head().unwrap();
    assert_eq!(
        other.reconcile(&req).unwrap(),
        Commit::AlreadyCommitted(head.clone())
    );
    req.request_id = "racing".into();
    assert!(matches!(
        other.reconcile(&req),
        Err(ArchiveError::StaleRevision { rev: 1, .. })
    ));
    assert_eq!(other.head().unwrap(), head);
    let cleared = db.store.clear().unwrap();
    assert!(matches!(
        other.reconcile(&req),
        Err(ArchiveError::StaleRevision { rev: 0, .. })
    ));
    assert_eq!(other.head().unwrap(), cleared);
    assert_eq!(db.snapshot().period_totals, Totals::default());
}

#[test]
fn archive_all_projections_share_exact_totals_and_inclusive_filters() {
    let mut db = Db::new();
    let priced = Fact {
        tokens: 15,
        input: 1,
        output: 2,
        cr: 3,
        cw: 4,
        unknown: 5,
        reasoning: 2,
        messages: 7,
        requests: Some(4),
        unpriced: 1,
        cost: 1e16,
        base_cost: Some(0.2),
        ..fact(0, MON)
    };
    let mut second = Fact {
        client: "claude".into(),
        model: "other".into(),
        provider: "q".into(),
        cost: 1.0,
        base_cost: Some(0.1),
        ..fact(2, TUE)
    };
    second.session.as_mut().unwrap().label = Some("other".into());
    let residue = Fact {
        client: "reasonix".into(),
        provider: "q".into(),
        session: None,
        cost: 1.0,
        base_cost: Some(0.3),
        ..fact(3, MON)
    };
    let mut undated = Fact {
        day: None,
        ..fact(5, TUE)
    };
    let session = undated.session.as_mut().unwrap();
    session.sid = "unlabeled".into();
    session.label = None;
    db.complete(vec![
        unit(1, vec![priced]),
        unit(2, vec![second]),
        unit(3, vec![residue]),
        unit(4, vec![undated]),
        Unit {
            state: UnitState::Covered,
            ..unit(5, vec![fact(100, MON)])
        },
        Unit {
            state: UnitState::Held,
            ..unit(6, vec![fact(200, TUE)])
        },
    ]);
    let all = db.snapshot();
    assert_eq!(all.period_totals.tokens, 25);
    assert_eq!(all.period_totals.cost.as_f64(), 1e16 + 2.0);
    assert_eq!(
        (
            all.sessions.len(),
            all.projects.len(),
            all.models.len(),
            all.providers.len()
        ),
        (3, 2, 3, 2)
    );
    assert_eq!(all.aggregate_only_residue.tokens, 3);
    assert_eq!(all.unattributed_residue.tokens, 8);
    assert_eq!(all.daily_history[&None].tokens, 5);
    for (since_day, until_day, expected) in [
        (date(MON), date(TUE), 20),
        (None, date(MON), 18),
        (date(TUE), None, 2),
        (date(TUE), date(TUE), 2),
    ] {
        let s = db
            .store
            .snapshot(DateFilter {
                since_day,
                until_day,
                include_undated: false,
            })
            .unwrap();
        assert_equal_groups(&s);
        assert!(!s.daily_history.contains_key(&None));
        assert_eq!(s.period_totals.tokens, expected);
    }
}

#[test]
fn archive_backup_and_recovery_preserve_corruption_and_verify_before_replacing() {
    let mut db = Db::new();
    db.complete(vec![unit(1, vec![fact(40, MON)])]);
    let backup = ArchivePath(db.dir.path().join("copy '1'.db"));
    let head = db.store.backup(&backup).unwrap();
    let bytes = fs::read(&backup.0).unwrap();
    db.complete(vec![unit(1, vec![fact(1, MON)])]);
    assert!(db.store.backup(&backup).is_err());
    assert_eq!(fs::read(&backup.0).unwrap(), bytes);
    drop(db.store);
    assert!(ArchiveStore::recover(&db.path, &backup, &head.epoch).is_err());
    fs::write(&db.path.0, b"damaged database").unwrap();
    let invalid = ArchivePath(db.dir.path().join("invalid.db"));
    fs::write(&invalid.0, b"broken backup").unwrap();
    assert!(ArchiveStore::recover(&db.path, &invalid, &head.epoch).is_err());
    assert_eq!(fs::read(&db.path.0).unwrap(), b"damaged database");
    let old = ArchiveStore::recover(&db.path, &backup, &head.epoch).unwrap();
    assert_eq!(old.extension().unwrap(), "corrupt");
    assert_eq!(fs::read(old).unwrap(), b"damaged database");
    db.store = ArchiveStore::open(&db.path).unwrap();
    db.store.verify().unwrap();
    assert_eq!(db.store.head().unwrap(), head);
    assert_eq!(db.snapshot().period_totals.tokens, 40);
}

#[test]
fn archive_recovers_missing_head_or_schema_objects_and_preserves_the_damaged_file() {
    for damage in [
        "DELETE FROM head",
        "DROP TABLE legacy",
        "DROP TABLE head",
        "DROP TABLE source",
        "DROP TABLE unit",
        "DROP TABLE witness",
        "DROP TABLE session",
        "DROP TABLE fact",
        "DROP VIEW counted",
    ] {
        let mut db = Db::new();
        db.complete(vec![unit(1, vec![fact(40, MON)])]);
        let backup = ArchivePath(db.dir.path().join("backup.db"));
        let head = db.store.backup(&backup).unwrap();
        Connection::open(&db.path.0)
            .unwrap()
            .execute_batch(&format!("PRAGMA foreign_keys=OFF; {damage}"))
            .unwrap();
        assert!(
            matches!(db.store.verify(), Err(ArchiveError::Verification(_))),
            "{damage}"
        );
        drop(db.store);
        let damaged = fs::read(&db.path.0).unwrap();
        let preserved = ArchiveStore::recover(&db.path, &backup, &head.epoch).unwrap();
        assert_eq!(preserved.extension().unwrap(), "corrupt");
        assert_eq!(fs::read(preserved).unwrap(), damaged);
        db.store = ArchiveStore::open(&db.path).unwrap();
        db.store.verify().unwrap();
        assert_eq!(db.store.head().unwrap(), head);
        assert_eq!(db.snapshot().period_totals.tokens, 40);
    }
}

#[test]
fn archive_clear_removes_immutable_legacy_and_invalidates_backups() {
    let mut db = Db::new();
    let mut req = db.request(vec![scan(
        Coverage::Complete,
        vec![unit(1, vec![fact(7, MON)])],
    )]);
    req.legacy.push(LegacyEvidence {
        digest: vec![1],
        locator: "old".into(),
        payload: vec![42],
        disposition: "retained".into(),
        evidence: "old totals".into(),
    });
    db.store.reconcile(&req).unwrap();
    req.expected_rev = 1;
    req.request_id = "another".into();
    req.legacy[0].payload = vec![99];
    db.store.reconcile(&req).unwrap();
    assert_eq!(db.sql::<Vec<u8>>("SELECT payload FROM legacy"), vec![42]);
    assert_eq!(db.snapshot().period_totals.tokens, 7);
    let backup = ArchivePath(db.dir.path().join("pre-clear.db"));
    let old = db.store.backup(&backup).unwrap();
    let cleared = db.store.clear().unwrap();
    assert_ne!(cleared.epoch, old.epoch);
    assert_eq!((cleared.rev, &cleared.request), (0, &None));
    for table in ["source", "unit", "fact", "witness", "session", "legacy"] {
        assert_eq!(db.sql::<i64>(&format!("SELECT count(*) FROM {table}")), 0);
    }
    drop(db.store);
    assert!(ArchiveStore::recover(&db.path, &backup, &cleared.epoch).is_err());
    assert!(ArchiveStore::recover(&db.path, &backup, &old.epoch).is_err());
    db.store = ArchiveStore::open(&db.path).unwrap();
    assert_eq!(db.store.head().unwrap(), cleared);

    // Schema damage must not let an old backup bypass a readable new epoch.
    drop(db.store);
    Connection::open(&db.path.0)
        .unwrap()
        .execute_batch("DROP TABLE legacy")
        .unwrap();
    assert!(matches!(
        ArchiveStore::recover(&db.path, &backup, &old.epoch),
        Err(ArchiveError::StaleRevision { .. })
    ));
}

#[test]
fn archive_refuses_newer_schema_and_detects_orphans() {
    let mut db = Db::new();
    assert_eq!(db.sql::<i64>("PRAGMA user_version"), 1);
    db.complete(vec![unit(1, vec![fact(2, MON)])]);
    Connection::open(&db.path.0)
        .unwrap()
        .execute_batch("PRAGMA foreign_keys=OFF; DELETE FROM unit;")
        .unwrap();
    assert!(matches!(
        db.store.verify(),
        Err(ArchiveError::Verification(_))
    ));
    let target = ArchivePath(db.dir.path().join("bad-copy.db"));
    assert!(db.store.backup(&target).is_err());
    assert!(!target.0.exists());
    drop(db.store);
    Connection::open(&db.path.0)
        .unwrap()
        .execute_batch("PRAGMA user_version=2")
        .unwrap();
    assert!(matches!(
        ArchiveStore::open(&db.path),
        Err(ArchiveError::UnsupportedSchema(2))
    ));
}
