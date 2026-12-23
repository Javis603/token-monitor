// @ts-check
'use strict';

const crypto = require('node:crypto');
const http = require('node:http');

const TIMEOUT_MS = 5 * 60_000;

/** @param {string} code */
const loginError = (code) => Object.assign(new Error(`Leaderboard sign-in: ${code}`), { code });

/** @param {string} value */
const escapeHtml = (value) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

/** @param {{ title: string, body: string }} text */
const callbackPage = ({ title, body }) => `<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Token Monitor</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.6 system-ui,sans-serif}main{width:min(26rem,calc(100vw - 3rem))}h1{font-size:1.5rem;margin:0 0 .5rem}</style>
<main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></main></html>`;

/**
 * Opens the browser and waits on 127.0.0.1 for the one-time code (RFC 8252). The
 * random state decides which callback counts: every local process can reach the port.
 *
 * @param {{
 *   url: string, source: string, fetch: typeof fetch,
 *   openExternal: (url: string) => Promise<unknown> | void,
 *   pageText: { title: string, body: string }, language: string,
 *   signal: AbortSignal, timeoutMs?: number
 * }} options
 * @returns {Promise<string>} the upload key
 */
async function signIn({ url, source, fetch: request, openExternal, pageText, language, signal, timeoutMs = TIMEOUT_MS }) {
  const state = crypto.randomBytes(24).toString('base64url');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const stop = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const server = http.createServer();
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(undefined));
    });
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    /** @type {Promise<string>} */
    const received = new Promise((resolve, reject) => {
      server.on('request', (incoming, response) => {
        const target = new URL(incoming.url || '/', 'http://127.0.0.1');
        const code = target.searchParams.get('code');
        const accepted = incoming.method === 'GET' && target.pathname === '/callback'
          && target.searchParams.get('state') === state && Boolean(code);
        response.writeHead(accepted ? 200 : 404, {
          'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close',
          'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'"
        });
        response.end(accepted ? callbackPage(pageText) : '');
        if (accepted) resolve(/** @type {string} */ (code));
      });
      const abort = () => reject(loginError(signal.aborted ? 'cancelled' : 'timeout'));
      if (stop.aborted) abort();
      else stop.addEventListener('abort', abort, { once: true });
    });
    received.catch(() => {});
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    await openExternal(`${url}/login?${new URLSearchParams({ port: String(port), state, challenge, source, lang: language })}`);
    const code = await received;
    const response = await request(`${url}/v1/token`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
      body: JSON.stringify({ code, verifier }), signal: stop
    });
    const key = response.ok ? (await response.json()).key : '';
    if (!/^[a-f0-9]{64}$/.test(key)) throw loginError('rejected');
    return key;
  } finally {
    server.close();
    // The browser may keep its connection open, which would hold close() back.
    server.closeAllConnections();
  }
}

module.exports = { signIn };
