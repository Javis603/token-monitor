'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const { codexCommandCandidates, codexCommandSourceDetail, createLimitsCollector, fetchCodexLimits, mapCodexRateLimitsToProvider } = require('../../src/shared/limits/collector');
const { codexAccountKey, hashAccountKey } = require('../../src/shared/providers/codex/auth');

function dirent(name, directory = true) {
  return {
    name,
    isDirectory: () => directory
  };
}

test('Codex command candidates include legacy and ChatGPT-bundled macOS apps', () => {
  const legacy = '/Applications/Codex.app/Contents/Resources/codex';
  const currentChatgpt = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
  const chatgpt = '/Applications/ChatGPT.app/Contents/Resources/codex';
  const candidates = codexCommandCandidates({}, 'darwin');

  assert.deepEqual(candidates.slice(0, 3), [legacy, currentChatgpt, chatgpt]);
  assert.equal(candidates.at(-1), 'codex');
  assert.equal(codexCommandSourceDetail(legacy, 'darwin'), 'app');
  assert.equal(codexCommandSourceDetail(currentChatgpt, 'darwin'), 'app');
  assert.equal(codexCommandSourceDetail(chatgpt, 'darwin'), 'app');
});

test('Codex command candidates preserve an explicit command override on macOS', () => {
  assert.deepEqual(
    codexCommandCandidates({ TOKEN_MONITOR_CODEX_COMMAND: '/custom/codex' }, 'darwin'),
    ['/custom/codex']
  );
});

test('Codex command candidates include Microsoft Store app installs on Windows', () => {
  const programFiles = 'C:\\Program Files';
  const appxDir = path.win32.join(programFiles, 'WindowsApps');
  const oldAppxPackage = 'OpenAI.Codex_26.601.2237.0_x64__2p2nqsd0c76g0';
  const appxPackage = 'OpenAI.Codex_26.602.4764.0_x64__2p2nqsd0c76g0';
  const expectedResourceCli = path.win32.join(appxDir, appxPackage, 'app', 'resources', 'codex.exe');
  const expectedAppExe = path.win32.join(appxDir, appxPackage, 'app', 'Codex.exe');
  const oldAppExe = path.win32.join(appxDir, oldAppxPackage, 'app', 'Codex.exe');

  const candidates = codexCommandCandidates({
    ProgramFiles: programFiles,
    APPDATA: 'C:\\Users\\Javis\\AppData\\Roaming'
  }, 'win32', {
    readdirSync: (dir) => {
      assert.equal(dir, appxDir);
      return [dirent(oldAppxPackage), dirent(appxPackage), dirent('Other.App_1.0.0_x64__id')];
    }
  });

  assert.equal(candidates.includes(expectedResourceCli), true);
  assert.equal(candidates.includes(expectedAppExe), true);
  assert.ok(candidates.indexOf(expectedResourceCli) < candidates.indexOf(expectedAppExe));
  assert.ok(candidates.indexOf(expectedResourceCli) < candidates.indexOf(oldAppExe));
});

test('Codex command candidates include app-managed local binaries on Windows', () => {
  const localAppData = 'C:\\Users\\Javis\\AppData\\Local';
  const localBin = path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin');
  const packageBin = path.win32.join(
    localAppData,
    'Packages',
    'OpenAI.Codex_2p2nqsd0c76g0',
    'LocalCache',
    'Local',
    'OpenAI',
    'Codex',
    'bin'
  );
  const expectedLocal = path.win32.join(localBin, 'codex.exe');
  const expectedLocalVersioned = path.win32.join(localBin, '716dda49c14d31a0', 'codex.exe');
  const expectedPackage = path.win32.join(packageBin, 'codex.exe');
  const expectedAlias = path.win32.join(localAppData, 'Microsoft', 'WindowsApps', 'codex.exe');
  const impossibleNodeCandidate = path.win32.join(localBin, 'node.exe', 'codex.exe');
  const impossibleCodexExeCandidate = path.win32.join(localBin, 'codex.exe', 'codex.exe');

  const candidates = codexCommandCandidates({
    LOCALAPPDATA: localAppData
  }, 'win32', {
    readdirSync: (dir) => {
      if (dir === localBin) {
        return [
          dirent('716dda49c14d31a0'),
          dirent('codex.exe', false),
          dirent('node.exe', false),
          dirent('rg.exe', false)
        ];
      }
      if (dir === path.win32.join(localAppData, 'Packages')) {
        return [dirent('OpenAI.Codex_2p2nqsd0c76g0'), dirent('Other.App')];
      }
      if (dir === packageBin) return [];
      return [];
    }
  });

  assert.equal(candidates.includes(expectedLocal), true);
  assert.equal(candidates.includes(expectedLocalVersioned), true);
  assert.equal(candidates.includes(expectedPackage), true);
  assert.equal(candidates.includes(impossibleNodeCandidate), false);
  assert.equal(candidates.includes(impossibleCodexExeCandidate), false);
  assert.ok(candidates.indexOf(expectedLocal) < candidates.indexOf(expectedAlias));
});

test('Codex command source detail separates app-managed binaries from CLI commands', () => {
  assert.equal(
    codexCommandSourceDetail('C:\\Users\\Javis\\AppData\\Local\\OpenAI\\Codex\\bin\\codex.exe', 'win32'),
    'app'
  );
  assert.equal(
    codexCommandSourceDetail('C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.602.4764.0_x64__id\\app\\resources\\codex.exe', 'win32'),
    'app'
  );
  assert.equal(
    codexCommandSourceDetail('C:\\Users\\Javis\\AppData\\Roaming\\npm\\codex.cmd', 'win32'),
    'cli'
  );
  assert.equal(codexCommandSourceDetail('codex.cmd', 'win32'), 'cli');
  assert.equal(codexCommandSourceDetail('/Applications/Codex.app/Contents/Resources/codex', 'darwin'), 'app');
});

test('Codex provider preserves source detail for renderer labels', () => {
  const provider = mapCodexRateLimitsToProvider({
    account: { email: 'user@example.com', planType: 'plus' },
    rateLimits: {
      primary: {
        usedPercent: 12,
        resetsAt: '2026-06-01T00:00:00Z',
        windowDurationMins: 300
      }
    }
  }, {
    source: 'rpc',
    sourceDetail: 'app',
    updatedAt: '2026-06-01T00:00:00Z'
  });

  assert.equal(provider.source, 'rpc');
  assert.equal(provider.sourceDetail, 'app');
  assert.equal(provider.accountEmail, 'user@example.com');
});

test('Codex provider reads quota windows from alternate rate limit ids', () => {
  const provider = mapCodexRateLimitsToProvider({
    account: { email: 'user@example.com', planType: 'plus' },
    rateLimits: { planType: 'plus' },
    rateLimitsByLimitId: {
      'gpt-5.4': {
        primary: {
          usedPercent: 10,
          resetsAt: '2026-06-01T05:00:00Z',
          windowDurationMins: 300
        },
        secondary: {
          usedPercent: 25,
          resetsAt: '2026-06-07T00:00:00Z',
          windowDurationMins: 10080
        }
      }
    }
  }, {
    source: 'rpc',
    sourceDetail: 'app',
    updatedAt: '2026-06-01T00:00:00Z'
  });

  assert.equal(provider.status, 'ok');
  assert.deepEqual(provider.windows.map((window) => window.kind), ['session', 'weekly']);
  assert.equal(provider.windows[0].remainingPercent, 90);
  assert.equal(provider.windows[1].remainingPercent, 75);
});

test('Codex provider classifies additional quota windows by their actual duration', () => {
  const provider = mapCodexRateLimitsToProvider({
    account: { email: 'user@example.com', planType: 'plus' },
    rateLimits: {
      primary: { usedPercent: 10, windowDurationMins: 300 }
    },
    rateLimitsByLimitId: {
      'some-quota': {
        limitName: 'Some quota',
        primary: { usedPercent: 20, windowDurationMins: 60 },
        secondary: { usedPercent: 30, windowDurationMins: 1_440 }
      }
    }
  }, {
    source: 'rpc',
    sourceDetail: 'app',
    updatedAt: '2026-06-01T00:00:00Z'
  });

  assert.deepEqual(provider.windows.map((window) => [window.kind, window.label, window.limitId, window.additional, window.windowMinutes]), [
    ['session', '', 'codex', undefined, 300],
    ['session', 'Some quota', 'some-quota', true, 60],
    ['daily', 'Some quota', 'some-quota', true, 1_440]
  ]);
});

test('Codex provider does not guess between conflicting alternate rate limit ids', () => {
  const snapshots = {
    'gpt-5.4': {
      primary: {
        usedPercent: 1,
        resetsAt: '2026-06-01T05:00:00Z',
        windowDurationMins: 300
      },
      secondary: {
        usedPercent: 0,
        resetsAt: '2026-06-08T00:00:00Z',
        windowDurationMins: 10080
      }
    },
    'gpt-5.4-mini': {
      primary: {
        usedPercent: 100,
        resetsAt: '2026-06-01T02:00:00Z',
        windowDurationMins: 300
      },
      secondary: {
        usedPercent: 100,
        resetsAt: '2026-06-03T00:00:00Z',
        windowDurationMins: 10080
      }
    }
  };

  for (const entries of [Object.entries(snapshots), Object.entries(snapshots).reverse()]) {
    const provider = mapCodexRateLimitsToProvider({
      account: { email: 'user@example.com', planType: 'plus' },
      rateLimits: { planType: 'plus' },
      rateLimitsByLimitId: Object.fromEntries(entries)
    }, {
      source: 'rpc',
      sourceDetail: 'app',
      updatedAt: '2026-06-01T00:00:00Z'
    });

    assert.equal(provider.status, 'ok');
    assert.deepEqual(provider.windows, []);
  }
});

test('Codex provider keeps agreed alternate windows without inheriting conflicting metadata', () => {
  const window = {
    usedPercent: 10,
    resetsAt: '2026-06-01T05:00:00Z',
    windowDurationMins: 300
  };
  const provider = mapCodexRateLimitsToProvider({
    account: { email: 'user@example.com' },
    rateLimitsByLimitId: {
      'gpt-5.4': {
        planType: 'plus',
        primary: window,
        rateLimitResetCredits: { availableCount: 2 }
      },
      'gpt-5.4-mini': {
        planType: 'team',
        primary: { ...window },
        rateLimitResetCredits: { availableCount: 3 }
      }
    }
  }, {
    source: 'rpc',
    sourceDetail: 'app',
    updatedAt: '2026-06-01T00:00:00Z'
  });

  assert.equal(provider.status, 'ok');
  assert.equal(provider.windows[0].remainingPercent, 90);
  assert.equal(provider.accountLabel, '');
  assert.equal(provider.resetCredits, null);
});

test('Codex provider preserves alternate metadata when every bucket agrees', () => {
  const window = {
    usedPercent: 10,
    resetsAt: '2026-06-01T05:00:00Z',
    windowDurationMins: 300
  };
  const provider = mapCodexRateLimitsToProvider({
    account: { email: 'user@example.com' },
    rateLimitsByLimitId: {
      'gpt-5.4': {
        planType: 'Plus',
        primary: window,
        rateLimitResetCredits: { availableCount: 2 }
      },
      'gpt-5.4-mini': {
        plan_type: 'plus',
        primary: { ...window },
        rate_limit_reset_credits: { available_count: 2 }
      }
    }
  }, {
    source: 'rpc',
    sourceDetail: 'app',
    updatedAt: '2026-06-01T00:00:00Z'
  });

  assert.equal(provider.accountLabel, 'Plus');
  assert.equal(provider.resetCredits.availableCount, 2);
});

test('Codex provider keeps successful empty quota reads as ok', () => {
  const provider = mapCodexRateLimitsToProvider({
    account: { email: 'user@example.com', planType: 'plus' },
    rateLimits: { planType: 'plus' },
    rateLimitsByLimitId: {}
  }, {
    source: 'rpc',
    sourceDetail: 'app',
    updatedAt: '2026-06-01T00:00:00Z'
  });

  assert.equal(provider.status, 'ok');
  assert.equal(provider.accountLabel, 'Plus');
  assert.deepEqual(provider.windows, []);
});

test('Codex provider supports managed-account source detail', () => {
  const provider = mapCodexRateLimitsToProvider({
    account: { email: 'managed@example.com', planType: 'plus' },
    rateLimits: {
      primary: {
        usedPercent: 8,
        resetsAt: '2026-06-01T00:00:00Z',
        windowDurationMins: 300
      }
    }
  }, {
    source: 'rpc',
    sourceDetail: 'managed',
    accountKey: 'sha256:managed',
    updatedAt: '2026-06-01T00:00:00Z'
  });

  assert.equal(provider.sourceDetail, 'managed');
  assert.equal(provider.accountKey, 'sha256:managed');
  assert.equal(provider.accountEmail, 'managed@example.com');
});

test('Codex provider classifies a 30-day primary window as a Monthly billing lane', () => {
  const provider = mapCodexRateLimitsToProvider({
    rateLimits: {
      planType: 'free',
      primary: {
        usedPercent: 0,
        resetsAt: '2026-07-01T00:00:00Z',
        windowDurationMins: 30 * 24 * 60
      }
    }
  }, {
    source: 'rpc',
    sourceDetail: 'managed',
    updatedAt: '2026-06-01T00:00:00Z'
  });

  assert.equal(provider.accountLabel, 'Free');
  assert.equal(provider.windows[0].kind, 'billing');
  assert.equal(provider.windows[0].label, 'Monthly');
  assert.equal(provider.windows[0].windowMinutes, 30 * 24 * 60);
});

test('Codex provider keeps an unknown long primary window in the weekly lane', () => {
  const provider = mapCodexRateLimitsToProvider({
    rateLimits: {
      primary: {
        usedPercent: 25,
        resetsAt: '2026-06-15T00:00:00Z',
        windowDurationMins: 14 * 24 * 60
      }
    }
  }, {
    source: 'rpc',
    sourceDetail: 'managed',
    updatedAt: '2026-06-01T00:00:00Z'
  });

  assert.equal(provider.windows[0].kind, 'weekly');
  assert.equal(provider.windows[0].windowMinutes, 14 * 24 * 60);
});

function codexPayload(email, sourceDetail) {
  return {
    account: { email, planType: 'plus' },
    rateLimits: { primary: { usedPercent: 12, resetsAt: '2026-06-01T05:00:00Z', windowDurationMins: 300 } },
    sourceDetail
  };
}

function codexProvider(accountKey, accountEmail, remainingPercent, updatedAt) {
  return {
    provider: 'codex',
    accountKey,
    accountEmail,
    accountLabel: 'Plus',
    status: 'ok',
    source: 'rpc',
    sourceDetail: 'managed',
    updatedAt,
    windows: [
      {
        kind: 'session',
        usedPercent: 100 - remainingPercent,
        remainingPercent,
        resetsAt: '2026-06-01T05:00:00Z',
        windowMinutes: 300
      }
    ]
  };
}

function makeIdToken(payload) {
  const seg = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${seg({ alg: 'none' })}.${seg(payload)}.`;
}

// The live account's auth.json is never read in tests unless a test opts in.
const noLiveAuth = { readFileSync: () => { throw new Error('no auth.json'); } };

test('fetchCodexLimits prefers OAuth and applies the managed workspace account header', async () => {
  const requests = [];
  let rpcCalls = 0;
  const providers = await fetchCodexLimits({
    includeLiveCodexAccount: false,
    codexManagedAccounts: [{
      id: 'team',
      email: 'member@example.com',
      workspaceAccountId: 'workspace-team',
      homePath: '/tmp/token-monitor-codex/team'
    }]
  }, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({
      tokens: {
        access_token: 'access-token',
        account_id: 'workspace-personal',
        id_token: makeIdToken({
          'https://api.openai.com/auth': {
            chatgpt_account_id: 'workspace-personal',
            chatgpt_account_is_fedramp: true
          }
        })
      }
    }),
    fetch: async (url, init) => {
      requests.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          plan_type: 'plus',
          rate_limit: {
            primary_window: {
              used_percent: 12,
              reset_at: 1_770_000_000,
              limit_window_seconds: 18_000
            },
            secondary_window: {
              used_percent: 34,
              reset_at: 1_770_500_000,
              limit_window_seconds: 604_800
            }
          }
        })
      };
    },
    readCodexResetCredits: async () => null,
    readCodexRpc: async () => {
      rpcCalls += 1;
      throw new Error('RPC must not run when OAuth usage succeeds');
    }
  });

  assert.equal(rpcCalls, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://chatgpt.com/backend-api/wham/usage');
  assert.equal(requests[0].init.headers.authorization, 'Bearer access-token');
  assert.equal(requests[0].init.headers['chatgpt-account-id'], 'workspace-team');
  assert.equal(Object.hasOwn(requests[0].init.headers, 'x-openai-fedramp'), false);
  assert.equal(providers[0].source, 'oauth');
  assert.equal(providers[0].sourceDetail, 'managed');
  assert.equal(providers[0].accountKey, codexAccountKey('member@example.com', 'workspace-team'));
  assert.equal(providers[0].accountLabel, 'Plus');
  assert.deepEqual(providers[0].windows.map((window) => window.kind), ['session', 'weekly']);
  assert.deepEqual(providers[0].windows.map((window) => window.remainingPercent), [88, 66]);
  assert.deepEqual(providers[0].windows.map((window) => window.windowMinutes), [300, 10080]);
});

test('fetchCodexLimits uses stored account_id when the live JWT claim differs', async () => {
  const requests = [];
  let rpcCalls = 0;

  const provider = await fetchCodexLimits({}, {
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({
      tokens: {
        access_token: 'access-token',
        account_id: 'workspace-team',
        id_token: makeIdToken({
          'https://api.openai.com/auth': {
            chatgpt_account_id: 'workspace-personal',
            chatgpt_account_is_fedramp: false
          }
        })
      }
    }),
    fetch: async (url, init) => {
      requests.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          rate_limit: {
            primary_window: { used_percent: 8, reset_at: 1_770_000_000, limit_window_seconds: 18_000 }
          }
        })
      };
    },
    readCodexResetCredits: async () => null,
    readCodexRpc: async () => {
      rpcCalls += 1;
      throw new Error('RPC must not run when OAuth usage succeeds');
    }
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].init.headers['chatgpt-account-id'], 'workspace-team');
  assert.equal(rpcCalls, 0);
  assert.equal(provider.source, 'oauth');
  assert.equal(provider.windows[0].remainingPercent, 92);
});

test('fetchCodexLimits adds official FedRAMP routing for the claimed workspace', async () => {
  let request = null;
  await fetchCodexLimits({}, {
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({
      tokens: {
        access_token: 'access-token',
        account_id: 'workspace-personal',
        id_token: makeIdToken({
          'https://api.openai.com/auth': {
            chatgpt_account_id: 'workspace-personal',
            chatgpt_account_is_fedramp: true
          }
        })
      }
    }),
    fetch: async (url, init) => {
      request = { url, init };
      return {
        ok: true,
        status: 200,
        json: async () => ({ rate_limit: null })
      };
    },
    readCodexResetCredits: async () => null
  });

  assert.equal(request.url, 'https://chatgpt.com/backend-api/wham/usage');
  assert.equal(request.init.headers['x-openai-fedramp'], 'true');
});

test('fetchCodexLimits preserves per-window usage when the OAuth rate limit is reached', async () => {
  const provider = await fetchCodexLimits({}, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({ tokens: { access_token: 'access-token' } }),
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        rate_limit: {
          limit_reached: true,
          primary_window: { used_percent: 40, reset_at: 1_770_000_000, limit_window_seconds: 18_000 },
          secondary_window: { used_percent: 20, reset_at: 1_770_500_000, limit_window_seconds: 604_800 }
        }
      })
    }),
    readCodexResetCredits: async () => null
  });

  assert.deepEqual(provider.windows.map((window) => window.usedPercent), [40, 20]);
  assert.deepEqual(provider.windows.map((window) => window.remainingPercent), [60, 80]);
});

test('fetchCodexLimits supports a single weekly OAuth window', async () => {
  const provider = await fetchCodexLimits({}, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({ tokens: { access_token: 'access-token' } }),
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        rate_limit: {
          primary_window: { used_percent: 35, reset_at: 1_770_500_000, limit_window_seconds: 604_800 }
        }
      })
    }),
    readCodexResetCredits: async () => null
  });

  assert.equal(provider.windows.length, 1);
  assert.equal(provider.windows[0].kind, 'weekly');
  assert.equal(provider.windows[0].usedPercent, 35);
  assert.equal(provider.windows[0].remainingPercent, 65);
  assert.equal(provider.windows[0].windowMinutes, 10_080);
});

test('fetchCodexLimits surfaces a named additional OAuth bucket without promoting it into the main lanes', async () => {
  const provider = await fetchCodexLimits({}, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({ tokens: { access_token: 'access-token' } }),
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plan_type: 'pro',
        rate_limit: null,
        additional_rate_limits: [{
          limit_name: 'Codex Other',
          metered_feature: 'codex_other',
          rate_limit: {
            primary_window: { used_percent: 70, reset_at: 1_770_500_000, limit_window_seconds: 604_800 }
          }
        }]
      })
    }),
    readCodexResetCredits: async () => null
  });

  assert.equal(provider.status, 'ok');
  assert.equal(provider.source, 'oauth');
  assert.equal(provider.accountLabel, 'Pro 200');
  assert.equal(provider.windows.length, 1);
  assert.equal(provider.windows[0].kind, 'weekly');
  assert.equal(provider.windows[0].label, 'Codex Other');
  assert.equal(provider.windows[0].limitId, 'codex_other');
  assert.equal(provider.windows[0].additional, true);
  assert.equal(provider.windows[0].usedPercent, 70);
});

test('fetchCodexLimits keeps the main OAuth windows and surfaces gpt-reserve separately', async () => {
  const provider = await fetchCodexLimits({}, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({ tokens: { access_token: 'access-token' } }),
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plan_type: 'plus',
        rate_limit: {
          primary_window: { used_percent: 12, reset_at: 1_770_000_000, limit_window_seconds: 18_000 },
          secondary_window: { used_percent: 34, reset_at: 1_770_500_000, limit_window_seconds: 604_800 }
        },
        additional_rate_limits: [{
          limit_name: 'gpt-reserve',
          metered_feature: 'base_model_inference',
          rate_limit: {
            primary_window: { used_percent: 70, reset_at: 1_770_500_000, limit_window_seconds: 604_800 }
          }
        }]
      })
    }),
    readCodexResetCredits: async () => null
  });

  assert.deepEqual(provider.windows.map((window) => window.kind), ['session', 'weekly', 'weekly']);
  assert.deepEqual(provider.windows.map((window) => window.usedPercent), [12, 34, 70]);
  assert.deepEqual(provider.windows.map((window) => window.label), ['', '', 'gpt-reserve']);
  assert.deepEqual(provider.windows.map((window) => window.limitId), ['codex', 'codex', 'base_model_inference']);
  assert.deepEqual(provider.windows.map((window) => window.additional), [undefined, undefined, true]);
});

test('fetchCodexLimits keeps different additional OAuth buckets as independent named windows', async () => {
  const provider = await fetchCodexLimits({}, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({ tokens: { access_token: 'access-token' } }),
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plan_type: 'pro',
        rate_limit: null,
        additional_rate_limits: [
          {
            limit_name: 'Codex Other',
            metered_feature: 'codex_other',
            rate_limit: {
              primary_window: { used_percent: 70, reset_at: 1_770_500_000, limit_window_seconds: 604_800 }
            }
          },
          {
            metered_feature: 'codex_spark',
            rate_limit: {
              primary_window: { used_percent: 20, reset_at: 1_770_000_000, limit_window_seconds: 18_000 }
            }
          }
        ]
      })
    }),
    readCodexResetCredits: async () => null
  });

  assert.equal(provider.status, 'ok');
  assert.deepEqual(provider.windows.map((window) => [window.kind, window.label, window.limitId, window.additional, window.usedPercent]), [
    ['session', 'codex_spark', 'codex_spark', true, 20],
    ['weekly', 'Codex Other', 'codex_other', true, 70]
  ]);
});

test('fetchCodexLimits falls back to metered_feature for an empty additional quota name', async () => {
  const provider = await fetchCodexLimits({}, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({ tokens: { access_token: 'access-token' } }),
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plan_type: 'plus',
        rate_limit: {
          primary_window: { used_percent: 12, reset_at: 1_770_000_000, limit_window_seconds: 18_000 }
        },
        additional_rate_limits: [{
          limit_name: '',
          metered_feature: 'codex_spark',
          rate_limit: {
            primary_window: { used_percent: 20, reset_at: 1_770_000_000, limit_window_seconds: 18_000 }
          }
        }]
      })
    }),
    readCodexResetCredits: async () => null
  });

  assert.deepEqual(provider.windows.map((window) => [window.label, window.limitId, window.additional]), [
    ['', 'codex', undefined],
    ['codex_spark', 'codex_spark', true]
  ]);
});

test('fetchCodexLimits uses Codex API paths for a non-ChatGPT base URL', async () => {
  const requests = [];
  let authReads = 0;
  const provider = await fetchCodexLimits({}, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin', CODEX_HOME: '/tmp/token-monitor-codex/live' },
    readFileSync: (file) => {
      if (String(file).endsWith('auth.json')) {
        authReads += 1;
        return JSON.stringify({
          tokens: {
            access_token: authReads === 1 ? 'access-token-a' : 'access-token-b',
            account_id: authReads === 1 ? 'account-a' : 'account-b',
            id_token: makeIdToken({
              'https://api.openai.com/auth': {
                chatgpt_account_id: authReads === 1 ? 'account-a' : 'account-b',
                chatgpt_account_is_fedramp: true
              }
            })
          }
        });
      }
      if (String(file).endsWith('config.toml')) {
        return 'chatgpt_base_url = "https://codex.example.com/"\n';
      }
      throw new Error(`unexpected read ${file}`);
    },
    fetch: async (url, init) => {
      requests.push({ url, init });
      if (url.endsWith('/rate-limit-reset-credits')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ available_count: 1, credits: [] })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          plan_type: 'plus',
          rate_limit: {
            primary_window: { used_percent: 4, reset_at: 1_770_000_000, limit_window_seconds: 18_000 }
          }
        })
      };
    }
  });

  assert.deepEqual(requests.map(({ url }) => url), [
    'https://codex.example.com/api/codex/usage',
    'https://codex.example.com/api/codex/rate-limit-reset-credits'
  ]);
  assert.equal(authReads, 1, 'usage, reset credits, and account identity share one OAuth snapshot');
  assert.deepEqual(requests.map(({ init }) => init.headers.authorization), [
    'Bearer access-token-a',
    'Bearer access-token-a'
  ]);
  assert.deepEqual(requests.map(({ init }) => init.headers['chatgpt-account-id']), ['account-a', 'account-a']);
  assert.deepEqual(requests.map(({ init }) => init.headers['x-openai-fedramp']), ['true', 'true']);
  assert.equal(provider.source, 'oauth');
  assert.equal(provider.windows[0].remainingPercent, 96);
  assert.equal(provider.resetCredits.availableCount, 1);
});

test('fetchCodexLimits rejects an unscoped RPC result for a selected managed workspace', async () => {
  let rpcCalls = 0;
  const providers = await fetchCodexLimits({
    includeLiveCodexAccount: false,
    codexManagedAccounts: [{
      id: 'team',
      email: 'member@example.com',
      workspaceAccountId: 'workspace-team',
      homePath: '/tmp/token-monitor-codex/team'
    }]
  }, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({
      tokens: { account_id: 'workspace-default' },
      account: { email: 'default@example.com' }
    }),
    readCodexRpc: async () => {
      rpcCalls += 1;
      return codexPayload('default@example.com');
    }
  });

  assert.equal(rpcCalls, 1, 'app-server may run only to recover CLI-owned credentials');
  assert.equal(providers[0].status, 'unauthorized');
  assert.equal(providers[0].source, 'oauth');
  assert.equal(providers[0].accountEmail, 'member@example.com');
  assert.equal(providers[0].accountKey, codexAccountKey('member@example.com', 'workspace-team'));
  assert.deepEqual(providers[0].windows, []);
});

test('fetchCodexLimits falls back to RPC for a transient live-account OAuth outage', async () => {
  let rpcCalls = 0;
  const provider = await fetchCodexLimits({}, {
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({ tokens: { access_token: 'access-token' } }),
    fetch: async () => ({ ok: false, status: 503, headers: { get: () => null } }),
    readCodexResetCredits: async () => null,
    readCodexRpc: async () => {
      rpcCalls += 1;
      return codexPayload('live@example.com');
    }
  });
  assert.equal(rpcCalls, 1);
  assert.equal(provider.status, 'ok');
  assert.equal(provider.source, 'rpc');
  assert.ok(provider.windows.length > 0);
});

test('fetchCodexLimits falls back to RPC for a live-account OAuth network failure', async () => {
  let rpcCalls = 0;
  const provider = await fetchCodexLimits({}, {
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({ tokens: { access_token: 'access-token' } }),
    fetch: async () => { throw new TypeError('network unavailable'); },
    readCodexResetCredits: async () => null,
    readCodexRpc: async () => {
      rpcCalls += 1;
      return codexPayload('live@example.com');
    }
  });

  assert.equal(rpcCalls, 1);
  assert.equal(provider.source, 'rpc');
});

test('fetchCodexLimits keeps trusted RPC quota when live OAuth remains unauthorized after recovery', async () => {
  let fetchCalls = 0;
  let rpcCalls = 0;
  const provider = await fetchCodexLimits({}, {
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({ tokens: { access_token: 'stale-token' } }),
    fetch: async () => {
      fetchCalls += 1;
      return { ok: false, status: 401, headers: { get: () => null } };
    },
    readCodexResetCredits: async () => null,
    readCodexRpc: async () => {
      rpcCalls += 1;
      return codexPayload('live@example.com');
    }
  });

  assert.equal(fetchCalls, 2, 'OAuth is retried once after app-server credential recovery');
  assert.equal(rpcCalls, 1);
  assert.equal(provider.status, 'ok');
  assert.equal(provider.source, 'rpc');
  assert.ok(provider.windows.length > 0);
});

test('fetchCodexLimits falls back to RPC when the live OAuth response cannot be decoded', async () => {
  let rpcCalls = 0;
  const provider = await fetchCodexLimits({}, {
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({ tokens: { access_token: 'access-token' } }),
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError('unexpected OAuth response'); }
    }),
    readCodexResetCredits: async () => null,
    readCodexRpc: async () => {
      rpcCalls += 1;
      return codexPayload('live@example.com');
    }
  });

  assert.equal(rpcCalls, 1);
  assert.equal(provider.status, 'ok');
  assert.equal(provider.source, 'rpc');
  assert.ok(provider.windows.length > 0);
});

test('fetchCodexLimits does not use RPC for a permanent live-account OAuth response', async () => {
  let rpcCalls = 0;
  await assert.rejects(fetchCodexLimits({}, {
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({ tokens: { access_token: 'access-token' } }),
    fetch: async () => ({ ok: false, status: 404, headers: { get: () => null } }),
    readCodexRpc: async () => {
      rpcCalls += 1;
      return codexPayload('live@example.com');
    }
  }), /returned 404/);
  assert.equal(rpcCalls, 0);
});

test('fetchCodexLimits surfaces OAuth 429 without replacing it with unscoped RPC quota', async () => {
  let rpcCalls = 0;
  await assert.rejects(fetchCodexLimits({}, {
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({ tokens: { access_token: 'access-token' } }),
    fetch: async () => ({ ok: false, status: 429, headers: { get: () => null } }),
    readCodexRpc: async () => {
      rpcCalls += 1;
      return codexPayload('live@example.com');
    }
  }), (error) => {
    assert.equal(error.status, 'sourceRateLimited');
    assert.equal(error.httpStatus, 429);
    return true;
  });
  assert.equal(rpcCalls, 0);
});

test('fetchCodexLimits preserves the OAuth outage when the live RPC fallback is unavailable', async () => {
  let rpcCalls = 0;
  await assert.rejects(fetchCodexLimits({}, {
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({ tokens: { access_token: 'access-token' } }),
    fetch: async () => ({ ok: false, status: 503, headers: { get: () => null } }),
    readCodexRpc: async () => {
      rpcCalls += 1;
      throw Object.assign(new Error('Codex CLI not found'), { status: 'notConfigured' });
    }
  }), /returned 503/);
  assert.equal(rpcCalls, 1);
});

test('fetchCodexLimits keeps a selected managed workspace fail closed on a transient OAuth outage', async () => {
  let rpcCalls = 0;
  const providers = await fetchCodexLimits({
    includeLiveCodexAccount: false,
    codexManagedAccounts: [{
      id: 'team',
      email: 'member@example.com',
      workspaceAccountId: 'workspace-team',
      homePath: '/tmp/token-monitor-codex/team'
    }]
  }, {
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({ tokens: { access_token: 'access-token' } }),
    fetch: async () => ({ ok: false, status: 503, headers: { get: () => null } }),
    readCodexRpc: async () => {
      rpcCalls += 1;
      return codexPayload('default@example.com');
    }
  });

  assert.equal(rpcCalls, 0);
  assert.equal(providers[0].status, 'unavailable');
  assert.equal(providers[0].source, 'oauth');
  assert.deepEqual(providers[0].windows, []);
});

test('fetchCodexLimits accepts RPC fallback when managed auth is scoped to the selected workspace', async () => {
  let fetchCalls = 0;
  let rpcCalls = 0;
  const providers = await fetchCodexLimits({
    includeLiveCodexAccount: false,
    codexManagedAccounts: [{
      id: 'team',
      email: 'member@example.com',
      workspaceAccountId: 'workspace-team',
      homePath: '/tmp/token-monitor-codex/team'
    }]
  }, {
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({
      tokens: {
        access_token: 'access-token',
        account_id: 'workspace-team'
      }
    }),
    fetch: async () => {
      fetchCalls += 1;
      return { ok: false, status: 503, headers: { get: () => null } };
    },
    readCodexResetCredits: async () => null,
    readCodexRpc: async () => {
      rpcCalls += 1;
      return codexPayload('member@example.com');
    }
  });

  assert.equal(fetchCalls, 2, 'scoped OAuth is retried once after app-server fallback');
  assert.equal(rpcCalls, 1);
  assert.equal(providers[0].status, 'ok');
  assert.equal(providers[0].source, 'rpc');
  assert.equal(providers[0].sourceDetail, 'managed');
  assert.equal(providers[0].accountKey, codexAccountKey('member@example.com', 'workspace-team'));
  assert.ok(providers[0].windows.length > 0);
});

test('fetchCodexLimits accepts RPC for scoped legacy managed auth without an access token', async () => {
  let rpcCalls = 0;
  const providers = await fetchCodexLimits({
    includeLiveCodexAccount: false,
    codexManagedAccounts: [{
      id: 'team',
      email: 'member@example.com',
      workspaceAccountId: 'workspace-team',
      homePath: '/tmp/token-monitor-codex/team'
    }]
  }, {
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({
      tokens: { account_id: 'workspace-team' }
    }),
    readCodexResetCredits: async () => null,
    readCodexRpc: async () => {
      rpcCalls += 1;
      return codexPayload('member@example.com');
    }
  });

  assert.equal(rpcCalls, 1);
  assert.equal(providers[0].status, 'ok');
  assert.equal(providers[0].source, 'rpc');
  assert.equal(providers[0].accountKey, codexAccountKey('member@example.com', 'workspace-team'));
  assert.ok(providers[0].windows.length > 0);
});

test('fetchCodexLimits rejects RPC when only the JWT claim matches the selected workspace', async () => {
  let rpcCalls = 0;
  const providers = await fetchCodexLimits({
    includeLiveCodexAccount: false,
    codexManagedAccounts: [{
      id: 'team',
      email: 'member@example.com',
      workspaceAccountId: 'workspace-team',
      homePath: '/tmp/token-monitor-codex/team'
    }]
  }, {
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({
      tokens: {
        id_token: makeIdToken({
          'https://api.openai.com/auth': {
            chatgpt_account_id: 'workspace-team'
          }
        })
      }
    }),
    readCodexResetCredits: async () => null,
    readCodexRpc: async () => {
      rpcCalls += 1;
      return codexPayload('member@example.com');
    }
  });

  assert.equal(rpcCalls, 1, 'app-server may still run for credential recovery');
  assert.equal(providers[0].status, 'unauthorized');
  assert.equal(providers[0].source, 'oauth');
  assert.deepEqual(providers[0].windows, []);
});

test('fetchCodexLimits lets app-server recover stale native OAuth then retries usage', async () => {
  let fetchCalls = 0;
  let rpcCalls = 0;
  let authReads = 0;
  const usageAuthorizations = [];
  const resetAuthorizations = [];
  const provider = await fetchCodexLimits({}, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    readFileSync: (file) => {
      if (!String(file).endsWith('auth.json')) throw new Error(`unexpected read ${file}`);
      authReads += 1;
      return JSON.stringify({ tokens: { access_token: authReads === 1 ? 'stale-token' : 'fresh-token' } });
    },
    fetch: async (_url, init) => {
      fetchCalls += 1;
      usageAuthorizations.push(init.headers.authorization);
      if (fetchCalls === 1) return { ok: false, status: 401, headers: { get: () => null } };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          plan_type: 'plus',
          rate_limit: {
            primary_window: { used_percent: 9, reset_at: 1_770_000_000, limit_window_seconds: 18_000 }
          }
        })
      };
    },
    readCodexResetCredits: async (resetDeps) => {
      resetAuthorizations.push(resetDeps.codexOAuthAuthSnapshot?.accessToken);
      return null;
    },
    readCodexRpc: async () => {
      rpcCalls += 1;
      return codexPayload('live@example.com');
    }
  });

  assert.equal(rpcCalls, 1);
  assert.equal(fetchCalls, 2);
  assert.deepEqual(usageAuthorizations, ['Bearer stale-token', 'Bearer fresh-token']);
  assert.deepEqual(resetAuthorizations, ['fresh-token']);
  assert.equal(provider.source, 'oauth');
  assert.equal(provider.windows[0].remainingPercent, 91);
});

test('fetchCodexLimits replaces a saved managed plan with the latest RPC plan', async () => {
  const providers = await fetchCodexLimits({
    includeLiveCodexAccount: false,
    codexManagedAccounts: [{
      id: 'downgraded',
      email: 'downgraded@example.com',
      homePath: '/tmp/token-monitor-codex/downgraded',
      accountLabel: 'plus'
    }]
  }, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    ...noLiveAuth,
    readCodexRpc: async () => ({
      rateLimits: {
        planType: 'free',
        primary: {
          usedPercent: 0,
          resetsAt: '2026-07-01T00:00:00Z',
          windowDurationMins: 30 * 24 * 60
        }
      }
    })
  });

  assert.equal(providers.length, 1);
  assert.equal(providers[0].accountLabel, 'Free');
  assert.equal(providers[0].windows[0].kind, 'billing');
  assert.equal(providers[0].windows[0].label, 'Monthly');
});

test('fetchCodexLimits returns one provider per managed Codex account', async () => {
  const seenHomes = [];
  const providers = await fetchCodexLimits({
    codexManagedAccounts: [
      { id: 'one', email: 'one@example.com', homePath: '/tmp/token-monitor-codex/one' },
      { id: 'two', email: 'two@example.com', homePath: '/tmp/token-monitor-codex/two' }
    ]
  }, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    ...noLiveAuth,
    readCodexRpc: async (deps) => {
      // No live login configured in this scenario; only the managed homes resolve.
      if (!deps.env.CODEX_HOME) throw Object.assign(new Error('Codex account not configured'), { status: 'notConfigured' });
      seenHomes.push(deps.env.CODEX_HOME);
      const email = deps.env.CODEX_HOME.endsWith('/one') ? 'one@example.com' : 'two@example.com';
      return codexPayload(email);
    }
  });

  assert.deepEqual(seenHomes, ['/tmp/token-monitor-codex/one', '/tmp/token-monitor-codex/two']);
  assert.equal(providers.length, 2);
  assert.deepEqual(providers.map((provider) => provider.accountEmail), ['one@example.com', 'two@example.com']);
  assert.deepEqual(providers.map((provider) => provider.sourceDetail), ['managed', 'managed']);
});

test('fetchCodexLimits preserves same-email workspaces by account key', async () => {
  const providers = await fetchCodexLimits({
    includeLiveCodexAccount: false,
    codexManagedAccounts: [
      {
        id: 'personal',
        accountKey: 'sha256:personal',
        email: 'member@example.com',
        workspaceAccountId: 'workspace-personal',
        workspaceKind: 'personal',
        homePath: '/tmp/token-monitor-codex/personal'
      },
      {
        id: 'team',
        accountKey: 'sha256:team',
        email: 'member@example.com',
        workspaceAccountId: 'workspace-team',
        workspaceLabel: 'Team',
        homePath: '/tmp/token-monitor-codex/team'
      }
    ]
  }, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    readCodexRpc: async () => codexPayload('member@example.com')
  });

  assert.equal(providers.length, 2);
  assert.deepEqual(providers.map((provider) => provider.accountKey), [
    codexAccountKey('member@example.com', 'workspace-personal'),
    codexAccountKey('member@example.com', 'workspace-team')
  ]);
  assert.deepEqual(providers.map((provider) => provider.accountName), ['', 'Team']);
  assert.deepEqual(providers.map((provider) => provider.workspaceKind), ['personal', '']);
});

test('fetchCodexLimits keeps same-workspace members distinct when auth omits email', async () => {
  const idToken = makeIdToken({ chatgpt_plan_type: 'team' });
  const accounts = [
    {
      id: 'one',
      email: 'one@example.com',
      workspaceAccountId: 'workspace-team',
      homePath: '/tmp/token-monitor-codex/one',
      authPath: '/tmp/token-monitor-codex/one/auth.json'
    },
    {
      id: 'two',
      email: 'two@example.com',
      workspaceAccountId: 'workspace-team',
      homePath: '/tmp/token-monitor-codex/two',
      authPath: '/tmp/token-monitor-codex/two/auth.json'
    }
  ];
  const providers = await fetchCodexLimits({
    includeLiveCodexAccount: false,
    codexManagedAccounts: accounts
  }, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({
      tokens: { account_id: 'workspace-team', id_token: idToken }
    }),
    readCodexRpc: async (deps) => codexPayload(
      deps.env.CODEX_HOME.endsWith('/one') ? 'one@example.com' : 'two@example.com'
    )
  });

  assert.equal(providers.length, 2);
  assert.deepEqual(providers.map((provider) => provider.accountKey), [
    codexAccountKey('one@example.com', 'workspace-team'),
    codexAccountKey('two@example.com', 'workspace-team')
  ]);
});

test('fetchCodexLimits error rows keep same-workspace members distinct', async () => {
  const idToken = makeIdToken({ chatgpt_plan_type: 'team' });
  const providers = await fetchCodexLimits({
    includeLiveCodexAccount: false,
    codexManagedAccounts: [
      {
        id: 'one',
        email: 'one@example.com',
        workspaceAccountId: 'workspace-team',
        homePath: '/tmp/token-monitor-codex/one'
      },
      {
        id: 'two',
        email: 'two@example.com',
        workspaceAccountId: 'workspace-team',
        homePath: '/tmp/token-monitor-codex/two'
      }
    ]
  }, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({
      tokens: { account_id: 'workspace-team', id_token: idToken }
    }),
    readCodexRpc: async () => {
      throw Object.assign(new Error('temporary failure'), { status: 'unavailable' });
    }
  });

  assert.equal(providers.length, 2);
  assert.deepEqual(providers.map((provider) => provider.accountKey), [
    codexAccountKey('one@example.com', 'workspace-team'),
    codexAccountKey('two@example.com', 'workspace-team')
  ]);
  assert.deepEqual(providers.map((provider) => provider.status), ['unavailable', 'unavailable']);
});

test('fetchCodexLimits can refresh only the requested managed Codex account', async () => {
  const seenHomes = [];
  const providers = await fetchCodexLimits({
    limitRefreshScope: {
      provider: 'codex',
      accountKey: 'sha256:target',
      accountEmail: 'target@example.com',
      accountLabel: '',
      sourceDetail: 'managed'
    },
    codexManagedAccounts: [
      { id: 'other', accountKey: 'sha256:other', email: 'other@example.com', homePath: '/tmp/token-monitor-codex/other' },
      { id: 'target', accountKey: 'sha256:target', email: 'target@example.com', homePath: '/tmp/token-monitor-codex/target' }
    ]
  }, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    ...noLiveAuth,
    readCodexRpc: async (deps) => {
      const home = deps.env.CODEX_HOME || '<live>';
      seenHomes.push(home);
      return home === '<live>'
        ? codexPayload('live@example.com', 'app')
        : codexPayload('target@example.com');
    }
  });

  assert.deepEqual(seenHomes, ['/tmp/token-monitor-codex/target']);
  assert.equal(providers.length, 1);
  assert.equal(providers[0].accountKey, 'sha256:target');
  assert.equal(providers[0].accountEmail, 'target@example.com');
  assert.equal(providers[0].sourceDetail, 'managed');
});

test('fetchCodexLimits does not fall back to live account when scoped accounts normalize away', async () => {
  const seenHomes = [];
  const providers = await fetchCodexLimits({
    includeLiveCodexAccount: false,
    codexManagedAccounts: [
      { id: 'target', email: 'target@example.com', homePath: '' }
    ]
  }, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    readCodexRpc: async (deps) => {
      seenHomes.push(deps.env.CODEX_HOME || '<live>');
      return codexPayload('live@example.com', 'app');
    }
  });

  assert.deepEqual(seenHomes, []);
  assert.deepEqual(providers, []);
});

test('createLimitsCollector scoped snapshot preserves unrelated providers and accounts', async () => {
  const oldAt = '2026-06-01T00:00:00.000Z';
  const newAt = '2026-06-01T00:01:00.000Z';
  const calls = [];
  const collector = createLimitsCollector({
    limitsEnabled: true,
    limitProviders: 'claude,codex',
    previousLimits: {
      updatedAt: oldAt,
      refreshMs: 300000,
      providers: [
        { provider: 'claude', accountKey: 'claude-a', status: 'ok', updatedAt: oldAt, windows: [] },
        { provider: 'codex', accountKey: 'codex-a', status: 'ok', updatedAt: oldAt, windows: [{ kind: 'session', usedPercent: 10 }] },
        { provider: 'codex', accountKey: 'codex-b', status: 'ok', updatedAt: oldAt, windows: [{ kind: 'session', usedPercent: 20 }] }
      ]
    }
  }, {
    now: () => Date.parse(newAt),
    providerFetchers: {
      claude: async () => {
        calls.push('claude');
        throw new Error('unrelated provider must not refresh');
      },
      codex: async (options) => {
        calls.push(`codex:${options.limitRefreshScope.accountKey}`);
        return {
          provider: 'codex',
          accountKey: 'codex-b',
          status: 'ok',
          updatedAt: newAt,
          windows: [{ kind: 'session', usedPercent: 30 }]
        };
      }
    }
  });

  const summary = await collector.refreshScope({
    provider: 'codex',
    accountKey: 'codex-b',
    accountEmail: '',
    accountLabel: '',
    sourceDetail: ''
  });

  assert.deepEqual(calls, ['codex:codex-b']);
  assert.equal(summary.providers.find((provider) => provider.accountKey === 'claude-a').updatedAt, oldAt);
  assert.equal(summary.providers.find((provider) => provider.accountKey === 'codex-a').windows[0].usedPercent, 10);
  assert.equal(summary.providers.find((provider) => provider.accountKey === 'codex-b').windows[0].usedPercent, 30);
});

test('LimitsRuntime compatibility treats a successful empty Codex refresh as authoritative', async () => {
  let now = Date.parse('2026-06-01T00:00:00Z');
  let calls = 0;
  const collector = createLimitsCollector({
    limitProviders: 'codex',
    limitsRefreshMs: 60_000
  }, {
    now: () => now,
    providerFetchers: {
      codex: async () => {
        calls += 1;
        const provider = codexProvider('sha256:codex-a', 'a@example.com', 80, new Date(now).toISOString());
        return calls === 1 ? provider : { ...provider, windows: [] };
      }
    }
  });

  const first = await collector.snapshot(true);
  now = Date.parse('2026-06-01T00:05:00Z');
  const second = await collector.snapshot(true);

  assert.equal(first.providers[0].windows.length, 1);
  assert.equal(second.providers[0].status, 'ok');
  assert.equal(second.providers[0].windows.length, 0);
  assert.equal(second.providers[0].updatedAt, '2026-06-01T00:05:00.000Z');
});

test('LimitsRuntime compatibility retains Codex windows while exposing a transient attempt status', async () => {
  let now = Date.parse('2026-06-01T00:00:00Z');
  let calls = 0;
  const collector = createLimitsCollector({
    limitProviders: 'codex',
    limitsRefreshMs: 60_000
  }, {
    now: () => now,
    providerFetchers: {
      codex: async () => {
        calls += 1;
        if (calls === 1) {
          return codexProvider('sha256:codex-live', 'live@example.com', 80, new Date(now).toISOString());
        }
        throw Object.assign(new Error('temporary Codex RPC failure'), { status: 'unavailable' });
      }
    }
  });

  const first = await collector.snapshot(true);
  now = Date.parse('2026-06-01T00:05:00Z');
  const second = await collector.snapshot(true);

  assert.equal(first.providers[0].windows[0].remainingPercent, 80);
  assert.equal(second.providers[0].status, 'unavailable');
  assert.equal(second.providers[0].accountKey, 'sha256:codex-live');
  assert.equal(second.providers[0].accountEmail, 'live@example.com');
  assert.equal(second.providers[0].source, 'rpc');
  assert.equal(second.providers[0].windows[0].remainingPercent, 80);
  assert.equal(second.providers[0].updatedAt, '2026-06-01T00:00:00.000Z');
});

test('LimitsRuntime compatibility keeps retries demand-driven instead of starting background timers', async () => {
  let scheduledTimers = 0;
  const collector = createLimitsCollector({
    limitProviders: 'codex',
    limitsRefreshMs: 60_000
  }, {
    setTimeout: () => {
      scheduledTimers += 1;
      return scheduledTimers;
    },
    clearTimeout: () => {},
    providerFetchers: {
      codex: async () => ({ provider: 'codex', status: 'unavailable', windows: [] })
    }
  });

  await collector.snapshot(true);
  assert.equal(scheduledTimers, 0);
  collector.stop();
});

test('LimitsRuntime compatibility seeds last-good windows across a transient first refresh', async () => {
  // Switching the active Codex account reloads the collector (startMode), which
  // used to reset the in-memory transient-window cache. Seeding it from the last
  // published limits keeps each account's bars through the cold RPC/token-refresh
  // probe that commonly fails on the first tick right after a switch.
  const now = Date.parse('2026-06-01T00:02:00Z');
  const seededAt = '2026-06-01T00:00:00.000Z';
  const collector = createLimitsCollector({
    limitProviders: 'codex',
    limitsRefreshMs: 60_000,
    previousLimits: {
      updatedAt: seededAt,
      providers: [
        codexProvider('sha256:codex-a', 'a@example.com', 80, seededAt),
        codexProvider('sha256:codex-b', 'b@example.com', 55, seededAt),
        codexProvider('sha256:codex-c', 'c@example.com', 30, seededAt)
      ]
    }
  }, {
    now: () => now,
    providerFetchers: {
      codex: async () => ([
        codexProvider('sha256:codex-a', 'a@example.com', 80, new Date(now).toISOString()),
        codexProvider('sha256:codex-b', 'b@example.com', 55, new Date(now).toISOString()),
        {
          provider: 'codex',
          accountKey: 'sha256:codex-c',
          accountEmail: 'c@example.com',
          status: 'unavailable',
          source: 'rpc',
          updatedAt: new Date(now).toISOString(),
          windows: []
        }
      ])
    }
  });

  const first = await collector.snapshot(true);
  const c = first.providers.find((provider) => provider.accountKey === 'sha256:codex-c');

  assert.equal(c.status, 'unavailable');
  assert.equal(c.windows.length, 1);
  assert.equal(c.windows[0].remainingPercent, 30);
  assert.equal(c.updatedAt, seededAt);
});

test('fetchCodexLimits skips disabled managed Codex accounts', async () => {
  const seenHomes = [];
  const providers = await fetchCodexLimits({
    codexManagedAccounts: [
      { id: 'one', email: 'one@example.com', homePath: '/tmp/token-monitor-codex/one', enabled: true },
      { id: 'two', email: 'two@example.com', homePath: '/tmp/token-monitor-codex/two', enabled: false }
    ]
  }, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    ...noLiveAuth,
    readCodexRpc: async (deps) => {
      if (!deps.env.CODEX_HOME) throw Object.assign(new Error('Codex account not configured'), { status: 'notConfigured' });
      seenHomes.push(deps.env.CODEX_HOME);
      return codexPayload('one@example.com');
    }
  });

  assert.deepEqual(seenHomes, ['/tmp/token-monitor-codex/one']);
  assert.equal(providers.length, 1);
  assert.equal(providers[0].accountEmail, 'one@example.com');
});

test('fetchCodexLimits keeps the live system account visible alongside managed accounts', async () => {
  const seenHomes = [];
  const providers = await fetchCodexLimits({
    codexManagedAccounts: [
      { id: 'two', email: 'two@example.com', homePath: '/tmp/token-monitor-codex/two' }
    ]
  }, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    ...noLiveAuth,
    readCodexRpc: async (deps) => {
      const home = deps.env.CODEX_HOME || '<live>';
      seenHomes.push(home);
      return home === '<live>'
        ? codexPayload('live@example.com', 'app')
        : codexPayload('two@example.com');
    }
  });

  // The live login (the account the Codex app uses) is probed first and stays visible.
  assert.deepEqual(seenHomes, ['<live>', '/tmp/token-monitor-codex/two']);
  assert.deepEqual(providers.map((provider) => provider.accountEmail), ['live@example.com', 'two@example.com']);
  assert.deepEqual(providers.map((provider) => provider.sourceDetail), ['app', 'managed']);
});

test('fetchCodexLimits does not show the live account twice when it is also managed', async () => {
  const providers = await fetchCodexLimits({
    codexManagedAccounts: [
      { id: 'a', email: 'a@example.com', homePath: '/tmp/token-monitor-codex/a' }
    ]
  }, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    ...noLiveAuth,
    readCodexRpc: async (deps) => codexPayload('a@example.com', deps.env.CODEX_HOME ? undefined : 'app')
  });

  assert.equal(providers.length, 1);
  assert.equal(providers[0].accountEmail, 'a@example.com');
  assert.equal(providers[0].sourceDetail, 'app');
});

test('fetchCodexLimits carries the managed workspace label into the live account', async () => {
  const idToken = makeIdToken({ email: 'member@example.com' });
  const providers = await fetchCodexLimits({
    codexManagedAccounts: [
      {
        id: 'team',
        email: 'member@example.com',
        workspaceAccountId: 'workspace-team',
        workspaceLabel: 'Acme Team',
        homePath: '/tmp/token-monitor-codex/team'
      }
    ]
  }, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    codexAuthPath: '/fake/.codex/auth.json',
    readFileSync: () => JSON.stringify({
      tokens: { account_id: 'workspace-team', id_token: idToken }
    }),
    readCodexRpc: async (deps) => codexPayload(
      'member@example.com',
      deps.env.CODEX_HOME ? undefined : 'app'
    )
  });

  assert.equal(providers.length, 1);
  assert.equal(providers[0].sourceDetail, 'app');
  assert.equal(providers[0].accountName, 'Acme Team');
});

test('fetchCodexLimits dedups the live account against the same managed account by account id (no email needed)', async () => {
  const sharedKey = hashAccountKey('acct_shared');
  const idToken = makeIdToken({ chatgpt_account_id: 'acct_shared' }); // no email claim
  const providers = await fetchCodexLimits({
    codexManagedAccounts: [
      { id: 'm', email: '', accountKey: sharedKey, homePath: '/tmp/token-monitor-codex/m' }
    ]
  }, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    codexAuthPath: '/fake/.codex/auth.json',
    readFileSync: () => JSON.stringify({ tokens: { id_token: idToken } }),
    readCodexRpc: async (deps) => ({
      account: { planType: 'plus' },
      rateLimits: { primary: { usedPercent: 3, resetsAt: '2026-06-01T05:00:00Z', windowDurationMins: 300 } },
      sourceDetail: deps.env.CODEX_HOME ? undefined : 'app'
    })
  });

  assert.equal(providers.length, 1);
  assert.equal(providers[0].accountKey, sharedKey);
  assert.equal(providers[0].sourceDetail, 'app'); // the live representation is kept
});

test('fetchCodexLimits fills the live account email from auth.json when the RPC omits it', async () => {
  const idToken = makeIdToken({ email: 'live@example.com', chatgpt_account_id: 'acct_live' });
  const providers = await fetchCodexLimits({
    codexManagedAccounts: [
      { id: 'm', email: 'managed@example.com', accountKey: 'sha256:managed', homePath: '/tmp/token-monitor-codex/m' }
    ]
  }, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    codexAuthPath: '/fake/.codex/auth.json',
    readFileSync: (p) => {
      assert.equal(p, '/fake/.codex/auth.json');
      return JSON.stringify({ tokens: { id_token: idToken } });
    },
    readCodexRpc: async (deps) => {
      // Live RPC returns no email (the real-world bug); managed home returns its own.
      if (!deps.env.CODEX_HOME) {
        return { account: { planType: 'plus' }, rateLimits: { primary: { usedPercent: 2, resetsAt: '2026-06-01T05:00:00Z', windowDurationMins: 300 } }, sourceDetail: 'app' };
      }
      return codexPayload('managed@example.com');
    }
  });

  const live = providers.find((provider) => provider.sourceDetail === 'app');
  assert.ok(live, 'live account should be present');
  assert.equal(live.accountEmail, 'live@example.com');
  assert.match(live.accountKey, /^sha256:[0-9a-f]{64}$/);
});

test('fetchCodexLimits retries the next command after a Codex stdin transport failure', async () => {
  const { EventEmitter } = require('node:events');
  const commands = [];
  const accountReadParams = [];
  const providers = await fetchCodexLimits({}, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    platform: 'darwin',
    existsSync: () => true,
    ...noLiveAuth,
    spawn: (command) => {
      commands.push(command);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = new EventEmitter();
      child.kill = () => {};
      child.stdin.write = (line) => {
        if (commands.length === 1) {
          const error = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
          queueMicrotask(() => child.stdin.emit('error', error));
          return;
        }
        const message = JSON.parse(String(line));
        const respond = (result) => {
          queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ id: message.id, result })}\n`));
        };
        if (message.method === 'initialize') respond({});
        if (message.method === 'account/rateLimits/read') {
          respond({
            rateLimits: {
              primary: {
                usedPercent: 4,
                resetsAt: '2026-06-01T05:00:00Z',
                windowDurationMins: 300
              }
            }
          });
        }
        if (message.method === 'account/read') {
          accountReadParams.push(message.params);
          respond({ account: { email: 'live@example.com', planType: 'plus' } });
        }
      };
      return child;
    }
  });

  assert.deepEqual(commands, [
    '/Applications/Codex.app/Contents/Resources/codex',
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
  ]);
  assert.deepEqual(accountReadParams, [{ refreshToken: false }]);
  assert.equal(providers.status, 'ok');
  assert.equal(providers.windows[0].remainingPercent, 96);
});

test('fetchCodexLimits retries another command when optional account read loses its stdin transport', async () => {
  const { EventEmitter } = require('node:events');
  const commands = [];
  const providers = await fetchCodexLimits({}, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    platform: 'darwin',
    existsSync: () => true,
    codexEmptyQuotaRetryDelayMs: 0,
    ...noLiveAuth,
    spawn: (command) => {
      commands.push(command);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = new EventEmitter();
      child.kill = () => {};
      child.stdin.write = (line) => {
        const message = JSON.parse(String(line));
        const respond = (result) => {
          queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ id: message.id, result })}\n`));
        };
        if (commands.length === 1) {
          if (message.method === 'initialize') respond({});
          if (message.method === 'account/rateLimits/read') {
            respond({ rateLimits: { planType: 'plus' }, rateLimitsByLimitId: {} });
          }
          if (message.method === 'account/read') {
            const error = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
            queueMicrotask(() => child.stdin.emit('error', error));
          }
          return;
        }
        if (message.method === 'initialize') respond({});
        if (message.method === 'account/rateLimits/read') {
          respond({
            rateLimits: {
              primary: {
                usedPercent: 7,
                resetsAt: '2026-06-01T05:00:00Z',
                windowDurationMins: 300
              }
            }
          });
        }
        if (message.method === 'account/read') {
          respond({ account: { email: 'fallback@example.com', planType: 'plus' } });
        }
      };
      return child;
    }
  });

  assert.deepEqual(commands, [
    '/Applications/Codex.app/Contents/Resources/codex',
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
  ]);
  assert.equal(providers.status, 'ok');
  assert.equal(providers.accountEmail, 'fallback@example.com');
  assert.equal(providers.windows[0].remainingPercent, 93);
});

test('fetchCodexLimits retries empty Codex quota reads without losing either reading', async t => {
  const { EventEmitter } = require('node:events');
  const credits = { hasCredits: true, balance: '88' };
  const primary = { usedPercent: 4, resetsAt: '2026-06-01T05:00:00Z', windowDurationMins: 300 };
  const spark = { codex: {}, 'gpt-5.3-codex-spark': { limitName: 'Spark', primary: { ...primary, usedPercent: 20 } } };
  const cases = [
    { name: 'empty then quota', first: {}, retry: { primary }, expected: [96, null] },
    { name: 'empty then credits only', first: {}, retry: { credits }, expected: [null, 88] },
    { name: 'additional quota then credits only', first: {}, firstBuckets: spark, retry: { credits }, expected: [80, 88] },
    { name: 'credits then quota without credits', first: { credits }, retry: { primary }, expected: [96, 88] },
    { name: 'credits then explicit unfunded zero', first: { credits }, retry: { credits: { hasCredits: false, balance: '0' } }, expected: [null, null] },
    { name: 'credits then retry disconnects', first: { credits }, retry: null, expected: [null, 88] },
    { name: 'credits then account lookup disconnects', first: { credits }, disconnectDuringAccount: true, expected: [null, 88] }
  ];
  for (const { name, first, firstBuckets, retry, disconnectDuringAccount, expected } of cases) {
    await t.test(name, async () => {
      let spawns = 0;
      let rateLimitReads = 0;
      const provider = await fetchCodexLimits({}, {
        now: () => Date.parse('2026-06-01T00:00:00Z'),
        env: { PATH: '/usr/bin' },
        codexCommand: 'codex',
        codexEmptyQuotaRetryDelayMs: 0,
        ...noLiveAuth,
        spawn: () => {
          spawns += 1;
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.stdin = {
            write(line) {
              const message = JSON.parse(String(line));
              const respond = result => queueMicrotask(() => child.stdout.emit('data', JSON.stringify({ id: message.id, result }) + '\n'));
              const disconnect = () => queueMicrotask(() => child.emit('close', 1));
              if (message.method === 'initialize') respond({});
              if (message.method === 'account/read') {
                if (disconnectDuringAccount) disconnect();
                else respond({ account: { email: 'live@example.com', planType: 'plus' } });
              }
              if (message.method === 'account/rateLimits/read') {
                const snapshot = ++rateLimitReads === 1 ? first : retry;
                if (snapshot) {
                  respond({
                    rateLimits: { planType: 'plus', ...snapshot },
                    ...(rateLimitReads === 1 && firstBuckets ? { rateLimitsByLimitId: firstBuckets } : {})
                  });
                } else disconnect();
              }
            }
          };
          child.kill = () => {};
          return child;
        }
      });
      assert.equal(spawns, 1);
      assert.equal(rateLimitReads, disconnectDuringAccount ? 1 : 2);
      assert.equal(provider.status, 'ok');
      assert.equal(provider.accountLabel, 'Plus');
      assert.deepEqual([
        provider.windows.find(window => window.kind === 'session')?.remainingPercent ?? null,
        provider.windows.find(window => window.metric === 'credits')?.remaining ?? null
      ], expected);
    });
  }
});

test('fetchCodexLimits gives Codex RPC a generous default timeout', async () => {
  const { EventEmitter } = require('node:events');
  const originalSetTimeout = global.setTimeout;
  const delays = [];
  global.setTimeout = (fn, delay, ...args) => {
    delays.push(delay);
    return originalSetTimeout(fn, delay, ...args);
  };
  try {
    const provider = await fetchCodexLimits({}, {
      now: () => Date.parse('2026-06-01T00:00:00Z'),
      env: { PATH: '/usr/bin' },
      codexCommand: 'codex',
      ...noLiveAuth,
      spawn: () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = {
          write(line) {
            const message = JSON.parse(String(line));
            const respond = (result) => {
              queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ id: message.id, result })}\n`));
            };
            if (message.method === 'initialize') respond({});
            if (message.method === 'account/rateLimits/read') {
              respond({
                rateLimits: {
                  primary: {
                    usedPercent: 4,
                    resetsAt: '2026-06-01T05:00:00Z',
                    windowDurationMins: 300
                  }
                }
              });
            }
            if (message.method === 'account/read') respond({ account: { email: 'live@example.com', planType: 'plus' } });
          }
        };
        child.kill = () => {};
        return child;
      }
    });

    assert.equal(provider.status, 'ok');
    assert.ok(delays.some((delay) => delay >= 20_000), `expected a Codex RPC timeout >= 20000ms, got ${delays.join(', ')}`);
  } finally {
    global.setTimeout = originalSetTimeout;
  }
});

test('fetchCodexLimits does not retry usage-based Codex plans without quota windows', async () => {
  const { EventEmitter } = require('node:events');
  const cases = [
    { planType: 'enterprise_cbp_usage_based', label: 'Enterprise' },
    { planType: 'self serve business usage based', label: 'Business' }
  ];

  for (const { planType, label } of cases) {
    let spawns = 0;
    let rateLimitReads = 0;
    const providers = await fetchCodexLimits({}, {
      now: () => Date.parse('2026-06-01T00:00:00Z'),
      env: { PATH: '/usr/bin' },
      codexCommand: 'codex',
      codexEmptyQuotaRetryDelayMs: 0,
      ...noLiveAuth,
      spawn: () => {
        spawns += 1;
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = {
          write(line) {
            const message = JSON.parse(String(line));
            const respond = (result) => {
              queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ id: message.id, result })}\n`));
            };
            if (message.method === 'initialize') respond({});
            if (message.method === 'account/rateLimits/read') {
              rateLimitReads += 1;
              respond({
                rateLimits: { planType },
                rateLimitsByLimitId: {}
              });
            }
            if (message.method === 'account/read') respond({ account: { email: 'live@example.com', planType } });
          }
        };
        child.kill = () => {};
        return child;
      }
    });

    assert.equal(spawns, 1);
    assert.equal(rateLimitReads, 1);
    assert.equal(providers.status, 'ok');
    assert.equal(providers.accountLabel, label);
    assert.deepEqual(providers.windows, []);
  }
});

test('Codex exhausted quota remains a live provider with zero remaining window', () => {
  const provider = mapCodexRateLimitsToProvider({
    account: { planType: 'plus' },
    rateLimits: {
      rateLimitReachedType: 'primary',
      primary: {
        usedPercent: 100,
        resetsAt: '2026-06-01T05:00:00Z',
        windowDurationMins: 300
      },
      secondary: {
        usedPercent: 39,
        resetsAt: '2026-06-06T00:00:00Z',
        windowDurationMins: 10080
      }
    }
  }, {
    source: 'rpc',
    sourceDetail: 'app',
    updatedAt: '2026-06-01T00:00:00Z'
  });

  assert.equal(provider.status, 'ok');
  assert.equal(provider.accountLabel, 'Plus');
  assert.equal(provider.windows[0].kind, 'session');
  assert.equal(provider.windows[0].remainingPercent, 0);
  assert.equal(provider.windows[1].kind, 'weekly');
  assert.equal(provider.windows[1].remainingPercent, 61);
});

test('Codex provider preserves manual reset credits from RPC payload', () => {
  const provider = mapCodexRateLimitsToProvider({
    account: { planType: 'plus' },
    rateLimits: {
      primary: {
        usedPercent: 54,
        resetsAt: 1782801999,
        windowDurationMins: 300
      },
      secondary: {
        usedPercent: 8,
        resetsAt: 1783388799,
        windowDurationMins: 10080
      }
    },
    rateLimitResetCredits: {
      availableCount: 2,
      nextExpiresAt: '2026-07-18T23:00:00Z',
      expirations: [
        '2026-07-18T23:00:00Z',
        '2026-07-19T01:00:00Z'
      ]
    }
  }, {
    source: 'rpc',
    sourceDetail: 'app',
    updatedAt: '2026-06-30T00:00:00Z'
  });

  assert.deepEqual(provider.resetCredits, {
    availableCount: 2,
    nextExpiresAt: '2026-07-18T23:00:00.000Z',
    expirations: [
      '2026-07-18T23:00:00.000Z',
      '2026-07-19T01:00:00.000Z'
    ]
  });
});

test('fetchCodexLimits keeps reset credits returned by the Codex RPC reader', async () => {
  const { EventEmitter } = require('node:events');
  const providers = await fetchCodexLimits({}, {
    now: () => Date.parse('2026-06-30T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    codexCommand: 'codex',
    ...noLiveAuth,
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = {
        write(line) {
          const message = JSON.parse(String(line));
          const respond = (result) => {
            queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ id: message.id, result })}\n`));
          };
          if (message.method === 'initialize') respond({});
          if (message.method === 'account/rateLimits/read') {
            respond({
              rateLimits: {
                primary: { usedPercent: 54, resetsAt: '2026-06-30T05:00:00Z', windowDurationMins: 300 },
                secondary: { usedPercent: 8, resetsAt: '2026-07-07T00:00:00Z', windowDurationMins: 10080 }
              },
              rateLimitResetCredits: { availableCount: 2 }
            });
          }
          if (message.method === 'account/read') respond({ account: { email: 'live@example.com', planType: 'plus' } });
        }
      };
      child.kill = () => {};
      return child;
    }
  });

  assert.equal(providers.resetCredits.availableCount, 2);
});

test('fetchCodexLimits augments reset credits expiry from the Codex OAuth endpoint', async () => {
  const idToken = makeIdToken({ email: 'live@example.com', chatgpt_account_id: 'acct_live' });
  const fetches = [];
  const providers = await fetchCodexLimits({}, {
    now: () => Date.parse('2026-06-30T00:00:00Z'),
    env: { PATH: '/usr/bin', CODEX_HOME: '/tmp/token-monitor-codex/live' },
    codexAuthPath: '/tmp/token-monitor-codex/live/auth.json',
    codexCommand: 'codex',
    readFileSync: (file) => {
      if (String(file).endsWith('auth.json')) {
        return JSON.stringify({ tokens: { access_token: 'access-token', id_token: idToken } });
      }
      if (String(file).endsWith('config.toml')) {
        return 'chatgpt_base_url = "https://chatgpt.com/backend-api/"\n';
      }
      throw new Error(`unexpected read ${file}`);
    },
    fetch: async (url, options) => {
      fetches.push({ url, options });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          credits: [
            {
              id: 'expired',
              status: 'available',
              expires_at: '2026-06-17T00:39:53Z'
            },
            {
              id: 'later',
              status: 'available',
              expires_at: '2026-07-18T00:39:53.731630Z'
            },
            {
              id: 'earlier',
              status: 'available',
              expires_at: '2026-07-12T04:03:43.263391Z'
            },
            {
              id: 'future-status',
              status: 'future_status',
              expires_at: '2026-07-10T04:03:43Z'
            }
          ],
          available_count: 2
        })
      };
    },
    readCodexUsage: async () => ({
      account: { email: 'live@example.com', planType: 'plus' },
      rateLimits: {
        primary: { usedPercent: 54, resetsAt: '2026-06-30T05:00:00Z', windowDurationMins: 300 }
      },
      rateLimitResetCredits: { availableCount: 2 },
      sourceDetail: 'app'
    })
  });

  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].url, 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits');
  assert.equal(fetches[0].options.headers.authorization, 'Bearer access-token');
  assert.equal(fetches[0].options.headers['chatgpt-account-id'], 'acct_live');
  assert.equal(fetches[0].options.headers['openai-beta'], 'codex-1');
  assert.equal(fetches[0].options.headers.originator, 'Codex Desktop');
  assert.deepEqual(providers.resetCredits, {
    availableCount: 2,
    nextExpiresAt: '2026-07-12T04:03:43.263Z',
    expirations: [
      '2026-07-12T04:03:43.263Z',
      '2026-07-18T00:39:53.731Z'
    ]
  });
});

test('LimitsRuntime compatibility snapshot probes initially and reuses the configured TTL', async () => {
  let now = Date.parse('2026-07-21T00:00:00.000Z');
  let calls = 0;
  const collector = createLimitsCollector({
    limitProviders: ['codex'],
    limitsRefreshMs: 60_000
  }, {
    now: () => now,
    providerFetchers: {
      codex: async () => {
        calls += 1;
        return codexProvider('sha256:codex-a', 'a@example.com', 80, new Date(now).toISOString());
      }
    }
  });

  assert.equal((await collector.snapshot()).providers.length, 1);
  assert.equal(calls, 1);
  now += 59_999;
  await collector.snapshot();
  assert.equal(calls, 1);
  now += 1;
  await collector.snapshot();
  assert.equal(calls, 2);
  collector.stop();
});

test('a scoped refresh of one live Codex row never returns the account signed in now', async () => {
  // The row was read through RPC while account A was signed in; B has signed in
  // since. A refresh scoped to A must not hand back B, which the runtime would
  // file under A's identity.
  const liveDeps = (email) => ({
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({ tokens: { access_token: 'access-token', account_id: `ws-${email}`,
      id_token: makeIdToken({ email, 'https://api.openai.com/auth': { chatgpt_account_id: `ws-${email}` } }) } }),
    readCodexUsage: async () => ({ rate_limit: { primary_window: { used_percent: 10, reset_at: 1_770_000_000, limit_window_seconds: 18_000 } } }),
    readCodexResetCredits: async () => null
  });
  const signedInNow = await fetchCodexLimits({}, liveDeps('b@example.com'));
  const scope = (fields) => ({ provider: 'codex', sourceDetail: 'cli', ...fields });
  // Nothing comes back instead: a retryable status would back off the whole
  // provider for an account that is gone.
  assert.deepEqual(await fetchCodexLimits({ limitRefreshScope: scope({ accountKey: 'key-for-a' }) }, liveDeps('b@example.com')), []);
  // A keyless scope naming A by email gets nothing rather than B's reading.
  assert.deepEqual(await fetchCodexLimits({ limitRefreshScope: scope({ accountEmail: 'a@example.com' }) }, liveDeps('b@example.com')), []);
  const same = await fetchCodexLimits({ limitRefreshScope: scope({ accountKey: signedInNow.accountKey }) }, liveDeps('b@example.com'));
  assert.equal(same.accountKey, signedInNow.accountKey);
});

test('fetchCodexLimits reads top-up credits from OAuth usage responses', async () => {
  const fetchWithCredits = async (credits, extra = {}) => fetchCodexLimits({}, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    readFileSync: () => JSON.stringify({
      tokens: {
        access_token: 'access-token',
        account_id: 'ws_live',
        id_token: makeIdToken({ email: 'live@example.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'ws_live' } })
      }
    }),
    readCodexUsage: async () => ({
      plan_type: 'plus',
      rate_limit: {
        primary_window: { used_percent: 25, reset_at: 1_770_000_000, limit_window_seconds: 18_000 },
        secondary_window: { used_percent: 40, reset_at: 1_770_500_000, limit_window_seconds: 604_800 }
      },
      credits,
      ...extra
    }),
    readCodexResetCredits: async () => null
  });

  const funded = await fetchWithCredits({ has_credits: true, unlimited: false, balance: '61081.0898345000' });
  assert.equal(funded.balance, null);
  assert.deepEqual(funded.windows.map((window) => [window.kind, window.metric || '', window.label]), [
    ['session', '', ''],
    ['weekly', '', ''],
    ['billing', 'credits', 'Credits']
  ]);
  const creditsWindow = funded.windows.find((window) => window.metric === 'credits');
  assert.equal(creditsWindow.remaining, 61081.0898345);
  assert.equal(creditsWindow.currency, 'CREDITS');
  assert.equal(creditsWindow.showMeter, false);
  assert.equal(creditsWindow.detail, '');

  const activeZero = await fetchWithCredits({ has_credits: true, unlimited: false, balance: '0' });
  const zeroWindow = activeZero.windows.find((window) => window.metric === 'credits');
  assert.equal(zeroWindow.remaining, 0);
  assert.equal(zeroWindow.currency, 'CREDITS');
  assert.equal(zeroWindow.showMeter, false);

  const unlimited = await fetchWithCredits({ has_credits: false, unlimited: true, balance: null });
  const unlimitedWindow = unlimited.windows.find((window) => window.metric === 'credits');
  assert.equal(unlimitedWindow.remaining, null);
  assert.equal(unlimitedWindow.currency, 'CREDITS');
  assert.equal(unlimitedWindow.detail, 'Unlimited');
  assert.equal(unlimitedWindow.showMeter, false);

  for (const omitted of [
    null,
    { has_credits: false, unlimited: false, balance: null },
    { has_credits: false, unlimited: false, balance: '0' },
    { has_credits: true, unlimited: false, balance: null },
    { has_credits: true, unlimited: false, balance: 'abc' },
    { has_credits: true, unlimited: false, balance: '-5' },
    { has_credits: true, unlimited: false, balance: '0x10' }
  ]) {
    const provider = await fetchWithCredits(omitted);
    assert.equal(provider.windows.some((window) => window.metric === 'credits'), false, JSON.stringify(omitted));
  }

  const creditsOnly = await fetchWithCredits(
    { has_credits: true, unlimited: false, balance: '420.5' },
    { plan_type: 'enterprise_cbp_usage_based', rate_limit: null }
  );
  assert.equal(creditsOnly.status, 'ok');
  assert.equal(creditsOnly.windows.length, 1);
  assert.equal(creditsOnly.windows[0].metric, 'credits');
  assert.equal(creditsOnly.windows[0].remaining, 420.5);
});

test('Codex RPC reads top-up credits and preserves credits-only snapshots when account read fails', async () => {
  const { EventEmitter } = require('node:events');
  const runRpc = (rateLimitResult, accountError = false) => fetchCodexLimits({}, {
    now: () => Date.parse('2026-06-01T00:00:00Z'),
    env: { PATH: '/usr/bin' },
    codexCommand: 'codex',
    codexEmptyQuotaRetryDelayMs: 0,
    ...noLiveAuth,
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = {
        write(line) {
          const message = JSON.parse(String(line));
          const emit = (payload) => queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify(payload)}\n`));
          if (message.method === 'initialize') emit({ id: message.id, result: {} });
          if (message.method === 'account/rateLimits/read') emit({ id: message.id, result: rateLimitResult });
          if (message.method === 'account/read') {
            emit(accountError
              ? { id: message.id, error: { message: 'account unavailable' } }
              : { id: message.id, result: { account: { email: 'live@example.com', planType: 'pro' } } });
          }
        }
      };
      child.kill = () => {};
      return child;
    }
  });

  const rpc = await runRpc({
    rateLimits: {
      limitId: 'codex',
      primary: { usedPercent: 10, resetsAt: '2026-06-01T05:00:00Z', windowDurationMins: 300 },
      credits: { hasCredits: true, unlimited: false, balance: '1250.25' },
      planType: 'pro'
    },
    rateLimitsByLimitId: {
      codex: {
        limitId: 'codex',
        primary: { usedPercent: 10, resetsAt: '2026-06-01T05:00:00Z', windowDurationMins: 300 },
        credits: { hasCredits: true, unlimited: false, balance: '1250.25' },
        planType: 'pro'
      }
    }
  });
  assert.equal(rpc.status, 'ok');
  const creditsWindow = rpc.windows.find((window) => window.metric === 'credits');
  assert.equal(creditsWindow.remaining, 1250.25);
  assert.equal(creditsWindow.currency, 'CREDITS');
  assert.equal(creditsWindow.showMeter, false);

  const creditsOnly = await runRpc({
    rateLimits: { credits: { hasCredits: true, unlimited: false, balance: '88' } },
    rateLimitsByLimitId: { codex: { credits: { hasCredits: true, unlimited: false, balance: '88' } } }
  }, true);
  assert.equal(creditsOnly.status, 'ok');
  assert.equal(creditsOnly.windows.length, 1);
  assert.equal(creditsOnly.windows[0].remaining, 88);

  await assert.rejects(
    runRpc({
      rateLimits: { credits: { hasCredits: false, unlimited: false, balance: '0' } },
      rateLimitsByLimitId: { codex: { credits: { hasCredits: false, unlimited: false, balance: '0' } } }
    }, true),
    (error) => error?.status === 'notConfigured'
  );
});

test('Codex alternate rate limit buckets keep credits only when every bucket agrees', () => {
  const window = { usedPercent: 15, resetsAt: '2026-06-01T05:00:00Z', windowDurationMins: 300 };
  const agreed = mapCodexRateLimitsToProvider({
    rateLimitsByLimitId: {
      'gpt-5.4': { primary: window, credits: { hasCredits: true, unlimited: false, balance: '300.5' } },
      'gpt-5.4-mini': { primary: { ...window }, credits: { has_credits: true, unlimited: false, balance: 300.5 } }
    }
  }, { source: 'rpc', updatedAt: '2026-06-01T00:00:00Z' });
  assert.equal(agreed.windows.find((entry) => entry.metric === 'credits')?.remaining, 300.5);

  const conflicted = mapCodexRateLimitsToProvider({
    rateLimitsByLimitId: {
      'gpt-5.4': { primary: window, credits: { hasCredits: true, unlimited: false, balance: '300.5' } },
      'gpt-5.4-mini': { credits: { hasCredits: true, unlimited: false, balance: '100' } }
    }
  }, { source: 'rpc', updatedAt: '2026-06-01T00:00:00Z' });
  assert.equal(conflicted.windows.some((entry) => entry.metric === 'credits'), false);
  assert.equal(conflicted.windows.find(entry => entry.kind === 'session')?.remainingPercent, 85);

  const walletOnly = mapCodexRateLimitsToProvider({
    rateLimitsByLimitId: {
      'gpt-5.4': { credits: { hasCredits: true, balance: '300.5' } },
      'gpt-5.4-mini': { credits: { has_credits: true, balance: 300.5 } }
    }
  }, { source: 'rpc', updatedAt: '2026-06-01T00:00:00Z' });
  assert.equal(walletOnly.windows.find(entry => entry.metric === 'credits')?.remaining, 300.5);
});
