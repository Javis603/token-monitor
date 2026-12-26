import { createLiveActivitySender } from './shared/liveActivity.js';

const DEFAULT_BUNDLE_ID = 'com.javis.tokenmonitor.ios';

function base64urlBytes(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64urlJSON(value) {
  return base64urlBytes(new TextEncoder().encode(JSON.stringify(value)));
}

function pemBytes(value) {
  const base64 = String(value || '')
    .replace(/\\n/g, '\n')
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s/g, '');
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function createLiveActivityPushClient({
  env,
  fetchImpl = fetch,
  requestTimeoutMs = 10_000,
  now = () => Date.now(),
  logger = console
} = {}) {
  const keyID = String(env?.TOKEN_MONITOR_APNS_KEY_ID || '').trim();
  const teamID = String(env?.TOKEN_MONITOR_APNS_TEAM_ID || '').trim();
  const privateKey = String(env?.TOKEN_MONITOR_APNS_PRIVATE_KEY || '').trim();
  const bundleID = String(
    env?.TOKEN_MONITOR_APNS_BUNDLE_ID || DEFAULT_BUNDLE_ID
  ).trim();
  const environment = String(env?.TOKEN_MONITOR_APNS_ENVIRONMENT || 'production')
    .trim()
    .toLowerCase() === 'sandbox' ? 'sandbox' : 'production';
  const enabled = Boolean(keyID && teamID && privateKey && typeof fetchImpl === 'function');
  let signingKeyPromise;
  let cachedToken;

  async function signingKey() {
    if (!signingKeyPromise) {
      signingKeyPromise = crypto.subtle.importKey(
        'pkcs8',
        pemBytes(privateKey),
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['sign']
      );
    }
    return signingKeyPromise;
  }

  async function signToken(issuedAt) {
    const header = base64urlJSON({ alg: 'ES256', kid: keyID });
    const payload = base64urlJSON({ iss: teamID, iat: issuedAt });
    const unsigned = `${header}.${payload}`;
    // Web Crypto already returns the raw r||s pair that ES256 expects.
    const signature = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      await signingKey(),
      new TextEncoder().encode(unsigned)
    );
    return `${unsigned}.${base64urlBytes(new Uint8Array(signature))}`;
  }

  function providerToken() {
    const issuedAt = Math.floor(now() / 1000);
    if (cachedToken && issuedAt >= cachedToken.issuedAt && issuedAt - cachedToken.issuedAt < 50 * 60) {
      return cachedToken.value;
    }
    // The first batch may contain multiple devices. Share the pending signature.
    const value = signToken(issuedAt).catch(error => {
      if (cachedToken?.value === value) cachedToken = null;
      throw error;
    });
    cachedToken = { issuedAt, value };
    return value;
  }

  const send = createLiveActivitySender({
    enabled, environment, bundleID, providerToken, fetchImpl, requestTimeoutMs, now, logger
  });
  return { enabled, send };
}

export { createLiveActivityPushClient };
