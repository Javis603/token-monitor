import undici from 'undici';
import type { WebSocket } from 'undici';

export const cancelledUpload = Symbol('local session change');

// Keep one operation on the socket. Overlapping work uses HTTP so a slow
// ranking cannot block an upload, cancel it or take its reply.
export function createDesktopSession(url: string, direct: () => Promise<boolean>) {
  const endpoint = url.replace(/^http/, 'ws') + '/v1/session';
  let socket: WebSocket | undefined;
  let interrupt: ((local: boolean) => void) | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let lastUsed = 0;
  let retryAt = 0;

  function disconnect(local = true) {
    clearInterval(heartbeat);
    const old = socket;
    socket = undefined;
    if (!local) retryAt = Date.now() + 60_000 + Math.random() * 60_000;
    interrupt?.(local);
    old?.close();
  }

  function request(key: string, frame: string, signal: AbortSignal, current: () => boolean) {
    // A cold account check stays a single HTTP read.
    const upload = frame.startsWith('usage ');
    if (interrupt || (frame === 'me' && !socket) || Date.now() < retryAt || signal.aborted
      || Buffer.byteLength(frame) > (upload ? 192 * 1024 + 6 : 8192)) return;

    return new Promise<Response | undefined>((resolve, reject) => {
      let sent = false;
      let timer = setTimeout(fail, 2000);
      const cancel = () => disconnect();
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        if (socket) socket.onmessage = null;
        interrupt = undefined;
      }
      function interrupted(local: boolean) {
        finish();
        // An unacknowledged upload may have committed. Never repeat it over HTTP.
        if (upload && sent) reject(local ? cancelledUpload : new Error('Upload reply lost'));
        else resolve(undefined);
      }
      function fail() {
        if (interrupt === interrupted) disconnect(false);
      }
      function send(ws: WebSocket) {
        if (interrupt !== interrupted || socket !== ws) return;
        if (!current()) return cancel();
        if (ws.readyState !== 1) return fail();
        ws.onmessage = event => {
          if (interrupt !== interrupted) return;
          try {
            const { status, text, retry, control } = JSON.parse(String(event.data));
            if (!Number.isInteger(status) || typeof text !== 'string') return fail();
            const headers = new Headers();
            if (retry) headers.set('retry-after', retry);
            if (control) headers.set('cache-control', control);
            const response = new Response(text, { status, headers });
            finish();
            resolve(response);
          } catch { fail(); }
        };
        clearTimeout(timer);
        timer = setTimeout(fail, upload ? 10_000 : frame === 'me' ? 7500 : 2000);
        lastUsed = Date.now();
        sent = true;
        try { ws.send(frame); } catch { fail(); }
      }
      interrupt = interrupted;
      signal.addEventListener('abort', cancel, { once: true });
      // A cold public read goes straight to HTTP. Reserve the socket while
      // routing and opening it, without ever sending this read a second time.
      const warmup = !socket && !upload;
      if (warmup) resolve(undefined);
      direct().then(allowed => {
        if (interrupt !== interrupted) return;
        if (!allowed || !current()) return cancel();
        if (socket) return send(socket);
        const ws = socket = new undici.WebSocket(endpoint, { headers: { authorization: 'Bearer ' + key } });
        ws.onerror = ws.onclose = () => {
          if (socket === ws) disconnect(false);
        };
        ws.onopen = () => {
          if (socket !== ws) return;
          ws.onopen = null;
          lastUsed = Date.now();
          // Intermediaries can drop idle sockets after 60s. Protocol pings
          // keep the connection alive without waking the hibernating object.
          heartbeat = setInterval(async () => {
            // Cover a background upload interval, then let quiet devices go idle.
            if (socket !== ws || ws.readyState !== ws.OPEN || interrupt) return;
            if (Date.now() - lastUsed >= 30 * 60_000) return disconnect();
            // OS proxy settings can change without an App settings event.
            const allowed = await direct().catch(() => false);
            if (socket !== ws || ws.readyState !== ws.OPEN || interrupt) return;
            if (!allowed) return disconnect();
            undici.ping(ws);
          }, 45_000);
          heartbeat.unref();
          if (warmup) finish();
          else send(ws);
        };
      }).catch(fail);
    });
  }

  return { request, disconnect, get ready() { return socket?.readyState === 1 && !interrupt; } };
}
