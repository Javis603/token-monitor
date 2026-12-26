'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const http2 = require('node:http2');
const { createLiveActivitySender } = require('../shared/liveActivity');

const DEFAULT_BUNDLE_ID = 'com.javis.tokenmonitor.ios';

const base64url = (value) => Buffer.from(value).toString('base64url');

function normalizePrivateKey(value) {
  return String(value || '').replace(/\\n/g, '\n').trim();
}

function readPrivateKey({ privateKey, privateKeyFile } = {}) {
  const inline = normalizePrivateKey(privateKey);
  if (inline) return inline;
  const file = String(privateKeyFile || '').trim();
  if (!file) return '';
  try {
    return normalizePrivateKey(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return '';
  }
}

function createProviderToken({ keyID, teamID, privateKey, now = () => Date.now() }) {
  let cached;
  return () => {
    const issuedAt = Math.floor(now() / 1000);
    if (cached && issuedAt >= cached.issuedAt && issuedAt - cached.issuedAt < 50 * 60) return cached.value;
    const header = base64url(JSON.stringify({ alg: 'ES256', kid: keyID }));
    const payload = base64url(JSON.stringify({ iss: teamID, iat: issuedAt }));
    const unsigned = `${header}.${payload}`;
    const signer = crypto.createSign('SHA256');
    signer.update(unsigned);
    signer.end();
    const signature = signer.sign({
      key: privateKey,
      dsaEncoding: 'ieee-p1363'
    });
    const value = `${unsigned}.${base64url(signature)}`;
    cached = { issuedAt, value };
    return value;
  };
}

// A provider client has one APNs origin and signing identity. Multiplex its
// streams until APNs drains the session or the Hub shuts down.
function createHttp2Transport() {
  let current;
  function connect(origin) {
    const client = http2.connect(origin);
    const session = { client, active: 0 };
    const detach = () => { if (current === session) current = null; };
    client.once('goaway', detach);
    client.once('close', detach);
    // A connection error closes its streams, each of which settles below.
    client.on('error', detach);
    current = session;
    return session;
  }

  function close() {
    const session = current;
    current = null;
    session?.client.destroy();
  }

  function send(urlText, options) {
    return new Promise((resolve, reject) => {
      const url = new URL(urlText);
      const session = current && !current.client.closed && !current.client.destroyed
        ? current : connect(url.origin);
      let request;
      let settled = false;
      session.active++;
      const finish = (error, response) => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener('abort', abort);
        session.active--;
        if (error) {
          if (!session.active && current === session) close();
          else request?.destroy();
          reject(error);
        } else resolve(response);
      };
      const abort = () => finish(options.signal.reason || new Error('APNs request aborted'));
      if (options.signal?.aborted) return abort();
      options.signal?.addEventListener('abort', abort, { once: true });
      try {
        request = session.client.request({
          ':method': options.method || 'GET',
          ':path': url.pathname,
          ...options.headers
        });
        const chunks = [];
        let status = 500;
        request.setEncoding('utf8');
        request.on('response', headers => { status = Number(headers[':status'] || 500); });
        request.on('data', chunk => chunks.push(chunk));
        request.once('error', finish);
        request.once('close', () => finish(new Error('APNs stream closed before completion')));
        request.once('end', () => finish(null, {
          ok: status >= 200 && status < 300,
          status,
          async json() { return JSON.parse(chunks.join('') || '{}'); }
        }));
        request.end(options.body);
      } catch (error) {
        finish(error);
      }
    });
  }
  return { send, close };
}

function createLiveActivityPushClient({
  keyID,
  teamID,
  privateKey,
  privateKeyFile,
  bundleID = DEFAULT_BUNDLE_ID,
  environment = 'production',
  requestTimeoutMs = 10_000,
  requestImpl,
  now = () => Date.now(),
  logger = console
} = {}) {
  const transport = createHttp2Transport();
  const request = requestImpl ?? transport.send;
  const normalizedKeyID = String(keyID || '').trim();
  const normalizedTeamID = String(teamID || '').trim();
  const normalizedPrivateKey = readPrivateKey({ privateKey, privateKeyFile });
  const normalizedEnvironment = String(environment || '').trim().toLowerCase() === 'sandbox'
    ? 'sandbox'
    : 'production';
  const normalizedBundleID = String(bundleID || '').trim() || DEFAULT_BUNDLE_ID;
  const enabled = Boolean(normalizedKeyID && normalizedTeamID && normalizedPrivateKey);
  const token = enabled
    ? createProviderToken({
        keyID: normalizedKeyID,
        teamID: normalizedTeamID,
        privateKey: normalizedPrivateKey,
        now
      })
    : null;

  const send = createLiveActivitySender({
    enabled, environment: normalizedEnvironment, bundleID: normalizedBundleID,
    providerToken: token, fetchImpl: request, requestTimeoutMs, now, logger
  });
  return { enabled, send, close: transport.close };
}

function createLiveActivityPushClientFromEnv({ env = process.env, logger } = {}) {
  return createLiveActivityPushClient({
    keyID: env.TOKEN_MONITOR_APNS_KEY_ID,
    teamID: env.TOKEN_MONITOR_APNS_TEAM_ID,
    privateKey: env.TOKEN_MONITOR_APNS_PRIVATE_KEY,
    privateKeyFile: env.TOKEN_MONITOR_APNS_PRIVATE_KEY_FILE,
    bundleID: env.TOKEN_MONITOR_APNS_BUNDLE_ID || DEFAULT_BUNDLE_ID,
    environment: env.TOKEN_MONITOR_APNS_ENVIRONMENT || 'production',
    logger
  });
}

module.exports = {
  createLiveActivityPushClient,
  createLiveActivityPushClientFromEnv
};
