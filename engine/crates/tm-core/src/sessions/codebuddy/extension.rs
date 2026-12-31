//! Extension logs own usage. The VS Code store can supply a missing model,
//! but must never create a second usage row or enter the log's file cache.

use super::{concrete, concrete_model, UnifiedMessage};
use crate::provider_identity;
use crate::sessions::SharedStr;
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use walkdir::WalkDir;

#[derive(Deserialize)]
struct Conversation {
    // Only requests carry the links. Skip the separate message ordering list.
    requests: Vec<Value>,
}

fn trace_id(record: &Value) -> Option<&str> {
    record["traceId"]
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty())
}

#[derive(Deserialize)]
struct Message {
    #[serde(default)]
    extra: Value,
}

fn read_extra(dir: &Path, id: &str) -> Value {
    // IDs come from an untrusted index. Only open a sibling message file.
    if id.is_empty() || id.contains(['/', '\\', ':']) {
        return Value::Null;
    }
    let path = dir.join(format!("{id}.json"));
    let Some(record) = std::fs::read(path)
        .ok()
        .and_then(|data| serde_json::from_slice::<Message>(&data).ok())
    else {
        return Value::Null;
    };
    match record.extra {
        Value::String(json) => serde_json::from_str(&json).unwrap_or_default(),
        extra => extra,
    }
}

#[derive(Default)]
struct MissingModels<'a> {
    traces: HashMap<SharedStr, Vec<&'a mut UnifiedMessage>>,
    outputs: HashSet<i64>,
}

impl<'a> MissingModels<'a> {
    fn from_rows(messages: &'a mut [UnifiedMessage]) -> Self {
        let mut missing = MissingModels::default();
        for row in messages {
            if !concrete(row.model_id.trim())
                && row
                    .dedup_key
                    .as_deref()
                    .is_some_and(|key| key.starts_with("codebuddy:extension-log:"))
            {
                missing.outputs.insert(row.tokens.output);
                missing
                    .traces
                    .entry(row.session_id.clone())
                    .or_default()
                    .push(row);
            }
        }
        missing
    }

    fn resolve_conversation(&mut self, index: &Conversation, mut read: impl FnMut(&str) -> Value) {
        let mut extras = HashMap::new();
        for request in &index.requests {
            if self.traces.is_empty() {
                break;
            }
            let usage = &request["usage"];
            let mut trace = trace_id(request)
                .or_else(|| {
                    request["id"]
                        .as_str()
                        .filter(|id| self.traces.contains_key(*id))
                })
                .map(str::to_owned);
            // Reject unrelated requests before opening message files. Counts
            // alone are never evidence of identity; require the trace below.
            if trace.is_none()
                && usage["outputTokens"]
                    .as_i64()
                    .is_some_and(|n| !self.outputs.contains(&n))
            {
                continue;
            }
            let mut resolved = concrete_model([
                &request["model"],
                &request["modelId"],
                &usage["model"],
                &usage["modelId"],
                &request["modelName"],
                &usage["modelName"],
            ])
            .map(str::to_owned);
            for id in request["messages"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                if trace
                    .as_deref()
                    .is_some_and(|t| resolved.is_some() || !self.traces.contains_key(t))
                {
                    break;
                }
                let extra = extras.entry(id).or_insert_with(|| read(id));
                trace = trace
                    .or_else(|| trace_id(extra).map(str::to_owned))
                    .or_else(|| self.traces.contains_key(id).then(|| id.to_owned()));
                resolved = resolved.or_else(|| {
                    concrete_model([&extra["modelId"], &extra["modelName"]]).map(str::to_owned)
                });
            }
            let (Some(trace), Some(model)) = (trace.as_deref(), resolved.as_deref()) else {
                continue;
            };
            if let Some(rows) = self.traces.remove(trace) {
                let provider =
                    provider_identity::inferred_provider_from_model(model).unwrap_or("tencent");
                for row in rows {
                    row.model_id = model.into();
                    row.provider_id = provider.into();
                }
            }
        }
    }

    fn visit_store(&mut self, root: &Path) {
        // Data/<install>/VSCode/<editor>/history/<workspace>/<conversation>.
        // Stop above messages/ even for conversations with thousands of files.
        let dirs = WalkDir::new(root)
            .max_depth(6)
            .into_iter()
            .filter_entry(|entry| {
                entry.file_type().is_dir()
                    && match entry.depth() {
                        2 => entry.file_name() == "VSCode",
                        4 => entry.file_name() == "history",
                        _ => true,
                    }
            });
        for dir in dirs.flatten().filter(|entry| entry.depth() == 6) {
            let Ok(data) = std::fs::read(dir.path().join("index.json")) else {
                continue;
            };
            let Ok(index) = serde_json::from_slice(&data) else {
                continue;
            };
            let messages = dir.path().join("messages");
            self.resolve_conversation(&index, |id| read_extra(&messages, id));
            if self.traces.is_empty() {
                break;
            }
        }
    }
}

pub(super) fn resolve(home: &Path, use_env_roots: bool, messages: &mut [UnifiedMessage]) {
    let mut missing = MissingModels::from_rows(messages);
    if missing.traces.is_empty() {
        return;
    }
    let local = home.join("AppData/Local");
    missing.visit_store(&local.join("CodeBuddyExtension/Data"));
    if use_env_roots && !missing.traces.is_empty() {
        if let Some(native) = dirs::data_local_dir().filter(|dir| *dir != local) {
            missing.visit_store(&native.join("CodeBuddyExtension/Data"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::codebuddy::{merge_logs, parse_codebuddy_file};
    use serde_json::json;
    use std::fs;

    fn settlement(trace: &str) -> UnifiedMessage {
        let mut row = UnifiedMessage::new(
            "codebuddy",
            "codebuddy",
            "tencent",
            trace,
            1780000000000,
            crate::TokenBreakdown {
                input: 10,
                output: 2,
                ..Default::default()
            },
            0.0,
        );
        row.dedup_key = Some(format!("codebuddy:extension-log:{trace}:0"));
        row
    }

    #[test]
    fn mixed_models_follow_linked_message_ids_not_conversation_order() {
        let home = tempfile::tempdir().unwrap();
        let dir = home
            .path()
            .join("AppData/Local/CodeBuddyExtension/Data/i/VSCode/e/history/w/c");
        fs::create_dir_all(dir.join("messages")).unwrap();
        let index = json!({
            "messages": [{"id":"b"}, {"id":"u"}, {"id":"a"}],
            "requests": [
                {"messages":["u","a"], "usage":{"inputTokens":10,"outputTokens":2}},
                {"messages":["b"], "model":"unknown", "usage":{"model":"CodeBuddy"}},
                {"messages":["c"], "model":"glm-5.2"},
                {"messages":["d"], "usage":{"modelId":"kimi-k3.1-pro"}},
                {"messages":["bad","missing"], "traceId":"five"}
            ]
        });
        fs::write(dir.join("index.json"), index.to_string()).unwrap();
        for (id, extra) in [
            ("u", json!({"traceId":"one"})),
            (
                "a",
                json!({"traceId":"one","modelId":"deepseek-v4.1-flash","modelName":"Display"}),
            ),
            ("b", json!({"traceId":"two","modelId":"kimi-k3.1-pro"})),
            ("c", json!({"traceId":"three","modelId":"wrong"})),
            ("d", json!({"traceId":"four","modelId":"wrong"})),
            ("bad", json!("malformed")),
        ] {
            fs::write(
                dir.join(format!("messages/{id}.json")),
                json!({"extra":extra}).to_string(),
            )
            .unwrap();
        }
        let rows = ["one", "two", "three", "four", "five"].map(settlement);
        let result = merge_logs(home.path().to_str().unwrap(), false, rows);
        assert_eq!(
            result
                .iter()
                .map(|row| row.model_id.as_str())
                .collect::<Vec<_>>(),
            [
                "deepseek-v4.1-flash",
                "kimi-k3.1-pro",
                "glm-5.2",
                "kimi-k3.1-pro",
                "codebuddy"
            ]
        );
        assert_eq!(result[4].provider_id, "tencent");
    }

    #[test]
    fn concrete_settlements_and_prepared_mirrors_outrank_message_metadata() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("extension.log");
        fs::write(&path, r#"[2026/7/1 16:56:02.200] [info] [AgentReporter] [one] Agent execution successful with usage: {"model":"glm-5.2","inputTokens":10,"outputTokens":2}
[2026/7/1 16:56:02.200] [info] [AgentReporter] [two] Agent execution successful with usage: {"inputTokens":10,"outputTokens":2}
[2026/7/1 16:56:01.100] [info] [CraftInvokableAgent] [two] Model prepared: Kimi (kimi-k3.1-pro)
[2026/7/1 16:56:02.201] [info] [AgentReporter] [two] Agent execution successful with usage: {"inputTokens":10,"outputTokens":2}"#).unwrap();
        let dir = home
            .path()
            .join("AppData/Local/CodeBuddyExtension/Data/i/VSCode/e/history/w/c");
        fs::create_dir_all(dir.join("messages")).unwrap();
        fs::write(
            dir.join("index.json"),
            r#"{"requests":[{"messages":["one"]},{"messages":["two"]}]}"#,
        )
        .unwrap();
        for trace in ["one", "two"] {
            fs::write(
                dir.join(format!("messages/{trace}.json")),
                json!({"extra":{"traceId":trace,"modelId":"wrong"}}).to_string(),
            )
            .unwrap();
        }
        let rows = merge_logs(
            home.path().to_str().unwrap(),
            false,
            parse_codebuddy_file(&path),
        );
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].model_id, "glm-5.2");
        assert_eq!(rows[1].model_id, "kimi-k3.1-pro");
    }

    #[test]
    fn large_extension_history_reads_each_needed_message_at_most_once() {
        for count in [15, 30] {
            let mut rows: Vec<_> = (0..count).map(|n| settlement(&n.to_string())).collect();
            let requests: Vec<_> = (0..count)
                .map(|n| {
                    let mut ids = vec!["shared".to_string()];
                    ids.extend((0..100).map(|m| format!("{n}-{m}")));
                    json!({"messages":ids, "usage":{"inputTokens":10,"outputTokens":2}})
                })
                .collect();
            let data = json!({"requests":requests}).to_string();
            let mut reads = 0;
            let start = std::time::Instant::now();
            let mut missing = MissingModels::from_rows(&mut rows);
            missing.resolve_conversation(&serde_json::from_str(&data).unwrap(), |id| {
                reads += 1;
                let Some((trace, _)) = id.split_once('-') else {
                    return Value::Null;
                };
                json!({"traceId":trace, "modelId":"unknown", "modelName":"Deepseek-V4.1-Flash"})
            });
            eprintln!(
                "{} linked messages: {:?}, {reads} reads",
                count * 100,
                start.elapsed()
            );
            assert_eq!(reads, count + 1);
            assert!(rows.iter().all(|row| row.model_id == "Deepseek-V4.1-Flash"));
        }
    }
}
