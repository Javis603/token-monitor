import undici from 'undici';
import type { WebSocket } from 'undici';

type Options = {
  direct: () => Promise<boolean>;
  reserveOpen: () => boolean;
  published: () => void;
};
type Upload = {
  key: string;
  body: string;
  notify: boolean;
  signal: AbortSignal;
};

// The desktop service serializes uploads across both windows.
export function createChannel(url: string, { direct, reserveOpen, published }: Options) {
  const endpoint = url.replace(/^http/, 'ws') + '/v1/socket';
  let socket: WebSocket | undefined;
  let opening: Promise<boolean> | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let generation = 0;
  let seq = 0;
  let waitingFor = 0;
  let retryAt = 0;
  let pending: { id: number; notify: boolean; finish: (response?: Response) => void } | undefined;

  function disconnect() {
    generation++;
    clearInterval(heartbeat);
    const old = socket;
    socket = opening = undefined;
    waitingFor = 0;
    pending?.finish();
    old?.close();
  }

  function connect(key: string) {
    const ws = socket = new undici.WebSocket(endpoint, { headers: { authorization: 'Bearer ' + key } });
    return new Promise<boolean>(resolve => {
      const timeout = setTimeout(failed, 2000);
      function failed() {
        clearTimeout(timeout);
        if (ws === socket) {
          // Reconnect on demand. Never spin against an offline or older service.
          retryAt = Date.now() + 60_000 + Math.random() * 30_000;
          disconnect();
        }
        resolve(false);
      }
      ws.onerror = ws.onclose = failed;
      ws.onopen = () => {
        if (ws !== socket) return failed();
        clearTimeout(timeout);
        heartbeat = setInterval(() => {
          if (ws.readyState === ws.OPEN) undici.ping(ws);
        }, 20_000);
        heartbeat.unref();
        resolve(true);
      };
      ws.onmessage = event => {
        if (ws !== socket) return;
        try {
          const message = JSON.parse(String(event.data));
          if (message.published) {
            if (message.published === waitingFor) {
              waitingFor = 0;
              published();
            }
            return;
          }
          if (!pending || message.seq !== pending.id) return;
          const headers = new Headers();
          if (message.retry) headers.set('retry-after', message.retry);
          const response = Response.json(message.data, { status: message.status, headers });
          if (pending.notify && response.ok && message.data.changedDays > 0) waitingFor = message.seq;
          pending.finish(response);
        } catch { failed(); }
      };
    });
  }

  // Resolve the current proxy before each dispatch, including on a warm socket.
  async function prepare(key: string, current: number, signal: AbortSignal) {
    let timer;
    try {
      const allowed = await Promise.race([direct(), new Promise(resolve => { timer = setTimeout(resolve, 1000, false); })]);
      if (current !== generation) return false;
      if (!allowed) {
        disconnect();
        return false;
      }
      if (signal.aborted || (!opening && !reserveOpen())) return false;
      opening ??= connect(key);
      return await opening;
    } catch {
      if (current === generation) disconnect();
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  // HTTP fallback is safe only before dispatch. If the reply is lost, the
  // service's existing backoff retries the unconfirmed usage.
  async function upload({ key, body, notify, signal }: Upload): Promise<Response | undefined> {
    if (Date.now() < retryAt || Buffer.byteLength(body) > 192 * 1024) return;
    const current = generation;
    if (!await prepare(key, current, signal) || current !== generation || signal.aborted
      || socket?.readyState !== undici.WebSocket.OPEN) return;
    const ws = socket;
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(expired, 4000);
      function expired() {
        if (ws === socket) disconnect();
      }
      function finish(response?: Response) {
        clearTimeout(timeout);
        signal.removeEventListener('abort', expired);
        pending = undefined;
        if (response) resolve(response);
        else reject(new Error('Leaderboard upload interrupted'));
      }
      pending = { id, finish, notify };
      signal.addEventListener('abort', expired, { once: true });
      try { ws.send(JSON.stringify({ seq: id, key, body, notify })); }
      catch { expired(); }
    });
  }

  return { upload, disconnect };
}
