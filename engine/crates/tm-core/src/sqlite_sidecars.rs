//! Where a SQLite database keeps its `-wal`, `-shm` and `-journal` files, and
//! whether they can hold content the main file does not.

use std::fs::{File, Metadata};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

/// Every name under which SQLite may have opened this database.
///
/// A symlinked database has two. SQLite puts the sidecars beside the target on
/// macOS and Linux, and beside the link on Windows, and a file can be reached
/// both ways, so callers check the sidecars of each. Fails when the link is
/// broken or the target is not a regular file.
pub fn database_names(path: &Path) -> io::Result<Vec<PathBuf>> {
    let mut names = vec![path.to_path_buf()];
    let mut metadata = std::fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() {
        let target = std::fs::canonicalize(path)?;
        metadata = std::fs::metadata(&target)?;
        names.push(target);
    }
    if !metadata.is_file() {
        return Err(io::Error::other("not a regular database file"));
    }
    Ok(names)
}

pub fn sidecar(database: &Path, suffix: &str) -> PathBuf {
    let mut name = database.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

/// Whether the main file alone holds the database's content, which makes it
/// safe to cache a reading under the main file's identity.
///
/// The `-shm` index is not consulted. It only locates frames in the WAL, and
/// it outlives an emptied WAL for as long as any reader stays connected.
pub fn main_file_is_current(path: &Path) -> bool {
    pending_sidecars(path).is_ok_and(|pending| pending.is_empty())
}

/// The sidecars that can hold content the main file does not, in a fixed order.
pub fn pending_sidecars(path: &Path) -> io::Result<Vec<(PathBuf, Metadata)>> {
    let mut pending = Vec::new();
    for name in database_names(path)? {
        for suffix in ["-wal", "-journal"] {
            let file = sidecar(&name, suffix);
            let Some(metadata) = existing(std::fs::metadata(&file))? else {
                continue;
            };
            if !metadata.is_file() {
                return Err(io::Error::other("not a regular sidecar file"));
            }
            if metadata.len() > 0 && !(suffix == "-journal" && journal_is_finished(&file)?) {
                pending.push((file, metadata));
            }
        }
    }
    Ok(pending)
}

/// `journal_mode=PERSIST` ends a transaction by zeroing the journal's header
/// instead of removing the file. SQLite itself looks at the first byte to tell
/// whether a journal still has to be rolled back.
fn journal_is_finished(journal: &Path) -> io::Result<bool> {
    let Some(mut file) = existing(File::open(journal))? else {
        return Ok(true);
    };
    let mut first = [0];
    Ok(file.read(&mut first)? == 0 || first == [0])
}

/// A missing file is an answer. Any other failure is not.
pub(crate) fn existing<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}
