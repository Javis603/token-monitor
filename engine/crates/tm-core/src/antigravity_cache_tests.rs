use super::*;
use message_cache::{CacheIdentity, SourceMessageCache};
use rusqlite::{params, Connection};
use std::fs;

fn varint(mut value: u64) -> Vec<u8> {
    let mut bytes = Vec::new();
    while value >= 128 {
        bytes.push((value as u8 & 127) | 128);
        value >>= 7;
    }
    bytes.push(value as u8);
    bytes
}

fn number(field: u64, value: u64) -> Vec<u8> {
    [varint(field << 3), varint(value)].concat()
}

fn blob(field: u64, value: &[u8]) -> Vec<u8> {
    [
        varint((field << 3) | 2),
        varint(value.len() as u64),
        value.to_vec(),
    ]
    .concat()
}

fn generation(response: &str, input: u64) -> Vec<u8> {
    let usage = [
        number(2, input),
        number(9, 20),
        blob(11, response.as_bytes()),
    ]
    .concat();
    let chat = [
        blob(4, &usage),
        blob(19, b"gemini-3-flash-a"),
        blob(9, &blob(4, &number(1, 1_781_502_653))),
        blob(11, &number(1, 1)),
        blob(12, &number(1, 2)),
    ]
    .concat();
    blob(1, &chat)
}

fn database(home: &Path, surface: &str, session: &str) -> (PathBuf, Connection) {
    let path = home
        .join(".gemini")
        .join(surface)
        .join("conversations")
        .join(format!("{session}.db"));
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let conn = Connection::open(&path).unwrap();
    conn.execute_batch(
        "CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE trajectory_metadata_blob(data BLOB);
        CREATE TABLE steps(idx INTEGER, step_type INTEGER, metadata BLOB);",
    )
    .unwrap();
    let workspace = blob(1, &blob(1, b"file:///test/workspace"));
    conn.execute(
        "INSERT INTO trajectory_metadata_blob VALUES (?1)",
        [workspace],
    )
    .unwrap();
    insert(&conn, 0, "shared-response", 100);
    (path, conn)
}

fn insert(conn: &Connection, idx: i64, response: &str, input: u64) {
    conn.execute(
        "INSERT OR REPLACE INTO gen_metadata VALUES (?1, ?2)",
        params![idx, generation(response, input)],
    )
    .unwrap();
}

fn scan(home: &Path, clients: &[&str]) -> Vec<UnifiedMessage> {
    parse_all_messages_with_pricing_with_env_strategy(
        home.to_str().unwrap(),
        &clients
            .iter()
            .map(|client| client.to_string())
            .collect::<Vec<_>>(),
        None,
        false,
        &scanner::ScannerSettings::default(),
    )
}

fn cache_env(home: &Path) -> paths::test_env::EnvGuard {
    let mut env = paths::test_env::EnvGuard::capture(&["TOKSCALE_CONFIG_DIR"]);
    env.set("TOKSCALE_CONFIG_DIR", home.join("cache-config"));
    env
}

#[test]
#[serial_test::serial]
fn antigravity_db_cache_persists_before_family_dedup_and_matches_cold_scan() {
    let home = tempfile::TempDir::new().unwrap();
    let _env = cache_env(home.path());
    let (cli, conn) = database(home.path(), "antigravity-cli", "cli");
    insert(&conn, 1, "cli-only", 200);
    drop(conn);
    let (extension, conn) = database(home.path(), "antigravity", "extension");
    insert(&conn, 1, "extension-only", 300);
    drop(conn);

    let clients = ["antigravity-cli", "antigravity-extension"];
    let cold = scan(home.path(), &clients);
    assert_eq!(cold.len(), 3);
    for (client, path) in [
        (ClientId::AntigravityCli, &cli),
        (ClientId::AntigravityExtension, &extension),
    ] {
        let cached = SourceMessageCache::load()
            .get(CacheIdentity::for_client(client), path)
            .expect("successful Antigravity DB parses must persist across CLI processes");
        assert_eq!(
            cached.messages.len(),
            2,
            "cache owns raw rows before family dedup"
        );
        assert_eq!(cached.messages[0].duration_ms, Some(3000));
        assert!(cached.messages[0].workspace_key.is_some());
    }
    assert_eq!(scan(home.path(), &clients), cold);
    // Removing the winning source must expose the duplicate stored in the other
    // source; deduped results must never have been persisted as raw DB contents.
    fs::remove_file(cli).unwrap();
    let remaining = scan(home.path(), &clients);
    assert_eq!(remaining.len(), 2);
    assert!(remaining
        .iter()
        .all(|message| message.client == "antigravity-extension"));
}

#[test]
#[serial_test::serial]
fn antigravity_db_cache_wal_updates_replace_old_rows_and_match_cold_scan() {
    let home = tempfile::TempDir::new().unwrap();
    let _env = cache_env(home.path());
    let (path, conn) = database(home.path(), "antigravity", "wal");
    conn.pragma_update(None, "journal_mode", "WAL").unwrap();
    conn.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    assert_eq!(
        scan(home.path(), &["antigravity-extension"])[0]
            .tokens
            .input,
        100
    );
    let main_before = fs::read(&path).unwrap();
    let modified_before = fs::metadata(&path).unwrap().modified().unwrap();
    insert(&conn, 0, "shared-response", 900);
    assert_eq!(fs::read(&path).unwrap(), main_before);
    assert_eq!(
        fs::metadata(&path).unwrap().modified().unwrap(),
        modified_before
    );
    let warm = scan(home.path(), &["antigravity-extension"]);
    assert_eq!(warm[0].tokens.input, 900);
    let _cold_env = cache_env(&home.path().join("cold"));
    assert_eq!(scan(home.path(), &["antigravity-extension"]), warm);
    drop(conn);
}

#[test]
#[serial_test::serial]
fn antigravity_db_cache_locked_read_keeps_last_success_and_retries() {
    let home = tempfile::TempDir::new().unwrap();
    let _env = cache_env(home.path());
    let (path, conn) = database(home.path(), "antigravity", "locked");
    let before = scan(home.path(), &["antigravity-extension"]);
    let identity = CacheIdentity::for_client(ClientId::AntigravityExtension);
    let fingerprint = SourceMessageCache::load()
        .get(identity, &path)
        .unwrap()
        .fingerprint;
    conn.execute_batch("BEGIN EXCLUSIVE").unwrap();
    insert(&conn, 0, "shared-response", 700);
    let later =
        fs::metadata(&path).unwrap().modified().unwrap() + std::time::Duration::from_secs(2);
    fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_times(fs::FileTimes::new().set_modified(later))
        .unwrap();
    assert_eq!(scan(home.path(), &["antigravity-extension"]), before);
    assert_eq!(
        SourceMessageCache::load()
            .get(identity, &path)
            .unwrap()
            .fingerprint,
        fingerprint
    );
    conn.execute_batch("COMMIT").unwrap();
    assert_eq!(
        scan(home.path(), &["antigravity-extension"])[0]
            .tokens
            .input,
        700
    );
    drop(conn);
}

#[test]
#[serial_test::serial]
fn antigravity_db_cache_failed_optional_or_generation_rows_are_not_persisted() {
    let home = tempfile::TempDir::new().unwrap();
    let _env = cache_env(home.path());
    let (path, conn) = database(home.path(), "antigravity", "invalid");
    let before = scan(home.path(), &["antigravity-extension"]);
    let identity = CacheIdentity::for_client(ClientId::AntigravityExtension);
    let original = SourceMessageCache::load()
        .get(identity, &path)
        .unwrap()
        .fingerprint;
    for bad_sql in [
        "UPDATE trajectory_metadata_blob SET data = 'not a blob'",
        "INSERT INTO steps VALUES (0,15,'not a blob')",
        "INSERT INTO gen_metadata VALUES (99,'not a blob')",
    ] {
        conn.execute_batch(bad_sql).unwrap();
        insert(&conn, 0, "shared-response", 800);
        assert_eq!(scan(home.path(), &["antigravity-extension"]), before);
        assert_eq!(
            SourceMessageCache::load()
                .get(identity, &path)
                .unwrap()
                .fingerprint,
            original
        );
        conn.execute_batch("DELETE FROM trajectory_metadata_blob; DELETE FROM steps; DELETE FROM gen_metadata WHERE idx=99").unwrap();
    }
    let repaired = scan(home.path(), &["antigravity-extension"]);
    assert_eq!(repaired[0].tokens.input, 800);
    assert_eq!(scan(home.path(), &["antigravity-extension"]), repaired);
    drop(conn);
}

#[test]
#[serial_test::serial]
fn antigravity_db_cache_empty_snapshot_is_valid_and_recreation_replaces_it() {
    let home = tempfile::TempDir::new().unwrap();
    let _env = cache_env(home.path());
    let (path, conn) = database(home.path(), "antigravity", "empty");
    conn.execute_batch(
        "DELETE FROM gen_metadata; DROP TABLE steps; DROP TABLE trajectory_metadata_blob",
    )
    .unwrap();
    assert!(scan(home.path(), &["antigravity-extension"]).is_empty());
    let cached = SourceMessageCache::load()
        .get(
            CacheIdentity::for_client(ClientId::AntigravityExtension),
            &path,
        )
        .unwrap();
    assert!(cached.messages.is_empty());
    insert(&conn, 0, "new-response", 50);
    assert_eq!(
        scan(home.path(), &["antigravity-extension"])[0]
            .tokens
            .input,
        50
    );
    drop(conn);
    fs::remove_file(&path).unwrap();
    assert!(scan(home.path(), &["antigravity-extension"]).is_empty());
    let (_, conn) = database(home.path(), "antigravity", "empty");
    assert_eq!(
        scan(home.path(), &["antigravity-extension"])[0]
            .tokens
            .input,
        100
    );
    drop(conn);
}

#[test]
#[serial_test::serial]
fn antigravity_db_cache_without_steps_metadata_reuses_and_refreshes_snapshots() {
    for (surface, client) in [
        ("antigravity-cli", ClientId::AntigravityCli),
        ("antigravity", ClientId::AntigravityExtension),
    ] {
        for previously_cached in [false, true] {
            let home = tempfile::TempDir::new().unwrap();
            let _env = cache_env(home.path());
            let (path, conn) = database(home.path(), surface, "payload-only");
            let identity = CacheIdentity::for_client(client);
            if previously_cached {
                assert_eq!(scan(home.path(), &[client.as_str()])[0].tokens.input, 100);
                assert!(SourceMessageCache::load().get(identity, &path).is_some());
            }
            // Observed IDE schema: step_payload exists, but optional metadata
            // timestamps are unavailable. Token rows remain fully readable.
            conn.execute_batch(
                "DROP TABLE steps;
                CREATE TABLE steps(idx INTEGER PRIMARY KEY,
                    step_type INTEGER NOT NULL DEFAULT 0,
                    status INTEGER NOT NULL DEFAULT 0, step_payload BLOB);
                INSERT INTO steps VALUES(0, 15, 0, X'00');",
            )
            .unwrap();
            for input in [400_i64, 900] {
                insert(&conn, 0, "shared-response", input as u64);
                let fresh =
                    sessions::antigravity_cli::scan_antigravity_db_file(&path, client.as_str());
                assert_eq!(fresh.messages[0].tokens.input, input);
                assert_eq!(scan(home.path(), &[client.as_str()])[0].tokens.input, input);
                assert!(
                    fresh.complete,
                    "absent optional timestamps are not a failed read"
                );
                let cached = SourceMessageCache::load().get(identity, &path).unwrap();
                assert_eq!(cached.messages, fresh.messages);
                let (warm, entry) = load_or_parse_antigravity_db_source(
                    &path,
                    client,
                    &SourceMessageCache::load(),
                    |_, _| panic!("unchanged payload-only schema must reuse its cache"),
                );
                assert_eq!(warm, fresh.messages);
                assert!(entry.is_none());
            }
        }
    }
}

#[test]
#[serial_test::serial]
fn antigravity_db_cache_warm_hit_never_opens_sqlite_and_racing_read_is_retried() {
    let home = tempfile::TempDir::new().unwrap();
    let _env = cache_env(home.path());
    let (path, conn) = database(home.path(), "antigravity", "racing");
    conn.pragma_update(None, "journal_mode", "WAL").unwrap();
    conn.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    insert(&conn, 0, "shared-response", 100);
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
        .unwrap();
    let before = scan(home.path(), &["antigravity-extension"]);
    let client = ClientId::AntigravityExtension;
    let identity = CacheIdentity::for_client(client);
    let cached = SourceMessageCache::load().get(identity, &path).unwrap();
    let (warm, entry) =
        load_or_parse_antigravity_db_source(&path, client, &SourceMessageCache::load(), |_, _| {
            panic!("unchanged DB must not open SQLite")
        });
    assert_eq!(warm, before);
    assert!(entry.is_none());
    insert(&conn, 0, "shared-response", 400);
    let (racing, entry) = load_or_parse_antigravity_db_source(
        &path,
        client,
        &SourceMessageCache::load(),
        |path, client| {
            let snapshot = sessions::antigravity_cli::scan_antigravity_db_file(path, client);
            insert(&conn, 0, "shared-response", 600);
            snapshot
        },
    );
    assert_eq!(
        racing[0].tokens.input, 400,
        "successful WAL reads return their fresh snapshot"
    );
    assert!(
        entry.is_none(),
        "never cache the old snapshot under the newer WAL"
    );
    assert_eq!(
        SourceMessageCache::load()
            .get(identity, &path)
            .unwrap()
            .fingerprint,
        cached.fingerprint
    );
    assert_eq!(
        scan(home.path(), &["antigravity-extension"])[0]
            .tokens
            .input,
        600
    );
    drop(conn);
}

#[test]
#[serial_test::serial]
fn antigravity_db_cache_nonempty_wal_bypasses_poisoned_warm_entry() {
    let home = tempfile::TempDir::new().unwrap();
    let _env = cache_env(home.path());
    let (path, conn) = database(home.path(), "antigravity", "publication");
    conn.pragma_update(None, "journal_mode", "WAL").unwrap();
    conn.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    insert(&conn, 0, "shared-response", 900);
    let identity = CacheIdentity::for_client(ClientId::AntigravityExtension);
    let fresh = sessions::antigravity_cli::scan_antigravity_db_file(&path, "antigravity-extension");
    assert!(fresh.complete);
    let mut stale = fresh.messages.clone();
    stale[0].tokens.input = 100;
    // Model the publication race: old SQL values stored under the FINAL WAL
    // fingerprint. No DB/WAL bytes change between this entry and the scan.
    let fingerprint = message_cache::SourceFingerprint::from_sqlite_path(&path).unwrap();
    let mut cache = SourceMessageCache::load();
    cache.insert(message_cache::CachedSourceEntry::new(
        identity,
        &path,
        fingerprint.clone(),
        stale,
        Vec::new(),
        None,
    ));
    cache.save_if_dirty();
    let (messages, entry) = load_or_parse_antigravity_db_source(
        &path,
        ClientId::AntigravityExtension,
        &SourceMessageCache::load(),
        sessions::antigravity_cli::scan_antigravity_db_file,
    );
    assert_eq!(messages[0].tokens.input, 900);
    assert!(
        entry.is_none(),
        "a nonempty WAL must never publish a new cache entry"
    );
    assert_eq!(
        message_cache::SourceFingerprint::from_sqlite_path(&path).unwrap(),
        fingerprint
    );
    // The bypass also protects a cold cache, and a failed parse still falls
    // back to the previous accepted snapshot instead of treating it as empty.
    let empty_cache = SourceMessageCache::default();
    let (messages, entry) = load_or_parse_antigravity_db_source(
        &path,
        ClientId::AntigravityExtension,
        &empty_cache,
        sessions::antigravity_cli::scan_antigravity_db_file,
    );
    assert_eq!(messages[0].tokens.input, 900);
    assert!(entry.is_none());
    let (fallback, entry) = load_or_parse_antigravity_db_source(
        &path,
        ClientId::AntigravityExtension,
        &SourceMessageCache::load(),
        |_, _| sessions::antigravity_cli::AntigravityDbScan::default(),
    );
    assert_eq!(fallback[0].tokens.input, 100);
    assert!(entry.is_none());
    drop(conn);
}

#[test]
#[serial_test::serial]
fn antigravity_db_cache_wal_appearing_during_parse_prevents_publication() {
    let home = tempfile::TempDir::new().unwrap();
    let _env = cache_env(home.path());
    let (path, conn) = database(home.path(), "antigravity", "appearing");
    conn.pragma_update(None, "journal_mode", "WAL").unwrap();
    conn.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
        .unwrap();
    assert!(sqlite_sidecars::main_file_is_current(&path));
    let (messages, entry) = load_or_parse_antigravity_db_source(
        &path,
        ClientId::AntigravityExtension,
        &SourceMessageCache::default(),
        |path, client| {
            let scan = sessions::antigravity_cli::scan_antigravity_db_file(path, client);
            insert(&conn, 0, "shared-response", 900);
            scan
        },
    );
    assert_eq!(messages[0].tokens.input, 100);
    assert!(entry.is_none());
    assert!(!sqlite_sidecars::main_file_is_current(&path));
    assert_eq!(
        scan(home.path(), &["antigravity-extension"])[0]
            .tokens
            .input,
        900
    );
    drop(conn);
}

#[test]
#[serial_test::serial]
fn antigravity_db_cache_absent_and_empty_wals_allow_warm_hits() {
    let home = tempfile::TempDir::new().unwrap();
    let _env = cache_env(home.path());
    let (path, conn) = database(home.path(), "antigravity", "eligible");
    drop(conn);
    for empty_wal in [false, true] {
        if empty_wal {
            fs::write(path.with_extension("db-wal"), []).unwrap();
        }
        let expected = scan(home.path(), &["antigravity-extension"]);
        assert!(sqlite_sidecars::main_file_is_current(&path));
        let (warm, entry) = load_or_parse_antigravity_db_source(
            &path,
            ClientId::AntigravityExtension,
            &SourceMessageCache::load(),
            |_, _| panic!("eligible unchanged DB must not open SQLite"),
        );
        assert_eq!(warm, expected);
        assert!(entry.is_none());
    }
}

/// Links `surface`'s conversation directory to an archived database, and
/// returns the link, the archived file and a connection that keeps its WAL.
fn linked_database(home: &Path, archive: &Path, surface: &str) -> (PathBuf, PathBuf, Connection) {
    let (target, conn) = database(archive, surface, "linked");
    conn.pragma_update(None, "journal_mode", "WAL").unwrap();
    conn.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
        .unwrap();
    let link = home
        .join(".gemini")
        .join(surface)
        .join("conversations/linked.db");
    fs::create_dir_all(link.parent().unwrap()).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&target, &link).unwrap();
    #[cfg(windows)]
    std::os::windows::fs::symlink_file(&target, &link).unwrap();
    (link, target, conn)
}

fn open_in_wal_mode(path: &Path) -> Connection {
    let conn = Connection::open(path).unwrap();
    conn.pragma_update(None, "journal_mode", "WAL").unwrap();
    conn.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    conn
}

/// Creating a symlink on Windows needs Developer Mode or an elevated process.
#[test]
#[serial_test::serial]
fn antigravity_symlink_shows_an_uncheckpointed_wal_of_either_name() {
    use sessions::antigravity_cli::{
        conversation_db_states, scan_antigravity_db_file, ConversationDbState,
    };
    for writes_through_link in [false, true] {
        let home = tempfile::TempDir::new().unwrap();
        let _env = cache_env(home.path());
        let archive = tempfile::TempDir::new().unwrap();
        let (link, target, conn) = linked_database(home.path(), archive.path(), "antigravity");
        let clients = ["antigravity-extension"];
        // On Windows the first scan creates an empty WAL beside the link, so
        // only the second one finds nothing changed and caches its reading.
        for _ in 0..2 {
            assert_eq!(scan(home.path(), &clients)[0].tokens.input, 100);
        }
        drop(conn);

        let writer = open_in_wal_mode(if writes_through_link { &link } else { &target });
        let main_before = fs::read(&target).unwrap();
        insert(&writer, 0, "shared-response", 900);
        assert_eq!(fs::read(&target).unwrap(), main_before);
        // Only Windows keeps the sidecars beside the name that was opened. An
        // earlier scan can have left an empty one there.
        let beside_link = fs::metadata(sqlite_sidecars::sidecar(&link, "-wal"));
        assert_eq!(
            beside_link.is_ok_and(|wal| wal.len() > 0),
            cfg!(windows) && writes_through_link
        );
        let read = scan_antigravity_db_file(&link, "antigravity-extension");
        assert!(read.complete);
        assert_eq!(read.messages[0].tokens.input, 900);
        assert_eq!(scan(home.path(), &clients)[0].tokens.input, 900);
        let states = conversation_db_states(std::slice::from_ref(&link));
        assert_eq!(states, [ConversationDbState::Readable]);

        // Two writers that do not see each other leave no name that shows
        // everything, so the last complete reading stays.
        #[cfg(windows)]
        {
            let other = open_in_wal_mode(if writes_through_link { &target } else { &link });
            insert(&other, 1, "other-response", 50);
            assert!(!scan_antigravity_db_file(&link, "antigravity-extension").complete);
            let states = conversation_db_states(std::slice::from_ref(&link));
            assert_eq!(states, [ConversationDbState::Unreadable]);
            assert_eq!(scan(home.path(), &clients)[0].tokens.input, 100);
        }
    }
}

/// How Windows needs the name to be chosen, checked on every platform.
#[test]
#[serial_test::serial]
fn antigravity_symlink_is_opened_under_the_name_with_pending_sidecars() {
    use sqlite_sidecars::{name_with_pending_sidecars, sidecar};
    let home = tempfile::TempDir::new().unwrap();
    let archive = tempfile::TempDir::new().unwrap();
    let (link, target, conn) = linked_database(home.path(), archive.path(), "antigravity");
    drop(conn);
    let canonical = fs::canonicalize(&target).unwrap();
    let chosen = |path: &Path| {
        let name = name_with_pending_sidecars(path);
        (name.path, name.complete)
    };

    for suffix in ["-wal", "-journal"] {
        let (beside_link, beside_target) = (sidecar(&link, suffix), sidecar(&target, suffix));
        assert_eq!(chosen(&link), (link.clone(), true));
        fs::write(&beside_target, b"").unwrap();
        assert_eq!(chosen(&link), (link.clone(), true), "empty {suffix}");
        fs::write(&beside_target, b"pending").unwrap();
        assert_eq!(chosen(&link), (canonical.clone(), true), "target {suffix}");
        assert_eq!(chosen(&target), (target.clone(), true));
        fs::write(&beside_link, b"pending").unwrap();
        assert_eq!(chosen(&link), (link.clone(), false), "both {suffix}");
        fs::remove_file(&beside_target).unwrap();
        assert_eq!(chosen(&link), (link.clone(), true), "link {suffix}");
        fs::remove_file(&beside_link).unwrap();
    }

    // The chosen name leads to rows the main file does not hold yet.
    let conn = open_in_wal_mode(&target);
    let main_before = fs::read(&target).unwrap();
    insert(&conn, 0, "shared-response", 900);
    assert_eq!(fs::read(&target).unwrap(), main_before);
    let name = name_with_pending_sidecars(&link);
    assert_eq!(name.path, canonical);
    let read =
        sessions::antigravity_cli::scan_antigravity_db_file(&name.path, "antigravity-extension");
    assert_eq!(read.messages[0].tokens.input, 900);
    drop(conn);

    fs::remove_file(&target).unwrap();
    assert_eq!(chosen(&link), (link.clone(), false), "broken link");
}

#[cfg(unix)]
#[test]
#[serial_test::serial]
fn antigravity_db_cache_serves_symlinks_until_either_sidecar_changes() {
    for (surface, client) in [
        ("antigravity-cli", ClientId::AntigravityCli),
        ("antigravity", ClientId::AntigravityExtension),
    ] {
        let home = tempfile::TempDir::new().unwrap();
        let _env = cache_env(home.path());
        let archive = tempfile::TempDir::new().unwrap();
        let (link, target, conn) = linked_database(home.path(), archive.path(), surface);
        let clients = [client.as_str()];
        let input = || scan(home.path(), &clients)[0].tokens.input;
        let is_warm = || {
            let reparsed = std::cell::Cell::new(false);
            load_or_parse_antigravity_db_source(
                &link,
                client,
                &SourceMessageCache::load(),
                |path, client| {
                    reparsed.set(true);
                    sessions::antigravity_cli::scan_antigravity_db_file(path, client)
                },
            );
            !reparsed.get()
        };

        assert_eq!(input(), 100);
        assert!(is_warm(), "an idle symlinked database must be cached");

        // macOS and Linux write the WAL beside the target. Neither the link's
        // directory nor the main file shows that anything changed.
        let main_before = fs::read(&target).unwrap();
        insert(&conn, 0, "shared-response", 900);
        assert_eq!(fs::read(&target).unwrap(), main_before);
        assert!(!sqlite_sidecars::sidecar(&link, "-wal").exists());
        assert!(!is_warm());
        assert_eq!(input(), 900);
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
            .unwrap();
        assert_eq!(input(), 900);
        assert!(is_warm(), "a checkpointed database must be cached again");

        // Windows writes the sidecars beside the link.
        for suffix in ["-wal", "-journal"] {
            let sidecar = sqlite_sidecars::sidecar(&link, suffix);
            fs::write(&sidecar, b"pending").unwrap();
            assert!(!is_warm(), "link-adjacent {suffix}");
            fs::remove_file(sidecar).unwrap();
        }
        assert!(is_warm());
    }
}

#[cfg(unix)]
#[test]
#[serial_test::serial]
fn antigravity_db_cache_follows_a_repointed_or_broken_symlink() {
    let home = tempfile::TempDir::new().unwrap();
    let _env = cache_env(home.path());
    let archive = tempfile::TempDir::new().unwrap();
    let (link, target, conn) = linked_database(home.path(), archive.path(), "antigravity");
    let clients = ["antigravity-extension"];
    drop(conn);
    assert_eq!(scan(home.path(), &clients)[0].tokens.input, 100);

    // Same size and modification time, so only the content and the target's
    // own path can tell the two apart.
    let replacement = archive.path().join("replacement.db");
    fs::copy(&target, &replacement).unwrap();
    let conn = Connection::open(&replacement).unwrap();
    insert(&conn, 0, "shared-response", 101);
    drop(conn);
    fs::File::options()
        .write(true)
        .open(&replacement)
        .unwrap()
        .set_modified(fs::metadata(&target).unwrap().modified().unwrap())
        .unwrap();
    fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink(&replacement, &link).unwrap();
    assert_eq!(scan(home.path(), &clients)[0].tokens.input, 101);

    for broken in [true, false] {
        fs::remove_file(&link).unwrap();
        let missing = archive.path().join("missing.db");
        let destination = if broken { &missing } else { archive.path() };
        std::os::unix::fs::symlink(destination, &link).unwrap();
        assert!(!sqlite_sidecars::main_file_is_current(&link));
        assert!(message_cache::SourceFingerprint::check_sqlite_path(&link, None).is_none());
        assert!(scan(home.path(), &clients).is_empty());
    }
}

#[cfg(unix)]
#[test]
#[serial_test::serial]
fn antigravity_db_cache_symlink_appearing_during_parse_prevents_publication() {
    let home = tempfile::TempDir::new().unwrap();
    let _env = cache_env(home.path());
    let (path, conn) = database(home.path(), "antigravity", "moved");
    drop(conn);
    let target = home.path().join("target.db");
    let before = message_cache::SourceFingerprint::from_sqlite_path(&path).unwrap();
    let (messages, entry) = load_or_parse_antigravity_db_source(
        &path,
        ClientId::AntigravityExtension,
        &SourceMessageCache::default(),
        |path, client| {
            let snapshot = sessions::antigravity_cli::scan_antigravity_db_file(path, client);
            fs::rename(path, &target).unwrap();
            std::os::unix::fs::symlink(&target, path).unwrap();
            snapshot
        },
    );
    assert_eq!(messages[0].tokens.input, 100);
    assert_ne!(
        message_cache::SourceFingerprint::from_sqlite_path(&path).unwrap(),
        before
    );
    assert!(entry.is_none());
}

#[test]
#[serial_test::serial]
fn antigravity_db_cache_complete_unstable_reads_return_fresh_messages() {
    for wal in [false, true] {
        let home = tempfile::TempDir::new().unwrap();
        let _env = cache_env(home.path());
        let (path, conn) = database(home.path(), "antigravity", "unstable");
        let checkpoint = || {
            if wal {
                conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
                    .unwrap();
            }
        };
        if wal {
            conn.pragma_update(None, "journal_mode", "WAL").unwrap();
            conn.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
        }
        checkpoint();
        assert_eq!(
            scan(home.path(), &["antigravity-extension"])[0]
                .tokens
                .input,
            100
        );
        let identity = CacheIdentity::for_client(ClientId::AntigravityExtension);
        let cached = SourceMessageCache::load().get(identity, &path).unwrap();
        insert(&conn, 0, "shared-response", 400);
        checkpoint();
        assert!(sqlite_sidecars::main_file_is_current(&path));
        let before = message_cache::SourceFingerprint::from_sqlite_path(&path).unwrap();
        let (messages, entry) = load_or_parse_antigravity_db_source(
            &path,
            ClientId::AntigravityExtension,
            &SourceMessageCache::load(),
            |path, client| {
                let snapshot = sessions::antigravity_cli::scan_antigravity_db_file(path, client);
                assert!(snapshot.complete);
                assert_eq!(snapshot.messages[0].tokens.input, 400);
                insert(&conn, 0, "shared-response", 600);
                checkpoint();
                snapshot
            },
        );
        assert!(sqlite_sidecars::main_file_is_current(&path));
        assert_ne!(
            message_cache::SourceFingerprint::from_sqlite_path(&path).unwrap(),
            before
        );
        assert_eq!(
            messages[0].tokens.input, 400,
            "return the complete SQL snapshot"
        );
        assert!(
            entry.is_none(),
            "do not cache a snapshot under an unstable fingerprint"
        );
        let retained = SourceMessageCache::load().get(identity, &path).unwrap();
        assert_eq!(retained.fingerprint, cached.fingerprint);
        assert_eq!(retained.messages, cached.messages);
        assert_eq!(
            scan(home.path(), &["antigravity-extension"])[0]
                .tokens
                .input,
            600
        );
    }
}

#[test]
fn antigravity_db_cache_metadata_failures_and_nonfiles_fail_closed() {
    use std::io::{Error, ErrorKind};
    for kind in [
        ErrorKind::PermissionDenied,
        ErrorKind::Interrupted,
        ErrorKind::Other,
    ] {
        assert!(sqlite_sidecars::existing::<()>(Err(Error::from(kind))).is_err());
    }
    let missing = sqlite_sidecars::existing::<()>(Err(Error::from(ErrorKind::NotFound)));
    assert!(missing.unwrap().is_none());
    let directory = tempfile::TempDir::new().unwrap();
    let path = directory.path().join("conversation.db");
    fs::write(&path, b"database").unwrap();
    for suffix in ["-wal", "-journal"] {
        let sidecar = sqlite_sidecars::sidecar(&path, suffix);
        fs::create_dir(&sidecar).unwrap();
        assert!(!sqlite_sidecars::main_file_is_current(&path), "{suffix}");
        fs::remove_dir(sidecar).unwrap();
    }
    assert!(sqlite_sidecars::main_file_is_current(&path));
}

#[test]
#[serial_test::serial]
fn antigravity_db_cache_tells_a_finished_persistent_journal_from_a_pending_one() {
    let home = tempfile::TempDir::new().unwrap();
    let _env = cache_env(home.path());
    let (path, conn) = database(home.path(), "antigravity", "persistent");
    conn.pragma_update(None, "journal_mode", "PERSIST").unwrap();
    insert(&conn, 1, "second-response", 200);
    let journal = sqlite_sidecars::sidecar(&path, "-journal");
    assert!(fs::metadata(&journal).unwrap().len() > 0);
    assert!(sqlite_sidecars::main_file_is_current(&path));

    let clients = ["antigravity-extension"];
    assert_eq!(scan(home.path(), &clients).len(), 2);
    let identity = CacheIdentity::for_client(ClientId::AntigravityExtension);
    assert!(SourceMessageCache::load().get(identity, &path).is_some());

    // Spilling the page cache syncs the journal and writes the database early.
    conn.pragma_update(None, "cache_size", 1).unwrap();
    conn.execute_batch("BEGIN").unwrap();
    for idx in 2..200 {
        insert(&conn, idx, &format!("uncommitted-{idx}"), 1);
    }
    conn.cache_flush().unwrap();
    assert!(!sqlite_sidecars::main_file_is_current(&path));
    conn.execute_batch("ROLLBACK").unwrap();
    assert!(sqlite_sidecars::main_file_is_current(&path));
}

#[test]
#[serial_test::serial]
fn antigravity_pending_timestamp_does_not_survive_in_the_warm_cache() {
    use sessions::antigravity_cli::scan_antigravity_db_file_at;

    const ANCHOR_SECS: u64 = 1_781_502_653;
    const TURN_SECS: u64 = ANCHOR_SECS + 2 * 24 * 3_600;
    const TURN_MS: i64 = TURN_SECS as i64 * 1_000;
    const ELIGIBLE_MS: i64 = TURN_MS - 3_600_000;

    for (surface, client) in [
        ("antigravity-cli", ClientId::AntigravityCli),
        ("antigravity", ClientId::AntigravityExtension),
    ] {
        let home = tempfile::TempDir::new().unwrap();
        let _env = cache_env(home.path());
        let (path, conn) = database(home.path(), surface, "pending timestamp");
        let trajectory = blob(2, &number(1, ANCHOR_SECS));
        conn.execute("UPDATE trajectory_metadata_blob SET data=?1", [trajectory])
            .unwrap();
        let inferred = blob(10, &number(1, TURN_SECS));
        let usage = number(2, 100);
        let chat = [
            blob(4, &usage),
            blob(9, &inferred),
            blob(19, b"gemini-3-flash-a"),
        ]
        .concat();
        conn.execute("UPDATE gen_metadata SET data=?1", [blob(1, &chat)])
            .unwrap();
        drop(conn);

        let mut cache = SourceMessageCache::load();
        let (early, entry) =
            load_or_parse_antigravity_db_source(&path, client, &cache, |path, client| {
                scan_antigravity_db_file_at(path, client, ELIGIBLE_MS - 1)
            });
        assert_eq!(early[0].timestamp, ANCHOR_SECS as i64 * 1_000);
        assert_eq!(early[0].tokens.input, 100);
        // Simulate the next process, loading any shard the early scan published.
        if let Some(entry) = entry {
            cache.insert(entry);
        }
        cache.save_if_dirty();

        let mut cache = SourceMessageCache::load();
        let (late, entry) =
            load_or_parse_antigravity_db_source(&path, client, &cache, |path, client| {
                scan_antigravity_db_file_at(path, client, ELIGIBLE_MS)
            });
        assert_eq!(late[0].timestamp, TURN_MS);
        assert_ne!(early[0].date, late[0].date);
        assert_eq!(early[0].tokens, late[0].tokens);
        cache.insert(entry.expect("settled timestamp can be cached"));
        cache.save_if_dirty();

        let (warm, _) = load_or_parse_antigravity_db_source(
            &path,
            client,
            &SourceMessageCache::load(),
            |_, _| panic!("settled timestamp must reuse the cache"),
        );
        assert_eq!(warm, late);
    }
}

#[test]
#[serial_test::serial]
fn antigravity_null_trajectory_metadata_keeps_warm_usage_current() {
    for (surface, client) in [
        ("antigravity-cli", "antigravity-cli"),
        ("antigravity", "antigravity-extension"),
    ] {
        let home = tempfile::TempDir::new().unwrap();
        let _env = cache_env(home.path());
        let (path, conn) = database(home.path(), surface, "nullable metadata");
        let clients = [client];
        let total =
            |rows: Vec<UnifiedMessage>| rows.iter().map(|row| row.tokens.input).sum::<i64>();

        assert_eq!(total(scan(home.path(), &clients)), 100);
        insert(&conn, 1, "new-response", 200);
        conn.execute("UPDATE trajectory_metadata_blob SET data = NULL", [])
            .unwrap();
        {
            let _cold = cache_env(&home.path().join("cold"));
            assert_eq!(total(scan(home.path(), &clients)), 300);
        }
        assert_eq!(total(scan(home.path(), &clients)), 300);
        let identity = CacheIdentity::for_client(ClientId::from_str(client).unwrap());
        let cached = SourceMessageCache::load().get(identity, &path).unwrap();
        assert_eq!(total(cached.messages), 300);

        insert(&conn, 2, "later-response", 400);
        conn.execute(
            "UPDATE trajectory_metadata_blob SET data = 'invalid blob type'",
            [],
        )
        .unwrap();
        assert_eq!(total(scan(home.path(), &clients)), 300);
    }
}

#[test]
#[serial_test::serial]
fn antigravity_local_graph_reuses_source_cache() {
    let home = tempfile::TempDir::new().unwrap();
    let _env = cache_env(home.path());
    let mut recovery_env = paths::test_env::EnvGuard::capture(&["TOKSCALE_RECOVERY_DISABLE"]);
    recovery_env.remove("TOKSCALE_RECOVERY_DISABLE");
    let (path, conn) = database(home.path(), "antigravity", "graph-cached");
    drop(conn);
    let home_str = home.path().to_string_lossy().into_owned();
    let rt = tokio::runtime::Runtime::new().unwrap();
    let run = |req| {
        rt.block_on(generate_graph_with_loaded_pricing(
            ReportOptions {
                home_dir: Some(home_str.clone()),
                clients: Some(vec!["antigravity-extension".into()]),
                use_env_roots: false,
                ..Default::default()
            },
            None,
            req,
            None,
            FactorySubscriptionScope::LocalSidecar,
        ))
        .unwrap()
    };
    let tokens = |req| run(req).summary.total_tokens;

    assert_eq!(tokens(GraphPricingRequirement::Lenient), 120);
    let mut cache = SourceMessageCache::load();
    let mut entry = cache
        .take(
            CacheIdentity::for_client(ClientId::AntigravityExtension),
            &path,
        )
        .expect("local graph must populate Antigravity cache");
    entry.messages[0].tokens.input = 777;
    cache.insert(entry);
    cache.save_if_dirty();

    assert_eq!(tokens(GraphPricingRequirement::Lenient), 797);
    let marker = format!(
        r#"{{"version":1,"home":{}}}"#,
        serde_json::to_string(&home_str).unwrap()
    );
    fs::write(recovery::path(), marker).unwrap();
    assert_eq!(tokens(GraphPricingRequirement::Lenient), 797);

    let verified = run(GraphPricingRequirement::LenientSourceOnly);
    assert_eq!(verified.summary.total_tokens, 120);
    assert!(verified.source_reads["antigravity-extension"].complete());
}

fn export_directory(home: &Path) -> PathBuf {
    let directory = PathBuf::from(
        ClientId::Antigravity
            .data()
            .resolve_path_with_env_strategy(home.to_str().unwrap(), false),
    );
    fs::create_dir_all(&directory).unwrap();
    directory
}

/// One attempt as both sources describe it: the RPC export's JSON row and the
/// `ModelUsageStats` protobuf.
struct Attempt {
    response: Option<&'static str>,
    input: u64,
    reasoning: u64,
    output: u64,
}

impl Attempt {
    fn proto(&self) -> Vec<u8> {
        [
            number(2, self.input),
            number(3, self.reasoning + self.output),
            number(9, self.reasoning),
            number(10, self.output),
            self.response
                .map(|id| blob(11, id.as_bytes()))
                .unwrap_or_default(),
        ]
        .concat()
    }

    fn exported(&self, session: &str) -> String {
        serde_json::json!({
            "type": "usage", "sessionId": session, "modelId": "gemini-3-flash-a",
            "timestamp": 1_781_502_653_000_i64, "input": self.input, "output": self.output,
            "cacheRead": 0, "cacheWrite": 0, "reasoning": self.reasoning,
            "responseId": self.response, "v": 2,
        })
        .to_string()
    }
}

/// A generation as Antigravity stores it: `#4` sums the attempts under the last
/// response ID and `#17` lists them.
fn retried_generation(attempts: &[Attempt]) -> Vec<u8> {
    let sum = |bucket: fn(&Attempt) -> u64| attempts.iter().map(bucket).sum();
    let total = Attempt {
        response: attempts.last().unwrap().response,
        input: sum(|attempt| attempt.input),
        reasoning: sum(|attempt| attempt.reasoning),
        output: sum(|attempt| attempt.output),
    };
    let failed_without_usage = blob(17, &blob(3, b"unavailable"));
    let listed: Vec<u8> = attempts
        .iter()
        .flat_map(|attempt| blob(17, &blob(2, &attempt.proto())))
        .collect();
    let chat = [
        blob(4, &total.proto()),
        blob(19, b"gemini-3-flash-a"),
        blob(9, &blob(4, &number(1, 1_781_502_653))),
        blob(11, &number(1, 1)),
        blob(12, &number(1, 2)),
        failed_without_usage,
        listed,
    ]
    .concat();
    blob(1, &chat)
}

#[test]
#[serial_test::serial]
fn antigravity_retries_match_the_rpc_export_and_count_once_beside_it() {
    let home = tempfile::TempDir::new().unwrap();
    let _env = cache_env(home.path());
    let attempt = |response, input| Attempt {
        response,
        input,
        reasoning: 7,
        output: 5,
    };
    // The last generation failed twice without getting a response ID.
    let generations = [
        vec![attempt(Some("first"), 40), attempt(Some("second"), 60)],
        vec![
            attempt(None, 30),
            attempt(None, 30),
            attempt(Some("third"), 50),
        ],
    ];
    let (path, conn) = database(home.path(), "antigravity", "retried");
    for (idx, attempts) in generations.iter().enumerate() {
        conn.execute(
            "INSERT OR REPLACE INTO gen_metadata VALUES (?1, ?2)",
            params![idx as i64, retried_generation(attempts)],
        )
        .unwrap();
    }
    drop(conn);

    let clients = ["antigravity", "antigravity-extension"];
    let rows = |messages: &[UnifiedMessage]| {
        let mut rows: Vec<_> = messages
            .iter()
            .map(|row| {
                (
                    row.dedup_key.clone(),
                    row.timestamp,
                    row.model_id.clone(),
                    [row.tokens.input, row.tokens.output, row.tokens.reasoning],
                )
            })
            .collect();
        rows.sort();
        rows
    };
    let from_database = scan(home.path(), &clients);
    assert_eq!(from_database.len(), 5);
    // One latency per generation, on the attempt that answered.
    let timed: Vec<_> = from_database
        .iter()
        .filter(|row| row.duration_ms.is_some())
        .map(|row| row.dedup_key.as_deref())
        .collect();
    assert_eq!(timed, [Some("second"), Some("third")]);

    let export = generations
        .iter()
        .flatten()
        .map(|attempt| attempt.exported("retried"))
        .collect::<Vec<_>>()
        .join("\n");
    let sessions = export_directory(home.path());
    fs::write(sessions.join("retried.jsonl"), &export).unwrap();

    let merged = scan(home.path(), &clients);
    assert_eq!(rows(&merged), rows(&from_database));
    assert!(merged
        .iter()
        .all(|row| row.client == "antigravity-extension"));

    // The export keeps counting, with the same rows, once the database is gone.
    fs::remove_file(path).unwrap();
    let exported = scan(home.path(), &clients);
    assert_eq!(rows(&exported), rows(&from_database));
    assert!(exported.iter().all(|row| row.client == "antigravity"));
}

#[test]
#[serial_test::serial]
fn antigravity_database_outranks_a_stale_export() {
    let home = tempfile::TempDir::new().unwrap();
    let _env = cache_env(home.path());
    let (_, conn) = database(home.path(), "antigravity", "stale");
    drop(conn);
    let stale = Attempt {
        response: Some("shared-response"),
        input: 1,
        reasoning: 0,
        output: 0,
    };
    let only_exported = Attempt {
        response: Some("pruned-from-database"),
        input: 9,
        reasoning: 0,
        output: 0,
    };
    let sessions = export_directory(home.path());
    fs::write(
        sessions.join("stale.jsonl"),
        format!(
            "{}\n{}\n",
            stale.exported("stale"),
            only_exported.exported("stale")
        ),
    )
    .unwrap();
    let mut inputs: Vec<_> = scan(home.path(), &["antigravity", "antigravity-extension"])
        .iter()
        .map(|row| row.tokens.input)
        .collect();
    inputs.sort();
    assert_eq!(inputs, [9, 100]);
}

#[test]
fn antigravity_unidentified_exports_are_dropped_only_for_the_same_attempt() {
    const FLASH: &str = "gemini-3-flash-preview";
    let row = |model: &str, timestamp: i64, key: Option<&str>| {
        UnifiedMessage::new_with_dedup(
            "antigravity",
            model,
            "google",
            "session",
            timestamp,
            TokenBreakdown {
                input: 30,
                ..Default::default()
            },
            0.0,
            key.map(str::to_string),
        )
    };
    let plain = |timestamp| row(FLASH, timestamp, None);
    let replica = || row(FLASH, 1, Some("orca:gen:session:0:digest"));
    // Database rows, dated exports, undated exports, and what is left of each.
    let cases = [
        (
            "same attempt",
            vec![plain(1)],
            vec![plain(1)],
            vec![],
            (0, 0),
        ),
        (
            "two equal attempts",
            vec![plain(1), plain(1)],
            vec![plain(1), plain(1)],
            vec![],
            (0, 0),
        ),
        (
            "two replicas of one attempt",
            vec![replica(), replica()],
            vec![plain(1), plain(1)],
            vec![],
            (1, 0),
        ),
        (
            "another model",
            vec![plain(1)],
            vec![row("claude-opus-4-6", 1, None)],
            vec![],
            (1, 0),
        ),
        (
            "a model only the database could name",
            vec![plain(1)],
            vec![row("MODEL_PLACEHOLDER_M1132", 1, None)],
            vec![],
            (0, 0),
        ),
        (
            "another generation",
            vec![plain(1)],
            vec![plain(2)],
            vec![],
            (1, 0),
        ),
        (
            "no time of its own",
            vec![plain(1)],
            vec![],
            vec![plain(9)],
            (0, 0),
        ),
        (
            "the dated row first",
            vec![plain(1)],
            vec![plain(1)],
            vec![plain(9)],
            (0, 1),
        ),
    ];
    for (name, database, mut dated, mut undated, left) in cases {
        drop_unidentified_database_copies(&database, &mut dated, &mut undated);
        assert_eq!((dated.len(), undated.len()), left, "{name}");
    }
}

#[test]
fn antigravity_unidentified_exports_are_matched_in_any_order() {
    const UNKNOWN: &str = "unknown";
    const FLASH: &str = "gemini-3-flash-preview";
    const CLAUDE: &str = "claude-opus-4-6";
    let rows = |rows: &[(&str, i64)]| -> Vec<UnifiedMessage> {
        rows.iter()
            .map(|&(model, timestamp)| {
                let tokens = TokenBreakdown {
                    input: 30,
                    ..Default::default()
                };
                UnifiedMessage::new_with_dedup(
                    "antigravity",
                    model,
                    "google",
                    "session",
                    timestamp,
                    tokens,
                    0.0,
                    None,
                )
            })
            .collect()
    };
    // Database rows, dated exports, undated exports, and the models left.
    type Rows<'a> = &'a [(&'a str, i64)];
    let cases: [(&str, Rows, Rows, Rows, &[&str]); 10] = [
        (
            "an unnamed copy matches the same one of two equal dated exports",
            &[(UNKNOWN, 1)],
            &[(FLASH, 1), (CLAUDE, 1)],
            &[],
            &[FLASH],
        ),
        (
            "an unnamed copy matches the same one of two equal undated exports",
            &[(UNKNOWN, 1)],
            &[],
            &[(FLASH, 9), (CLAUDE, 9)],
            &[FLASH],
        ),
        (
            "an unnamed copy matches the same one of two undated exports",
            &[(UNKNOWN, 1)],
            &[],
            &[(FLASH, 8), (CLAUDE, 9)],
            &[CLAUDE],
        ),
        (
            "an unnamed undated export leaves the named copy",
            &[(FLASH, 1), (CLAUDE, 1)],
            &[],
            &[(UNKNOWN, 9), (FLASH, 9)],
            &[],
        ),
        (
            "an unnamed dated export leaves the named copy",
            &[(FLASH, 1), (CLAUDE, 1)],
            &[(UNKNOWN, 1), (FLASH, 1)],
            &[],
            &[],
        ),
        (
            "an unnamed dated export leaves the copy an undated one names",
            &[(FLASH, 1), (CLAUDE, 1)],
            &[(UNKNOWN, 1)],
            &[(FLASH, 9)],
            &[],
        ),
        (
            "an undated export leaves the copy a dated one names",
            &[(FLASH, 1), (FLASH, 2)],
            &[(UNKNOWN, 2)],
            &[(FLASH, 9)],
            &[],
        ),
        (
            "an exact model goes before an unnamed one",
            &[(FLASH, 1)],
            &[(UNKNOWN, 1), (FLASH, 1)],
            &[],
            &[UNKNOWN],
        ),
        (
            "an exact time goes before an exact model",
            &[(FLASH, 1)],
            &[(UNKNOWN, 1)],
            &[(FLASH, 9)],
            &[FLASH],
        ),
        (
            "different models stay",
            &[(FLASH, 1), (FLASH, 1)],
            &[(CLAUDE, 1), (UNKNOWN, 1)],
            &[(CLAUDE, 9)],
            &[CLAUDE, CLAUDE],
        ),
    ];
    let mut failures = Vec::new();
    for (name, database, dated, undated, left) in cases {
        for reversed in 0..8 {
            let order = |given: Rows, bit: u32| {
                let mut ordered = rows(given);
                if reversed & bit != 0 {
                    ordered.reverse();
                }
                ordered
            };
            let (mut dated, mut undated) = (order(dated, 1), order(undated, 2));
            drop_unidentified_database_copies(&order(database, 4), &mut dated, &mut undated);
            let mut models: Vec<&str> = dated
                .iter()
                .chain(&undated)
                .map(|row| row.model_id.as_ref())
                .collect();
            models.sort_unstable();
            if models != left {
                failures.push(format!("{name}, order {reversed}: {models:?}"));
            }
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}
