//! Shared parsers for Tencent CodeBuddy / WorkBuddy session formats.

use super::utils::for_each_json_line;
use super::{normalize_workspace_key, workspace_label_from_key, PerformanceTiming, UnifiedMessage};
use crate::{provider_identity, TokenBreakdown};
use chrono::TimeZone;
use serde::Deserialize;
use std::collections::HashMap;
use std::path::Path;

const DEFAULT_PROVIDER: &str = "tencent";

/// Shared base parser version for the Tencent buddy transcript format.
///
/// CodeBuddy and WorkBuddy both parse their detailed JSONL transcripts and
/// IDE extension logs through this module ([`parse_jsonl_file`] /
/// [`parse_extension_log_file`]), so a change here alters what byte-identical
/// sources parse to for both clients at once. Bump this base when that
/// happens; `message_cache::parser_version()` derives each member's version
/// from it (base plus a per-client offset that preserves independent history)
/// so no member can be left serving stale cache entries.
///
/// Version 2 anchors extension-log settlements on the preceding
/// `Model prepared:` line and reports the elapsed generation window as
/// `duration_ms`.
///
/// Version 3 spreads the wall-clock duration recorded by each `turn-metrics`
/// line over the usage rows of that turn as independent performance timing,
/// so JSONL transcripts report throughput without extending activity spans.
///
/// Version 4 caps cached input at the inclusive prompt total when the
/// provider reports more cache hits than prompt tokens.
///
/// Version 5 (downstream) retires upstream's version 4 rows, which lack the
/// downstream settlement dates, model attribution and turn timing.
///
/// Version 6 uses raw model-call latency when a turn has no usable metrics.
pub(crate) const TENCENT_BUDDY_PARSER_BASE_VERSION: u32 = 6;

#[derive(Debug, Deserialize)]
struct BuddyLine {
    id: Option<String>,
    timestamp: Option<i64>,
    #[serde(rename = "type")]
    line_type: Option<String>,
    role: Option<String>,
    status: Option<String>,
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
    cwd: Option<String>,
    /// Wall-clock length of a completed user turn, recorded on the
    /// `turn-metrics` line CodeBuddy writes after the final reply.
    #[serde(rename = "durationMs")]
    duration_ms: Option<i64>,
    message: Option<BuddyMessage>,
    #[serde(rename = "providerData")]
    provider_data: Option<BuddyProviderData>,
}

#[derive(Debug, Deserialize)]
struct BuddyMessage {
    model: Option<String>,
    usage: Option<BuddyUsage>,
}

#[derive(Debug, Deserialize)]
struct BuddyProviderData {
    model: Option<String>,
    #[serde(rename = "requestModelId")]
    request_model_id: Option<String>,
    #[serde(rename = "messageId")]
    message_id: Option<String>,
    #[serde(rename = "traceId")]
    trace_id: Option<String>,
    usage: Option<BuddyUsage>,
    #[serde(rename = "rawUsage")]
    raw_usage: Option<BuddyUsage>,
}

#[derive(Debug, Clone, Deserialize)]
struct BuddyUsage {
    // Optional CodeBuddy settlement metadata must not invalidate usage.
    #[serde(default)]
    model: serde_json::Value,
    #[serde(default, rename = "modelId")]
    model_id: serde_json::Value,
    #[serde(default, rename = "modelName")]
    model_name: serde_json::Value,
    #[serde(rename = "cachedMissTokens")]
    cached_miss_tokens: Option<i64>,
    #[serde(rename = "cacheMissTokens")]
    cache_miss_tokens: Option<i64>,
    #[serde(rename = "input_tokens")]
    input_tokens: Option<i64>,
    #[serde(rename = "inputTokens")]
    input_tokens_camel: Option<i64>,
    prompt_tokens: Option<i64>,
    total_tokens: Option<i64>,
    #[serde(rename = "totalTokens")]
    total_tokens_camel: Option<i64>,
    #[serde(rename = "output_tokens")]
    output_tokens: Option<i64>,
    #[serde(rename = "outputTokens")]
    output_tokens_camel: Option<i64>,
    completion_tokens: Option<i64>,
    #[serde(rename = "cache_read_input_tokens")]
    cache_read_input_tokens: Option<i64>,
    #[serde(rename = "cacheReadInputTokens")]
    cache_read_input_tokens_camel: Option<i64>,
    #[serde(rename = "cacheTokens")]
    cache_tokens: Option<i64>,
    prompt_cache_hit_tokens: Option<i64>,
    cached_tokens: Option<i64>,
    #[serde(rename = "cache_creation_input_tokens")]
    cache_creation_input_tokens: Option<i64>,
    #[serde(rename = "cacheCreationInputTokens")]
    cache_creation_input_tokens_camel: Option<i64>,
    #[serde(rename = "cachedWriteTokens")]
    cached_write_tokens: Option<i64>,
    prompt_cache_write_tokens: Option<i64>,
    #[serde(rename = "completion_thinking_tokens")]
    completion_thinking_tokens: Option<i64>,
    #[serde(rename = "completionThinkingTokens")]
    completion_thinking_tokens_camel: Option<i64>,
    #[serde(rename = "reasoningTokens")]
    reasoning_tokens: Option<i64>,
    // Malformed optional timing metadata must not discard a valid usage row.
    #[serde(default)]
    model_calls: serde_json::Value,
}

impl BuddyUsage {
    fn model_call_duration_ms(&self) -> Option<i64> {
        // Include time spent retrying, but count the row's tokens only once.
        let duration = self
            .model_calls
            .as_array()?
            .iter()
            .filter_map(|call| call.get("duration_ms")?.as_f64())
            .filter(|ms| *ms > 0.0 && *ms < i64::MAX as f64)
            .sum::<f64>()
            .round();
        (duration > 0.0 && duration < i64::MAX as f64).then_some(duration as i64)
    }

    fn to_breakdown(&self) -> Option<TokenBreakdown> {
        let cache_read = first_positive(&[
            self.cache_read_input_tokens,
            self.cache_read_input_tokens_camel,
            self.cache_tokens,
            self.prompt_cache_hit_tokens,
            self.cached_tokens,
        ]);
        let output = first_present(&[
            self.output_tokens,
            self.output_tokens_camel,
            self.completion_tokens,
        ]);
        let cache_write = first_positive(&[
            self.cache_creation_input_tokens,
            self.cache_creation_input_tokens_camel,
            self.cached_write_tokens,
            self.prompt_cache_write_tokens,
        ]);
        let reasoning = first_present(&[
            self.completion_thinking_tokens,
            self.completion_thinking_tokens_camel,
            self.reasoning_tokens,
        ]);
        let input = self.input_exclusive(cache_read, cache_write, reasoning, output);
        let tokens = TokenBreakdown {
            input: input.max(0),
            output,
            // A negative remainder is the excess cache count, not billable input.
            cache_read: cache_read.saturating_add(input.min(0)),
            cache_write,
            cache_write_1h: 0,
            reasoning,
        };

        (tokens.total() > 0).then_some(tokens)
    }

    /// `cachedMissTokens` / `cacheMissTokens` (extension-log style) already
    /// exclude cached input. Other input fields are ambiguous unless a
    /// reported total proves they include the cache buckets.
    fn input_exclusive(
        &self,
        cache_read: i64,
        cache_write: i64,
        reasoning: i64,
        output: i64,
    ) -> i64 {
        if let Some(miss_input) = self
            .cached_miss_tokens
            .or(self.cache_miss_tokens)
            .map(|tokens| tokens.max(0))
        {
            return miss_input;
        }
        let input = first_present(&[
            self.input_tokens,
            self.input_tokens_camel,
            self.prompt_tokens,
        ]);
        let Some(total) = first_option(&[self.total_tokens, self.total_tokens_camel]) else {
            return input;
        };

        let inclusive_total = input.saturating_add(output);
        let exclusive_total = inclusive_total
            .saturating_add(cache_read)
            .saturating_add(cache_write)
            .saturating_add(reasoning);
        if cache_read > 0 && total.max(0) == inclusive_total && inclusive_total != exclusive_total {
            input.saturating_sub(cache_read)
        } else {
            input
        }
    }
}

fn first_option(values: &[Option<i64>]) -> Option<i64> {
    values.iter().copied().flatten().next()
}

fn first_present(values: &[Option<i64>]) -> i64 {
    values.iter().copied().flatten().next().unwrap_or(0).max(0)
}

fn first_positive(values: &[Option<i64>]) -> i64 {
    values
        .iter()
        .copied()
        .flatten()
        .find(|count| *count > 0)
        .or_else(|| values.iter().copied().flatten().next())
        .unwrap_or(0)
        .max(0)
}

const WORKBUDDY_COPY_PREFIX: &str = "workbuddy-copy:";

pub(crate) fn split_workbuddy_dedup_key(key: &str) -> (&str, &str) {
    key.strip_prefix(WORKBUDDY_COPY_PREFIX)
        .and_then(|key| key.split_once('\0'))
        .map_or((key, ""), |(copies, session)| (session, copies))
}

fn merge_workbuddy_copy_keys(existing_key: String, incoming_key: String) -> String {
    let (_, existing) = split_workbuddy_dedup_key(&existing_key);
    let (session, incoming) = split_workbuddy_dedup_key(&incoming_key);
    if existing.is_empty() {
        incoming_key
    } else if incoming.is_empty() || existing.lines().any(|key| key == incoming) {
        existing_key
    } else {
        // The quoted IDs escape newlines, leaving the separator unambiguous.
        format!("{WORKBUDDY_COPY_PREFIX}{existing}\n{incoming}\0{session}")
    }
}

pub(crate) fn parse_jsonl_file(
    client: &'static str,
    default_model: &'static str,
    path: &Path,
) -> Vec<UnifiedMessage> {
    let fallback_session_id = path
        .file_stem()
        .and_then(|name| name.to_str())
        .unwrap_or("unknown")
        .to_string();
    let fallback_timestamp = super::utils::file_modified_timestamp_ms(path);
    let mut keyed_indices: HashMap<String, usize> = HashMap::new();
    let mut messages: Vec<UnifiedMessage> = Vec::new();
    // Indices of the usage rows produced since the current user turn started.
    // `turn-metrics` closes the turn; its duration is spread over these rows.
    let mut turn_indices: Vec<usize> = Vec::new();

    for_each_json_line(path, &mut |_index, trimmed| {
        let mut bytes = trimmed.as_bytes().to_vec();
        let item = match simd_json::from_slice::<BuddyLine>(&mut bytes) {
            Ok(item) => item,
            Err(_) => return,
        };

        if item.line_type.as_deref() == Some("turn-metrics") {
            spread_turn_duration(&mut messages, &turn_indices, item.duration_ms);
            turn_indices.clear();
            return;
        }

        if item.line_type.as_deref() == Some("message") && item.role.as_deref() == Some("user") {
            turn_indices.clear();
            return;
        }

        let is_assistant_message = item.line_type.as_deref() == Some("message")
            && item.role.as_deref() == Some("assistant");
        let is_function_call = item.line_type.as_deref() == Some("function_call");
        if !is_assistant_message && !is_function_call {
            return;
        }

        if item
            .status
            .as_deref()
            .is_some_and(|status| status != "completed")
        {
            return;
        }

        let provider_data = item.provider_data.as_ref();
        let raw_usage = provider_data.and_then(|provider| provider.raw_usage.as_ref());
        let usage = item
            .message
            .as_ref()
            .and_then(|message| message.usage.as_ref())
            .or_else(|| provider_data.and_then(|provider| provider.usage.as_ref()))
            .or(raw_usage);
        let Some(tokens) = usage.and_then(BuddyUsage::to_breakdown) else {
            return;
        };

        let model_id = provider_data
            .and_then(|provider| provider.model.as_deref())
            .or_else(|| provider_data.and_then(|provider| provider.request_model_id.as_deref()))
            .or_else(|| {
                item.message
                    .as_ref()
                    .and_then(|message| message.model.as_deref())
            })
            .filter(|model| !model.trim().is_empty())
            .unwrap_or(default_model)
            .to_string();
        let provider_id = provider_identity::inferred_provider_from_model(&model_id)
            .unwrap_or(DEFAULT_PROVIDER)
            .to_string();
        let session_id = item
            .session_id
            .unwrap_or_else(|| fallback_session_id.clone());
        let timestamp = item.timestamp.unwrap_or(fallback_timestamp);

        let mut message = UnifiedMessage::new(
            client,
            model_id,
            provider_id,
            session_id.clone(),
            timestamp,
            tokens,
            0.0,
        );

        // WorkBuddy 5.x records latency on each step, even when the tokens
        // come from a different usage field. A later turn metric overrides it.
        if message.tokens.output > 0 || message.tokens.reasoning > 0 {
            message.performance_timing = raw_usage
                .and_then(BuddyUsage::model_call_duration_ms)
                .map(PerformanceTiming::Duration);
        }

        if let Some(workspace_key) = item.cwd.as_deref().and_then(normalize_workspace_key) {
            let workspace_label = workspace_label_from_key(&workspace_key);
            message.set_workspace(Some(workspace_key), workspace_label);
        }

        let provider_message_id = provider_data.and_then(|provider| provider.message_id.as_deref());
        let dedup_key = provider_message_id
            .or_else(|| provider_data.and_then(|provider| provider.trace_id.as_deref()))
            .or(item.id.as_deref())
            .map(|key| format!("{client}:{session_id}:{key}"));
        // Copies retain these three fields. Carry both keys so overlapping
        // files for the same session still fold by provider message.
        message.dedup_key = match (
            client,
            provider_message_id,
            item.id.as_deref(),
            item.timestamp,
            &dedup_key,
        ) {
            ("workbuddy", Some(provider_id), Some(event_id), Some(at), Some(session_key))
                if !provider_id.trim().is_empty() && !event_id.trim().is_empty() =>
            {
                Some(format!(
                    "{WORKBUDDY_COPY_PREFIX}{at}:{provider_id:?}:{event_id:?}\0{session_key}"
                ))
            }
            _ => dedup_key.clone(),
        };

        if let Some(key) = dedup_key {
            if let Some(existing_index) = keyed_indices.get(&key).copied() {
                let existing = &mut messages[existing_index];
                let replace = message.tokens.total() >= existing.tokens.total();
                let merged_key = (client == "workbuddy").then(|| {
                    // Either row's event ID can match a copy in another file.
                    merge_workbuddy_copy_keys(
                        existing.dedup_key.take().unwrap(),
                        message.dedup_key.take().unwrap(),
                    )
                });
                let previous_timing = existing.performance_timing;
                let (winner, other) = if replace {
                    (&mut message, &*existing)
                } else {
                    (&mut *existing, &message)
                };
                if let Some(key) = merged_key {
                    winner.dedup_key = Some(key);
                }
                // A replay cannot replace an already apportioned turn. Within
                // the open turn either copy can supply the step's timing.
                if winner.tokens.output > 0 || winner.tokens.reasoning > 0 {
                    winner.performance_timing = if turn_indices
                        .first()
                        .is_some_and(|&first| existing_index >= first)
                    {
                        winner.performance_timing.or(other.performance_timing)
                    } else {
                        previous_timing
                    };
                }
                if replace {
                    *existing = message;
                }
                return;
            }
            keyed_indices.insert(key, messages.len());
        }

        turn_indices.push(messages.len());
        messages.push(message);
    });

    messages
}

/// Spread a turn's measured wall-clock duration over the usage rows that turn
/// produced, in proportion to their completion and reasoning tokens.
///
/// CodeBuddy writes one `turn-metrics` line per finished user turn, carrying the
/// wall-clock length of that turn and no token counts; the tokens live on the
/// per-step rows. Splitting by generated tokens keeps reasoning-only rows in
/// the measured sample and the aggregate rate equal to the turn's real rate
/// instead of attributing the whole turn to a single step.
///
/// Turn metrics do not provide a per-step start anchor. Keep both usage
/// timestamps and activity spans unchanged: the apportioned duration belongs
/// only to performance timing, not to an interval after each usage timestamp.
fn spread_turn_duration(
    messages: &mut [UnifiedMessage],
    turn_indices: &[usize],
    duration_ms: Option<i64>,
) {
    let Some(duration_ms) = duration_ms.filter(|duration| *duration > 0) else {
        return;
    };
    // Sum and divide in i128: `duration_ms * generated` can exceed i64 for a
    // malformed transcript, and a panic here would take the whole scan down.
    let generated_tokens = |message: &UnifiedMessage| {
        message.tokens.output.max(0) as i128 + message.tokens.reasoning.max(0) as i128
    };
    let total_generated: i128 = turn_indices
        .iter()
        .map(|index| generated_tokens(&messages[*index]))
        .sum();
    if total_generated <= 0 {
        return;
    }
    // The integer remainder goes to the last row that generated tokens, so a
    // trailing input-only row cannot collect time it did not spend.
    let Some(last_positive) = turn_indices
        .iter()
        .rposition(|index| generated_tokens(&messages[*index]) > 0)
    else {
        return;
    };

    // Reserve one millisecond per generated row when the measured duration
    // permits it. Otherwise a small reasoning row can round to zero and vanish
    // from the matched performance counters even in a seconds-long turn.
    let generated_rows = turn_indices
        .iter()
        .filter(|index| generated_tokens(&messages[**index]) > 0)
        .count() as i64;
    let minimum_ms = i64::from(duration_ms >= generated_rows);
    let weighted_duration = duration_ms - minimum_ms * generated_rows;
    let mut assigned = 0i64;
    for (position, index) in turn_indices.iter().enumerate() {
        let message = &mut messages[*index];
        let generated = generated_tokens(message);
        if generated == 0 {
            continue;
        }
        let share = if position == last_positive {
            duration_ms - assigned
        } else {
            minimum_ms + (weighted_duration as i128 * generated / total_generated) as i64
        };
        assigned += share;
        // A zero share must also displace the per-call fallback.
        message.performance_timing = (share > 0).then_some(PerformanceTiming::Duration(share));
    }
}

/// A `Model prepared:` record, keyed by agent id, that anchors the generation
/// clock for the execution the agent reports next.
struct PreparedAgent {
    model_id: String,
    prepared_at_ms: Option<i64>,
}

pub(crate) fn parse_extension_log_file(
    client: &'static str,
    default_model: &'static str,
    path: &Path,
) -> Vec<UnifiedMessage> {
    let fallback_timestamp = super::utils::file_modified_timestamp_ms(path);
    let fallback_session_id = path
        .file_stem()
        .and_then(|name| name.to_str())
        .unwrap_or("extension-log")
        .to_string();
    let mut prepared_by_agent: HashMap<String, PreparedAgent> = HashMap::new();
    let mut messages = Vec::new();

    for_each_json_line(path, &mut |_index, line| {
        if line.contains("[CraftInvokableAgent]") && line.contains("Model prepared:") {
            if let Some((agent_id, model_id)) = parse_model_prepared_line(line) {
                prepared_by_agent.insert(
                    agent_id,
                    PreparedAgent {
                        model_id,
                        prepared_at_ms: parse_log_timestamp_ms(line),
                    },
                );
            }
            return;
        }

        if !line.contains("[AgentReporter]")
            || !line.contains("Agent execution successful with usage:")
        {
            return;
        }

        let Some(agent_id) = bracket_value_after(line, "[AgentReporter]") else {
            return;
        };
        // Consume the anchor the moment the settlement is identified, before
        // its usage is parsed or validated: one `Model prepared:` record
        // describes one execution, and every check below can bail out on a
        // malformed or empty usage. Leaving the anchor in place would hand the
        // next settlement of the same agent a stale clock and bill the whole
        // gap between two executions as one generation.
        let prepared_at = prepared_by_agent
            .get_mut(&agent_id)
            .and_then(|prepared| prepared.prepared_at_ms.take());
        let Some(usage_json) = line.split("Agent execution successful with usage:").nth(1) else {
            return;
        };
        let usage_json = usage_json.trim();
        let Some(json_end) = usage_json.rfind('}') else {
            return;
        };
        let mut bytes = usage_json.as_bytes()[..=json_end].to_vec();
        let usage = match simd_json::from_slice::<BuddyUsage>(&mut bytes) {
            Ok(usage) => usage,
            Err(_) => return,
        };
        let Some(tokens) = usage.to_breakdown() else {
            return;
        };

        // Keep the parsed settlement separately from the timestamp fallback:
        // the file mtime is only good enough to date the message. Using it as
        // the end of the measured window would invent a duration spanning the
        // whole lifetime of the file.
        let parsed_settled_at = parse_log_timestamp_ms(line);
        let settled_at = parsed_settled_at.unwrap_or(fallback_timestamp);
        let settlement_model = if client == "codebuddy" {
            super::codebuddy::concrete_model([&usage.model, &usage.model_id, &usage.model_name])
        } else {
            None
        };
        let model_id = settlement_model
            .or_else(|| {
                prepared_by_agent
                    .get(&agent_id)
                    .map(|prepared| prepared.model_id.as_str())
            })
            .unwrap_or(default_model);
        // Keep the released accounting timestamp at settlement. Performance
        // timing is independent of the activity span, which must not extend
        // past settlement or move usage into the preparation day's archive.
        let performance_timing = match (prepared_at, parsed_settled_at) {
            (Some(prepared_at), Some(settled_at)) if settled_at > prepared_at => {
                Some(PerformanceTiming::Duration(settled_at - prepared_at))
            }
            _ => None,
        };
        let provider_id = provider_identity::inferred_provider_from_model(model_id)
            .unwrap_or(DEFAULT_PROVIDER)
            .to_string();
        let mut message = UnifiedMessage::new(
            client,
            model_id,
            provider_id,
            agent_id.clone(),
            settled_at,
            tokens,
            0.0,
        );
        message.performance_timing = performance_timing;
        // Key on the SECOND, not the millisecond. The same [AgentReporter] line
        // is written to multiple sinks (the extension's own log AND the host's
        // output-channel log), each prefixed by its own logger a few ms apart, so
        // a millisecond key double-counts every mirrored execution. Distinct
        // executions of the same agent with identical usage are seconds-to-minutes
        // apart, so second granularity still keeps them separate (the timestamp
        // was added to this key precisely to protect those).
        //
        // This keys on the settlement time rather than on `timestamp`: the
        // anchor can differ by a few ms between mirrored sinks, and only the
        // settlement is guaranteed to agree across them.
        let dedup_second = settled_at.div_euclid(1000);
        message.dedup_key = Some(format!(
            "{client}:extension-log:{agent_id}:{dedup_second}:{}:{}:{}:{}:{}",
            message.tokens.input,
            message.tokens.output,
            message.tokens.cache_read,
            message.tokens.cache_write,
            message.tokens.reasoning
        ));

        if let Some(workspace_key) = workspace_from_log_path(path) {
            let workspace_label = workspace_label_from_key(&workspace_key);
            message.set_workspace(Some(workspace_key), workspace_label);
        }
        if message.session_id.is_empty() {
            message.session_id = fallback_session_id.clone().into();
        }

        messages.push(message);
    });

    messages
}

pub(crate) fn is_jsonl_source(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("jsonl"))
}

pub(crate) fn is_extension_log_source(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("log"))
}

fn parse_model_prepared_line(line: &str) -> Option<(String, String)> {
    let agent_id = bracket_value_after(line, "[CraftInvokableAgent]")?;
    let marker = "Model prepared:";
    let after_marker = line.split(marker).nth(1)?.trim();
    let model_id = after_marker
        .rsplit_once('(')
        .and_then(|(_, tail)| tail.split_once(')').map(|(model, _)| model.trim()))
        .filter(|model| !model.is_empty())
        .unwrap_or(after_marker)
        .to_string();
    Some((agent_id, model_id))
}

fn bracket_value_after(line: &str, marker: &str) -> Option<String> {
    let after_marker = line.split(marker).nth(1)?;
    let start = after_marker.find('[')?;
    let after_open = &after_marker[start + 1..];
    let end = after_open.find(']')?;
    let value = after_open[..end].trim();
    (!value.is_empty()).then(|| value.to_string())
}

fn parse_log_timestamp_ms(line: &str) -> Option<i64> {
    let raw = if let Some(rest) = line.strip_prefix('[') {
        rest.split_once(']')?.0.trim()
    } else {
        line.split_once(" [")
            .map(|(timestamp, _)| timestamp.trim())
            .unwrap_or(line.trim())
    };

    let (date, time) = raw.split_once(' ')?;
    let separator = if date.contains('/') { '/' } else { '-' };
    let parts = date
        .split(separator)
        .filter_map(|part| part.parse::<u32>().ok())
        .collect::<Vec<_>>();
    if parts.len() != 3 {
        return super::utils::parse_timestamp_str(raw);
    }

    let normalized = format!("{:04}-{:02}-{:02} {}", parts[0], parts[1], parts[2], time);
    parse_local_naive_timestamp_ms(&normalized)
        .or_else(|| super::utils::parse_timestamp_str(&normalized))
}

fn parse_local_naive_timestamp_ms(value: &str) -> Option<i64> {
    for format in ["%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%d %H:%M:%S"] {
        if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(value, format) {
            return match chrono::Local.from_local_datetime(&naive) {
                chrono::LocalResult::Single(dt) => Some(dt.timestamp_millis()),
                chrono::LocalResult::Ambiguous(earlier, _) => Some(earlier.timestamp_millis()),
                chrono::LocalResult::None => None,
            };
        }
    }

    None
}

fn workspace_from_log_path(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_str()?;
    let workspace = stem.split("__").next().unwrap_or(stem);
    normalize_workspace_key(workspace)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_jsonl_file_reads_assistant_usage() {
        let dir = tempfile::tempdir().unwrap();
        let project_dir = dir.path().join("projects").join("c-Users-alice-repo");
        std::fs::create_dir_all(&project_dir).unwrap();
        let path = project_dir.join("session-1.jsonl");
        std::fs::write(
            &path,
            r#"{"id":"user-1","timestamp":1780000000000,"type":"message","role":"user","sessionId":"session-1","cwd":"/Users/alice/repo"}
{"id":"assistant-1","timestamp":1780000000100,"type":"message","role":"assistant","status":"completed","sessionId":"session-1","cwd":"/Users/alice/repo","providerData":{"model":"glm-5.2","messageId":"msg-1"},"message":{"usage":{"input_tokens":24486,"output_tokens":3,"total_tokens":24489,"cache_read_input_tokens":14720}}}"#,
        )
        .unwrap();

        let messages = parse_jsonl_file("codebuddy", "codebuddy", &path);

        assert_eq!(messages.len(), 1);
        let message = &messages[0];
        assert_eq!(message.client, "codebuddy");
        assert_eq!(message.model_id, "glm-5.2");
        // `inferred_provider_from_model` recognizes "glm" and infers "zai"
        // (Zhipu AI), taking precedence over the DEFAULT_PROVIDER ("tencent")
        // fallback — consistent with how every other model family (claude,
        // gpt, etc.) is attributed to its real provider rather than the
        // client name. DEFAULT_PROVIDER only applies when inference can't
        // identify the model at all.
        assert_eq!(message.provider_id, "zai");
        assert_eq!(message.session_id, "session-1");
        assert_eq!(message.tokens.input, 9766);
        assert_eq!(message.tokens.output, 3);
        assert_eq!(message.tokens.cache_read, 14720);
        assert_eq!(message.tokens.total(), 24489);
        assert_eq!(message.workspace_label.as_deref(), Some("repo"));
        assert_eq!(
            message.dedup_key.as_deref(),
            Some("codebuddy:session-1:msg-1")
        );
    }

    #[test]
    fn parse_jsonl_file_keeps_ambiguous_raw_usage_input_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session-2.jsonl");
        std::fs::write(
            &path,
            r#"{"id":"call-1","timestamp":1780000000100,"type":"function_call","sessionId":"session-2","providerData":{"requestModelId":"glm-5.2","messageId":"msg-2","rawUsage":{"prompt_tokens":3,"completion_tokens":2,"prompt_cache_hit_tokens":4,"prompt_cache_write_tokens":4,"completion_thinking_tokens":5}}}"#,
        )
        .unwrap();

        let messages = parse_jsonl_file("workbuddy", "workbuddy", &path);

        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].client, "workbuddy");
        assert_eq!(messages[0].tokens.input, 3);
        assert_eq!(messages[0].tokens.output, 2);
        assert_eq!(messages[0].tokens.cache_read, 4);
        assert_eq!(messages[0].tokens.cache_write, 4);
        assert_eq!(messages[0].tokens.reasoning, 5);
        assert_eq!(messages[0].tokens.total(), 18);
    }

    #[test]
    fn parse_jsonl_file_does_not_double_count_inclusive_cache_input() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session-cache.jsonl");
        std::fs::write(
            &path,
            r#"{"id":"assistant-1","timestamp":1780000000100,"type":"message","role":"assistant","status":"completed","sessionId":"session-cache","cwd":"/Users/alice/repo","providerData":{"model":"glm-5.2","messageId":"msg-1"},"message":{"usage":{"input_tokens":113415,"output_tokens":990,"total_tokens":114405,"cache_read_input_tokens":112224}}}"#,
        )
        .unwrap();

        let messages = parse_jsonl_file("workbuddy", "workbuddy", &path);

        assert_eq!(messages.len(), 1);
        let message = &messages[0];
        assert_eq!(message.tokens.input, 1191);
        assert_eq!(message.tokens.output, 990);
        assert_eq!(message.tokens.cache_read, 112224);
        // Provider-billed total (114405), not input + cache_read + output (226629).
        assert_eq!(message.tokens.total(), 114405);
    }

    #[test]
    fn parse_jsonl_file_keeps_ambiguous_codebuddy_input_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session-ambiguous.jsonl");
        std::fs::write(
            &path,
            r#"{"id":"assistant-1","timestamp":1780000000100,"type":"message","role":"assistant","status":"completed","sessionId":"session-ambiguous","cwd":"/Users/alice/repo","providerData":{"model":"glm-5.2","messageId":"msg-1"},"message":{"usage":{"inputTokens":7,"outputTokens":2,"cacheTokens":10}}}"#,
        )
        .unwrap();

        let messages = parse_jsonl_file("codebuddy", "codebuddy", &path);

        assert_eq!(messages.len(), 1);
        let message = &messages[0];
        assert_eq!(message.tokens.input, 7);
        assert_eq!(message.tokens.output, 2);
        assert_eq!(message.tokens.cache_read, 10);
        assert_eq!(message.tokens.total(), 19);
    }

    #[test]
    fn parse_jsonl_file_keeps_zero_cached_miss_tokens_exclusive() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session-zero-cache-miss.jsonl");
        std::fs::write(
            &path,
            r#"{"id":"assistant-1","timestamp":1780000000100,"type":"message","role":"assistant","status":"completed","sessionId":"session-zero-cache-miss","cwd":"/Users/alice/repo","providerData":{"model":"glm-5.2","messageId":"msg-1"},"message":{"usage":{"inputTokens":100,"outputTokens":5,"cacheTokens":100,"cachedMissTokens":0}}}"#,
        )
        .unwrap();

        let messages = parse_jsonl_file("workbuddy", "workbuddy", &path);

        assert_eq!(messages.len(), 1);
        let message = &messages[0];
        assert_eq!(message.tokens.input, 0);
        assert_eq!(message.tokens.output, 5);
        assert_eq!(message.tokens.cache_read, 100);
        assert_eq!(message.tokens.total(), 105);
    }

    #[test]
    fn parse_extension_log_file_splits_cached_miss_and_cache_tokens() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("moza-configurator__session.log");
        std::fs::write(
            &path,
            r#"[2026/7/1 16:56:01.100] [info] [CraftInvokableAgent] [agent-1] Model prepared: Kimi-K2.7-Code (kimi-k2.7)
[2026/7/1 16:56:02.200] [info] [AgentReporter] [agent-1] Agent execution successful with usage: {"inputTokens":140732,"outputTokens":635,"totalTokens":141367,"cacheTokens":76032,"cachedWriteTokens":0,"cachedMissTokens":64700}"#,
        )
        .unwrap();

        let messages = parse_extension_log_file("codebuddy", "codebuddy", &path);

        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].model_id, "kimi-k2.7");
        assert_eq!(messages[0].tokens.input, 64700);
        assert_eq!(messages[0].tokens.output, 635);
        assert_eq!(messages[0].tokens.cache_read, 76032);
        assert_eq!(messages[0].tokens.total(), 141367);
        assert_eq!(
            messages[0].workspace_label.as_deref(),
            Some("moza-configurator")
        );
    }

    #[test]
    fn parse_extension_log_file_keeps_repeated_agent_usage_at_different_times() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.log");
        std::fs::write(
            &path,
            r#"[2026/7/1 16:56:01.100] [info] [CraftInvokableAgent] [agent-1] Model prepared: GLM-5.2 (glm-5.2)
[2026/7/1 16:56:02.200] [info] [AgentReporter] [agent-1] Agent execution successful with usage: {"inputTokens":10,"outputTokens":2,"totalTokens":12}
[2026/7/1 16:57:02.200] [info] [AgentReporter] [agent-1] Agent execution successful with usage: {"inputTokens":10,"outputTokens":2,"totalTokens":12}"#,
        )
        .unwrap();

        let messages = parse_extension_log_file("codebuddy", "codebuddy", &path);

        assert_eq!(messages.len(), 2);
        assert_ne!(messages[0].dedup_key, messages[1].dedup_key);
    }

    #[test]
    fn parse_extension_log_file_mirrored_sinks_share_dedup_key_despite_ms_skew() {
        // The same agent execution is logged to the extension's own sink and to
        // the host's output-channel sink; each writer stamps its own prefix a few
        // ms apart (and in a different format). Both copies must produce the same
        // dedup key so cross-file dedup collapses them.
        let dir = tempfile::tempdir().unwrap();

        let extension_sink = dir.path().join("proj__session.log");
        std::fs::write(
            &extension_sink,
            r#"[2026/7/1 16:56:02.200] [info] [AgentReporter] [agent-1] Agent execution successful with usage: {"inputTokens":140732,"outputTokens":635,"totalTokens":141367}"#,
        )
        .unwrap();

        let host_sink = dir.path().join("proj__host.log");
        std::fs::write(
            &host_sink,
            r#"2026-07-01 16:56:02.201 [info] [AgentReporter] [agent-1] Agent execution successful with usage: {"inputTokens":140732,"outputTokens":635,"totalTokens":141367}"#,
        )
        .unwrap();

        let from_extension = parse_extension_log_file("codebuddy", "codebuddy", &extension_sink);
        let from_host = parse_extension_log_file("codebuddy", "codebuddy", &host_sink);

        assert_eq!(from_extension.len(), 1);
        assert_eq!(from_host.len(), 1);
        assert!(from_extension[0].dedup_key.is_some());
        assert_eq!(from_extension[0].dedup_key, from_host[0].dedup_key);
    }

    #[test]
    fn parse_extension_log_file_measures_generation_window_from_model_prepared() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("proj__session.log");
        std::fs::write(
            &path,
            r#"[2026/7/1 16:56:01.100] [info] [CraftInvokableAgent] [agent-1] Model prepared: Kimi-K2.7-Code (kimi-k2.7)
[2026/7/1 16:56:02.200] [info] [AgentReporter] [agent-1] Agent execution successful with usage: {"inputTokens":140732,"outputTokens":635,"totalTokens":141367}"#,
        )
        .unwrap();

        let messages = parse_extension_log_file("codebuddy", "codebuddy", &path);

        assert_eq!(messages.len(), 1);
        let message = &messages[0];
        assert_eq!(message.performance_duration_ms(), Some(1_100));
        assert_eq!(message.duration_ms, None);
        let settled_at = parse_log_timestamp_ms(
            "[2026/7/1 16:56:02.200] [info] [AgentReporter] [agent-1] Agent execution successful with usage: {}",
        )
        .unwrap();
        assert_eq!(message.timestamp, settled_at);
        let span = crate::sessionize::SessionSpan::from_message(
            message,
            &mut crate::sessionize::SpanInterner::default(),
        );
        assert_eq!(span.start_ts, settled_at);
        assert_eq!(span.end_ts, settled_at);
    }

    #[test]
    fn parse_extension_log_file_leaves_settlement_without_anchor_untimed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("proj__rotated.log");
        std::fs::write(
            &path,
            r#"[2026/7/1 16:56:02.200] [info] [AgentReporter] [agent-1] Agent execution successful with usage: {"inputTokens":10,"outputTokens":2,"totalTokens":12}"#,
        )
        .unwrap();

        let messages = parse_extension_log_file("codebuddy", "codebuddy", &path);

        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].duration_ms, None);
    }

    #[test]
    fn parse_extension_log_file_does_not_reuse_a_consumed_anchor() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.log");
        std::fs::write(
            &path,
            r#"[2026/7/1 16:56:01.100] [info] [CraftInvokableAgent] [agent-1] Model prepared: GLM-5.2 (glm-5.2)
[2026/7/1 16:56:02.200] [info] [AgentReporter] [agent-1] Agent execution successful with usage: {"inputTokens":10,"outputTokens":2,"totalTokens":12}
[2026/7/1 16:57:02.200] [info] [AgentReporter] [agent-1] Agent execution successful with usage: {"inputTokens":11,"outputTokens":2,"totalTokens":13}"#,
        )
        .unwrap();

        let messages = parse_extension_log_file("codebuddy", "codebuddy", &path);

        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].model_id, "glm-5.2");
        assert_eq!(messages[1].model_id, "glm-5.2");
        assert_eq!(messages[0].performance_duration_ms(), Some(1_100));
        // Without a fresh `Model prepared:` line the second settlement stays
        // untimed instead of billing the minute between the two executions.
        assert_eq!(messages[1].performance_duration_ms(), None);
    }

    #[test]
    fn parse_extension_log_file_preserves_settlement_day_across_midnight() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.log");
        std::fs::write(
            &path,
            r#"[2026/7/1 23:59:59.100] [info] [CraftInvokableAgent] [agent-1] Model prepared: GLM-5.2 (glm-5.2)
[2026/7/2 00:00:00.200] [info] [AgentReporter] [agent-1] Agent execution successful with usage: {"inputTokens":10,"outputTokens":2,"totalTokens":12}"#,
        )
        .unwrap();

        let settled_at = parse_log_timestamp_ms("[2026/7/2 00:00:00.200]").unwrap();
        for client in ["codebuddy", "workbuddy"] {
            let messages = parse_extension_log_file(client, client, &path);
            assert_eq!(messages.len(), 1);
            assert_eq!(messages[0].timestamp, settled_at);
            assert_eq!(messages[0].date, "2026-07-02");
            assert_eq!(messages[0].tokens.total(), 12);
            assert_eq!(messages[0].performance_duration_ms(), Some(1_100));
        }
    }

    #[test]
    fn parse_extension_log_file_consumes_the_anchor_on_a_malformed_settlement() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.log");
        std::fs::write(
            &path,
            r#"[2026/7/1 16:56:01.100] [info] [CraftInvokableAgent] [agent-1] Model prepared: GLM-5.2 (glm-5.2)
[2026/7/1 16:56:02.200] [info] [AgentReporter] [agent-1] Agent execution successful with usage: {"inputTokens":
[2026/7/1 16:57:02.200] [info] [AgentReporter] [agent-1] Agent execution successful with usage: {"inputTokens":10,"outputTokens":2,"totalTokens":12}"#,
        )
        .unwrap();

        let messages = parse_extension_log_file("codebuddy", "codebuddy", &path);

        // An unusable settlement still ends the execution it belongs to, so it
        // takes the anchor with it. The later row must not inherit that start
        // time and bill the minute between the two lines as one generation.
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].duration_ms, None);
        assert_eq!(messages[0].performance_duration_ms(), None);
        assert_eq!(messages[0].model_id, "glm-5.2");
    }

    #[test]
    fn parse_jsonl_times_raw_model_calls_independently_of_token_source() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("calls.jsonl");
        std::fs::write(
            &path,
            r#"{"type":"function_call","timestamp":1782950399000,"providerData":{"model":"deepseek-v4.1-flash","rawUsage":{"prompt_tokens":119413,"completion_tokens":541,"total_tokens":119954,"model_calls":[{"attempt_no":1,"duration_ms":4782,"result":"success","time_to_first_token_ms":1983,"output_tokens":541}]}}}
{"type":"message","role":"assistant","message":{"usage":{"input_tokens":40,"output_tokens":10}},"providerData":{"rawUsage":{"completion_tokens":99,"model_calls":[{"attempt_no":1,"result":"error","duration_ms":200},{"duration_ms":0},{},{"attempt_no":4,"result":"success","duration_ms":650}]}}}
{"type":"function_call","providerData":{"usage":{"completion_thinking_tokens":5},"rawUsage":{"model_calls":[{"duration_ms":100},{"duration_ms":250}]}}}"#,
        )
        .unwrap();

        for client in ["workbuddy", "codebuddy"] {
            let rows = parse_jsonl_file(client, client, &path);
            assert_eq!(rows.len(), 3);
            assert_eq!(rows[0].timestamp, 1_782_950_399_000);
            assert_eq!(rows[0].tokens.total(), 119_954);
            assert_eq!(rows[0].performance_duration_ms(), Some(4_782));
            assert_eq!(rows[1].tokens.output, 10);
            assert_eq!(rows[1].performance_duration_ms(), Some(850));
            assert_eq!(rows[2].tokens.reasoning, 5);
            assert_eq!(rows[2].performance_duration_ms(), Some(350));
            assert!(rows.iter().all(|row| row.duration_ms.is_none()));
        }
    }

    #[test]
    fn parse_jsonl_ignores_bad_call_timing_without_losing_usage() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("invalid.jsonl");
        std::fs::write(
            &path,
            r#"{"type":"function_call","providerData":{"rawUsage":{"completion_tokens":1,"model_calls":[null,{},{"duration_ms":null},{"duration_ms":"NaN"},{"duration_ms":"Infinity"},{"duration_ms":-10},{"duration_ms":0}]}}}
{"type":"function_call","providerData":{"rawUsage":{"completion_tokens":2,"model_calls":{}}}}
{"type":"function_call","providerData":{"rawUsage":{"completion_tokens":3,"model_calls":[{"duration_ms":-5},{"duration_ms":"bad"},{"duration_ms":12}]}}}
{"type":"function_call","providerData":{"rawUsage":{"prompt_tokens":4,"model_calls":[{"duration_ms":100}]}}}"#,
        )
        .unwrap();

        let rows = parse_jsonl_file("workbuddy", "workbuddy", &path);
        assert_eq!(rows.iter().map(|row| row.tokens.total()).sum::<i64>(), 10);
        assert_eq!(
            rows.iter()
                .map(UnifiedMessage::performance_duration_ms)
                .collect::<Vec<_>>(),
            [None, None, Some(12), None]
        );
    }

    #[test]
    fn parse_jsonl_turn_metrics_replace_only_their_turns_call_timings() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mixed.jsonl");
        std::fs::write(
            &path,
            r#"{"type":"function_call","providerData":{"rawUsage":{"completion_tokens":2,"model_calls":[{"duration_ms":30}]}}}
{"type":"message","role":"user"}
{"type":"function_call","providerData":{"rawUsage":{"completion_tokens":1,"model_calls":[{"duration_ms":40}]}}}
{"type":"function_call","providerData":{"rawUsage":{"completion_tokens":3,"model_calls":[{"duration_ms":50}]}}}
{"type":"turn-metrics","durationMs":4000}
{"type":"message","role":"user"}
{"type":"function_call","providerData":{"rawUsage":{"completion_tokens":4,"model_calls":[{"duration_ms":60}]}}}
{"type":"turn-metrics","durationMs":0}"#,
        )
        .unwrap();

        for client in ["workbuddy", "codebuddy"] {
            let rows = parse_jsonl_file(client, client, &path);
            assert_eq!(
                rows.iter()
                    .map(UnifiedMessage::performance_duration_ms)
                    .collect::<Vec<_>>(),
                [Some(30), Some(1_000), Some(3_000), Some(60)]
            );
        }
    }

    #[test]
    fn parse_jsonl_deduplicates_call_time_and_preserves_zero_turn_shares() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("overlap.jsonl");
        std::fs::write(
            &path,
            r#"{"type":"function_call","providerData":{"messageId":"a","rawUsage":{"completion_tokens":1,"model_calls":[{"duration_ms":20}]}}}
{"type":"message","role":"assistant","providerData":{"messageId":"a","usage":{"completion_tokens":2}}}
{"type":"message","role":"user"}
{"type":"function_call","providerData":{"messageId":"b","rawUsage":{"completion_tokens":1,"model_calls":[{"duration_ms":30}]}}}
{"type":"function_call","providerData":{"messageId":"c","rawUsage":{"completion_tokens":1,"model_calls":[{"duration_ms":40}]}}}
{"type":"turn-metrics","durationMs":1}
{"type":"function_call","providerData":{"messageId":"c","rawUsage":{"completion_tokens":1,"model_calls":[{"duration_ms":40}]}}}"#,
        )
        .unwrap();

        let rows = parse_jsonl_file("workbuddy", "workbuddy", &path);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].tokens.output, 2);
        assert_eq!(rows[0].performance_duration_ms(), Some(20));
        assert_eq!(rows[1].performance_duration_ms(), None);
        assert_eq!(rows[2].performance_duration_ms(), Some(1));
    }

    #[test]
    fn parse_jsonl_turn_timing_includes_reasoning_without_timing_other_turns() {
        for (reasoning, output, duration) in
            [(100, 300, 4_000), (1, 10_000, 1_000), (100, 0, 4_000)]
        {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("reasoning.jsonl");
            let lines = [
                serde_json::json!({"id":"u1","timestamp":1780000000000_i64,"type":"message","role":"user","sessionId":"s1"}),
                serde_json::json!({"id":"r1","timestamp":1780000001000_i64,"type":"function_call","sessionId":"s1","providerData":{"model":"glm-5.2","usage":{"prompt_tokens":10,"completion_tokens":0,"completion_thinking_tokens":reasoning}}}),
                serde_json::json!({"id":"o1","timestamp":1780000002000_i64,"type":"function_call","sessionId":"s1","providerData":{"model":"glm-5.2","usage":{"prompt_tokens":10,"completion_tokens":output}}}),
                serde_json::json!({"id":"t1","timestamp":1780000003000_i64,"type":"turn-metrics","sessionId":"s1","durationMs":duration}),
                serde_json::json!({"id":"u2","timestamp":1780000010000_i64,"type":"message","role":"user","sessionId":"s1"}),
                serde_json::json!({"id":"r2","timestamp":1780000011000_i64,"type":"function_call","sessionId":"s1","providerData":{"model":"glm-5.2","usage":{"prompt_tokens":10,"completion_tokens":5,"completion_thinking_tokens":50}}}),
            ];
            std::fs::write(
                &path,
                lines
                    .iter()
                    .map(serde_json::Value::to_string)
                    .collect::<Vec<_>>()
                    .join("\n"),
            )
            .unwrap();

            for client in ["codebuddy", "workbuddy"] {
                let messages = parse_jsonl_file(client, client, &path);
                assert_eq!(messages.len(), 3);
                let mut performance = crate::ModelPerformance::default();
                for message in &messages {
                    performance
                        .record_token_breakdown(&message.tokens, message.performance_duration_ms());
                    assert_eq!(message.duration_ms, None);
                }
                assert_eq!(performance.total_duration_ms, duration);
                assert_eq!(performance.timed_reasoning_tokens, reasoning);
                assert_eq!(performance.timed_output_tokens, output);
                assert!(messages[0]
                    .performance_duration_ms()
                    .is_some_and(|ms| ms > 0));
                assert_eq!(messages[2].performance_duration_ms(), None);
            }
        }
    }

    #[test]
    fn parse_jsonl_turn_timing_does_not_extend_activity_across_midnight() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("midnight.jsonl");
        std::fs::write(
            &path,
            r#"{"id":"user-1","timestamp":1782950395000,"type":"message","role":"user","sessionId":"s1"}
{"id":"call-1","timestamp":1782950399000,"type":"function_call","sessionId":"s1","providerData":{"model":"glm-5.2","messageId":"m-1","usage":{"prompt_tokens":10,"completion_tokens":2}}}
{"id":"turn-1","timestamp":1782950399100,"type":"turn-metrics","sessionId":"s1","durationMs":4000}"#,
        )
        .unwrap();

        for client in ["codebuddy", "workbuddy"] {
            let messages = parse_jsonl_file(client, client, &path);
            assert_eq!(messages.len(), 1);
            let message = &messages[0];
            let span = crate::sessionize::SessionSpan::from_message(
                message,
                &mut crate::sessionize::SpanInterner::default(),
            );
            let midnight = chrono::DateTime::parse_from_rfc3339("2026-07-02T00:00:00Z")
                .unwrap()
                .timestamp_millis();
            assert_eq!(span.start_ts, midnight - 1_000);
            assert_eq!(span.end_ts, span.start_ts);
            assert_eq!(message.duration_ms, None);
            assert_eq!(message.performance_duration_ms(), Some(4_000));
            assert_eq!(message.tokens.input, 10);
            assert_eq!(message.tokens.output, 2);
            assert_eq!(message.model_id, "glm-5.2");
        }
    }

    #[test]
    fn parse_jsonl_file_spreads_turn_duration_over_its_messages() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("turn.jsonl");
        std::fs::write(
            &path,
            r#"{"id":"user-1","timestamp":1780000000000,"type":"message","role":"user","sessionId":"s1","cwd":"/Users/alice/repo"}
{"id":"call-1","timestamp":1780000001000,"type":"function_call","sessionId":"s1","cwd":"/Users/alice/repo","providerData":{"model":"glm-5.2","messageId":"m-1","usage":{"prompt_tokens":10,"completion_tokens":100}}}
{"id":"call-2","timestamp":1780000002000,"type":"function_call","sessionId":"s1","cwd":"/Users/alice/repo","providerData":{"model":"glm-5.2","messageId":"m-2","usage":{"prompt_tokens":10,"completion_tokens":300}}}
{"id":"turn-1","timestamp":1780000003000,"type":"turn-metrics","sessionId":"s1","durationMs":4000}"#,
        )
        .unwrap();

        let messages = parse_jsonl_file("codebuddy", "codebuddy", &path);

        assert_eq!(messages.len(), 2);
        // The turn's 4 s is split 1:3 by output tokens, and the ratio a consumer
        // computes from these rows is the turn's own rate.
        assert_eq!(messages[0].performance_duration_ms(), Some(1_000));
        assert_eq!(messages[1].performance_duration_ms(), Some(3_000));
        assert!(messages.iter().all(|message| message.duration_ms.is_none()));
        // Usage timestamps and day buckets stay unchanged.
        assert_eq!(messages[0].timestamp, 1_780_000_001_000);
        assert_eq!(messages[1].timestamp, 1_780_000_002_000);
    }

    #[test]
    fn parse_jsonl_file_resets_the_turn_at_the_next_user_message() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("two-turns.jsonl");
        std::fs::write(
            &path,
            r#"{"id":"user-1","timestamp":1780000000000,"type":"message","role":"user","sessionId":"s1","cwd":"/Users/alice/repo"}
{"id":"call-1","timestamp":1780000001000,"type":"function_call","sessionId":"s1","cwd":"/Users/alice/repo","providerData":{"model":"glm-5.2","messageId":"m-1","usage":{"prompt_tokens":10,"completion_tokens":100}}}
{"id":"turn-1","timestamp":1780000002000,"type":"turn-metrics","sessionId":"s1","durationMs":1000}
{"id":"user-2","timestamp":1780000003000,"type":"message","role":"user","sessionId":"s1","cwd":"/Users/alice/repo"}
{"id":"call-2","timestamp":1780000004000,"type":"function_call","sessionId":"s1","cwd":"/Users/alice/repo","providerData":{"model":"glm-5.2","messageId":"m-2","usage":{"prompt_tokens":10,"completion_tokens":100}}}
{"id":"turn-2","timestamp":1780000005000,"type":"turn-metrics","sessionId":"s1","durationMs":3000}"#,
        )
        .unwrap();

        let messages = parse_jsonl_file("codebuddy", "codebuddy", &path);

        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].performance_duration_ms(), Some(1_000));
        assert_eq!(messages[1].performance_duration_ms(), Some(3_000));
    }

    #[test]
    fn parse_jsonl_file_ignores_zero_length_turn_metrics() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("zero.jsonl");
        std::fs::write(
            &path,
            r#"{"id":"user-1","timestamp":1780000000000,"type":"message","role":"user","sessionId":"s1","cwd":"/Users/alice/repo"}
{"id":"call-1","timestamp":1780000001000,"type":"function_call","sessionId":"s1","cwd":"/Users/alice/repo","providerData":{"model":"glm-5.2","messageId":"m-1","usage":{"prompt_tokens":10,"completion_tokens":100}}}
{"id":"turn-1","timestamp":1780000002000,"type":"turn-metrics","sessionId":"s1","durationMs":0}"#,
        )
        .unwrap();

        let messages = parse_jsonl_file("codebuddy", "codebuddy", &path);

        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].duration_ms, None);
        assert_eq!(messages[0].performance_duration_ms(), None);
    }

    #[test]
    fn parse_jsonl_file_gives_the_remainder_to_the_last_timed_row() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("remainder.jsonl");
        std::fs::write(
            &path,
            r#"{"id":"user-1","timestamp":1780000000000,"type":"message","role":"user","sessionId":"s1","cwd":"/Users/alice/repo"}
{"id":"call-1","timestamp":1780000001000,"type":"function_call","sessionId":"s1","cwd":"/Users/alice/repo","providerData":{"model":"glm-5.2","messageId":"m-1","usage":{"prompt_tokens":10,"completion_tokens":100}}}
{"id":"call-2","timestamp":1780000002000,"type":"function_call","sessionId":"s1","cwd":"/Users/alice/repo","providerData":{"model":"glm-5.2","messageId":"m-2","usage":{"prompt_tokens":10,"completion_tokens":100}}}
{"id":"call-3","timestamp":1780000003000,"type":"function_call","sessionId":"s1","cwd":"/Users/alice/repo","providerData":{"model":"glm-5.2","messageId":"m-3","usage":{"prompt_tokens":10,"completion_tokens":0}}}
{"id":"turn-1","timestamp":1780000004000,"type":"turn-metrics","sessionId":"s1","durationMs":1000}"#,
        )
        .unwrap();

        let messages = parse_jsonl_file("codebuddy", "codebuddy", &path);

        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0].performance_duration_ms(), Some(500));
        // The 1000 ms cannot divide evenly across two rows, so the remainder
        // lands on the last row that produced output rather than on the
        // trailing row that generated nothing.
        assert_eq!(messages[1].performance_duration_ms(), Some(500));
        assert_eq!(messages[2].duration_ms, None);
        assert_eq!(messages[2].performance_duration_ms(), None);
    }

    #[test]
    fn parse_extension_log_file_does_not_time_a_settlement_without_its_own_clock() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("proj__session.log");
        std::fs::write(
            &path,
            r#"[2026/7/1 16:56:01.100] [info] [CraftInvokableAgent] [agent-1] Model prepared: GLM-5.2 (glm-5.2)
[info] [AgentReporter] [agent-1] Agent execution successful with usage: {"inputTokens":10,"outputTokens":2,"totalTokens":12}"#,
        )
        .unwrap();

        let messages = parse_extension_log_file("codebuddy", "codebuddy", &path);

        assert_eq!(messages.len(), 1);
        // The settlement line has no parsable clock. Falling back to the file
        // mtime would have invented a duration spanning the whole file's life.
        assert_eq!(messages[0].duration_ms, None);
    }
}
