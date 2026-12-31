use std::collections::BTreeSet;
use std::process::{self, Command};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tm_core::{ClientId, GroupBy};

#[test]
fn capabilities_describe_the_compiled_engine_without_a_home() {
    let home = std::env::temp_dir().join(format!("tm-capabilities-{}", process::id()));
    assert!(!home.try_exists().unwrap());
    let start = Instant::now();
    let output = Command::new(env!("CARGO_BIN_EXE_tm-engine"))
        .args(["capabilities", "--json"])
        .env_clear()
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("APPDATA", &home)
        .env("LOCALAPPDATA", &home)
        .env("TOKSCALE_CONFIG_DIR", &home)
        .output()
        .unwrap();
    let elapsed = start.elapsed();
    assert!(output.status.success(), "{output:?}");
    assert!(output.stderr.is_empty());
    assert!(!home.try_exists().unwrap());
    assert!(elapsed < Duration::from_secs(1), "probe took {elapsed:?}");

    let data: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(data["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(
        data["sourceHash"],
        json!(option_env!("TM_ENGINE_SOURCE_HASH"))
    );
    assert_eq!(data["target"]["os"], std::env::consts::OS);
    assert_eq!(data["target"]["arch"], std::env::consts::ARCH);

    let mut expected = BTreeSet::from(ClientId::ALL.map(|id| id.as_str()));
    expected.extend(tm_core::token_monitor::client_ids());
    // Comparing the array directly also checks strict ordering and uniqueness.
    assert_eq!(data["supportedClients"], json!(expected));
    for mode in data["reportFormats"]["groupByModes"].as_array().unwrap() {
        let mode = mode.as_str().unwrap();
        assert_eq!(mode.parse::<GroupBy>().unwrap().to_string(), mode);
    }
}
