'use strict';

const { setTimeout: delay } = require('node:timers/promises');

const TIMEOUT_MS = 120_000;
const PAGE_SIZE = 100;

async function rateLimitDelay(response, signal) {
  const retryAfter = response.headers.get('retry-after');
  const retryAfterMs = /^\d+$/.test(retryAfter || '') ? Number(retryAfter) * 1000 : undefined;
  const primaryLimitReached = response.headers.get('x-ratelimit-remaining') === '0';
  if (primaryLimitReached) {
    const reset = response.headers.get('x-ratelimit-reset');
    if (/^\d+$/.test(reset || '')) return Math.max(retryAfterMs ?? 0, Number(reset) * 1000 - Date.now());
  }
  if (retryAfterMs !== undefined) return retryAfterMs;
  if (primaryLimitReached || response.status === 429) return 60_000;
  // Secondary limits can return a 403 with only an error message.
  try {
    if (/\bsecondary rate limit\b/i.test(await response.text())) return 60_000;
  } catch (error) {
    if (!(error instanceof TypeError) || signal.aborted) throw error;
    // An unreadable error body cannot establish that this 403 is a rate limit.
  }
  return undefined;
}

async function checkArtifactListing(url, artifactId, request, fetchImpl) {
  for (let page = 1; ; page += 1) {
    url.searchParams.set('page', String(page));
    let listing;
    try {
      const response = await fetchImpl(url, request);
      if (!response.ok) {
        const { status } = response;
        const retryAfterMs = status === 403 || status === 429 ? await rateLimitDelay(response, request.signal) : undefined;
        if (!response.bodyUsed) await response.body?.cancel();
        if (retryAfterMs !== undefined || status >= 500) return { listed: false, retryAfterMs };
        throw new Error(`GitHub artifact listing returned HTTP ${status}`);
      }
      listing = await response.json();
    } catch (error) {
      if (!(error instanceof TypeError) || request.signal.aborted) throw error;
      return { listed: false };
    }
    const { artifacts } = listing;
    if (artifacts.some(artifact => String(artifact.id) === artifactId && !artifact.expired)) return { listed: true };
    if (artifacts.length < PAGE_SIZE) return { listed: false };
  }
}

async function waitForSignPathArtifact({
  apiUrl, repository, runId, artifactId, token,
  fetchImpl = fetch, signal = AbortSignal.timeout(TIMEOUT_MS), pollMs = 3_000
}) {
  if (!repository || !token || !/^\d+$/.test(runId || '') || !/^\d+$/.test(artifactId || '')) {
    throw new Error('GITHUB_REPOSITORY, GITHUB_RUN_ID, ARTIFACT_ID and GITHUB_TOKEN are required');
  }

  const url = new URL(`${apiUrl}/repos/${repository}/actions/runs/${runId}/artifacts`);
  url.searchParams.set('per_page', String(PAGE_SIZE));
  const request = {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'Cache-Control': 'no-cache',
      'X-GitHub-Api-Version': '2026-03-10'
    },
    signal
  };

  let consecutiveListings = 0;
  try {
    // One read can hit a replica that saw the upload before the others.
    while (consecutiveListings < 2) {
      signal.throwIfAborted();
      const { listed, retryAfterMs = 0 } = await checkArtifactListing(url, artifactId, request, fetchImpl);
      consecutiveListings = listed ? consecutiveListings + 1 : 0;
      if (consecutiveListings < 2) {
        // The wait deadline aborts the timer when GitHub asks us to wait longer.
        await delay(Math.max(pollMs, Math.min(retryAfterMs, TIMEOUT_MS)), undefined, { signal });
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
    throw new Error(`Timed out waiting for GitHub run ${runId} to list artifact ${artifactId} twice consecutively`, { cause: error });
  }
}

if (require.main === module) {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, ARTIFACT_ID, GITHUB_TOKEN } = process.env;
  waitForSignPathArtifact({
    apiUrl: GITHUB_API_URL || 'https://api.github.com',
    repository: GITHUB_REPOSITORY,
    runId: GITHUB_RUN_ID,
    artifactId: ARTIFACT_ID,
    token: GITHUB_TOKEN
  }).then(() => {
    console.log(`Artifact ${ARTIFACT_ID} is listed in GitHub run ${GITHUB_RUN_ID}`);
  }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { waitForSignPathArtifact };
