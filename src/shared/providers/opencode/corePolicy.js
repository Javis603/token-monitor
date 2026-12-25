// @ts-check
'use strict';

// Go/Zen component authority belongs to OpenCode. Shared normalization and
// freshness primitives are injected; this module has no credential or IO code.
/**
 * @param {{normalizeLimitWindow: (value: any) => any,
 * normalizeAccountKeyAliases: (values: any, key: any) => string[],
 * statusRank: (status: any) => number, timestampMs: (value: any) => number,
 * providerWindowRank: (provider: any) => number, windowOrder: string[]}} helpers
 */
function createComponentPolicy(helpers) {
  const { normalizeLimitWindow, normalizeAccountKeyAliases, statusRank,
    timestampMs, providerWindowRank, windowOrder: WINDOW_ORDER } = helpers;
  /**
   * @param {any} window
   */
  function openCodeWindowKey(window) {
    const normalized = normalizeLimitWindow(window);
    if (!normalized) return '';
    return [normalized.kind, normalized.metric, normalized.label]
      .map((value) => String(value || ''))
      .join(':');
  }

  // Authority of one quota observation: a server reading outranks a local
  // estimate, and nothing finer than that. Deliberately.
  //
  // Go quota reaches the wire from three places, but only the estimate is a
  // different *kind* of answer: the usage API and the go-page scrape read the same
  // server-side counters and emit the same window kinds, so two of them differ
  // only in when they were read. Freshness below is what separates those.
  //
  // A finer api tier does not belong here. It could only be read off the provider
  // — an API window is tagged `web` on the wire, since that field is a two-value
  // enum a Hub predating it would strip and then rank below a local estimate — and
  // the provider does not describe every window under it: a provider whose Go
  // quota came from the API still carries Zen windows that were scraped. Ranking
  // on it therefore promotes a scraped window on the strength of a key that read
  // something else. The collector's own api → web precedence is a fallback chain
  // for choosing between two credentials on one machine at one moment; it is not
  // a claim that an older API reading beats a newer scraped one, and generalizing
  // it that way pinned readings up to the full staleness threshold old.
  /**
   * @param {any} window
   */
  function openCodeWindowSourceRank(window) {
    if (window?.source === 'web') return 2;
    if (window?.source === 'local') return 1;
    return 0;
  }

  /**
   * @param {any} provider
   */
  function openCodeIdentityKeys(provider) {
    if (provider?.provider !== 'opencode') return [];
    return [...new Set([
      provider.accountKey,
      provider.webAccountKey,
      ...(Array.isArray(provider.accountKeyAliases) ? provider.accountKeyAliases : [])
    ].map((value) => String(value || '').trim()).filter(Boolean))];
  }

  /**
   * @param {any[]} candidates
   */
  function groupOpenCodeCandidates(candidates) {
    /** @type {{candidates: any[], identityKeys: Set<string>}[]} */
    const groups = [];
    for (const candidate of candidates) {
      const identityKeys = new Set(openCodeIdentityKeys(candidate));
      const matching = groups.filter((group) => [...identityKeys].some((key) => group.identityKeys.has(key)));
      if (matching.length === 0) {
        groups.push({ candidates: [candidate], identityKeys });
        continue;
      }
      const merged = {
        candidates: [candidate, ...matching.flatMap((group) => group.candidates)],
        identityKeys: new Set([
          ...identityKeys,
          ...matching.flatMap((group) => [...group.identityKeys])
        ])
      };
      for (const group of matching) groups.splice(groups.indexOf(group), 1);
      groups.push(merged);
    }
    return groups.map((group) => group.candidates);
  }

  /**
   * @param {any} provider
   */
  function openCodeProviderTieBreakKey(provider) {
    return JSON.stringify([
      provider?.sourceDeviceId || '',
      provider?.source || '',
      provider?.accountLabel || '',
      provider?.windows || [],
      provider?.balanceUsd
    ]);
  }

  /**
   * @param {any} current
   * @param {any} candidate
   */
  function betterOpenCodeProvider(current, candidate) {
    if (!current) return candidate;
    if (current.stale !== candidate.stale) return current.stale ? candidate : current;
    const rankDiff = statusRank(candidate.status) - statusRank(current.status);
    if (rankDiff !== 0) return rankDiff > 0 ? candidate : current;
    const timestampDiff = timestampMs(candidate.updatedAt) - timestampMs(current.updatedAt);
    if (timestampDiff !== 0) return timestampDiff > 0 ? candidate : current;
    const windowRankDiff = providerWindowRank(candidate) - providerWindowRank(current);
    if (windowRankDiff !== 0) return windowRankDiff > 0 ? candidate : current;
    return openCodeProviderTieBreakKey(candidate).localeCompare(openCodeProviderTieBreakKey(current)) > 0
      ? candidate
      : current;
  }

  /**
   * @param {any} current
   * @param {any} candidate
   */
  function betterOpenCodeWindow(current, candidate) {
    if (!current) return candidate;
    const sourceRankDiff = openCodeWindowSourceRank(candidate.window) - openCodeWindowSourceRank(current.window);
    if (sourceRankDiff !== 0) return sourceRankDiff > 0 ? candidate : current;
    // Released collectors appended Go Web windows before subscription.get
    // windows without component provenance. Preserve that authority only within
    // the same legacy observation; cross-device candidates still use freshness
    // and the deterministic tie-break below.
    if (
      current.provider === candidate.provider
      && openCodeWindowSourceRank(current.window) === 0
      && openCodeWindowSourceRank(candidate.window) === 0
    ) return current;
    const timestampDiff = timestampMs(candidate.provider.updatedAt) - timestampMs(current.provider.updatedAt);
    if (timestampDiff !== 0) return timestampDiff > 0 ? candidate : current;
    const candidateKey = JSON.stringify([candidate.provider.sourceDeviceId || '', candidate.window]);
    const currentKey = JSON.stringify([current.provider.sourceDeviceId || '', current.window]);
    return candidateKey.localeCompare(currentKey) > 0 ? candidate : current;
  }

  /**
   * @param {any[]} candidates
   */
  function mergeOpenCodeProviderComponents(candidates) {
    const winner = candidates.reduce(betterOpenCodeProvider, null);
    if (!winner || winner.provider !== 'opencode') return winner;
    const eligible = candidates.filter((provider) => !(
      (provider.stale && !winner.stale)
      || (provider.status !== 'ok' && winner.status === 'ok')
    ));
    const entries = new Map();
    for (const provider of eligible) {
      for (const window of provider.windows || []) {
        const key = openCodeWindowKey(window);
        entries.set(key, betterOpenCodeWindow(entries.get(key), { window, provider }));
      }
    }

    const windows = Array.from(entries.values())
      .map((entry) => entry.window)
      .sort((a, b) => WINDOW_ORDER.indexOf(a.kind) - WINDOW_ORDER.indexOf(b.kind)
        || String(a.label || '').localeCompare(String(b.label || '')));
    const balanceProvider = eligible
      .filter((provider) => provider.balanceUsd !== null && provider.balanceUsd !== undefined)
      .sort((a, b) => timestampMs(b.updatedAt) - timestampMs(a.updatedAt)
        || openCodeProviderTieBreakKey(b).localeCompare(openCodeProviderTieBreakKey(a)))[0];
    const balanceUsd = balanceProvider ? balanceProvider.balanceUsd : winner.balanceUsd;
    const hasWebComponent = windows.some((window) => window.source === 'web')
      || balanceUsd !== null && balanceUsd !== undefined;
    // Provenance describes the components that actually won, not whichever
    // device's snapshot ranked highest. Read off `winner` the two could disagree:
    // a device whose every window lost still named the merged row's source, so a
    // cookie poll arriving a second after an API one relabelled the whole row.
    //
    // The envelope rule is the collector's, and the merge has to keep it: this
    // field is what a Hub predating windows[].source ranks on, so it may not
    // claim a server reading while a local estimate is in the row. One local
    // window makes the row an estimate however fresh the Web observation beside
    // it is. Above that line API, OAuth and Web say which server source produced the
    // Go quota, in the collector's own sense of the words rather than a stronger
    // one — an `api` provider can carry scraped Zen windows too — so 'api' holds
    // only while every winning component has that source. OAuth follows the
    // same rule. The Zen balance is separate from those quota windows.
    const anyLocalWindow = windows.some((window) => window.source === 'local');
    const componentProviders = Array.from(entries.values()).map((entry) => entry.provider);
    const quotaSource = componentProviders[0]?.source;
    const sameUsageSource = (quotaSource === 'api' || quotaSource === 'oauth')
      && componentProviders.every((provider) => provider.source === quotaSource);
    const mergedSource = anyLocalWindow
      ? 'local'
      : sameUsageSource
        ? quotaSource
        : hasWebComponent ? 'web' : winner.source;
    const webKeys = [...new Set(candidates
      .map((provider) => String(provider.webAccountKey || '').trim())
      .filter(Boolean))].sort();
    // A resolved web identity explicitly claims its credential fallback aliases.
    // Prefer the unique root of that relationship, never infer from hash order.
    const roots = webKeys.filter(key => !candidates.some(provider =>
      provider.webAccountKey && provider.webAccountKey !== key
      && Array.isArray(provider.accountKeyAliases) && provider.accountKeyAliases.includes(key)));
    const canonicalWebAccountKey = roots.length === 1 ? roots[0] : webKeys[0] || '';
    const accountKey = canonicalWebAccountKey || winner.accountKey;
    const accountKeyAliases = normalizeAccountKeyAliases(
      candidates.flatMap(openCodeIdentityKeys),
      accountKey
    );
    return {
      ...winner,
      accountKey,
      ...(canonicalWebAccountKey ? { webAccountKey: canonicalWebAccountKey } : {}),
      ...(accountKeyAliases.length > 0 ? { accountKeyAliases } : {}),
      source: mergedSource,
      windows,
      balanceUsd
    };
  }


  return { openCodeWindowKey, groupOpenCodeCandidates, mergeOpenCodeProviderComponents };
}
/** @param {number} count */
function snapshotRank(count) { return count; }
module.exports = { createComponentPolicy, snapshotRank };
