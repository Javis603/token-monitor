//! Opening, checking, copying and restoring the database file.

use super::{ArchiveError, Result};
use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Stored in `PRAGMA user_version`. A newer file is refused, never rewritten.
pub const SCHEMA_VERSION: i64 = 1;
/// "TMUA" in the SQLite header, so another program's database is never adopted.
const APPLICATION_ID: i64 = 0x544d_5541;

pub struct Archive {
    pub(super) conn: Connection,
    path: PathBuf,
}

impl Archive {
    /// Open for writing, creating the database if the path is free.
    pub fn open(path: &Path) -> Result<Self> {
        let mut conn = Connection::open(path)?;
        conn.busy_timeout(Duration::from_secs(10))?;
        // Check ownership before the first write, including the WAL switch.
        let is_new = is_empty(&conn).map_err(|error| refuse(path, error))?;
        if !is_new {
            check_identity(&conn, path)?;
        }
        conn.pragma_update(None, "journal_mode", "WAL")?;
        // Sources can be deleted right after a commit, so it must be durable.
        conn.pragma_update(None, "synchronous", "FULL")?;
        conn.pragma_update(None, "foreign_keys", true)?;
        conn.pragma_update(None, "cache_size", -64 * 1024)?;
        if is_new {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            // Another process may have created it while this one waited.
            if is_empty(&tx)? {
                tx.execute_batch(include_str!("schema.sql"))?;
                tx.pragma_update(None, "application_id", APPLICATION_ID)?;
                tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
            }
            tx.commit()?;
            check_identity(&conn, path)?;
        }
        Ok(Self {
            conn,
            path: path.to_path_buf(),
        })
    }

    /// Open an existing archive without ever changing it.
    pub fn open_read_only(path: &Path) -> Result<Self> {
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.busy_timeout(Duration::from_secs(10))?;
        check_identity(&conn, path)?;
        Ok(Self {
            conn,
            path: path.to_path_buf(),
        })
    }

    /// Every problem found in the file, or nothing when it is sound.
    pub fn verify(&self) -> Result<Vec<String>> {
        let mut problems: Vec<String> = self
            .conn
            .prepare("PRAGMA integrity_check")?
            .query_map([], |row| row.get(0))?
            .collect::<std::result::Result<_, _>>()?;
        problems.retain(|line| line != "ok");
        // Counting over damaged pages can fail outright. The report above is enough.
        if !problems.is_empty() {
            return Ok(problems);
        }
        for (label, sql) in [
            (
                "broken references",
                "SELECT COUNT(*) FROM pragma_foreign_key_check",
            ),
            (
                "units that disagree with their facts",
                "SELECT COUNT(*) FROM unit u LEFT JOIN (
                   SELECT unit, SUM(input + output + cache_read + cache_write + reasoning) AS tokens,
                          SUM(messages) AS messages, SUM(unpriced) AS unpriced
                   FROM fact GROUP BY unit
                 ) f ON f.unit = u.id
                 WHERE (u.tokens, u.messages, u.unpriced)
                    IS NOT (COALESCE(f.tokens, 0), COALESCE(f.messages, 0), COALESCE(f.unpriced, 0))",
            ),
        ] {
            let count: i64 = self.conn.query_row(sql, [], |row| row.get(0))?;
            if count > 0 {
                problems.push(format!("{count} {label}"));
            }
        }
        Ok(problems)
    }

    /// Write a verified single-file copy. Readers and writers may stay active.
    /// The destination appears only once it is complete.
    pub fn backup(&self, destination: &Path) -> Result<()> {
        if destination.exists() {
            return Err(ArchiveError::Exists(destination.to_path_buf()));
        }
        let partial = with_suffix(destination, ".partial");
        remove_if_present(&partial)?;
        let target = partial
            .to_str()
            .ok_or_else(|| ArchiveError::Invalid("backup path is not valid UTF-8".into()))?;
        let result = self
            .conn
            .execute("VACUUM INTO ?1", [target])
            .map_err(ArchiveError::from)
            .and_then(|_| require_sound(&partial))
            .and_then(|()| sync(&partial))
            .and_then(|()| Ok(std::fs::rename(&partial, destination)?));
        if result.is_err() {
            let _ = remove_if_present(&partial);
        }
        result
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// Replace `path` with a verified `backup`. Stop every writer first.
///
/// Works whether the live file is damaged, missing or left without its main
/// file. Whatever was there is moved aside and returned, never deleted. A
/// failure leaves the live file where it was.
pub fn recover(path: &Path, backup: &Path) -> Result<Option<PathBuf>> {
    require_sound(backup)?;
    let incoming = with_suffix(path, ".incoming");
    remove_if_present(&incoming)?;
    std::fs::copy(backup, &incoming)?;
    require_sound(&incoming)?;
    sync(&incoming)?;

    let aside = with_suffix(
        path,
        &format!(
            ".replaced-{}",
            chrono::Utc::now().format("%Y%m%dT%H%M%S%3f")
        ),
    );
    // A stale -wal next to the restored file would be replayed into it.
    let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
    let swapped = ["-wal", "-shm", ""]
        .iter()
        .map(|suffix| (with_suffix(path, suffix), with_suffix(&aside, suffix)))
        .filter(|(live, _)| live.exists())
        .try_for_each(|(live, kept)| {
            std::fs::rename(&live, &kept)?;
            moved.push((live, kept));
            Ok(())
        })
        .and_then(|()| std::fs::rename(&incoming, path));
    if let Err(error) = swapped {
        for (live, kept) in moved.iter().rev() {
            let _ = std::fs::rename(kept, live);
        }
        let _ = remove_if_present(&incoming);
        return Err(error.into());
    }
    Ok((!moved.is_empty()).then_some(aside))
}

fn is_empty(conn: &Connection) -> rusqlite::Result<bool> {
    conn.query_row("SELECT COUNT(*) = 0 FROM sqlite_schema", [], |row| {
        row.get(0)
    })
}

fn check_identity(conn: &Connection, path: &Path) -> Result<()> {
    let pragma = |name| conn.pragma_query_value(None, name, |row| row.get::<_, i64>(0));
    let id = pragma("application_id").map_err(|error| refuse(path, error))?;
    if id != APPLICATION_ID {
        return Err(ArchiveError::NotAnArchive(path.to_path_buf()));
    }
    let found = pragma("user_version")?;
    match found {
        SCHEMA_VERSION => Ok(()),
        newer if newer > SCHEMA_VERSION => Err(ArchiveError::NewerSchema { found }),
        _ => Err(ArchiveError::NotAnArchive(path.to_path_buf())),
    }
}

fn refuse(path: &Path, error: rusqlite::Error) -> ArchiveError {
    match error.sqlite_error_code() {
        Some(rusqlite::ErrorCode::NotADatabase) => ArchiveError::NotAnArchive(path.to_path_buf()),
        _ => error.into(),
    }
}

fn require_sound(path: &Path) -> Result<()> {
    let problems = Archive::open_read_only(path)?.verify()?;
    if problems.is_empty() {
        Ok(())
    } else {
        Err(ArchiveError::Damaged(problems))
    }
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

fn remove_if_present(path: &Path) -> Result<()> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

fn sync(path: &Path) -> Result<()> {
    Ok(std::fs::OpenOptions::new()
        .write(true)
        .open(path)?
        .sync_all()?)
}
