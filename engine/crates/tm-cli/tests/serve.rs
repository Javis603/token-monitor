use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "tm-serve-{}-{}",
            std::process::id(),
            std::thread::current().name().unwrap()
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn engine(&self, config: &str) -> Command {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_tm-engine"));
        cmd.env_clear()
            .current_dir(&self.0)
            .env("HOME", &self.0)
            .env("USERPROFILE", &self.0)
            .env("APPDATA", self.0.join("AppData/Roaming"))
            .env("XDG_CONFIG_HOME", self.0.join(".config"))
            .env("XDG_DATA_HOME", self.0.join(".local/share"))
            .env("TOKSCALE_CONFIG_DIR", self.0.join(config))
            .env("TZ", "UTC");
        if let Some(root) = std::env::var_os("SystemRoot") {
            cmd.env("SystemRoot", root);
        }
        cmd
    }

    fn serve(&self) -> Server {
        let mut child = self
            .engine("server")
            .arg("serve")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        let (tx, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                if tx.send(line.unwrap()).is_err() {
                    break;
                }
            }
        });
        Server { child, lines }
    }

    fn cli(&self, home: &Path, args: &[&str], prices: &Value) -> Value {
        // The reference has its own disk overrides and cache.
        let config = self.0.join("reference");
        fs::create_dir_all(&config).unwrap();
        fs::write(config.join("custom-pricing.json"), prices.to_string()).unwrap();
        let output = self
            .engine("reference")
            .args(["--offline", "--home"])
            .arg(home)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice(&output.stdout).unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

struct Server {
    child: Child,
    lines: Receiver<String>,
}

impl Server {
    fn frame(&mut self, bytes: &[u8]) -> Value {
        let input = self.child.stdin.as_mut().unwrap();
        input.write_all(bytes).unwrap();
        input.write_all(b"\n").unwrap();
        let line = self.lines.recv_timeout(Duration::from_secs(15)).unwrap();
        serde_json::from_str(&line).unwrap()
    }

    fn request(&mut self, request: Value) -> Value {
        let reply = self.frame(request.to_string().as_bytes());
        assert_eq!(reply["id"], request["id"], "{reply}");
        assert_eq!(reply["ok"], true, "{reply}");
        reply
    }

    fn exit(mut self) {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                assert_eq!(status.code(), Some(0));
                break;
            }
            assert!(Instant::now() < deadline, "serve did not exit");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(
            self.lines.recv_timeout(Duration::from_secs(1)),
            Err(mpsc::RecvTimeoutError::Disconnected)
        );
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
fn ping_shutdown_and_eof() {
    let fixture = Fixture::new();
    let mut server = fixture.serve();
    assert_eq!(
        server.request(json!({"id":"1","op":"ping"})),
        json!({
            "id":"1","ok":true,"protocol":"ndjson-serve-v1","version":env!("CARGO_PKG_VERSION")
        })
    );
    assert_eq!(
        server.request(json!({"id":"2","op":"shutdown"})),
        json!({"id":"2","ok":true})
    );
    server.exit(); // stdin still open
    let mut server = fixture.serve();
    server.request(json!({"id":3,"op":"ping"}));
    drop(server.child.stdin.take());
    server.exit();
}

#[test]
fn default_home_pins_bucket_timezone_like_the_cli() {
    let fixture = Fixture::new();
    for config in ["reference", "server"] {
        fs::create_dir(fixture.0.join(config)).unwrap();
        fs::write(fixture.0.join(config).join("settings.json"), "{}").unwrap();
    }
    let pin = |config: &str| {
        let bytes = fs::read(fixture.0.join(config).join("settings.json")).unwrap();
        serde_json::from_slice::<Value>(&bytes).unwrap()["scanner"]["bucketTimezone"].clone()
    };
    let cli = fixture
        .engine("reference")
        .args(["--offline", "--json", "--client", "pi"])
        .output()
        .unwrap();
    assert!(cli.status.success());
    // The fixture sets TZ=UTC. Windows uses the native timezone instead.
    #[cfg(unix)]
    assert_eq!(pin("reference"), "UTC");

    let mut server = fixture.serve();
    server.request(
        json!({"id":1,"op":"report","params":{"clients":"pi","bucketTimezone":"Asia/Hong_Kong"}}),
    );
    assert_eq!(pin("server"), Value::Null);
    server.request(json!({"id":2,"op":"report","params":{"clients":"pi"}}));
    assert_eq!(pin("server"), pin("reference"));
}

#[test]
fn bad_frames_do_not_desynchronize_the_stream() {
    let fixture = Fixture::new();
    let mut server = fixture.serve();
    for (frame, id) in [
        (b"{".as_slice(), Value::Null),
        (b"\xff", Value::Null),
        (br#"["bad","shutdown",{}]"#, Value::Null),
        (br#"{"id":"array","op":"report","params":[]}"#, json!("array")),
        (br#"{"id":"x","op":"sync"}"#, json!("x")),
        (br#"{"id":"y","op":"report","params":{"typo":true}}"#, json!("y")),
        (br#"{"id":0,"op":"report","params":{"customPricing":{"models":{"bad":{"input_cost_per_token":-5}}}}}"#, json!(0)),
        (
            br#"{"id":1,"op":"report","params":{"offline":false}}"#,
            json!(1),
        ),
        (
            br#"{"id":2,"op":"report","params":{"clients":["unknown"]}}"#,
            json!(2),
        ),
        (
            br#"{"id":3,"op":"graph","params":{"bucketTimezone":"Bad/Zone"}}"#,
            json!(3),
        ),
        (
            br#"{"id":4,"op":"window","params":{"window":["x::","x::"]}}"#,
            json!(4),
        ),
        (
            br#"{"id":5,"op":"report","params":{"today":true,"since":"2026-01-01"}}"#,
            json!(5),
        ),
    ] {
        let reply = server.frame(frame);
        assert_eq!(reply["id"], id);
        assert_eq!(reply["ok"], false);
        assert_eq!(reply["error"]["code"], "invalid_request");
        assert!(!reply["error"]["message"].as_str().unwrap().is_empty());
    }
    let mut frame = br#"{"id":6,"op":"ping"}"#.to_vec();
    frame.resize(4 * 1024 * 1024, b' ');
    assert_eq!(server.frame(&frame)["ok"], true);
    frame.extend_from_slice(br#"{"id":7,"op":"shutdown"}"#);
    let reply = server.frame(&frame);
    assert_eq!(reply["id"], Value::Null);
    assert_eq!(reply["ok"], false);
    assert_eq!(reply["error"]["code"], "frame_too_large");
    server.request(json!({"id":8,"op":"ping"}));
    drop(server.child.stdin.take());
    server.exit();
}

fn session(root: &Path, id: &str, day: &str, input: i64) -> PathBuf {
    fs::create_dir_all(root).unwrap();
    let path = root.join(format!("{id}.jsonl"));
    let header = json!({"type":"session","version":3,"id":id,"title":"A title","cwd":"/repo","timestamp":format!("{day}T23:29:00Z")});
    fs::write(&path, format!("{header}\n")).unwrap();
    append(&path, day, input, 30);
    path
}

fn append(path: &Path, day: &str, input: i64, minute: u8) {
    let row = json!({"type":"message","timestamp":format!("{day}T23:{minute}:00Z"),
        "message":{"role":"assistant","model":"tm-fixture","provider":"local",
        "usage":{"input":input,"output":5,"cacheRead":0,"cacheWrite":0,"totalTokens":input+5}}});
    writeln!(OpenOptions::new().append(true).open(path).unwrap(), "{row}").unwrap();
}

fn prices(rate: u32) -> Value {
    json!({"models":{"tm-fixture":{"input_cost_per_token":rate,"output_cost_per_token":0}}})
}

fn settings(home: &Path, value: Value) {
    let dir = home.join(if cfg!(windows) {
        "AppData/Roaming/tokscale"
    } else {
        ".config/tokscale"
    });
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("settings.json"), value.to_string()).unwrap();
}

// As in tests/engine/parity.test.js, retain all accounting fields, including
// session timestamps. Only elapsed time and graph generation time vary.
fn comparable(mut report: Value) -> Value {
    if let Some(meta) = report.get_mut("meta") {
        assert!(meta
            .as_object_mut()
            .unwrap()
            .remove("generatedAt")
            .unwrap()
            .is_string());
    } else if let Some(windows) = report.get_mut("windows") {
        for window in windows.as_object_mut().unwrap().values_mut() {
            *window = comparable(window.take());
        }
    } else {
        let map = report.as_object_mut().unwrap();
        assert!(map.remove("processingTimeMs").unwrap().is_number());
        for key in ["sessions", "entries", "workspaces"] {
            if let Some(rows) = map.get_mut(key) {
                rows.as_array_mut().unwrap().sort_by_key(Value::to_string);
            }
        }
    }
    report
}

#[test]
fn alternating_requests_match_fresh_offline_processes() {
    let fixture = Fixture::new();
    let a = fixture.0.join("a");
    let b = fixture.0.join("b");
    let extra = fixture.0.join("extra");
    let day = "2026-01-01";
    session(&a.join(".pi/agent/sessions"), "first", day, 11);
    session(&b.join(".pi/agent/sessions"), "second", day, 23);
    session(&extra, "third", day, 41);
    let aliases = json!({"modelAliases":{"tm-fixture":"local-a"}});
    settings(&a, aliases.clone());
    settings(&b, json!({"defaultClients":["pi"]}));
    session(&fixture.0.join(".pi/agent/sessions"), "host", day, 89);
    for (home, name) in [(&fixture.0, "host-only"), (&b, "request-only")] {
        let cursor = home.join(".cursor");
        fs::create_dir_all(&cursor).unwrap();
        fs::write(
            cursor.join("mcp.json"),
            json!({"mcpServers":{(name):{}}}).to_string(),
        )
        .unwrap();
    }
    let mut server = fixture.serve();
    let group = "client,workspace,session,model";
    let first = json!({"id":1,"op":"report","params":{"offline":true,"home":a,"clients":["pi"],
        "groupBy":group,"bucketTimezone":"UTC","since":day,"until":day,"customPricing":prices(2)}});
    let flags = [
        "--json",
        "--client",
        "pi",
        "--group-by",
        group,
        "--bucket-timezone",
        "UTC",
        "--since",
        day,
        "--until",
        day,
    ];
    let expected = fixture.cli(&a, &flags, &prices(2));
    assert_eq!(expected["totalCost"], 22.0);
    assert_eq!(expected["entries"][0]["model"], "local-a");
    assert_eq!(expected["sessions"][0]["title"], "A title");
    assert_eq!(
        comparable(server.request(first.clone())["result"].take()),
        comparable(expected.clone())
    );

    let second = json!({"id":2,"op":"window","params":{"home":b,"clients":"pi,qodercn",
        "groupBy":"session,model","bucketTimezone":"Asia/Hong_Kong","customPricing":prices(3),
        "windows":[{"name":"early","until":day},{"name":"all"}]}});
    let windows = fixture.cli(
        &b,
        &[
            "--json",
            "--client",
            "pi,qodercn",
            "--group-by",
            "session,model",
            "--bucket-timezone",
            "Asia/Hong_Kong",
            "--window",
            "early::2026-01-01",
            "--window",
            "all::",
        ],
        &prices(3),
    );
    assert_eq!(windows["windows"]["early"]["totalInput"], 0);
    assert_eq!(windows["windows"]["all"]["totalCost"], 69.0);
    assert_eq!(
        comparable(server.request(second)["result"].take()),
        comparable(windows)
    );

    for (zone, date) in [("UTC", day), ("Asia/Hong_Kong", "2026-01-02")] {
        let graph = fixture.cli(&b, &["graph", "--bucket-timezone", zone], &prices(7));
        assert_eq!(graph["contributions"][0]["date"], date);
        assert_eq!(graph["summary"]["totalCost"], 161.0);
        assert_eq!(graph["mcpServers"], json!(["request-only"]));
        let request = json!({"id":zone,"op":"graph","params":{"home":b,"bucketTimezone":zone,"customPricing":prices(7)}});
        assert_eq!(
            comparable(server.request(request)["result"].take()),
            comparable(graph)
        );
    }
    let owned = json!({"id":"owned","op":"report","params":{"home":b,"clients":["qodercn"]}});
    let only_owned = fixture.cli(&b, &["--json", "--client", "qodercn"], &json!({}));
    assert_eq!(only_owned["totalInput"], 0);
    assert_eq!(
        comparable(server.request(owned)["result"].take()),
        comparable(only_owned)
    );

    let mut expanded = first.clone();
    expanded["params"]["extraScanPaths"] = json!({"pi":[extra]});
    expanded["params"]["sessionTitles"] = json!(false);
    let result = server.request(expanded)["result"].take();
    settings(
        &a,
        json!({"modelAliases":{"tm-fixture":"local-a"},"scanner":{"extraScanPaths":{"pi":[extra]}}}),
    );
    let mut reference = fixture.cli(&a, &flags, &prices(2));
    settings(&a, aliases);
    for row in reference["sessions"].as_array_mut().unwrap() {
        row.as_object_mut().unwrap().remove("title");
    }
    assert_eq!(result["totalInput"], 52);
    assert_eq!(comparable(result), comparable(reference));
    assert_eq!(
        comparable(server.request(first)["result"].take()),
        comparable(expected)
    );

    // Omitting home must return to the launch environment, including after
    // an explicit filter, timezone, aliases, extra paths and inline prices.
    let host = server.request(json!({"id":"host","op":"report","params":{"clients":"pi"}}));
    assert_eq!(host["result"]["totalInput"], 89);
    assert_eq!(host["result"]["totalCost"], 0.0);

    let unpriced = json!({"id":5,"op":"report","params":{"home":b,"window":"all::"}});
    let reference = fixture.cli(&b, &["--json", "--window", "all::"], &json!({}));
    assert_eq!(reference["windows"]["all"]["totalCost"], 0.0);
    assert_eq!(
        comparable(server.request(unpriced)["result"].take()),
        comparable(reference)
    );
}

#[test]
fn sable_reasoning_matches_the_cli_in_windowed_reports() {
    let fixture = Fixture::new();
    let home = fixture.0.join("sable-home");
    let root = home.join(".sable");
    fs::create_dir_all(&root).unwrap();
    let row = json!({
        "timestamp": "2026-10-10T12:00:00Z", "event_id": "turn", "session_id": "fixture",
        "provider": "openai", "model": "gpt-5",
        "usage": {"input_tokens": 40, "output_tokens": 30, "reasoning_tokens": 10, "total_tokens": 70}
    });
    fs::write(root.join("usage.jsonl"), format!("{row}\n")).unwrap();
    let expected = fixture.cli(
        &home,
        &["--json", "--client", "sable", "--window", "all::"],
        &json!({}),
    );
    assert_eq!(expected["windows"]["all"]["totalOutput"], 20);
    assert_eq!(expected["windows"]["all"]["totalReasoning"], 10);

    let mut server = fixture.serve();
    let mut reply = server.request(json!({"id":1,"op":"window","params":{
        "home":home,"clients":"sable","window":"all::"
    }}));
    assert_eq!(comparable(reply["result"].take()), comparable(expected));
    drop(server.child.stdin.take());
    server.exit();
}

#[test]
fn today_sees_appends_and_price_file_changes_without_restart() {
    let fixture = Fixture::new();
    let day = chrono::Utc::now().date_naive().to_string();
    let path = session(&fixture.0.join(".pi/agent/sessions"), "live", &day, 17);
    let mut server = fixture.serve();
    let params = json!({"clients":"pi","home":fixture.0,"today":true,"bucketTimezone":"UTC"});
    fs::create_dir_all(fixture.0.join("server")).unwrap();
    for (rate, total) in [(2, 17), (5, 50)] {
        fs::write(
            fixture.0.join("server/custom-pricing.json"),
            prices(rate).to_string(),
        )
        .unwrap();
        let result =
            server.request(json!({"id":rate,"op":"report","params":params}))["result"].take();
        assert_eq!(result["totalInput"], total);
        assert_eq!(result["totalCost"], f64::from(total * rate));
        let reference = fixture.cli(
            &fixture.0,
            &[
                "--json",
                "--client",
                "pi",
                "--today",
                "--bucket-timezone",
                "UTC",
            ],
            &prices(rate),
        );
        assert_eq!(comparable(result), comparable(reference));
        if rate == 2 {
            append(&path, &day, 33, 31);
        }
    }
}
