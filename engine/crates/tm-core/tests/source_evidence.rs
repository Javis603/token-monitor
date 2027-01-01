use std::collections::BTreeSet;
use tm_core::source_evidence::{
    Change::*, DeduplicationProof::*, SourceCompleteness::*, SourceLane::*, *,
};
use tm_core::{TokenBreakdown, UnifiedMessage};

fn source(birth: &str) -> SourceLineage {
    SourceLineage::new("/private/path", birth, Some(vec![1]), 1).unwrap()
}

fn envelope(lane: SourceLane, completeness: SourceCompleteness) -> SourceEvidenceEnvelope {
    SourceEvidenceEnvelope::new(SourceRealm::host(), lane, source("first"), completeness)
}

fn message(client: &str) -> UnifiedMessage {
    let mut m = UnifiedMessage::new(
        client,
        "model-a",
        "provider-a",
        "session",
        1_700_000_000_000,
        TokenBreakdown {
            input: 11,
            output: 5,
            cache_read: 4,
            cache_write: 3,
            reasoning: 2,
            ..Default::default()
        },
        0.25,
    );
    m.date = "2026-06-01".into();
    m
}

fn fact(client: &str) -> FactEvidence {
    FactEvidence::from_message(&message(client)).unwrap()
}

fn response(id: &str) -> DeduplicationProof {
    ResponseRequest {
        message_id: id.into(),
        request_id: Some("request".into()),
    }
}

fn balance(f: &FactEvidence) -> DeduplicationProof {
    Balance {
        session: "session".into(),
        checkpoint: CumulativeCheckpoint {
            payload: vec![1, 2],
            allocations: vec![AllocationSlice {
                day: f.day.unwrap(),
                checkpoint_id: "baseline".into(),
            }],
        },
    }
}

fn floor() -> DeduplicationProof {
    RecoveryFloor {
        ledger_id: "entry".into(),
    }
}

fn only(e: &SourceEvidenceEnvelope) -> &ObservedUnit {
    assert_eq!(e.units().len(), 1);
    e.units().next().unwrap()
}

#[test]
fn source_evidence_claude_identity_survives_repricing_moves_and_multiple_witnesses() {
    let mut first = envelope(ClaudeCode, Complete);
    let original = fact("claude");
    first
        .observe(response("msg"), Observed, vec![original.clone()])
        .unwrap();
    let id = &only(&first).identity;
    assert_eq!(id.authority(), "claude");
    assert!(!id.stable_key().is_empty());
    assert!(!can_supersede_prior_facts(&first, only(&first)));

    let mut copy = SourceEvidenceEnvelope::new(
        SourceRealm::host(),
        ClaudeDesktop,
        SourceLineage::new("another", "birth", None, 45).unwrap(),
        Complete,
    );
    copy.observe(response("msg"), Observed, vec![original.clone()])
        .unwrap();
    assert_eq!(only(&copy), only(&first));

    let mut moved = message("claude");
    moved.date = "2026-06-02".into();
    moved.timestamp += 86_400_000;
    moved.model_id = "model-b".into();
    moved.provider_id = "provider-b".into();
    moved.tokens.input = 0;
    moved.cost = 0.01;
    moved.workspace_key = Some("project".into());
    moved.dedup_key = Some("mutable-parser-cache-key".into());
    let mut revised = envelope(ClaudeCode, Complete);
    revised
        .observe(
            response("msg"),
            VerifiedRevision,
            vec![FactEvidence::from_message(&moved).unwrap()],
        )
        .unwrap();
    assert_eq!(id, &only(&revised).identity);
    assert!(can_supersede_prior_facts(&revised, only(&revised)));

    let mut compacted = envelope(ClaudeCode, Complete);
    compacted
        .observe(response("another"), VerifiedRevision, vec![original])
        .unwrap();
    assert_ne!(id, &only(&compacted).identity);
    assert!(!can_supersede_prior_facts(&compacted, only(&revised)));
    assert!(!can_supersede_prior_facts(
        &envelope(ClaudeCode, Complete),
        only(&revised)
    ));
}

#[test]
fn source_evidence_scopes_are_opaque_normalized_and_keys_are_framed() {
    let wsl = SourceRealm::wsl(" Ubuntu ", "/home/private").unwrap();
    assert_eq!(wsl, SourceRealm::wsl("ubuntu", "/home/private").unwrap());
    assert_ne!(wsl, SourceRealm::wsl("ubuntu", "/home/Private").unwrap());
    let scoped = wsl.account("private@example.org", "gen").unwrap();
    let data = serde_json::to_string(&(source("private inode"), &scoped, &wsl)).unwrap();
    assert!(!data.contains("private"));
    let identity = |realm: &SourceRealm, msg: &str, req: &str| {
        UnitIdentity::from_proof(
            realm,
            &source("first"),
            ClaudeCode,
            &ResponseRequest {
                message_id: msg.into(),
                request_id: Some(req.into()),
            },
        )
    };
    let id = identity(&wsl, "a:b", "c").unwrap();
    assert_ne!(id, identity(&wsl, "a", "b:c").unwrap());
    assert_ne!(id, identity(&scoped, "a:b", "c").unwrap());
    assert_ne!(id, identity(&SourceRealm::host(), "a:b", "c").unwrap());
    assert!(identity(&wsl, "", "c").is_err());
    assert!(identity(&wsl, "msg", " ").is_err());
    assert!(SourceLineage::new("", "first", None, 1).is_err());
    assert!(SourceLineage::new("file", "", None, 1).is_err());
    assert!(wsl.account("", "1").is_err());
}

#[test]
fn source_evidence_six_read_states_by_four_policies() {
    use RetentionPolicy::*;
    for state in [
        Complete,
        VerifiedAppend {
            previous_boundary: 4096,
        },
        Partial {
            reason: "truncated".into(),
        },
        Missing,
        Unreadable {
            reason: "permission".into(),
        },
        NotScanned,
    ] {
        let zed = fact("zed");
        for (lane, policy, proof, change, row) in [
            (
                ClaudeCode,
                StableEvents,
                response("msg"),
                VerifiedRevision,
                fact("claude"),
            ),
            (
                Reasonix,
                CompleteSnapshot,
                FileGeneration,
                VerifiedSnapshot,
                reasonix(),
            ),
            (Zed, CumulativeBalance, balance(&zed), Observed, zed),
            (Recovery, LegacyEvidence, floor(), Observed, fact("claude")),
        ] {
            let mut e = envelope(lane, state.clone());
            e.observe(proof.clone(), change, vec![row]).unwrap();
            let unit = only(&e);
            assert_eq!(unit.policy, policy);
            let expected = state == Complete && matches!(policy, StableEvents | CompleteSnapshot);
            assert_eq!(
                can_supersede_prior_facts(&e, unit),
                expected,
                "{state:?} {policy:?}"
            );
            let mut zero = envelope(lane, state.clone());
            if matches!(policy, StableEvents | CompleteSnapshot) {
                zero.observe(proof, ExplicitZero, vec![]).unwrap();
                assert_eq!(only(&zero).identity, unit.identity);
                assert_eq!(only(&zero).disposition, UnitDisposition::ExplicitZero);
                assert_eq!(can_supersede_prior_facts(&zero, only(&zero)), expected);
            } else {
                assert!(zero.observe(proof, ExplicitZero, vec![]).is_err());
            }
        }
    }
}

#[test]
fn source_evidence_witness_convergence_conflicts_and_explicit_zero() {
    let mut a = envelope(ClaudeCode, Complete);
    let mut b = envelope(ClaudeCode, Complete);
    for id in ["one", "two", "one"] {
        a.observe(response(id), Observed, vec![fact("claude")])
            .unwrap();
    }
    for id in ["two", "one"] {
        b.observe(response(id), Observed, vec![fact("claude")])
            .unwrap();
    }
    assert_eq!(a.units().len(), 2);
    assert_eq!(
        serde_json::to_vec(&a).unwrap(),
        serde_json::to_vec(&b).unwrap()
    );
    let mut conflict = fact("claude");
    conflict.cost = 9.0;
    assert!(a
        .observe(response("one"), Observed, vec![conflict])
        .is_err());
    assert_eq!(a, b);
    assert!(a
        .observe(response("three"), VerifiedRevision, vec![])
        .is_err());
    assert!(a
        .observe(response("three"), ExplicitZero, vec![fact("claude")])
        .is_err());
    assert!(a
        .observe(response("three"), VerifiedSnapshot, vec![fact("claude")])
        .is_err());
}

#[test]
fn source_evidence_codex_replay_turn_trace_and_dots_exclusion() {
    let turn = VerifiedSessionTurn {
        session: "session".into(),
        turn: "turn-1".into(),
    };
    let mut codex = envelope(Codex, Complete);
    let f = fact("codex");
    assert_eq!((f.output, f.tokens), (7, 25));
    codex
        .observe(turn.clone(), Observed, vec![f.clone()])
        .unwrap();
    let mut replay =
        SourceEvidenceEnvelope::new(SourceRealm::host(), Codex, source("rotated"), Complete);
    replay
        .observe(turn.clone(), VerifiedRevision, vec![f.clone()])
        .unwrap();
    assert_eq!(only(&codex).identity, only(&replay).identity);
    assert!(can_supersede_prior_facts(&replay, only(&replay)));
    let trace = VerifiedTrace {
        trace_id: "turn-1".into(),
    };
    let traced = replay.observe(trace, Observed, vec![f.clone()]).unwrap();
    assert_ne!(only(&codex).identity, traced.identity);
    assert!(codex
        .observe(response("msg"), Observed, vec![f.clone()])
        .is_err());
    assert_eq!(CodexDots.policy(), None);
    assert!(envelope(CodexDots, Complete)
        .observe(turn, Observed, vec![f])
        .is_err());
}

fn reasonix() -> FactEvidence {
    let mut m = message("reasonix");
    m.session_id = "reasonix-stats:/private/stats.jsonl".into();
    m.workspace_key = Some("/private".into());
    m.dedup_key = Some("/private:42:500".into());
    m.message_count = i32::MAX;
    FactEvidence::reasonix(&m, 9_999_999_999).unwrap()
}

#[test]
fn source_evidence_reasonix_file_generation_path_reuse_and_requests() {
    let row = reasonix();
    assert_eq!(row.session, None);
    assert_eq!(row.project, None);
    assert_eq!(row.messages, 0);
    assert_eq!(row.requests, Some(9_999_999_999));
    assert_eq!(row.output, 7);
    let snapshot = |lineage| {
        let mut e = SourceEvidenceEnvelope::new(SourceRealm::host(), Reasonix, lineage, Complete);
        e.observe(FileGeneration, VerifiedSnapshot, vec![row.clone()])
            .unwrap();
        e
    };
    let original = snapshot(source("first"));
    let replacement =
        snapshot(SourceLineage::new("/private/path", "first", Some(vec![9]), 2).unwrap());
    let reused = snapshot(source("second"));
    assert_eq!(only(&original).identity, only(&replacement).identity);
    assert_ne!(only(&original).identity, only(&reused).identity);
    assert!(!can_supersede_prior_facts(&reused, only(&original)));
    assert!(!serde_json::to_string(&original)
        .unwrap()
        .contains("private"));
    let mut bad = row.clone();
    bad.session = Some("synthetic".into());
    assert!(bad.validate().is_err());
    bad = row;
    bad.messages = 1;
    assert!(bad.validate().is_err());
    assert!(FactEvidence::reasonix(&message("reasonix"), 1).is_err());
    assert!(FactEvidence::from_message(&message("reasonix")).is_err());
    let mut leaked = message("claude");
    leaked.session_id = "Reasonix-stats:/private".into();
    assert!(FactEvidence::from_message(&leaked).is_err());
}

#[test]
fn source_evidence_reasonix_accepts_only_structural_daily_recovery_markers() {
    let mut original = message("reasonix");
    original.session_id = "reasonix-stats:/private/stats.jsonl".into();
    original.workspace_key = Some("/private".into());
    let mut recovered = Vec::new();
    tm_core::recovery::merge(&mut recovered, vec![], vec![original], |_| true);
    assert_eq!(recovered.len(), 1);
    let mut daily = recovered.pop().unwrap();
    assert!(tm_core::recovery::is_daily(&daily));
    assert!(FactEvidence::from_message(&daily).is_err());
    let row = FactEvidence::reasonix(&daily, 1).unwrap();
    assert_eq!((row.requests, row.messages), (Some(1), 0));
    assert!(row.session.is_none() && row.project.is_none());
    assert!(envelope(Reasonix, Complete)
        .observe(FileGeneration, VerifiedSnapshot, vec![row.clone()])
        .is_err());
    let mut e = envelope(Recovery, Complete);
    let unit = e.observe(floor(), Observed, vec![row]).unwrap();
    assert_eq!(unit.disposition, UnitDisposition::Held);
    daily.dedup_key = Some("local-recovery:daily:different".into());
    assert!(FactEvidence::reasonix(&daily, 1).is_err());
    daily.dedup_key = None;
    assert!(FactEvidence::reasonix(&daily, 1).is_err());
}

#[test]
fn source_evidence_cumulative_balance_requires_checkpoint_and_dated_allocations() {
    for (lane, client) in [(Zed, "zed"), (Droid, "droid")] {
        let first = fact(client);
        let mut next = first.clone();
        next.day = first.day.unwrap().succ_opt();
        let mut e = envelope(lane, Complete);
        let mut proof = balance(&first);
        assert!(e
            .observe(proof.clone(), Observed, vec![first.clone(), next.clone()])
            .is_err());
        assert!(e
            .observe(proof.clone(), Observed, vec![next.clone()])
            .is_err());
        let Balance {
            ref mut checkpoint, ..
        } = proof
        else {
            unreachable!()
        };
        checkpoint.allocations.push(AllocationSlice {
            day: next.day.unwrap(),
            checkpoint_id: "second".into(),
        });
        checkpoint.payload.clear();
        let rows = vec![first.clone(), next];
        assert!(e.observe(proof.clone(), Observed, rows.clone()).is_err());
        let Balance {
            ref mut checkpoint, ..
        } = proof
        else {
            unreachable!()
        };
        checkpoint.payload.push(3);
        let unit = e.observe(proof.clone(), Observed, rows).unwrap();
        assert_eq!(unit.proof, proof);
        assert_eq!(unit.facts.len(), 2);
        assert_eq!(
            unit.identity,
            UnitIdentity::from_proof(
                &SourceRealm::host(),
                &source("first"),
                lane,
                &balance(&first)
            )
            .unwrap()
        );
        assert!(!can_supersede_prior_facts(&e, only(&e)));
    }
}

fn ids(values: &[&str]) -> BTreeSet<String> {
    values.iter().map(|s| s.to_string()).collect()
}

#[test]
fn source_evidence_cursor_owner_generation_and_unique_legacy_link() {
    let proof = |legacy_link| CursorEvent {
        event_id: "event".into(),
        legacy_link,
    };
    let scoped = |generation| {
        SourceEvidenceEnvelope::new(
            SourceRealm::host().account("owner", generation).unwrap(),
            Cursor,
            source("first"),
            Complete,
        )
    };
    let mut e = scoped("one");
    let row = fact("cursor");
    assert!(envelope(Cursor, Complete)
        .observe(proof(None), Observed, vec![row.clone()])
        .is_err());
    for link in [
        None,
        Some(ids(&[])),
        Some(ids(&["other"])),
        Some(ids(&["session", "other"])),
    ] {
        assert!(e
            .observe(proof(link), VerifiedRevision, vec![row.clone()])
            .is_err());
    }
    e.observe(
        proof(Some(ids(&["session"]))),
        VerifiedRevision,
        vec![row.clone()],
    )
    .unwrap();
    assert!(can_supersede_prior_facts(&e, only(&e)));
    let mut legacy = scoped("one");
    let mut legacy_row = row.clone();
    legacy_row.session = Some("synthetic".into());
    legacy
        .observe(proof(None), Observed, vec![legacy_row])
        .unwrap();
    assert_eq!(only(&legacy).identity, only(&e).identity);
    let mut other = scoped("two");
    other.observe(proof(None), Observed, vec![row]).unwrap();
    assert_ne!(only(&other).identity, only(&e).identity);
}

#[test]
fn source_evidence_antigravity_native_revision_requires_matching_prior_session() {
    let mut prior = envelope(Antigravity, Complete);
    prior
        .observe(
            AntigravityResponse {
                response_id: "a".into(),
                replacement_chain: vec![],
            },
            Observed,
            vec![fact("antigravity")],
        )
        .unwrap();
    assert!(prior.antigravity_revision_proof("unseen").is_err());
    let proof = prior.antigravity_revision_proof("a").unwrap();
    let mut revised = fact("antigravity");
    revised.cost = 0.1;
    let mut e = envelope(Antigravity, Complete);
    let mut moved = revised.clone();
    moved.session = Some("fork".into());
    assert!(e
        .observe(proof.clone(), VerifiedRevision, vec![moved.clone()])
        .is_err());
    assert!(e
        .observe(
            proof.clone(),
            VerifiedRevision,
            vec![revised.clone(), moved]
        )
        .is_err());
    let mut other = SourceEvidenceEnvelope::new(
        SourceRealm::wsl("Ubuntu", "/home/user").unwrap(),
        Antigravity,
        source("first"),
        Complete,
    );
    assert!(other
        .observe(proof.clone(), VerifiedRevision, vec![revised.clone()])
        .is_err());
    let mut append = envelope(
        Antigravity,
        VerifiedAppend {
            previous_boundary: 123,
        },
    );
    append
        .observe(proof.clone(), VerifiedRevision, vec![revised.clone()])
        .unwrap();
    assert!(!can_supersede_prior_facts(&append, only(&append)));
    assert!(append.antigravity_revision_proof("a").is_err());
    e.observe(proof, VerifiedRevision, vec![revised]).unwrap();
    assert_eq!(only(&prior).identity, only(&e).identity);
    assert!(can_supersede_prior_facts(&e, only(&e)));
    assert_eq!(e.antigravity_revision_proof("a").unwrap(), only(&e).proof);
}

#[test]
fn source_evidence_antigravity_prior_must_establish_one_session() {
    let native = AntigravityResponse {
        response_id: "a".into(),
        replacement_chain: vec![],
    };
    let row = fact("antigravity");
    let mut missing = row.clone();
    missing.session = None;
    let mut other = row.clone();
    other.session = Some("other".into());
    for (state, rows) in [
        (
            Partial {
                reason: "truncated".into(),
            },
            vec![row.clone()],
        ),
        (Complete, vec![missing]),
        (Complete, vec![row, other]),
    ] {
        let mut prior = envelope(Antigravity, state);
        prior.observe(native.clone(), Observed, rows).unwrap();
        assert!(prior.antigravity_revision_proof("a").is_err());
    }
    let mut zero = envelope(Antigravity, Complete);
    zero.observe(native, ExplicitZero, vec![]).unwrap();
    assert!(zero.antigravity_revision_proof("a").is_err());
}

#[test]
fn source_evidence_antigravity_every_live_successor_must_contain_all_parent_responses() {
    let live = |session: &str, responses: &[&str]| LiveConversation {
        session: session.into(),
        responses: ids(responses),
    };
    let proof = |replacement_chain| AntigravityResponse {
        response_id: "a".into(),
        replacement_chain,
    };
    let parent = live("parent", &["a", "b"]);
    let fork = live("fork", &["a", "b", "c"]);
    let successor = live("session", &["a", "b", "c", "d"]);
    let mut e = envelope(Antigravity, Complete);
    for invalid in [
        vec![],
        vec![parent.clone()],
        vec![parent.clone(), live("session", &[])],
        vec![parent.clone(), live("session", &["a"])],
        vec![parent.clone(), fork.clone(), live("session", &["a", "b"])],
        vec![parent.clone(), parent.clone(), successor.clone()],
        vec![parent.clone(), fork.clone()],
    ] {
        assert!(e
            .observe(proof(invalid), VerifiedRevision, vec![fact("antigravity")])
            .is_err());
    }
    e.observe(
        proof(vec![parent, fork, successor]),
        VerifiedRevision,
        vec![fact("antigravity")],
    )
    .unwrap();
    assert!(can_supersede_prior_facts(&e, only(&e)));
    let mut native = envelope(Antigravity, Complete);
    native
        .observe(proof(vec![]), Observed, vec![fact("antigravity")])
        .unwrap();
    assert_eq!(only(&native).identity, only(&e).identity);
}

#[test]
fn source_evidence_pi_omp_split_generation_and_fork_coverage() {
    use PiGeneration::*;
    let proof = |generation, covered_by| PiEvent {
        generation,
        response_id: "resp".into(),
        covered_by,
    };
    let link = Some(ResolvedOmpFork {
        fork: "session".into(),
        parent: "parent".into(),
    });
    let mut legacy = envelope(Pi, Complete);
    legacy
        .observe(proof(PreSplit, link.clone()), Observed, vec![fact("pi")])
        .unwrap();
    assert_eq!(only(&legacy).disposition, UnitDisposition::Covered);
    assert!(!can_supersede_prior_facts(&legacy, only(&legacy)));
    let mut partial = envelope(
        Pi,
        Partial {
            reason: "watch".into(),
        },
    );
    assert!(partial
        .observe(proof(PreSplit, link.clone()), Observed, vec![fact("pi")])
        .is_err());
    let mut pi = envelope(Pi, Complete);
    assert!(pi
        .observe(proof(Native, link), Observed, vec![fact("pi")])
        .is_err());
    let mut omp = envelope(Omp, Complete);
    pi.observe(proof(Native, None), Observed, vec![fact("pi")])
        .unwrap();
    omp.observe(proof(Native, None), Observed, vec![fact("omp")])
        .unwrap();
    assert_ne!(only(&legacy).identity, only(&pi).identity);
    assert_ne!(only(&pi).identity, only(&omp).identity);
    let mut copy = fact("omp");
    assert_eq!(copy.output, 5);
    copy.session = Some("fork".into());
    let mut fork = envelope(Omp, Complete);
    fork.observe(proof(Native, None), Observed, vec![copy])
        .unwrap();
    assert_eq!(only(&fork).identity, only(&omp).identity);
}

#[test]
fn source_evidence_qoder_replaces_whole_verified_model_distribution() {
    let proof = QoderSession {
        session: "session".into(),
    };
    let mut a = fact("qoder");
    let mut b = a.clone();
    b.model = "second".into();
    let mut old = envelope(Qoder, Complete);
    old.observe(proof.clone(), Observed, vec![a.clone(), b])
        .unwrap();
    assert_eq!(only(&old).facts.len(), 2);
    assert!(!can_supersede_prior_facts(&old, only(&old)));
    let mut new = envelope(Qoder, Complete);
    a.model = "redistributed".into();
    a.input += 25;
    a.tokens += 25;
    new.observe(proof, VerifiedSnapshot, vec![a]).unwrap();
    assert_eq!(only(&new).facts.len(), 1);
    assert_eq!(only(&new).identity, only(&old).identity);
    assert!(can_supersede_prior_facts(&new, only(&new)));
}

#[test]
fn source_evidence_proma_guard_and_recovery_precedence() {
    for (session, expected) in [
        ("stem@abcdef123456", UnitDisposition::Held),
        ("stem@ABCDEF123456", UnitDisposition::Active),
        ("stem@bad@abcdef123456", UnitDisposition::Active),
        ("upstream", UnitDisposition::Active),
    ] {
        let mut row = fact("proma");
        row.session = Some(session.into());
        let mut e = envelope(Proma, Complete);
        e.observe(
            MessageUuid {
                session: session.into(),
                uuid: "msg-uuid".into(),
            },
            VerifiedRevision,
            vec![row],
        )
        .unwrap();
        assert_eq!(only(&e).disposition, expected);
        assert_eq!(
            can_supersede_prior_facts(&e, only(&e)),
            expected == UnitDisposition::Active
        );
    }
    let mut recovered = message("claude");
    recovered.session_id = "local-recovery:daily:bucket".into();
    recovered.dedup_key = Some(recovered.session_id.to_string());
    let row = FactEvidence::from_message(&recovered).unwrap();
    assert!(row.session.is_none());
    assert!(envelope(ClaudeCode, Complete)
        .observe(response("msg"), Observed, vec![row.clone()])
        .is_err());
    let mut e = envelope(Recovery, Complete);
    e.observe(floor(), Observed, vec![row]).unwrap();
    assert_eq!(only(&e).policy, RetentionPolicy::LegacyEvidence);
    assert_eq!(only(&e).disposition, UnitDisposition::Held);
    assert!(!can_supersede_prior_facts(&e, only(&e)));
}

#[test]
fn source_evidence_recovered_gemini_floor_keeps_thoughts() {
    let file = tempfile::Builder::new()
        .prefix("session-")
        .suffix(".json")
        .tempfile()
        .unwrap();
    std::fs::write(
        file.path(),
        r#"{"stats":{"models":{"gemini-2.5-pro":{"tokens":{"prompt":0,"candidates":10,"thoughts":20}}}}}"#,
    )
    .unwrap();
    let parsed = tm_core::sessions::gemini::parse_gemini_file(file.path());
    let mut recovered = Vec::new();
    tm_core::recovery::merge(&mut recovered, vec![], parsed, |_| true);
    assert_eq!(recovered.len(), 1);
    let m = &recovered[0];
    assert!(tm_core::recovery::is_daily(m));
    assert_eq!((m.tokens.output, m.tokens.reasoning), (10, 20));
    let mut e = envelope(Recovery, Complete);
    let unit = e
        .observe(
            floor(),
            Observed,
            vec![FactEvidence::from_message(m).unwrap()],
        )
        .unwrap();
    assert_eq!(unit.disposition, UnitDisposition::Held);
    let f = &unit.facts[0];
    assert_eq!((f.output, f.reasoning, f.tokens), (30, 20, 30));
}

#[test]
fn source_evidence_recovered_requests_follow_history_reasoning_contract() {
    for client in [
        "gemini",
        "reasonix",
        "antigravity",
        "antigravity-cli",
        "antigravity-extension",
        "codex",
        "droid",
        "dsh",
        "grok",
        "zcode",
        "opencode",
        "muse",
        "codebuddy",
        "workbuddy",
        "cherrystudio",
        "hermes",
        "jcode",
        "junie",
        "qoder",
        "qodercn",
        "mistral",
        "vibe",
        "raven",
        " Gemini ",
    ] {
        let mut request = message(client);
        request.dedup_key = Some("request".into());
        if client == "reasonix" {
            request.session_id = "".into();
        }
        let mut recovered = Vec::new();
        tm_core::recovery::merge(&mut recovered, vec![request], vec![], |_| true);
        assert_eq!(recovered.len(), 1, "{client}");
        let m = &recovered[0];
        let f = if client == "reasonix" {
            FactEvidence::reasonix(m, 1)
        } else {
            FactEvidence::from_message(m)
        }
        .unwrap();
        assert_eq!((f.output, f.reasoning, f.tokens), (7, 2, 25), "{client}");
    }
    for client in ["pi", "omp", "fx", "goose", "unknown"] {
        let f = fact(client);
        assert_eq!((f.output, f.reasoning, f.tokens), (5, 2, 23), "{client}");
    }
    let mut overflow = message("gemini");
    overflow.tokens.output = i64::MAX;
    assert!(FactEvidence::from_message(&overflow).is_err());
}

#[test]
fn source_evidence_message_only_cost_only_unknown_and_unpriced_survive() {
    let mut e = envelope(ClaudeCode, Complete);
    for (id, messages, cost) in [("message", 1, 0.0), ("cost", 0, 1.25)] {
        let mut m = message("claude");
        m.tokens = TokenBreakdown::default();
        m.message_count = messages;
        m.cost = cost;
        let row = FactEvidence::from_message(&m).unwrap();
        let unit = e
            .observe(response(id), VerifiedRevision, vec![row])
            .unwrap();
        let f = &unit.facts[0];
        assert_eq!(
            (f.tokens, f.messages, f.cost),
            (0, i64::from(messages), cost)
        );
        assert_eq!(unit.disposition, UnitDisposition::Active);
    }
    let mut f = fact("claude");
    f.unknown = 7;
    f.tokens += 7;
    f.unpriced = f.tokens;
    f.validate().unwrap();
}

#[test]
fn source_evidence_reasoning_is_a_subset_of_inclusive_output() {
    let mut m = message("pi");
    m.tokens = TokenBreakdown {
        output: 5,
        reasoning: 5,
        ..Default::default()
    };
    let mut row = FactEvidence::from_message(&m).unwrap();
    assert_eq!((row.output, row.reasoning, row.tokens), (5, 5, 5));
    row.reasoning = 6;
    assert!(row.validate().is_err());
    m.tokens.reasoning = 6;
    assert!(FactEvidence::from_message(&m).is_err());
}

#[test]
fn source_evidence_invalid_arithmetic_never_reaches_an_envelope() {
    let invalid: &[fn(&mut FactEvidence)] = &[
        |f| f.tokens += 1,
        |f| f.input = -1,
        |f| f.output = -1,
        |f| f.cache_read = -1,
        |f| f.cache_write = -1,
        |f| f.unknown = -1,
        |f| f.reasoning = -1,
        |f| f.requests = Some(-1),
        |f| f.messages = -1,
        |f| f.duration_ms = Some(-1),
        |f| f.unpriced = -1,
        |f| f.unpriced = f.tokens + 1,
        |f| f.cost = -0.01,
        |f| f.cost = f64::NAN,
        |f| f.cost = f64::INFINITY,
        |f| f.base_cost = Some(f64::NEG_INFINITY),
        |f| f.base_cost = Some(-1.0),
        |f| {
            f.tokens = i64::MAX;
            f.input = i64::MAX;
        },
    ];
    let mut e = envelope(ClaudeCode, Complete);
    for mutate in invalid {
        let mut f = fact("claude");
        mutate(&mut f);
        assert!(e
            .observe(response("msg"), VerifiedRevision, vec![f])
            .is_err());
    }
    assert_eq!(e.units().len(), 0);
    let mut m = message("codex");
    m.tokens.output = i64::MAX;
    assert!(FactEvidence::from_message(&m).is_err());
    m.tokens.output = -1;
    assert!(FactEvidence::from_message(&m).is_err());
    m.tokens.output = 5;
    m.tokens.input = i64::MAX;
    assert!(FactEvidence::from_message(&m).is_err());
}

#[test]
fn source_evidence_zero_payload_is_not_an_explicit_tombstone() {
    let mut empty = message("claude");
    empty.tokens = TokenBreakdown::default();
    empty.cost = 0.0;
    empty.message_count = 0;
    let mut e = envelope(ClaudeCode, Complete);
    let row = FactEvidence::from_message(&empty).unwrap();
    assert!(e
        .observe(response("msg"), VerifiedRevision, vec![row])
        .is_err());
    e.observe(response("msg"), ExplicitZero, vec![]).unwrap();
    assert!(can_supersede_prior_facts(&e, only(&e)));
}

#[test]
fn source_evidence_rejects_generated_aggregate_and_path_keys() {
    let mut e = envelope(ClaudeDesktop, Complete);
    for key in [
        "claude-desktop-total:session:model",
        "claude:tool_result:session:file",
    ] {
        assert!(e
            .observe(response(key), Observed, vec![fact("claude")])
            .is_err());
    }
    let message_only = ResponseRequest {
        message_id: "message".into(),
        request_id: None,
    };
    e.observe(message_only, Observed, vec![fact("claude")])
        .unwrap();
    let synthetic_floor = RecoveryFloor {
        ledger_id: "local-recovery:daily:claude:2026-01-01:model".into(),
    };
    assert!(envelope(Recovery, Complete)
        .observe(synthetic_floor, Observed, vec![fact("claude")])
        .is_err());
}
