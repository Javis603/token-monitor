use super::{schema, ArchiveError, ArchivePath, Result};
use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::time::Duration;

const SIDECARS: [&str; 3] = ["-wal", "-shm", "-journal"];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ArchiveHead {
    pub epoch: String,
    pub rev: i64,
    pub request: Option<String>,
    pub context: String,
    pub coverage: String,
}

impl ArchiveHead {
    pub(super) fn read(conn: &Connection) -> Result<Self> {
        Ok(conn.query_row(
            "SELECT epoch, rev, request, context, coverage FROM head WHERE id=1",
            [],
            |row| {
                Ok(Self {
                    epoch: row.get(0)?,
                    rev: row.get(1)?,
                    request: row.get(2)?,
                    context: row.get(3)?,
                    coverage: row.get(4)?,
                })
            },
        )?)
    }
}

pub struct ArchiveStore {
    pub(super) conn: Connection,
}

impl ArchiveStore {
    pub fn open(path: &ArchivePath) -> Result<Self> {
        let mut conn = Connection::open_with_flags(
            &path.0,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )?;
        conn.busy_timeout(Duration::from_millis(5000))?;
        schema::version(&conn)?;
        conn.pragma_update(None, "foreign_keys", true)?;
        let mode: String = conn.query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))?;
        if mode != "wal" {
            return Err(ArchiveError::Verification("WAL unavailable".into()));
        }
        conn.pragma_update(None, "synchronous", "FULL")?;
        schema::migrate(&mut conn)?;
        ArchiveHead::read(&conn)?;
        Ok(Self { conn })
    }

    pub fn head(&self) -> Result<ArchiveHead> {
        ArchiveHead::read(&self.conn)
    }

    pub fn verify(&self) -> Result<()> {
        verify(&self.conn, None).map(|_| ())
    }

    /// VACUUM reads a consistent snapshot including committed WAL frames.
    /// Publish a verified standalone file without overwriting any target.
    pub fn backup(&self, target: &ArchivePath) -> Result<ArchiveHead> {
        for suffix in SIDECARS {
            if with_suffix(&target.0, suffix).try_exists()? {
                return Err(ArchiveError::Verification(
                    "backup target has SQLite sidecars".into(),
                ));
            }
        }
        let staged = Staged::new(&target.0)?;
        let path = staged.0.to_str().ok_or_else(|| {
            ArchiveError::Verification("VACUUM INTO requires a UTF-8 path".into())
        })?;
        self.conn.execute("VACUUM INTO ?1", [path])?;
        let head = staged.verify()?;
        fs::hard_link(&staged.0, &target.0)?;
        Ok(head)
    }

    /// Requires the caller's exclusive data-directory lock. Never search for
    /// backups on open. The owner must retire the previous epoch on clear.
    pub fn clear(&mut self) -> Result<ArchiveHead> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(
            "
            DELETE FROM legacy;
            DELETE FROM witness;
            DELETE FROM fact;
            DELETE FROM session;
            DELETE FROM unit;
            DELETE FROM source;
            UPDATE head SET epoch=lower(hex(randomblob(16))), rev=0,
                request=NULL, context='{}', coverage='not_scanned' WHERE id=1;
        ",
        )?;
        let head = ArchiveHead::read(&tx)?;
        tx.commit()?;
        Ok(head)
    }

    /// Offline, explicit recovery under the owner's exclusive lock, with
    /// every connection closed. Input is a standalone backup made by backup().
    /// The expected epoch comes from the owner, not the backup being restored.
    pub fn recover(
        path: &ArchivePath,
        backup: &ArchivePath,
        expected_epoch: &str,
    ) -> Result<PathBuf> {
        let staged = Staged::new(&path.0)?;
        fs::copy(&backup.0, &staged.0)?;
        let head = staged.verify()?;
        if head.epoch != expected_epoch {
            return Err(ArchiveError::Verification("backup epoch mismatch".into()));
        }

        // Never treat a newer schema, a busy database or a permissions error
        // as corruption. A readable head also protects a cleared archive.
        match inspect(&path.0, Some(expected_epoch)) {
            Ok(_) => return Err(ArchiveError::Verification("archive is healthy".into())),
            Err(ArchiveError::Verification(_)) => {}
            Err(ArchiveError::Sql(rusqlite::Error::SqliteFailure(err, _)))
                if matches!(
                    err.code,
                    rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase
                ) => {}
            Err(err) => return Err(err),
        }

        let preserved = sibling(&path.0, "corrupt");
        install_recovery(&path.0, &staged.0, &preserved)?;
        Ok(preserved)
    }
}

fn install_recovery(live: &Path, staged: &Path, preserved: &Path) -> std::io::Result<()> {
    // Keep the live name in place until the atomic replacement succeeds.
    // Under the owner's lock the damaged inode cannot change through either name.
    fs::hard_link(live, preserved)?;
    let mut moved = Vec::new();
    let mut install = || {
        // A stale WAL or hot rollback journal must never replay on the restored file.
        for suffix in SIDECARS {
            let old = with_suffix(live, suffix);
            if old.try_exists()? {
                let saved = with_suffix(preserved, suffix);
                fs::rename(&old, &saved)?;
                moved.push((old, saved));
            }
        }
        crate::fs_atomic::replace_file(staged, live)
    };
    if let Err(error) = install() {
        let mut rollback = Ok(());
        for (old, saved) in moved.into_iter().rev() {
            rollback = rollback.and(fs::rename(saved, old));
        }
        rollback?;
        fs::remove_file(preserved)?;
        return Err(error);
    }
    Ok(())
}

fn inspect(path: &Path, expected_epoch: Option<&str>) -> Result<ArchiveHead> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    verify(&conn, expected_epoch)
}

fn verify(conn: &Connection, expected_epoch: Option<&str>) -> Result<ArchiveHead> {
    if schema::version(conn)? != 1 {
        return Err(ArchiveError::Verification("missing archive schema".into()));
    }
    // SQLite's integrity checks can pass after a DROP. Only a successful
    // catalog lookup proving absence should authorize recovery.
    let mut lookup =
        conn.prepare("SELECT 1 FROM main.sqlite_schema WHERE type=?1 AND name=?2 COLLATE NOCASE")?;
    let mut require = |kind: &str, name: &str| -> Result<()> {
        if !lookup.exists([kind, name])? {
            return Err(ArchiveError::Verification(format!("missing {kind} {name}")));
        }
        Ok(())
    };
    require("table", "head")?;
    let head = match ArchiveHead::read(conn) {
        Err(ArchiveError::Sql(rusqlite::Error::QueryReturnedNoRows)) => {
            return Err(ArchiveError::Verification(
                "missing archive head row".into(),
            ));
        }
        result => result?,
    };
    if expected_epoch.is_some_and(|epoch| epoch != head.epoch) {
        return Err(ArchiveError::StaleRevision {
            epoch: head.epoch,
            rev: head.rev,
        });
    }
    for table in ["source", "unit", "witness", "session", "fact", "legacy"] {
        require("table", table)?;
    }
    require("view", "counted")?;

    let result: String = conn.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    if result != "ok" {
        return Err(ArchiveError::Verification(result));
    }
    if conn.prepare("PRAGMA foreign_key_check")?.exists([])? {
        return Err(ArchiveError::Verification("foreign key violation".into()));
    }
    // Also check that the expected columns and view dependencies resolve.
    conn.prepare("SELECT f.tokens, s.sid FROM counted f LEFT JOIN session s ON s.id=f.s")?;
    conn.prepare("SELECT src, u FROM witness JOIN source ON source.id=witness.src")?;
    conn.prepare("SELECT digest, locator FROM legacy")?;
    Ok(head)
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

fn sibling(path: &Path, kind: &str) -> PathBuf {
    let timestamp = chrono::Utc::now().format("%Y%m%dT%H%M%S%.9fZ");
    with_suffix(path, &format!(".{timestamp}.{kind}"))
}

struct Staged(PathBuf);

impl Staged {
    fn new(target: &Path) -> Result<Self> {
        let path = sibling(target, "tmp");
        File::create_new(&path)?;
        Ok(Self(path))
    }

    fn verify(&self) -> Result<ArchiveHead> {
        File::options().write(true).open(&self.0)?.sync_all()?;
        inspect(&self.0, None)
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
        for suffix in SIDECARS {
            let _ = fs::remove_file(with_suffix(&self.0, suffix));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_recovery_install_restores_sidecars_and_can_be_retried() {
        let dir = tempfile::tempdir().unwrap();
        let live = ArchivePath(dir.path().join("live.db"));
        let backup = ArchivePath(dir.path().join("backup.db"));
        let store = ArchiveStore::open(&live).unwrap();
        let head = store.backup(&backup).unwrap();
        drop(store);
        fs::write(&live.0, b"damaged database").unwrap();
        // A zeroed journal header keeps SQLite from attempting a rollback
        // on the read-only inspection connection.
        let sidecars = [("-wal", "wal"), ("-shm", "shm"), ("-journal", "\0journal")];
        for (suffix, contents) in sidecars {
            fs::write(with_suffix(&live.0, suffix), contents).unwrap();
        }

        // A missing staging file fails the final rename, after all sidecars moved.
        let missing = dir.path().join("missing.tmp");
        let saved = dir.path().join("saved.corrupt");
        assert!(install_recovery(&live.0, &missing, &saved).is_err());
        assert_eq!(fs::read(&live.0).unwrap(), b"damaged database");
        for (suffix, contents) in sidecars {
            assert_eq!(
                fs::read_to_string(with_suffix(&live.0, suffix)).unwrap(),
                contents
            );
        }
        let preserved = ArchiveStore::recover(&live, &backup, &head.epoch).unwrap();
        assert_eq!(fs::read(preserved).unwrap(), b"damaged database");
        assert_eq!(ArchiveStore::open(&live).unwrap().head().unwrap(), head);
    }

    #[test]
    fn connection_settings_and_dropped_write_transaction() {
        let dir = tempfile::tempdir().unwrap();
        let path = ArchivePath(dir.path().join("usage.db"));
        let mut store = ArchiveStore::open(&path).unwrap();
        for (key, expected) in [
            ("foreign_keys", 1),
            ("busy_timeout", 5000),
            ("synchronous", 2),
        ] {
            assert_eq!(
                store
                    .conn
                    .pragma_query_value(None, key, |r| r.get::<_, i64>(0))
                    .unwrap(),
                expected
            );
        }
        let head = store.head().unwrap();
        {
            let tx = store
                .conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .unwrap();
            tx.execute_batch(
                "UPDATE head SET rev=3; INSERT INTO legacy VALUES(X'AB','old',X'00','held','{}');",
            )
            .unwrap();
        }
        assert_eq!(store.head().unwrap(), head);
        assert!(!store
            .conn
            .prepare("SELECT 1 FROM legacy")
            .unwrap()
            .exists([])
            .unwrap());
    }
}
