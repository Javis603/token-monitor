//! Times the usage archive on synthetic Claude-sized units, one fact each.
//!
//! cargo run --release -p tm-core --example archive_bench -- 300000

use std::hint::black_box;
use std::time::Instant;
use tm_core::archive::{Archive, Buckets, Dimension, UnitWrite, UsageRecord, WriteMode};
use tm_core::{BucketTimezone, TokenBreakdown};

const DAY_MS: i64 = 86_400_000;
const START_MS: i64 = 1_735_732_800_000; // 2025-01-01T12:00Z
const RESPONSES_PER_SESSION: usize = 100;

fn units(count: usize) -> Vec<(String, UsageRecord)> {
    (0..count)
        .map(|index| {
            let session = index / RESPONSES_PER_SESSION;
            let record = UsageRecord {
                at_ms: START_MS + (session % 365) as i64 * DAY_MS + (index % 1000) as i64,
                model: format!("model-{}", session % 5).into(),
                provider: "anthropic".into(),
                session: format!("session-{session:08}").into(),
                project: format!("/work/project-{}", session % 40).into(),
                tokens: TokenBreakdown {
                    input: 10 + (index % 97) as i64,
                    output: 200,
                    cache_read: 50_000,
                    cache_write: 1_000,
                    ..TokenBreakdown::default()
                },
                messages: 1,
                cost: Buckets {
                    cache_read: 0.01,
                    ..Buckets::default()
                },
                unpriced: Buckets::default(),
            };
            (format!("msg_{index:024}:req_{index:024}"), record)
        })
        .collect()
}

fn reconcile(archive: &mut Archive, units: &[(String, UsageRecord)]) -> String {
    let zone = BucketTimezone::from_pinned_name(Some("UTC"));
    let mut run = archive.begin(&zone).unwrap();
    for (key, record) in units {
        let unit = UnitWrite {
            key,
            source: None,
            mode: WriteMode::Replace,
            records: std::slice::from_ref(record),
        };
        run.write("claude", unit).unwrap();
    }
    let counts = &run.commit().unwrap()["claude"];
    format!(
        "{} inserted, {} updated, {} unchanged",
        counts.inserted, counts.updated, counts.unchanged
    )
}

fn time<T>(label: &str, mut run: impl FnMut() -> T) -> T {
    let start = Instant::now();
    let result = run();
    let elapsed = start.elapsed().as_secs_f64() * 1000.0;
    println!("{label:<28}{elapsed:>10.1} ms");
    result
}

fn main() {
    let count = match std::env::args().nth(1).map(|count| count.parse()) {
        None => 300_000,
        Some(Ok(count)) if count > 0 => count,
        Some(_) => {
            eprintln!("usage: archive_bench [UNITS], where UNITS is at least 1");
            std::process::exit(2);
        }
    };
    let mut units = units(count);
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("usage.sqlite");
    let mut archive = Archive::open(&path).unwrap();

    println!("{count} units, one fact each");
    println!(
        "  {}",
        time("cold reconcile", || reconcile(&mut archive, &units))
    );
    for _ in 0..3 {
        let counts = time("unchanged reconcile", || reconcile(&mut archive, &units));
        println!("  {counts}");
    }
    let changed = count.min(100);
    for (_, record) in &mut units[..changed] {
        record.tokens.output += 1;
    }
    let counts = time(&format!("{changed} changed units"), || {
        reconcile(&mut archive, &units)
    });
    println!("  {counts}");
    for _ in 0..3 {
        time("one-day projection", || {
            let day = Some("2025-06-01");
            black_box(archive.project(day, day).unwrap().total())
        });
        let all = time("full projection", || {
            let all = archive.project(None, None).unwrap();
            black_box(all.total());
            all
        });
        time("  grouped five ways", || {
            use Dimension::{Client, Day, Model, Project, Session};
            black_box([
                all.group_by(&[Day]),
                all.group_by(&[Client]),
                all.group_by(&[Client, Model]),
                all.group_by(&[Client, Session]),
                all.group_by(&[Project]),
            ])
        });
    }
    time("verify", || assert!(archive.verify().unwrap().is_empty()));
    time("backup", || {
        archive.backup(&dir.path().join("copy.sqlite")).unwrap()
    });
    let size = std::fs::metadata(&path).unwrap().len();
    println!("{:<28}{:>10.1} MiB", "database", size as f64 / 1_048_576.0);
}
