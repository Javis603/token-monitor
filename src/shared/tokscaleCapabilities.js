'use strict';

// Anchored to --client's own stanza, not just the first "[possible values:
// ...]" anywhere after it in the --help output: other clap-generated flags
// (e.g. a future enum option) can carry the same annotation. The scan is cut
// off at the next option line — either `--flag` alone or clap's common
// `-f, --flag` short+long form — so a later option's own list can never be
// misread as --client's; if --client itself doesn't carry a possible-values
// annotation, this fails loudly instead of borrowing one.
function parseSupportedClients(helpText) {
  const help = String(helpText || '');
  const clientFlagIndex = help.search(/--client\b/);
  if (clientFlagIndex === -1) {
    throw new Error('tokscale --help did not mention --client');
  }
  const afterClient = help.slice(clientFlagIndex);
  // clap commonly renders a later option as `-f, --format ...` rather than
  // `--format ...` alone, so the boundary must recognize a leading short
  // form too, not just a bare long flag.
  const nextFlagMatch = afterClient.slice(1).match(/\n\s*-{1,2}[\w-]+\b/);
  const clientSection = nextFlagMatch
    ? afterClient.slice(0, nextFlagMatch.index + 1)
    : afterClient;
  const possibleValues = clientSection.match(/\[\s*possible\s+values\s*:\s*([^\]]+)\]/is);
  if (!possibleValues) {
    throw new Error('tokscale --help did not list --client possible values');
  }
  return new Set(
    possibleValues[1]
      .split(/[\s,]+/)
      .map((client) => client.trim())
      .filter(Boolean)
  );
}

// Clap lists its enum values immediately after the client rejection. The
// rejected id may be a supported fork-only id after the fork retries parsing
// the original argv. The caller still probes those ids independently.
function parseRejectedClientCapabilities(stderr) {
  const match = stderr?.match(
    /^error: invalid value '[^'\r\n]+' for '--client(?: [^'\r\n]+)?'[ \t]*\r?\n[ \t]*\[possible values: ([a-z0-9_-]+(?:,\s*[a-z0-9_-]+)*)\][ \t]*\r?$/im
  );
  return match ? new Set(match[1].split(/,\s*/)) : null;
}

function filterSupportedClients(clients, supported) {
  const allowed = supported instanceof Set ? supported : new Set(supported || []);
  return String(clients ?? '')
    .split(',')
    .map((client) => client.trim())
    .filter((client) => client && allowed.has(client))
    .join(',');
}

const FAILED_PROBE_RETRY_MS = 30_000;

// Successful probes are cached for the binary's lifetime. A failed probe
// can recover on a later scan, with a short delay to bound repeated spawns.
function createTokscaleCapabilityResolver({ warn = () => {} } = {}) {
  const settled = new Map();
  const retryAfter = new Map();
  const pending = new Map();
  const warned = new Set();

  function known(identity) {
    return settled.get(String(identity || 'default'));
  }

  // In-flight probes are cached by identity too — two scans that fail
  // concurrently on the same never-before-seen binary must share one probe,
  // not each start their own.
  function probe(identity, probeFn) {
    const key = String(identity || 'default');
    if (settled.has(key)) return Promise.resolve(settled.get(key));
    if (pending.has(key)) return pending.get(key);
    if (Date.now() < (retryAfter.get(key) ?? 0)) return Promise.resolve(null);
    const attempt = Promise.resolve()
      .then(() => probeFn())
      .then((supported) => {
        retryAfter.delete(key);
        settled.set(key, supported);
        return supported;
      })
      .catch((error) => {
        // If the probe child may still be running, keep this identity blocked
        // for the process lifetime rather than risk starting another child.
        const deadline = error.code === 'termination-unconfirmed'
          ? Infinity
          : Date.now() + FAILED_PROBE_RETRY_MS;
        retryAfter.set(key, deadline);
        if (!warned.has(key)) {
          warned.add(key);
          warn(`[collector] tokscale capability probe failed for ${key}; the original tokscale error will surface instead: ${error.message}`);
        }
        return null;
      })
      .finally(() => { pending.delete(key); });
    pending.set(key, attempt);
    return attempt;
  }

  function reset() {
    settled.clear();
    retryAfter.clear();
    pending.clear();
    warned.clear();
  }

  return { known, probe, reset };
}

module.exports = {
  createTokscaleCapabilityResolver,
  filterSupportedClients,
  parseRejectedClientCapabilities,
  parseSupportedClients
};
