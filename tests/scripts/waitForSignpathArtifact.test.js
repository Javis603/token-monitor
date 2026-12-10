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

test('a 403 with an unreadable error body still fails immediately', async () => {
  let reads = 0;
  await assert.rejects(waitForSignPathArtifact({
    ...options,
    fetchImpl: async () => {
      reads += 1;
      if (reads !== 1) return githubResponse(uploadedArtifact);
      return new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError('terminated')); }
      }), { status: 403 });
    }
  }), /HTTP 403/);
  assert.equal(reads, 1);
});

test('a rate-limited 403 resets the confirmation and resumes once the limit clears', async () => {
  for (const headers of [{ 'Retry-After': '0' }, {
    'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': '1'
  }]) {
    let reads = 0;
    await waitForSignPathArtifact({
      ...options,
      signal: AbortSignal.timeout(1_000),
      fetchImpl: async () => {
        reads += 1;
        if (reads === 2) return new Response(null, { status: 403, headers });
        return githubResponse(uploadedArtifact);
      }
    });
    assert.equal(reads, 4);
  }
});

test('the deadline stops polling before a rate-limit delay elapses', async () => {
  for (const blockedResponse of [
    new Response(null, { status: 429, headers: { 'Retry-After': '60' } }),
    new Response(null, { status: 403, headers: {
      'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(Math.ceil(Date.now() / 1000) + 60)
    } }),
    new Response(null, { status: 429, headers: {
      'Retry-After': '0',
      'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(Math.ceil(Date.now() / 1000) + 60)
    } }),
    Response.json({ message: 'You have exceeded a secondary rate limit.' }, { status: 403 }),
    new Response(null, { status: 429 })
  ]) {
    let reads = 0;
    await assert.rejects(waitForSignPathArtifact({
      ...options,
      signal: AbortSignal.timeout(30),
      fetchImpl: async () => ++reads === 1 ? blockedResponse : githubResponse(uploadedArtifact)
    }), /Timed out waiting for GitHub run 42/);
    assert.equal(reads, 1);
  }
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
