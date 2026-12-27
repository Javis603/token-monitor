import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const TIMEOUT_MS = 5 * 60_000;

type SignInOptions = {
  url: string;
  source: string;
  /** Devices the account leaves out from now on, and those it includes again. */
  leaveOut: string[];
  include: string[];
  /** Remove this computer's former ID only on the original membership. */
  retire?: { source: string; account: string };
  /** A peer-only preview may restore access, never enroll another membership. */
  recoverAccount?: string;
  checkDevices: () => Promise<void>;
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
export async function signIn({ url, source, leaveOut, include, retire, recoverAccount, checkDevices, fetch: request, openExternal, language, signal, timeoutMs = TIMEOUT_MS }: SignInOptions): Promise<{ key: string; account: string }> {
  const state = crypto.randomBytes(24).toString('base64url');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const stop = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  // An embedded Hub read can outlive the whole sign-in. Stop waiting for it on
  // cancellation or timeout, without letting a late result resume this attempt.
  stop.throwIfAborted();
  let abort!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(stop.reason);
    stop.addEventListener('abort', abort, { once: true });
  });
  const server = http.createServer();
  try {
    await Promise.race([checkDevices(), interrupted]);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    const received = new Promise<{ code: string; answer: http.ServerResponse }>(resolve => {
      server.on('request', (incoming, response) => {
        // Not new URL(): it throws on some paths, and any page can send this port a request.
        const [path, query] = String(incoming.url).split('?');
        const answers = new URLSearchParams(query);
        const code = answers.get('code');
        if (code && incoming.method === 'GET' && path === '/callback' && answers.get('state') === state) resolve({ code, answer: response });
        else response.writeHead(404, { connection: 'close' }).end();
      });
    });
    stop.throwIfAborted();
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const params = new URLSearchParams({ port: String(port), state, challenge, source, lang: language });
    // Keep the membership ID out of the browser URL and its history.
    if (recoverAccount) params.set('recover', '1');
    await Promise.race([openExternal(`${url}/login?${params}`), interrupted]);
    const { code, answer } = await Promise.race([received, interrupted]);
    let joined = false;
    try {
      // Sync may have changed the device list while the browser was open.
      await Promise.race([checkDevices(), interrupted]);
      stop.throwIfAborted();
      const response = await request(`${url}/v1/token`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
        body: JSON.stringify({ code, verifier, leaveOut, include, retire, recoverAccount }), signal: stop
      });
      const { key = '', account = '' } = response.ok ? await response.json() : {};
      joined = /^[a-f0-9]{64}$/.test(key) && (!recoverAccount || account === recoverAccount);
      if (!joined) throw loginError('rejected');
      return { key, account: String(account) };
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
  } catch (cause) {
    if (stop.aborted) throw loginError(signal.aborted ? 'cancelled' : 'timeout');
    throw cause;
  } finally {
    stop.removeEventListener('abort', abort);
    server.close();
    // The browser may keep its connection open, which would hold close() back.
    server.closeAllConnections();
  }
}
