'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Duplex, PassThrough } = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');

const {
  DiscordIpcClient,
  IPC_OPCODE,
  encodeFrame,
  formatActivity,
  resolveCandidatePaths
} = require('../../src/electron/discordIpcClient');

function loadBuildPayload() {
  const filePath = path.join(__dirname, '..', '..', 'src', 'electron', 'discordRpc.js');
  const source = fs.readFileSync(filePath, 'utf8');
  const sandbox = {
    console,
    module: { exports: {} },
    require(name) {
      if (name === './discordIpcClient') return { DiscordIpcClient: class {} };
      if (name === '../shared/currency') return require('../../src/shared/currency');
      if (name === '../shared/compactTokens') return require('../../src/shared/compactTokens');
      if (name === '../shared/clientCatalog') return require('../../src/shared/clientCatalog');
      return require(name);
    },
    setTimeout,
    clearTimeout,
    Date
  };

  vm.runInNewContext(`${source}\nmodule.exports.__buildPayload = buildPayload;`, sandbox, { filename: filePath });
  return sandbox.module.exports.__buildPayload;
}

test('Discord Rich Presence uses Antigravity label and asset key', () => {
  const buildPayload = loadBuildPayload();
  const payload = buildPayload({
    periods: {
      today: {
        totalTokens: 12_345,
        costUsd: 0.125,
        clients: { antigravity: 12_345 }
      }
    }
  });

  assert.equal(payload.details, 'Antigravity · 12.3K tokens');
  assert.equal(payload.smallImageKey, 'antigravity');
  assert.equal(payload.smallImageText, 'Antigravity');
});

test('Discord Rich Presence uses Cline label and asset key', () => {
  const buildPayload = loadBuildPayload();
  const payload = buildPayload({
    periods: {
      today: {
        totalTokens: 12_345,
        costUsd: 0.125,
        clients: { cline: 12_345 }
      }
    }
  });

  assert.equal(payload.details, 'Cline · 12.3K tokens');
  assert.equal(payload.smallImageKey, 'cline');
  assert.equal(payload.smallImageText, 'Cline');
});

test('Discord Rich Presence follows localized compact token units', () => {
  const buildPayload = loadBuildPayload();
  const payload = buildPayload({
    periods: {
      today: {
        totalTokens: 15_000,
        costUsd: 0.125,
        clients: { claude: 15_000 }
      }
    }
  }, 'USD', 'localized', 'zh-TW');

  assert.equal(payload.details, 'Claude Code · 1.5萬 tokens');
});

test('Discord Rich Presence uses labels and asset keys for tracked clients', () => {
  const buildPayload = loadBuildPayload();
  for (const [client, label] of [['hermes', 'Hermes Agent'], ['kimi', 'Kimi'], ['qwen', 'Qwen'], ['grok', 'Grok Build'], ['copilot', 'GitHub Copilot']]) {
    const payload = buildPayload({
      periods: {
        today: {
          totalTokens: 12_345,
          costUsd: 0.125,
          clients: { [client]: 12_345 }
        }
      }
    });

    assert.equal(payload.details, `${label} · 12.3K tokens`);
    assert.equal(payload.smallImageKey, client);
    assert.equal(payload.smallImageText, label);
  }
});

test('Discord Rich Presence uses labels and asset keys for newer tracked clients', () => {
  const buildPayload = loadBuildPayload();
  for (const [client, label] of [['pi', 'Pi'], ['zed', 'Zed'], ['kilo', 'Kilo'], ['commandcode', 'Command Code'], ['mimo', 'Xiaomi MiMo'], ['zcode', 'ZCode'], ['kiro', 'Kiro'], ['codebuddy', 'CodeBuddy'], ['workbuddy', 'WorkBuddy'], ['reasonix', 'Reasonix'], ['dsh', 'DeepSeek Harness'], ['lmstudio', 'LM Studio']]) {
    const payload = buildPayload({
      periods: {
        today: {
          totalTokens: 12_345,
          costUsd: 0.125,
          clients: { [client]: 12_345 }
        }
      }
    });

    assert.equal(payload.details, `${label} · 12.3K tokens`);
    assert.equal(payload.smallImageKey, client);
    assert.equal(payload.smallImageText, label);
  }
});

test('Discord Rich Presence uses the Unsloth label and asset key', () => {
  const payload = loadBuildPayload()({
    periods: { today: { totalTokens: 12345, costUsd: 0, clients: { unsloth: 12345 } } }
  });
  assert.equal(payload.details, 'Unsloth · 12.3K tokens');
  assert.equal(payload.smallImageKey, 'unsloth');
  assert.equal(payload.smallImageText, 'Unsloth');
});

test('Discord Rich Presence formats today cost with selected currency', () => {
  const buildPayload = loadBuildPayload();
  const payload = buildPayload({
    periods: {
      today: {
        totalTokens: 12_345,
        costUsd: 1,
        clients: { codex: 12_345 }
      }
    }
  }, 'CNY');

  assert.equal(payload.state, '¥6.80 today');
});

test('Discord Rich Presence derives client labels and image keys from the catalog', () => {
  const { CLIENT_CATALOG } = require('../../src/shared/clientCatalog');
  const buildPayload = loadBuildPayload();
  for (const { id, label } of CLIENT_CATALOG) {
    const payload = buildPayload({
      periods: { today: { totalTokens: 100, costUsd: 0, clients: { [id]: 100 } } }
    });
    assert.equal(payload.details, `${label} · 100 tokens`, id);
    assert.equal(payload.smallImageKey, id);
    assert.equal(payload.smallImageText, label);
  }
});

test('Discord Rich Presence preserves non-catalog labels and omits unknown image keys', () => {
  const buildPayload = loadBuildPayload();
  const today = (id) => ({ periods: { today: { totalTokens: 100, costUsd: 0, clients: { [id]: 100 } } } });
  const gemini = buildPayload(today('gemini'));
  assert.equal(gemini.smallImageKey, 'gemini');
  assert.equal(gemini.smallImageText, 'Gemini CLI');
  const unknown = buildPayload(today('other-client'));
  assert.equal(unknown.details, 'other-client · 100 tokens');
  assert.equal(unknown.smallImageKey, undefined);
  const inheritedName = buildPayload(today('constructor'));
  assert.equal(inheritedName.details, 'constructor · 100 tokens');
  assert.equal(inheritedName.smallImageKey, undefined);
});

test('Discord IPC candidate paths cover Windows named pipes, macOS temp dirs, and Linux Snap/Flatpak paths', () => {
  const winPaths = resolveCandidatePaths({ platform: 'win32' });
  assert.equal(winPaths.length, 10);
  assert.equal(winPaths[0], '\\\\?\\pipe\\discord-ipc-0');
  assert.equal(winPaths[9], '\\\\?\\pipe\\discord-ipc-9');

  const macSocket = path.join('/tmp/tm-mac', 'discord-ipc-0');
  const macPaths = resolveCandidatePaths({
    platform: 'darwin',
    env: { TMPDIR: '/tmp/tm-mac' },
    realpathSync: (p) => p,
    existsSync: (p) => p === macSocket
  });
  assert.deepEqual(macPaths, [macSocket]);

  const flatpakSocket = path.join('/run/user/1000', 'app', 'com.discordapp.Discord', 'discord-ipc-2');
  const snapSocket = path.join('/run/user/1000', 'snap.discord', 'discord-ipc-1');
  const linuxPaths = resolveCandidatePaths({
    platform: 'linux',
    env: { XDG_RUNTIME_DIR: '/run/user/1000' },
    realpathSync: (p) => p,
    existsSync: (p) => p === flatpakSocket || p === snapSocket
  });
  assert.deepEqual(linuxPaths, [snapSocket, flatpakSocket]);
});

test('Discord IPC formatActivity maps Rich Presence fields to Discord wire schema', () => {
  const formatted = formatActivity({
    type: 0,
    details: 'Claude · 12.3K tokens',
    state: '$0.13 today',
    startTimestamp: 1700000000000,
    largeImageKey: 'logo',
    largeImageText: 'Token Monitor',
    smallImageKey: 'claude',
    smallImageText: 'Claude',
    buttons: [{ label: 'View on GitHub', url: 'https://github.com/Javis603/token-monitor' }]
  });
  assert.equal(formatted.type, 0);
  assert.equal(formatted.details, 'Claude · 12.3K tokens');
  assert.equal(formatted.state, '$0.13 today');
  assert.deepEqual(formatted.timestamps, { start: 1700000000000 });
  assert.deepEqual(formatted.assets, {
    large_image: 'logo',
    large_text: 'Token Monitor',
    small_image: 'claude',
    small_text: 'Claude'
  });
  assert.deepEqual(formatted.buttons, [{ label: 'View on GitHub', url: 'https://github.com/Javis603/token-monitor' }]);
});

function createMockDiscordIpcTransport() {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  const clientSocket = new Duplex({
    read() {},
    write(chunk, encoding, callback) {
      clientToServer.write(chunk, encoding, callback);
    },
    final(callback) {
      clientToServer.end(callback);
    }
  });
  serverToClient.on('data', (chunk) => clientSocket.push(chunk));
  serverToClient.on('end', () => clientSocket.push(null));

  const received = [];
  let nextActivityError = null;
  let buffer = Buffer.alloc(0);

  clientToServer.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 8) {
      const op = buffer.readUInt32LE(0);
      const len = buffer.readUInt32LE(4);
      if (buffer.length < 8 + len) break;
      const payload = JSON.parse(buffer.subarray(8, 8 + len).toString('utf8'));
      buffer = buffer.subarray(8 + len);
      received.push({ op, payload });

      if (op === IPC_OPCODE.HANDSHAKE) {
        // Split the READY frame mid-header and mid-body to exercise stream reassembly.
        const frame = encodeFrame(IPC_OPCODE.FRAME, {
          cmd: 'DISPATCH',
          evt: 'READY',
          data: { v: 1, user: { id: '42', username: 'tester' } }
        });
        serverToClient.write(frame.subarray(0, 5));
        serverToClient.write(frame.subarray(5, 19));
        serverToClient.write(frame.subarray(19));
      } else if (op === IPC_OPCODE.FRAME && payload.cmd === 'SET_ACTIVITY') {
        if (nextActivityError) {
          const message = nextActivityError;
          nextActivityError = null;
          serverToClient.write(encodeFrame(IPC_OPCODE.FRAME, {
            cmd: 'SET_ACTIVITY',
            evt: 'ERROR',
            nonce: payload.nonce,
            data: { code: 4000, message }
          }));
        } else {
          serverToClient.write(encodeFrame(IPC_OPCODE.FRAME, {
            cmd: 'SET_ACTIVITY',
            nonce: payload.nonce,
            data: payload.args.activity || null
          }));
        }
      }
    }
  });

  return {
    received,
    failNextActivity(message) { nextActivityError = message; },
    sendFromServer(op, payload) {
      serverToClient.write(encodeFrame(op, payload));
    },
    dial: async () => clientSocket
  };
}

test('DiscordIpcClient completes handshake, setActivity, clearActivity, ping/pong, and disconnect', async (t) => {
  const transport = createMockDiscordIpcTransport();

  const client = new DiscordIpcClient({
    clientId: '1507034330436862062',
    socketPaths: ['/mock/discord-ipc-0'],
    dial: transport.dial,
    heartbeatIntervalMs: 0,
    staleTimeoutMs: 0
  });
  t.after(() => client.destroy());

  let readyCount = 0;
  let disconnectedCount = 0;
  client.on('ready', () => { readyCount += 1; });
  client.on('disconnected', () => { disconnectedCount += 1; });

  await client.login();
  assert.equal(readyCount, 1);
  assert.deepEqual(transport.received[0], {
    op: IPC_OPCODE.HANDSHAKE,
    payload: { v: 1, client_id: '1507034330436862062' }
  });

  const result = await client.setActivity({
    type: 0,
    details: 'Codex · 10.0K tokens',
    state: '$0.25 today',
    largeImageKey: 'logo',
    smallImageKey: 'codex'
  }, 4321);
  assert.equal(result.details, 'Codex · 10.0K tokens');
  assert.equal(transport.received[1].op, IPC_OPCODE.FRAME);
  assert.equal(transport.received[1].payload.cmd, 'SET_ACTIVITY');
  assert.equal(transport.received[1].payload.args.pid, 4321);
  assert.equal(transport.received[1].payload.args.activity.assets.small_image, 'codex');

  transport.failNextActivity('rate limited');
  await assert.rejects(() => client.setActivity({ details: 'again' }, 4321), /rate limited/);

  await client.clearActivity(4321);
  const clearFrame = transport.received.at(-1);
  assert.equal(clearFrame.payload.cmd, 'SET_ACTIVITY');
  assert.deepEqual(clearFrame.payload.args, { pid: 4321 });

  transport.sendFromServer(IPC_OPCODE.PING, 'ping-123');
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(transport.received.at(-1), { op: IPC_OPCODE.PONG, payload: 'ping-123' });

  const disconnectedPromise = new Promise((resolve) => client.once('disconnected', resolve));
  transport.sendFromServer(IPC_OPCODE.CLOSE, { code: 4000, message: 'Closing' });
  await disconnectedPromise;
  assert.equal(disconnectedCount, 1);
});

test('toggling Discord RPC off and on during a pending login does not destroy the replacement client', async (t) => {
  const { EventEmitter } = require('node:events');
  const filePath = path.join(__dirname, '..', '..', 'src', 'electron', 'discordRpc.js');
  const source = fs.readFileSync(filePath, 'utf8');
  const instances = [];

  class FakeDiscordIpcClient extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.activities = [];
      this.loginPromise = new Promise((resolve, reject) => {
        this.resolveLogin = resolve;
        this.rejectLogin = reject;
      });
      instances.push(this);
    }

    login() { return this.loginPromise; }
    setActivity(payload) { this.activities.push(payload); return Promise.resolve(); }
    clearActivity() { return Promise.resolve(); }
    destroy() { this.destroyed = true; }
  }

  const sandbox = {
    console: { log() {} },
    module: { exports: {} },
    require(name) {
      if (name === './discordIpcClient') return { DiscordIpcClient: FakeDiscordIpcClient };
      if (name === '../shared/currency') return require('../../src/shared/currency');
      if (name === '../shared/compactTokens') return require('../../src/shared/compactTokens');
      if (name === '../shared/clientCatalog') return require('../../src/shared/clientCatalog');
      return require(name);
    },
    setTimeout,
    clearTimeout,
    Date
  };
  vm.runInNewContext(source, sandbox, { filename: filePath });
  const { startDiscordRpc, stopDiscordRpc } = sandbox.module.exports;
  t.after(() => stopDiscordRpc());

  startDiscordRpc();
  assert.equal(instances.length, 1);
  const first = instances[0];

  stopDiscordRpc();
  startDiscordRpc();
  assert.equal(instances.length, 2);
  const second = instances[1];

  second.emit('ready');
  second.resolveLogin();
  first.rejectLogin(new Error('Discord IPC client destroyed'));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(first.destroyed, true);
  assert.equal(second.destroyed, false);
  assert.equal(second.activities.length, 1);
});
