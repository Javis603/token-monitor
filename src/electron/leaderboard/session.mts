import undici from 'undici';
import type { WebSocket } from 'undici';

export const cancelledUpload = Symbol('local session change');

// One outstanding private operation. A concurrent account check uses HTTP,
// so it cannot hold up an upload or cancel one by timing out.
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

  function request(key: string, body: string | undefined, signal: AbortSignal, current: () => boolean) {
    // Only an upload opens a socket. A cold account check stays a single HTTP read.
    if (interrupt || (!body && !socket) || Date.now() < retryAt || signal.aborted
      || (body && Buffer.byteLength(body) > 192 * 1024)) return;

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
        if (body && sent) reject(local ? cancelledUpload : new Error('Upload reply lost'));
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
            const { status, text, retry } = JSON.parse(String(event.data));
            if (!Number.isInteger(status) || typeof text !== 'string') return fail();
            const response = new Response(text, { status, headers: retry ? { 'retry-after': retry } : {} });
            finish();
            resolve(response);
          } catch { fail(); }
        };
        clearTimeout(timer);
        timer = setTimeout(fail, body ? 10_000 : 7500);
        lastUsed = Date.now();
        sent = true;
        try { ws.send(body ? 'usage ' + body : 'me'); } catch { fail(); }
      }
      interrupt = interrupted;
      signal.addEventListener('abort', cancel, { once: true });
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
          // Intermediaries can drop idle sockets after 60s. Protocol pings
          // keep the connection alive without waking the hibernating object.
          heartbeat = setInterval(() => {
            // Cover a background upload interval, then let quiet devices go idle.
            if (socket !== ws || ws.readyState !== ws.OPEN) return;
            if (Date.now() - lastUsed >= 30 * 60_000 && !interrupt) disconnect();
            else undici.ping(ws);
          }, 45_000);
          heartbeat.unref();
          send(ws);
        };
      }).catch(fail);
    });
  }

  return { request, disconnect };
}
