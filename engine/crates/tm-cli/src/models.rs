use crate::client_diagnostics;
use std::path::PathBuf;
use tm_core::{GroupBy, ModelReportV2};

pub(super) struct Formatter {
    pub group_by: GroupBy,
    pub clients: Option<Vec<String>>,
    pub home: Option<String>,
    pub warnings: Vec<String>,
    pub hide_zero: bool,
    pub session_titles: bool,
}

impl Formatter {
    fn format(&self, model: ModelReportV2) -> ModelReportJson {
        let ModelReportV2 {
            mut report,
            undated_tokens,
            claude_desktop_cache,
        } = model;
        if self.hide_zero {
            retain_nonzero_entries(&mut report.entries);
        }
        if !self.session_titles {
            for session in &mut report.sessions {
                session.title = None;
            }
        }
        let diagnostics = self
            .home
            .as_ref()
            .map(PathBuf::from)
            .or_else(tm_core::paths::home_dir)
            .map(|home| {
                client_diagnostics::diagnostics_for_empty_explicit_report(
                    &home,
                    self.home.is_none(),
                    &self.clients,
                )
            })
            .unwrap_or_default();
        model_report_json(
            report,
            undated_tokens,
            claude_desktop_cache,
            &self.group_by,
            self.warnings.clone(),
            diagnostics,
        )
    }

    pub fn single(&self, report: ModelReportV2) -> impl serde::Serialize {
        self.format(report)
    }

    pub fn windows(
        &self,
        windows: &[tm_core::ReportWindow],
        reports: Vec<ModelReportV2>,
    ) -> impl serde::Serialize {
        let rows = windows
            .iter()
            .zip(reports)
            .map(|(window, report)| (window.name.clone(), self.format(report)))
            .collect();
        WindowedModelReportJson {
            schema_version: 1,
            windows: WindowedModelReports(rows),
        }
    }
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ModelUsageJson {
    client: String,
    merged_clients: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    workspace_key: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    workspace_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    machine: Option<String>,
    model: String,
    provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    codex_ollama_tokens: Option<i64>,
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
    reasoning: i64,
    message_count: i32,
    cost: f64,
    performance: tm_core::ModelPerformance,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceMetaJson {
    workspace_key: String,
    label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionMetaJson {
    client: String,
    session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    first_active_ms: i64,
    last_active_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_session_id: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ModelReportJson {
    group_by: String,
    entries: Vec<ModelUsageJson>,
    /// Per-session facts for session-grouped reports, joined by
    /// `(client, sessionId)`. Absent for every other grouping.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    sessions: Vec<SessionMetaJson>,
    /// Decoded workspace identities, joined by `workspaceKey`. Absent
    /// for groupings whose rows carry no workspace.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    workspaces: Vec<WorkspaceMetaJson>,
    total_input: i64,
    total_output: i64,
    total_cache_read: i64,
    total_cache_write: i64,
    total_reasoning: i64,
    total_messages: i32,
    total_cost: f64,
    processing_time_ms: u32,
    undated_tokens: ModelTokenBreakdownJson,
    #[serde(skip_serializing_if = "Option::is_none")]
    claude_desktop_cache: Option<tm_core::claude_desktop::Coverage>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    warnings: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    diagnostics: Vec<client_diagnostics::ClientDiagnostic>,
}

/// The JSON shape of one model report. `--window` emits one per window, so
/// each window reads exactly like the single-range report.
fn model_report_json(
    report: tm_core::ModelReport,
    undated_tokens: tm_core::TokenBreakdown,
    claude_desktop_cache: Option<tm_core::claude_desktop::Coverage>,
    group_by: &tm_core::GroupBy,
    warnings: Vec<String>,
    diagnostics: Vec<client_diagnostics::ClientDiagnostic>,
) -> ModelReportJson {
    use tm_core::GroupBy;

    let workspaces: Vec<WorkspaceMetaJson> = report
        .workspaces
        .into_iter()
        .map(|w| WorkspaceMetaJson {
            workspace_key: w.workspace_key,
            label: w.label,
            path: w.path,
        })
        .collect();
    let sessions: Vec<SessionMetaJson> = report
        .sessions
        .into_iter()
        .map(|s| SessionMetaJson {
            client: s.client,
            session_id: s.session_id,
            title: s.title,
            first_active_ms: s.first_active_ms,
            last_active_ms: s.last_active_ms,
            parent_session_id: s.parent_session_id,
        })
        .collect();
    ModelReportJson {
        group_by: group_by.to_string(),
        sessions,
        workspaces,
        total_reasoning: report
            .entries
            .iter()
            .fold(0_i64, |total, entry| total.saturating_add(entry.reasoning)),
        entries: report
            .entries
            .into_iter()
            .map(|e| ModelUsageJson {
                workspace_key: if matches!(
                    group_by,
                    GroupBy::WorkspaceModel | GroupBy::ClientWorkspaceSession
                ) {
                    Some(
                        e.workspace_key
                            .map(serde_json::Value::String)
                            .unwrap_or(serde_json::Value::Null),
                    )
                } else {
                    None
                },
                workspace_label: if matches!(
                    group_by,
                    GroupBy::WorkspaceModel | GroupBy::ClientWorkspaceSession
                ) {
                    e.workspace_label
                } else {
                    None
                },
                session_id: if matches!(
                    group_by,
                    GroupBy::Session | GroupBy::ClientSession | GroupBy::ClientWorkspaceSession
                ) {
                    e.session_id
                } else {
                    None
                },
                machine: if *group_by == GroupBy::MachineModel {
                    e.machine
                } else {
                    None
                },
                client: e.client,
                merged_clients: e.merged_clients,
                model: e.model,
                provider: e.provider,
                codex_ollama_tokens: e.codex_ollama_tokens,
                input: e.input,
                output: e.output,
                cache_read: e.cache_read,
                cache_write: e.cache_write,
                reasoning: e.reasoning,
                message_count: e.message_count,
                cost: e.cost,
                performance: e.performance,
            })
            .collect(),
        total_input: report.total_input,
        total_output: report.total_output,
        total_cache_read: report.total_cache_read,
        total_cache_write: report.total_cache_write,
        total_messages: report.total_messages,
        total_cost: report.total_cost,
        processing_time_ms: report.processing_time_ms,
        undated_tokens: undated_tokens.into(),
        claude_desktop_cache,
        warnings,
        diagnostics,
    }
}

/// Display-only `--hide-zero` filter: totals were computed in core over the
/// full entry set and intentionally still include the hidden rows.
fn retain_nonzero_entries(entries: &mut Vec<tm_core::ModelUsage>) {
    entries.retain(|e| {
        e.input != 0
            || e.output != 0
            || e.cache_read != 0
            || e.cache_write != 0
            || e.reasoning != 0
            || e.cost != 0.0
            || e.performance.total_duration_ms != 0
    });
}
/// `--window` output: one ordinary model report per window, keyed by window
/// name in the order the windows were given.
struct WindowedModelReports(Vec<(String, ModelReportJson)>);

impl serde::Serialize for WindowedModelReports {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        for (name, report) in &self.0 {
            map.serialize_entry(name, report)?;
        }
        map.end()
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowedModelReportJson {
    schema_version: u32,
    windows: WindowedModelReports,
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ModelTokenBreakdownJson {
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
    cache_write_1h: i64,
    reasoning: i64,
}

impl From<tm_core::TokenBreakdown> for ModelTokenBreakdownJson {
    fn from(tokens: tm_core::TokenBreakdown) -> Self {
        Self {
            input: tokens.input,
            output: tokens.output,
            cache_read: tokens.cache_read,
            cache_write: tokens.cache_write,
            cache_write_1h: tokens.cache_write_1h,
            reasoning: tokens.reasoning,
        }
    }
}
