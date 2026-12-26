import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const TIMEOUT_MS = 5 * 60_000;

type SignInOptions = {
  url: string;
  source: string;
  /** Today, or '' to include past usage. */
  since: string;
  /** The earlier date shown in the preview for a returning member. */
  resume?: { account: string; since: string };
  /** Devices the account leaves out from now on, and those it includes again. */
  leaveOut: string[];
  include: string[];
  fetch: typeof fetch;
  openExternal: (url: string) => Promise<unknown> | void;
  language: string;
  signal: AbortSignal;
  timeoutMs?: number;
};

const loginError = (code: string) => Object.assign(new Error(`Leaderboard sign-in: ${code}`), { code });

/**
 * Opens the browser and waits on 127.0.0.1 for the one-time code (RFC 8252). The
 * random state decides which callback counts: every local process can reach the port.
 * The browser ends on the service's own page, once it is known whether joining worked.
 * Gives the upload key and the membership it is for. The service follows the choices from the first use of that key.
 */
export async function signIn({ url, source, since, resume, leaveOut, include, fetch: request, openExternal, language, signal, timeoutMs = TIMEOUT_MS }: SignInOptions): Promise<{ key: string; account: string; since: string }> {
  const state = crypto.randomBytes(24).toString('base64url');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const stop = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const server = http.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    const received = new Promise<{ code: string; answer: http.ServerResponse }>((resolve, reject) => {
      server.on('request', (incoming, response) => {
        // Not new URL(): it throws on some paths, and any page can send this port a request.
        const [path, query] = String(incoming.url).split('?');
        const answers = new URLSearchParams(query);
        const code = answers.get('code');
        if (code && incoming.method === 'GET' && path === '/callback' && answers.get('state') === state) resolve({ code, answer: response });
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
        body: JSON.stringify({ code, verifier, since, resume, leaveOut, include }), signal: stop
      });
      const { key, account, since: start } = response.ok ? await response.json() : {};
      joined = /^[a-f0-9]{64}$/.test(key) && typeof account === 'string'
        && (start === since || (resume?.account === account && start === resume.since));
      if (!joined) throw loginError('rejected');
      return { key, account, since: start };
    } finally {
      // Without its parameters /login says to start again from the App.
      const location = `${url}/${joined ? 'joined' : 'login'}?${new URLSearchParams({ lang: language })}`;
      await new Promise<void>(resolve => {
        // The page may have been closed meanwhile.
        if (answer.destroyed) return resolve();
        answer.once('close', () => resolve());
        answer.writeHead(302, { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' }).end();
      });
    }
  } finally {
    server.close();
    // The browser may keep its connection open, which would hold close() back.
    server.closeAllConnections();
  }
}
