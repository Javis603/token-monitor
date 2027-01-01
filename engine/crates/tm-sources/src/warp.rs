use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WarpCredentials {
    auth_value: String,
    auth_kind: WarpAuthKind,
    created_at: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum WarpAuthKind {
    Bearer,
    Cookie,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WarpAggregateUsage {
    pub requests_used: Option<i64>,
    pub request_limit: Option<i64>,
    pub spend_cents: Option<i64>,
    pub credits_purchased_cents: Option<i64>,
    pub next_refresh_time: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WarpWorkspaceUsage {
    pub id: Option<String>,
    pub name: Option<String>,
    pub requests_used: Option<i64>,
    pub spend_cents: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WarpUsageCache {
    pub version: i32,
    pub synced_at: String,
    pub usage: WarpAggregateUsage,
    pub workspaces: Vec<WarpWorkspaceUsage>,
}
pub fn get_warp_cache_dir() -> PathBuf {
    crate::paths::get_config_dir().join("warp-cache")
}

fn credentials_path() -> PathBuf {
    get_warp_cache_dir().join("credentials.json")
}

fn usage_path() -> PathBuf {
    get_warp_cache_dir().join("usage.json")
}
fn load_credentials() -> Option<WarpCredentials> {
    let content = fs::read_to_string(credentials_path()).ok()?;
    serde_json::from_str(&content).ok()
}

pub fn has_credentials() -> bool {
    load_credentials().is_some()
}

pub(crate) fn load_usage_cache() -> Option<WarpUsageCache> {
    let content = fs::read_to_string(usage_path()).ok()?;
    serde_json::from_str(&content).ok()
}

pub fn has_usage_cache_in_home(home_dir: &Path) -> bool {
    home_dir
        .join(".config/tokscale/warp-cache/usage.json")
        .exists()
}
