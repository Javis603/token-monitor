use std::{
    fs,
    path::{Path, PathBuf},
};
pub fn resolve_hindsight_dir(home_dir: Option<&Path>) -> PathBuf {
    if let Some(home) = home_dir {
        home.join(".hindsight")
    } else if let Ok(val) = std::env::var("HINDSIGHT_HOME") {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            PathBuf::from(trimmed)
        } else if let Some(home) = crate::paths::home_dir() {
            home.join(".hindsight")
        } else {
            PathBuf::from(".hindsight")
        }
    } else if let Some(home) = crate::paths::home_dir() {
        home.join(".hindsight")
    } else {
        PathBuf::from(".hindsight")
    }
}

/// Resolves the usage ledger directory (`$HINDSIGHT_HOME/usage`).
pub fn hindsight_usage_dir(home_dir: Option<&Path>) -> PathBuf {
    resolve_hindsight_dir(home_dir).join("usage")
}

/// Checks whether the Hindsight usage ledger directory exists and contains at least one `.jsonl` ledger.
pub fn has_hindsight_usage_cache_in_home(home_dir: Option<&Path>) -> bool {
    let usage_dir = hindsight_usage_dir(home_dir);
    if !usage_dir.exists() {
        return false;
    }

    match fs::read_dir(usage_dir) {
        Ok(entries) => entries
            .filter_map(|e| e.ok())
            .filter_map(|e| e.file_name().into_string().ok())
            .any(|name| is_hindsight_usage_jsonl_filename(&name)),
        Err(_) => false,
    }
}

/// Helper to validate ledger filenames (e.g. `2026-09.jsonl`).
pub fn is_hindsight_usage_jsonl_filename(name: &str) -> bool {
    name.ends_with(".jsonl") && !name.starts_with('.')
}
