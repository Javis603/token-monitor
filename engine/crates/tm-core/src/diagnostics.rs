//! Report scanner diagnostics immediately. Tests can collect them across worker threads.
#[cfg(test)]
#[derive(Default)]
struct Collected {
    events: Vec<String>,
    codex: Vec<String>,
    dsh: Vec<String>,
}

#[cfg(test)]
static CAPTURE: std::sync::Mutex<Option<Collected>> = std::sync::Mutex::new(None);

pub(crate) fn emit_or_defer_stderr(message: String) {
    #[cfg(test)]
    if let Some(messages) = CAPTURE.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        messages.events.push(message);
        return;
    }
    eprintln!("{message}");
}

pub(crate) fn update_codex_scan_warnings(messages: Vec<String>) {
    #[cfg(test)]
    if let Some(batch) = CAPTURE.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        batch.codex = messages;
        return;
    }
    messages.into_iter().for_each(emit_or_defer_stderr);
}

pub(crate) fn update_dsh_scan_warnings(messages: Vec<String>) {
    #[cfg(test)]
    if let Some(batch) = CAPTURE.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        batch.dsh = messages;
        return;
    }
    messages.into_iter().for_each(emit_or_defer_stderr);
}

pub(crate) fn note_zed_observed_growth() {
    emit_or_defer_stderr(
        "tokscale: local Zed dates include observed usage growth, dated to the thread update."
            .to_owned(),
    );
}

#[cfg(test)]
pub(crate) fn take_deferred_stderr_for_test() -> Vec<String> {
    let mut batch = std::mem::take(
        CAPTURE
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_insert_default(),
    );
    batch.events.append(&mut batch.codex);
    batch.events.append(&mut batch.dsh);
    batch.events
}

#[cfg(test)]
pub(crate) struct CaptureGuard(Option<Collected>);

#[cfg(test)]
impl CaptureGuard {
    pub(crate) fn capture() -> Self {
        Self(CAPTURE.lock().unwrap_or_else(|e| e.into_inner()).take())
    }

    pub(crate) fn set(&mut self, active: bool) {
        *CAPTURE.lock().unwrap_or_else(|e| e.into_inner()) = active.then(Collected::default);
    }
}

#[cfg(test)]
impl Drop for CaptureGuard {
    fn drop(&mut self) {
        *CAPTURE.lock().unwrap_or_else(|e| e.into_inner()) = self.0.take();
    }
}
