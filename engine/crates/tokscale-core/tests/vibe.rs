mod common;

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use tokscale_core::pricing::{litellm::ModelPricing, PricingService};
use tokscale_core::scanner::ScannerSettings;
use tokscale_core::sessions::vibe::parse_vibe_file;
use tokscale_core::{
    parse_local_clients, parse_local_unified_messages_with_pricing_uncached, ClientId,
    LocalParseOptions,
};

const SESSION_ID: &str = "019e1e27-6f8e-73cb-b0eb-78da684e5111";

fn write_vibe_session(home: &Path, session_name: &str, meta_json: &str) -> PathBuf {
    let session_dir = home.join(".vibe/logs/session").join(session_name);
    fs::create_dir_all(&session_dir).unwrap();
    let meta_path = session_dir.join("meta.json");
    fs::write(&meta_path, meta_json).unwrap();
    meta_path
}

fn vibe_options(home: &Path) -> LocalParseOptions {
    LocalParseOptions {
        home_dir: Some(home.to_str().unwrap().to_string()),
        use_env_roots: false,
        clients: Some(vec!["vibe".to_string()]),
        since: None,
        until: None,
        year: None,
        scanner_settings: ScannerSettings::default(),
    }
}

fn make_pricing_service() -> PricingService {
    let mut litellm_data = HashMap::new();
    litellm_data.insert(
        "mistralai/codestral-2501".to_string(),
        ModelPricing {
            input_cost_per_token: Some(0.0000003),
            output_cost_per_token: Some(0.0000009),
            cache_read_input_token_cost: Some(0.0000001),
            ..Default::default()
        },
    );
    // Mistral's published Medium rate, so an unpinned session that resolves to
    // the default alias has a row to price against.
    litellm_data.insert(
        "mistralai/mistral-medium-latest".to_string(),
        ModelPricing {
            input_cost_per_token: Some(0.0000015),
            output_cost_per_token: Some(0.0000075),
            cache_read_input_token_cost: Some(0.00000015),
            ..Default::default()
        },
    );
    PricingService::new(litellm_data, HashMap::new())
}

#[test]
fn test_vibe_parser_extracts_tokens_and_metadata() {
    let home_dir = common::temp_home();
    let home = home_dir.path();
    let workspace = home.join("my-cool-project");
    fs::create_dir_all(&workspace).unwrap();
    let root = workspace.to_string_lossy().replace('\\', "/");

    let meta_json = format!(
        r#"{{
            "session_id": "{SESSION_ID}",
            "start_time": "2026-10-10T08:00:00Z",
            "end_time": "2026-10-10T08:05:00Z",
            "title": "Build a parser for Vibe",
            "origin_directory": "{root}",
            "environment": {{
                "working_directory": "{root}"
            }},
            "config": {{
                "active_model": "codestral-latest"
            }},
            "stats": {{
                "steps": 4,
                "session_prompt_tokens": 12000,
                "session_completion_tokens": 1500,
                "session_cached_tokens": 4000
            }}
        }}"#
    );

    let path = write_vibe_session(home, "session_20261010_080000_abc123", &meta_json);
    let messages = parse_vibe_file(&path);

    assert_eq!(messages.len(), 1);
    let message = &messages[0];
    assert_eq!(message.client, "vibe");
    assert_eq!(message.session_id, SESSION_ID);
    assert_eq!(message.model_id, "codestral-latest");
    assert_eq!(message.provider_id, "mistralai");
    assert_eq!(message.tokens.input, 8000); // 12000 - 4000
    assert_eq!(message.tokens.output, 1500);
    assert_eq!(message.tokens.cache_read, 4000);
    assert_eq!(message.message_count, 4);
    assert_eq!(
        message.session_title.as_deref(),
        Some("Build a parser for Vibe")
    );
    assert_eq!(message.workspace_label.as_deref(), Some("my-cool-project"));
}

#[test]
fn test_vibe_legacy_format_and_zero_usage() {
    let home_dir = common::temp_home();
    let home = home_dir.path();

    let legacy_file = home
        .join(".vibe/logs/session")
        .join("session_20260901_102030.json");
    fs::create_dir_all(legacy_file.parent().unwrap()).unwrap();

    let legacy_json = r#"{
        "metadata": {
            "session_id": "legacy-session-42",
            "start_time": "2026-09-01T10:20:30Z",
            "active_model": "mistral-large-latest",
            "stats": {
                "steps": 2,
                "session_prompt_tokens": 5000,
                "session_completion_tokens": 800,
                "session_cached_tokens": 1000
            }
        },
        "messages": []
    }"#;
    fs::write(&legacy_file, legacy_json).unwrap();

    let messages = parse_vibe_file(&legacy_file);
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].session_id, "legacy-session-42");
    assert_eq!(messages[0].tokens.input, 4000);
    assert_eq!(messages[0].tokens.output, 800);
    assert_eq!(messages[0].tokens.cache_read, 1000);

    // Zero usage session should produce 0 messages
    let zero_file = home.join(".vibe/logs/session/zero/meta.json");
    fs::create_dir_all(zero_file.parent().unwrap()).unwrap();
    let zero_json = r#"{
        "session_id": "zero-session",
        "stats": {
            "session_prompt_tokens": 0,
            "session_completion_tokens": 0,
            "session_cached_tokens": 0
        }
    }"#;
    fs::write(&zero_file, zero_json).unwrap();
    assert!(parse_vibe_file(&zero_file).is_empty());
}

#[tokio::test]
async fn test_vibe_end_to_end_discovers_sessions_and_reports_counts() {
    let home_dir = common::temp_home();
    let home = home_dir.path();

    let meta_json = r#"{
        "session_id": "sess-end-to-end",
        "start_time": "2026-10-10T10:00:00Z",
        "end_time": "2026-10-10T10:10:00Z",
        "config": {
            "active_model": "mistral-small-latest"
        },
        "stats": {
            "steps": 5,
            "session_prompt_tokens": 10000,
            "session_completion_tokens": 2000,
            "session_cached_tokens": 2500
        }
    }"#;

    write_vibe_session(home, "session_20261010_100000_123456", meta_json);

    let pricing = make_pricing_service();
    let messages =
        parse_local_unified_messages_with_pricing_uncached(vibe_options(home), Some(&pricing))
            .await
            .unwrap();

    assert_eq!(messages.len(), 1);
    let msg = &messages[0];
    assert_eq!(msg.client, "vibe");
    assert_eq!(msg.session_id, "sess-end-to-end");
    assert_eq!(msg.model_id, "mistral-small-latest");
    assert_eq!(msg.provider_id, "mistralai");
    assert_eq!(msg.tokens.input, 7500); // 10000 - 2500
    assert_eq!(msg.tokens.output, 2000);
    assert_eq!(msg.tokens.cache_read, 2500);

    let parsed = parse_local_clients(vibe_options(home)).unwrap();
    assert_eq!(parsed.counts.get(ClientId::Vibe), 5);
    assert_eq!(
        parsed
            .messages
            .iter()
            .filter(|message| message.client == "vibe")
            .count(),
        1
    );
}

#[tokio::test]
async fn test_vibe_unified_layout_end_to_end_discovers_journal_usage() {
    let home_dir = common::temp_home();
    let home = home_dir.path();

    // Unified session store: `meta.json` has no `stats` block; usage lives in
    // the sibling `journal/*.jsonl` as per-LLM-call `completion_succeeded`
    // action results.
    let meta_json = r#"{
        "session_id": "sess-unified-e2e",
        "start_time": "2026-11-29T18:30:22Z",
        "end_time": "2026-11-29T18:36:34Z",
        "title": "Unified layout session",
        "config": {
            "active_model": "mistral-small-latest"
        }
    }"#;

    let meta_path = write_vibe_session(
        home,
        "unified/02319c03-8ba2-c2ba-9b18-713e5bde0ddd",
        meta_json,
    );
    let journal_dir = meta_path.parent().unwrap().join("journal");
    fs::create_dir_all(&journal_dir).unwrap();
    fs::write(
        journal_dir.join("0000000000000001.jsonl"),
        concat!(
            "{\"type\":\"action_result\",\"payload\":{\"result\":{\"type\":\"completion_succeeded\",\"result\":{\"usage\":{\"input_tokens\":12000,\"output_tokens\":1500,\"cached_input_tokens\":2500,\"cache_write_tokens\":0,\"reasoning_tokens\":500,\"total_tokens\":13500}}}}}\n",
            "{\"type\":\"action_result\",\"payload\":{\"result\":{\"type\":\"completion_succeeded\",\"result\":{\"usage\":{\"input_tokens\":8000,\"output_tokens\":700,\"cached_input_tokens\":6000,\"cache_write_tokens\":0,\"reasoning_tokens\":100,\"total_tokens\":8700}}}}}\n",
        ),
    )
    .unwrap();

    let pricing = make_pricing_service();
    let messages =
        parse_local_unified_messages_with_pricing_uncached(vibe_options(home), Some(&pricing))
            .await
            .unwrap();

    assert_eq!(messages.len(), 1);
    let msg = &messages[0];
    assert_eq!(msg.client, "vibe");
    assert_eq!(msg.session_id, "sess-unified-e2e");
    assert_eq!(msg.model_id, "mistral-small-latest");
    assert_eq!(msg.provider_id, "mistralai");
    // 20000 raw input - 8500 cached
    assert_eq!(msg.tokens.input, 11500);
    // 2200 raw output - 600 reasoning
    assert_eq!(msg.tokens.output, 1600);
    assert_eq!(msg.tokens.cache_read, 8500);
    assert_eq!(msg.tokens.reasoning, 600);
    // Buckets sum back to the journal's totals: 13500 + 8700.
    assert_eq!(msg.tokens.total(), 22200);
    assert_eq!(msg.message_count, 2);
    assert_eq!(msg.session_title.as_deref(), Some("Unified layout session"));

    let parsed = parse_local_clients(vibe_options(home)).unwrap();
    assert_eq!(parsed.counts.get(ClientId::Vibe), 2);
}

#[test]
fn test_vibe_empty_origin_directory_falls_back_to_environment_working_directory() {
    let dir = tempfile::tempdir().unwrap();
    let meta_file = dir.path().join("meta.json");

    let json = r#"{
        "session_id": "sess-empty-origin",
        "origin_directory": "   ",
        "environment": {
            "working_directory": "/home/ubuntu/workspace"
        },
        "stats": {
            "session_prompt_tokens": 100,
            "session_completion_tokens": 50
        }
    }"#;
    fs::write(&meta_file, json).unwrap();

    let msgs = parse_vibe_file(&meta_file);
    assert_eq!(msgs.len(), 1);
    assert_eq!(
        msgs[0].workspace_key.as_deref(),
        Some("/home/ubuntu/workspace")
    );
    assert_eq!(msgs[0].dedup_key.as_deref(), Some("vibe:sess-empty-origin"));
}

#[tokio::test]
async fn test_vibe_deduplicates_duplicate_session_copies() {
    let home_dir = common::temp_home();
    let home = home_dir.path();

    let meta_json = r#"{
        "session_id": "sess-duplicate",
        "start_time": "2026-10-10T10:00:00Z",
        "config": { "active_model": "mistral-small-latest" },
        "stats": {
            "steps": 2,
            "session_prompt_tokens": 1000,
            "session_completion_tokens": 100
        }
    }"#;

    write_vibe_session(home, "session_20261010_100000_original", meta_json);
    write_vibe_session(home, "session_20261010_100000_copy", meta_json);

    let pricing = make_pricing_service();
    let messages =
        parse_local_unified_messages_with_pricing_uncached(vibe_options(home), Some(&pricing))
            .await
            .unwrap();

    assert_eq!(
        messages.len(),
        1,
        "identical session copies must be deduplicated"
    );
    assert_eq!(messages[0].session_id, "sess-duplicate");
    assert_eq!(
        messages[0].dedup_key.as_deref(),
        Some("vibe:sess-duplicate")
    );

    let parsed = parse_local_clients(vibe_options(home)).unwrap();
    assert_eq!(parsed.messages.len(), 1);
}

/// A session that was never pinned with `/model` records
/// `config.active_model: ""` — upstream's `UNPINNED_ACTIVE_MODEL` sentinel for
/// "follow the configured default", and the state every session starts in. The
/// empty string must not survive as the model id: it blanks the Model column
/// and matches no pricing row, so the session would be counted with tokens but
/// priced at zero.
#[tokio::test]
async fn test_vibe_unpinned_session_resolves_configured_model_and_prices_it() {
    let home_dir = common::temp_home();
    let home = home_dir.path();

    let meta_json = r#"{
        "session_id": "sess-unpinned",
        "start_time": "2026-10-16T08:11:55.873982+00:00",
        "end_time": "2026-10-16T08:11:55.986988+00:00",
        "config": {
            "active_model": "",
            "models": {
                "mistral-medium-3.5": {
                    "name": "mistral-vibe-cli-latest",
                    "provider": "mistral",
                    "alias": "mistral-medium-3.5",
                    "display_name": "Mistral Medium 3.5",
                    "input_price": 1.5,
                    "output_price": 7.5,
                    "cached_input_price": 0.15
                }
            }
        },
        "stats": {
            "steps": 3,
            "session_prompt_tokens": 10000,
            "session_completion_tokens": 1000,
            "session_cached_tokens": 2000
        }
    }"#;

    let path = write_vibe_session(home, "session_20261016_081155_unpinne", meta_json);
    let messages = parse_vibe_file(&path);
    assert_eq!(messages.len(), 1);
    assert_eq!(
        messages[0].model_id, "mistral-medium-3.5",
        "an unpinned session must resolve to its configured model alias, not \"\""
    );
    assert_eq!(messages[0].tokens.input, 8000);
    assert_eq!(messages[0].tokens.cache_read, 2000);

    // An empty model id matches no pricing row at all, so the whole session
    // would be reported free. A resolved alias reaches the lookup chain.
    let pricing = make_pricing_service();
    let priced =
        parse_local_unified_messages_with_pricing_uncached(vibe_options(home), Some(&pricing))
            .await
            .unwrap();
    assert_eq!(priced.len(), 1);
    assert_eq!(priced[0].model_id, "mistral-medium-3.5");
    assert!(
        !priced[0].model_id.is_empty(),
        "an empty model id prices the session at zero and blanks the Model column"
    );
}

/// With nothing pinned and no `config.models` table to read, the published
/// default alias stands in: a blank model id is never a valid attribution.
#[test]
fn test_vibe_unpinned_session_without_model_table_uses_default_alias() {
    let dir = tempfile::tempdir().unwrap();
    let meta_file = dir.path().join("meta.json");
    fs::write(
        &meta_file,
        r#"{
            "session_id": "sess-no-models",
            "config": { "active_model": "   " },
            "stats": {
                "session_prompt_tokens": 500,
                "session_completion_tokens": 50
            }
        }"#,
    )
    .unwrap();

    let messages = parse_vibe_file(&meta_file);
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].model_id, "mistral-medium-latest");
    assert_eq!(messages[0].provider_id, "mistralai");
}

/// The session directory holds two siblings that are not sessions: the shared
/// index `.session_index.json` and the atomic-write temporaries upstream names
/// `tmp<random>.json.tmp`. Neither carries the `session_` prefix the first
/// implementation keyed its exclusions on, so both have to be refused by dot
/// and suffix instead.
#[test]
fn test_vibe_scanner_skips_index_and_atomic_write_temporaries() {
    let home_dir = common::temp_home();
    let home = home_dir.path();
    let root = home.join(".vibe/logs/session");
    fs::create_dir_all(&root).unwrap();

    // Real sibling names from upstream: session_index.py:19 and the
    // NamedTemporaryFile(suffix=".json.tmp") / prefix=".session_index." writes.
    fs::write(root.join(".session_index.json"), "{}").unwrap();
    fs::write(root.join(".session_index.abc123.tmp"), "{}").unwrap();
    fs::write(root.join("tmpa1b2c3.json.tmp"), "{}").unwrap();

    let session_meta = r#"{
        "session_id": "sess-real",
        "config": { "active_model": "mistral-small-latest" },
        "stats": { "session_prompt_tokens": 10, "session_completion_tokens": 1 }
    }"#;
    write_vibe_session(home, "session_20261016_090000_real0001", session_meta);

    // A legacy flat file keeps being discovered, including under a custom
    // `session_logging.session_prefix` (upstream's default is `session`, but a
    // subagent's prefix is its agent name).
    fs::write(
        root.join("explorer_20260101_010101.json"),
        r#"{"metadata":{"session_id":"legacy-prefixed","active_model":"mistral-small-latest","stats":{"session_prompt_tokens":77,"session_completion_tokens":7}},"messages":[]}"#,
    )
    .unwrap();

    let files = tokscale_core::scanner::scan_directory(root.to_str().unwrap(), "vibe-session");
    let names: Vec<String> = files
        .iter()
        .map(|path| path.file_name().unwrap().to_string_lossy().into_owned())
        .collect();

    assert!(
        names.iter().any(|name| name == "meta.json"),
        "real session meta.json must be scanned, got {names:?}"
    );
    assert!(
        names
            .iter()
            .any(|name| name == "explorer_20260101_010101.json"),
        "legacy flat session under a custom prefix must be scanned, got {names:?}"
    );
    for refused in [
        ".session_index.json",
        ".session_index.abc123.tmp",
        "tmpa1b2c3.json.tmp",
    ] {
        assert!(
            !names.iter().any(|name| name == refused),
            "{refused} is not a session transcript, got {names:?}"
        );
    }

    let parsed = parse_local_clients(vibe_options(home)).unwrap();
    assert_eq!(
        parsed
            .messages
            .iter()
            .filter(|message| message.client == "vibe")
            .count(),
        2,
        "one real session plus one legacy session"
    );
}

fn write_journal(path: &Path, events: &[serde_json::Value]) {
    let mut lines = events.iter().map(ToString::to_string).collect::<Vec<_>>();
    // A still-being-written record must not hide the preceding completions.
    lines.push("{".into());
    fs::write(path, lines.join("\n")).unwrap();
}

fn completion(sequence: u64, action: &str, time: u64) -> serde_json::Value {
    serde_json::json!({
        "type": "core_input",
        "sequence": sequence,
        "payload": {
            "input": {
                "determinism": {"time_unix_ms": time},
                "command": {
                    "type": "completion_succeeded",
                    "action_id": action,
                    "result": {"usage": {
                        "input_tokens": 1200, "output_tokens": 200, "total_tokens": 1400,
                        "cached_input_tokens": 1000, "cache_write_tokens": 20, "reasoning_tokens": 50
                    }}
                }
            }
        }
    })
}

fn projection(sequence: u64, date: u64, calls: u64) -> serde_json::Value {
    serde_json::json!({
        "type": "projection_delta", "sequence": sequence,
        "payload": {"delta": [{"op": "set_envelope", "state": {"session": {
            "updatedAt": date,
            "tokenUsage": {"inputTokens": 1200*calls, "outputTokens": 200*calls,
                "cachedInputTokens": 1000*calls, "totalTokens": 1400*calls}
        }}}]}
    })
}

#[tokio::test]
async fn unified_journal_splits_tokens_and_deduplicates_legacy_and_replay() {
    let home = common::temp_home();
    let root = home.path();
    let date = 1795924800000;
    let session = format!("unified/{SESSION_ID}");
    let meta = serde_json::json!({
        "session_id": SESSION_ID,
        "config": {"active_model": "", "model_name": "codestral-latest"}
    });
    let meta_path = write_vibe_session(root, &session, &meta.to_string());
    let journal = meta_path.parent().unwrap().join("journal");
    fs::create_dir(&journal).unwrap();
    write_vibe_session(
        root,
        "session_legacy",
        &serde_json::json!({
            "session_id": SESSION_ID,
            "stats": {"steps": 5, "session_prompt_tokens": 1200, "session_completion_tokens": 200,
                "session_cached_tokens": 1000}
        })
        .to_string(),
    );
    let first = projection(2, date, 1);
    write_journal(
        &journal.join("0000000000000001.jsonl"),
        &[completion(1, "discarded-retry", date), first.clone()],
    );
    write_journal(
        &journal.join("0000000000000002.jsonl"),
        &[first, projection(3, date + 86_400_000, 2)],
    );
    let last_segment = journal.join("0000000000000002.jsonl");
    let partial = projection(4, date + 86_400_000, 3);
    let complete = fs::read_to_string(&last_segment).unwrap();
    let prefix = complete.strip_suffix('{').unwrap();
    fs::write(last_segment, format!("{prefix}{partial}")).unwrap();
    let pricing = make_pricing_service();
    for _ in 0..2 {
        let mut rows =
            parse_local_unified_messages_with_pricing_uncached(vibe_options(root), Some(&pricing))
                .await
                .unwrap();
        rows.sort_by_key(|row| row.timestamp);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows.iter().map(|row| row.message_count).sum::<i32>(), 5);
        for (index, row) in rows.iter().enumerate() {
            assert_eq!(row.model_id, "codestral-latest");
            assert_eq!(row.timestamp, (date + index as u64 * 86_400_000) as i64);
            assert_eq!(row.tokens.input, 200);
            assert_eq!(row.tokens.output, 200);
            assert_eq!(row.tokens.cache_read, 1000);
            assert_eq!(row.tokens.cache_write, 0);
            assert_eq!(row.tokens.reasoning, 0);
            assert_eq!(row.tokens.total(), 1400);
        }
        assert_eq!(
            parse_local_clients(vibe_options(root))
                .unwrap()
                .counts
                .get(ClientId::Vibe),
            5
        );
    }
}

#[tokio::test]
async fn unified_snapshot_replaces_covered_journal_and_survives_rotation_without_meta() {
    let home = common::temp_home();
    let root = home.path();
    let base = root.join(".vibe/logs/session/unified").join(SESSION_ID);
    let journal = base.join("journal");
    let generation = base.join("generations/0000000000000001");
    fs::create_dir_all(&journal).unwrap();
    fs::create_dir_all(&generation).unwrap();
    let date = 1795924800000_u64;
    let tail_date = date + 86_400_000;
    let covered = journal.join("0000000000000001.jsonl");
    write_journal(&covered, &[projection(1, date, 1)]);
    write_journal(
        &journal.join("0000000000000002.jsonl"),
        &[projection(2, tail_date, 2)],
    );
    write_journal(
        &journal.join("0000000000000003.jsonl"),
        &[projection(3, tail_date, 3)],
    );
    fs::write(
        base.join("CURRENT"),
        serde_json::json!({"generation": "0000000000000001", "snapshot_sequence": 1,
            "session_id": SESSION_ID})
        .to_string(),
    )
    .unwrap();
    fs::write(
        generation.join("projection-state.json"),
        serde_json::json!({"session_id": SESSION_ID, "snapshot_sequence": 1,
            "snapshot": {"session": {"id": SESSION_ID, "createdAt": date, "title": "Fixture",
                "tokenUsage": {"inputTokens": 1200, "outputTokens": 200, "totalTokens": 1400,
                    "cachedInputTokens": 1000}
            }}
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        generation.join("runtime-state.json"),
        r#"{"session_metadata":{"active_model":"codestral-latest","cwd":"/fixture/repo"}}"#,
    )
    .unwrap();

    let pricing = make_pricing_service();
    for day in 0..3 {
        if day == 1 {
            let next_generation = base.join("generations/0000000000000002");
            fs::create_dir(&next_generation).unwrap();
            let mut next: serde_json::Value = serde_json::from_str(
                &fs::read_to_string(generation.join("projection-state.json")).unwrap(),
            )
            .unwrap();
            next["snapshot_sequence"] = 2.into();
            next["snapshot"]["session"]["tokenUsage"] = projection(2, tail_date, 2)["payload"]
                ["delta"][0]["state"]["session"]["tokenUsage"]
                .clone();
            fs::write(
                next_generation.join("projection-state.json"),
                next.to_string(),
            )
            .unwrap();
            fs::copy(
                generation.join("runtime-state.json"),
                next_generation.join("runtime-state.json"),
            )
            .unwrap();
            fs::write(
                base.join("CURRENT"),
                serde_json::json!({"generation": "0000000000000002",
                "snapshot_sequence": 2, "session_id": SESSION_ID})
                .to_string(),
            )
            .unwrap();
            write_journal(&journal.join("0000000000000003.jsonl"), &[]);
        }
        if day == 2 {
            fs::remove_file(&covered).unwrap();
        }
        let rows =
            parse_local_unified_messages_with_pricing_uncached(vibe_options(root), Some(&pricing))
                .await
                .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows.iter().map(|row| row.tokens.total()).sum::<i64>(), 2800);
        assert_eq!(
            rows.iter().map(|row| row.tokens.cache_read).sum::<i64>(),
            2000
        );
        assert!(rows.iter().any(|row| row.timestamp == tail_date as i64));
        for row in rows {
            assert_eq!(row.model_id, "codestral-latest");
            assert_eq!(row.session_title.as_deref(), Some("Fixture"));
            assert!(row.workspace_key.is_some());
        }
    }
}
