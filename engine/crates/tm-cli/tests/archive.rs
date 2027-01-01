//! The archive command against files the real Claude and Reasonix parsers read.

use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::process::{Command, Output};

struct Home {
    dir: tempfile::TempDir,
}

impl Home {
    fn new() -> Self {
        let home = Self {
            dir: tempfile::tempdir().unwrap(),
        };
        home.write(
            "config/custom-pricing.json",
            r#"{"models": {
                "claude-sonnet-4": {"input_cost_per_million_tokens": 3, "output_cost_per_million_tokens": 15},
                "chat": {"input_cost_per_million_tokens": 1, "output_cost_per_million_tokens": 2}
            }}"#,
        );
        home
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn write(&self, name: &str, content: &str) {
        let path = self.path(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    fn transcript(&self, session: &str, lines: &[Value]) {
        let lines: String = lines.iter().map(|line| format!("{line}\n")).collect();
        self.write(&transcript(session), &lines);
    }

    fn stats(&self, day: &str, records: &[(&str, i64)]) {
        let lines: String = records
            .iter()
            .map(|(at, prompt)| {
                let record = json!({
                    "ts": at, "model": "deepseek/chat", "prompt": prompt, "completion": 10,
                    "reasoning": 4, "total": prompt + 10, "requests": 3
                });
                format!("{record}\n")
            })
            .collect();
        self.write(&stats(day), &lines);
    }

    fn run(&self, args: &[&str]) -> Output {
        let home = self.dir.path();
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_tm-engine"));
        cmd.env_clear()
            .env("HOME", home)
            .env("USERPROFILE", home)
            .env("APPDATA", home.join("AppData/Roaming"))
            .env("TOKSCALE_CONFIG_DIR", home.join("config"))
            .current_dir(home)
            .arg("--offline")
            .arg("--home")
            .arg(home);
        if let Some(root) = std::env::var_os("SystemRoot") {
            cmd.env("SystemRoot", root);
        }
        cmd.args(args).output().unwrap()
    }

    fn json(&self, args: &[&str]) -> Value {
        let output = self.run(args);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{args:?}: {stderr}");
        serde_json::from_slice(&output.stdout).unwrap()
    }

    fn archive(&self, args: &[&str]) -> Value {
        self.json(&[&["archive", "--db", "usage.sqlite"], args].concat())
    }

    fn reconcile(&self) -> Value {
        self.archive(&["reconcile", "--bucket-timezone", "UTC"])["clients"].take()
    }

    fn total(&self) -> i64 {
        self.archive(&["project"])["total"]["tokens"]
            .as_i64()
            .unwrap()
    }

    /// `[[day, client, tokens], …]`
    fn days(&self) -> Value {
        rows(
            &self.archive(&["project"])["days"],
            &["day", "client", "tokens"],
        )
    }

    fn clear_source_cache(&self) {
        let pricing = fs::read(self.path("config/custom-pricing.json")).unwrap();
        fs::remove_dir_all(self.path("config")).unwrap();
        fs::create_dir(self.path("config")).unwrap();
        fs::write(self.path("config/custom-pricing.json"), pricing).unwrap();
    }
}

fn transcript(session: &str) -> String {
    format!(".claude/projects/-work-app/{session}.jsonl")
}

fn stats(day: &str) -> String {
    let root = if cfg!(windows) {
        "AppData/Roaming/reasonix"
    } else {
        ".reasonix"
    };
    format!("{root}/stats/{day}.jsonl")
}

fn response(id: &str, at: &str, input: i64, output: i64) -> Value {
    json!({
        "type": "assistant", "timestamp": at, "requestId": format!("req-{id}"),
        "message": {"id": id, "model": "claude-sonnet-4",
                    "usage": {"input_tokens": input, "output_tokens": output}}
    })
}

/// A response the transcript gives no identity.
fn unkeyed(at: &str, output: i64) -> Value {
    let mut response = response("", at, 100, output);
    response.as_object_mut().unwrap().remove("requestId");
    response["message"].as_object_mut().unwrap().remove("id");
    response
}

fn tool_result(id: &str, at: &str, input: i64) -> Value {
    json!({
        "type": "user", "timestamp": at,
        "message": {"content": [{"type": "tool_result", "tool_use_id": id,
                                 "tool_output": {"input_tokens": input}}]}
    })
}

fn rows(groups: &Value, fields: &[&str]) -> Value {
    let groups = groups.as_array().unwrap();
    groups
        .iter()
        .map(|group| {
            fields
                .iter()
                .map(|field| group[field].clone())
                .collect::<Value>()
        })
        .collect()
}

const MONDAY: &str = "2026-03-30T12:00:00Z";
const TUESDAY: &str = "2026-03-31T12:00:00Z";

#[test]
fn forks_streaming_tool_results_and_aggregates_match_the_model_report() {
    let home = Home::new();
    let shared = response("msg-1", MONDAY, 100, 40);
    home.transcript(
        "original",
        &[
            // The same response streams in with a growing output count.
            response("msg-1", MONDAY, 100, 5),
            shared.clone(),
            tool_result("tool-1", TUESDAY, 30),
            response("msg-2", TUESDAY, 200, 10),
        ],
    );
    home.transcript("zz-fork", &[shared, response("msg-3", TUESDAY, 50, 20)]);
    home.stats("2026-03-31", &[(TUESDAY, 60), (TUESDAY, 40)]);

    let counts = home.reconcile();
    assert_eq!(counts["claude"]["inserted"], 4);
    assert_eq!(counts["claude"]["rejected"], 0);
    assert_eq!(counts["reasonix"]["inserted"], 1);

    let archived = home.archive(&["project"]);
    assert_eq!(
        home.days(),
        json!([
            ["2026-03-30", "claude", 140],
            ["2026-03-31", "claude", 310],
            ["2026-03-31", "reasonix", 120]
        ])
    );
    assert_eq!(
        rows(&archived["sessions"], &["client", "session", "tokens"]),
        json!([["claude", "original", 380], ["claude", "zz-fork", 70]])
    );
    assert_eq!(archived["projects"].as_array().unwrap().len(), 1);
    assert_eq!(archived["projects"][0]["tokens"], 450);
    // Local paths identify sources inside the database and stay there.
    let text = archived.to_string();
    assert!(!text.contains("stats") && !text.contains(".claude"));

    let report = home.json(&["--json", "-c", "claude,reasonix"]);
    for entry in report["entries"].as_array().unwrap() {
        let model = archived["models"]
            .as_array()
            .unwrap()
            .iter()
            .find(|model| model["client"] == entry["client"] && model["model"] == entry["model"])
            .unwrap();
        for field in ["input", "output", "cacheRead", "cacheWrite", "reasoning"] {
            assert_eq!(model[field], entry[field], "{field}");
        }
        let (archived, reported) = (&model["cost"], &entry["cost"]);
        let difference = archived.as_f64().unwrap() - reported.as_f64().unwrap();
        assert!(
            reported.as_f64().unwrap() > 0.0 && difference.abs() < 1e-9,
            "{archived} and {reported}"
        );
    }
    assert_eq!(report["entries"].as_array().unwrap().len(), 2);

    let again = home.reconcile();
    for (client, units) in [("claude", 4), ("reasonix", 1)] {
        assert_eq!(again[client]["unchanged"], units);
        assert_eq!(
            (&again[client]["inserted"], &again[client]["updated"]),
            (&json!(0), &json!(0))
        );
    }
}

#[test]
fn a_partial_fork_cannot_lower_a_response_whose_original_is_gone() {
    let home = Home::new();
    home.transcript("original", &[response("msg-1", MONDAY, 90, 10)]);
    home.reconcile();
    home.transcript("fork", &[response("msg-1", MONDAY, 4, 1)]);
    // The parser attributes a shared response to the first file, here the fork.
    assert_eq!(home.reconcile()["claude"]["updated"], 1);
    assert_eq!(home.total(), 100);
    fs::remove_file(home.path(&transcript("original"))).unwrap();
    home.clear_source_cache();
    assert_eq!(home.reconcile()["claude"]["kept"], 1);
    assert_eq!(home.total(), 100);
    // The fork catches up and then outgrows it.
    home.transcript("fork", &[response("msg-1", MONDAY, 90, 35)]);
    assert_eq!(home.reconcile()["claude"]["updated"], 1);
    assert_eq!(home.total(), 125);
}

#[test]
fn a_transcript_read_in_full_corrects_its_own_response() {
    let home = Home::new();
    home.transcript("session", &[response("msg-1", MONDAY, 100, 20)]);
    home.reconcile();
    home.transcript("session", &[response("msg-1", MONDAY, 100, 10)]);
    home.clear_source_cache();
    assert_eq!(home.reconcile()["claude"]["updated"], 1);
    assert_eq!(home.total(), 110);
}

#[test]
fn a_response_merged_from_two_transcripts_needs_one_that_holds_all_of_it() {
    let home = Home::new();
    home.transcript("a", &[response("msg-1", MONDAY, 100, 5)]);
    home.transcript("b", &[response("msg-1", MONDAY, 50, 40)]);
    home.reconcile();
    assert_eq!(home.total(), 140);
    // "a" has the most tokens, but the output came from "b".
    fs::remove_file(home.path(&transcript("b"))).unwrap();
    home.clear_source_cache();
    assert_eq!(home.reconcile()["claude"]["kept"], 1);
    assert_eq!(home.total(), 140);
    // Once "a" holds the whole response it can correct it.
    home.transcript("a", &[response("msg-1", MONDAY, 100, 40)]);
    assert_eq!(home.reconcile()["claude"]["unchanged"], 1);
    home.transcript("a", &[response("msg-1", MONDAY, 100, 30)]);
    home.clear_source_cache();
    assert_eq!(home.reconcile()["claude"]["updated"], 1);
    assert_eq!(home.total(), 130);
}

#[test]
fn a_former_owner_cannot_lower_a_response_it_no_longer_holds_whole() {
    let home = Home::new();
    home.transcript("a", &[response("msg-1", MONDAY, 100, 100)]);
    home.reconcile();
    // "a" loses the output without getting smaller, and "b" has part of it.
    let padding = json!({"type": "summary", "summary": "x".repeat(200)});
    home.transcript("a", &[response("msg-1", MONDAY, 100, 0), padding]);
    home.transcript("b", &[response("msg-1", MONDAY, 0, 50)]);
    home.clear_source_cache();
    let counts = home.reconcile();
    assert_eq!(counts["claude"]["heldSources"], 0);
    assert_eq!(counts["claude"]["kept"], 1);
    assert_eq!(home.total(), 200);
}

#[test]
fn growth_seen_in_a_fork_is_charged_at_the_price_of_its_own_bucket() {
    let home = Home::new();
    home.transcript("original", &[response("msg-1", MONDAY, 1_000_000, 0)]);
    home.reconcile();
    fs::remove_file(home.path(&transcript("original"))).unwrap();
    home.clear_source_cache();
    // Input costs $3 and output $15 per million. The output goes to the fork.
    home.transcript("fork", &[response("msg-1", TUESDAY, 1_000_000, 1_000_000)]);
    home.reconcile();
    let archived = home.archive(&["project"]);
    assert_eq!(
        rows(&archived["days"], &["day", "tokens", "cost"]),
        json!([
            ["2026-03-30", 1_000_000, 3.0],
            ["2026-03-31", 1_000_000, 15.0]
        ])
    );
}

#[test]
fn growth_in_a_long_request_is_charged_at_the_rates_of_the_whole_request() {
    let home = Home::new();
    // A prompt over 100k tokens raises the output rate of the whole request.
    let catalog = json!({"timestamp": 1, "data": {"claude-haiku-5-5": {
        "input_cost_per_token": 1e-7,
        "input_cost_per_token_above_100k_tokens": 5e-7,
        "output_cost_per_token": 5e-7,
        "output_cost_per_token_above_100k_tokens": 2.5e-6
    }}})
    .to_string();
    let response = |at, input, output| {
        let mut response = response("msg-1", at, input, output);
        response["message"]["model"] = json!("claude-haiku-5-5");
        response
    };
    home.write("config/cache/pricing-litellm.json", &catalog);
    home.transcript("original", &[response(MONDAY, 200_001, 0)]);
    home.reconcile();
    fs::remove_file(home.path(&transcript("original"))).unwrap();
    home.clear_source_cache();
    home.write("config/cache/pricing-litellm.json", &catalog);
    home.transcript("fork", &[response(TUESDAY, 100_001, 10_000)]);
    home.reconcile();

    let archived = home.archive(&["project"]);
    let days = archived["days"].as_array().unwrap();
    let cost = |index: usize| days[index]["cost"].as_f64().unwrap();
    assert_eq!((days.len(), home.total()), (2, 210_001));
    assert!((cost(0) - 0.1000005).abs() < 1e-9, "{}", cost(0));
    assert!((cost(1) - 0.025).abs() < 1e-9, "{}", cost(1));
}

#[test]
fn responses_without_an_identity_are_corrected_by_their_transcript() {
    let home = Home::new();
    home.transcript("session", &[unkeyed(MONDAY, 20), unkeyed(TUESDAY, 50)]);
    home.reconcile();
    assert_eq!(home.total(), 270);
    home.transcript("session", &[unkeyed(MONDAY, 20), unkeyed(TUESDAY, 10)]);
    home.clear_source_cache();
    assert_eq!(home.reconcile()["claude"]["updated"], 1);
    assert_eq!(home.total(), 230);
}

#[test]
fn a_price_that_leaves_buckets_out_reports_their_tokens() {
    let home = Home::new();
    let mut cached = response("msg-1", MONDAY, 100, 20);
    cached["message"]["usage"]["cache_read_input_tokens"] = json!(900);
    home.transcript("session", &[cached]);
    home.reconcile();
    // The test price covers input and output only.
    let total = &home.archive(&["project"])["total"];
    assert_eq!(total["unpricedTokens"], 900);
    assert!((total["cost"].as_f64().unwrap() - 0.0006).abs() < 1e-12);
}

#[test]
fn growth_without_a_price_keeps_the_known_cost() {
    let home = Home::new();
    home.stats("2026-03-31", &[(TUESDAY, 90)]);
    home.reconcile();
    let cost = home.archive(&["project"])["total"]["cost"].clone();
    assert!(cost.as_f64().unwrap() > 0.0);
    home.write("config/custom-pricing.json", r#"{"models": {}}"#);
    home.stats("2026-03-31", &[(TUESDAY, 90), (TUESDAY, 190)]);
    assert_eq!(home.reconcile()["reasonix"]["updated"], 1);
    let total = &home.archive(&["project"])["total"];
    assert_eq!(
        (&total["tokens"], &total["unpricedTokens"], &total["cost"]),
        (&json!(300), &json!(200), &cost)
    );
}

#[test]
fn model_aliases_only_change_how_usage_is_shown() {
    let home = Home::new();
    let models = |home: &Home| {
        rows(
            &home.archive(&["project"])["models"],
            &["client", "model", "tokens"],
        )
    };
    // Where settings live under an explicit home.
    let settings = if cfg!(windows) {
        "AppData/Roaming/tokscale/settings.json"
    } else {
        ".config/tokscale/settings.json"
    };
    home.write(
        settings,
        r#"{"modelAliases": {"claude-sonnet-4": "house", "claude-old": "house"}}"#,
    );
    home.transcript("session", &[response("msg-1", MONDAY, 90, 10)]);
    home.reconcile();
    home.write(
        "floors.json",
        r#"[{"day": "2025-01-01", "client": "claude", "model": "claude-sonnet-4", "input": 500},
            {"day": "2025-01-01", "client": "claude", "model": "claude-old", "input": 30}]"#,
    );
    home.archive(&["import-floors", "floors.json"]);
    assert_eq!(models(&home), json!([["claude", "house", 630]]));
    home.write(settings, "{}");
    assert_eq!(
        models(&home),
        json!([
            ["claude", "claude-old", 30],
            ["claude", "claude-sonnet-4", 600]
        ])
    );
}

#[test]
fn usage_moved_while_its_client_was_disabled_moves_once() {
    let home = Home::new();
    home.transcript("moved", &[response("msg-1", MONDAY, 100, 20)]);
    home.stats("2026-03-31", &[(TUESDAY, 10)]);
    home.reconcile();
    home.transcript("moved", &[response("msg-1", TUESDAY, 100, 20)]);
    let disabled = home.archive(&["reconcile", "-c", "reasonix", "--bucket-timezone", "UTC"]);
    assert!(disabled["clients"].get("claude").is_none());
    assert_eq!(
        home.days(),
        json!([
            ["2026-03-30", "claude", 120],
            ["2026-03-31", "reasonix", 20]
        ])
    );
    home.reconcile();
    assert_eq!(
        home.days(),
        json!([
            ["2026-03-31", "claude", 120],
            ["2026-03-31", "reasonix", 20]
        ])
    );
}

#[test]
fn a_reasonix_log_grows_and_survives_truncation_and_deletion() {
    let home = Home::new();
    let log = home.path(&stats("2026-03-31"));
    home.stats("2026-03-31", &[(TUESDAY, 90)]);
    home.reconcile();
    home.stats("2026-03-31", &[(TUESDAY, 90), (TUESDAY, 190)]);
    assert_eq!(home.reconcile()["reasonix"]["updated"], 1);
    assert_eq!(home.total(), 300);

    // Recreated smaller. Twice, because the first read must not be accepted.
    home.stats("2026-03-31", &[(TUESDAY, 5)]);
    for _ in 0..2 {
        let counts = home.reconcile();
        assert_eq!(counts["reasonix"]["kept"], 1);
        assert_eq!(counts["reasonix"]["heldSources"], 1);
    }
    fs::write(&log, "").unwrap();
    home.reconcile();
    assert_eq!(home.total(), 300);
    fs::remove_file(&log).unwrap();
    assert_eq!(home.reconcile(), json!({}));
    assert_eq!(home.total(), 300);

    // A new day is unaffected.
    home.stats("2026-04-01", &[("2026-04-01T12:00:00Z", 40)]);
    assert_eq!(home.reconcile()["reasonix"]["retained"], 1);
    assert_eq!(home.total(), 350);
}

#[cfg(unix)]
#[test]
fn unreadable_sources_are_held_while_readable_ones_reconcile() {
    use std::os::unix::fs::PermissionsExt;
    let home = Home::new();
    home.transcript("locked", &[response("msg-1", MONDAY, 90, 10)]);
    home.stats("2026-03-31", &[(TUESDAY, 90)]);
    home.reconcile();
    let locked = [transcript("locked"), stats("2026-03-31")].map(|name| home.path(&name));
    for path in &locked {
        fs::set_permissions(path, fs::Permissions::from_mode(0o000)).unwrap();
    }
    if fs::read(&locked[0]).is_ok() {
        return; // Running as root, where no file is unreadable.
    }
    // The transcript is still served from the source cache, which does not say
    // that the file could not be read.
    let counts = home.reconcile();
    assert_eq!(counts["claude"]["heldSources"], 1);
    assert_eq!(counts["reasonix"]["heldSources"], 1);
    assert_eq!(home.total(), 200);
    home.clear_source_cache();
    home.transcript("open", &[response("msg-2", TUESDAY, 5, 5)]);
    let counts = home.reconcile();
    assert_eq!(counts["claude"]["heldSources"], 1);
    assert_eq!(counts["claude"]["inserted"], 1);
    assert_eq!(counts["reasonix"]["heldSources"], 1);
    assert_eq!(home.total(), 210);

    for path in &locked {
        fs::set_permissions(path, fs::Permissions::from_mode(0o644)).unwrap();
    }
    let counts = home.reconcile();
    assert_eq!(counts["claude"]["heldSources"], 0);
    assert_eq!(counts["reasonix"]["unchanged"], 1);
    assert_eq!(home.total(), 210);
}

#[test]
fn a_zone_change_keeps_archived_days() {
    let home = Home::new();
    // Already Wednesday in Hong Kong.
    let evening = "2026-03-31T20:00:00Z";
    home.transcript("old", &[response("msg-1", evening, 90, 10)]);
    home.stats("2026-03-31", &[(evening, 10)]);
    home.reconcile();
    home.transcript("new", &[response("msg-2", evening, 6, 1)]);
    home.stats("2026-03-31", &[(evening, 10), (evening, 20)]);
    home.archive(&["reconcile", "--bucket-timezone", "Asia/Hong_Kong"]);
    assert_eq!(
        home.days(),
        json!([
            ["2026-03-31", "claude", 100],
            ["2026-03-31", "reasonix", 50],
            ["2026-04-01", "claude", 7]
        ])
    );
}

#[test]
fn floors_backup_and_recovery_work_from_the_command_line() {
    let home = Home::new();
    home.transcript("session", &[response("msg-1", MONDAY, 90, 10)]);
    home.reconcile();
    home.write(
        "floors.json",
        r#"[{"day": "2025-01-01", "client": "claude", "model": "claude-sonnet-4", "input": 500},
            {"day": "2026-03-30", "client": "claude", "model": "claude-sonnet-4", "input": 60}]"#,
    );
    home.archive(&["import-floors", "floors.json"]);
    assert_eq!(home.total(), 600);
    home.archive(&["backup", "backup.sqlite"]);
    fs::remove_file(home.path("usage.sqlite")).unwrap();
    home.archive(&["recover", "backup.sqlite"]);
    assert_eq!(home.archive(&["verify"])["ok"], true);
    assert_eq!(home.total(), 600);
    assert_eq!(home.reconcile()["claude"]["unchanged"], 1);

    home.write(
        "floors.json",
        r#"[{"day": "2025-01-01", "client": "codex", "model": "gpt-5", "input": 1}]"#,
    );
    let refused = home.run(&[
        "archive",
        "--db",
        "usage.sqlite",
        "import-floors",
        "floors.json",
    ]);
    assert!(!refused.status.success());
    let help = home.run(&["archive", "--db", "usage.sqlite", "recover", "--help"]);
    assert!(String::from_utf8_lossy(&help.stdout).contains("Stop every process that writes"));
}

#[test]
fn only_wired_clients_and_named_databases_are_accepted() {
    let home = Home::new();
    let before = fs::read_dir(home.dir.path()).unwrap().count();
    for args in [
        &["archive", "reconcile"][..],
        &["archive", "--db", "x.sqlite", "reconcile", "-c", "codex"],
        &["archive", "--db", "x.sqlite", "project"],
        &[
            "archive", "--db", "x.sqlite", "project", "--since", "2026-1-1",
        ],
        &[
            "archive",
            "--db",
            "x.sqlite",
            "verify",
            "--bucket-timezone",
            "UTC",
        ],
    ] {
        assert!(!home.run(args).status.success(), "{args:?}");
    }
    assert_eq!(fs::read_dir(home.dir.path()).unwrap().count(), before);
}
