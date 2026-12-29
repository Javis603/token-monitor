import { DurableObject } from 'cloudflare:workers';
import { rebuildBoards } from './boards.js';
import { answer } from './index.js';

// One shared publication clock. Each connection represents one signed-in
// desktop, not a list of pages or windows. Keep its upload key out of storage.
export class RankingRoom extends DurableObject {
  fetch(request) {
    const [client, server] = Object.values(new globalThis.WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ ip: request.headers.get('cf-connecting-ip') });
    return new Response(null, { status: 101, webSocket: client });
  }

  // Hibernating sockets need an explicit reply to the peer's close frame.
  webSocketClose(socket, code, reason) {
    this.waiting?.delete(socket);
    if (code === 1006) return;
    if (code === 1005) socket.close(1000);
    else socket.close(code, reason);
  }

  async webSocketMessage(socket, frame) {
    if (typeof frame !== 'string' || frame.length > 512 * 1024) return socket.close(1009, 'frame too large');
    let message;
    try { message = JSON.parse(frame); } catch { return socket.close(1007, 'invalid JSON'); }
    const { seq, key, body, notify } = message ?? {};
    if (!Number.isSafeInteger(seq) || typeof key !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(key)
      || typeof body !== 'string') return socket.close(1008, 'invalid upload');

    // This socket only accepts usage. All reads stay on HTTP and Workers Cache.
    const { ip } = socket.deserializeAttachment();
    const request = new Request('https://leaderboard.invalid/v1/usage', {
      method: 'POST', body,
      headers: { 'cf-connecting-ip': ip || 'unknown', authorization: 'Bearer ' + key }
    });
    const response = await answer(request, this.env, this.ctx);
    const data = await response.json();
    if (socket.readyState !== 1) return;
    if (response.ok && notify === true && data.changedDays > 0) {
      socket.serializeAttachment({ ip, pending: seq, at: Date.now() });
      this.waiting?.add(socket);
    }
    socket.send(JSON.stringify({ seq, status: response.status, data, retry: response.headers.get('retry-after') }));
  }

  async publish() {
    const started = Date.now();
    await rebuildBoards(this.env, started);
    // Restore pending notices from attachments once after hibernation. A warm
    // room need not visit every idle desktop on each minute's publication.
    const candidates = this.waiting ?? this.ctx.getWebSockets();
    this.waiting = new Set();
    for (const socket of candidates) {
      if (socket.readyState !== 1) continue;
      const { ip, pending, at } = socket.deserializeAttachment();
      if (!pending) continue;
      // An upload that finished during this build might have missed its scan.
      if (at >= started) {
        this.waiting.add(socket);
        continue;
      }
      socket.serializeAttachment({ ip });
      socket.send(JSON.stringify({ published: pending }));
    }
  }
}
