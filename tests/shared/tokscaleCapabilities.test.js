'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  createTokscaleCapabilityResolver,
  filterSupportedClients,
  parseRejectedClientCapabilities,
  parseSupportedClients
} = require('../../src/shared/tokscaleCapabilities');
const { tokscaleClientFilter } = require('../../src/shared/collector');

test('parseSupportedClients accepts wrapped possible values output', () => {
  const supported = parseSupportedClients(
    '  --client <CLIENTS> [possible values: claude,\n    antigravity-cli, dsh, synthetic]\n'
  );
  assert.deepEqual([...supported], ['claude', 'antigravity-cli', 'dsh', 'synthetic']);
});

test('parseSupportedClients ignores an unrelated flag\'s possible-values list that appears first', () => {
  const help =
    '  --format <FORMAT> [possible values: json, table]\n' +
    '  --client <CLIENTS> [possible values: claude, dsh]\n';
  const supported = parseSupportedClients(help);
  assert.deepEqual([...supported], ['claude', 'dsh']);
});

test('parseSupportedClients rejects help text that never mentions --client', () => {
  assert.throws(
    () => parseSupportedClients('  --format <FORMAT> [possible values: json, table]\n'),
    /did not mention --client/
  );
});

test('parseSupportedClients does not borrow a later flag\'s possible-values list', () => {
  const help =
    '  --client <CLIENTS>\n' +
    '  --format <FORMAT> [possible values: json, table]\n';
  assert.throws(
    () => parseSupportedClients(help),
    /did not list --client possible values/
  );
});

test('parseSupportedClients does not borrow a later short+long flag\'s possible-values list', () => {
  const help =
    '  --client <CLIENTS>\n' +
    '  -f, --format <FORMAT> [possible values: json, table]\n';
  assert.throws(
    () => parseSupportedClients(help),
    /did not list --client possible values/
  );
});

test('a client rejection can supply wrapped enum values independently of the named id', () => {
  const stderr = "error: invalid value 'qodercn' for '--client <CLIENTS>'\r\n" +
    '  [possible values: claude,\r\n  codex, antigravity-cli]\r\n';
  assert.deepEqual([...parseRejectedClientCapabilities(stderr)], ['claude', 'codex', 'antigravity-cli']);
});

test('an incomplete client rejection or another flag cannot supply capabilities', () => {
  assert.equal(parseRejectedClientCapabilities(
    "error: invalid value 'dsh' for '--client <CLIENTS>'\n  [possible values: claude, codex"
  ), null);
  assert.equal(parseRejectedClientCapabilities(
    "error: invalid value 'bogus' for '--group-by <GROUP>'\n  [possible values: client, model]\n\n" +
    'Usage: tokscale --group-by <GROUP> --client <CLIENTS>'
  ), null);
});

test('filterSupportedClients preserves order and removes unsupported ids', () => {
  assert.equal(
    filterSupportedClients('claude,dsh,claude,unknown', new Set(['claude', 'dsh'])),
    'claude,dsh,claude'
  );
});

test('capability filtering expands aliases before intersection', () => {
  const expanded = tokscaleClientFilter('antigravity,claude');
  assert.equal(
    filterSupportedClients(expanded, new Set(['antigravity-cli', 'claude'])),
    'antigravity-cli,claude'
  );
});

test('capability resolver probes once per binary identity and caches the result', async () => {
  let probes = 0;
  const resolver = createTokscaleCapabilityResolver({});
  const probeFn = async () => { probes += 1; return new Set(['claude', 'dsh']); };

  assert.equal(resolver.known('bundled|one'), undefined);
  const results = await Promise.all([
    resolver.probe('bundled|one', probeFn),
    resolver.probe('bundled|one', probeFn)
  ]);
  assert.deepEqual(results.map((set) => [...set]), [['claude', 'dsh'], ['claude', 'dsh']]);
  assert.equal(probes, 1);
  assert.deepEqual([...resolver.known('bundled|one')], ['claude', 'dsh']);

  await resolver.probe('bundled|two', probeFn);
  assert.equal(probes, 2);
});

test('a failed capability probe can recover on a later scan after the retry delay', async (t) => {
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  let warnings = 0;
  let attempts = 0;
  const resolver = createTokscaleCapabilityResolver({ warn: () => { warnings += 1; } });
  const key = 'bundled|offline';
  const probeFn = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('offline');
    return new Set(['claude']);
  };

  assert.equal(await resolver.probe(key, probeFn), null);
  now += 29_999;
  assert.equal(await resolver.probe(key, probeFn), null);
  assert.equal(attempts, 1);
  assert.equal(warnings, 1);
  assert.equal(resolver.known(key), undefined);

  now += 1;
  const recovered = await Promise.all([resolver.probe(key, probeFn), resolver.probe(key, probeFn)]);
  assert.deepEqual(recovered, [new Set(['claude']), new Set(['claude'])]);
  assert.equal(attempts, 2);
  assert.deepEqual(resolver.known(key), new Set(['claude']));
});

test('an unconfirmed probe termination prevents further probes for that binary', async (t) => {
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  const resolver = createTokscaleCapabilityResolver();
  const probeFn = t.mock.fn(async () => {
    throw Object.assign(new Error('child did not close'), { code: 'termination-unconfirmed' });
  });

  assert.equal(await resolver.probe('bundled|stuck', probeFn), null);
  now += 60_000;
  assert.equal(await resolver.probe('bundled|stuck', probeFn), null);
  assert.equal(probeFn.mock.callCount(), 1);
  assert.deepEqual(
    await resolver.probe('bundled|replacement', async () => new Set(['claude'])),
    new Set(['claude'])
  );
});

test('resolver reset clears both the capability cache and the warned set', async () => {
  let attempts = 0;
  let warnings = 0;
  const resolver = createTokscaleCapabilityResolver({ warn: () => { warnings += 1; } });
  const probeFn = async () => { attempts += 1; throw new Error('offline'); };

  await resolver.probe('bundled|x', probeFn);
  resolver.reset();
  await resolver.probe('bundled|x', probeFn);
  assert.equal(attempts, 2);
  assert.equal(warnings, 2);
});
