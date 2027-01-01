//! ndjson-serve-v1. One request in flight, one flushed reply per frame.
//! Only ping negotiates the version. No unsolicited output on startup.
use super::{filters::ClientFilter, token_monitor, ClientFlags, DateRangeFlags, Json, Output};
use anyhow::{bail, ensure, Result};
use clap::ValueEnum;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{self, BufRead, Read, Write};
use std::path::{Path, PathBuf};
use tm_core::pricing::custom::CustomPricing;
use tm_sources::{preflight::Preflight, settings::Settings};
use tokio::runtime::Runtime;

pub(super) const PROTOCOL: &str = "ndjson-serve-v1";
const MAX_FRAME: usize = 4 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    id: Value,
    op: String,
    #[serde(default)]
    params: Params,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
struct Params {
    offline: Option<bool>,
    home: Option<String>,
    clients: Option<OneOrMany<String>>,
    group_by: Option<String>,
    bucket_timezone: Option<String>,
    today: bool,
    since: Option<String>,
    until: Option<String>,
    #[serde(alias = "windows")]
    window: Option<OneOrMany<Window>>,
    // Same object shapes as custom-pricing.json and scanner.extraScanPaths.
    custom_pricing: Option<Value>,
    extra_scan_paths: Option<BTreeMap<String, Vec<PathBuf>>>,
    session_titles: Option<bool>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum OneOrMany<T> {
    One(T),
    Many(Vec<T>),
}

impl<T> OneOrMany<T> {
    fn values(self) -> Vec<T> {
        match self {
            Self::One(value) => vec![value],
            Self::Many(values) => values,
        }
    }
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Window {
    Flag(String),
    Named {
        name: String,
        since: Option<String>,
        until: Option<String>,
    },
}

impl Window {
    fn flag(self) -> String {
        match self {
            Self::Flag(value) => value,
            Self::Named { name, since, until } => {
                format!(
                    "{name}:{}:{}",
                    since.unwrap_or_default(),
                    until.unwrap_or_default()
                )
            }
        }
    }
}

// Never install the process-wide fork-only CLI filter for a request.
fn clients(input: Option<OneOrMany<String>>, defaults: &[String]) -> Result<Option<Vec<String>>> {
    let mut flags = ClientFlags::default();
    let mut owned = Vec::new();
    for item in input.into_iter().flat_map(OneOrMany::values) {
        for name in item.split(',').map(str::trim) {
            if let Some(id) =
                tm_core::token_monitor::client_ids().find(|id| id.eq_ignore_ascii_case(name))
            {
                owned.push(id.to_owned());
            } else {
                flags
                    .clients
                    .push(ClientFilter::from_str(name, true).map_err(anyhow::Error::msg)?);
            }
        }
    }
    let empty = flags.clients.is_empty();
    let canonical = super::filters::build_client_filter_with_defaults(flags, defaults);
    Ok(token_monitor::merge_owned(canonical, empty, &owned))
}

fn report(runtime: &Runtime, op: &str, params: Params) -> Result<String> {
    ensure!(params.offline != Some(false), "serve is offline only");
    let date = DateRangeFlags {
        today: params.today,
        since: params.since,
        until: params.until,
        ..Default::default()
    };
    let bounded = date.since.is_some() || date.until.is_some();
    ensure!(!(date.today && bounded), "today conflicts with since/until");
    let output = if op == "graph" {
        ensure!(
            params.window.is_none() && params.group_by.is_none(),
            "graph does not support window or groupBy"
        );
        Output::Graph(None)
    } else {
        let windows = match params.window {
            Some(values) => {
                ensure!(
                    !date.today && !bounded,
                    "window conflicts with date filters"
                );
                let flags: Vec<_> = values.values().into_iter().map(Window::flag).collect();
                ensure!(!flags.is_empty(), "expected at least one window");
                super::parse_windows(&flags)?
            }
            None if op == "window" => bail!("missing window"),
            None => Vec::new(),
        };
        Output::Models(windows)
    };
    let custom = if let Some(value) = params.custom_pricing {
        let prices = CustomPricing::load_from_str(&value.to_string(), Path::new("customPricing"));
        if let Some(error) = prices.diagnostics().first() {
            bail!("customPricing {}: {}", error.path, error.message);
        }
        Some(prices)
    } else {
        None
    };
    let home = params.home.as_deref().map(Path::new);
    if params.bucket_timezone.is_none() {
        tm_sources::settings::pin_bucket_timezone_if_unset(&params.home);
    }
    let mut settings = Settings::load_for_home_override(home);
    if let Some(zone) = params.bucket_timezone {
        settings.scanner.bucket_timezone = Some(super::parse_zone(&zone)?);
    }
    if let Some(paths) = params.extra_scan_paths {
        settings.scanner.extra_scan_paths = paths;
    }
    let options = super::report_options(
        params.home.clone(),
        clients(params.clients, &settings.default_clients)?,
        settings.scanner,
        &date,
        params
            .group_by
            .as_deref()
            .unwrap_or("client,model")
            .parse()
            .map_err(anyhow::Error::msg)?,
        false,
    );
    let preflight = Preflight::prepare(&options.home_dir, &options.clients);
    let json = Json::Line {
        session_titles: params.session_titles.unwrap_or(true),
    };
    runtime.block_on(tm_core::with_offline_report_settings(
        &settings.model_aliases,
        home,
        custom,
        super::render(options, preflight, &output, json),
    ))
}

fn error(id: &Value, code: &str, message: &str) -> String {
    json!({"id": id, "ok": false, "error": {"code": code, "message": message}}).to_string()
}

fn dispatch(runtime: &Runtime, frame: &[u8]) -> (String, bool) {
    let invalid = |id: &Value, message: &str| (error(id, "invalid_request", message), false);
    let value: Value = match serde_json::from_slice(frame) {
        Ok(value) => value,
        Err(e) => return invalid(&Value::Null, &e.to_string()),
    };
    // Serde also accepts positional arrays for structs. Only objects are
    // protocol messages, especially for operations such as shutdown.
    let Some(id) = value
        .get("id")
        .filter(|id| id.is_string() || id.is_i64() || id.is_u64())
    else {
        return invalid(&Value::Null, "expected a string or integer id");
    };
    if value
        .get("params")
        .is_some_and(|params| !params.is_object())
    {
        return invalid(id, "expected a params object");
    }
    let Request { id, op, params } = match Request::deserialize(&value) {
        Ok(request) => request,
        Err(e) => return invalid(id, &e.to_string()),
    };
    let reply = match op.as_str() {
        "ping" => json!({"id": id, "ok": true, "protocol": PROTOCOL, "version": env!("CARGO_PKG_VERSION")}).to_string(),
        "shutdown" => return (json!({"id": id, "ok": true}).to_string(), true),
        "report" | "graph" | "window" => match report(runtime, &op, params) {
            // Both fragments are already JSON. Avoid rounding accounting floats
            // through a second decode/encode of the entire report.
            Ok(result) => format!(r#"{{"id":{id},"ok":true,"result":{result}}}"#),
            Err(e) => error(&id, "invalid_request", &e.to_string()),
        },
        _ => error(&id, "invalid_request", "unknown op"),
    };
    (reply, false)
}

pub(super) fn run() -> Result<()> {
    tm_core::network::go_offline();
    let runtime = Runtime::new()?;
    let mut input = io::stdin().lock();
    let mut output = io::stdout();
    let mut frame = Vec::new();
    loop {
        frame.clear();
        // The extra byte distinguishes a max-size payload followed by LF
        // from a larger payload. Drain its tail without buffering it.
        let n = input
            .by_ref()
            .take(MAX_FRAME as u64 + 1)
            .read_until(b'\n', &mut frame)?;
        if n == 0 {
            break;
        }
        let (reply, shutdown) = if n > MAX_FRAME && !frame.ends_with(b"\n") {
            input.skip_until(b'\n')?;
            (
                error(&Value::Null, "frame_too_large", "request exceeds 4 MiB"),
                false,
            )
        } else {
            dispatch(&runtime, &frame)
        };
        writeln!(output, "{reply}")?;
        output.flush()?;
        if shutdown {
            break;
        }
    }
    Ok(())
}
