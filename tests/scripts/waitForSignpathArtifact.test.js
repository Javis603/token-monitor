'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { waitForSignPathArtifact } = require('../../scripts/wait-for-signpath-artifact');

const options = {
  apiUrl: 'https://api.github.com',
  repository: 'example/repo',
  runId: '42',
  artifactId: '99',
  token: 'test-token',
  pollMs: 0
};
const uploadedArtifact = { id: 99, expired: false };
const githubResponse = (...artifacts) => Response.json({ artifacts });

test('requires the current unexpired artifact on two consecutive reads of the run listing', async () => {
  const listings = [
    githubResponse({ id: 98, expired: false }),
    githubResponse(uploadedArtifact),
    githubResponse({ ...uploadedArtifact, expired: true }),
    githubResponse(uploadedArtifact),
    githubResponse(uploadedArtifact)
  ];
  let reads = 0;
  await waitForSignPathArtifact({
    ...options,
    fetchImpl: async (url, { headers }) => {
      assert.equal(url.href, 'https://api.github.com/repos/example/repo/actions/runs/42/artifacts?per_page=100&page=1');
      assert.equal(headers.Authorization, 'Bearer test-token');
      return listings[reads++];
    }
  });
  assert.equal(reads, listings.length);
});

test('checks later pages and resets the confirmation after a transient GitHub response', async () => {
  const firstPage = Array.from({ length: 100 }, () => ({ id: 98 }));
  const pages = [];
  await waitForSignPathArtifact({
    ...options,
    fetchImpl: async (url) => {
      const page = url.searchParams.get('page');
      pages.push(page);
      if (pages.length === 3) return new Response(null, { status: 503 });
      return page === '1' ? githubResponse(...firstPage) : githubResponse(uploadedArtifact);
    }
  });
  assert.deepEqual(pages, ['1', '2', '1', '1', '2', '1', '2']);
});

test('resets the confirmation and retries after a transient fetch error', async () => {
  let reads = 0;
  await waitForSignPathArtifact({
    ...options,
    fetchImpl: async () => {
      reads += 1;
      if (reads === 2) throw new TypeError('fetch failed');
      return githubResponse(uploadedArtifact);
    }
  });
  assert.equal(reads, 4);
});

test('resets the confirmation when a successful response loses its body connection', async () => {
  let reads = 0;
  await waitForSignPathArtifact({
    ...options,
    fetchImpl: async () => {
      reads += 1;
      if (reads !== 2) return githubResponse(uploadedArtifact);
      return new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError('terminated')); }
      }));
    }
  });
  assert.equal(reads, 4);
});

test('malformed JSON fails immediately', async () => {
  let reads = 0;
  await assert.rejects(waitForSignPathArtifact({
    ...options,
    fetchImpl: async () => {
      reads += 1;
      return new Response('{"artifacts":');
    }
  }), SyntaxError);
  assert.equal(reads, 1);
});

test('a rejected token fails immediately', async () => {
  let reads = 0;
  await assert.rejects(waitForSignPathArtifact({
    ...options,
    fetchImpl: async () => {
      reads += 1;
      return new Response(null, { status: 403 });
    }
  }), /HTTP 403/);
  assert.equal(reads, 1);
});

test('sends the wait deadline to GitHub and fails when the listing never settles', async () => {
  const controller = new AbortController();
  await assert.rejects(waitForSignPathArtifact({
    ...options,
    signal: controller.signal,
    fetchImpl: async (_url, request) => {
      assert.equal(request.signal, controller.signal);
      controller.abort();
      return githubResponse(uploadedArtifact);
    }
  }), /Timed out waiting for GitHub run 42 to list artifact 99 twice consecutively/);
});
