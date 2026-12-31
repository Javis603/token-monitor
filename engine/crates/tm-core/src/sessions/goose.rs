//! Goose session parser
//!
//! Parses session rows from Goose's SQLite sessions database:
//! - Primary: `~/.local/share/goose/sessions/sessions.db`
//! - macOS: `~/Library/Application Support/goose/sessions/sessions.db`
//! - Legacy Block/goose: `~/.local/share/Block/goose/sessions/sessions.db`
//! - Custom: `$GOOSE_PATH_ROOT/data/sessions/sessions.db`
//!
//! When `usage_ledger` exists, dated rows are dated by `created_timestamp`.
//! Carried-forward and other uncovered totals stay on `sessions.created_at`.
//! Both tables are read from one SQLite snapshot.

use super::utils::{
    open_readonly_sqlite_snapshot, resolved_provider, sqlite_for_each_row_on, timestamp_secs_to_ms,
};
use super::UnifiedMessage;
use crate::TokenBreakdown;
use serde::Deserialize;
use std::collections::HashMap;
use std::path::Path;

#[derive(Debug, Deserialize)]
struct GooseModelConfig {
    model_name: String,
}

fn parse_model_config(json: &str) -> Option<String> {
    let mut bytes = json.as_bytes().to_vec();
    let config: GooseModelConfig = simd_json::from_slice(&mut bytes).ok()?;
    let name = config.model_name.trim().to_string();
    if name.is_empty() {
        None
    } else {
        Some(name)
    }
}

fn parse_created_at(s: &str) -> f64 {
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
        return dt.timestamp_millis() as f64;
    }
    if let Ok(dt) = chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S") {
        return dt.and_utc().timestamp_millis() as f64;
    }
    if let Ok(date) = chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d") {
        return date
            .and_hms_opt(0, 0, 0)
            .unwrap_or_default()
            .and_utc()
            .timestamp_millis() as f64;
    }
    0.0
}

pub fn parse_goose_sqlite(db_path: &Path) -> Vec<UnifiedMessage> {
    let Some(conn) = open_readonly_sqlite_snapshot(db_path) else {
        return Vec::new();
    };

    let query = r#"
        SELECT
            id,
            model_config_json,
            provider_name,
            created_at,
            total_tokens,
            input_tokens,
            output_tokens,
            accumulated_total_tokens,
            accumulated_input_tokens,
            accumulated_output_tokens
        FROM sessions
        WHERE model_config_json IS NOT NULL
          AND TRIM(model_config_json) != ''
    "#;
    let ledger_query = r#"
        SELECT l.id, l.session_id, l.created_timestamp, l.model,
               l.input_tokens, l.output_tokens, l.total_tokens,
               s.model_config_json, s.provider_name, l.cost_source
        FROM usage_ledger l
        JOIN sessions s ON s.id = l.session_id
        WHERE (COALESCE(l.input_tokens, 0) != 0
            OR COALESCE(l.output_tokens, 0) != 0
            OR COALESCE(l.total_tokens, 0) != 0)
    "#;

    let mut messages = Vec::new();
    let mut ledger_all: HashMap<String, (i64, i64, i64)> = HashMap::new();
    let mut ledger_dated: HashMap<String, (i64, i64, i64)> = HashMap::new();

    let ledger_scan = sqlite_for_each_row_on(&conn, db_path, ledger_query, None, &mut |row| {
        let ledger_id: i64 = row.get(0)?;
        let session_id: String = row.get(1)?;
        let created_timestamp: i64 = row.get(2)?;
        let ledger_model: Option<String> = row.get(3)?;
        let input = row.get::<_, Option<i64>>(4)?.unwrap_or(0).max(0);
        let output = row.get::<_, Option<i64>>(5)?.unwrap_or(0).max(0);
        let total = row.get::<_, Option<i64>>(6)?.unwrap_or(0).max(0);
        let model_config_json: Option<String> = row.get(7)?;
        let provider_name: Option<String> = row.get(8)?;
        let cost_source: Option<String> = row.get(9)?;

        let entry = ledger_all.entry(session_id.clone()).or_insert((0, 0, 0));
        entry.0 = entry.0.saturating_add(input);
        entry.1 = entry.1.saturating_add(output);
        entry.2 = entry.2.saturating_add(total);

        let dated = created_timestamp > 0 && cost_source.as_deref() != Some("carried_forward");
        if !dated {
            return Ok(());
        }

        let model_id = ledger_model
            .as_deref()
            .map(str::trim)
            .filter(|model| !model.is_empty())
            .map(str::to_string)
            .or_else(|| model_config_json.as_deref().and_then(parse_model_config))
            .unwrap_or_else(|| "unknown".to_string());

        let entry = ledger_dated.entry(session_id.clone()).or_insert((0, 0, 0));
        entry.0 = entry.0.saturating_add(input);
        entry.1 = entry.1.saturating_add(output);
        entry.2 = entry.2.saturating_add(total);

        let billing_provider = provider_name.clone();
        let provider = resolved_provider(provider_name, &model_id, "goose");
        let mut msg = UnifiedMessage::new(
            "goose",
            model_id,
            provider,
            session_id.clone(),
            timestamp_secs_to_ms(created_timestamp as f64),
            TokenBreakdown {
                input,
                output,
                cache_read: 0,
                cache_write: 0,
                cache_write_1h: 0,
                reasoning: if total > input.saturating_add(output) {
                    (total - input - output).max(0)
                } else {
                    0
                },
            },
            0.0,
        )
        .with_billing(
            billing_provider.as_deref(),
            super::BillingIdentityOrigin::ExplicitRecord,
        );
        msg.dedup_key = Some(format!("{session_id}:ledger:{ledger_id}"));
        messages.push(msg);
        Ok(())
    });

    let subtract_ledger = ledger_scan.prepared();

    sqlite_for_each_row_on(&conn, db_path, query, Some("Goose session"), &mut |row| {
        let session_id: String = row.get(0)?;
        let model_config_json: Option<String> = row.get(1)?;
        let provider_name: Option<String> = row.get(2)?;
        let created_at: String = row.get(3)?;
        let total_tokens: Option<i64> = row.get(4)?;
        let input_tokens: Option<i64> = row.get(5)?;
        let output_tokens: Option<i64> = row.get(6)?;
        let accumulated_total_tokens: Option<i64> = row.get(7)?;
        let accumulated_input_tokens: Option<i64> = row.get(8)?;
        let accumulated_output_tokens: Option<i64> = row.get(9)?;

        let Some(model_config) = model_config_json.as_ref() else {
            return Ok(());
        };
        let Some(model_id) = parse_model_config(model_config) else {
            return Ok(());
        };

        let created_at_ts = parse_created_at(&created_at);

        let mut input = accumulated_input_tokens
            .or(input_tokens)
            .unwrap_or(0)
            .max(0);
        let mut output = accumulated_output_tokens
            .or(output_tokens)
            .unwrap_or(0)
            .max(0);
        let mut total = accumulated_total_tokens
            .or(total_tokens)
            .unwrap_or(0)
            .max(0);

        if subtract_ledger && ledger_all.contains_key(&session_id) {
            let (all_input, all_output, all_total) =
                ledger_all.get(&session_id).copied().unwrap_or((0, 0, 0));
            let (dated_input, dated_output, dated_total) =
                ledger_dated.get(&session_id).copied().unwrap_or((0, 0, 0));
            input = input.max(all_input).saturating_sub(dated_input);
            output = output.max(all_output).saturating_sub(dated_output);
            total = total.max(all_total).saturating_sub(dated_total);
        }

        if input == 0 && output == 0 && total == 0 {
            return Ok(());
        }

        let billing_provider = provider_name.clone();
        let provider = resolved_provider(provider_name, &model_id, "goose");
        let mut msg = UnifiedMessage::new(
            "goose",
            model_id,
            provider,
            session_id.clone(),
            timestamp_secs_to_ms(created_at_ts),
            TokenBreakdown {
                input,
                output,
                cache_read: 0,
                cache_write: 0,
                cache_write_1h: 0,
                // INFERRED, not a real field: Goose's schema has no reasoning
                // token column. We heuristically attribute any gap between the
                // reported total and (input + output) to reasoning. This is a
                // best-effort estimate, not a measured count.
                reasoning: if total > input.saturating_add(output) {
                    (total - input - output).max(0)
                } else {
                    0
                },
            },
            0.0,
        )
        .with_billing(
            billing_provider.as_deref(),
            super::BillingIdentityOrigin::ExplicitRecord,
        );
        msg.dedup_key = Some(session_id);
        messages.push(msg);
        Ok(())
    });

    messages
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::{params, Connection};
    use std::path::Path;

    const MODEL_JSON: &str = r#"{"model_name":"claude-sonnet-4-20250514","context_limit":200000}"#;
    const SESSION_TS: &str = "2026-07-01T12:34:56Z";
    const LEDGER_TS: i64 = 1_782_950_400;

    fn create_database(db_path: &Path) -> rusqlite::Connection {
        let conn = rusqlite::Connection::open(db_path).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY, model_config_json TEXT, provider_name TEXT,
                created_at TEXT, total_tokens INTEGER, input_tokens INTEGER, output_tokens INTEGER,
                accumulated_total_tokens INTEGER, accumulated_input_tokens INTEGER,
                accumulated_output_tokens INTEGER
            );
            INSERT INTO sessions VALUES
                ('resumed', '{"model_name":"openrouter/auto"}', 'openrouter',
                 '2026-09-15 03:00:00', 800, 650, 150, 1500, 1200, 300),
                ('legacy', '{"model_name":"claude-sonnet-4-20250514"}', 'anthropic',
                 '2026-09-16 03:00:00', 50, 40, 10, NULL, NULL, NULL);
            "#,
        )
        .unwrap();
        conn
    }

    #[test]
    fn ledger_dates_calls_and_keeps_only_uncovered_legacy_usage() {
        let temp_dir = tempfile::tempdir().unwrap();
        let db_path = temp_dir.path().join("sessions.db");
        let conn = create_database(&db_path);
        conn.execute_batch(
            r#"
            CREATE TABLE usage_ledger (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                created_timestamp INTEGER NOT NULL, model TEXT, input_tokens INTEGER,
                output_tokens INTEGER, total_tokens INTEGER, cache_read_tokens INTEGER,
                cache_write_tokens INTEGER, cost REAL, cost_source TEXT, is_compaction INTEGER DEFAULT 0
            );
            INSERT INTO usage_ledger (session_id, created_timestamp, model,
                                      input_tokens, output_tokens, total_tokens, cost_source)
            VALUES
                ('resumed', unixepoch('2026-12-01 02:00:00'), NULL, 400, 100, 500, 'carried_forward'),
                ('resumed', unixepoch('2026-12-01 03:00:00'), 'anthropic/claude-sonnet-4', 300, 75, 375, 'estimated'),
                ('resumed', unixepoch('2026-12-01 03:00:00'), NULL, 500, 125, 625, NULL);
            "#,
        )
        .unwrap();

        let messages = parse_goose_sqlite(&db_path);
        let on_december_1: Vec<_> = messages
            .iter()
            .filter(|msg| msg.timestamp == parse_created_at("2026-12-01 03:00:00") as i64)
            .collect();
        assert_eq!(on_december_1.len(), 2);
        assert_ne!(on_december_1[0].dedup_key, on_december_1[1].dedup_key);
        let routed = on_december_1
            .iter()
            .find(|msg| msg.model_id.as_ref() == "anthropic/claude-sonnet-4")
            .unwrap();
        assert_eq!(routed.provider_id.as_ref(), "openrouter");
        assert!(on_december_1
            .iter()
            .any(|msg| msg.model_id.as_ref() == "openrouter/auto"));
        assert_eq!(
            on_december_1
                .iter()
                .map(|msg| msg.tokens.total())
                .sum::<i64>(),
            1000
        );

        let old_usage = messages
            .iter()
            .find(|msg| msg.timestamp == parse_created_at("2026-09-15 03:00:00") as i64)
            .unwrap();
        assert_eq!(old_usage.tokens.total(), 500);
        assert_eq!(
            messages.iter().map(|msg| msg.tokens.total()).sum::<i64>(),
            1550
        );
    }

    #[test]
    fn database_without_ledger_keeps_legacy_counters_and_dates() {
        let temp_dir = tempfile::tempdir().unwrap();
        let db_path = temp_dir.path().join("sessions.db");
        create_database(&db_path);

        let messages = parse_goose_sqlite(&db_path);
        assert_eq!(messages.len(), 2);
        let resumed = messages
            .iter()
            .find(|msg| msg.session_id.as_ref() == "resumed")
            .unwrap();
        assert_eq!(
            resumed.timestamp,
            parse_created_at("2026-09-15 03:00:00") as i64
        );
        assert_eq!(resumed.tokens.total(), 1500);
        let legacy = messages
            .iter()
            .find(|msg| msg.session_id.as_ref() == "legacy")
            .unwrap();
        assert_eq!(legacy.tokens.total(), 50);
    }

    fn create_sessions_table(path: &Path) -> Connection {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions (
                id TEXT PRIMARY KEY, model_config_json TEXT, provider_name TEXT, created_at TEXT,
                total_tokens INTEGER, input_tokens INTEGER, output_tokens INTEGER,
                accumulated_total_tokens INTEGER, accumulated_input_tokens INTEGER,
                accumulated_output_tokens INTEGER
            );",
        )
        .unwrap();
        conn
    }

    fn create_goose_db(path: &Path) -> Connection {
        let conn = create_sessions_table(path);
        conn.execute_batch(
            "CREATE TABLE usage_ledger (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT, created_timestamp INTEGER, model TEXT,
                input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER,
                cost_source TEXT
            );",
        )
        .unwrap();
        conn
    }

    fn insert_session(conn: &Connection, id: &str, input: i64, output: i64, total: i64) {
        conn.execute(
            "INSERT INTO sessions (
                id, model_config_json, provider_name, created_at,
                total_tokens, input_tokens, output_tokens,
                accumulated_total_tokens, accumulated_input_tokens, accumulated_output_tokens
            ) VALUES (?1, ?2, 'anthropic', ?3, ?4, ?5, ?6, ?4, ?5, ?6)",
            params![id, MODEL_JSON, SESSION_TS, total, input, output],
        )
        .unwrap();
    }

    fn insert_ledger(
        conn: &Connection,
        session_id: &str,
        input: i64,
        output: i64,
        total: i64,
        cost_source: Option<&str>,
    ) {
        conn.execute(
            "INSERT INTO usage_ledger (
                session_id, created_timestamp, model,
                input_tokens, output_tokens, total_tokens, cost_source
            ) VALUES (?1, ?2, 'claude-sonnet-4-20250514', ?3, ?4, ?5, ?6)",
            params![session_id, LEDGER_TS, input, output, total, cost_source],
        )
        .unwrap();
    }

    fn by_key<'a>(messages: &'a [UnifiedMessage], key: &str) -> &'a UnifiedMessage {
        messages
            .iter()
            .find(|message| message.dedup_key.as_deref() == Some(key))
            .unwrap()
    }

    #[test]
    fn parse_goose_sqlite_returns_empty_for_missing_database() {
        let temp_dir = tempfile::tempdir().unwrap();
        let missing_db = temp_dir.path().join("missing.db");

        assert!(parse_goose_sqlite(&missing_db).is_empty());
    }

    #[test]
    fn dated_ledger_model_survives_missing_session_model() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("sessions.db");
        let conn = create_goose_db(&db_path);
        insert_session(&conn, "session", 100, 50, 150);
        conn.execute("UPDATE sessions SET model_config_json = NULL", [])
            .unwrap();
        insert_ledger(&conn, "session", 100, 50, 150, Some("estimated"));
        let rows = parse_goose_sqlite(&db_path);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].tokens.total(), 150);
        assert_eq!(rows[0].model_id.as_ref(), "claude-sonnet-4-20250514");
        assert_eq!(rows[0].timestamp, LEDGER_TS * 1000);
    }

    #[test]
    fn partial_ledger_keeps_uncovered_legacy_counters() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sessions.db");
        let conn = create_goose_db(&path);
        insert_session(&conn, "old", 200, 100, 310);
        conn.execute_batch(
            "UPDATE sessions SET accumulated_input_tokens=NULL,
            accumulated_output_tokens=NULL, accumulated_total_tokens=NULL",
        )
        .unwrap();
        insert_ledger(&conn, "old", 100, 50, 150, None);
        let messages = parse_goose_sqlite(&path);
        assert_eq!(messages.len(), 2);
        let residual = &by_key(&messages, "old").tokens;
        assert_eq!(
            (residual.input, residual.output, residual.reasoning),
            (100, 50, 10)
        );
    }

    #[test]
    fn ledger_rows_use_their_own_timestamp_and_uncovered_totals_stay_on_created_at() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("sessions.db");
        let conn = create_goose_db(&db_path);
        insert_session(&conn, "session-1", 200, 100, 300);
        insert_ledger(&conn, "session-1", 100, 50, 150, Some("estimated"));
        drop(conn);

        let messages = parse_goose_sqlite(&db_path);
        let dated = by_key(&messages, "session-1:ledger:1");
        let residual = by_key(&messages, "session-1");
        assert_eq!(messages.len(), 2);
        assert_eq!(dated.timestamp, 1_782_950_400_000);
        assert_eq!((dated.tokens.input, dated.tokens.output), (100, 50));
        assert_eq!(residual.timestamp, 1_782_909_296_000);
        assert_eq!((residual.tokens.input, residual.tokens.output), (100, 50));
    }

    #[test]
    fn parse_goose_sqlite_without_usage_ledger_table_uses_session_created_at() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("sessions.db");
        let conn = create_sessions_table(&db_path);
        insert_session(&conn, "session-1", 200, 100, 300);
        drop(conn);

        let messages = parse_goose_sqlite(&db_path);
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].dedup_key.as_deref(), Some("session-1"));
        assert_eq!(messages[0].timestamp, 1_782_909_296_000);
        assert_eq!(
            (messages[0].tokens.input, messages[0].tokens.output),
            (200, 100)
        );
    }

    #[test]
    fn test_parse_model_config_valid() {
        let json = r#"{"model_name":"claude-sonnet-4-20250514","context_limit":200000}"#;
        assert_eq!(
            parse_model_config(json),
            Some("claude-sonnet-4-20250514".to_string())
        );
    }

    #[test]
    fn test_parse_model_config_empty_name() {
        let json = r#"{"model_name":"  ","context_limit":200000}"#;
        assert_eq!(parse_model_config(json), None);
    }

    #[test]
    fn test_parse_model_config_invalid_json() {
        assert_eq!(parse_model_config("not json"), None);
    }

    #[test]
    fn test_timestamp_secs_to_ms() {
        assert_eq!(timestamp_secs_to_ms(1_700_000_000.0), 1_700_000_000_000);
        assert_eq!(timestamp_secs_to_ms(1_700_000_000_000.0), 1_700_000_000_000);
    }

    #[test]
    fn test_parse_created_at_rfc3339() {
        let ts = parse_created_at("2026-04-14T16:18:53Z");
        assert!(ts > 0.0);
    }

    #[test]
    fn test_parse_created_at_sqlite_timestamp() {
        let ts = parse_created_at("2026-04-14 16:18:53");
        assert!(ts > 0.0);
        let expected =
            chrono::NaiveDateTime::parse_from_str("2026-04-14 16:18:53", "%Y-%m-%d %H:%M:%S")
                .unwrap()
                .and_utc()
                .timestamp_millis() as f64;
        assert_eq!(ts, expected);
    }

    #[test]
    fn test_parse_created_at_date_only() {
        let ts = parse_created_at("2026-04-14");
        assert!(ts > 0.0);
    }

    #[test]
    fn test_parse_created_at_invalid() {
        assert_eq!(parse_created_at("not a date"), 0.0);
    }
}
