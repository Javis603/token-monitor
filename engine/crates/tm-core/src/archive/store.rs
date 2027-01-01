//! Opening, checking, copying and restoring the database file.

use super::{facts, ArchiveError, Result};
use rusqlite::{Connection, OpenFlags};
use std::io::ErrorKind;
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
    /// Open for writing, creating the archive if nothing is at `path`.
    ///
    /// A new archive appears there complete, so any file that is not one, even
    /// an empty one, belongs to something else and is refused untouched.
    pub fn open(path: &Path) -> Result<Self> {
        if !path.try_exists()? {
            match create(path) {
                // Another process created it first.
                Err(ArchiveError::Exists(_)) if path.exists() => {}
                result => result?,
            }
        }
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.busy_timeout(Duration::from_secs(10))?;
        // Check ownership before the first write, including the WAL switch.
        check_identity(&conn, path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        // Sources can be deleted right after a commit, so it must be durable.
        conn.pragma_update(None, "synchronous", "FULL")?;
        conn.pragma_update(None, "foreign_keys", true)?;
        conn.pragma_update(None, "cache_size", -64 * 1024)?;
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
        let broken: u64 =
            self.conn
                .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| {
                    row.get(0)
                })?;
        for (count, label) in [
            (broken, "broken references"),
            (
                facts::count_mismatched(&self.conn)?,
                "units that disagree with their facts",
            ),
        ] {
            if count > 0 {
                problems.push(format!("{count} {label}"));
            }
        }
        Ok(problems)
    }

    /// Write a verified single-file copy. Readers and writers may stay active.
    /// The destination appears only once it is complete, and an existing file
    /// there is never replaced.
    pub fn backup(&self, destination: &Path) -> Result<()> {
        // Before the work. publish() is what guarantees it.
        if destination.try_exists()? {
            return Err(ArchiveError::Exists(destination.to_path_buf()));
        }
        let staging = Staging::beside(destination)?;
        self.copy_to(&staging.file())?;
        publish(&staging.file(), destination)
    }

    /// Copy everything committed, including what is still in the WAL.
    fn copy_to(&self, target: &Path) -> Result<()> {
        let name = target
            .to_str()
            .ok_or_else(|| ArchiveError::Invalid("archive path is not valid UTF-8".into()))?;
        self.conn.execute("VACUUM INTO ?1", [name])?;
        require_sound(target)?;
        sync(target)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// Replace `path` with a verified `backup`. Stop every writer first.
///
/// Works whether the live file is damaged, missing or left without its main
/// file. Whatever was there is moved into a new directory next to it, which is
/// returned, and never deleted. A failure puts it back.
pub fn recover(path: &Path, backup: &Path) -> Result<Option<PathBuf>> {
    require_sound(backup)?;
    let staging = Staging::beside(path)?;
    Archive::open_read_only(backup)?.copy_to(&staging.file())?;
    use_wal(Connection::open(staging.file())?)?;

    // The main file goes first. If this stops halfway, a write-ahead log
    // without its archive is refused, but the reverse would open without its
    // latest commits.
    let live: Vec<PathBuf> = ["", "-wal", "-shm"]
        .iter()
        .map(|suffix| with_suffix(path, suffix))
        .filter(|file| file.symlink_metadata().is_ok())
        .collect();
    if live.is_empty() {
        publish(&staging.file(), path)?;
        return Ok(None);
    }
    let aside = create_directory(path, "replaced")?;
    let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
    let result = live
        .into_iter()
        .try_for_each(|file| {
            let kept = aside.join(file.file_name().unwrap_or_default());
            std::fs::rename(&file, &kept)?;
            moved.push((file, kept));
            Ok(())
        })
        .and_then(|()| publish(&staging.file(), path));
    let Err(error) = result else {
        return Ok(Some(aside));
    };
    let restored = moved
        .iter()
        .rev()
        .all(|(file, kept)| !file.exists() && std::fs::rename(kept, file).is_ok());
    if restored {
        let _ = std::fs::remove_dir(&aside);
        return Err(error);
    }
    Err(ArchiveError::Invalid(format!(
        "{error}. The previous files are in {}",
        aside.display()
    )))
}

fn create(path: &Path) -> Result<()> {
    let staging = Staging::beside(path)?;
    let conn = Connection::open(staging.file())?;
    conn.execute_batch(&format!(
        "BEGIN; {} PRAGMA application_id = {APPLICATION_ID};
         PRAGMA user_version = {SCHEMA_VERSION}; COMMIT;",
        include_str!("schema.sql")
    ))?;
    use_wal(conn)?;
    publish(&staging.file(), path)
}

/// Switch an unpublished file to WAL, which it then keeps. The switch does not
/// wait for locks, so two processes opening a new archive could fail on it.
fn use_wal(conn: Connection) -> Result<()> {
    conn.pragma_update(None, "journal_mode", "WAL")?;
    Ok(conn.close().map_err(|(_, error)| error)?)
}

/// A new directory only this process uses, removed again when dropped. Working
/// inside it cannot touch a file that someone else put next to the archive.
struct Staging(PathBuf);

impl Staging {
    fn beside(path: &Path) -> Result<Self> {
        create_directory(path, "partial").map(Self)
    }

    fn file(&self) -> PathBuf {
        self.0.join("archive.sqlite")
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Create `<path>.<label>-<time>`, counting up until the name is free.
fn create_directory(path: &Path, label: &str) -> Result<PathBuf> {
    let time = chrono::Utc::now().format("%Y%m%dT%H%M%S%3f");
    let mut attempt = 0;
    loop {
        let count = if attempt == 0 {
            String::new()
        } else {
            format!("-{attempt}")
        };
        let directory = with_suffix(path, &format!(".{label}-{time}{count}"));
        match std::fs::create_dir(&directory) {
            Err(error) if error.kind() == ErrorKind::AlreadyExists => attempt += 1,
            result => return Ok(result.map(|()| directory)?),
        }
    }
}

/// Give a finished file its final name without replacing anything there.
fn publish(file: &Path, destination: &Path) -> Result<()> {
    // A leftover write-ahead log would be replayed into the new file.
    let wal = with_suffix(destination, "-wal");
    if wal.try_exists()? {
        return Err(ArchiveError::Exists(wal));
    }
    let taken = |error: std::io::Error| match error.kind() {
        ErrorKind::AlreadyExists => ArchiveError::Exists(destination.to_path_buf()),
        _ => error.into(),
    };
    match std::fs::hard_link(file, destination) {
        Ok(()) => return Ok(()),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => return Err(taken(error)),
        // Some file systems, such as exFAT, have no hard links.
        Err(_) => {}
    }
    // Claim the name, then replace only that claim.
    std::fs::File::create_new(destination).map_err(taken)?;
    std::fs::rename(file, destination).map_err(|error| {
        let _ = std::fs::remove_file(destination);
        error.into()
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

fn sync(path: &Path) -> Result<()> {
    Ok(std::fs::OpenOptions::new()
        .write(true)
        .open(path)?
        .sync_all()?)
}
