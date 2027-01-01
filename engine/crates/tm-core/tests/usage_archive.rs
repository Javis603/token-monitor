//! The write contract, and the golden accounting corpus replayed against it.
//!
//! S1 to S8 use the scans and expected totals of
//! `tests/shared/archiveInvariantsCorpus.test.js`. As there, a unit is one
//! session, and Reasonix rows have neither session nor message counts.

use std::path::{Path, PathBuf};
use tm_core::archive::{
    recover, Archive, ArchiveError, Buckets, Dimension, LegacyFloor, Outcome, Projection,
    SourceRead, Summary, UnitWrite, UsageRecord, WriteMode,
};
use tm_core::{BucketTimezone, TokenBreakdown};

const TODAY: &str = "2026-03-31";

#[derive(Clone)]
struct Row {
    client: &'static str,
    unit: &'static str,
    session: &'static str,
    model: &'static str,
    day: &'static str,
    tokens: TokenBreakdown,
    cost: f64,
    messages: i64,
    unpriced: i64,
}

fn row(unit: &'static str, input: i64, cost: f64) -> Row {
    Row {
        client: "claude",
        unit,
        session: unit,
        model: "sonnet",
        day: TODAY,
        tokens: TokenBreakdown {
            input,
            ..TokenBreakdown::default()
        },
        cost,
        messages: 1,
        unpriced: 0,
    }
}

impl Row {
    fn on(mut self, day: &'static str) -> Self {
        self.day = day;
        self
    }
    fn of(mut self, client: &'static str) -> Self {
        self.client = client;
        self
    }
    fn model(mut self, model: &'static str) -> Self {
        self.model = model;
        self
    }
    fn unpriced(mut self) -> Self {
        self.unpriced = self.tokens.total();
        self
    }
    fn record(&self) -> UsageRecord {
        // Every token costs the same here.
        let by_token = Buckets {
            input: self.tokens.input as f64,
            output: self.tokens.output as f64,
            cache_read: self.tokens.cache_read as f64,
            cache_write: self.tokens.cache_write as f64,
            reasoning: self.tokens.reasoning as f64,
        };
        UsageRecord {
            at_ms: noon(self.day),
            model: self.model.into(),
            provider: "test".into(),
            session: self.session.into(),
            project: if self.session.is_empty() { "" } else { "app" }.into(),
            tokens: self.tokens.clone(),
            messages: self.messages,
            cost: Buckets::divide(self.cost, by_token),
            unpriced: if self.unpriced > 0 {
                Buckets::of(&self.tokens)
            } else {
                Buckets::default()
            },
        }
    }
}

fn noon(day: &str) -> i64 {
    let day: chrono::NaiveDate = day.parse().unwrap();
    day.and_hms_opt(12, 0, 0)
        .unwrap()
        .and_utc()
        .timestamp_millis()
}

fn zone(name: &str) -> BucketTimezone {
    BucketTimezone::from_pinned_name(Some(name))
}

struct Fixture {
    dir: tempfile::TempDir,
    archive: Archive,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let archive = Archive::open(&dir.path().join("usage.sqlite")).unwrap();
        Self { dir, archive }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn restart(&mut self) {
        self.archive = Archive::open(&self.path("usage.sqlite")).unwrap();
    }

    fn scan(&mut self, rows: &[Row]) -> Summary {
        self.scan_as(WriteMode::Replace, rows)
    }

    fn scan_as(&mut self, mode: WriteMode, rows: &[Row]) -> Summary {
        let mut run = self.archive.begin(&zone("UTC")).unwrap();
        for row in rows {
            let unit = UnitWrite {
                key: row.unit,
                source: None,
                mode,
                records: &[row.record()],
            };
            assert_ne!(run.write(row.client, unit).unwrap(), Outcome::Rejected);
        }
        run.commit().unwrap()
    }

    fn range(&self, since: &str, until: &str) -> Projection {
        self.archive.project(Some(since), Some(until)).unwrap()
    }

    fn all(&self) -> Projection {
        self.archive.project(None, None).unwrap()
    }

    /// The corpus checks each period's total, cost, sessions and project.
    fn check(&self, projection: &Projection, total: i64, cost: f64, sessions: &[(&str, i64)]) {
        assert_eq!(projection.total().tokens, total);
        usd(projection.total().cost, cost);
        let found = projection.group_by(&[Dimension::Client, Dimension::Session]);
        let found: Vec<(String, i64)> = found
            .iter()
            .map(|group| {
                let (client, session) = (group.client.as_ref(), group.session.as_ref());
                let key = format!("{}:{}", client.unwrap(), session.unwrap());
                (key, group.usage.tokens)
            })
            .collect();
        let expected: Vec<(String, i64)> = sessions
            .iter()
            .map(|(key, tokens)| (key.to_string(), *tokens))
            .collect();
        assert_eq!(found, expected);
    }

    fn check_days(&self, expected: &[(&str, i64)]) {
        let expected: Vec<(String, i64)> = expected
            .iter()
            .map(|(day, tokens)| (day.to_string(), *tokens))
            .collect();
        assert_eq!(days(&self.all()), expected);
        assert_eq!(self.archive.verify().unwrap(), Vec::<String>::new());
    }
}

fn days(projection: &Projection) -> Vec<(String, i64)> {
    let days = projection.group_by(&[Dimension::Day]);
    days.into_iter()
        .map(|group| (group.day.unwrap(), group.usage.tokens))
        .collect()
}

fn usd(actual: f64, expected: f64) {
    assert!(
        (actual - expected).abs() <= 0.0000005,
        "expected ${expected}, got ${actual}"
    );
}

#[test]
fn s1_pruned_sources_survive_restart_in_every_window() {
    let mut fixture = Fixture::new();
    fixture.scan(&[
        row("old", 70, 0.7).on("2026-02-08"),
        row("earlier", 20, 0.2).on("2026-03-12"),
        row("latest", 10, 0.1),
    ]);
    fixture.restart();
    fixture.scan(&[]);
    let (earlier, latest) = (("claude:earlier", 20), ("claude:latest", 10));
    let today = fixture.range(TODAY, TODAY);
    fixture.check(&today, 10, 0.1, &[latest]);
    let month = fixture.range("2026-03-01", TODAY);
    fixture.check(&month, 30, 0.3, &[earlier, latest]);
    let all = fixture.all();
    fixture.check(&all, 100, 1.0, &[earlier, latest, ("claude:old", 70)]);
    fixture.check_days(&[("2026-02-08", 70), ("2026-03-12", 20), (TODAY, 10)]);
    assert_eq!(all.group_by(&[Dimension::Project])[0].usage.tokens, 100);
    assert_eq!(fixture.range("2026-06-01", "2026-06-30").total().tokens, 0);
}

#[test]
fn s2_a_lower_observation_and_then_an_explicit_zero_replace_only_their_unit() {
    let mut fixture = Fixture::new();
    let peer = ("claude:peer", 40);
    fixture.scan(&[row("edited", 100, 1.0), row("peer", 40, 0.4)]);
    fixture.scan(&[row("edited", 15, 0.15)]);
    fixture.restart();
    fixture.scan(&[]);
    fixture.check(&fixture.all(), 55, 0.55, &[("claude:edited", 15), peer]);

    let mut run = fixture.archive.begin(&zone("UTC")).unwrap();
    let zero = UnitWrite {
        key: "edited",
        source: None,
        mode: WriteMode::Replace,
        records: &[],
    };
    assert_eq!(run.write("claude", zero).unwrap(), Outcome::Updated);
    run.commit().unwrap();
    fixture.restart();
    fixture.scan(&[]);
    fixture.check(&fixture.all(), 40, 0.4, &[peer]);
    fixture.check_days(&[(TODAY, 40)]);
}

#[test]
fn s3_message_only_activity_stays_beside_priced_and_unpriced_sessions() {
    let mut fixture = Fixture::new();
    let mut chat = row("chat", 0, 0.0).on("2026-03-30");
    chat.messages = 4;
    let mut paid = row("paid", 25, 0.25);
    paid.messages = 2;
    fixture.scan(&[
        chat,
        paid,
        row("unknown", 9, 0.0).model("unknown").unpriced(),
    ]);
    fixture.restart();
    fixture.scan(&[]);
    fixture.check_days(&[("2026-03-30", 0), (TODAY, 34)]);
    let total = fixture.all().total();
    assert_eq!((total.messages, total.unpriced_tokens), (7, 9));
    usd(total.cost, 0.25);
    assert_eq!(
        fixture.range("2026-03-30", "2026-03-30").total().messages,
        4
    );
}

#[test]
fn s4_a_disabled_client_is_frozen_and_resumes_without_double_counting() {
    let mut fixture = Fixture::new();
    let hermes = |tokens| row("shared", tokens, 0.0).of("hermes");
    fixture.scan(&[row("shared", 60, 0.6), hermes(10)]);
    fixture.scan(&[hermes(30)]);
    fixture.check(
        &fixture.all(),
        90,
        0.6,
        &[("claude:shared", 60), ("hermes:shared", 30)],
    );
    fixture.scan(&[row("shared", 90, 0.9), hermes(30)]);
    fixture.restart();
    fixture.scan(&[]);
    fixture.check(
        &fixture.all(),
        120,
        0.9,
        &[("claude:shared", 90), ("hermes:shared", 30)],
    );
    fixture.check_days(&[(TODAY, 120)]);
}

#[test]
fn s5_days_beyond_the_thirty_day_window_stay_addressable() {
    let mut fixture = Fixture::new();
    fixture.scan(&[
        row("expired", 7, 0.0).on("2026-02-28"),
        row("edge", 11, 0.0).on("2026-03-01"),
        row("recent", 13, 0.0).on("2026-03-30"),
    ]);
    fixture.restart();
    fixture.scan(&[row("fresh", 17, 0.0)]);
    assert_eq!(fixture.all().total().tokens, 48);
    assert_eq!(fixture.range("2026-03-01", TODAY).total().tokens, 41);
    assert_eq!(fixture.range("2026-03-02", TODAY).total().tokens, 30);
    let edge = fixture.range("2026-03-01", "2026-03-01");
    fixture.check(&edge, 11, 0.0, &[("claude:edge", 11)]);
    assert_eq!(fixture.range("2026-02-28", "2026-02-28").total().tokens, 7);
}

#[test]
fn s6_reasonix_stays_separate_without_an_invented_session_or_project() {
    let mut fixture = Fixture::new();
    let mut reasonix = row("stats", 50, 0.5).of("reasonix");
    reasonix.session = "";
    reasonix.messages = 0;
    fixture.scan(&[row("real", 50, 0.5), reasonix]);
    fixture.restart();
    fixture.scan(&[]);
    let all = fixture.all();
    fixture.check(&all, 100, 1.0, &[("claude:real", 50)]);
    let clients = all.group_by(&[Dimension::Client]);
    let clients: Vec<_> = clients
        .iter()
        .map(|group| (group.client.as_deref().unwrap(), group.usage.tokens))
        .collect();
    assert_eq!(clients, [("claude", 50), ("reasonix", 50)]);
    let projects = all.group_by(&[Dimension::Project]);
    assert_eq!(projects.len(), 1);
    assert_eq!(projects[0].usage.tokens, 50);
    usd(projects[0].usage.cost, 0.5);
}

#[test]
fn s7_components_unpriced_tokens_and_selective_repricing_survive_replay() {
    let mut fixture = Fixture::new();
    let mut paid = row("paid", 17, 0.1).of("hermes").model("priced");
    paid.tokens = TokenBreakdown {
        input: 17,
        output: 5,
        cache_read: 11,
        cache_write: 7,
        cache_write_1h: 0,
        reasoning: 3,
    };
    let unknown = row("unknown", 19, 0.0).of("hermes").model("unknown");
    fixture.scan(&[
        paid.clone(),
        unknown.unpriced(),
        row("deleted", 23, 0.2).of("hermes").model("other"),
    ]);
    fixture.restart();
    fixture.scan(&[]);
    let sessions = [
        ("hermes:deleted", 23),
        ("hermes:paid", 43),
        ("hermes:unknown", 19),
    ];
    fixture.check(&fixture.all(), 85, 0.3, &sessions);

    // A scan that cannot price the same usage does not know its price.
    let mut unavailable = paid.clone().unpriced();
    unavailable.cost = 0.0;
    assert_eq!(fixture.scan(&[unavailable])["hermes"].kept, 1);
    usd(fixture.all().total().cost, 0.3);

    // A price of zero is a price. Only the observed unit takes it.
    paid.cost = 0.0;
    assert_eq!(fixture.scan(&[paid])["hermes"].repriced, 1);
    fixture.restart();
    let all = fixture.all();
    fixture.check(&all, 85, 0.2, &sessions);
    let total = all.total();
    assert_eq!(
        (
            total.input,
            total.output,
            total.cache_read,
            total.cache_write,
            total.reasoning
        ),
        (59, 5, 11, 7, 3)
    );
    assert_eq!(total.unpriced_tokens, 19);
    let models = all.group_by(&[Dimension::Model]);
    assert_eq!(models[2].model.as_deref(), Some("unknown"));
    assert_eq!(models[2].usage.unpriced_tokens, 19);
    fixture.check_days(&[(TODAY, 85)]);
}

#[test]
fn s8_usage_moved_while_its_client_was_disabled_moves_once() {
    let mut fixture = Fixture::new();
    let moved = row("moved", 120, 1.2).on("2026-03-30");
    let peer = row("peer", 10, 0.1).of("hermes");
    fixture.scan(&[moved.clone(), peer.clone()]);
    fixture.check_days(&[("2026-03-30", 120), (TODAY, 10)]);
    fixture.scan(std::slice::from_ref(&peer));
    fixture.scan(&[moved.on(TODAY), peer]);
    fixture.restart();
    fixture.scan(&[]);
    // The JavaScript History reports 250 here.
    fixture.check_days(&[(TODAY, 130)]);
    fixture.check(
        &fixture.all(),
        130,
        1.3,
        &[("claude:moved", 120), ("hermes:peer", 10)],
    );
}

#[test]
fn partial_evidence_adds_units_but_never_lowers_or_moves_one() {
    let mut fixture = Fixture::new();
    fixture.scan(&[row("known", 100, 1.0)]);
    let counts = fixture.scan_as(
        WriteMode::Grow,
        &[row("known", 5, 0.05), row("new", 7, 0.07)],
    );
    assert_eq!((counts["claude"].kept, counts["claude"].inserted), (1, 1));
    fixture.scan_as(WriteMode::Grow, &[row("known", 100, 1.0).on("2026-03-01")]);
    fixture.check_days(&[(TODAY, 107)]);
    fixture.scan_as(WriteMode::Grow, &[row("known", 130, 1.3)]);
    fixture.check_days(&[(TODAY, 137)]);
}

/// One unit written in one run per inner list, then the whole archive.
fn history(runs: &[&[(WriteMode, &[Row])]]) -> Projection {
    let mut fixture = Fixture::new();
    for writes in runs {
        let mut run = fixture.archive.begin(&zone("UTC")).unwrap();
        for (mode, rows) in *writes {
            let records: Vec<_> = rows.iter().map(Row::record).collect();
            let unit = UnitWrite {
                key: "unit",
                source: None,
                mode: *mode,
                records: &records,
            };
            assert_ne!(run.write("claude", unit).unwrap(), Outcome::Rejected);
        }
        run.commit().unwrap();
    }
    assert_eq!(fixture.archive.verify().unwrap(), Vec::<String>::new());
    fixture.all()
}

fn usage(input: i64, output: i64, cache_read: i64, messages: i64) -> Row {
    let mut row = row("unit", input, 0.0);
    row.tokens.output = output;
    row.tokens.cache_read = cache_read;
    row.messages = messages;
    row
}

#[test]
fn partial_evidence_grows_each_counter_without_touching_the_others() {
    use WriteMode::{Grow, Replace};
    let monday = || usage(100, 0, 0, 2).on("2026-03-30");
    let all = history(&[
        &[(Replace, &[monday(), usage(0, 10, 0, 0)])],
        &[(Grow, &[usage(130, 4, 0, 1)])],
    ]);
    // Only the 30 tokens beyond the known 100 are new, on the day they show.
    assert_eq!(days(&all), [("2026-03-30".into(), 100), (TODAY.into(), 40)]);
    let total = all.total();
    assert_eq!((total.input, total.output, total.messages), (130, 10, 2));
    // More messages count even when the tokens are fewer.
    let all = history(&[
        &[(Replace, &[usage(100, 0, 0, 1)])],
        &[(Grow, &[usage(40, 0, 0, 3)])],
    ]);
    assert_eq!((all.total().tokens, all.total().messages), (100, 3));
}

#[test]
fn a_prompt_counted_with_and_without_its_cache_is_not_added_twice() {
    let (bare, split) = (usage(5_010, 1, 0, 1), usage(10, 1, 5_000, 1));
    for (first, second) in [(&bare, &split), (&split, &bare)] {
        let all = history(&[
            &[(WriteMode::Replace, std::slice::from_ref(first))],
            &[(WriteMode::Grow, std::slice::from_ref(second))],
        ]);
        assert_eq!(all.total().tokens, 5_011);
    }
}

#[test]
fn a_prompt_that_grew_across_both_ways_of_counting_is_stable() {
    use WriteMode::{Grow, Replace};
    let total = |first: &Row, later: &[&Row]| {
        let first = [(Replace, std::slice::from_ref(first))];
        let later: Vec<_> = later
            .iter()
            .map(|row| [(Grow, std::slice::from_ref(*row))])
            .collect();
        let mut runs: Vec<&[(WriteMode, &[Row])]> = vec![&first];
        runs.extend(later.iter().map(|run| &run[..]));
        history(&runs).total().tokens
    };
    let (bare, split) = (usage(100, 0, 0, 1), usage(10, 0, 100, 1));
    assert_eq!(total(&bare, &[&split]), 110);
    assert_eq!(total(&bare, &[&split, &split, &split]), 110);
    assert_eq!(total(&bare, &[&split, &usage(10, 0, 130, 1)]), 140);
    // Not even after a reading that equals what is stored.
    let same = usage(100, 0, 10, 1);
    assert_eq!(total(&bare, &[&split, &same, &split]), 110);
    // The other way round: the cached prompt grows in a bare reading.
    let (bare, later) = (usage(150, 0, 0, 1), usage(10, 0, 140, 1));
    assert_eq!(total(&split, &[&bare, &later, &bare, &later]), 150);
    // Two readings that both name their cache still grow bucket by bucket.
    assert_eq!(total(&split, &[&usage(30, 0, 90, 1)]), 130);
    assert_eq!(total(&split, &[&usage(30, 0, 120, 1)]), 150);
}

#[test]
fn a_correction_ends_the_comparison_of_whole_prompts() {
    use WriteMode::{Grow, Replace};
    let total = |runs: &[&[(WriteMode, &[Row])]]| history(runs).total().tokens;
    let (bare, split): (&[Row], &[Row]) = (&[usage(100, 0, 0, 1)], &[usage(10, 0, 100, 1)]);
    let (same, later): (&[Row], &[Row]) = (&[usage(100, 0, 10, 1)], &[usage(90, 0, 30, 1)]);
    let first: &[(WriteMode, &[Row])] = &[(Replace, bare)];
    let second: &[(WriteMode, &[Row])] = &[(Grow, split)];
    // The correction equals what is stored, with its price and without one.
    let unpriced: &[Row] = &[usage(100, 0, 10, 1).unpriced()];
    for correction in [same, unpriced] {
        let settled = [first, second, &[(Replace, correction)], &[(Grow, later)]];
        assert_eq!(total(&settled), 130);
    }
    // Without a correction only the longer prompt counts.
    assert_eq!(total(&[first, second, &[(Grow, later)]]), 120);
    // A run that saw both ways of counting itself cannot tell them apart.
    let mixed = [(Replace, bare), (Grow, split), (Replace, same)];
    assert_eq!(total(&[&mixed, second]), 110);
}

#[test]
fn a_cache_write_keeps_the_price_of_its_duration() {
    use WriteMode::{Grow, Replace};
    let written = |hour: i64, cost| {
        let mut row = row("unit", 0, cost);
        (row.tokens.cache_write, row.tokens.cache_write_1h) = (100, hour);
        row
    };
    let cost = |runs: &[&[(WriteMode, &[Row])]]| {
        let total = history(runs).total();
        assert_eq!((total.tokens, total.cache_write_1h), (100, 100));
        total.cost
    };
    let (hour, short): (&[Row], &[Row]) = (&[written(100, 2.0)], &[written(0, 1.0)]);
    usd(cost(&[&[(Replace, hour)], &[(Grow, short)]]), 2.0);
    // The same when the shorter write is seen on another day.
    let moved: &[Row] = &[written(0, 1.0).on("2026-03-30")];
    usd(cost(&[&[(Replace, hour)], &[(Grow, moved)]]), 2.0);
    // Learning that it was an hour brings the price of an hour.
    usd(cost(&[&[(Replace, short)], &[(Grow, hour)]]), 2.0);
}

#[test]
fn a_returning_price_reaches_usage_that_stayed_on_its_own_day() {
    use WriteMode::{Grow, Replace};
    let monday = || row("unit", 100, 1.0).on("2026-03-30");
    let unpriced = || row("unit", 160, 0.0).unpriced();
    let costs = |all: &Projection| -> Vec<f64> {
        let days = all.group_by(&[Dimension::Day]);
        days.iter().map(|day| day.usage.cost).collect()
    };
    let (first, second) = (row("unit", 160, 1.6), row("unit", 160, 3.2));
    let first = [(Grow, std::slice::from_ref(&first))];
    let second = [(Grow, std::slice::from_ref(&second))];
    let all = history(&[
        &[(Replace, &[monday()])],
        &[(Grow, &[unpriced()])],
        &first,
        &first,
    ]);
    assert_eq!(days(&all), [("2026-03-30".into(), 100), (TODAY.into(), 60)]);
    assert_eq!(all.total().unpriced_tokens, 0);
    usd(all.total().cost, 1.6);
    usd(costs(&all)[0], 1.0);
    // A new price refreshes both days, and losing it again changes nothing.
    let all = history(&[
        &[(Replace, &[monday()])],
        &[(Grow, &[unpriced()])],
        &first,
        &second,
        &[(Grow, &[unpriced()])],
    ]);
    assert_eq!(all.total().unpriced_tokens, 0);
    usd(costs(&all)[0], 2.0);
    usd(costs(&all)[1], 1.2);
    // Another model's price says nothing about this one.
    let all = history(&[
        &[(Replace, &[monday()])],
        &[(Grow, &[row("unit", 100, 9.0).model("other")])],
    ]);
    usd(all.total().cost, 1.0);
}

#[test]
fn growth_is_charged_only_for_the_buckets_it_added() {
    let mut fixture = Fixture::new();
    fixture.scan(&[row("unit", 100, 1.0).on("2026-03-30")]);
    // The same input again with output that has no price.
    let mut fork = usage(100, 60, 0, 1).record();
    fork.cost = Buckets {
        input: 1.0,
        ..Buckets::default()
    };
    fork.unpriced.output = 60;
    let grow = |fixture: &mut Fixture, record: &UsageRecord| {
        let mut run = fixture.archive.begin(&zone("UTC")).unwrap();
        let unit = UnitWrite {
            key: "unit",
            source: None,
            mode: WriteMode::Grow,
            records: std::slice::from_ref(record),
        };
        let outcome = run.write("claude", unit).unwrap();
        run.commit().unwrap();
        let days = fixture.all().group_by(&[Dimension::Day]);
        let days: Vec<_> = days
            .iter()
            .map(|day| (day.usage.tokens, day.usage.unpriced_tokens, day.usage.cost))
            .collect();
        (outcome, days)
    };
    let (outcome, days) = grow(&mut fixture, &fork);
    assert_eq!(outcome, Outcome::Updated);
    assert_eq!(days, [(100, 0, 1.0), (60, 60, 0.0)]);
    assert_eq!(grow(&mut fixture, &fork).0, Outcome::Kept);

    // Output costs nine times as much, and only the day that has it pays.
    fork.cost.output = 9.0;
    fork.unpriced = Buckets::default();
    let (outcome, days) = grow(&mut fixture, &fork);
    assert_eq!(outcome, Outcome::Repriced);
    assert_eq!(days, [(100, 0, 1.0), (60, 0, 9.0)]);
    assert_eq!(grow(&mut fixture, &fork).0, Outcome::Kept);
    assert_eq!(fixture.archive.verify().unwrap(), Vec::<String>::new());
}

#[test]
fn a_source_settles_a_unit_whatever_was_seen_before_it_in_the_run() {
    use WriteMode::{Grow, Replace};
    for (partial, expected) in [(5, 10), (60, 60), (150, 150)] {
        let partial = (Grow, &[usage(partial, 0, 0, 1)][..]);
        let source = (Replace, &[usage(10, 0, 0, 1)][..]);
        for writes in [[partial, source], [source, partial]] {
            let all = history(&[&[(Replace, &[usage(100, 0, 0, 1)])], &writes]);
            assert_eq!(all.total().tokens, expected);
        }
    }
}

#[test]
fn growth_without_a_price_is_unpriced_beside_the_known_cost() {
    let priced = || row("unit", 100, 1.0);
    let grown = || row("unit", 160, 0.0).unpriced();
    for mode in [WriteMode::Grow, WriteMode::Replace] {
        let total = history(&[&[(WriteMode::Replace, &[priced()])], &[(mode, &[grown()])]]).total();
        assert_eq!((total.tokens, total.unpriced_tokens), (160, 60));
        usd(total.cost, 1.0);
        // The price comes back for all of it.
        let total = history(&[
            &[(WriteMode::Replace, &[priced()])],
            &[(mode, &[grown()])],
            &[(mode, &[row("unit", 160, 1.6)])],
        ])
        .total();
        assert_eq!(total.unpriced_tokens, 0);
        usd(total.cost, 1.6);
    }
    // A corrected day keeps the price too, but a lower count has none.
    let replaced = |row| {
        history(&[
            &[(WriteMode::Replace, &[priced()])],
            &[(WriteMode::Replace, &[row])],
        ])
    };
    let moved = replaced(row("unit", 100, 0.0).unpriced().on("2026-03-30"));
    assert_eq!(days(&moved), [("2026-03-30".into(), 100)]);
    usd(moved.total().cost, 1.0);
    let lowered = replaced(row("unit", 40, 0.0).unpriced()).total();
    assert_eq!((lowered.cost, lowered.unpriced_tokens), (0.0, 40));
}

#[test]
fn one_hour_cache_writes_are_projected_as_part_of_cache_writes() {
    let mut row = usage(1, 2, 0, 1);
    (row.tokens.cache_write, row.tokens.cache_write_1h) = (30, 20);
    let total = history(&[&[(WriteMode::Replace, &[row])]]).total();
    assert_eq!(
        (total.tokens, total.cache_write, total.cache_write_1h),
        (33, 30, 20)
    );
}

#[test]
fn a_key_seen_twice_in_one_run_is_one_unit_and_keeps_the_fuller_copy() {
    for order in [[100, 5], [5, 100]] {
        let mut fixture = Fixture::new();
        let mut copies = order.map(|tokens| row("msg:req", tokens, 0.0));
        copies[0].session = "original";
        copies[1].session = "fork";
        let [first, second] = copies;
        fixture.scan(&[first, second, row("unrelated", 3, 0.0)]);
        fixture.check_days(&[(TODAY, 103)]);
    }
}

#[test]
fn an_invalid_unit_is_rejected_alone() {
    let mut fixture = Fixture::new();
    let good = row("good", 10, 0.1);
    let broken: [fn(&mut UsageRecord); 7] = [
        |record| record.tokens.input = -1,
        |record| record.tokens.input = i64::MAX,
        |record| record.tokens.cache_write_1h = 1,
        |record| record.cost.input = f64::NAN,
        |record| record.cost.input = -1.0,
        |record| record.unpriced.input = 11,
        |record| record.at_ms = 0,
    ];
    let mut run = fixture.archive.begin(&zone("UTC")).unwrap();
    for (index, damage) in broken.iter().enumerate() {
        let mut record = good.record();
        damage(&mut record);
        let unit = UnitWrite {
            key: &format!("bad-{index}"),
            source: None,
            mode: WriteMode::Replace,
            records: &[record],
        };
        assert_eq!(run.write("claude", unit).unwrap(), Outcome::Rejected);
    }
    let unit = UnitWrite {
        key: "good",
        source: None,
        mode: WriteMode::Replace,
        records: &[good.record()],
    };
    assert_eq!(run.write("claude", unit).unwrap(), Outcome::Inserted);
    assert_eq!(run.commit().unwrap()["claude"].rejected, 7);
    fixture.check_days(&[(TODAY, 10)]);
}

#[test]
fn a_source_checkpoint_moves_only_on_a_complete_read_that_lost_nothing() {
    let mut fixture = Fixture::new();
    let mut read = |size, complete| {
        let mut run = fixture.archive.begin(&zone("UTC")).unwrap();
        let read = SourceRead {
            key: "log",
            size,
            modified_ms: size,
            complete,
        };
        let state = run.read_source("reasonix", read).unwrap();
        run.commit().unwrap();
        state.authoritative
    };
    assert!(!read(900, false), "a failed first read sets no checkpoint");
    assert!(read(100, true));
    assert!(!read(500, false));
    assert!(read(100, true), "the failed read did not move it to 500");
    assert!(!read(40, true), "records are missing");
    assert!(!read(60, true), "growing from 40 does not restore them");
    assert!(read(120, true));
}

#[test]
fn a_zone_change_dates_new_usage_without_moving_archived_days() {
    let mut fixture = Fixture::new();
    // 2026-03-31T20:00Z is already April 1 in Hong Kong.
    let at = |unit, input| {
        let mut record = row(unit, input, 0.0).record();
        record.at_ms = noon(TODAY) + 8 * 3_600_000;
        record
    };
    let mut scan = |zone_name: &str, units: &[(&'static str, i64)]| {
        let mut run = fixture.archive.begin(&zone(zone_name)).unwrap();
        let outcomes: Vec<_> = units
            .iter()
            .map(|(key, input)| {
                let unit = UnitWrite {
                    key,
                    source: None,
                    mode: WriteMode::Replace,
                    records: &[at(key, *input)],
                };
                run.write("claude", unit).unwrap()
            })
            .collect();
        run.commit().unwrap();
        outcomes
    };
    scan("UTC", &[("live", 10), ("deleted", 20)]);
    assert_eq!(
        scan("Asia/Hong_Kong", &[("live", 10), ("new", 5)]),
        [Outcome::Unchanged, Outcome::Inserted]
    );
    // Growth of an archived unit stays on its own calendar too.
    scan("Asia/Hong_Kong", &[("live", 12)]);
    fixture.check_days(&[(TODAY, 32), ("2026-04-01", 5)]);
}

#[test]
fn an_unchanged_scan_writes_nothing_and_an_uncommitted_one_leaves_nothing() {
    let mut fixture = Fixture::new();
    let rows = [row("a", 10, 0.1), row("b", 20, 0.2)];
    fixture.scan(&rows);
    let wal = fixture.path("usage.sqlite-wal");
    let before = std::fs::metadata(&wal).unwrap().len();
    assert_eq!(fixture.scan(&rows)["claude"].unchanged, 2);
    assert_eq!(std::fs::metadata(&wal).unwrap().len(), before);

    let mut run = fixture.archive.begin(&zone("UTC")).unwrap();
    for (key, input) in [("a", 1), ("c", 99)] {
        let unit = UnitWrite {
            key,
            source: None,
            mode: WriteMode::Replace,
            records: &[row(key, input, 0.0).record()],
        };
        run.write("claude", unit).unwrap();
    }
    drop(run);
    fixture.restart();
    fixture.check_days(&[(TODAY, 30)]);
}

#[test]
fn legacy_floors_fill_only_what_archived_units_do_not_cover() {
    let mut fixture = Fixture::new();
    let floor = |day: &str, model: &str, input, cost, unpriced_tokens| LegacyFloor {
        day: day.into(),
        client: "claude".into(),
        model: model.into(),
        input,
        output: 0,
        cache_read: 0,
        cache_write: 0,
        reasoning: 0,
        messages: 0,
        cost,
        unpriced_tokens,
    };
    let floors = [
        floor("2025-01-01", "sonnet", 500, 5.0, 0),
        floor(TODAY, "sonnet", 100, 1.0, 0),
        floor(TODAY, "gone", 30, 0.0, 30),
    ];
    fixture.archive.import_floors(&floors).unwrap();
    fixture.archive.import_floors(&floors).unwrap();
    assert_eq!(fixture.all().total().tokens, 630);

    fixture.scan(&[row("live", 40, 0.4)]);
    let all = fixture.all();
    fixture.check(&all, 630, 6.0, &[("claude:live", 40)]);
    assert_eq!(all.total().unpriced_tokens, 30);
    fixture.check_days(&[("2025-01-01", 500), (TODAY, 130)]);

    // More evidence than the floor replaces it. Other days keep theirs.
    fixture.scan(&[row("live", 160, 1.6)]);
    fixture.check_days(&[("2025-01-01", 500), (TODAY, 160)]);

    let bad = floor("2025-1-1", "sonnet", 1, 0.0, 0);
    assert!(fixture.archive.import_floors(&[bad]).is_err());
}

#[test]
fn each_legacy_model_keeps_its_own_cost_and_counts() {
    let floor = |model: &str, input, output, cost, messages, unpriced_tokens| LegacyFloor {
        day: TODAY.into(),
        client: "claude".into(),
        model: model.into(),
        input,
        output,
        cache_read: 0,
        cache_write: 0,
        reasoning: 0,
        messages,
        cost,
        unpriced_tokens,
    };
    let check = |fixture: &Fixture, expected: &[(&str, [i64; 4], f64)]| {
        let found = fixture.all().group_by(&[Dimension::Model]);
        assert_eq!(found.len(), expected.len(), "{found:?}");
        for (group, (model, counts, cost)) in found.iter().zip(expected) {
            let usage = &group.usage;
            let found = [
                usage.input,
                usage.output,
                usage.messages,
                usage.unpriced_tokens,
            ];
            assert_eq!((group.model.as_deref(), found), (Some(*model), *counts));
            usd(usage.cost, *cost);
        }
    };

    let mut fixture = Fixture::new();
    let floors = [
        floor("opus", 60, 40, 9.0, 9, 0),
        floor("sonnet", 100, 0, 1.0, 1, 20),
    ];
    fixture.archive.import_floors(&floors).unwrap();
    let opus = ("opus", [60, 40, 9, 0], 9.0);
    check(&fixture, &[opus, ("sonnet", [100, 0, 1, 20], 1.0)]);

    // Part of one model is archived, at a price of its own. The other model
    // does not notice, and the rest of this one keeps its buckets.
    fixture.scan(&[row("live", 60, 3.0).model("opus")]);
    check(&fixture, &[opus, ("sonnet", [100, 0, 1, 20], 1.0)]);

    // A new name for half of the day leaves half of each model missing, and
    // every part keeps the rate of its own model.
    let mut fixture = Fixture::new();
    fixture.archive.import_floors(&floors).unwrap();
    fixture.scan(&[row("live", 100, 5.0).model("renamed")]);
    check(
        &fixture,
        &[
            ("opus", [30, 20, 9, 0], 4.5),
            ("renamed", [100, 0, 1, 0], 5.0),
            ("sonnet", [50, 0, 0, 10], 0.5),
        ],
    );
}

#[test]
fn legacy_messages_are_kept_apart_from_tokens() {
    let floor = |model: &str, input, messages| LegacyFloor {
        day: TODAY.into(),
        client: "claude".into(),
        model: model.into(),
        input,
        output: 0,
        cache_read: 0,
        cache_write: 0,
        reasoning: 0,
        messages,
        cost: 0.0,
        unpriced_tokens: 0,
    };
    let mut fixture = Fixture::new();
    let floors = [floor("sonnet", 100, 8), floor("quiet", 0, 3)];
    fixture.archive.import_floors(&floors).unwrap();
    assert_eq!(fixture.all().total().messages, 11);
    // The tokens are covered, but seven messages of this model are not.
    fixture.scan(&[row("live", 100, 1.0)]);
    let total = fixture.all().total();
    assert_eq!((total.tokens, total.messages), (100, 11));
    usd(total.cost, 1.0);

    let codex = LegacyFloor {
        client: "codex".into(),
        ..floor("gpt", 1, 0)
    };
    assert!(fixture.archive.import_floors(&[codex]).is_err());
}

#[test]
fn floors_with_equal_tokens_settle_the_same_way_in_any_order() {
    let floor = |input, output, cost, unpriced_tokens, messages| LegacyFloor {
        day: TODAY.into(),
        client: "claude".into(),
        model: "sonnet".into(),
        input,
        output,
        cache_read: 0,
        cache_write: 0,
        reasoning: 0,
        messages,
        cost,
        unpriced_tokens,
    };
    let unpriced = floor(60, 40, 0.0, 100, 9);
    let priced = floor(50, 50, 2.0, 0, 4);
    for order in [[&unpriced, &priced], [&priced, &unpriced]] {
        let mut fixture = Fixture::new();
        for floor in order {
            let floor = std::slice::from_ref(floor);
            fixture.archive.import_floors(floor).unwrap();
        }
        let total = fixture.all().total();
        assert_eq!((total.input, total.output), (50, 50));
        assert_eq!((total.unpriced_tokens, total.messages), (0, 9));
        usd(total.cost, 2.0);
    }
}

#[test]
fn backup_restores_a_damaged_or_missing_archive() {
    let mut fixture = Fixture::new();
    fixture.scan(&[row("a", 10, 0.1)]);
    let (live, backup) = (fixture.path("usage.sqlite"), fixture.path("backup.sqlite"));
    fixture.archive.backup(&backup).unwrap();
    assert!(matches!(
        fixture.archive.backup(&backup),
        Err(ArchiveError::Exists(_))
    ));
    // Usage after the backup, so the restored file must ignore the live WAL.
    fixture.scan(&[row("b", 90, 0.9)]);
    let Fixture { dir, archive } = fixture;
    let wal = std::fs::read(dir.path().join("usage.sqlite-wal")).unwrap();
    drop(archive);

    let restored = |path: &Path| {
        let archive = Archive::open(path).unwrap();
        assert_eq!(archive.verify().unwrap(), Vec::<String>::new());
        archive.project(None, None).unwrap().total().tokens
    };
    std::fs::write(&live, b"not a database, but long enough to be read as one").unwrap();
    assert!(matches!(
        Archive::open(&live),
        Err(ArchiveError::NotAnArchive(_))
    ));
    let kept = recover(&live, &backup).unwrap().unwrap();
    let kept = std::fs::read(kept.join("usage.sqlite")).unwrap();
    assert!(kept.starts_with(b"not a database"));
    assert_eq!(restored(&live), 10);

    // Only a write-ahead log is left. Replaying it would bring back 100.
    std::fs::remove_file(&live).unwrap();
    std::fs::write(dir.path().join("usage.sqlite-wal"), wal).unwrap();
    assert!(recover(&live, &backup).unwrap().is_some());
    assert_eq!(restored(&live), 10);

    std::fs::remove_file(&live).unwrap();
    assert_eq!(recover(&live, &backup).unwrap(), None);
    assert_eq!(restored(&live), 10);
}

#[test]
fn a_damaged_backup_never_replaces_the_archive() {
    let mut fixture = Fixture::new();
    fixture.scan(&[row("a", 10, 0.1)]);
    let live = fixture.path("usage.sqlite");
    for (index, damage) in [
        "UPDATE unit SET tokens = 11",
        "UPDATE unit SET usage_hash = usage_hash + 1",
        "UPDATE unit SET price_hash = price_hash + 1",
        "UPDATE fact SET cost = 0.2",
        "UPDATE fact SET day = '2026-03-30'",
        "UPDATE fact SET input = 9, output = 1",
    ]
    .iter()
    .enumerate()
    {
        let backup = fixture.path(&format!("backup-{index}.sqlite"));
        fixture.archive.backup(&backup).unwrap();
        let conn = rusqlite::Connection::open(&backup).unwrap();
        conn.execute(damage, []).unwrap();
        drop(conn);
        let result = recover(&live, &backup);
        assert!(matches!(result, Err(ArchiveError::Damaged(_))), "{damage}");
        let damaged = Archive::open(&backup).unwrap();
        let copy = damaged.backup(&fixture.path("copy.sqlite"));
        assert!(matches!(copy, Err(ArchiveError::Damaged(_))), "{damage}");
        assert!(!fixture.path("copy.sqlite").exists());
    }
    fixture.restart();
    fixture.check_days(&[(TODAY, 10)]);
}

#[test]
fn recovery_reads_a_backup_with_its_write_ahead_log_and_keeps_every_old_file() {
    let mut fixture = Fixture::new();
    fixture.scan(&[row("a", 10, 0.1)]);
    let live = fixture.path("usage.sqlite");
    // A copy of a live archive whose latest commit is only in the log. Its name
    // is one that recovery might pick for a temporary file.
    let copy = fixture.path("usage.sqlite.incoming");
    fixture.archive.backup(&copy).unwrap();
    let mut source = Archive::open(&copy).unwrap();
    let mut run = source.begin(&zone("UTC")).unwrap();
    let unit = UnitWrite {
        key: "b",
        source: None,
        mode: WriteMode::Replace,
        records: &[row("b", 90, 0.9).record()],
    };
    run.write("claude", unit).unwrap();
    run.commit().unwrap();
    assert!(
        std::fs::metadata(fixture.path("usage.sqlite.incoming-wal"))
            .unwrap()
            .len()
            > 0
    );

    let Fixture { dir, archive } = fixture;
    drop(archive);
    let kept: Vec<PathBuf> = (0..3)
        .map(|_| recover(&live, &copy).unwrap().unwrap())
        .collect();
    drop(source);
    assert!(copy.exists());
    let tokens = |path: &Path| {
        let archive = Archive::open(path).unwrap();
        archive.project(None, None).unwrap().total().tokens
    };
    assert_eq!(tokens(&live), 100);
    let kept: Vec<i64> = kept
        .iter()
        .map(|directory| tokens(&directory.join("usage.sqlite")))
        .collect();
    assert_eq!(kept, [10, 100, 100]);
    drop(dir);
}

#[test]
fn backup_leaves_files_with_temporary_looking_names_alone() {
    let fixture = Fixture::new();
    let (target, other) = (fixture.path("copy"), fixture.path("copy.partial"));
    std::fs::write(&other, "someone else's").unwrap();
    fixture.archive.backup(&target).unwrap();
    assert_eq!(std::fs::read(&other).unwrap(), b"someone else's");
    // A log left behind by another database would be replayed into the copy.
    std::fs::write(fixture.path("next-wal"), "stale").unwrap();
    assert!(fixture.archive.backup(&fixture.path("next")).is_err());
    let left = std::fs::read_dir(fixture.dir.path()).unwrap();
    let names = left.map(|entry| entry.unwrap().file_name().into_string().unwrap());
    assert!(!names.into_iter().any(|name| name.contains(".partial-")));
}

#[test]
fn only_a_free_path_becomes_an_archive() {
    let fixture = Fixture::new();
    let pragma = |name: &str, pragma: &str| {
        let path = fixture.path(name);
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.pragma_update(None, pragma, 7).unwrap();
        path
    };
    let empty = fixture.path("empty.sqlite");
    std::fs::write(&empty, "").unwrap();
    for path in [
        empty,
        pragma("owned.sqlite", "application_id"),
        pragma("versioned.sqlite", "user_version"),
    ] {
        let before = std::fs::read(&path).unwrap();
        let result = Archive::open(&path);
        assert!(matches!(result, Err(ArchiveError::NotAnArchive(_))));
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    // Processes that start together all get the same archive.
    for round in 0..40 {
        let path = fixture.path(&format!("new-{round}.sqlite"));
        std::thread::scope(|scope| {
            let openers: Vec<_> = (0..8)
                .map(|_| scope.spawn(|| Archive::open(&path).map(drop)))
                .collect();
            for opener in openers {
                opener.join().unwrap().unwrap();
            }
        });
    }
}

#[test]
fn a_newer_schema_or_another_database_is_refused_untouched() {
    let mut fixture = Fixture::new();
    fixture.scan(&[row("a", 10, 0.1)]);
    let newer = fixture.path("newer.sqlite");
    fixture.archive.backup(&newer).unwrap();
    let conn = rusqlite::Connection::open(&newer).unwrap();
    conn.pragma_update(None, "user_version", 2).unwrap();
    drop(conn);
    let other = fixture.path("other.sqlite");
    let conn = rusqlite::Connection::open(&other).unwrap();
    conn.execute_batch("CREATE TABLE mine (x)").unwrap();
    drop(conn);

    let bytes = [&newer, &other].map(|path| std::fs::read(path).unwrap());
    assert!(matches!(
        Archive::open(&newer),
        Err(ArchiveError::NewerSchema { found: 2 })
    ));
    assert!(matches!(
        recover(&fixture.path("usage.sqlite"), &newer),
        Err(ArchiveError::NewerSchema { found: 2 })
    ));
    assert!(matches!(
        Archive::open(&other),
        Err(ArchiveError::NotAnArchive(_))
    ));
    assert_eq!(
        [&newer, &other].map(|path| std::fs::read(path).unwrap()),
        bytes
    );
}
