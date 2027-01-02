'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const test = require('node:test');

const {
  decodeFirstFrameText,
  decodeSessionText,
  dshSessionFiles,
  dshSessionLogRank,
  indexDshSessionHeaders,
  isDshSessionLogName,
  readDshSessionHeader,
  readDshSessionState,
  resolveDshSessionsRoot,
  scanZstdFrames,
  zstdAvailable
} = require('../../src/shared/providers/dsh/sessionFiles');

const hasZstd = zstdAvailable();

test('resolveDshSessionsRoot honors DSH_HOME and falls back to ~/.dsh', () => {
  assert.equal(
    resolveDshSessionsRoot({ env: { DSH_HOME: '/custom/dsh' }, homeDir: '/home/tester' }),
    path.join('/custom/dsh', 'sessions')
  );
  assert.equal(
    resolveDshSessionsRoot({ env: {}, homeDir: '/home/tester' }),
    path.join('/home/tester', '.dsh', 'sessions')
  );
});

// Regression: dshPaths.js's joiner only inserts a separator between the
// segments it joins itself — it does not normalize separators already
// present in an input like DSH_HOME. Exercised with an explicit `platform`
// override so this is caught on any host, not only a live Windows CI run.
test('resolveDshSessionsRoot normalizes to native separators on win32 even with a forward-slash DSH_HOME', () => {
  assert.equal(
    resolveDshSessionsRoot({ env: { DSH_HOME: '/custom/dsh' }, homeDir: '/home/tester', platform: 'win32' }),
    '\\custom\\dsh\\sessions'
  );
});

test('dshSessionFiles finds session.jsonl and session.jsonl.zstd two levels deep, ignores other files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-files-'));
  const dirA = path.join(root, 'projA', 'session-1');
  const dirB = path.join(root, 'projB', 'session-2');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.writeFileSync(path.join(dirA, 'session.jsonl'), '{}');
  fs.writeFileSync(path.join(dirB, 'session.jsonl.zstd'), Buffer.from([]));
  fs.writeFileSync(path.join(dirB, 'session.jsonl.lock'), 'x');
  fs.writeFileSync(path.join(root, 'projA', 'stray.txt'), 'x'); // too shallow, not a session artifact

  const found = dshSessionFiles(root).sort();
  assert.deepEqual(found, [path.join(dirA, 'session.jsonl'), path.join(dirB, 'session.jsonl.zstd')].sort());
});

test('dshSessionFiles tolerates a missing root', () => {
  assert.deepEqual(dshSessionFiles(path.join(os.tmpdir(), 'does-not-exist-dsh-root')), []);
});

// This is the #410-style regression: dsh flushes one zstd frame per turn, so a
// multi-turn session is a concatenation of independently decodable frames. A
// decoder that runs zstdDecompressSync once over the whole buffer only
// recovers the first frame and silently drops every later message.
test('decodeSessionText recovers every frame in a multi-frame zstd transcript', { skip: !hasZstd }, () => {
  const lines = [
    JSON.stringify({ type: 'session', id: 's1' }),
    JSON.stringify({ type: 'user/message', seq: 1 }),
    JSON.stringify({ type: 'assistant/message', seq: 2 }),
    JSON.stringify({ type: 'assistant/message', seq: 3 })
  ];
  const buffer = Buffer.concat(lines.map((line) => zlib.zstdCompressSync(Buffer.from(`${line}\n`, 'utf8'))));
  const frames = scanZstdFrames(buffer);
  assert.equal(frames.length, lines.length, 'each line should decode as its own frame');

  const text = decodeSessionText('/tmp/session.jsonl.zstd', buffer);
  const decodedLines = text.split('\n').filter(Boolean);
  assert.equal(decodedLines.length, lines.length);
  assert.deepEqual(decodedLines, lines);
});

test('scanZstdFrames stops at a torn trailing frame instead of throwing', { skip: !hasZstd }, () => {
  const complete = zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"s1"}\n', 'utf8'));
  const torn = zlib.zstdCompressSync(Buffer.from('{"type":"assistant/message","seq":2}\n', 'utf8')).subarray(0, 4);
  const buffer = Buffer.concat([complete, torn]);
  const frames = scanZstdFrames(buffer);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].end, complete.length);
});

// dsh flushes one zstd frame per append batch, and a live scan reads that
// batch mid-write: the final frame is often torn. dsh's own reader
// (decompressZstdPrefix, ZSTD_e_flush) and tokscale's streaming decoder keep
// the newline-complete records a torn final frame managed to write, dropping
// only the fragment at the cut — so decodeSessionText must recover them too,
// at zstd's block granularity. A large high-entropy final record forces the
// frame to span multiple blocks so a mid-tail cut leaves the earlier complete
// records recoverable, mirroring dsh's own zstd.spec.ts fixture.
test('decodeSessionText recovers complete records inside a torn final frame', { skip: !hasZstd }, () => {
  const header = zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"s1"}\n', 'utf8'));
  const lineA = '{"type":"user/message","seq":1}\n';
  const lineB = '{"type":"assistant/message","seq":2}\n';
  const sentinel = 'TORN_SENTINEL_NEVER_RECOVERED';
  // High-entropy third record (no trailing newline) so the compressed frame is
  // large enough to span multiple zstd blocks; the sentinel sits deep in the
  // record so a partial recovery of it still cannot reach it.
  const noise = crypto.randomBytes(200 * 1024).toString('base64');
  const partial = JSON.stringify({ type: 'assistant/message', seq: 3, pad: noise + sentinel });
  const fullFrame = zlib.zstdCompressSync(Buffer.from(lineA + lineB + partial, 'utf8'));

  // Find a cut that leaves the two complete records recoverable but the third
  // truncated — the way a crash or a mid-write scan actually tears the file.
  let torn = null;
  for (const frac of [0.3, 0.4, 0.5, 0.6, 0.7, 0.8]) {
    const candidate = fullFrame.subarray(0, Math.floor(fullFrame.length * frac));
    let out;
    try { out = zlib.zstdDecompressSync(candidate, { finishFlush: zlib.constants.ZSTD_e_flush }).toString('utf8'); } catch (_) { continue; }
    if (out.includes(lineA) && out.includes(lineB) && !out.includes(sentinel)) { torn = candidate; break; }
  }
  assert.ok(torn, 'a mid-tail cut that keeps the two complete records recoverable must exist');

  const buffer = Buffer.concat([header, torn]);
  // Anti-vacuous: the torn frame is not a complete frame, so the scanner alone
  // only sees the header — without partial recovery, the two records inside the
  // torn frame would be invisible.
  assert.equal(scanZstdFrames(buffer).length, 1);

  const text = decodeSessionText('/tmp/session.jsonl.zstd', buffer);
  assert.ok(text.includes(lineA), 'the first complete record inside the torn frame must survive');
  assert.ok(text.includes(lineB), 'the second complete record inside the torn frame must survive');
  assert.ok(!text.includes(sentinel), 'the truncated third record must be dropped');
});

// The torn-frame case above is a frame cut off mid-write. The other failure
// mode is a frame whose framing is complete but whose content is corrupt — a
// checksum mismatch, say — which scanZstdFrames cannot see (it only walks the
// frame/block structure). tokscale's streaming decoder keeps every record it
// read before hitting that error, so decodeSessionText must do the same: stop
// at the first undecodable frame and keep the valid prefix, instead of letting
// the error throw the header and earlier turns away with it.
test('decodeSessionText keeps the valid prefix when a complete frame is content-corrupt', { skip: !hasZstd }, () => {
  const header = zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"s1"}\n', 'utf8'));
  const goodTurn = zlib.zstdCompressSync(Buffer.from('{"type":"assistant/message","seq":2}\n', 'utf8'));
  // Set the frame-descriptor checksum flag and append a wrong checksum: the
  // frame stays framing-complete (so scanZstdFrames sees it) but
  // zstdDecompressSync rejects it as ZSTD_error_checksum_wrong.
  const badTurn = zlib.zstdCompressSync(Buffer.from('{"type":"assistant/message","seq":3}\n', 'utf8'));
  badTurn[4] |= 0x04;
  const corrupt = Buffer.concat([badTurn, Buffer.from([0xde, 0xad, 0xbe, 0xef])]);
  const buffer = Buffer.concat([header, goodTurn, corrupt]);

  // Anti-vacuous: the corrupt frame is structurally complete, so the scanner
  // alone sees all three frames — its corruption is invisible to framing.
  assert.equal(scanZstdFrames(buffer).length, 3);

  const text = decodeSessionText('/tmp/session.jsonl.zstd', buffer);
  assert.ok(text.includes('{"type":"session","id":"s1"}'), 'the header frame must survive');
  assert.ok(text.includes('{"type":"assistant/message","seq":2}'), 'the good turn before the corrupt frame must survive');
  assert.ok(!text.includes('"seq":3'), 'the corrupt frame must be dropped');
});

// The two failure modes combine: a content-corrupt complete frame followed by
// a torn tail. The corruption boundary must win — once a complete frame fails
// to decode, nothing after it is trusted, not even a torn tail whose complete
// records a ZSTD_e_flush recovery could still read. (Before this was fixed,
// tailStart came from the last *scanned* frame, so the decoder leapt the
// corrupt frame and resurrected records from beyond the boundary.)
test('decodeSessionText does not recover a torn tail past a content-corrupt frame', { skip: !hasZstd }, () => {
  const header = zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"s1"}\n', 'utf8'));
  const goodTurn = zlib.zstdCompressSync(Buffer.from('{"type":"assistant/message","seq":2}\n', 'utf8'));
  // Framing-complete, content-corrupt frame — the same checksum fixture as the
  // prefix test above.
  const badTurn = zlib.zstdCompressSync(Buffer.from('{"type":"assistant/message","seq":3}\n', 'utf8'));
  badTurn[4] |= 0x04;
  const corrupt = Buffer.concat([badTurn, Buffer.from([0xde, 0xad, 0xbe, 0xef])]);

  // A torn tail whose complete prefix is recoverable with ZSTD_e_flush, built
  // the same way as the torn-frame test: a large multi-block frame cut
  // mid-stream so the leading record survives a partial recovery.
  const lineA = '{"type":"user/message","seq":4}\n';
  const tailSentinel = 'TAIL_SENTINEL_MUST_NOT_SURVIVE';
  const noise = crypto.randomBytes(200 * 1024).toString('base64');
  const partial = JSON.stringify({ type: 'assistant/message', seq: 5, pad: noise + tailSentinel });
  const fullTail = zlib.zstdCompressSync(Buffer.from(lineA + partial, 'utf8'));
  let torn = null;
  for (const frac of [0.3, 0.4, 0.5, 0.6, 0.7, 0.8]) {
    const candidate = fullTail.subarray(0, Math.floor(fullTail.length * frac));
    let out;
    try { out = zlib.zstdDecompressSync(candidate, { finishFlush: zlib.constants.ZSTD_e_flush }).toString('utf8'); } catch (_) { continue; }
    if (out.includes(lineA) && !out.includes(tailSentinel)) { torn = candidate; break; }
  }
  assert.ok(torn, 'a torn tail whose complete prefix is recoverable must exist');

  const buffer = Buffer.concat([header, goodTurn, corrupt, torn]);

  // Anti-vacuous in both directions: the scanner sees the corrupt frame as a
  // complete frame (its corruption is invisible to framing), and a partial
  // recovery of the torn tail alone reaches the record past the boundary — so
  // a decoder that kept using the last scanned frame as tailStart would
  // resurrect it.
  assert.equal(scanZstdFrames(buffer).length, 3);
  const tailAlone = zlib.zstdDecompressSync(torn, { finishFlush: zlib.constants.ZSTD_e_flush }).toString('utf8');
  assert.ok(tailAlone.includes(lineA), 'the torn tail alone must be partially recoverable');

  const text = decodeSessionText('/tmp/session.jsonl.zstd', buffer);
  assert.ok(text.includes('{"type":"session","id":"s1"}'), 'the header frame must survive');
  assert.ok(text.includes('{"type":"assistant/message","seq":2}'), 'the good turn before the corrupt frame must survive');
  assert.ok(!text.includes('"seq":3'), 'the corrupt frame must be dropped');
  assert.ok(!text.includes('"seq":4'), 'the recoverable record past the corruption boundary must be dropped');
});

// Session-id lookup only needs the header, which is always the first event
// dsh writes. decodeFirstFrameText must not touch later frames, so a long
// transcript's discovery cost stays O(one frame) even when a trailing frame
// is corrupt or unrelated garbage.
test('decodeFirstFrameText decodes only the first frame, ignoring a corrupt later one', { skip: !hasZstd }, () => {
  const header = zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"s1"}\n', 'utf8'));
  const corruptTail = Buffer.from([0xff, 0xff, 0xff, 0xff, 0x00, 0x00]);
  const buffer = Buffer.concat([header, corruptTail]);
  assert.equal(decodeFirstFrameText('/tmp/session.jsonl.zstd', buffer), '{"type":"session","id":"s1"}\n');
});

test('decodeFirstFrameText returns empty text when even the first frame is torn', { skip: !hasZstd }, () => {
  const torn = zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"s1"}\n', 'utf8')).subarray(0, 4);
  assert.equal(decodeFirstFrameText('/tmp/session.jsonl.zstd', torn), '');
});

test('decodeFirstFrameText reads raw .jsonl without decompression', () => {
  const text = decodeFirstFrameText('/tmp/session.jsonl', Buffer.from('{"type":"session"}\n', 'utf8'));
  assert.equal(text, '{"type":"session"}\n');
});

test('decodeSessionText reads raw .jsonl without decompression', () => {
  const text = decodeSessionText('/tmp/session.jsonl', Buffer.from('{"type":"session"}\n', 'utf8'));
  assert.equal(text, '{"type":"session"}\n');
});

test('readDshSessionState reports the newest turn boundary, not just the last one seen', () => {
  // DSH brackets every turn with `turn/start` and `turn/end`, so the newest of
  // the two is the answer. A `turn/end` that carries a reason is still an end:
  // completed, aborted and errored all mean nothing is generating.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-turn-'));
  const file = path.join(root, 'session.jsonl');
  try {
    const ev = (type, data = {}) => JSON.stringify({ type, seq: 1, time: 1, data });
    fs.writeFileSync(file, [
      ev('turn/start', { turn: 1 }),
      ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
      ''
    ].join('\n'));
    assert.equal(readDshSessionState(file, {}).turnEnded, true);

    // A later turn/start means it is working again, so the flag must clear.
    fs.appendFileSync(file, `${ev('turn/start', { turn: 2 })}\n`);
    assert.equal(readDshSessionState(file, {}).turnEnded, false);

    // An interrupted turn still ends it.
    fs.appendFileSync(file, `${ev('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })}\n`);
    assert.equal(readDshSessionState(file, {}).turnEnded, true);

    // A log with no boundary at all reports no reading rather than guessing,
    // so it cannot clear a boundary that an earlier tick did record.
    const bare = path.join(root, 'bare.jsonl');
    fs.writeFileSync(bare, `${JSON.stringify({ type: 'session/title', seq: 1, data: { title: 'x' } })}\n`);
    assert.equal(readDshSessionState(bare, {}).turnEnded, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readDshSessionState folds and preserves the latest persisted title', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-title-'));
  const file = path.join(root, 'session.jsonl');
  try {
    const persistedTitle = `Renamed title ${'x'.repeat(200)}`;
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'session', id: 's1' }),
      JSON.stringify({ type: 'session/title', seq: 1, data: { title: '  First\n title  ' } }),
      JSON.stringify({ type: 'user/message', seq: 2, data: { content: 'private prompt' } }),
      JSON.stringify({ type: 'session/title', seq: 3, data: { title: persistedTitle } }),
      ''
    ].join('\n'));

    const state = readDshSessionState(file);
    assert.equal(state.title, persistedTitle);
    assert.equal(state.offset, state.size);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readDshSessionState never derives a title from conversation text', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-title-private-'));
  const file = path.join(root, 'session.jsonl');
  try {
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'session', id: 's1' }),
      JSON.stringify({ type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: 'Private prompt' }] } }),
      JSON.stringify({ type: 'session/title-llm-request', seq: 2, data: { messages: [{ text: 'Private prompt' }] } }),
      ''
    ].join('\n'));

    assert.equal(readDshSessionState(file).title, '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readDshSessionState reuses the append boundary after checking content continuity', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-title-append-'));
  const file = path.join(root, 'session.jsonl');
  const realReadSync = fs.readSync;
  try {
    fs.writeFileSync(file, `${JSON.stringify({ type: 'session/title', seq: 1, data: { title: 'Initial' } })}\n`);
    const first = readDshSessionState(file);
    const appended = `${JSON.stringify({ type: 'session/title', seq: 2, data: { title: 'Updated' } })}\n`;
    fs.appendFileSync(file, appended);

    const reads = [];
    fs.readSync = (fd, buffer, offset, length, position) => {
      reads.push({ length, position });
      return realReadSync(fd, buffer, offset, length, position);
    };
    const second = readDshSessionState(file, first);

    assert.equal(second.title, 'Updated');
    assert.equal(reads.filter(({ length, position }) => (
      length === Buffer.byteLength(appended) && position === first.offset
    )).length, 1);
  } finally {
    fs.readSync = realReadSync;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readDshSessionState folds appended zstd frames without re-decoding the prefix', { skip: !hasZstd }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-title-zstd-'));
  const file = path.join(root, 'session.jsonl.zstd');
  try {
    const firstFrame = zlib.zstdCompressSync(Buffer.from(
      `${JSON.stringify({ type: 'session/title', seq: 1, data: { title: 'Initial' } })}\n`,
      'utf8'
    ));
    fs.writeFileSync(file, firstFrame);
    const first = readDshSessionState(file);
    assert.equal(first.title, 'Initial');
    assert.equal(first.offset, firstFrame.length);

    const secondFrame = zlib.zstdCompressSync(Buffer.from(
      `${JSON.stringify({ type: 'session/title', seq: 2, data: { title: 'Updated' } })}\n`,
      'utf8'
    ));
    fs.appendFileSync(file, secondFrame);
    const second = readDshSessionState(file, first);
    assert.equal(second.title, 'Updated');
    assert.equal(second.offset, firstFrame.length + secondFrame.length);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readDshSessionState resets latest-wins state after a same-size rewrite', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-title-rewrite-'));
  const file = path.join(root, 'session.jsonl');
  try {
    const event = (title) => `${JSON.stringify({ type: 'session/title', data: { title } })}\n`;
    fs.writeFileSync(file, event('First title'));
    const first = readDshSessionState(file);
    fs.writeFileSync(file, event('Other title'));
    const nextMtime = new Date(first.mtimeMs + 1000);
    fs.utimesSync(file, nextMtime, nextMtime);

    const second = readDshSessionState(file, first);
    assert.equal(second.title, 'Other title');
    assert.equal(second.offset, second.size);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readDshSessionState refolds a larger in-place rewrite instead of treating it as an append', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-title-larger-rewrite-'));
  const file = path.join(root, 'session.jsonl');
  try {
    const event = (title, paddingBytes) => [
      JSON.stringify({ type: 'session', id: 's1' }),
      JSON.stringify({ type: 'session/title', data: { title } }),
      JSON.stringify({ type: 'assistant/message', data: { content: 'x'.repeat(paddingBytes) } }),
      '',
      's'.repeat(64 * 1024)
    ].join('\n');
    fs.writeFileSync(file, event('Title A', 160 * 1024));
    const first = readDshSessionState(file);
    // Keep the old file's final 64 KiB identical: a tail-only check would still
    // misclassify this as an append and skip the new title near the front.
    fs.writeFileSync(file, event('Title B', 192 * 1024));
    const nextMtime = new Date(first.mtimeMs + 1000);
    fs.utimesSync(file, nextMtime, nextMtime);
    assert.ok(fs.statSync(file).size > first.size);

    const second = readDshSessionState(file, first);
    assert.equal(second.title, 'Title B');
    assert.equal(second.offset, second.size - (64 * 1024));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// A header's first zstd frame is always tiny in practice (a small JSON
// record), but if a compressed frame ever exceeded the 64KB bounded
// head-read, falling back to a full read keeps the session discoverable
// instead of silently invisible.
test('readDshSessionHeader recovers a header whose compressed frame exceeds the 64KB bound', { skip: !hasZstd }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bigheader-'));
  const dir = path.join(root, 'proj', 'session-big');
  fs.mkdirSync(dir, { recursive: true });
  // High-entropy padding so the *compressed* frame itself exceeds 64KB —
  // a repeated-character pad would compress back down to a few bytes.
  const noise = crypto.randomBytes(80000).toString('base64');
  const header = `${JSON.stringify({ type: 'session', id: 'session-big', createdAt: 1750000000000, cwd: `/work/${noise}` })}\n`;
  const compressed = zlib.zstdCompressSync(Buffer.from(header, 'utf8'));
  assert.ok(compressed.length > 65536, 'the fixture must actually exceed the bounded read to be a real test');
  const filePath = path.join(dir, 'session.jsonl.zstd');
  fs.writeFileSync(filePath, compressed);

  const found = readDshSessionHeader(filePath);
  assert.equal(found?.id, 'session-big');
  assert.equal(found?.createdAt, 1750000000000);
});

// DSH names the transcript directory after the session id (dsh.rs
// `session_id_from_path`). When the header itself can't be parsed at all —
// torn, corrupt, or an unrecognized shape — the directory name is still a
// reliable session id, so the session stays discoverable rather than
// vanishing outright.
test('readDshSessionHeader falls back to the directory name when the header cannot be parsed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-badheader-'));
  const dir = path.join(root, 'proj', 'session-unreadable-header');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'session.jsonl');
  fs.writeFileSync(filePath, 'this is not a session header at all\n');

  const found = readDshSessionHeader(filePath);
  assert.equal(found?.id, 'session-unreadable-header');
  assert.equal(found?.createdAt, undefined);
});

// A v3 harness re-encodes a session into `session.v3.jsonl.zstd` rather than
// rotating the unversioned file, so a fixed name list stopped seeing every
// session written after the upgrade — no aggregate usage and no openable
// session detail. The version segment is matched generically, so the next
// rename is a segment rather than a code path.
test('dshSessionFiles accepts a versioned transcript name and rejects near-misses', () => {
  assert.equal(isDshSessionLogName('session.jsonl'), true);
  assert.equal(isDshSessionLogName('session.jsonl.zstd'), true);
  assert.equal(isDshSessionLogName('session.v3.jsonl.zstd'), true);
  assert.equal(isDshSessionLogName('session.v12.jsonl'), true);
  assert.equal(isDshSessionLogName('session.jsonl.lock'), false);
  assert.equal(isDshSessionLogName('audit.jsonl'), false);
  assert.equal(isDshSessionLogName('session.v3.jsonl.zstd.tmp'), false);
  assert.equal(isDshSessionLogName('session.3.jsonl.zstd'), false);
  assert.ok(dshSessionLogRank('session.v3.jsonl.zstd') > dshSessionLogRank('session.jsonl.zstd'));
  assert.ok(dshSessionLogRank('session.v12.jsonl') > dshSessionLogRank('session.v3.jsonl.zstd'));
});

test('dshSessionFiles lists a session live versioned transcript before its pre-upgrade copy', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-files-v3-'));
  const dir = path.join(root, 'projA', 'session-1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.jsonl.zstd'), Buffer.alloc(0));
  fs.writeFileSync(path.join(dir, 'session.v3.jsonl.zstd'), Buffer.alloc(0));

  // Order matters: every caller that stops at the first match (session detail)
  // must land on the file the harness is still writing.
  assert.deepEqual(dshSessionFiles(root), [
    path.join(dir, 'session.v3.jsonl.zstd'),
    path.join(dir, 'session.jsonl.zstd')
  ]);
});

test('indexDshSessionHeaders prefers the versioned transcript of a session', { skip: !hasZstd }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-index-v3-'));
  const dir = path.join(root, 'projA', 'session-1');
  fs.mkdirSync(dir, { recursive: true });
  const versioned = path.join(dir, 'session.v3.jsonl.zstd');
  fs.writeFileSync(versioned, zlib.zstdCompressSync(Buffer.from(
    `${JSON.stringify({ type: 'session', id: 'session-1', createdAt: 1750000000000 })}\n`,
    'utf8'
  )));
  // The pre-upgrade copy has no createdAt: a stale re-encode must not shadow it.
  fs.writeFileSync(path.join(dir, 'session.jsonl'), `${JSON.stringify({ type: 'session', id: 'session-1' })}\n`);

  const index = indexDshSessionHeaders({ sessionsRoot: root });
  assert.equal(index.get('session-1').filePath, versioned, 'the live transcript must win over the stale copy');
  assert.equal(index.get('session-1').createdAt, 1750000000000);
});

// A stat failure is not evidence about the turn. Answering `false` there (which
// is what this used to do) means "a turn is under way", and that is the only
// value that can clear a `true` recorded by an earlier tick — so a transcript
// that was renamed, re-encoded or transiently unlinked between ticks turned a
// finished session back into a running one.
test('readDshSessionState reports no boundary when the file cannot be read', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stat-fail-'));
  try {
    const missing = path.join(root, 'gone.jsonl');

    // A cold read has nothing to carry forward, so it must report unknown.
    assert.equal(readDshSessionState(missing, {}).turnEnded, undefined);

    // A read that fails after an earlier tick recorded a completion keeps that
    // reading rather than overwriting it with a guess.
    assert.equal(readDshSessionState(missing, { turnEnded: true, offset: 0, size: 0, mtimeMs: 0 }).turnEnded, true);
    assert.equal(readDshSessionState(missing, { turnEnded: false, offset: 0, size: 0, mtimeMs: 0 }).turnEnded, false);

    // The reachable sequence is discovered-then-vanished: the resolver only
    // answers for a session whose file it has already indexed, so the second
    // call is the one that used to report an active turn for a file it could
    // no longer read.
    const sessionMetadata = require('../../src/shared/providers/dsh/sessionMetadata');
    const liveDir = path.join(root, '.dsh', 'sessions', 'proj', 'session-vanish');
    fs.mkdirSync(liveDir, { recursive: true });
    const live = path.join(liveDir, 'session.jsonl');
    fs.writeFileSync(live, [
      JSON.stringify({ type: 'session', id: 'session-vanish', createdAt: 1750000000000 }),
      JSON.stringify({ type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } }),
      JSON.stringify({ type: 'turn/end', seq: 2, time: 1, data: { turn: 1, reason: { kind: 'completed' } } }),
      ''
    ].join('\n'));
    const resolve = () => sessionMetadata.resolveSessionMetadata(new Set(['session-vanish']), {
      deps: {}, home: root, metadata: new Map(), now: Date.now(), resolveProjects: false,
      projectIdentity: () => ({}),
      isoFromDate: (d) => (Number.isFinite(Number(d)) && Number(d) > 0 ? new Date(Number(d)).toISOString() : '')
    });
    assert.equal(resolve().get('session-vanish').turnEnded, true, 'the completion is read from the file');
    // The transcript is renamed or re-encoded between ticks.
    fs.rmSync(live);
    const after = resolve();
    assert.notEqual(after.get('session-vanish')?.turnEnded, false, 'a file that vanished must not report an active turn');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Regression (#2524): decoding each flush frame via a fresh
// `zlib.zstdDecompressSync` call allocates a native ZSTD_DStream per frame
// faster than V8 finalizers can collect them, inflating glibc `[heap]` on
// Linux. Complete frames must reuse one streaming decoder instead.
test('readDshSessionState and decodeSessionText reuse a streaming Zstd decoder instead of calling zstdDecompressSync per frame', { skip: !hasZstd }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zstd-reuse-'));
  const file = path.join(root, 'session.jsonl.zstd');
  try {
    const frames = [
      zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'session', id: 's-reuse' })}\n`, 'utf8')),
      ...Array.from({ length: 48 }, (_, index) => zlib.zstdCompressSync(Buffer.from(
        `${JSON.stringify({ type: 'assistant/message', seq: index + 1 })}\n`,
        'utf8'
      ))),
      zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'session/title', data: { title: 'Reused Decoder' } })}\n`, 'utf8')),
      zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'turn/end', data: { turn: 1 } })}\n`, 'utf8'))
    ];
    const combined = Buffer.concat(frames);
    fs.writeFileSync(file, combined);

    const spy = t.mock.method(zlib, 'zstdDecompressSync');
    const state = readDshSessionState(file, {});
    assert.equal(state.title, 'Reused Decoder');
    assert.equal(state.turnEnded, true);
    assert.equal(state.offset, combined.length);
    assert.equal(spy.mock.callCount(), 0, 'complete frames must not spawn per-frame zstdDecompressSync calls');

    const text = decodeSessionText(file, combined);
    assert.equal(text.split('\n').filter(Boolean).length, frames.length);
    assert.equal(spy.mock.callCount(), 0, 'decodeSessionText must also reuse a streaming decoder for complete frames');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readDshSessionState streaming Zstd fold handles >64 KiB frames, exact 64 KiB boundaries, split UTF-8, empty frames and cross-frame lines', { skip: !hasZstd }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zstd-edges-'));
  const file = path.join(root, 'session.jsonl.zstd');
  try {
    // Frame 1: > 64 KiB with a 4-byte UTF-8 emoji straddling the exact 65536-byte output buffer boundary.
    const prefix = '{"type":"session/title","data":{"title":"';
    const padLen = 65536 - Buffer.byteLength(prefix, 'utf8') - 2;
    const titleWithBoundaryUtf8 = `${'a'.repeat(padLen)}🚀你好世界`;
    const bigLine = `${JSON.stringify({ type: 'session/title', data: { title: titleWithBoundaryUtf8 } })}\n`;
    assert.ok(Buffer.byteLength(bigLine, 'utf8') > 65536);

    // Frame 2: exact 65536-byte uncompressed payload (tests the availOut === 0 drain path).
    const exactPrefix = '{"type":"assistant/message","pad":"';
    const exactSuffix = '"}\n';
    const exactLine = `${exactPrefix}${'b'.repeat(65536 - exactPrefix.length - exactSuffix.length)}${exactSuffix}`;
    assert.equal(Buffer.byteLength(exactLine, 'utf8'), 65536);

    // Frame 3: empty compressed frame.
    const emptyFrame = zlib.zstdCompressSync(Buffer.alloc(0));

    // Frames 4 & 5: one JSONL event split across two Zstd frames with CRLF line ending.
    const splitEvent = `${JSON.stringify({ type: 'turn/end', data: { turn: 2 } })}\r\n`;
    const mid = Math.floor(splitEvent.length / 2);

    const combined = Buffer.concat([
      zlib.zstdCompressSync(Buffer.from(bigLine, 'utf8')),
      zlib.zstdCompressSync(Buffer.from(exactLine, 'utf8')),
      emptyFrame,
      zlib.zstdCompressSync(Buffer.from(splitEvent.slice(0, mid), 'utf8')),
      zlib.zstdCompressSync(Buffer.from(splitEvent.slice(mid), 'utf8'))
    ]);
    fs.writeFileSync(file, combined);

    const state = readDshSessionState(file, {});
    assert.equal(state.title, titleWithBoundaryUtf8);
    assert.equal(state.turnEnded, true);
    assert.equal(state.offset, combined.length);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readDshSessionState rolls back state from a checksum-corrupt Zstd frame and stops before trailing frames', { skip: !hasZstd }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zstd-corrupt-state-'));
  const file = path.join(root, 'session.jsonl.zstd');
  try {
    const good1 = zlib.zstdCompressSync(Buffer.from(
      `${JSON.stringify({ type: 'session/title', data: { title: 'Valid Title' } })}\n`,
      'utf8'
    ));
    const good2 = zlib.zstdCompressSync(Buffer.from(
      `${JSON.stringify({ type: 'turn/start', data: { turn: 1 } })}\n`,
      'utf8'
    ));
    // Zstd emits decoded bytes before validating the frame checksum at the end.
    // A corrupt frame carrying a title and turn/end must not leak into state.
    const badRaw = zlib.zstdCompressSync(Buffer.from(
      [
        JSON.stringify({ type: 'session/title', data: { title: 'Corrupt Title' } }),
        JSON.stringify({ type: 'turn/end', data: { turn: 1 } }),
        JSON.stringify({ type: 'assistant/message', data: { text: 'x'.repeat(150_000) } }),
        ''
      ].join('\n'),
      'utf8'
    ));
    badRaw[4] |= 0x04;
    const corrupt = Buffer.concat([badRaw, Buffer.from([0xde, 0xad, 0xbe, 0xef])]);
    const afterCorrupt = zlib.zstdCompressSync(Buffer.from(
      `${JSON.stringify({ type: 'session/title', data: { title: 'After Corrupt' } })}\n`,
      'utf8'
    ));
    fs.writeFileSync(file, Buffer.concat([good1, good2, corrupt, afterCorrupt]));

    const state = readDshSessionState(file, {});
    assert.equal(state.title, 'Valid Title');
    assert.equal(state.turnEnded, false);
    assert.equal(state.offset, good1.length + good2.length);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readDshSessionState keeps Linux native [heap] bounded across thousands of streaming Zstd frames', { skip: !hasZstd || process.platform !== 'linux' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zstd-rss-'));
  try {
    const makeStreamingFrame = (str) => new Promise((resolve, reject) => {
      const chunks = [];
      const compressor = zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_windowLog]: 23 } });
      compressor.on('data', (chunk) => chunks.push(chunk));
      compressor.on('end', () => resolve(Buffer.concat(chunks)));
      compressor.on('error', reject);
      const buf = Buffer.from(str, 'utf8');
      const half = Math.floor(buf.length / 2);
      compressor.write(buf.subarray(0, half));
      compressor.end(buf.subarray(half));
    });

    const payload = Array.from({ length: 200 }, (_, i) => `msg ${i} hello world ${i % 31}`).join(' ');
    const titleFrame = await makeStreamingFrame(`${JSON.stringify({ type: 'session/title', data: { title: 'Bounded RSS' } })}\n`);
    const bodyFrame = await makeStreamingFrame(`${JSON.stringify({ type: 'assistant/message', data: { text: payload } })}\n`);
    const endFrame = await makeStreamingFrame(`${JSON.stringify({ type: 'turn/end', data: { turn: 1 } })}\n`);
    const fileBuf = Buffer.concat([titleFrame, ...Array.from({ length: 98 }, () => bodyFrame), endFrame]);
    const filePath = path.join(root, 'session.jsonl.zstd');
    fs.writeFileSync(filePath, fileBuf);

    const sessionFilesPath = path.resolve(__dirname, '../../src/shared/providers/dsh/sessionFiles');
    const output = execFileSync(process.execPath, ['-e', `
      const fs = require('node:fs');
      const { readDshSessionState } = require(process.argv[1]);
      const heapMiB = () => {
        const block = fs.readFileSync('/proc/self/smaps', 'utf8')
          .split(/\\n(?=[0-9a-f]+-)/)
          .find((entry) => entry.includes('[heap]'));
        return block ? Number(block.match(/Rss:\\s+(\\d+)/)[1]) / 1024 : 0;
      };
      const before = heapMiB();
      let last;
      for (let i = 0; i < 100; i++) last = readDshSessionState(process.argv[2], {});
      const after = heapMiB();
      console.log(JSON.stringify({ delta: after - before, title: last.title, turnEnded: last.turnEnded }));
    `, sessionFilesPath, filePath], { encoding: 'utf8' });

    const result = JSON.parse(output.trim());
    assert.equal(result.title, 'Bounded RSS');
    assert.equal(result.turnEnded, true);
    assert.ok(result.delta < 20, `expected native [heap] delta < 20 MiB across 10,000 frames, got ${result.delta.toFixed(1)} MiB`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
