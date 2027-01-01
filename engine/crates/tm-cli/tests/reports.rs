use rusqlite::Connection;
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use std::process::Command;

fn engine(home: &Path) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_tm-engine"));
    cmd.env_clear()
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env("APPDATA", home.join("AppData/Roaming"))
        .env("TOKSCALE_CONFIG_DIR", home.join("config"))
        .current_dir(home)
        .arg("--offline");
    if let Some(root) = std::env::var_os("SystemRoot") {
        cmd.env("SystemRoot", root);
    }
    cmd
}

fn report(cmd: &mut Command) -> Value {
    let output = cmd.output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn thread_coverage_counts_each_rollout_once_and_respects_home_isolation() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let root = home.join(".codex");
    let thread = "550e8400-e29b-41d4-a716-446655440000";
    for folder in ["sessions", "archived_sessions"] {
        let dir = root.join(folder);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join(format!("rollout-2026-08-30T10-00-00-{thread}.jsonl")),
            "",
        )
        .unwrap();
    }
    let env_index = home.join("env-index");
    let config_index = root.join("config-index");
    for (dir, ids) in [
        (&root, &[][..]),
        (&env_index, &[thread][..]),
        (&config_index, &[thread, "unconfirmed-id"][..]),
    ] {
        fs::create_dir_all(dir).unwrap();
        let conn = Connection::open(dir.join("state_5.sqlite")).unwrap();
        conn.execute_batch("CREATE TABLE threads(id TEXT PRIMARY KEY, title TEXT)")
            .unwrap();
        for id in ids {
            conn.execute("INSERT INTO threads VALUES (?1, 'private-title')", [id])
                .unwrap();
        }
    }
    let coverage = |explicit_home: bool| {
        let mut cmd = engine(home);
        cmd.env("CODEX_HOME", &root)
            .env("CODEX_SQLITE_HOME", &env_index);
        if explicit_home {
            cmd.arg("--home").arg(home);
        }
        let result = report(cmd.args(["clients", "--json"]));
        for secret in [thread, "unconfirmed-id", "private-title", "state_5.sqlite"] {
            assert!(!result.to_string().contains(secret));
        }
        let codex = result["clients"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["client"] == "codex")
            .unwrap();
        assert_eq!(codex["messageCount"], 0);
        codex["codexThreadIndex"].clone()
    };
    let counts = |indexed, matched| {
        json!({
            "status": "available", "indexed": indexed, "matched": matched, "unconfirmed": indexed - matched
        })
    };
    assert_eq!(coverage(false), counts(1, 1));
    fs::write(root.join("config.toml"), r#"sqlite_home = "config-index""#).unwrap();
    assert_eq!(coverage(false), counts(2, 1));
    assert_eq!(coverage(true), counts(0, 0));
}

#[test]
fn report_filters_are_never_silently_lost_before_subcommands() {
    let tmp = tempfile::tempdir().unwrap();
    for args in [
        &["--client", "codex", "models", "--json"][..],
        &["-ccatpaw", "graph"],
        &["--year", "2025", "graph"],
        &["--since", "2026-01-03", "models", "--json"],
        &["--json", "models"],
        &["--group-by=client,model", "models", "--json"],
    ] {
        let output = engine(tmp.path()).args(args).output().unwrap();
        assert!(!output.status.success(), "{args:?}");
        assert!(output.stdout.is_empty());
        assert!(
            String::from_utf8_lossy(&output.stderr).contains("after the subcommand"),
            "{args:?}"
        );
    }
}

#[test]
fn sable_reports_exclusive_reasoning_in_single_and_windowed_json() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join(".sable");
    fs::create_dir(&root).unwrap();
    let row = json!({
        "timestamp": "2026-10-10T12:00:00Z", "event_id": "turn", "session_id": "fixture",
        "provider": "openai", "model": "gpt-5",
        "usage": {"input_tokens": 40, "output_tokens": 30, "reasoning_tokens": 10, "total_tokens": 70}
    });
    fs::write(root.join("usage.jsonl"), format!("{row}\n{row}\n")).unwrap();
    for args in [
        &["models", "--json", "-c", "sable"][..],
        &["--json", "--client", "sable", "--window", "all::"],
    ] {
        let result = report(engine(tmp.path()).arg("--home").arg(tmp.path()).args(args));
        let totals = if result.get("windows").is_some() {
            &result["windows"]["all"]
        } else {
            &result
        };
        assert_eq!(totals["totalInput"], 40);
        assert_eq!(totals["totalOutput"], 20);
        assert_eq!(totals["totalReasoning"], 10);
    }
}

const PARTIAL_PRICING: &str = "some usage is partial";

/// A `group/auto` rollout that only a Magpie ledger row can resolve, and a
/// custom rate for the model that row reports.
fn write_gateway_rollout(home: &Path, name: &str, day: &str) {
    let sessions = home.join(".codex/sessions");
    fs::create_dir_all(&sessions).unwrap();
    fs::create_dir_all(home.join("config")).unwrap();
    fs::write(
        home.join("config/custom-pricing.json"),
        r#"{"models":{"fixture-model":{"input_cost_per_million_tokens":10,"output_cost_per_million_tokens":20}}}"#,
    )
    .unwrap();
    let rows = [
        json!({"type":"session_meta","payload":{"id":name,"model_provider":"gateway"}}),
        json!({"type":"turn_context","payload":{"turn_id":"t","model":"group/auto"}}),
        json!({"type":"token_usage_record","payload":{"turn_id":"t","thread_id":name,
            "response_id":format!("resp-{name}"),"usage":{"input_tokens":500,"output_tokens":40}}}),
        json!({"type":"event_msg","timestamp":format!("{day}T12:00:01Z"),"payload":{"type":"token_count",
            "info":{"total_token_usage":{"input_tokens":500,"output_tokens":40}}}}),
    ];
    let text: String = rows.iter().map(|row| format!("{row}\n")).collect();
    fs::write(sessions.join(format!("{name}.jsonl")), text).unwrap();
}

fn ledger_row(name: &str) -> String {
    json!({"agent":"codex","response_id":format!("resp-{name}"),"req":"group/auto",
        "provider":"gateway","served":"fixture-model","in":500,"out":40,"status":200})
    .to_string()
}

fn report_and_pricing_warning(home: &Path, args: &[&str]) -> (Value, bool) {
    let output = engine(home).args(args).output().unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{stderr}");
    (
        serde_json::from_slice(&output.stdout).unwrap(),
        stderr.contains(PARTIAL_PRICING),
    )
}

#[test]
fn incomplete_pricing_warning_tracks_final_magpie_attribution() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    write_gateway_rollout(home, "s", "2026-01-02");
    let ledger = home.join(".config/magpie/usage.jsonl");
    fs::create_dir_all(ledger.parent().unwrap()).unwrap();
    fs::write(&ledger, ledger_row("s")).unwrap();
    let args = ["models", "--json", "--client", "codex"];
    for _ in 0..2 {
        let (report, warned) = report_and_pricing_warning(home, &args);
        assert_eq!(report["entries"][0]["model"], "fixture-model");
        assert!(report["totalCost"].as_f64().unwrap() > 0.);
        assert!(!warned, "the resolved row is fully priced");
    }
    fs::remove_file(ledger).unwrap();
    let (report, warned) = report_and_pricing_warning(home, &args);
    assert_eq!(report["entries"][0]["model"], "group/auto");
    assert!(warned, "the unresolved route needs a warning");
}

/// A rotation can leave every response in `usage-archive/`. A report window
/// drops unclaimed history early, so it has to see that ledger too.
#[test]
fn archived_magpie_ledger_resolves_models_in_windowed_reports() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    write_gateway_rollout(home, "old", "2026-01-02");
    write_gateway_rollout(home, "new", "2026-01-20");
    let archive = home.join(".config/magpie/usage-archive");
    fs::create_dir_all(&archive).unwrap();
    fs::write(
        archive.join("usage-000001.jsonl"),
        format!("{}\n{}\n", ledger_row("old"), ledger_row("new")),
    )
    .unwrap();
    for _ in 0..2 {
        let (report, warned) = report_and_pricing_warning(
            home,
            &[
                "models",
                "--json",
                "--client",
                "codex",
                "--since",
                "2026-01-15",
            ],
        );
        assert_eq!(report["entries"].as_array().unwrap().len(), 1);
        assert_eq!(report["entries"][0]["model"], "fixture-model");
        assert_eq!(report["totalInput"], 500);
        assert!(!warned);
    }
}

/// Warm rows outside a model report's window skip pricing. They must not read
/// as unpriced, while the local graph still reports gaps across its history.
#[test]
fn incomplete_pricing_warning_follows_the_report_window() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    write_gateway_rollout(home, "unresolved", "2026-01-02");
    let models = ["models", "--json", "--client", "codex", "--since"];
    for _ in 0..2 {
        let (_, warned) =
            report_and_pricing_warning(home, &[&models[..], &["2026-01-15"]].concat());
        assert!(!warned, "the gap is outside the report");
        let (_, warned) =
            report_and_pricing_warning(home, &[&models[..], &["2026-01-01"]].concat());
        assert!(warned, "the gap is inside the report");
        let (_, warned) = report_and_pricing_warning(
            home,
            &["graph", "--client", "codex", "--since", "2026-01-15"],
        );
        assert!(warned, "the local graph reports historical gaps");
    }
}
