'use strict';

const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { checkPublished } = require('../../scripts/engine/check-published');
const { createRegistry, parseManifest } = require('../../scripts/engine/oci');
const { assetName, TARGETS } = require('../../scripts/engine/targets');
const { MANIFEST, SIGNATURE, createManifest } = require('../../scripts/engine/verify-release');

const repository = 'Javis603/token-monitor';
const repo = 'javis603/token-monitor/tm-engine';
const base = '/v2/' + repo;
const hash = 'a'.repeat(64);
const revision = 'b'.repeat(40);
const title = 'org.opencontainers.image.title';
const image = 'application/vnd.oci.image.manifest.v1+json';
const empty = 'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a';
const credentials = { actor: 'test', token: 'actions-token' };

function digest(bytes) {
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex');
}

function distribution(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-dist-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  for (const target of TARGETS) fs.writeFileSync(path.join(dir, assetName(target)), target);
  const bytes = createManifest(dir, hash);
  fs.writeFileSync(path.join(dir, MANIFEST), bytes);
  fs.writeFileSync(path.join(dir, SIGNATURE), sign(null, bytes, privateKey));
  return { dir, key: publicKey };
}

async function listen(t, handle) {
  const failures = [];
  const server = http.createServer(async (req, res) => {
    try {
      await handle(req, res);
    } catch (error) {
      failures.push(error);
      res.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    assert.deepEqual(failures, []);
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function mockRegistry(t) {
  const state = { blobs: new Map(), tokens: [], puts: [], reads: [], heads: [], lookups: 0 };
  const cdn = await listen(t, (req, res) => {
    assert.equal(req.headers.authorization, undefined);
    const url = new URL(req.url, cdn);
    assert.equal(url.search, '?signed=true');
    const id = url.pathname.slice(1);
    state.reads.push(id);
    res.end(state.blobs.get(id));
  });
  const origin = await listen(t, async (req, res) => {
    const url = new URL(req.url, origin);
    const fail = (status, code) => res.writeHead(status).end(JSON.stringify({ errors: [{ code }] }));
    if (url.pathname === '/token') {
      assert.equal(req.method, 'GET');
      assert.equal(url.searchParams.get('service'), 'ghcr.io');
      state.tokens.push([req.headers.authorization, url.searchParams.get('scope')]);
      if (state.authError) return fail(...state.authError);
      return res.end(JSON.stringify({ token: 'registry-token' }));
    }
    assert.equal(req.headers.authorization, 'Bearer registry-token');
    if (req.method === 'GET' && url.pathname === base + '/manifests/engine-' + hash) {
      assert.equal(req.headers.accept, image);
      state.lookups++;
      if (state.empty404) return res.writeHead(404).end(state.empty404);
      if (state.transient?.length) {
        const next = state.transient.shift();
        if (next === 'disconnect') return req.socket.destroy();
        return fail(next, 'UNKNOWN');
      }
      if (state.lookupError) return fail(...state.lookupError);
      if (!state.manifest) return fail(404, 'MANIFEST_UNKNOWN');
      return res.writeHead(200, { 'Content-Type': image }).end(JSON.stringify(state.manifest));
    }
    if (req.method === 'HEAD' || req.method === 'GET') {
      const id = url.pathname.slice((base + '/blobs/').length);
      assert.equal(url.pathname, base + '/blobs/' + id);
      if (req.method === 'HEAD') state.heads.push(id);
      if (state.blobError) return fail(...state.blobError);
      if (!state.blobs.has(id)) return fail(404, 'BLOB_UNKNOWN');
      if (req.method === 'HEAD') return res.writeHead(200).end();
      return res.writeHead(state.reads.length % 2 ? 302 : 307, { Location: cdn + '/' + id + '?signed=true' }).end();
    }
    if (req.method === 'POST') {
      assert.equal(url.pathname, base + '/blobs/uploads/');
      const prefix = state.puts.length % 2 ? origin + base + '/blobs/uploads/' : '';
      return res.writeHead(202, { Location: state.location || prefix + 'session?_state=a%2fb%20c&x=1' }).end();
    }
    assert.equal(req.method, 'PUT');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    assert.equal(Number(req.headers['content-length']), bytes.length);
    if (url.pathname === base + '/manifests/engine-' + hash) {
      assert.equal(req.headers['content-type'], image);
      assert.equal(req.headers['if-none-match'], '*');
      assert.equal(state.manifest, undefined);
      state.manifest = JSON.parse(bytes);
      state.puts.push('manifest');
    } else {
      assert.equal(req.headers['content-type'], 'application/octet-stream');
      assert.equal(url.pathname, base + '/blobs/uploads/session');
      assert.ok(url.search.startsWith('?_state=a%2fb%20c&x=1&digest='));
      assert.deepEqual(url.searchParams.getAll('digest'), [digest(bytes)]);
      state.blobs.set(digest(bytes), bytes);
      state.puts.push(digest(bytes));
      if (state.race) state.manifest = {};
    }
    res.writeHead(201, { 'Docker-Content-Digest': digest(bytes) }).end();
  });
  const writer = createRegistry({ repository, origin, ...credentials, push: true });
  const reader = createRegistry({ repository, origin, ...credentials });
  const anonymous = createRegistry({ repository, origin });
  return { state, reader, writer, anonymous, ...distribution(t) };
}

test('publish and recheck all signed files through GHCR and anonymous redirected downloads', async t => {
  const { state, writer, reader, anonymous, dir, key } = await mockRegistry(t);
  assert.equal(await checkPublished(reader, hash, { key }), 'false');
  await writer.publish(dir, hash, revision, key);
  assert.equal(state.blobs.size, 11);
  assert.equal(state.blobs.get(empty).toString(), '{}');
  assert.equal(state.puts[0], empty);
  assert.equal(state.puts.at(-1), 'manifest');
  assert.deepEqual(state.heads, state.puts.slice(0, -1));
  const manifest = state.manifest;
  assert.equal(manifest.schemaVersion, 2);
  assert.equal(manifest.mediaType, image);
  assert.deepEqual(manifest.config, { mediaType: 'application/vnd.oci.empty.v1+json', size: 2, digest: empty });
  assert.deepEqual(manifest.annotations, {
    'org.opencontainers.image.source': 'https://github.com/' + repository,
    'org.opencontainers.image.revision': revision,
    'org.opencontainers.image.licenses': 'MIT AND Apache-2.0',
    [title]: 'Token Monitor Engine',
    'org.opencontainers.image.description': 'Token Monitor Rust collection engine (' + hash +
      ') — includes tokscale (MIT) and blob-decoder 0.2.2 adaptation (Apache-2.0)'
  });
  assert.equal(manifest.layers.length, 10);
  assert.deepEqual(manifest.layers.map(layer => layer.annotations[title]).sort(), fs.readdirSync(dir).sort());
  for (const layer of manifest.layers) {
    const name = layer.annotations[title];
    const bytes = fs.readFileSync(path.join(dir, name));
    assert.equal(layer.mediaType, name === MANIFEST ? 'application/json' : 'application/octet-stream');
    assert.equal(layer.size, bytes.length);
    assert.equal(layer.digest, digest(bytes));
  }
  assert.equal(await checkPublished(anonymous, hash, { key, requireExisting: true }), 'true');
  assert.deepEqual(state.reads, state.heads);
  const basic = 'Basic ' + Buffer.from('test:actions-token').toString('base64');
  assert.deepEqual(state.tokens, [
    [basic, 'repository:' + repo + ':pull'], [basic, 'repository:' + repo + ':pull,push'],
    [undefined, 'repository:' + repo + ':pull']
  ]);
  await writer.publish(dir, hash, revision, key);
  assert.equal(state.puts.length, 12);
  assert.equal(state.reads.length, 22);
});

test('deduplicates existing blobs and accepts an unknown repository on first publication', async t => {
  const { state, writer, dir, key } = await mockRegistry(t);
  state.blobs.set(empty, Buffer.from('{}'));
  state.lookupError = [404, 'NAME_UNKNOWN'];
  assert.equal(await checkPublished(writer, hash), 'false');
  await assert.rejects(checkPublished(writer, hash, { requireExisting: true }), /Missing GHCR/);
  delete state.lookupError;
  await writer.publish(dir, hash, revision, key);
  assert.equal(state.heads[0], empty);
  assert.equal(state.puts.includes(empty), false);
  assert.equal(state.puts.length, 11);
});

test('read-only planning defers ambiguous denial, only an authenticated absence permits publishing', async t => {
  const { state, writer, reader, dir, key } = await mockRegistry(t);
  state.authError = [403, 'DENIED'];
  assert.equal(await checkPublished(reader, hash, { deferDenied: true }), 'unknown');
  delete state.authError;
  state.lookupError = [401, 'UNAUTHORIZED'];
  assert.equal(await checkPublished(writer, hash, { deferDenied: true }), 'unknown');
  await assert.rejects(checkPublished(writer, hash, { deferDenied: true, requireExisting: true }), /HTTP 401/);
  for (const error of [[401, 'UNAUTHORIZED'], [403, 'DENIED'], [404, 'DENIED'], [429, 'TOOMANYREQUESTS'], [500, 'UNKNOWN']]) {
    state.lookupError = error;
    await assert.rejects(writer.publish(dir, hash, revision, key), new RegExp('HTTP ' + error[0]));
  }
  assert.deepEqual(state.puts, []);
});

test('local verification runs before network I/O and anonymous clients cannot publish', async t => {
  const { state, writer, anonymous, dir, key } = await mockRegistry(t);
  await assert.rejects(anonymous.publish(dir, hash, revision, key), /push scope/);
  fs.appendFileSync(path.join(dir, SIGNATURE), 'x');
  await assert.rejects(writer.publish(dir, hash, revision, key), /signature/);
  assert.equal(state.tokens.length, 0);
  assert.throws(() => createRegistry({ repository, push: true }), /credentials/);
});

test('rejects untrusted upload locations and tags appearing during upload', async t => {
  const { state, writer, dir, key } = await mockRegistry(t);
  state.location = 'https://untrusted.invalid/uploads/abc';
  await assert.rejects(writer.publish(dir, hash, revision, key), /origin/);
  state.location = null;
  state.race = true;
  await assert.rejects(writer.publish(dir, hash, revision, key), /OCI manifest/);
  assert.equal(state.puts.includes('manifest'), false);
});

test('requires exactly the ten unique file descriptors and the empty OCI config', async t => {
  const { state, writer, dir, key } = await mockRegistry(t);
  await writer.publish(dir, hash, revision, key);
  for (const mutate of [
    m => { m.schemaVersion = 1; },
    m => { m.mediaType = 'application/json'; },
    m => { delete m.artifactType; },
    m => { m.config.size++; },
    m => { m.config.digest = 'sha256:' + hash; },
    m => { m.layers.pop(); },
    m => { m.layers.push(m.layers[0]); },
    m => { m.layers[0] = m.layers[1]; },
    m => { m.layers[2].annotations[title] = '../evil'; },
    m => { m.layers[2].annotations[title] = 'latest.yml'; },
    m => { m.layers[2].digest = '../evil'; },
    m => { m.layers[2].size = -1; },
    m => { m.layers[2].mediaType = 'application/json'; }
  ]) {
    const manifest = structuredClone(state.manifest);
    mutate(manifest);
    assert.throws(() => parseManifest(Buffer.from(JSON.stringify(manifest))), /OCI/);
  }
  state.manifest.layers.pop();
  await assert.rejects(writer.publish(dir, hash, revision, key), /incomplete/);
  assert.equal(state.puts.length, 12);
});

test('missing, unreadable or corrupt blobs fail closed, including the config', async t => {
  const { state, writer, reader, dir, key } = await mockRegistry(t);
  await writer.publish(dir, hash, revision, key);
  state.blobError = [403, 'DENIED'];
  await assert.rejects(checkPublished(reader, hash, { key, deferDenied: true }), /blob download.*403/);
  delete state.blobError;
  const layer = state.manifest.layers[2];
  const bytes = state.blobs.get(layer.digest);
  state.blobs.set(layer.digest, Buffer.alloc(bytes.length));
  await assert.rejects(writer.publish(dir, hash, revision, key), /SHA-256/);
  state.blobs.set(layer.digest, Buffer.alloc(bytes.length + 1));
  await assert.rejects(checkPublished(reader, hash, { key }), /size limit/);
  state.blobs.delete(layer.digest);
  await assert.rejects(checkPublished(reader, hash, { key }), /blob download.*404/);
  state.blobs.delete(empty);
  await assert.rejects(checkPublished(reader, hash, { key }), /blob download.*404/);
  assert.equal(state.puts.length, 12);
});

test('recomputed OCI digests cannot substitute a different binary or signature', async t => {
  const { state, writer, reader, dir, key } = await mockRegistry(t);
  await writer.publish(dir, hash, revision, key);
  for (const [name, error] of [[assetName('win32-arm64'), /SHA-256/], [SIGNATURE, /signature/]]) {
    const layer = state.manifest.layers.find(layer => layer.annotations[title] === name);
    const modified = Buffer.alloc(layer.size);
    layer.digest = digest(modified);
    state.blobs.set(layer.digest, modified);
    await assert.rejects(checkPublished(reader, hash, { key, requireExisting: true }), error);
    await assert.rejects(writer.publish(dir, hash, revision, key), error);
  }
  assert.equal(state.puts.length, 12);
});

test('anonymous single-target pull requests exactly three blobs and verifies both digests', async t => {
  const { state, anonymous, writer, dir, key } = await mockRegistry(t);
  const target = 'win32-arm64';
  assert.equal(await anonymous.pullTarget(hash, target, key), null);
  await writer.publish(dir, hash, revision, key);
  const result = await anonymous.pullTarget(hash, target, key);
  assert.deepEqual(state.reads, [result.bytes, result.signature, result.binary].map(digest));
  assert.equal(result.binary.toString(), target);
  assert.deepEqual(state.tokens[0], [undefined, 'repository:' + repo + ':pull']);
  const layer = state.manifest.layers.find(entry => entry.annotations[title] === assetName(target));
  const modified = Buffer.alloc(layer.size);
  state.blobs.set(layer.digest, modified);
  await assert.rejects(anonymous.pullTarget(hash, target, key), /OCI blob size or SHA-256/);
  layer.digest = digest(modified);
  state.blobs.set(layer.digest, modified);
  await assert.rejects(anonymous.pullTarget(hash, target, key), /Signed SHA-256/);
  state.reads.length = 0;
  await assert.rejects(anonymous.pullTarget(hash, target, generateKeyPairSync('ed25519').publicKey), /signature/);
  assert.equal(state.reads.length, 2);
});

test('empty manifest 404s fail closed and transient reads retry at most twice', async t => {
  const { state, anonymous } = await mockRegistry(t);
  for (const body of [Buffer.alloc(0), '{"errors":[]}']) {
    state.empty404 = body;
    await assert.rejects(anonymous.getManifest(hash), /HTTP 404/);
  }
  delete state.empty404;
  state.transient = ['disconnect', 502];
  assert.equal(await anonymous.getManifest(hash), null);
  assert.equal(state.lookups, 5);
  state.lookupError = [503, 'UNKNOWN'];
  await assert.rejects(anonymous.getManifest(hash), /HTTP 503/);
  assert.equal(state.lookups, 8);
});
