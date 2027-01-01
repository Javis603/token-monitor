//! Permanent usage archive in SQLite.
//!
//! The archive outlives the files it was read from. A scan reports what the
//! sources say now; the archive decides what that may change:
//!
//! - A **unit** is the smallest thing a source can correct as a whole: one API
//!   response for Claude, one stats file for Reasonix. Writing a unit replaces
//!   all of its facts, so usage that moves to another day moves once.
//! - A unit missing from a scan is kept. Deleted files, disabled clients and
//!   failed reads are all just missing.
//! - Only a complete read of the source that holds all of a unit may lower it
//!   ([`WriteMode::Replace`]). Everything else may only add to it
//!   ([`WriteMode::Grow`]).
//! - A unit stays in the time zone it was first archived under, so a zone
//!   change never moves recorded days.
//!
//! This is opt-in: only `tm-engine archive` opens a database, at a path the
//! caller names. Reports and the JavaScript collector do not read it.

mod facts;
mod legacy;
mod producer;
mod projection;
mod reconcile;
mod store;

pub use legacy::LegacyFloor;
pub use producer::{reconcile_local, ReconcileOptions, LANES};
pub use projection::{Dimension, Group, Projection, Usage};
pub use reconcile::{
    Buckets, ClientSummary, Outcome, PriorUnit, Reconcile, SourceRead, SourceState, Summary,
    UnitWrite, UsageRecord, WriteMode,
};
pub use store::{recover, Archive, SCHEMA_VERSION};

use std::path::PathBuf;

#[derive(Debug, thiserror::Error)]
pub enum ArchiveError {
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error("{} is not a usage archive", .0.display())]
    NotAnArchive(PathBuf),
    #[error("archive schema {found} is newer than this engine supports ({SCHEMA_VERSION})")]
    NewerSchema { found: i64 },
    #[error("{} already exists", .0.display())]
    Exists(PathBuf),
    #[error("archive failed verification: {}", .0.join("; "))]
    Damaged(Vec<String>),
    #[error("{0}")]
    Invalid(String),
}

pub type Result<T> = std::result::Result<T, ArchiveError>;
