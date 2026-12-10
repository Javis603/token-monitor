// @ts-check
'use strict';

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const IPC_OPCODE = Object.freeze({
  HANDSHAKE: 0,
  FRAME: 1,
  CLOSE: 2,
  PING: 3,
  PONG: 4
});

const FLATPAK_APPS = Object.freeze([
  'com.discordapp.Discord',
  'com.discordapp.DiscordCanary',
  'com.discordapp.DiscordPTB',
  'dev.vencord.Vesktop'
]);

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_STALE_TIMEOUT_MS = 60_000;
const MAX_FRAME_BYTES = 4 * 1024 * 1024;

/**
 * @param {number} op
 * @param {unknown} payload
 * @returns {Buffer}
 */
function encodeFrame(op, payload) {
  const body = payload === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.allocUnsafe(8);
  header.writeUInt32LE(op, 0);
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

/**
 * @param {{ env?: NodeJS.ProcessEnv, realpathSync?: typeof fs.realpathSync }} [options]
 * @returns {string}
 */
function resolveTempDir(options = {}) {
  const env = options.env || process.env;
  const realpathSync = options.realpathSync || fs.realpathSync;
  const raw = env.XDG_RUNTIME_DIR || env.TMPDIR || env.TMP || env.TEMP || `${path.sep}tmp`;
  try {
    return realpathSync(raw);
  } catch {
    return raw;
  }
}

/**
 * @param {{ platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, existsSync?: typeof fs.existsSync, realpathSync?: typeof fs.realpathSync, socketPaths?: string[] }} [options]
 * @returns {string[]}
 */
function resolveCandidatePaths(options = {}) {
  if (Array.isArray(options.socketPaths)) return [...options.socketPaths];
  const platform = options.platform || process.platform;
  const existsSync = options.existsSync || fs.existsSync;

  if (platform === 'win32') {
    const pipes = [];
    for (let id = 0; id < 10; id += 1) pipes.push(`\\\\?\\pipe\\discord-ipc-${id}`);
    return pipes;
  }

  const tempDir = resolveTempDir(options);
  const dirs = [tempDir];
  if (platform === 'linux') {
    dirs.push(path.join(tempDir, 'snap.discord'));
    for (const appId of FLATPAK_APPS) {
      dirs.push(path.join(tempDir, 'app', appId));
    }
  }

  const paths = [];
  for (const dir of dirs) {
    for (let id = 0; id < 10; id += 1) {
      const candidate = path.join(dir, `discord-ipc-${id}`);
      if (existsSync(candidate)) paths.push(candidate);
    }
  }
  return paths;
}

/**
 * @param {string} socketPath
 * @returns {Promise<net.Socket>}
 */
function dialSocket(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    /** @param {Error} error */
    const onError = (error) => {
      socket.removeListener('connect', onConnect);
      socket.destroy();
      reject(error);
    };
    const onConnect = () => {
      socket.removeListener('error', onError);
      resolve(socket);
    };
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

/**
 * @param {Record<string, any>} activity
 * @returns {Record<string, any>}
 */
function formatActivity(activity) {
  /** @type {Record<string, any>} */
  const formatted = {
    type: activity.type ?? 0,
    created_at: Date.now(),
    instance: Boolean(activity.instance)
  };
  if (activity.details) formatted.details = activity.details;
  if (activity.state) formatted.state = activity.state;
  if (activity.startTimestamp || activity.endTimestamp) {
    /** @type {Record<string, number>} */
    const timestamps = {};
    if (activity.startTimestamp instanceof Date) timestamps.start = activity.startTimestamp.getTime();
    else if (typeof activity.startTimestamp === 'number') timestamps.start = activity.startTimestamp;
    if (activity.endTimestamp instanceof Date) timestamps.end = activity.endTimestamp.getTime();
    else if (typeof activity.endTimestamp === 'number') timestamps.end = activity.endTimestamp;
    formatted.timestamps = timestamps;
  }
  if (activity.largeImageKey || activity.smallImageKey || activity.largeImageText || activity.smallImageText) {
    /** @type {Record<string, string>} */
    const assets = {};
    if (activity.largeImageKey) assets.large_image = activity.largeImageKey;
    if (activity.largeImageText) assets.large_text = activity.largeImageText;
    if (activity.smallImageKey) assets.small_image = activity.smallImageKey;
    if (activity.smallImageText) assets.small_text = activity.smallImageText;
    formatted.assets = assets;
  }
  if (Array.isArray(activity.buttons) && activity.buttons.length > 0) {
    formatted.buttons = activity.buttons;
  }
  return formatted;
}

class DiscordIpcClient extends EventEmitter {
  /**
   * @param {{
   *   clientId: string,
   *   socketPaths?: string[],
   *   dial?: (socketPath: string) => Promise<import('node:stream').Duplex & { destroy: () => any, end: (cb?: () => void) => any, unref?: () => any, destroyed?: boolean }>,
   *   handshakeTimeoutMs?: number,
   *   requestTimeoutMs?: number,
   *   heartbeatIntervalMs?: number,
   *   staleTimeoutMs?: number
   * }} options
   */
  constructor(options) {
    super();
    this.clientId = String(options.clientId);
    this.socketPaths = options.socketPaths;
    this.dial = options.dial || dialSocket;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.staleTimeoutMs = options.staleTimeoutMs ?? DEFAULT_STALE_TIMEOUT_MS;

    /** @type {any} */
    this.socket = null;
    /** @type {Buffer} */
    this.buffer = Buffer.alloc(0);
    this.isReady = false;
    this.destroyed = false;
    this.disconnectedEmitted = false;
    /** @type {Map<string, { resolve: (value: any) => void, reject: (error: Error) => void, timer: NodeJS.Timeout }>} */
    this.pending = new Map();
    /** @type {NodeJS.Timeout | null} */
    this.heartbeatTimer = null;
    /** @type {NodeJS.Timeout | null} */
    this.staleTimer = null;
    /** @type {string | null} */
    this.heartbeatNonce = null;
    /** @type {((value?: any) => void) | null} */
    this.resolveHandshake = null;
    /** @type {((error: Error) => void) | null} */
    this.rejectHandshake = null;
    /** @type {NodeJS.Timeout | null} */
    this.handshakeTimer = null;
  }

  async login() {
    if (this.destroyed) throw new Error('Discord IPC client has been destroyed');
    const candidates = resolveCandidatePaths({ socketPaths: this.socketPaths });
    if (candidates.length === 0) throw new Error('Unable to find any Discord client');

    /** @type {any} */
    let connectedSocket = null;
    for (const candidate of candidates) {
      if (this.destroyed) throw new Error('Discord IPC client has been destroyed');
      try {
        connectedSocket = await this.dial(candidate);
        break;
      } catch {
        // Try the next Discord IPC pipe.
      }
    }
    if (!connectedSocket) throw new Error('Could not connect to Discord client');
    if (this.destroyed) {
      connectedSocket.destroy();
      throw new Error('Discord IPC client has been destroyed');
    }

    this.socket = connectedSocket;
    this.attachSocketListeners(connectedSocket);

    await new Promise((resolve, reject) => {
      this.resolveHandshake = resolve;
      this.rejectHandshake = reject;
      this.handshakeTimer = setTimeout(() => {
        this.failHandshake(new Error('Discord IPC handshake timed out'));
        this.closeSocket(false);
      }, this.handshakeTimeoutMs);
      this.handshakeTimer.unref?.();
      this.sendFrame(IPC_OPCODE.HANDSHAKE, { v: 1, client_id: this.clientId });
    });

    this.startHeartbeat();
  }

  /**
   * @param {Record<string, any>} activity
   * @param {number} [pid]
   */
  setActivity(activity, pid = process.pid) {
    return this.request('SET_ACTIVITY', {
      pid: pid ?? 0,
      activity: formatActivity(activity)
    });
  }

  /**
   * @param {number} [pid]
   */
  clearActivity(pid = process.pid) {
    return this.request('SET_ACTIVITY', { pid: pid ?? 0 });
  }

  /**
   * @param {string} cmd
   * @param {Record<string, any>} args
   */
  request(cmd, args) {
    if (!this.socket || !this.isReady || this.destroyed) {
      return Promise.reject(new Error('Discord IPC client is not connected'));
    }
    return new Promise((resolve, reject) => {
      const nonce = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(nonce);
        reject(new Error(`Discord IPC ${cmd} timed out`));
      }, this.requestTimeoutMs);
      timer.unref?.();
      this.pending.set(nonce, { resolve, reject, timer });
      this.sendFrame(IPC_OPCODE.FRAME, { cmd, args, nonce });
    });
  }

  destroy() {
    this.destroyed = true;
    this.failHandshake(new Error('Discord IPC client destroyed'));
    this.closeSocket(false);
  }

  /**
   * @param {net.Socket} socket
   */
  attachSocketListeners(socket) {
    socket.on('data', (chunk) => {
      this.handleChunk(chunk);
    });
    socket.on('error', (error) => {
      this.failHandshake(error instanceof Error ? error : new Error(String(error)));
      this.closeSocket(true);
    });
    socket.on('close', () => {
      this.failHandshake(new Error('Discord IPC connection closed before ready'));
      this.closeSocket(true);
    });
  }

  /**
   * @param {Buffer} chunk
   */
  handleChunk(chunk) {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 8) {
      const op = this.buffer.readUInt32LE(0);
      const length = this.buffer.readUInt32LE(4);
      if (length > MAX_FRAME_BYTES) {
        this.failHandshake(new Error('Discord IPC frame exceeded maximum size'));
        this.closeSocket(true);
        return;
      }
      if (this.buffer.length < 8 + length) return;
      const packet = this.buffer.subarray(8, 8 + length);
      this.buffer = this.buffer.subarray(8 + length);

      let parsed;
      try {
        parsed = JSON.parse(packet.toString('utf8'));
      } catch {
        continue;
      }

      this.handleFrame(op, parsed);
    }
  }

  /**
   * @param {number} op
   * @param {any} data
   */
  handleFrame(op, data) {
    if (op === IPC_OPCODE.FRAME) {
      if (data?.cmd === 'DISPATCH' && data?.evt === 'READY') {
        this.isReady = true;
        const resolve = this.resolveHandshake;
        this.clearHandshake();
        resolve?.();
        if (!this.destroyed) this.emit('ready', data.data);
        return;
      }
      const nonce = typeof data?.nonce === 'string' ? data.nonce : '';
      if (nonce && this.pending.has(nonce)) {
        const entry = this.pending.get(nonce);
        this.pending.delete(nonce);
        if (entry) {
          clearTimeout(entry.timer);
          if (data.evt === 'ERROR') {
            const message = data.data?.message || 'Discord IPC request failed';
            entry.reject(new Error(message));
          } else {
            entry.resolve(data.data);
          }
        }
      }
      return;
    }

    if (op === IPC_OPCODE.CLOSE) {
      const message = typeof data?.message === 'string' && data.message ? data.message : 'Closed by Discord';
      this.failHandshake(new Error(message));
      this.closeSocket(true);
      return;
    }

    if (op === IPC_OPCODE.PING) {
      this.sendFrame(IPC_OPCODE.PONG, data);
      return;
    }

    if (op === IPC_OPCODE.PONG) {
      if (this.heartbeatNonce !== null && data === this.heartbeatNonce) {
        this.resetStaleTimer();
      }
    }
  }

  startHeartbeat() {
    this.stopHeartbeat();
    if (this.heartbeatIntervalMs <= 0 || this.staleTimeoutMs <= 0) return;
    this.resetStaleTimer();
    this.heartbeatTimer = setInterval(() => {
      if (!this.socket || this.destroyed) return;
      this.heartbeatNonce = crypto.randomUUID();
      this.sendFrame(IPC_OPCODE.PING, this.heartbeatNonce);
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  resetStaleTimer() {
    if (this.staleTimer) clearTimeout(this.staleTimer);
    if (this.staleTimeoutMs <= 0) return;
    this.staleTimer = setTimeout(() => {
      this.closeSocket(true);
    }, this.staleTimeoutMs);
    this.staleTimer.unref?.();
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.staleTimer) {
      clearTimeout(this.staleTimer);
      this.staleTimer = null;
    }
    this.heartbeatNonce = null;
  }

  clearHandshake() {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    this.resolveHandshake = null;
    this.rejectHandshake = null;
  }

  /**
   * @param {Error} error
   */
  failHandshake(error) {
    const reject = this.rejectHandshake;
    this.clearHandshake();
    reject?.(error);
  }

  /**
   * @param {number} op
   * @param {unknown} payload
   */
  sendFrame(op, payload) {
    if (!this.socket || this.socket.destroyed) return;
    try {
      this.socket.write(encodeFrame(op, payload));
    } catch {
      // Socket close/error events drive cleanup and reconnect.
    }
  }

  /**
   * @param {boolean} emitDisconnect
   */
  closeSocket(emitDisconnect) {
    const wasReady = this.isReady;
    this.isReady = false;
    this.stopHeartbeat();
    this.buffer = Buffer.alloc(0);

    const socket = this.socket;
    this.socket = null;
    if (socket && !socket.destroyed) {
      socket.removeAllListeners();
      socket.on('error', () => {});
      if (emitDisconnect) {
        socket.destroy();
      } else {
        socket.unref?.();
        socket.end(() => {
          if (!socket.destroyed) socket.destroy();
        });
      }
    }

    if (this.pending.size > 0) {
      const error = new Error('Discord IPC connection closed');
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      this.pending.clear();
    }

    if (emitDisconnect && wasReady && !this.destroyed && !this.disconnectedEmitted) {
      this.disconnectedEmitted = true;
      this.emit('disconnected');
    }
  }
}

module.exports = {
  DiscordIpcClient,
  IPC_OPCODE,
  encodeFrame,
  formatActivity,
  resolveCandidatePaths
};
