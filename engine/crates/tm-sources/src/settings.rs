use anyhow::{bail, Context, Result};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use tm_core::scanner::ScannerSettings;
/// An opaque snapshot of the settings files read by
/// [`Settings::load_with_origin`].
///
/// Saving requires complete settings and checks the source files immediately
/// before replacement. Tokscale writers coordinate through a sibling lock;
/// external editors that ignore it can still race the final check and rename.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettingsOrigin {
    primary_path: Option<PathBuf>,
    primary_snapshot: SettingsFileSnapshot,
    legacy_snapshot: Option<(PathBuf, SettingsFileSnapshot)>,
    safe_to_overwrite: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SettingsFileSnapshot {
    Missing,
    Present(String),
    Unreadable,
}

impl SettingsOrigin {
    fn from_raw(
        primary_path: Option<PathBuf>,
        primary: &RawSettings,
        legacy: Option<(&Path, &RawSettings)>,
    ) -> Self {
        Self {
            primary_path,
            primary_snapshot: SettingsFileSnapshot::from_raw(primary),
            legacy_snapshot: legacy
                .map(|(path, raw)| (path.to_path_buf(), SettingsFileSnapshot::from_raw(raw))),
            safe_to_overwrite: false,
        }
    }

    fn writable(mut self) -> Self {
        self.safe_to_overwrite = true;
        self
    }

    /// Whether the settings loaded with this origin are complete enough to save.
    ///
    /// False when loading produced defaults rather than complete settings,
    /// where saving would overwrite settings we could not read.
    pub fn is_safe_to_overwrite(&self) -> bool {
        self.safe_to_overwrite
    }

    fn settings_json(&self) -> Result<BTreeMap<String, Box<RawValue>>> {
        if !self.is_safe_to_overwrite() {
            bail!("could not read this machine's tokscale settings, so refusing to replace them");
        }
        let snapshot = match &self.primary_snapshot {
            SettingsFileSnapshot::Missing => self
                .legacy_snapshot
                .as_ref()
                .map(|(_, snapshot)| snapshot)
                .unwrap_or(&self.primary_snapshot),
            snapshot => snapshot,
        };
        match snapshot {
            SettingsFileSnapshot::Present(content) => Ok(serde_json::from_str(content)?),
            SettingsFileSnapshot::Missing => Ok(BTreeMap::new()),
            SettingsFileSnapshot::Unreadable => {
                bail!(
                    "could not read this machine's tokscale settings, so refusing to replace them"
                )
            }
        }
    }

    fn verify_unchanged(&self) -> Result<&Path> {
        let path = self
            .primary_path
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("could not resolve the tokscale settings location"))?;
        if SettingsFileSnapshot::from_raw(&Settings::read_config_file(path))
            != self.primary_snapshot
        {
            bail!("settings.json changed since it was loaded; refusing to replace it");
        }
        if let Some((legacy_path, legacy_snapshot)) = &self.legacy_snapshot {
            if SettingsFileSnapshot::from_raw(&Settings::read_config_file(legacy_path))
                != *legacy_snapshot
            {
                bail!("settings.json changed since it was loaded; refusing to replace it");
            }
        }
        Ok(path)
    }
}

/// Resolve the file an atomic rename must replace for `path`.
///
/// `rename(2)` replaces a symlink itself rather than the file it points at, so
/// renaming onto a linked settings.json turns the link into a regular file. A
/// link that is dangling, unreadable, or does not point at a regular file keeps
/// the link path: there is no file to write through, and a rename at the link
/// path is then the only write that can succeed.
fn symlink_target(path: &Path) -> PathBuf {
    let is_symlink = fs::symlink_metadata(path)
        .map(|metadata| metadata.file_type().is_symlink())
        .unwrap_or(false);
    if !is_symlink {
        return path.to_path_buf();
    }
    match fs::canonicalize(path) {
        Ok(target) if fs::metadata(&target).map(|m| m.is_file()).unwrap_or(false) => target,
        _ => path.to_path_buf(),
    }
}

/// Refuse a staged write when the link no longer resolves to the staged target.
///
/// The target is resolved before the temp file is staged, and the snapshot check
/// compares contents only: a link retargeted at a file with identical contents
/// would otherwise land the rename on the file the link used to point at, and
/// leave the file it points at now stale.
fn verify_target_unchanged(path: &Path, staged: &Path) -> Result<()> {
    if symlink_target(path) != staged {
        bail!("settings.json now resolves to a different file; refusing to replace it");
    }
    Ok(())
}

impl SettingsFileSnapshot {
    fn from_raw(raw: &RawSettings) -> Self {
        match raw {
            RawSettings::Missing => Self::Missing,
            RawSettings::Present(content) => Self::Present(content.clone()),
            RawSettings::Unreadable => Self::Unreadable,
        }
    }
}

/// The raw read of a settings file, before parsing.
enum RawSettings {
    Missing,
    Present(String),
    Unreadable,
}

#[derive(Debug, Clone, Copy)]
enum ExplicitHomeConfigLayout {
    UnixDotConfig,
    WindowsRoaming,
}

impl ExplicitHomeConfigLayout {
    fn current() -> Self {
        if cfg!(target_os = "windows") {
            Self::WindowsRoaming
        } else {
            Self::UnixDotConfig
        }
    }
}
/// Cursor integration preferences (`"cursor": { ... }` in settings.json).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorSettings {
    /// Overall wall-clock budget, in seconds, for an explicit
    /// `tokscale cursor sync`. Unset keeps the default budget, which scales
    /// with the event count Cursor reports. `--timeout` overrides it for one
    /// run.
    ///
    /// Held as the raw JSON value, exactly as written. The sync uses it only
    /// when it is a whole number in
    /// `1..=crate::cursor::CURSOR_MAX_SYNC_TIMEOUT_SECS` and warns about
    /// anything else (a string, a float, a negative or out-of-range number),
    /// and keeping the raw value means a later settings save never erases a
    /// hand edit the user still has to fix.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_timeout_seconds: Option<serde_json::Value>,
}
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// Persistent scanner configuration. Allows users to pin additional
    /// OpenCode SQLite paths (and, in future, other scanner overrides)
    /// without having to set env vars on every invocation.
    ///
    /// `#[serde(default)]` makes this a drop-in addition — settings.json
    /// files written before the field existed still load cleanly, and an
    /// empty `"scanner": {}` is equivalent to not setting it at all.
    #[serde(default)]
    pub scanner: ScannerSettings,
    /// Default `--client` filter applied when the user does not pass any
    /// CLI client flag. Lets people pin "I only care about my OpenCode and
    /// Claude usage" without typing `--client opencode,claude` on every
    /// invocation.
    ///
    /// Stored as canonical lowercase ids matching `ClientFilter::as_filter_str`
    /// (e.g. `["opencode", "claude", "synthetic"]`). Unknown ids are dropped
    /// silently at load time so a typo or stale entry never breaks tokscale.
    /// CLI flags always override this list completely — no merging.
    #[serde(default, deserialize_with = "deserialize_string_array_lossy")]
    pub default_clients: Vec<String>,
    /// User-defined model-name aliases folded at grouping time. Different
    /// name-strings for one physical model (e.g. `claude-opus-4-8-cc`,
    /// `anthropic/claude-opus-4-8`) map to a single canonical name so usage
    /// stats do not split across rows. Keys and values are matched
    /// case-insensitively against the normalized model name.
    ///
    /// `#[serde(default)]` keeps settings.json files written before the field
    /// existed loading cleanly; an absent or empty map means no folding.
    #[serde(default)]
    pub model_aliases: tm_core::ModelAliasMap,
    /// Cursor integration preferences, e.g. the explicit sync budget.
    #[serde(default, deserialize_with = "deserialize_or_default")]
    pub cursor: CursorSettings,
}
fn deserialize_or_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::de::DeserializeOwned + Default,
{
    let value: Option<serde_json::Value> = Option::deserialize(deserializer).ok().flatten();
    Ok(value
        .and_then(|value| serde_json::from_value(value).ok())
        .unwrap_or_default())
}
fn deserialize_string_array_lossy<'de, D>(deserializer: D) -> Result<Vec<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value: Option<Vec<serde_json::Value>> = Option::deserialize(deserializer).ok().flatten();
    Ok(value
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(|s| s.to_string()))
        .collect())
}
pub fn load_scanner_settings_for_home(home_dir: &Option<String>) -> ScannerSettings {
    Settings::load_for_home_override(home_dir.as_deref().map(Path::new)).scanner
}

/// Record this machine's IANA timezone as the device's bucketing zone, once.
///
/// Day keys used to be derived from `chrono::Local` on every scan, so moving
/// machines or changing `TZ` re-split the same history across different days
/// and the server's monotonic per-day guard turned that into permanent
/// inflation. Pinning the zone removes the cause, but only for devices that
/// actually have one pinned — so the CLI pins on first run rather than waiting
/// for every user to discover a config command.
///
/// This is deliberately not a behaviour change on the machine that runs it: the
/// zone written is the one `chrono::Local` would have resolved anyway, so the
/// first scan after pinning reports exactly what it would have reported before.
/// What changes is the *next* scan, from somewhere else.
///
/// Does nothing when:
/// - a zone is already pinned — including one the user set by hand;
/// - settings.json exists but could not be read. This is the one place in the
///   CLI that loads settings and then unconditionally writes them back, and
///   [`Settings::load`] answers a parse failure with `Settings::default()`. The
///   two together would replace a hand-edited or truncated settings.json with
///   defaults plus a timezone, destroying scanner paths, aliases, autosubmit
///   config and UI preferences — on a plain `tokscale report`, with no prompt.
///   A device that stays unpinned keeps a bug it already had; a device whose
///   settings are erased cannot get them back.
/// - the platform cannot name its zone (`TZ=+09:00`, a container with no
///   zoneinfo). A fixed offset cannot follow DST, so pinning one would swap this
///   bug for a smaller version of itself. Staying unpinned is the honest state.
/// - the caller passed `--home`, which points at another machine's data
///   directory. This machine's zone is not that device's zone, and `save()`
///   writes to *this* machine's config path regardless, so the two would not
///   even agree on a file.
///
/// A value that is present but does not name a zone the tz database knows — an
/// empty string, a typo, a raw offset — is *not* treated as pinned, because
/// bucketing does not treat it as pinned either: it degrades to host-local and
/// the device keeps the exposure this function exists to close. Those are
/// re-detected. Overwriting one is safe in a way that overwriting an unreadable
/// file is not: the file parsed, so everything else in it survives the write,
/// and the only value lost is one nothing could act on.
///
/// A failed save is ignored: the next run retries, and an unpinned device is
/// exactly as correct as it was before this function existed.
pub fn pin_bucket_timezone_if_unset(home_dir: &Option<String>) {
    if home_dir.is_some() {
        return;
    }

    let (settings, origin) = Settings::load_with_origin();
    if !origin.is_safe_to_overwrite() {
        tracing::warn!(
            "settings.json could not be read — leaving it untouched rather than \
             replacing it with defaults to record scanner.bucketTimezone"
        );
        return;
    }

    if tm_core::BucketTimezone::from_scanner_settings(&settings.scanner).is_pinned() {
        return;
    }

    let Some(zone) = tm_core::bucket_tz::detect_local_iana_name() else {
        tracing::debug!(
            "could not resolve an IANA timezone name for this machine — \
             leaving scanner.bucketTimezone unset"
        );
        return;
    };

    if let Err(error) = Settings::save_bucket_timezone(zone, origin) {
        tracing::debug!(%error, "failed to persist scanner.bucketTimezone");
    }
}

/// Loads the user's configured model aliases, honoring a `--home` override the
/// same way [`load_scanner_settings_for_home`] does. A missing or malformed
/// settings.json yields an empty map (no folding); this never errors.
pub fn load_model_aliases_for_home(home_dir: &Option<String>) -> tm_core::ModelAliasMap {
    Settings::load_for_home_override(home_dir.as_deref().map(Path::new)).model_aliases
}

pub fn load_default_clients_for_home(home_dir: &Option<String>) -> Vec<String> {
    Settings::load_for_home_override(home_dir.as_deref().map(Path::new)).default_clients
}

impl Settings {
    fn config_path() -> Result<PathBuf> {
        let config_dir = crate::paths::get_config_dir();

        if !config_dir.exists() {
            fs::create_dir_all(&config_dir)?;
        }

        Ok(config_dir.join("settings.json"))
    }

    fn explicit_home_config_path_for_layout(
        home_dir: &Path,
        layout: ExplicitHomeConfigLayout,
    ) -> PathBuf {
        match layout {
            ExplicitHomeConfigLayout::UnixDotConfig => home_dir
                .join(".config")
                .join("tokscale")
                .join("settings.json"),
            ExplicitHomeConfigLayout::WindowsRoaming => home_dir
                .join("AppData")
                .join("Roaming")
                .join("tokscale")
                .join("settings.json"),
        }
    }

    fn explicit_home_config_path(home_dir: &Path) -> PathBuf {
        Self::explicit_home_config_path_for_layout(home_dir, ExplicitHomeConfigLayout::current())
    }

    fn explicit_home_legacy_macos_path(home_dir: &Path) -> PathBuf {
        home_dir.join("Library/Application Support/tokscale/settings.json")
    }

    /// Returns the legacy `~/Library/Application Support/tokscale/settings.json`
    /// path on macOS so `load()` can fall back to it during the transition.
    /// Returns `None` on other platforms or when HOME cannot be resolved.
    fn legacy_macos_path() -> Option<PathBuf> {
        crate::paths::legacy_macos_config_dir().map(|d| d.join("settings.json"))
    }

    pub fn load() -> Self {
        Self::load_with_origin().0
    }

    /// [`Settings::load`], plus where the returned value came from.
    ///
    /// `load()` answers "what settings should this run use", and defaults are
    /// the right answer to that question however the read went. They are the
    /// wrong answer to "what is safe to write back": a file that exists but
    /// cannot be parsed still holds the user's scanner paths, aliases,
    /// autosubmit config and UI preferences, and none of them are in the
    /// defaults handed back. Anything that loads in order to save has to be
    /// able to tell those two cases apart, so it can decline instead of
    /// replacing data it never saw.
    pub fn load_with_origin() -> (Self, SettingsOrigin) {
        let (primary_path, primary) = match Self::config_path() {
            Ok(path) => {
                let raw = Self::read_config_file(&path);
                (Some(path), raw)
            }
            // Cannot even resolve where settings live. Not "absent": a save
            // would fail the same way, so do not report this as writable.
            Err(_) => (None, RawSettings::Unreadable),
        };

        // Transparent macOS fallback: pre-fix releases wrote settings.json under
        // `~/Library/Application Support/tokscale/`. Read it once if the new
        // path is empty so users don't lose theme / scanner / defaultClients
        // preferences after upgrading. The next `save()` lands at the new
        // canonical path under `~/.config/tokscale/`. Skipped when the user
        // has explicitly pinned a config root via `TOKSCALE_CONFIG_DIR` so
        // CI sandboxes and isolated profiles stay hermetic instead of
        // silently ingesting personal settings from the legacy macOS path.
        //
        // The fallback is attempted whenever the primary is not readable, not
        // only when it is missing — that is what it did before this function
        // reported an origin, and narrowing it would lose the legacy file to a
        // permissions error on the new path.
        let legacy_path = match primary {
            RawSettings::Present(_) => None,
            _ if crate::paths::is_config_dir_overridden() => None,
            _ => Self::legacy_macos_path(),
        };
        let legacy = legacy_path.as_deref().map(Self::read_config_file);

        // Snapshot the primary rather than the selected `raw`: a valid legacy
        // macOS fallback is deliberately saved to a still-missing primary path.
        let origin = SettingsOrigin::from_raw(
            primary_path,
            &primary,
            legacy_path.as_deref().zip(legacy.as_ref()),
        );

        // `save()` writes to the primary path whatever was read, so an
        // unreadable primary stays unreadable even when the legacy file
        // supplies the values: a write would still land on top of the file we
        // could not see.
        let primary_was_unreadable = matches!(primary, RawSettings::Unreadable);

        let raw = match (primary, legacy) {
            (RawSettings::Present(content), _) => RawSettings::Present(content),
            (_, Some(RawSettings::Present(content))) => RawSettings::Present(content),
            // A legacy file we could not *open* outranks a missing primary.
            // (Legacy content that fails to parse is already `Present` here and
            // is caught below.) It holds settings the user can still repair,
            // and writing a primary would shadow it permanently: the fallback
            // only fires while the primary is absent, so the repaired legacy
            // file would never be read again.
            (_, Some(RawSettings::Unreadable)) => RawSettings::Unreadable,
            (primary, _) => primary,
        };

        match raw {
            RawSettings::Missing => (Self::default(), origin.writable()),
            RawSettings::Unreadable => (Self::default(), origin),
            RawSettings::Present(content) => match serde_json::from_str::<Settings>(&content) {
                Ok(settings) if primary_was_unreadable => (settings, origin),
                Ok(settings) => (settings, origin.writable()),
                Err(_) => (Self::default(), origin),
            },
        }
    }

    /// Read a settings file, keeping "there is no file" distinct from "there is
    /// a file and we could not read it". `read_to_string(..).ok()` collapses
    /// the two, and the difference is the whole point here.
    fn read_config_file(path: &Path) -> RawSettings {
        match fs::read_to_string(path) {
            Ok(content) => RawSettings::Present(content),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => RawSettings::Missing,
            Err(_) => RawSettings::Unreadable,
        }
    }

    pub fn load_for_home_override(home_dir: Option<&Path>) -> Self {
        let Some(home_dir) = home_dir else {
            return Self::load();
        };

        let raw = fs::read_to_string(Self::explicit_home_config_path(home_dir))
            .ok()
            .or_else(|| fs::read_to_string(Self::explicit_home_legacy_macos_path(home_dir)).ok());

        raw.and_then(|content| serde_json::from_str(&content).ok())
            .unwrap_or_default()
    }
    // Patch only the pin. Other tools share this file, including settings
    // unknown to the engine. Keep their raw JSON (including large integers).
    fn save_bucket_timezone(zone: String, origin: SettingsOrigin) -> Result<()> {
        let mut root = origin.settings_json()?;
        let mut scanner: BTreeMap<String, Box<RawValue>> = match root.get("scanner") {
            Some(raw) => serde_json::from_str(raw.get())?,
            None => BTreeMap::new(),
        };
        scanner.insert(
            "bucketTimezone".into(),
            serde_json::value::to_raw_value(&zone)?,
        );
        root.insert("scanner".into(), serde_json::value::to_raw_value(&scanner)?);
        Self::save_json_with_origin(&root, origin)
    }
    fn save_json_with_origin(settings: &impl Serialize, origin: SettingsOrigin) -> Result<()> {
        if !origin.is_safe_to_overwrite() {
            bail!("could not read this machine's tokscale settings, so refusing to replace them");
        }

        let path = origin
            .primary_path
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("could not resolve the tokscale settings location"))?;
        // Rename onto the link target, not the link: dotfile managers (GNU Stow,
        // chezmoi) keep settings.json as a symlink into a version-controlled
        // checkout, and replacing the link with a regular file silently breaks
        // that setup.
        let write_path = symlink_target(path);
        // Coordinate Tokscale writers across the final comparison and rename.
        // A non-cooperating editor can still race an atomic rename, but any edit
        // present at this final check is rejected rather than overwritten.
        let lock_path = path.with_file_name(".settings.lock");
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(lock_path)?;
        lock.lock_exclusive()?;
        let content = serde_json::to_string_pretty(settings)?;

        // Atomic write: write to temp file, sync, then rename
        // Matches the pattern used in tui/cache.rs and pricing/cache.rs
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        let tmp_filename = format!(".settings.{}.{:x}.tmp", std::process::id(), nanos);
        let staging_dir = write_path.parent().unwrap_or(std::path::Path::new("."));
        let temp_path = staging_dir.join(&tmp_filename);
        // A write routed through a link is staged in the target's directory,
        // which can refuse it (read-only mount, store path, checkout owned by
        // another user). Name that directory instead of surfacing a bare errno.
        let write_through_link = write_path.as_path() != path;

        let write_result = (|| -> Result<()> {
            let mut file = fs::File::create(&temp_path).with_context(|| {
                if write_through_link {
                    format!(
                        "could not stage a settings write in {}, the directory holding the file that {} links to",
                        staging_dir.display(),
                        path.display()
                    )
                } else {
                    format!("could not create {}", temp_path.display())
                }
            })?;
            use std::io::Write;
            file.write_all(content.as_bytes())?;
            file.sync_all()?;
            // Check after staging and syncing: edits made during those slower
            // operations must leave the destination untouched as well.
            origin.verify_unchanged()?;
            // The snapshot check compares contents; the link itself must still
            // name the file the write was staged against.
            verify_target_unchanged(path, &write_path)?;
            tm_core::fs_atomic::replace_file(&temp_path, &write_path)?;
            Ok(())
        })();

        if write_result.is_err() {
            let _ = fs::remove_file(&temp_path);
        }

        write_result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pin_preserves_unknown_fields_and_rejects_concurrent_writes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let original = r#"{"scanner":{"custom":1.234567890123456789},"future":{"enabled":true}}"#;
        fs::write(&path, original).unwrap();
        let snapshot = || {
            SettingsOrigin::from_raw(Some(path.clone()), &Settings::read_config_file(&path), None)
                .writable()
        };
        let stale = snapshot();
        Settings::save_bucket_timezone("UTC".into(), snapshot()).unwrap();
        let updated = fs::read_to_string(&path).unwrap();
        assert!(updated.contains("1.234567890123456789"));
        let parsed: serde_json::Value = serde_json::from_str(&updated).unwrap();
        assert_eq!(parsed["scanner"]["bucketTimezone"], "UTC");
        assert_eq!(parsed["future"]["enabled"], true);
        assert!(Settings::save_bucket_timezone("Asia/Taipei".into(), stale).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), updated);
    }

    #[test]
    fn explicit_home_keeps_scanner_defaults_aliases_and_cursor_budget() {
        let dir = tempfile::tempdir().unwrap();
        let path = Settings::explicit_home_config_path(dir.path());
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path,r#"{"scanner":{"bucketTimezone":"UTC"},"cursor":{"syncTimeoutSeconds":42},"defaultClients":["codex",42],"modelAliases":{"x":"y"}}"#).unwrap();
        let settings = Settings::load_for_home_override(Some(dir.path()));
        assert_eq!(settings.scanner.bucket_timezone.as_deref(), Some("UTC"));
        assert_eq!(settings.cursor.sync_timeout_seconds, Some(42.into()));
        assert_eq!(settings.default_clients, ["codex"]);
        assert!(settings
            .model_aliases
            .entries
            .get("x")
            .is_some_and(|v| v == "y"));
    }
}
