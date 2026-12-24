// @ts-check
'use strict';

const crypto = require('node:crypto');
const http = require('node:http');

const TIMEOUT_MS = 5 * 60_000;

/** @param {string} code */
const loginError = (code) => Object.assign(new Error(`Leaderboard sign-in: ${code}`), { code });

/**
 * Opens the browser and waits on 127.0.0.1 for the one-time code (RFC 8252). The
 * random state decides which callback counts: every local process can reach the port.
 * The browser ends on the service's own page, once it is known whether joining worked.
 *
 * @param {{
 *   url: string, source: string, fetch: typeof fetch,
 *   openExternal: (url: string) => Promise<unknown> | void,
 *   language: string,
 *   signal: AbortSignal, timeoutMs?: number
 * }} options
 * @returns {Promise<{ key: string, account: string }>} the upload key, and the membership it is for
 */
async function signIn({ url, source, fetch: request, openExternal, language, signal, timeoutMs = TIMEOUT_MS }) {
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
    /** @type {Promise<{ code: string, answer: http.ServerResponse }>} */
    const received = new Promise((resolve, reject) => {
      server.on('request', (incoming, response) => {
        // Not new URL(): it throws on some paths, and any page can send this port a request.
        const [path, query] = String(incoming.url).split('?');
        const answers = new URLSearchParams(query);
        const code = answers.get('code');
        const accepted = incoming.method === 'GET' && path === '/callback' && answers.get('state') === state && Boolean(code);
        if (accepted) resolve({ code: /** @type {string} */ (code), answer: response });
        else response.writeHead(404, { connection: 'close' }).end();
      });
      const abort = () => reject(loginError(signal.aborted ? 'cancelled' : 'timeout'));
      if (stop.aborted) abort();
      else stop.addEventListener('abort', abort, { once: true });
    });
    received.catch(() => {});
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    await openExternal(`${url}/login?${new URLSearchParams({ port: String(port), state, challenge, source, lang: language })}`);
    const { code, answer } = await received;
    let joined = false;
    try {
      const response = await request(`${url}/v1/token`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
        body: JSON.stringify({ code, verifier }), signal: stop
      });
      const { key = '', account = '' } = response.ok ? await response.json() : {};
      joined = /^[a-f0-9]{64}$/.test(key);
      if (!joined) throw loginError('rejected');
      return { key, account: String(account) };
    } finally {
      // Without its parameters /login says to start again from the App.
      const location = `${url}/${joined ? 'joined' : 'login'}?${new URLSearchParams({ lang: language })}`;
      await new Promise(resolve => {
        // The page may have been closed meanwhile.
        if (answer.destroyed) return resolve(undefined);
        answer.once('close', resolve);
        answer.writeHead(302, { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' }).end();
      });
    }
  } finally {
    server.close();
    // The browser may keep its connection open, which would hold close() back.
    server.closeAllConnections();
  }
}

module.exports = { signIn };
