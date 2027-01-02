//! Where a SQLite database keeps its `-wal`, `-shm` and `-journal` files, and
//! whether they can hold content the main file does not.

use std::io;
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
    database_names(path).is_ok_and(|names| {
        names.iter().all(|name| {
            ["-wal", "-journal"]
                .iter()
                .all(|suffix| holds_nothing(std::fs::metadata(sidecar(name, suffix))))
        })
    })
}

pub(crate) fn holds_nothing(metadata: io::Result<std::fs::Metadata>) -> bool {
    match metadata {
        Ok(metadata) => metadata.is_file() && metadata.len() == 0,
        Err(error) => error.kind() == io::ErrorKind::NotFound,
    }
}
