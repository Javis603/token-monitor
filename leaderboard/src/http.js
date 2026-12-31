export class HttpError extends Error {
  constructor(status, code, extra = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'access-control-allow-headers': 'authorization,content-type',
  'access-control-expose-headers': 'retry-after, age'
};

export function json(status, payload, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS, ...headers }
  });
}

export function errorResponse(error) {
  if (!(error instanceof HttpError)) {
    console.error(error);
    return json(500, { error: 'internal' });
  }
  const { retryAfter, allow } = error.extra;
  return json(error.status, { error: error.code, ...error.extra }, {
    ...(retryAfter ? { 'retry-after': String(retryAfter) } : {}),
    ...(allow ? { allow } : {}),
    ...(error.status === 401 ? { 'www-authenticate': 'Bearer' } : {})
  });
}

// One home or office owns a whole IPv6 /64, so its addresses count as one visitor.
export function networkOf(request) {
  const address = request.headers.get('cf-connecting-ip') || 'unknown';
  if (!address.includes(':')) return address;
  const [head, tail] = address.split('::').map(part => part.split(':').filter(Boolean));
  const groups = tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : head;
  return groups.slice(0, 4).map(group => group.replace(/^0+(?=.)/, '')).join(':');
}

/** For what is dear to do. By account, so changing address does not help. Absent in tests. */
export async function limitAccount(env, id) {
  if (env.ACCOUNT_LIMITER && !(await env.ACCOUNT_LIMITER.limit({ key: String(id) })).success) throw new HttpError(429, 'too_often', { retryAfter: 60 });
}

// Stops reading as soon as the limit is passed, whatever content-length claims.
export async function readJson(request, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body || []) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new HttpError(413, 'too_large');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(await new Blob(chunks).text());
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* reported below */ }
  throw new HttpError(400, 'invalid_json');
}

const hex = (buffer) => [...new Uint8Array(buffer)].map(byte => byte.toString(16).padStart(2, '0')).join('');

export async function sha256(text) {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

export async function hmac(secret, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)));
}

export function randomToken(bytes = 32) {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}

// Compares digests so the time taken says nothing about the secret.
export async function sameSecret(a, b) {
  return Boolean(a && b) && await sha256(a) === await sha256(b);
}

export function bearer(request) {
  return /^Bearer (\S+)$/.exec(request.headers.get('authorization') || '')?.[1] || '';
}
