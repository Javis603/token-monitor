use std::{
    process::{Command, Stdio},
    time::Duration,
};
const MAX_CAPTURED_SUBPROCESS_BYTES: usize = 16 * 1024 * 1024;

pub(crate) async fn drain_subprocess_pipe(
    mut pipe: impl tokio::io::AsyncRead + Unpin,
) -> std::io::Result<Vec<u8>> {
    use tokio::io::AsyncReadExt;

    let mut output = Vec::new();
    let mut chunk = [0_u8; 8192];
    loop {
        let read = pipe.read(&mut chunk).await?;
        if read == 0 {
            return Ok(output);
        }
        if output.len().saturating_add(read) > MAX_CAPTURED_SUBPROCESS_BYTES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("subprocess output exceeded {MAX_CAPTURED_SUBPROCESS_BYTES} byte limit"),
            ));
        }
        output.extend_from_slice(&chunk[..read]);
    }
}

#[derive(Clone, Copy)]
pub(crate) enum ProcessScope {
    #[cfg(not(unix))]
    Child,
    #[cfg(unix)]
    Group { interrupted: Option<fn() -> bool> },
}

impl ProcessScope {
    fn interruption_check(self) -> Option<fn() -> bool> {
        match self {
            #[cfg(not(unix))]
            Self::Child => None,
            #[cfg(unix)]
            Self::Group { interrupted } => interrupted,
        }
    }
}

#[cfg(unix)]
fn child_group_id(child: &tokio::process::Child) -> Option<libc::pid_t> {
    child
        .id()
        .and_then(|pid| libc::pid_t::try_from(pid).ok())
        .filter(|pid| *pid > 1)
}

#[cfg(unix)]
fn kill_group(pgid: libc::pid_t) {
    // process_group(0) assigned the leader's PID to the group. Keep the
    // leader unreaped until this call so the ID cannot have been recycled.
    // getpgid(pid) is not suitable here: macOS rejects a zombie PID.
    unsafe { libc::killpg(pgid, libc::SIGKILL) };
}

async fn terminate_and_reap(child: &mut tokio::process::Child, _scope: ProcessScope) {
    #[cfg(unix)]
    {
        if let Some(pgid) = child_group_id(child) {
            kill_group(pgid);
        }
    }
    let _ = child.start_kill();
    let _ = child.wait().await;
}

#[cfg(unix)]
async fn finish_process_group(child: &tokio::process::Child) -> std::io::Result<()> {
    let pgid = child_group_id(child)
        .ok_or_else(|| std::io::Error::other("subprocess group leader not available"))?;
    loop {
        let mut status: libc::siginfo_t = unsafe { std::mem::zeroed() };
        // Observe the exit without consuming it. Tokio's wait would reap the
        // launcher and let the group ID be reused before we can clean it up.
        let waited = unsafe {
            libc::waitid(
                libc::P_PID,
                pgid as _,
                &mut status,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if waited == 0 {
            if unsafe { status.si_pid() } != 0 {
                // Children in the owned group must not outlive the command,
                // even if they close both pipes just as it finishes.
                kill_group(pgid);
                return Ok(());
            }
        } else {
            let error = std::io::Error::last_os_error();
            if error.kind() != std::io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

async fn run_command_async<T, F, Fut>(
    mut cmd: Command,
    stdin_bytes: Option<Vec<u8>>,
    timeout: Duration,
    drain_stdout: F,
    scope: ProcessScope,
) -> std::io::Result<(std::process::ExitStatus, T, Vec<u8>)>
where
    F: FnOnce(tokio::process::ChildStdout) -> Fut,
    Fut: std::future::Future<Output = std::io::Result<T>>,
{
    use tokio::io::AsyncWriteExt;

    let deadline = tokio::time::Instant::now() + timeout;
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    if stdin_bytes.is_some() {
        cmd.stdin(Stdio::piped());
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut cmd = tokio::process::Command::from(cmd);
    cmd.kill_on_drop(true);
    let interrupted = scope.interruption_check();
    if interrupted.is_some_and(|check| check()) {
        return Err(std::io::ErrorKind::Interrupted.into());
    }
    let mut child = cmd.spawn()?;
    if let Some(bytes) = stdin_bytes {
        if let Some(mut stdin) = child.stdin.take() {
            match tokio::time::timeout_at(deadline, stdin.write_all(&bytes)).await {
                Ok(result) => result?,
                Err(_) => {
                    terminate_and_reap(&mut child, scope).await;
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "subprocess stdin write timed out",
                    ));
                }
            }
        }
    }
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| std::io::Error::other("failed to capture subprocess stdout"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| std::io::Error::other("failed to capture subprocess stderr"))?;
    // Keep ownership of the direct child until both pipes close. A wrapper
    // may exit while a worker still holds the pipes open.
    let capture = async {
        let (stdout, stderr) =
            tokio::try_join!(drain_stdout(stdout), drain_subprocess_pipe(stderr))?;
        // The pipes can close before the next cancellation timer tick. Keep
        // the leader unreaped if a signal has already requested cleanup.
        if interrupted.is_some_and(|check| check()) {
            return Err(std::io::ErrorKind::Interrupted.into());
        }
        #[cfg(unix)]
        {
            finish_process_group(&child).await?;
        }
        let status = child.wait().await?;
        std::io::Result::Ok((status, stdout, stderr))
    };
    let cancellation = async {
        if let Some(interrupted) = interrupted {
            while !interrupted() {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        } else {
            std::future::pending().await
        }
    };
    let result = tokio::select! {
        biased;
        _ = cancellation => Err(std::io::ErrorKind::Interrupted.into()),
        output = tokio::time::timeout_at(deadline, capture) => output.unwrap_or_else(|_| {
            Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "subprocess or output drain timed out",
            ))
        }),
    };
    if result.is_err() {
        terminate_and_reap(&mut child, scope).await;
    }
    result
}
/// Use a custom stdout consumer with the same deadline, child cleanup, and
/// bounded stderr capture as the default runner.
pub(crate) fn run_command_with_stdout<T, F, Fut>(
    cmd: Command,
    timeout: Duration,
    stdin_bytes: Option<&[u8]>,
    drain_stdout: F,
    process_scope: ProcessScope,
) -> std::io::Result<(std::process::ExitStatus, T, Vec<u8>)>
where
    T: Send,
    F: FnOnce(tokio::process::ChildStdout) -> Fut + Send,
    Fut: std::future::Future<Output = std::io::Result<T>>,
{
    let stdin_bytes = stdin_bytes.map(<[u8]>::to_vec);
    std::thread::scope(|scope| {
        scope
            .spawn(move || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()?;
                runtime.block_on(run_command_async(
                    cmd,
                    stdin_bytes,
                    timeout,
                    drain_stdout,
                    process_scope,
                ))
            })
            .join()
            .map_err(|_| std::io::Error::other("subprocess runtime thread panicked"))?
    })
}
