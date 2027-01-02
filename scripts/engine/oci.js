// @ts-check
'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TARGETS, assetName } = require('./targets');
const { MANIFEST, SIGNATURE, sha256, verifyManifest, verifyRelease } = require('./verify-release');

const IMAGE = 'application/vnd.oci.image.manifest.v1+json';
const ARTIFACT = 'application/vnd.token-monitor.engine.v1';
const BINARY = 'application/octet-stream';
const TITLE = 'org.opencontainers.image.title';
const CONFIG = Buffer.from('{}');
const EMPTY = descriptor(CONFIG, 'application/vnd.oci.empty.v1+json');
const FILES = [MANIFEST, SIGNATURE, ...TARGETS.map(assetName)];
const MAX_METADATA = 1024 * 1024;
const MAX_BINARY = 256 * 1024 * 1024;

/** @typedef {{digest: string, size: number, mediaType: string}} Descriptor */
/** @typedef {Descriptor & {annotations: Record<string, string>}} Layer */
/** @typedef {import('node:crypto').KeyObject} PublicKey */

/** @param {Buffer} bytes */
function digest(bytes) {
  return 'sha256:' + sha256(bytes);
}

/** @param {Buffer} bytes @param {string} mediaType */
function descriptor(bytes, mediaType) {
  return { mediaType, digest: digest(bytes), size: bytes.length };
}

/** @param {string} name */
function mediaType(name) {
  return name === MANIFEST ? 'application/json' : BINARY;
}

/** @param {string} hash */
function tag(hash) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid engine hash');
  return 'engine-' + hash;
}

/** @param {string} repository @param {string} revision @param {string} hash @param {Layer[]} layers */
function imageManifest(repository, revision, hash, layers) {
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('Invalid source revision');
  return Buffer.from(JSON.stringify({
    schemaVersion: 2, mediaType: IMAGE, artifactType: ARTIFACT, config: EMPTY, layers,
    annotations: {
      'org.opencontainers.image.source': 'https://github.com/' + repository,
      'org.opencontainers.image.revision': revision,
      'org.opencontainers.image.licenses': 'MIT AND Apache-2.0',
      [TITLE]: 'Token Monitor Engine',
      'org.opencontainers.image.description': 'Token Monitor Rust collection engine (' + hash +
        ') — includes tokscale (MIT) and blob-decoder 0.2.2 adaptation (Apache-2.0)'
    }
  }));
}

/** @param {Buffer} bytes @param {string} source */
function parseJson(bytes, source) {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('Invalid JSON from ' + source);
  }
}

/** @param {Buffer} bytes @returns {Map<string, Layer>} */
function parseManifest(bytes) {
  const image = parseJson(bytes, 'OCI manifest');
  const config = image?.config;
  if (image?.schemaVersion !== 2 || image.mediaType !== IMAGE || image.artifactType !== ARTIFACT ||
      config?.mediaType !== EMPTY.mediaType || config.digest !== EMPTY.digest || config.size !== EMPTY.size ||
      !Array.isArray(image.layers) || image.layers.length !== FILES.length) {
    throw new Error('Unexpected or incomplete engine OCI manifest');
  }
  const layers = new Map();
  for (const layer of image.layers) {
    const name = layer?.annotations?.[TITLE];
    if (!FILES.includes(name) || layers.has(name) || layer.mediaType !== mediaType(name) ||
        typeof layer.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(layer.digest) ||
        !Number.isSafeInteger(layer.size) || layer.size < 1 ||
        layer.size > (name === MANIFEST || name === SIGNATURE ? MAX_METADATA : MAX_BINARY)) {
      throw new Error('Invalid or duplicate engine OCI layer');
    }
    layers.set(name, layer);
  }
  return layers;
}

// Bound downloads even when the registry omits Content-Length or redirects to a CDN.
/** @param {Response} response @param {number} limit */
async function readBytes(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing registry response body');
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks, size);
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new Error('Registry response exceeds size limit');
    }
    chunks.push(value);
  }
}

// An unreadable package can be private or not yet created. Only the read-only
// planning step may defer this decision to a fresh, write-scoped lookup.
class LookupDenied extends Error {}

/** @param {Response} response @param {string} operation @param {number} status
 * @param {string[]} [missing] */
async function expectStatus(response, operation, status, missing = []) {
  if (response.status === status) return true;
  // Never include redirect URLs, response bodies or authorization headers in CI logs.
  const message = 'GHCR ' + operation + ' failed with HTTP ' + response.status;
  if (![401, 403, 404].includes(response.status)) {
    await response.body?.cancel();
    throw new Error(message);
  }
  const body = response.body ? await readBytes(response, MAX_METADATA) : null;
  const errors = body?.length ? parseJson(body, message)?.errors : [];
  if (!Array.isArray(errors)) throw new Error(message);
  const codes = errors.map(entry => entry?.code);
  if (response.status === 404 && missing.length && (codes.length > 0 || operation === 'blob lookup') &&
      codes.every(code => missing.includes(code))) return false;
  if ((operation === 'token exchange' || operation === 'manifest lookup') &&
      (response.status === 401 || response.status === 403) &&
      codes.length && codes.every(code => code === 'UNAUTHORIZED' || code === 'DENIED')) {
    throw new LookupDenied(message);
  }
  throw new Error(message);
}

/** @param {URL} url @param {RequestInit} [options] */
async function request(url, options = {}) {
  const retries = ['GET', 'HEAD'].includes(options.method || 'GET') ? 2 : 0;
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, { ...options, redirect: 'manual', signal: AbortSignal.timeout(120000) });
      if (response.status < 500 || attempt === retries) return response;
      await response.body?.cancel();
    } catch (error) {
      if (attempt === retries) throw error;
    }
    await delay(200 * (attempt + 1));
  }
}

/** @param {Response} response @param {URL} base */
function location(response, base) {
  const target = response.headers.get('location');
  if (!target) throw new Error('Missing registry Location');
  const url = new URL(target, base);
  const loopback = base.hostname === '127.0.0.1' && url.hostname === '127.0.0.1' && url.protocol === 'http:';
  if (url.username || url.password || (url.protocol !== 'https:' && !loopback)) {
    throw new Error('Unsafe registry Location');
  }
  return url;
}

/**
 * Credentials are opt-in. Local consumers can pull public packages anonymously.
 * @param {{repository: string, actor?: string, token?: string, push?: boolean, origin?: string}} options
 */
function createRegistry({ repository, actor, token, push = false, origin = 'https://ghcr.io' }) {
  if (!repository || !/^[\w-]+\/[\w-]+(?:\.[\w-]+)*$/.test(repository)) throw new Error('Invalid GitHub repository');
  if ((push || token || actor) && (!actor || !token)) throw new Error('Missing GitHub credentials');
  const repo = repository.toLowerCase() + '/tm-engine';
  const base = new URL('/v2/' + repo + '/', origin);

  async function authenticate() {
    const url = new URL('/token', base);
    url.searchParams.set('service', 'ghcr.io');
    url.searchParams.set('scope', 'repository:' + repo + (push ? ':pull,push' : ':pull'));
    const headers = new Headers();
    if (token) headers.set('Authorization', 'Basic ' + Buffer.from(actor + ':' + token).toString('base64'));
    const response = await request(url, { headers });
    await expectStatus(response, 'token exchange', 200);
    const auth = parseJson(await readBytes(response, MAX_METADATA), 'GHCR token exchange');
    const bearer = auth.token || auth.access_token;
    if (typeof bearer !== 'string' || !bearer) throw new Error('Missing registry token');
    return 'Bearer ' + bearer;
  }

  /** @type {Promise<string> | undefined} */
  let authorization;
  /** @param {URL} url @param {RequestInit} [options] */
  async function authorized(url, options = {}) {
    if (url.origin !== base.origin) throw new Error('Unexpected registry origin');
    const headers = new Headers(options.headers);
    headers.set('Authorization', await (authorization ??= authenticate()));
    return request(url, { ...options, headers });
  }

  /** @param {string} hash */
  async function getManifest(hash) {
    const response = await authorized(new URL('manifests/' + tag(hash), base), { headers: { Accept: IMAGE } });
    if (!await expectStatus(response, 'manifest lookup', 200, ['NAME_UNKNOWN', 'MANIFEST_UNKNOWN'])) return null;
    const bytes = await readBytes(response, MAX_METADATA);
    const expected = response.headers.get('docker-content-digest');
    if (expected && digest(bytes) !== expected) throw new Error('OCI manifest digest mismatch');
    return parseManifest(bytes);
  }

  /** @param {Descriptor} entry */
  async function getBlob(entry) {
    let url = new URL('blobs/' + entry.digest, base);
    let response = await authorized(url);
    for (let hops = 0; [302, 307].includes(response.status) && hops < 5; hops++) {
      await response.body?.cancel();
      url = location(response, url);
      // Signed CDN URLs carry their own credentials. Never forward a bearer token.
      response = url.origin === base.origin ? await authorized(url) : await request(url);
    }
    await expectStatus(response, 'blob download', 200);
    const bytes = await readBytes(response, entry.size);
    if (bytes.length !== entry.size || digest(bytes) !== entry.digest) throw new Error('OCI blob size or SHA-256 mismatch');
    return bytes;
  }

  /** @param {string} hash @param {string} target @param {PublicKey} [key] */
  async function pullTarget(hash, target, key) {
    const asset = assetName(target);
    const layers = await getManifest(hash);
    if (!layers) return null;
    /** @param {string} name */
    const download = name => getBlob(/** @type {Layer} */ (layers.get(name)));
    const bytes = await download(MANIFEST);
    const signature = await download(SIGNATURE);
    const manifest = verifyManifest(bytes, signature, hash, key);
    const binary = await download(asset);
    if (sha256(binary) !== manifest.targets[target].sha256) throw new Error('Signed SHA-256 mismatch for ' + target);
    return { bytes, signature, binary };
  }

  /** @param {string} hash @param {PublicKey} [key] */
  async function checkPublished(hash, key) {
    const layers = await getManifest(hash);
    if (!layers) return false;
    await getBlob(EMPTY);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-oci-'));
    try {
      for (const [name, layer] of layers) fs.writeFileSync(path.join(dir, name), await getBlob(layer), { flag: 'wx' });
      verifyRelease(dir, hash, key);
      return true;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /** @param {URL} url @param {Buffer} bytes @param {string} type */
  async function put(url, bytes, type) {
    const headers = new Headers({ 'Content-Type': type, 'Content-Length': String(bytes.length) });
    // Request create-only semantics as an additional guard. The workflow also
    // serializes writers because registries may ignore HTTP preconditions.
    if (type === IMAGE) headers.set('If-None-Match', '*');
    const response = await authorized(url, {
      method: 'PUT', headers, body: new Uint8Array(bytes)
    });
    await expectStatus(response, 'upload', 201);
    await response.body?.cancel();
    const expected = response.headers.get('docker-content-digest');
    if (expected && digest(bytes) !== expected) throw new Error('Registry upload digest mismatch');
  }

  /** @param {Descriptor} entry @param {Buffer} bytes */
  async function upload(entry, bytes) {
    const head = await authorized(new URL('blobs/' + entry.digest, base), { method: 'HEAD' });
    if (await expectStatus(head, 'blob lookup', 200, ['BLOB_UNKNOWN', 'NAME_UNKNOWN'])) return;
    const start = new URL('blobs/uploads/', base);
    const response = await authorized(start, { method: 'POST' });
    await expectStatus(response, 'start upload', 202);
    await response.body?.cancel();
    const url = location(response, start);
    // Keep any signed upload state byte-for-byte, including its percent encoding.
    url.search += (url.search ? '&' : '?') + 'digest=' + encodeURIComponent(entry.digest);
    await put(url, bytes, BINARY);
  }

  /** @param {string} dir @param {string} hash @param {string} revision @param {PublicKey} [key] */
  async function publish(dir, hash, revision, key) {
    if (!push) throw new Error('Publishing requires push scope');
    /** @type {Map<string, Buffer>} */
    const snapshot = new Map();
    verifyRelease(dir, hash, key, snapshot);
    const files = Array.from(snapshot, ([name, bytes]) => ({
      bytes, layer: { ...descriptor(bytes, mediaType(name)), annotations: { [TITLE]: name } }
    }));
    const manifest = imageManifest(repository, revision, hash, files.map(file => file.layer));
    parseManifest(manifest); // Enforce the same layer and size limits before uploading.
    const url = new URL('manifests/' + tag(hash), base);
    if (await checkPublished(hash, key)) return;
    await upload(EMPTY, CONFIG);
    for (const file of files) await upload(file.layer, file.bytes);
    // Blob uploads take time. Never replace a package that appeared in between.
    if (!await checkPublished(hash, key)) await put(url, manifest, IMAGE);
  }

  return { getManifest, getBlob, pullTarget, checkPublished, publish };
}

module.exports = { createRegistry, LookupDenied, parseManifest };
