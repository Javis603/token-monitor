'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const {
  createLiveTokenRateTracker,
  createLiveTokenRateGroupTracker
} = require(path.join(__dirname, '..', '..', 'src', 'electron', 'renderer', 'tokenRatePresentation.js'));

// A device period with per-session timing counters, as the collector publishes it.
function period(sessions, burnPerOutput = 1000) {
  const entries = Object.entries(sessions);
  const timedOutputTokens = entries.reduce((sum, [, s]) => sum + s.out, 0);
  const timedDurationMs = entries.reduce((sum, [, s]) => sum + s.ms, 0);
  return {
    capabilities: { throughput: true },
    timedTokens: timedOutputTokens * burnPerOutput,
    timedOutputTokens,
    timedDurationMs,
    sessions: Object.fromEntries(entries.map(([key, s]) => [key, {
      client: 'claude', sessionId: key, timedOutputTokens: s.out, timedDurationMs: s.ms
    }]))
  };
}

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms) => { now += ms; } };
}

test('overlapping sessions on one device add their rates instead of averaging', () => {
  // Measured 2026-11-29 10:51:38 PM PT: 2,095 output tokens in an 11.6 s upload step
  // across two parallel Claude sessions, each generating for the whole step. The old
  // device-level ratio showed ~90 tok/s; the real throughput was ~181 tok/s.
  const time = clock();
  const tracker = createLiveTokenRateTracker({ now: time.now });
  tracker.reset(period({ a: { out: 10_000, ms: 100_000 }, b: { out: 20_000, ms: 200_000 } }));
  time.advance(11_600);
  const sample = tracker.observe(period({ a: { out: 11_048, ms: 111_600 }, b: { out: 21_047, ms: 211_600 } }));
  assert.ok(Math.abs(sample.speed - 2095 / 11.6) < 1, `speed ${sample.speed}`);
  assert.ok(sample.speed > 175 && sample.speed < 185);
});

test('the measured overlap step no longer shows the 85 tok/s average', () => {
  // Same step with the session durations tokscale actually recorded (24.68 s of model
  // time in total): old headline 84.9 tok/s, each session ~85 tok/s, so ~170 combined.
  const time = clock();
  const tracker = createLiveTokenRateTracker({ now: time.now });
  tracker.reset(period({ a: { out: 0, ms: 0 }, b: { out: 0, ms: 0 } }));
  time.advance(11_600);
  const sample = tracker.observe(period({ a: { out: 1048, ms: 12_340 }, b: { out: 1047, ms: 12_340 } }));
  assert.ok(Math.abs(sample.speed - (1048 / 12.34 + 1047 / 12.34)) < 0.01);
  assert.ok(sample.speed > 165, `speed ${sample.speed}`);
});

test('a single session keeps the existing rate and burn', () => {
  const time = clock();
  const withSessions = createLiveTokenRateTracker({ now: time.now });
  const withoutSessions = createLiveTokenRateTracker({ now: time.now });
  const strip = (p) => { const { sessions, ...rest } = p; return rest; };
  const first = period({ a: { out: 1000, ms: 10_000 } });
  const second = period({ a: { out: 3072, ms: 33_000 } });
  withSessions.reset(first); withoutSessions.reset(strip(first));
  time.advance(18_800);
  const a = withSessions.observe(second);
  const b = withoutSessions.observe(strip(second));
  assert.equal(a.speed, b.speed);
  assert.equal(a.burn, b.burn);
  assert.ok(Math.abs(a.speed - 2072 / 23) < 1e-9);
});

test('a session that was active within the window still counts when another posts', () => {
  const time = clock();
  const tracker = createLiveTokenRateTracker({ now: time.now });
  tracker.reset(period({ a: { out: 0, ms: 0 }, b: { out: 0, ms: 0 } }));
  time.advance(5000);
  assert.equal(tracker.observe(period({ a: { out: 500, ms: 5000 }, b: { out: 0, ms: 0 } })).speed, 100);
  time.advance(4000);
  const both = tracker.observe(period({ a: { out: 500, ms: 5000 }, b: { out: 800, ms: 4000 } }));
  assert.equal(both.speed, 300);
  // Session a's sample is past its 8 s lifetime once b has been live alone for a while.
  time.advance(5000);
  assert.equal(tracker.getSample(time.now()).speed, 200);
});

test('idle still drops to zero and then clears', () => {
  const time = clock();
  const group = createLiveTokenRateGroupTracker({ now: time.now });
  const entry = (p) => [{ id: 'device:mac', period: p }];
  group.reset(entry(period({ a: { out: 0, ms: 0 }, b: { out: 0, ms: 0 } })));
  time.advance(10_000);
  group.observe(entry(period({ a: { out: 1000, ms: 10_000 }, b: { out: 1000, ms: 10_000 } })));
  assert.equal(group.getSample().speed, 200);
  assert.equal(group.getSample().idle, false);
  time.advance(9000);
  assert.equal(group.getSample().idle, true);
  time.advance(200_000);
  assert.equal(group.getSample(), null);
});

test('inconsistent session counters fall back to the device ratio', () => {
  const time = clock();
  const tracker = createLiveTokenRateTracker({ now: time.now });
  tracker.reset(period({ a: { out: 0, ms: 0 }, b: { out: 0, ms: 0 } }));
  time.advance(10_000);
  const next = period({ a: { out: 1000, ms: 10_000 }, b: { out: 1000, ms: 10_000 } });
  next.timedOutputTokens += 500; // device step not fully accounted for by sessions
  next.timedDurationMs += 5000;
  assert.equal(tracker.observe(next).speed, 2500 / 25);
});
