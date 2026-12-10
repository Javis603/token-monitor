'use strict';

const { setTimeout: delay } = require('node:timers/promises');

const TIMEOUT_MS = 120_000;
const PAGE_SIZE = 100;

async function artifactIsListed(url, artifactId, request, fetchImpl) {
  for (let page = 1; ; page += 1) {
    url.searchParams.set('page', String(page));
    let response;
    let listing;
    try {
      response = await fetchImpl(url, request);
      if (response.ok) listing = await response.json();
    } catch (error) {
      if (!(error instanceof TypeError) || request.signal.aborted) throw error;
      return false;
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429 || response.status >= 500) return false;
      throw new Error(`GitHub artifact listing returned HTTP ${response.status}`);
    }
    const { artifacts } = listing;
    if (artifacts.some(artifact => String(artifact.id) === artifactId && !artifact.expired)) return true;
    if (artifacts.length < PAGE_SIZE) return false;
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
      const listed = await artifactIsListed(url, artifactId, request, fetchImpl);
      consecutiveListings = listed ? consecutiveListings + 1 : 0;
      if (consecutiveListings < 2) await delay(pollMs, undefined, { signal });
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
