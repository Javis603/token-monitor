import undici from 'undici';
import type { WebSocket } from 'undici';

type Request = {
  path: string; key: string; body?: string; signal: AbortSignal;
  canSend?: () => boolean;
};
type Finish = (reply?: Response, text?: string) => void;

// One connection for both windows and the uploader. Only requests that have
// not left this process can fall back to HTTP unconditionally.
export function createDesktopSession(url: string, direct: () => Promise<boolean>) {
  const endpoint = url.replace(/^http/, 'ws') + '/v1/session';
  let socket: WebSocket | undefined;
  let opening: Promise<boolean> | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let generation = 0;
  let seq = 0;
  let retryAt = 0;
  const pending = new Map<number, Finish>();
  // One completed public page for the other window. Keep the original
  // dispatch time and never extend the Worker's freshness on a hit.
  let page: { path: string; text: string; control: string; sent: number; ttl: number } | undefined;

  function invalidate() {
    page = undefined;
    // A reply already in flight must not repopulate the slot after a write.
    seq++;
  }

  function disconnect() {
    invalidate();
    generation++;
    clearInterval(heartbeat);
    const old = socket;
    socket = opening = undefined;
    for (const finish of pending.values()) finish();
    old?.close();
  }

  function failed(ws: WebSocket) {
    if (ws !== socket) return;
    // A sleeping machine or a deployment can disconnect many readers at once.
    retryAt = Date.now() + 60_000 + Math.random() * 60_000;
    disconnect();
  }

  function connect(key: string) {
    const ws = socket = new undici.WebSocket(endpoint, { headers: { authorization: 'Bearer ' + key } });
    return new Promise<boolean>(resolve => {
      const timeout = setTimeout(fail, 1000);
      function fail() {
        clearTimeout(timeout);
        failed(ws);
        resolve(false);
      }
      ws.onerror = ws.onclose = fail;
      ws.onopen = () => {
        if (socket !== ws) return fail();
        clearTimeout(timeout);
        heartbeat = setInterval(() => {
          if (ws.readyState === ws.OPEN) undici.ping(ws);
        }, 45_000);
        heartbeat.unref();
        resolve(true);
      };
      ws.onmessage = event => {
        if (ws !== socket) return;
        try {
          const { seq, status, text, control, retry } = JSON.parse(String(event.data));
          const finish = pending.get(seq);
          if (!finish) return; // Cancelled by the caller.
          if (typeof text !== 'string' || !Number.isInteger(status)) return fail();
          const headers = new Headers();
          if (control) headers.set('cache-control', control);
          if (retry) headers.set('retry-after', retry);
          finish(new Response(text, { status, headers }), text);
        } catch { fail(); }
      };
    });
  }

  async function request({ path, key, body, signal, canSend }: Request): Promise<Response | undefined> {
    if (Date.now() < retryAt || signal.aborted || (body && Buffer.byteLength(body) > 192 * 1024)) return;
    const current = generation;
    // Undici cannot use Chromium's proxy. Check the route before each send.
    let timer;
    try {
      const allowed = await Promise.race([direct(), new Promise(resolve => { timer = setTimeout(resolve, 1000, false); })]);
      if (current !== generation || signal.aborted || canSend?.() === false) return;
      if (!allowed) {
        disconnect();
        return;
      }
      opening ??= connect(key);
      if (!await opening) return;
    } catch {
      if (current === generation) disconnect();
      return;
    } finally {
      clearTimeout(timer);
    }
    const ws = socket;
    if (current !== generation || signal.aborted || ws?.readyState !== 1 || canSend?.() === false) return;

    const sent = Date.now();
    if (page?.path === path && sent >= page.sent) {
      const age = Math.ceil((sent - page.sent) / 1000);
      if (sent - page.sent < 5000 && age < page.ttl) return new Response(page.text, { headers: { 'cache-control': page.control, age: String(age) } });
    }
    page = undefined;
    const id = ++seq;
    const frame = JSON.stringify({ seq: id, path, body });
    if (frame.length > 512 * 1024) return;
    return new Promise<Response | undefined>((resolve, reject) => {
      const timeout = setTimeout(() => failed(ws), body ? 10_000 : 2000);
      const cancel = () => finish();
      function finish(reply?: Response, text?: string) {
        clearTimeout(timeout);
        pending.delete(id);
        signal.removeEventListener('abort', cancel);
        if (reply) {
          if (id === seq && reply.status === 200 && text && path.startsWith('/v1/board?') && !path.includes('refresh=1')) {
            const control = reply.headers.get('cache-control') || '';
            const ttl = Number(control.match(/^public, max-age=(\d+)(?:, stale-if-error=0)?$/)?.[1]);
            if (ttl > 0 && ttl <= 60) page = { path, text, control, sent, ttl };
          }
          return resolve(reply);
        }
        // A lost write reply leaves the batch unconfirmed. The uploader
        // already retries these with backoff and the original day hashes.
        if (body || signal.aborted) reject(new Error('Leaderboard session interrupted'));
        else resolve(undefined);
      }
      pending.set(id, finish);
      signal.addEventListener('abort', cancel, { once: true });
      try { ws.send(frame); } catch { failed(ws); }
    });
  }

  return { request, disconnect, invalidate };
}
