//! macOS Insiders hub discovery. File-derived sessions must match a running
//! Insiders binary and its own loopback listener before a probe is sent.

use super::*;
use std::collections::HashSet;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

const MAX_RECORD_BYTES: u64 = 16 * 1024;
const DATA_DIR: &str = "antigravity-insiders";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Hub {
    pid: u32,
    // HTTPS hubs are skipped. The TLS client accepts any certificate and
    // cannot check which process owns its socket before sending the token.
    http_port: u16,
    csrf_token: String,
}

fn read_hub(path: &Path, uid: u32) -> Option<(SystemTime, Hub)> {
    // Check the *opened* file, never a pathname checked before open.
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file()
        || meta.uid() != uid
        || meta.mode() & 0o077 != 0
        || meta.len() > MAX_RECORD_BYTES
    {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_RECORD_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_RECORD_BYTES {
        return None;
    }
    let hub: Hub = serde_json::from_slice(&bytes).ok()?;
    if hub.pid == 0
        || hub.pid > i32::MAX as u32
        || hub.http_port == 0
        || !valid_csrf_token(&hub.csrf_token)
    {
        return None;
    }
    Some((meta.modified().ok()?, hub))
}

fn records(dir: &Path, uid: u32, trusted_process: impl Fn(u32) -> bool) -> Vec<Hub> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    // Keep only the newest private record per live server, even when
    // a daemon directory has accumulated stale files.
    let mut hubs = HashMap::<u32, (SystemTime, Hub)>::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !name.starts_with("hub_")
            || !name.ends_with(".json")
            || !entry.file_type().is_ok_and(|ty| ty.is_file())
        {
            continue;
        }
        let Some((modified, hub)) = read_hub(&entry.path(), uid) else {
            continue;
        };
        if hubs
            .get(&hub.pid)
            .is_some_and(|(time, _)| *time >= modified)
            || !trusted_process(hub.pid)
        {
            continue;
        }
        hubs.insert(hub.pid, (modified, hub));
    }
    hubs.into_values().map(|(_, hub)| hub).collect()
}

fn is_hub_binary(path: &str) -> bool {
    let Some((bundle, executable)) = path
        .strip_prefix("/Applications/")
        .and_then(|path| path.split_once(".app/Contents/"))
    else {
        return false;
    };
    is_antigravity_process(path)
        && matches!(
            bundle,
            "Antigravity Insiders" | "Antigravity - Insiders" | "Antigravity IDE Insiders"
        )
        && matches!(
            executable.rsplit('/').next(),
            Some(
                "language_server"
                    | "language_server_macos"
                    | "language_server_macos_arm"
                    | "language_server_macos_arm64"
                    | "language_server_macos_x64"
            )
        )
}

#[cfg(target_os = "macos")]
fn trusted_process(pid: u32) -> bool {
    // A live PID or matching argv alone is not evidence of the binary.
    let mut path = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: proc_pidpath writes at most the supplied buffer size.
    let n = unsafe { libc::proc_pidpath(pid as i32, path.as_mut_ptr().cast(), path.len() as u32) };
    n > 0
        && std::ffi::CStr::from_bytes_until_nul(&path)
            .ok()
            .and_then(|s| s.to_str().ok())
            .is_some_and(is_hub_binary)
}

// Only LISTEN sockets reported for this user and the exact address used
// by the RPC client. Never infer ownership from an outbound connection.
fn owned_listeners(output: &str, uid: u32) -> HashSet<(u32, u16)> {
    let mut listeners = HashSet::new();
    let mut pid: Option<u32> = None;
    let mut same_user = false;
    for field in output.lines() {
        if let Some(value) = field.strip_prefix('p') {
            pid = value.parse().ok();
            same_user = false;
        } else if let Some(value) = field.strip_prefix('u') {
            same_user = value.parse().ok() == Some(uid);
        } else if let (true, Some(pid), Some(port)) =
            (same_user, pid, field.strip_prefix("n127.0.0.1:"))
        {
            if let Ok(port) = port.parse::<u16>() {
                listeners.insert((pid, port));
            }
        }
    }
    listeners
}

// A hub advertises one HTTP port, so there is no second listener to try.
fn connect(
    hub: Hub,
    listeners: &HashSet<(u32, u16)>,
    heartbeat: impl FnOnce(&AntigravityConnection) -> bool,
    identity: impl Fn(&AntigravityConnection, &str) -> Option<String>,
) -> Option<AntigravityConnection> {
    let (pid, port) = (hub.pid, hub.http_port);
    if !listeners.contains(&(pid, port)) {
        return None;
    }
    let connection = AntigravityConnection {
        pid,
        port,
        verify_peer: true,
        csrf_token: hub.csrf_token,
        fingerprint: format!("pid:{pid}:port:{port}"),
        data_dir: home_dir()
            .ok()
            .map(|home| home.join(".gemini").join(DATA_DIR)),
    };
    (heartbeat(&connection) && probe_endpoint_identity(|method| identity(&connection, method)))
        .then_some(connection)
}

#[cfg(target_os = "macos")]
fn heartbeat(connection: &AntigravityConnection, deadline: Option<&SyncDeadline>) -> bool {
    let Ok(timeout) = rpc_timeout_for_deadline(deadline) else {
        return false;
    };
    let body = serde_json::json!({ "uuid": "00000000-0000-0000-0000-000000000000" });
    rpc_request_plain_http(
        connection,
        "Heartbeat",
        &body,
        timeout,
        MAX_IDENTITY_PROBE_BYTES,
    )
    .is_ok_and(|response| heartbeat_value_looks_well_formed(&response))
}

// Each probe opens its own socket, so each one checks the owner before the
// token is written. The marker may sit in a truncated prefix of a large reply.
fn identity_probe(
    connection: &AntigravityConnection,
    method: &str,
    deadline: Option<&SyncDeadline>,
) -> Option<String> {
    let expires_at = Instant::now() + rpc_timeout_for_deadline(deadline).ok()?;
    let mut stream = connect_desktop_rpc(connection, expires_at).ok()?;
    let expires_at = expires_at.min(Instant::now() + Duration::from_secs(2));
    stream
        .set_write_timeout(Some(desktop_rpc_time_remaining(expires_at).ok()?))
        .ok()?;
    stream
        .write_all(plain_rpc_request(connection, method, "{}", false).as_bytes())
        .ok()?;
    read_plain_probe_response(
        &mut DeadlineTcpReader::new(&mut BufReader::new(stream), expires_at),
        false,
    )
}

#[cfg(target_os = "macos")]
pub(super) fn discover(
    connections: &mut Vec<AntigravityConnection>,
    deadline: Option<&SyncDeadline>,
) {
    let Ok(home) = home_dir() else { return };
    // SAFETY: geteuid has no preconditions.
    let uid = unsafe { libc::geteuid() };
    let hubs = records(
        &home.join(".gemini").join(DATA_DIR).join("daemon"),
        uid,
        |pid| !connections.iter().any(|c| c.pid == pid) && trusted_process(pid),
    );
    if hubs.is_empty() {
        return;
    }
    // One PID-filtered query, not a subprocess per record. The usual
    // find_listening_ports fallback includes non-listeners, so fail closed.
    let pids = hubs
        .iter()
        .map(|h| h.pid.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let args = ["-Pan", "-p", &pids, "-i4TCP", "-sTCP:LISTEN", "-Fpun"];
    let Ok(output) = run_command_output("/usr/sbin/lsof", &args, deadline) else {
        return;
    };
    if !output.status.success() {
        return;
    }
    let listeners = owned_listeners(&String::from_utf8_lossy(&output.stdout), uid);
    for hub in hubs {
        // A PID may have been recycled while collecting the listener list.
        if !trusted_process(hub.pid) {
            continue;
        }
        if let Some(connection) = connect(
            hub,
            &listeners,
            |connection| heartbeat(connection, deadline),
            |connection, method| identity_probe(connection, method, deadline),
        ) {
            connections.push(connection);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    const HUB: &str = r#"{"pid":42,"httpPort":453,"httpsPort":452,"csrfToken":"0123456789abcdef0123456789abcdef"}"#;
    const LISTENERS: &str = "p42\nu501\nf8\nn127.0.0.1:452\nf9\nn127.0.0.1:453\n";

    #[test]
    fn reads_only_private_bounded_records_for_live_servers() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hub_453.json");
        fs::write(&path, HUB).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let uid = path.metadata().unwrap().uid();
        let stale = dir.path().join("hub_400.json");
        fs::write(&stale, HUB.replace("453", "400")).unwrap();
        fs::set_permissions(&stale, fs::Permissions::from_mode(0o600)).unwrap();
        fs::File::options()
            .write(true)
            .open(&stale)
            .unwrap()
            .set_modified(UNIX_EPOCH)
            .unwrap();
        let hubs = records(dir.path(), uid, |pid| pid == 42);
        assert_eq!(hubs.len(), 1);
        assert_eq!(hubs[0].http_port, 453);
        assert!(records(dir.path(), uid, |_| false).is_empty());
        assert!(read_hub(&path, uid.wrapping_add(1)).is_none());
        let link = dir.path().join("hub_link.json");
        symlink(&path, &link).unwrap();
        assert!(read_hub(&link, uid).is_none());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        assert!(read_hub(&path, uid).is_none());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        fs::write(&path, HUB.replace("42", "0")).unwrap();
        assert!(read_hub(&path, uid).is_none());
        // An HTTPS-only record offers no connection whose owner can be checked.
        for http in ["", r#""httpPort":null,"#, r#""httpPort":0,"#] {
            fs::write(&path, HUB.replace(r#""httpPort":453,"#, http)).unwrap();
            assert!(read_hub(&path, uid).is_none(), "{http}");
        }
        fs::write(&path, HUB.replace("0123456789abcdef", "bad")).unwrap();
        assert!(read_hub(&path, uid).is_none());
        fs::write(
            &path,
            format!("{HUB}{}", " ".repeat(MAX_RECORD_BYTES as usize)),
        )
        .unwrap();
        assert!(read_hub(&path, uid).is_none());
    }

    #[test]
    fn no_credentials_for_an_unverified_listener() {
        for name in [
            "language_server",
            "language_server_macos",
            "language_server_macos_arm",
            "language_server_macos_arm64",
            "language_server_macos_x64",
        ] {
            assert!(is_hub_binary(&format!("/Applications/Antigravity Insiders.app/Contents/Resources/app/extensions/antigravity/bin/{name}")));
        }
        assert!(!is_hub_binary(
            "/tmp/Antigravity Insiders.app/Contents/MacOS/language_server"
        ));
        assert!(!is_hub_binary(
            "/Applications/Antigravity Insiders.app/Contents/MacOS/editor"
        ));
        let listeners = owned_listeners(
            "p42\nu502\nn127.0.0.1:453\np43\nu501\nn127.0.0.1:453\np42\nu501\nn127.0.0.1:454\nn*:452\nn127.0.0.1:450->127.0.0.1:453\n", 501,
        );
        assert!(connect(
            serde_json::from_str(HUB).unwrap(),
            &listeners,
            |_| panic!("heartbeat sent to unverified listener"),
            |_, _| panic!("identity request sent to unverified listener"),
        )
        .is_none());
    }

    #[test]
    fn requires_an_identity_marker_and_keeps_peer_checks() {
        let listeners = owned_listeners(LISTENERS, 501);
        for (response, valid) in [
            (r#"{"ok":true}"#, false),
            (
                r#"{"trajectorySummaries":{"fixture":{"cascadeId":"fixture"}}}"#,
                true,
            ),
        ] {
            let found = connect(
                serde_json::from_str(HUB).unwrap(),
                &listeners,
                |connection| connection.verify_peer && connection.port == 453,
                |connection, _| {
                    assert!(connection.verify_peer);
                    assert_eq!(connection.port, 453);
                    Some(response.to_string())
                },
            );
            assert_eq!(
                found.map(|c| (c.pid, c.port, c.verify_peer)),
                valid.then_some((42, 453, true))
            );
        }
    }

    #[test]
    fn identity_probe_checks_the_socket_owner_and_caps_the_response() {
        let own_pid = std::process::id().to_string();
        let (program, args) = peer_ownership_query(&own_pid);
        if run_command_output(program, &args, None).is_err_and(|error| is_command_not_found(&error))
        {
            return;
        }
        for (pid, owned) in [(i32::MAX as u32, false), (std::process::id(), true)] {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(10)))
                    .unwrap();
                let mut request = Vec::new();
                let mut chunk = [0; 1024];
                while !request.ends_with(b"\r\n\r\n{}") {
                    match stream.read(&mut chunk).unwrap() {
                        0 => break,
                        n => request.extend_from_slice(&chunk[..n]),
                    }
                }
                if !request.is_empty() {
                    let body = "a".repeat(MAX_IDENTITY_PROBE_BYTES + 1);
                    let length = body.len();
                    let _ = write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Length: {length}\r\n\r\n{body}"
                    );
                }
                String::from_utf8(request).unwrap()
            });
            let connection = AntigravityConnection {
                pid,
                port,
                verify_peer: true,
                csrf_token: "fixture-token".into(),
                fingerprint: "fixture".into(),
                data_dir: None,
            };
            let response = identity_probe(&connection, "GetAllCascadeTrajectories", None);
            let request = server.join().unwrap();
            assert_eq!(
                response.map(|body| body.len()),
                owned.then_some(MAX_IDENTITY_PROBE_BYTES)
            );
            assert_eq!(request.contains("fixture-token"), owned);
            assert_eq!(request.is_empty(), !owned);
        }
    }
}
