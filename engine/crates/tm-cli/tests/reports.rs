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
