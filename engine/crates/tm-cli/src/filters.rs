use super::token_monitor;
use clap::{Args, ValueEnum};
use tm_sources::settings;
#[derive(ValueEnum, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[value(rename_all = "lowercase")]
pub enum ClientFilter {
    Opencode,
    Claude,
    Codex,
    Cursor,
    Gemini,
    Amp,
    Droid,
    Openclaw,
    Pi,
    Kimi,
    Qwen,
    Roocode,
    Kilocode,
    Mux,
    Kilo,
    Crush,
    Hermes,
    Copilot,
    Goose,
    Codebuff,
    Antigravity,
    Zed,
    Kiro,
    #[value(name = "trae")]
    Trae,
    Warp,
    Cline,
    #[value(name = "9router")]
    NineRouter,
    Gjc,
    Grok,
    Jcode,
    Commandcode,
    Micode,
    #[value(name = "antigravity-cli")]
    AntigravityCli,
    Junie,
    Zcode,
    Opencodereview,
    Codebuddy,
    Workbuddy,
    #[value(name = "devin-cli")]
    DevinCli,
    #[value(name = "devin-desktop")]
    DevinDesktop,
    Senpi,
    #[value(alias = "auggie")]
    Augment,
    Kimchi,
    Reasonix,
    #[value(name = "prime-agent")]
    PrimeAgent,
    Freebuff,
    CherryStudio,
    Dsh,
    Mcode,
    Fx,
    Omp,
    LmStudio,
    Unsloth,
    Hindsight,
    #[value(name = "micode-desktop")]
    MicodeDesktop,
    Muse,
    #[value(name = "antigravity-extension")]
    AntigravityExtension,
    Aside,
    Vibe,
    Proma,
    Bb,
    Qoder,
    Capy,
    Raven,
    Empryo,
    #[value(name = "devin-cloud")]
    DevinCloud,
    #[value(name = "factory-cloud")]
    FactoryCloud,
    Sable,
    Codeaf,
    Vllm,
    Synthetic,
}

impl ClientFilter {
    /// Returns the canonical lowercase identifier consumed by
    /// `tm_core` filter lists. Must match `ClientId::as_str` for every
    /// variant that has a corresponding `ClientId`.
    pub fn as_filter_str(&self) -> &'static str {
        match self {
            Self::Opencode => "opencode",
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Cursor => "cursor",
            Self::Gemini => "gemini",
            Self::Amp => "amp",
            Self::Droid => "droid",
            Self::Openclaw => "openclaw",
            Self::Pi => "pi",
            Self::Kimi => "kimi",
            Self::Qwen => "qwen",
            Self::Roocode => "roocode",
            Self::Kilocode => "kilocode",
            Self::Mux => "mux",
            Self::Kilo => "kilo",
            Self::Crush => "crush",
            Self::Hermes => "hermes",
            Self::Copilot => "copilot",
            Self::Goose => "goose",
            Self::Codebuff => "codebuff",
            Self::Antigravity => "antigravity",
            Self::Zed => "zed",
            Self::Kiro => "kiro",
            Self::Trae => "trae",
            Self::Warp => "warp",
            Self::Cline => "cline",
            Self::Gjc => "gjc",
            Self::NineRouter => "9router",
            Self::Grok => "grok",
            Self::Jcode => "jcode",
            Self::Commandcode => "commandcode",
            Self::Micode => "micode",
            Self::AntigravityCli => "antigravity-cli",
            Self::AntigravityExtension => "antigravity-extension",
            Self::Junie => "junie",
            Self::Zcode => "zcode",
            Self::Opencodereview => "opencodereview",
            Self::Codebuddy => "codebuddy",
            Self::Workbuddy => "workbuddy",
            Self::DevinCli => "devin-cli",
            Self::DevinDesktop => "devin-desktop",
            Self::Senpi => "senpi",
            Self::Augment => "augment",
            Self::Kimchi => "kimchi",
            Self::Reasonix => "reasonix",
            Self::PrimeAgent => "prime-agent",
            Self::Freebuff => "freebuff",
            Self::CherryStudio => "cherrystudio",
            Self::Dsh => "dsh",
            Self::Mcode => "mcode",
            Self::Fx => "fx",
            Self::Omp => "omp",
            Self::LmStudio => "lmstudio",
            Self::Unsloth => "unsloth",
            Self::Hindsight => "hindsight",
            Self::MicodeDesktop => "micode-desktop",
            Self::Muse => "muse",
            Self::Aside => "aside",
            Self::Vibe => "vibe",
            Self::Proma => "proma",
            Self::Bb => "bb",
            Self::Qoder => "qoder",
            Self::Capy => "capy",
            Self::Raven => "raven",
            Self::Empryo => "empryo",
            Self::DevinCloud => "devin-cloud",
            Self::FactoryCloud => "factory-cloud",
            Self::Sable => "sable",
            Self::Codeaf => "codeaf",
            Self::Vllm => "vllm",
            Self::Synthetic => "synthetic",
        }
    }
    /// Parse a canonical lowercase identifier (the same form
    /// `as_filter_str` returns) into a `ClientFilter`. Returns `None` for
    /// any unknown id so callers can drop unrecognized settings entries
    /// without erroring.
    pub fn from_filter_str(s: &str) -> Option<Self> {
        // Canonical ids match as_filter_str. A few product aliases map onto
        // the same ClientFilter (e.g. "auggie" -> Augment).
        if s == "auggie" {
            return Some(Self::Augment);
        }
        Self::value_variants()
            .iter()
            .copied()
            .find(|f| f.as_filter_str() == s)
    }
}
#[derive(Args, Clone, Debug, Default)]
pub struct ClientFlags {
    /// Canonical client filter. Repeatable or comma-separated.
    /// Example: `--client opencode,claude` or `-c opencode -c claude`.
    #[arg(
        id = "client_filter",
        long = "client",
        short = 'c',
        value_name = "CLIENTS",
        value_enum,
        value_delimiter = ',',
        action = clap::ArgAction::Append,
        ignore_case = true,
        help = "Filter by client(s). Repeatable or comma-separated (e.g. -c opencode,claude)."
    )]
    pub clients: Vec<ClientFilter>,
}

/// Builds the client filter list passed to `tm_core`.
///
/// Resolution order:
/// 1. Collect canonical `--client/-c` values (preserves user order).
/// 2. If step 1 produced nothing, fall back to user-configured
///    `defaultClients` from `~/.config/tokscale/settings.json` when present.
/// 3. Deduplicate while preserving first-seen order.
///
/// Returns `None` when no filters are active *and* no defaults configured
/// so the caller can scan all clients.
pub(super) fn build_client_filter(
    flags: ClientFlags,
    home_dir: &Option<String>,
) -> Option<Vec<String>> {
    let defaults = settings::load_default_clients_for_home(home_dir);
    let canonical_was_empty = flags.clients.is_empty();
    token_monitor::merge_client_filter(
        build_client_filter_with_defaults(flags, &defaults),
        canonical_was_empty,
    )
}

/// Pure variant of [`build_client_filter`] for unit-testable resolution.
/// `defaults` is the (already-validated) list of canonical filter ids that
/// should apply when no CLI flag is present.
fn build_client_filter_with_defaults(
    flags: ClientFlags,
    defaults: &[String],
) -> Option<Vec<String>> {
    let mut ordered: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();

    for client in &flags.clients {
        let id = client.as_filter_str().to_string();
        if seen.insert(id.clone()) {
            ordered.push(id);
        }
    }

    // Defaults only apply when the user passed no canonical `--client` flags.
    // CLI flags always win — predictable semantics over "merge". Unknown /
    // typo'd ids are dropped silently so a stale settings.json entry never
    // breaks tokscale.
    if ordered.is_empty() {
        for raw in defaults {
            if let Some(client) = ClientFilter::from_filter_str(raw) {
                let id = client.as_filter_str().to_string();
                if seen.insert(id.clone()) {
                    ordered.push(id);
                }
            }
        }
    }

    if ordered.is_empty() {
        None
    } else {
        Some(ordered)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn every_parser_has_a_filter() {
        let ids: Vec<_> = tm_core::ClientId::iter().map(|id| id.as_str()).collect();
        let filters: Vec<_> = ClientFilter::value_variants()
            .iter()
            .filter(|f| !matches!(f, ClientFilter::Synthetic | ClientFilter::NineRouter))
            .map(ClientFilter::as_filter_str)
            .collect();
        assert_eq!(ids, filters);
    }
}
