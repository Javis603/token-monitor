mod common;

use std::fs::{self, OpenOptions};
use std::io::{Seek, SeekFrom, Write};

use tm_core::{
    parse_local_unified_messages_with_pricing, parse_local_unified_messages_with_pricing_uncached,
    scanner::ScannerSettings, LocalParseOptions,
};

fn usage(n: u32) -> String {
    format!(
        "{}\n",
        serde_json::json!({
            "timestamp": format!("2026-10-01T10:00:{n:02}Z"),
            "type": "event_msg",
            "payload": {"type": "token_count", "info": {
                "total_token_usage": {"input_tokens": 10 * n, "output_tokens": 2 * n},
                "last_token_usage": {"input_tokens": 10, "output_tokens": 2}
            }}
        })
    )
}

#[tokio::test]
async fn live_rollout_matches_clean_parse_through_appends_repairs_and_rotation() {
    let home = common::temp_home();
    let config = home.path().join("config");
    let _env = common::EnvGuard::set(&[("TOKSCALE_CONFIG_DIR", config.as_os_str())]);
    let root = home.path().join(".codex/sessions");
    fs::create_dir_all(&root).unwrap();
    let path = root.join("rollout.jsonl");
    let options = || LocalParseOptions {
        home_dir: Some(home.path().to_str().unwrap().to_owned()),
        use_env_roots: false,
        clients: Some(vec!["codex".to_string()]),
        since: None,
        until: None,
        year: None,
        scanner_settings: ScannerSettings::default(),
    };
    let check = |count: usize| async move {
        let warm = parse_local_unified_messages_with_pricing(options(), None)
            .await
            .unwrap();
        let clean = parse_local_unified_messages_with_pricing_uncached(options(), None)
            .await
            .unwrap();
        assert_eq!(warm, clean);
        assert_eq!(warm.len(), count);
    };
    let header = |model| {
        format!(
            "{}\n",
            serde_json::json!({
                "type":"turn_context","payload":{"model":model}
            })
        )
    };
    let output = serde_json::json!({
        "type": "response_item",
        "payload": {"type": "function_call_output", "output": "x".repeat(300 * 1024)}
    });
    let prefix = format!("{}{output}\n{}", header("gpt-5.4"), usage(1));
    fs::write(&path, &prefix).unwrap();
    check(1).await;
    let mut writer = OpenOptions::new().append(true).open(&path).unwrap();
    for n in 2..=4 {
        writer.write_all(usage(n).as_bytes()).unwrap();
        check(n as usize).await;
    }
    let row = usage(5);
    writer.write_all(&row.as_bytes()[..40]).unwrap();
    check(4).await;
    writer.write_all(&row.as_bytes()[40..]).unwrap();
    check(5).await;

    let mut editor = OpenOptions::new().write(true).open(&path).unwrap();
    editor.write_all(header("gpt-5.5").as_bytes()).unwrap();
    writer.write_all(usage(6).as_bytes()).unwrap();
    check(6).await;
    let last = usage(6);
    let revised = last.replace("10:00:06", "10:00:16");
    editor.seek(SeekFrom::End(-(last.len() as i64))).unwrap();
    editor.write_all(revised.as_bytes()).unwrap();
    writer.write_all(usage(7).as_bytes()).unwrap();
    check(7).await;
    editor.set_len(prefix.len() as u64).unwrap();
    check(1).await;
    drop(editor);
    drop(writer);
    let stamp = path.metadata().unwrap().modified().unwrap();
    fs::rename(&path, home.path().join("rotated")).unwrap();
    fs::write(&path, &prefix).unwrap();
    OpenOptions::new()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    check(1).await;
}
