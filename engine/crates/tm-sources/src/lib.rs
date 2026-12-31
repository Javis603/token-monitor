//! Online acquisition lives outside local accounting. The CLI calls preflight
//! before constructing a scoped core report.
pub mod amp;
pub mod antigravity;
mod capy;
pub mod cursor;
mod devin_cloud;
mod factory_auth;
mod factory_cloud;
mod hindsight;
mod paths;
pub mod preflight;
mod process_liveness;
pub mod settings;
mod storage;
mod subprocess;
mod warp;
