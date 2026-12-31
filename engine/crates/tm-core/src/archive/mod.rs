//! Durable usage evidence, independent of the disposable scan cache.
//! No automatic recovery or import: the data-directory owner controls both.
mod evidence;
mod projection;
mod reconcile;
mod schema;
mod store;

pub use evidence::*;
pub use projection::{ArchiveSnapshot, DateFilter, ExactCost, Totals};
pub use reconcile::{Commit, Reconciliation};
pub use store::{ArchiveHead, ArchiveStore};

use std::path::PathBuf;

/// Cache maintenance accepts only a cache root, never an archive path.
#[derive(Clone, Debug)]
pub struct CacheRoot(pub PathBuf);

/// A SQLite file in the caller's durable data directory.
#[derive(Clone, Debug)]
pub struct ArchivePath(pub PathBuf);

#[derive(Debug, thiserror::Error)]
pub enum ArchiveError {
    #[error(transparent)]
    Sql(#[from] rusqlite::Error),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error("unsupported archive schema version {0}")]
    UnsupportedSchema(i64),
    #[error("stale archive revision, current epoch {epoch}, revision {rev}")]
    StaleRevision { epoch: String, rev: i64 },
    #[error("invalid archive evidence: {0}")]
    InvalidEvidence(&'static str),
    #[error("archive arithmetic overflow")]
    Overflow,
    #[error("archive verification failed: {0}")]
    Verification(String),
}

type Result<T> = std::result::Result<T, ArchiveError>;
