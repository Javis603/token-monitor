//! Mistral Vibe session parser
//!
//! Mistral Vibe (Mistral AI's terminal coding agent) stores session logs under
//! `~/.vibe/logs/session/` (or `$VIBE_HOME/logs/session/`).
//!
//! Directory layout (Vibe 2.x):
//!   ~/.vibe/logs/session/session_YYYYMMDD_HHMMSS_<short_id>/
//!     ├── meta.json
//!     └── messages.jsonl
//!
//! Unified session store (current Vibe):
//!   `~/.vibe/logs/session/unified/<session-uuid>/`
//!     ├── meta.json
//!     ├── CURRENT
//!     ├── `generations/<generation>/projection-state.json`
//!     └── `journal/<sequence>.jsonl`
//!
//! Legacy Vibe 1.x flat format:
//!   ~/.vibe/logs/session/session_*.json
//!
//! Vibe 3.x uses `unified/<id>/CURRENT`, generation snapshots, and a recovery journal.
//!
//! Legacy usage statistics are recorded in `meta.json` (or the top-level `metadata`
//! key in legacy session files) under `stats`:
//! - `session_prompt_tokens`: overall prompt tokens (includes cached prompt tokens)
//! - `session_completion_tokens`: completion / output tokens
//! - `session_cached_tokens`: cached prompt tokens
//!
//! The unified session store keeps no `stats` block in `meta.json`; each
//! billable LLM call appends a `completion_succeeded` action result to the
//! recovery journal instead, and the parser aggregates those per-call `usage`
//! records into one row per session (`read_journal_usage`). Each fold also
//! publishes the cumulative `tokenUsage` into the generation `CURRENT` names,
//! which covers calls whose journal segments were discarded.
//!
//! Cached tokens are a *subset* of the prompt tokens, not an addition to them —
//! upstream types the field that way and its own cost function subtracts the
//! cached count before charging the input rate — so the breakdown splits them
//! out instead of summing. Usage is session-granular: neither format carries a
//! per-call wall-clock timestamp alongside the usage records, so one message
//! per session is the finest row the format supports.

use super::utils::{file_modified_timestamp_ms, parse_timestamp_value};
use super::{
    normalize_workspace_key, workspace_label_from_key, BillingIdentity, BillingIdentityOrigin,
    UnifiedMessage,
};
use crate::{provider_identity, TokenBreakdown};
use rayon::prelude::*;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

/// Alias of the model Vibe resolves an unpinned session to when the session
/// snapshot does not carry a `config.models` table to read it from. Upstream's
/// own default (`DEFAULT_ACTIVE_MODEL_CONFIG` in `vibe/core/config/vibe_schema.py`)
/// publishes this alias; `name` on the same record is the CLI-routed wire id
/// (`mistral-vibe-cli-latest`), which no pricing dataset carries.
const DEFAULT_MODEL_ALIAS: &str = "mistral-medium-latest";

/// Resolve the session's model from a Vibe metadata record.
///
/// `config.active_model` is the pinned alias, but it is **empty by default**:
/// upstream documents `""` as `UNPINNED_ACTIVE_MODEL`, the sentinel for "follow
/// the configured default" rather than missing data, and a session stays
/// unpinned until the user runs `/model`. A blank value therefore has to fall
/// through instead of being accepted as a model id — an empty `model_id` leaves
/// the Model column blank and, because no pricing row can match it, prices the
/// whole session at zero.
///
/// Resolution order mirrors upstream's `get_active_model`: the pinned alias,
/// then the session's own `config.models` table (single-entry for a default
/// install), then the published default alias.
fn resolve_model(meta: &Value) -> String {
    let pinned = [
        meta.pointer("/config/active_model"),
        meta.get("active_model"),
        meta.get("model"),
        meta.pointer("/config/model_name"),
    ]
    .into_iter()
    .find_map(nonblank);
    if let Some(model) = pinned {
        return model.to_string();
    }

    // An unpinned session still names the models it was configured with. Prefer
    // the record's own `alias` over its map key: both identify the same model,
    // but the alias is what the CLI displays and what upstream pins on `/model`.
    if let Some(models) = meta.pointer("/config/models").and_then(Value::as_object) {
        let mut aliases: Vec<&str> = models
            .iter()
            .map(|(key, entry)| {
                entry
                    .get("alias")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|alias| !alias.is_empty())
                    .unwrap_or(key.as_str())
            })
            .filter(|alias| !alias.is_empty())
            .collect();
        if aliases.len() == 1 {
            return aliases[0].to_string();
        }
        // More than one configured model and nothing pinned: the transcript
        // cannot say which one ran, so pick deterministically rather than
        // letting map iteration order decide.
        if aliases.len() > 1 {
            aliases.sort_unstable();
            if let Some(default) = aliases
                .iter()
                .find(|alias| **alias == DEFAULT_MODEL_ALIAS)
                .or_else(|| aliases.first())
            {
                return (*default).to_string();
            }
        }
    }

    DEFAULT_MODEL_ALIAS.to_string()
}

/// Provider the session's config snapshot assigns to `model`.
///
/// `meta.json` records the config the session ran with. Its `models` table
/// names each model's `provider`; older snapshots dump it as a list of
/// records, newer ones as a map keyed by alias.
fn configured_provider<'a>(meta: &'a Value, model: &str) -> Option<&'a str> {
    let models = meta.pointer("/config/models")?;
    let alias_of = |key: Option<&'a str>, entry: &'a Value| {
        entry
            .get("alias")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|alias| !alias.is_empty())
            .or(key)
    };
    let entry = match models {
        Value::Object(map) => map
            .iter()
            .find(|(key, entry)| alias_of(Some(key.as_str()), entry) == Some(model))
            .map(|(_, entry)| entry),
        Value::Array(list) => list
            .iter()
            .find(|entry| alias_of(None, entry) == Some(model)),
        _ => None,
    }?;
    entry
        .get("provider")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|provider| !provider.is_empty())
}

// Native action results report inclusive input/output; split their subsets only
// after matching them to the corresponding cumulative projection.
fn completion_usage(event: &Value) -> Option<TokenBreakdown> {
    if event.pointer("/payload/result/type")?.as_str()? != "completion_succeeded" {
        return None;
    }
    let usage = event.pointer("/payload/result/result/usage")?.as_object()?;
    let field = |key: &str| usage.get(key).and_then(Value::as_i64).unwrap_or(0).max(0);
    Some(TokenBreakdown {
        input: field("input_tokens"),
        output: field("output_tokens"),
        cache_read: field("cached_input_tokens"),
        cache_write: field("cache_write_tokens"),
        reasoning: field("reasoning_tokens"),
        ..Default::default()
    })
}

/// Aggregate usage from a unified-session-store recovery journal.
///
/// Every billable LLM call appends one `action_result` event to
/// `journal/<sequence>.jsonl` whose payload is a `completion_succeeded`
/// result carrying a `usage` object:
///
/// ```json
/// {
///   "type": "action_result",
///   "payload": {
///     "result": {
///       "type": "completion_succeeded",
///       "result": { "usage": { "input_tokens": 25491, ... } }
///     }
///   }
/// }
/// ```
///
/// `usage` follows the same subset convention as the legacy `stats` fields:
/// `cached_input_tokens` and `cache_write_tokens` are counted inside
/// `input_tokens`, and `reasoning_tokens` inside `output_tokens`, so the sums
/// are split out into their own breakdown buckets here rather than
/// double-counted.
///
/// The journal is a *recovery* log, not an archive: on every generation
/// rollover Vibe deletes the segments older generations needed, so calls
/// whose segments already rotated away are no longer enumerable. Their usage
/// survives in the cumulative `tokenUsage` snapshot that `set_envelope`
/// deltas carry (`payload.delta[].state.session.tokenUsage` — not to be
/// confused with `contextUsage`, which is the current context composition,
/// not billing data). The same snapshot is folded into the projection state
/// of the generation `CURRENT` names, which seeds the envelope: a fold can
/// discard every segment that carried a `set_envelope` while the retained ones
/// hold only records without one. The snapshot and the retained per-call
/// records cover different windows, so each bucket takes the larger of the
/// two: the envelope recovers rotated-away history, while fresh calls appended
/// between envelope updates are only in the per-call sums.
///
/// Line-level failures are skipped rather than treated as fatal: the journal of
/// a live session ends in a partially written line, and segments are rewritten
/// during recovery. A session directory with neither a `journal/` nor a
/// `CURRENT` generation (older layouts without `stats`, or a foreign
/// `meta.json`) reads as zero usage.
fn read_journal_usage(session_dir: &Path) -> (TokenBreakdown, i64) {
    let mut tokens = TokenBreakdown::default();
    let mut llm_calls: i64 = 0;
    // Latest cumulative snapshot: (inputTokens, outputTokens, cachedInputTokens).
    // The journal only records what happened after the current generation, so
    // the generation's folded snapshot seeds it and any envelope the retained
    // segments carry replaces it as newer.
    let mut envelope: Option<(i64, i64, i64)> = vibe_generation_projection_path(session_dir)
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|content| serde_json::from_str::<Value>(&content).ok())
        .and_then(|state| {
            state
                .pointer("/snapshot/session/tokenUsage")
                .and_then(token_usage_snapshot)
        });

    let mut files: Vec<PathBuf> = std::fs::read_dir(session_dir.join("journal"))
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("jsonl"))
                .collect()
        })
        .unwrap_or_default();
    files.sort();

    for file in files {
        let Ok(content) = std::fs::read_to_string(&file) else {
            continue;
        };
        for line in content.lines() {
            let Ok(event) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            match event.get("type").and_then(Value::as_str) {
                Some("action_result") => {}
                Some("projection_delta") => {
                    let Some(delta) = event.pointer("/payload/delta").and_then(Value::as_array)
                    else {
                        continue;
                    };
                    for op in delta {
                        if op.get("op").and_then(Value::as_str) != Some("set_envelope") {
                            continue;
                        }
                        if let Some(usage) = op
                            .pointer("/state/session/tokenUsage")
                            .and_then(token_usage_snapshot)
                        {
                            envelope = Some(usage);
                        }
                    }
                    continue;
                }
                _ => continue,
            }
            let Some(call) = completion_usage(&event) else {
                continue;
            };
            tokens += &call;
            llm_calls = llm_calls.saturating_add(1);
        }
    }

    // Reconcile the two bases before splitting the subsets out. The envelope
    // has no cache-write or reasoning split, so those buckets keep their
    // per-call sums.
    let raw_input = tokens.input;
    let raw_output = tokens.output;
    if let Some((env_input, env_output, env_cached)) = envelope {
        tokens.input = raw_input.max(env_input);
        tokens.output = raw_output.max(env_output);
        tokens.cache_read = tokens.cache_read.max(env_cached);
    }

    // Split the subset buckets out of the summed totals so `total()` matches
    // the sources' own `total_tokens` sums: cached and cache-written prompt
    // tokens are part of `input_tokens`, reasoning part of `output_tokens`.
    tokens.input = tokens
        .input
        .saturating_sub(tokens.cache_read)
        .saturating_sub(tokens.cache_write)
        .max(0);
    // The envelope's `outputTokens` already counts reasoning, and it carries
    // no split, so when the envelope's figure wins the journal's reasoning
    // bucket must not be added on top of it.
    if tokens.output == raw_output {
        tokens.output = tokens.output.saturating_sub(tokens.reasoning).max(0);
    } else {
        tokens.reasoning = 0;
    }

    (tokens, llm_calls)
}

/// `(inputTokens, outputTokens, cachedInputTokens)` of a camelCase
/// `tokenUsage` snapshot.
fn token_usage_snapshot(usage: &Value) -> Option<(i64, i64, i64)> {
    usage.is_object().then(|| {
        let field = |name| usage.get(name).and_then(Value::as_i64).unwrap_or(0);
        (
            field("inputTokens"),
            field("outputTokens"),
            field("cachedInputTokens"),
        )
    })
}

/// `generations/<generation>/projection-state.json` of the generation the
/// session's `CURRENT` pointer names. Every fold publishes the cumulative
/// `tokenUsage` there before it discards superseded journal segments, so it
/// holds usage the retained segments may no longer carry.
fn vibe_generation_projection_path(session_dir: &Path) -> Option<PathBuf> {
    let current = std::fs::read_to_string(session_dir.join("CURRENT")).ok()?;
    let current = serde_json::from_str::<Value>(&current).ok()?;
    let generation = current.get("generation").and_then(Value::as_str)?;
    if generation.is_empty() || !generation.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    Some(
        session_dir
            .join("generations")
            .join(generation)
            .join("projection-state.json"),
    )
}

/// Files a unified-layout `meta.json` parse reads besides `meta.json`
/// itself, as `(name, path)` pairs for the source cache's related-file
/// fingerprints: the retained journal segments, plus `CURRENT` and the
/// projection state of the generation it names. Journal appends, rotation, and
/// folds change usage without touching `meta.json`, so all of them have to
/// participate in cache invalidation.
pub(crate) fn vibe_journal_paths(meta_path: &Path) -> Vec<(String, PathBuf)> {
    let Some(session_dir) = meta_path.parent() else {
        return Vec::new();
    };
    let mut paths: Vec<(String, PathBuf)> = std::fs::read_dir(session_dir.join("journal"))
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("jsonl"))
                .filter_map(|path| {
                    let name = path.file_name()?.to_str()?.to_string();
                    Some((name, path))
                })
                .collect()
        })
        .unwrap_or_default();
    let current = session_dir.join("CURRENT");
    if current.is_file() {
        if let Some(projection) = vibe_generation_projection_path(session_dir) {
            paths.push(("projection-state.json".to_string(), projection));
        }
        paths.push(("CURRENT".to_string(), current));
    }
    paths.sort();
    paths
}

pub fn parse_vibe_file(path: &Path) -> Vec<UnifiedMessage> {
    let Ok(content) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    if content.trim().is_empty() {
        return Vec::new();
    }
    let Ok(root) = serde_json::from_str::<Value>(&content) else {
        return Vec::new();
    };

    // Vibe 1.x flat files wrap metadata under a "metadata" key;
    // Vibe 2.x meta.json has metadata at the root.
    let meta = if let Some(sub_meta) = root.get("metadata").filter(|v| v.is_object()) {
        sub_meta
    } else {
        &root
    };

    // Usage comes from one of two shapes: the cumulative `stats` block that
    // `session_*/meta.json` and legacy flat files carry, or — when `meta.json`
    // has no `stats` — the session's recovery journal in the sibling `journal/`
    // directory (unified session store).
    let (tokens, message_count) = match meta.get("stats").filter(|v| v.is_object()) {
        Some(stats) => {
            let prompt_tokens = stats
                .get("session_prompt_tokens")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let completion_tokens = stats
                .get("session_completion_tokens")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let cached_tokens = stats
                .get("session_cached_tokens")
                .and_then(Value::as_i64)
                .unwrap_or(0);

            let tokens = TokenBreakdown {
                input: prompt_tokens.saturating_sub(cached_tokens).max(0),
                output: completion_tokens.max(0),
                cache_read: cached_tokens.max(0),
                ..Default::default()
            };

            let count = stats
                .get("steps")
                .and_then(Value::as_i64)
                .filter(|&steps| steps > 0)
                .or_else(|| {
                    meta.get("total_messages")
                        .and_then(Value::as_i64)
                        .filter(|&total| total > 0)
                });

            (tokens, count)
        }
        None => {
            let session_dir = path.parent().unwrap_or(path);
            let (tokens, llm_calls) = read_journal_usage(session_dir);
            (tokens, Some(llm_calls))
        }
    };

    if tokens.total() == 0 {
        return Vec::new();
    }

    // Date the session-granular row by `start_time`, falling back to
    // `end_time`. `end_time` moves forward every time an old session is
    // resumed — even a resume whose turn fails before any billable call —
    // which relocates the session's entire cumulative usage (envelope
    // included) to the resume day and rewrites historical daily totals
    // retroactively. `start_time` is stable, and for the common single-day
    // session both fall on the same day anyway.
    let timestamp = meta
        .get("start_time")
        .and_then(parse_timestamp_value)
        .or_else(|| meta.get("end_time").and_then(parse_timestamp_value))
        .filter(|&ts| ts > 0)
        .unwrap_or_else(|| file_modified_timestamp_ms(path));

    let session_id = meta
        .get("session_id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            if path.file_name().and_then(|f| f.to_str()) == Some("meta.json") {
                path.parent()
                    .and_then(|p| p.file_name())
                    .and_then(|f| f.to_str())
                    .unwrap_or("unknown")
                    .to_string()
            } else {
                path.file_stem()
                    .and_then(|f| f.to_str())
                    .unwrap_or("unknown")
                    .to_string()
            }
        });

    let mut message = vibe_message(meta, &session_id, timestamp, tokens);

    if let Some(count) = message_count.filter(|&count| count > 0) {
        message.message_count = count.min(i32::MAX as i64) as i32;
    }

    vec![message]
}

fn metadata_message_count(meta: &Value) -> Option<i32> {
    [meta.pointer("/stats/steps"), meta.get("total_messages")]
        .into_iter()
        .flatten()
        .filter_map(Value::as_i64)
        .find(|&count| count > 0)
        .map(|count| count.min(i32::MAX as i64) as i32)
}

fn preserve_message_count(rows: &mut [UnifiedMessage], known: i32) {
    let count = rows
        .iter()
        .fold(0_i32, |sum, row| sum.saturating_add(row.message_count));
    rows[0].message_count += (known - count).max(0);
}

fn vibe_message(
    meta: &Value,
    session_id: &str,
    timestamp: i64,
    tokens: TokenBreakdown,
) -> UnifiedMessage {
    let model = resolve_model(meta);
    let model = model.as_str();
    // Vibe defaults to Mistral's own hosted channel: the built-in catalog is
    // Mistral models plus "Mistral Hosted" partner models (GLM, DeepSeek, ...),
    // so usage is served and billed through Mistral even when the model name
    // carries another publisher's family — the same `KnownHostedChannel`
    // treatment Cursor and Zed sessions get. A model the user configured on
    // another provider (OpenAI, a local llama.cpp server, ...) is served there
    // instead, so the session's own provider record wins over the default.
    let other_provider = configured_provider(meta, model)
        .filter(|provider| !provider.eq_ignore_ascii_case("mistral"));
    let provider = match other_provider {
        Some(raw) => provider_identity::canonical_provider(raw).unwrap_or_else(|| raw.to_string()),
        None => "mistralai".to_string(),
    };

    let dedup_key = format!("vibe:{session_id}");

    let mut message = UnifiedMessage::new_with_dedup(
        "vibe",
        model,
        &provider,
        session_id,
        timestamp,
        tokens,
        0.0,
        Some(dedup_key),
    );

    if other_provider.is_none() {
        message.billing_identity = BillingIdentity::from_explicit(
            Some("mistral"),
            BillingIdentityOrigin::KnownHostedChannel,
        );
    }

    let origin_dir = meta
        .get("origin_directory")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .or_else(|| {
            meta.pointer("/environment/working_directory")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|d| !d.is_empty())
        });

    if let Some(dir) = origin_dir {
        let workspace_key = normalize_workspace_key(dir);
        let workspace_label = workspace_key.as_deref().and_then(workspace_label_from_key);
        if workspace_key.is_some() {
            message.set_workspace(workspace_key, workspace_label);
        }
    }

    if let Some(title) = meta.get("title").and_then(Value::as_str) {
        let trimmed = title.trim();
        if !trimmed.is_empty() {
            message.session_title = Some(trimmed.into());
        }
    }

    message
}

fn nonblank(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn journal_sequence(path: &Path) -> Option<u64> {
    let stem = path.file_stem()?.to_str()?;
    if path.extension()? != "jsonl" || stem.len() != 16 || !stem.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    stem.parse().ok()
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_reader(BufReader::new(File::open(path).ok()?)).ok()
}

fn current_generation(session: &Path, id: &str) -> Option<(u64, String)> {
    let current = read_json(&session.join("CURRENT"))?;
    let generation = current.get("generation")?.as_str()?;
    if generation.len() != 16 || !generation.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let sequence = current.get("snapshot_sequence")?.as_u64()?;
    (current.get("session_id")?.as_str()? == id).then(|| (sequence, generation.to_owned()))
}

fn projected_usage(public: &Value) -> Option<TokenBreakdown> {
    let usage = public.get("tokenUsage")?;
    if usage.is_null() {
        return Some(TokenBreakdown::default());
    }
    let input = usage.get("inputTokens")?.as_i64()?;
    let output = usage.get("outputTokens")?.as_i64()?;
    let cache_read = usage
        .get("cachedInputTokens")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    if !(0..=input).contains(&cache_read)
        || output < 0
        || input.checked_add(output)? != usage.get("totalTokens")?.as_i64()?
    {
        return None;
    }
    Some(TokenBreakdown {
        input: input - cache_read,
        output,
        cache_read,
        ..Default::default()
    })
}

fn usage_delta(total: &TokenBreakdown, prior: &TokenBreakdown) -> Option<TokenBreakdown> {
    let input = total.input - prior.input;
    let output = total.output - prior.output;
    let cache_read = total.cache_read - prior.cache_read;
    (input >= 0 && output >= 0 && cache_read >= 0).then_some(TokenBreakdown {
        input,
        output,
        cache_read,
        ..Default::default()
    })
}

enum JournalUsage {
    Projection(Option<i64>, TokenBreakdown),
    Completion(TokenBreakdown),
}

fn journal_usage(path: &Path) -> impl Iterator<Item = (u64, JournalUsage)> {
    File::open(path).ok().into_iter().flat_map(|file| {
        let mut reader = BufReader::new(file);
        let mut line = Vec::new();
        // Vibe treats an unterminated final record as an interrupted append.
        std::iter::from_fn(move || {
            line.clear();
            reader.read_until(b'\n', &mut line).ok()?;
            (line.last() == Some(&b'\n')).then(|| serde_json::from_slice::<Value>(&line).ok())
        })
        .flatten()
        .filter_map(|record| {
            let sequence = record.get("sequence")?.as_u64()?;
            let public = match record.get("type")?.as_str()? {
                "action_result" => {
                    return Some((
                        sequence,
                        JournalUsage::Completion(completion_usage(&record)?),
                    ))
                }
                "projection_advanced" => record.pointer("/payload/snapshot/session")?,
                "projection_delta" | "session_relocated" => record
                    .pointer("/payload/delta")?
                    .as_array()?
                    .iter()
                    .rev()
                    .find(|op| op.get("op").and_then(Value::as_str) == Some("set_envelope"))?
                    .pointer("/state/session")?,
                _ => return None,
            };
            Some((
                sequence,
                JournalUsage::Projection(
                    public.get("updatedAt").and_then(parse_timestamp_value),
                    projected_usage(public)?,
                ),
            ))
        })
    })
}

fn parse_unified_session(session: &Path) -> (Vec<UnifiedMessage>, i64) {
    let Some(id) = session.file_name().and_then(|id| id.to_str()) else {
        return (Vec::new(), 0);
    };
    read_unified_session(session, id)
        .or_else(|| read_unified_session(session, id))
        .unwrap_or_default()
}

// None signals that Vibe rotated the store while it was being read.
fn read_unified_session(session: &Path, id: &str) -> Option<(Vec<UnifiedMessage>, i64)> {
    let current = current_generation(session, id);
    let generation = current
        .as_ref()
        .map(|(_, generation)| session.join("generations").join(generation));
    let snapshot =
        current
            .as_ref()
            .zip(generation.as_ref())
            .and_then(|((sequence, _), directory)| {
                let snapshot = read_json(&directory.join("projection-state.json"))?;
                (snapshot.get("session_id")?.as_str()? == id
                    && snapshot.get("snapshot_sequence")?.as_u64()? == *sequence)
                    .then_some(snapshot)
            });
    let published = snapshot
        .as_ref()
        .and(current.as_ref())
        .map_or(0, |(sequence, _)| *sequence);
    let public = snapshot
        .as_ref()
        .and_then(|value| value.pointer("/snapshot/session"));
    let meta_path = session.join("meta.json");
    let mut meta = read_json(&meta_path).unwrap_or_else(|| serde_json::json!({}));
    if let Some(meta) = meta.as_object_mut() {
        if let Some(runtime) = generation
            .as_ref()
            .and_then(|dir| read_json(&dir.join("runtime-state.json")))
        {
            if let Some(metadata) = runtime.get("session_metadata") {
                if let Some(model) = metadata.get("active_model") {
                    meta.entry("active_model").or_insert_with(|| model.clone());
                }
                if let Some(cwd) = metadata.get("cwd") {
                    meta.entry("origin_directory")
                        .or_insert_with(|| cwd.clone());
                }
            }
        }
        if let Some(title) = public.and_then(|p| p.get("title")) {
            meta.entry("title").or_insert_with(|| title.clone());
        }
    }
    // The recovery store timestamps projections, not native completion records.
    // An undated balance remains available to unrestricted reports until the
    // projection supplies a day. A mutable session or file time would move
    // previously archived tokens each time the journal grows.
    let journal_message = |time: Option<i64>, tokens| {
        let mut row = vibe_message(&meta, id, time.unwrap_or(0), tokens);
        if time.is_none() {
            row.date = crate::claude_desktop::UNKNOWN_DATE.into();
        }
        row
    };
    let snapshot_usage = public.and_then(projected_usage).unwrap_or_default();
    let mut segments: Vec<_> = fs::read_dir(session.join("journal"))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|ty| ty.is_file()))
        .filter_map(|entry| {
            let path = entry.path();
            Some((journal_sequence(&path)?, path))
        })
        .filter(|(start, _)| snapshot.is_none() || *start <= published.saturating_add(1))
        .collect();
    segments.sort_unstable();

    let mut messages = Vec::new();
    let mut dated_tokens = 0_i64;
    let mut dated_covered = TokenBreakdown::default();
    let mut last_sequence = 0;
    let mut calls = TokenBreakdown::default();
    let mut projected_after_snapshot = TokenBreakdown::default();
    let mut pending_calls = TokenBreakdown::default();
    let mut call_count = 0_i32;
    let mut prior = segments.first().and_then(|(start, _)| {
        if *start == 1 {
            return Some(TokenBreakdown::default());
        }
        // The preceding generation anchors the first retained journal segment.
        fs::read_dir(session.join("generations"))
            .ok()?
            .flatten()
            .find_map(|entry| {
                let previous = read_json(&entry.path().join("projection-state.json"))?;
                if previous.get("session_id")?.as_str()? != id
                    || previous
                        .get("snapshot_sequence")?
                        .as_u64()?
                        .checked_add(1)?
                        != *start
                {
                    return None;
                }
                projected_usage(previous.pointer("/snapshot/session")?)
            })
    });

    for (start, path) in segments {
        if snapshot.is_some() && start > published {
            prior = Some(snapshot_usage.clone());
            pending_calls = TokenBreakdown::default();
        }
        for (sequence, usage) in journal_usage(&path) {
            if sequence < start
                || sequence <= last_sequence
                || (snapshot.is_some() && start <= published && sequence > published)
            {
                continue;
            }
            last_sequence = sequence;
            let (time, total) = match usage {
                JournalUsage::Completion(call) => {
                    if sequence > published {
                        calls += &call;
                    }
                    pending_calls += &call;
                    call_count = call_count.saturating_add(1);
                    continue;
                }
                JournalUsage::Projection(time, total) => (time, total),
            };
            let covered_calls = std::mem::take(&mut pending_calls);
            let delta = prior.as_ref().and_then(|prior| usage_delta(&total, prior));
            prior = Some(total);
            let Some(mut delta) = delta.filter(|tokens| tokens.total() > 0) else {
                continue;
            };
            if snapshot.is_some() && sequence <= published {
                let mut covered = dated_covered.clone();
                covered += &delta;
                if usage_delta(&snapshot_usage, &covered).is_none() {
                    continue;
                }
                dated_covered = covered;
            }
            if covered_calls.input == delta.input.saturating_add(delta.cache_read)
                && covered_calls.output == delta.output
                && covered_calls.cache_read == delta.cache_read
            {
                delta.cache_write = covered_calls.cache_write.min(delta.input);
                delta.input -= delta.cache_write;
                delta.reasoning = covered_calls.reasoning.min(delta.output);
                delta.output -= delta.reasoning;
            }
            if sequence > published {
                projected_after_snapshot += &delta;
            }
            if time.is_some() {
                dated_tokens = dated_tokens.saturating_add(delta.total());
            }
            let mut message = journal_message(time, delta);
            message.dedup_key = Some(format!("vibe:{id}:projection:{sequence}"));
            messages.push(message);
        }
    }
    if let Some(residual) =
        usage_delta(&snapshot_usage, &dated_covered).filter(|tokens| tokens.total() > 0)
    {
        messages.push(journal_message(None, residual));
    }

    // Retained completions can outgrow the last projection. Only add the
    // uncovered buckets so replaying the same usage after an envelope is safe.
    let legacy_stats = meta
        .pointer("/metadata/stats")
        .or_else(|| meta.get("stats"))
        .is_some_and(Value::is_object);
    if call_count > 0 && (!messages.is_empty() || !legacy_stats) {
        // A published snapshot already covers earlier completions. Reconcile the
        // surviving tail only against projections on the same side of the boundary.
        let covered = projected_after_snapshot;
        let covered_input = covered
            .input
            .saturating_add(covered.cache_write)
            .saturating_add(covered.cache_read);
        let input = calls.input.saturating_sub(covered_input).max(0);
        let output = calls
            .output
            .saturating_sub(covered.output.saturating_add(covered.reasoning))
            .max(0);
        let cache_read = calls
            .cache_read
            .saturating_sub(covered.cache_read)
            .clamp(0, input);
        let cache_write = calls
            .cache_write
            .saturating_sub(covered.cache_write)
            .clamp(0, input - cache_read);
        let reasoning = calls
            .reasoning
            .saturating_sub(covered.reasoning)
            .clamp(0, output);
        if input > 0 || output > 0 {
            let tokens = TokenBreakdown {
                input: input - cache_read - cache_write,
                output: output - reasoning,
                cache_read,
                cache_write,
                reasoning,
                ..Default::default()
            };
            let mut row = journal_message(None, tokens);
            row.dedup_key = Some(format!("vibe:{id}:completions"));
            messages.push(row);
        }
    }

    // A publisher can rotate the journal while we read it. Avoid returning a
    // snapshot with a tail from a different publication.
    if current != current_generation(session, id) {
        return None;
    }
    if messages.is_empty() {
        // Keep accepting a legacy-style stats file in this location.
        let mut rows = parse_vibe_file(&meta_path);
        if !legacy_stats {
            for row in &mut rows {
                row.timestamp = 0;
                row.date = crate::claude_desktop::UNKNOWN_DATE.into();
            }
        }
        return Some((rows, 0));
    }
    preserve_message_count(
        &mut messages,
        call_count.max(metadata_message_count(&meta).unwrap_or(0)),
    );
    Some((messages, dated_tokens))
}

pub(crate) fn merge_sessions(
    paths: &[PathBuf],
    legacy: Vec<UnifiedMessage>,
    prepare: impl Fn(&Path, &mut [UnifiedMessage]) + Sync,
) -> Vec<UnifiedMessage> {
    // Unified usage depends on several independently updated files. Read the
    // live store on every scan, keeping the existing per-file cache for legacy.
    let unified: Vec<_> = paths
        .par_iter()
        .filter(|path| path.is_dir())
        .map(|path| {
            let (mut messages, dated_tokens) = parse_unified_session(path);
            prepare(path, &mut messages);
            (messages, dated_tokens)
        })
        .collect();
    let mut titles = HashMap::new();
    let mut workspaces = HashMap::new();
    for row in legacy
        .iter()
        .chain(unified.iter().flat_map(|(rows, _)| rows))
    {
        if let Some(title) = &row.session_title {
            titles
                .entry(row.session_id.clone())
                .or_insert_with(|| title.clone());
        }
        if let Some(key) = &row.workspace_key {
            workspaces
                .entry(row.session_id.clone())
                .or_insert_with(|| (key.clone(), row.workspace_label.clone()));
        }
    }
    let legacy_sessions: HashMap<_, _> = legacy
        .iter()
        .map(|message| {
            (
                message.session_id.clone(),
                (message.tokens.total(), message.message_count),
            )
        })
        .collect();
    let mut known_counts: HashMap<_, _> = legacy_sessions
        .iter()
        .map(|(id, (_, count))| (id.clone(), *count))
        .collect();
    let mut selected = BTreeMap::new();
    for (messages, dated_tokens) in unified {
        let Some(first) = messages.first() else {
            continue;
        };
        let id = first.session_id.clone();
        let total = messages.iter().fold(0_i64, |sum, message| {
            sum.saturating_add(message.tokens.total())
        });
        let count = messages.iter().fold(0_i32, |sum, message| {
            sum.saturating_add(message.message_count)
        });
        let known = known_counts.entry(id.clone()).or_default();
        *known = (*known).max(count);
        let legacy_total = legacy_sessions.get(&id).map_or(0, |(total, _)| *total);
        // Prefer the copy with more usage, then the one that can date more of it.
        let coverage = (total, dated_tokens);
        if total >= legacy_total
            && selected
                .get(&id)
                .is_none_or(|(current, _, _)| coverage > *current)
        {
            selected.insert(id, (coverage, count, messages));
        }
    }
    let mut messages = legacy;
    messages.retain(|message| !selected.contains_key(&message.session_id));
    messages.extend(selected.into_iter().flat_map(|(id, (_, count, mut rows))| {
        rows[0].message_count += known_counts[&id] - count;
        rows
    }));
    for row in &mut messages {
        if row.session_title.is_none() {
            row.session_title = titles.get(&row.session_id).cloned();
        }
        if row.workspace_key.is_none() {
            if let Some((key, label)) = workspaces.get(&row.session_id) {
                row.set_workspace(Some(key.clone()), label.clone());
            }
        }
    }
    messages
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn sequenced_native_completions_keep_their_subsets_and_only_add_uncovered_usage() {
        let dir = tempdir().unwrap();
        let session = dir.path().join("id");
        fs::create_dir_all(session.join("journal")).unwrap();
        fs::write(
            session.join("meta.json"),
            r#"{"session_id":"id","end_time":"2026-11-30T12:00:00Z"}"#,
        )
        .unwrap();
        let call = |seq| {
            serde_json::json!({"sequence":seq,"type":"action_result","payload":{"result":{
            "type":"completion_succeeded","result":{"usage":{"input_tokens":1200,"output_tokens":200,
            "cached_input_tokens":1000,"cache_write_tokens":20,"reasoning_tokens":50}}}}})
        };
        let projection = serde_json::json!({"sequence":2,"type":"projection_delta","payload":{"delta":[{
            "op":"set_envelope","state":{"session":{"updatedAt":1795867200000_i64,"tokenUsage":{
            "inputTokens":1200,"outputTokens":200,"cachedInputTokens":1000,"totalTokens":1400}}}}]}});
        let contents = format!("{}\n{}\n{}\n", call(1), projection, call(3));
        fs::write(session.join("journal/0000000000000001.jsonl"), contents).unwrap();
        let (rows, dated) = parse_unified_session(&session);
        assert_eq!(dated, 1400);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].timestamp, 1795867200000_i64);
        for row in rows {
            assert_eq!(
                (
                    row.tokens.total(),
                    row.tokens.reasoning,
                    row.tokens.cache_write
                ),
                (1400, 50, 20)
            );
        }

        let generation = session.join("generations/0000000000000001");
        fs::create_dir_all(&generation).unwrap();
        let current = serde_json::json!({"session_id":"id","snapshot_sequence":2,"generation":"0000000000000001"});
        fs::write(session.join("CURRENT"), current.to_string()).unwrap();
        let snapshot = serde_json::json!({"session_id":"id","snapshot_sequence":2,
            "snapshot":{"session":{"createdAt":1795867200000_i64,"tokenUsage":{
            "inputTokens":1200,"outputTokens":200,"cachedInputTokens":1000,"totalTokens":1400}}}});
        fs::write(
            generation.join("projection-state.json"),
            snapshot.to_string(),
        )
        .unwrap();
        fs::remove_file(session.join("journal/0000000000000001.jsonl")).unwrap();
        let tail = session.join("journal/0000000000000003.jsonl");
        fs::write(&tail, format!("{}\n", call(3))).unwrap();
        fs::remove_file(session.join("meta.json")).unwrap();
        let resumed = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_796_040_000);
        File::options()
            .write(true)
            .open(&tail)
            .unwrap()
            .set_modified(resumed)
            .unwrap();
        let (rotated, _) = parse_unified_session(&session);
        assert_eq!(rotated.len(), 2);
        assert_eq!(rotated[0].tokens.total(), 1400);
        assert_eq!(rotated[1].tokens.total(), 1400);
        assert!(crate::claude_desktop::is_undated_balance(&rotated[1]));
        assert_eq!(rotated[1].tokens.reasoning, 50);

        let mut settled = projection;
        settled["sequence"] = 4.into();
        let public = &mut settled["payload"]["delta"][0]["state"]["session"];
        public["updatedAt"] = 1_796_040_000_000_i64.into();
        public["tokenUsage"] = serde_json::json!({"inputTokens":2400,"outputTokens":400,
            "cachedInputTokens":2000,"totalTokens":2800});
        fs::write(tail, format!("{}\n{settled}\n", call(3))).unwrap();
        let (settled_rows, _) = parse_unified_session(&session);
        assert_eq!(settled_rows.len(), 2);
        assert_eq!(
            settled_rows
                .iter()
                .map(|row| row.tokens.total())
                .sum::<i64>(),
            2800
        );
    }

    #[test]
    fn equal_totals_prefer_retained_journal_dates() {
        let dir = tempdir().unwrap();
        let snapshot_only = dir.path().join("first/session");
        let with_journal = dir.path().join("second/session");
        let created = 1_795_924_800_000_i64;
        let next_day = created + 86_400_000;
        for path in [&snapshot_only, &with_journal] {
            let generation = path.join("generations/0000000000000002");
            fs::create_dir_all(&generation).unwrap();
            fs::write(
                path.join("CURRENT"),
                r#"{"session_id":"session","generation":"0000000000000002","snapshot_sequence":2}"#,
            )
            .unwrap();
            fs::write(
                generation.join("projection-state.json"),
                serde_json::json!({"session_id":"session","snapshot_sequence":2,"snapshot":{
                    "session":{"createdAt":created,"tokenUsage":{"inputTokens":2400,
                        "outputTokens":400,"cachedInputTokens":2000,"totalTokens":2800}}
                }})
                .to_string(),
            )
            .unwrap();
        }
        let journal = with_journal.join("journal");
        fs::create_dir_all(&journal).unwrap();
        let mut records = String::new();
        for (sequence, timestamp) in [(1, created), (2, next_day)] {
            let record = serde_json::json!({"type":"projection_delta","sequence":sequence,
            "payload":{"delta":[{"op":"set_envelope","state":{"session":{
                "updatedAt":timestamp,"tokenUsage":{"inputTokens":1200*sequence,
                    "outputTokens":200*sequence,"cachedInputTokens":1000*sequence,
                    "totalTokens":1400*sequence}
            }}}]}});
            records.push_str(&format!("{record}\n"));
        }
        fs::write(journal.join("0000000000000001.jsonl"), records).unwrap();

        let fallback = dir.path().join("fallback/session");
        fs::create_dir_all(&fallback).unwrap();
        fs::write(
            fallback.join("meta.json"),
            r#"{"session_id":"session","stats":{"steps":5,"session_prompt_tokens":2400,"session_completion_tokens":400,"session_cached_tokens":2000}}"#,
        ).unwrap();
        let undated_journal = snapshot_only.join("journal");
        fs::create_dir_all(&undated_journal).unwrap();
        let undated_records = fs::read_to_string(journal.join("0000000000000001.jsonl")).unwrap();
        let mut undated = String::new();
        for line in undated_records.lines() {
            let mut record: Value = serde_json::from_str(line).unwrap();
            record["payload"]["delta"][0]["state"]["session"]["updatedAt"] = Value::Null;
            undated.push_str(&format!("{record}\n"));
        }

        fs::write(
            snapshot_only.join("meta.json"),
            r#"{"session_id":"session","stats":{"steps":7}}"#,
        )
        .unwrap();
        let mut legacy = vibe_message(
            &serde_json::json!({"title":"Known title","origin_directory":"/projects/vibe"}),
            "session",
            created,
            TokenBreakdown {
                input: 400,
                output: 400,
                cache_read: 2000,
                ..Default::default()
            },
        );
        legacy.message_count = 5;
        let snapshot_rows = merge_sessions(
            std::slice::from_ref(&snapshot_only),
            vec![legacy.clone()],
            |_, _| {},
        );
        assert_eq!(
            (
                snapshot_rows[0].message_count,
                snapshot_rows[0].session_title.as_deref(),
                snapshot_rows[0].workspace_key.as_deref()
            ),
            (7, Some("Known title"), Some("/projects/vibe")),
        );

        fs::write(undated_journal.join("0000000000000001.jsonl"), undated).unwrap();
        let rows = merge_sessions(&[snapshot_only, fallback, with_journal], vec![], |_, _| {});
        assert_eq!(rows.len(), 2);
        assert_eq!(rows.iter().map(|row| row.message_count).sum::<i32>(), 7);
        assert_eq!(
            rows.iter()
                .find(|row| row.timestamp == next_day)
                .unwrap()
                .tokens
                .total(),
            1400
        );
    }

    #[test]
    fn test_parse_vibe_v2_metadata() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().join("session_20261010_080000_abc123");
        std::fs::create_dir_all(&session_dir).unwrap();
        let meta_file = session_dir.join("meta.json");

        let json = r#"{
            "session_id": "019e1e27-6f8e-73cb-b0eb-78da684e5111",
            "start_time": "2026-10-10T08:00:00Z",
            "end_time": "2026-10-10T08:05:00Z",
            "title": "Refactor parser",
            "origin_directory": "/home/ubuntu/repo",
            "environment": {
                "working_directory": "/home/ubuntu/repo"
            },
            "config": {
                "active_model": "codestral-latest"
            },
            "stats": {
                "steps": 3,
                "session_prompt_tokens": 15000,
                "session_completion_tokens": 1200,
                "session_cached_tokens": 5000
            }
        }"#;
        std::fs::write(&meta_file, json).unwrap();

        let msgs = parse_vibe_file(&meta_file);
        assert_eq!(msgs.len(), 1);
        let msg = &msgs[0];
        assert_eq!(msg.client, "vibe");
        assert_eq!(msg.session_id, "019e1e27-6f8e-73cb-b0eb-78da684e5111");
        assert_eq!(msg.model_id, "codestral-latest");
        assert_eq!(msg.provider_id, "mistralai");
        assert_eq!(msg.tokens.input, 10000); // 15000 - 5000
        assert_eq!(msg.tokens.output, 1200);
        assert_eq!(msg.tokens.cache_read, 5000);
        assert_eq!(msg.message_count, 3);
        assert_eq!(msg.session_title.as_deref(), Some("Refactor parser"));
        assert_eq!(msg.workspace_key.as_deref(), Some("/home/ubuntu/repo"));
    }

    #[test]
    fn test_parse_vibe_v1_legacy_format() {
        let dir = tempdir().unwrap();
        let session_file = dir.path().join("session_20260901_010203.json");

        let json = r#"{
            "metadata": {
                "session_id": "legacy-session-1",
                "start_time": "2026-09-01T01:02:03Z",
                "active_model": "mistral-large-latest",
                "stats": {
                    "steps": 1,
                    "session_prompt_tokens": 8000,
                    "session_completion_tokens": 500,
                    "session_cached_tokens": 0
                }
            },
            "messages": []
        }"#;
        std::fs::write(&session_file, json).unwrap();

        let msgs = parse_vibe_file(&session_file);
        assert_eq!(msgs.len(), 1);
        let msg = &msgs[0];
        assert_eq!(msg.client, "vibe");
        assert_eq!(msg.session_id, "legacy-session-1");
        assert_eq!(msg.model_id, "mistral-large-latest");
        assert_eq!(msg.tokens.input, 8000);
        assert_eq!(msg.tokens.output, 500);
        assert_eq!(msg.tokens.cache_read, 0);
    }

    #[test]
    fn test_parse_vibe_skips_zero_usage() {
        let dir = tempdir().unwrap();
        let meta_file = dir.path().join("meta.json");

        let json = r#"{
            "session_id": "zero-session",
            "stats": {
                "session_prompt_tokens": 0,
                "session_completion_tokens": 0,
                "session_cached_tokens": 0
            }
        }"#;
        std::fs::write(&meta_file, json).unwrap();

        let msgs = parse_vibe_file(&meta_file);
        assert!(msgs.is_empty());
    }

    #[test]
    fn test_parse_vibe_uses_configured_provider_of_active_model() {
        let dir = tempdir().unwrap();

        // Older `meta.json` files dump the whole config, where `models` is a
        // list of `{name, provider, alias}` records.
        let legacy_file = dir.path().join("session_legacy-gpt/meta.json");
        std::fs::create_dir_all(legacy_file.parent().unwrap()).unwrap();
        std::fs::write(
            &legacy_file,
            r#"{
                "session_id": "legacy-gpt",
                "start_time": "2026-10-01T10:00:00+00:00",
                "config": {
                    "active_model": "gpt-5",
                    "providers": [
                        {"name": "mistral", "api_base": "https://api.mistral.ai/v1"},
                        {"name": "openai", "api_base": "https://api.openai.com/v1"}
                    ],
                    "models": [
                        {"name": "mistral-vibe-cli-latest", "provider": "mistral", "alias": "devstral-2"},
                        {"name": "gpt-5", "provider": "openai", "alias": "gpt-5"}
                    ]
                },
                "stats": {
                    "session_prompt_tokens": 100000,
                    "session_completion_tokens": 5000,
                    "session_cached_tokens": 40000,
                    "steps": 4
                }
            }"#,
        )
        .unwrap();

        let msgs = parse_vibe_file(&legacy_file);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].model_id, "gpt-5");
        assert_eq!(msgs[0].provider_id, "openai");
        // Mistral does not serve or bill this session, and the session does
        // not record another billing channel.
        assert_eq!(msgs[0].billing_identity, BillingIdentity::Unknown);

        // Current `meta.json` snapshots key `models` by alias. A user-defined
        // provider is reported under its own name.
        let meta_file = write_unified_session(
            dir.path(),
            r#"{
                "session_id": "local-qwen",
                "config": {
                    "active_model": "qwen-local",
                    "models": {
                        "mistral-medium-3.5": {"name": "mistral-vibe-cli-latest", "provider": "mistral", "alias": "mistral-medium-3.5"},
                        "qwen-local": {"name": "qwen3-coder", "provider": "llamacpp", "alias": "qwen-local"}
                    }
                },
                "stats": {"session_prompt_tokens": 2000, "session_completion_tokens": 100}
            }"#,
            &[],
        );
        let msgs = parse_vibe_file(&meta_file);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].provider_id, "llamacpp");
        assert_eq!(msgs[0].billing_identity, BillingIdentity::Unknown);
    }

    #[test]
    fn test_parse_vibe_mistral_provider_keeps_hosted_billing_channel() {
        let dir = tempdir().unwrap();

        // A model served through the `mistral` provider stays on Mistral's
        // hosted channel, even when its name carries another family.
        let meta_file = write_unified_session(
            dir.path(),
            r#"{
                "session_id": "hosted-glm",
                "config": {
                    "active_model": "zai-glm-5-3",
                    "models": {
                        "zai-glm-5-3": {"name": "zai-glm-5-3", "provider": "mistral", "alias": "zai-glm-5-3"}
                    }
                },
                "stats": {"session_prompt_tokens": 2000, "session_completion_tokens": 100}
            }"#,
            &[],
        );
        let msgs = parse_vibe_file(&meta_file);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].provider_id, "mistralai");
        assert_eq!(msgs[0].billing_identity.id(), Some("mistral"));
    }

    fn write_unified_session(dir: &Path, meta_json: &str, journal: &[(&str, &str)]) -> PathBuf {
        let session_dir = dir
            .join("unified")
            .join("02319c03-8ba2-c2ba-9b18-713e5bde0ddd");
        std::fs::create_dir_all(session_dir.join("journal")).unwrap();
        let meta_file = session_dir.join("meta.json");
        std::fs::write(&meta_file, meta_json).unwrap();
        for (name, content) in journal {
            std::fs::write(session_dir.join("journal").join(name), content).unwrap();
        }
        meta_file
    }

    #[test]
    fn test_parse_vibe_unified_journal_aggregates_usage() {
        let dir = tempdir().unwrap();

        let meta_json = r#"{
            "session_id": "02319c03-8ba2-c2ba-9b18-713e5bde0ddd",
            "start_time": "2026-11-29T18:30:22.205000+00:00",
            "end_time": "2026-11-29T18:36:34.674000+00:00",
            "title": "Tokscale upstream sync",
            "origin_directory": "/home/ataide/developer/OSS/tokscale",
            "config": {
                "active_model": "zai-glm-5-3",
                "model_name": "zai-glm-5-3"
            }
        }"#;

        // Noise the journal also contains: the `contextUsage` envelope is a
        // context snapshot (not billing data), failed completions carry no
        // usage, and the trailing line of a live journal is torn.
        let journal_one = concat!(
            // `contextUsage` is the current context composition, not billing
            // data, and must stay ignored. The `tokenUsage` snapshot is a
            // stale cumulative figure that the retained calls already exceed,
            // so the per-call sums win every bucket.
            "{\"type\":\"projection_delta\",\"payload\":{\"delta\":[{\"op\":\"set_envelope\",\"state\":{\"session\":{\"contextUsage\":{\"inputTokens\":999999,\"outputTokens\":999999,\"cachedInputTokens\":0,\"totalTokens\":1999998},\"tokenUsage\":{\"inputTokens\":5000,\"outputTokens\":100,\"cachedInputTokens\":4000,\"totalTokens\":5100}}}}]}}\n",
            "{\"type\":\"action_result\",\"payload\":{\"action_id\":\"a1\",\"result\":{\"action_id\":\"a1\",\"type\":\"completion_succeeded\",\"result\":{\"finish_reason\":\"tool_call\",\"usage\":{\"input_tokens\":30000,\"output_tokens\":1200,\"cached_input_tokens\":25000,\"cache_write_tokens\":500,\"reasoning_tokens\":300,\"total_tokens\":31200}}}}}\n",
            "{\"type\":\"action_result\",\"payload\":{\"result\":{\"type\":\"completion_failed\",\"result\":{\"error\":\"boom\"}}}}\n",
            "  {\"type\": \"action_result\"\n",
        );
        let journal_two = "{\"type\":\"action_result\",\"payload\":{\"action_id\":\"a2\",\"result\":{\"action_id\":\"a2\",\"type\":\"completion_succeeded\",\"result\":{\"finish_reason\":\"stop\",\"usage\":{\"input_tokens\":10000,\"output_tokens\":800,\"cached_input_tokens\":8000,\"cache_write_tokens\":0,\"reasoning_tokens\":200,\"total_tokens\":10800}}}}}\n";

        let meta_file = write_unified_session(
            dir.path(),
            meta_json,
            &[
                ("0000000000000005.jsonl", journal_one),
                ("0000000000000006.jsonl", journal_two),
            ],
        );

        let msgs = parse_vibe_file(&meta_file);
        assert_eq!(msgs.len(), 1);
        let msg = &msgs[0];
        assert_eq!(msg.client, "vibe");
        assert_eq!(msg.session_id, "02319c03-8ba2-c2ba-9b18-713e5bde0ddd");
        assert_eq!(msg.model_id, "zai-glm-5-3");
        // Vibe bills through Mistral even for partner models whose name
        // carries another publisher's family.
        assert_eq!(msg.provider_id, "mistralai");
        assert_eq!(msg.billing_identity.id(), Some("mistral"));
        assert!(matches!(
            msg.billing_identity,
            BillingIdentity::Known {
                origin: BillingIdentityOrigin::KnownHostedChannel,
                ..
            }
        ));
        // 40000 raw input - 33000 cached - 500 cache-written
        assert_eq!(msg.tokens.input, 6500);
        // 2000 raw output - 500 reasoning
        assert_eq!(msg.tokens.output, 1500);
        assert_eq!(msg.tokens.cache_read, 33000);
        assert_eq!(msg.tokens.cache_write, 500);
        assert_eq!(msg.tokens.reasoning, 500);
        // Buckets sum back to the journal's own totals: 31200 + 10800.
        assert_eq!(msg.tokens.total(), 42000);
        assert_eq!(msg.message_count, 2);
        assert_eq!(msg.session_title.as_deref(), Some("Tokscale upstream sync"));
        assert_eq!(
            msg.workspace_key.as_deref(),
            Some("/home/ataide/developer/OSS/tokscale")
        );
        assert!(msg.timestamp > 0);
    }

    #[test]
    fn test_parse_vibe_unified_envelope_recovers_rotated_journal_usage() {
        let dir = tempdir().unwrap();

        let meta_json = r#"{
            "session_id": "02319c03-8ba2-c2ba-9b18-713e5bde0ddd",
            "start_time": "2026-11-29T18:30:22.205000+00:00",
            "end_time": "2026-11-29T19:15:00.000000+00:00",
            "config": {
                "active_model": "zai-glm-5-3"
            }
        }"#;

        // A post-rotation journal: only the two most recent calls are still
        // enumerable, while the cumulative `tokenUsage` envelope carries the
        // whole session, including the calls whose segments rotated away.
        let journal = concat!(
            "{\"type\":\"projection_delta\",\"payload\":{\"delta\":[{\"op\":\"set_envelope\",\"state\":{\"session\":{\"tokenUsage\":{\"inputTokens\":1000000,\"outputTokens\":50000,\"cachedInputTokens\":900000,\"totalTokens\":1050000}}}}]}}\n",
            "{\"type\":\"action_result\",\"payload\":{\"result\":{\"type\":\"completion_succeeded\",\"result\":{\"usage\":{\"input_tokens\":30000,\"output_tokens\":1200,\"cached_input_tokens\":25000,\"cache_write_tokens\":500,\"reasoning_tokens\":300,\"total_tokens\":31200}}}}}\n",
            "{\"type\":\"action_result\",\"payload\":{\"result\":{\"type\":\"completion_succeeded\",\"result\":{\"usage\":{\"input_tokens\":10000,\"output_tokens\":800,\"cached_input_tokens\":8000,\"cache_write_tokens\":0,\"reasoning_tokens\":200,\"total_tokens\":10800}}}}}\n",
        );

        let meta_file = write_unified_session(
            dir.path(),
            meta_json,
            &[("0000000000002125.jsonl", journal)],
        );

        let msgs = parse_vibe_file(&meta_file);
        assert_eq!(msgs.len(), 1);
        let msg = &msgs[0];
        // The envelope wins every bucket it covers: 1000000 raw input -
        // 900000 cached - 500 cache-written.
        assert_eq!(msg.tokens.input, 99500);
        // The envelope's output figure carries no reasoning split, so the
        // journal's reasoning bucket must not be added on top of it.
        assert_eq!(msg.tokens.output, 50000);
        assert_eq!(msg.tokens.cache_read, 900000);
        assert_eq!(msg.tokens.cache_write, 500);
        assert_eq!(msg.tokens.reasoning, 0);
        // Buckets sum back to the envelope's own total.
        assert_eq!(msg.tokens.total(), 1050000);
        // Call counts stay journal-based: the envelope carries no count.
        assert_eq!(msg.message_count, 2);
    }

    #[test]
    fn test_parse_vibe_unified_seeds_envelope_from_current_generation() {
        let dir = tempdir().unwrap();

        let meta_json = r#"{
            "session_id": "sess-after-refold",
            "start_time": "2026-11-29T18:30:22+00:00",
            "end_time": "2026-11-29T19:00:00+00:00",
            "config": {"active_model": "mistral-medium-3.5"}
        }"#;

        // A later fold rotated away every segment that carried a
        // `set_envelope`: the retained segments hold only an empty
        // facts-only projection delta and a fresh empty segment. The folded
        // cumulative usage survives only in the generation `CURRENT` names.
        let meta_file = write_unified_session(
            dir.path(),
            meta_json,
            &[
                (
                    "0000000000000008.jsonl",
                    "{\"type\":\"projection_delta\",\"sequence\":8,\"payload\":{\"delta\":[],\"watermark\":9,\"session_api\":{}}}\n",
                ),
                ("0000000000000009.jsonl", ""),
            ],
        );
        let session_dir = meta_file.parent().unwrap();
        std::fs::write(
            session_dir.join("CURRENT"),
            r#"{"generation":"0000000000000007","snapshot_sequence":7}"#,
        )
        .unwrap();
        let generation_dir = session_dir.join("generations/0000000000000007");
        std::fs::create_dir_all(&generation_dir).unwrap();
        std::fs::write(
            generation_dir.join("projection-state.json"),
            r#"{"projection_state_version":1,"session_id":"sess-after-refold","snapshot_sequence":7,"watermark":9,"snapshot":{"session":{"id":"sess-after-refold","tokenUsage":{"inputTokens":500000,"outputTokens":20000,"cachedInputTokens":400000,"totalTokens":520000}}}}"#,
        )
        .unwrap();
        // A superseded generation must not be read: `CURRENT` decides.
        let stale_dir = session_dir.join("generations/0000000000000005");
        std::fs::create_dir_all(&stale_dir).unwrap();
        std::fs::write(
            stale_dir.join("projection-state.json"),
            r#"{"snapshot":{"session":{"tokenUsage":{"inputTokens":9000000,"outputTokens":9000000,"cachedInputTokens":0,"totalTokens":18000000}}}}"#,
        )
        .unwrap();

        let msgs = parse_vibe_file(&meta_file);
        assert_eq!(msgs.len(), 1);
        let msg = &msgs[0];
        assert_eq!(msg.session_id, "sess-after-refold");
        // 500000 raw input - 400000 cached
        assert_eq!(msg.tokens.input, 100000);
        assert_eq!(msg.tokens.output, 20000);
        assert_eq!(msg.tokens.cache_read, 400000);
        assert_eq!(msg.tokens.total(), 520000);
    }

    #[test]
    fn test_parse_vibe_unified_dates_multi_day_session_by_start_time() {
        let dir = tempdir().unwrap();

        // A session that ran Dec 5 and was resumed Dec 10 (the resume turn
        // failed, so it added no usage). The journal retains only the
        // cumulative envelope from the resume, whose `updatedAt` is Dec 10.
        // The row must stay dated by the session's `start_time`: dating it by
        // `end_time` would relocate the whole session onto the resume day and
        // rewrite every earlier daily total retroactively.
        let meta_json = r#"{
            "session_id": "resumed-multiday-session",
            "start_time": "2026-12-05T12:04:19.087000+00:00",
            "end_time": "2026-12-10T04:31:42.636000+00:00",
            "config": {"active_model": "mistral-large-4-0"}
        }"#;
        let journal = "{\"type\":\"projection_delta\",\"payload\":{\"delta\":[{\"op\":\"set_envelope\",\"state\":{\"session\":{\"tokenUsage\":{\"inputTokens\":1000000,\"outputTokens\":5000,\"cachedInputTokens\":900000,\"totalTokens\":1005000},\"updatedAt\":1796877102636}}}]}}\n";

        let meta_file = write_unified_session(
            dir.path(),
            meta_json,
            &[("0000000000008307.jsonl", journal)],
        );

        let msgs = parse_vibe_file(&meta_file);
        assert_eq!(msgs.len(), 1);
        let msg = &msgs[0];
        assert_eq!(msg.session_id, "resumed-multiday-session");
        assert_eq!(msg.tokens.input, 100000);
        assert_eq!(msg.tokens.output, 5000);
        assert_eq!(msg.tokens.cache_read, 900000);
        // `start_time` (Dec 5), not `end_time` / envelope `updatedAt` (Dec 10).
        assert_eq!(msg.timestamp, 1796472259087);
    }

    #[test]
    fn test_parse_vibe_unified_without_journal_or_usage_is_skipped() {
        let dir = tempdir().unwrap();

        // No `stats` and no `journal/` sibling: nothing to price.
        let meta_file = write_unified_session(
            dir.path(),
            r#"{"session_id": "no-journal", "config": {"active_model": "codestral-latest"}}"#,
            &[],
        );
        assert!(parse_vibe_file(&meta_file).is_empty());

        // A journal whose completions all report zero usage is skipped too,
        // matching the `stats`-format behavior.
        let zero_journal = "{\"type\":\"action_result\",\"payload\":{\"result\":{\"type\":\"completion_succeeded\",\"result\":{\"usage\":{\"input_tokens\":0,\"output_tokens\":0,\"cached_input_tokens\":0}}}}}\n";
        let meta_file = write_unified_session(
            dir.path(),
            r#"{"session_id": "zero-journal", "config": {"active_model": "codestral-latest"}}"#,
            &[("0000000000000001.jsonl", zero_journal)],
        );
        assert!(parse_vibe_file(&meta_file).is_empty());
    }
}
