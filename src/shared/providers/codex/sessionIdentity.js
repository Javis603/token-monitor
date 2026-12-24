'use strict';

const fs = require('node:fs');
const { isCompressedCodexTranscript, readCompressedCodexTranscript } = require('./transcript');
const MAX_HEADER_BYTES = 8 * 1024 * 1024;
const HEADER_CHUNK_BYTES = 64 * 1024;
const HEADER_READ_BUFFER = Buffer.alloc(HEADER_CHUNK_BYTES);

// Like the rollout timestamp cache, retain only per-path fingerprints and IDs.
// A small LRU would churn on every serial all-time scan of a large history.
const identityCache = new Map();
function nativeIdForFile(file) {
  let fd;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return '';
    const fingerprint = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    const cached = identityCache.get(file);
    if (cached?.fingerprint === fingerprint) return cached.id;
    if (isCompressedCodexTranscript(file)) {
      const bytes = readCompressedCodexTranscript(file);
      const newline = bytes.indexOf(10);
      const end = newline < 0 ? bytes.length : newline;
      const first = end <= MAX_HEADER_BYTES ? JSON.parse(bytes.toString('utf8', 0, end)) : null;
      const id = first?.type === 'session_meta' && typeof first.payload?.id === 'string' ? first.payload.id : '';
      identityCache.set(file, { fingerprint, id });
      return id;
    }
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    // Instructions/tool definitions can make session_meta larger than a chunk.
    // Read only that complete first line, with a hard bound and no retained text.
    const firstBytes = fs.readSync(fd, HEADER_READ_BUFFER, 0, HEADER_CHUNK_BYTES, 0);
    let firstLineText = null;
    if (firstBytes > 0) {
      const firstNewline = HEADER_READ_BUFFER.subarray(0, firstBytes).indexOf(10);
      if (firstNewline >= 0 || firstBytes >= stat.size) {
        firstLineText = HEADER_READ_BUFFER.toString('utf8', 0, firstNewline >= 0 ? firstNewline : firstBytes);
      } else {
        const chunks = [Buffer.from(HEADER_READ_BUFFER.subarray(0, firstBytes))];
        let position = firstBytes;
        let complete = false;
        while (position < MAX_HEADER_BYTES) {
          const readLen = Math.min(HEADER_CHUNK_BYTES, MAX_HEADER_BYTES - position);
          const bytes = fs.readSync(fd, HEADER_READ_BUFFER, 0, readLen, position);
          if (!bytes) { complete = true; break; }
          const newline = HEADER_READ_BUFFER.subarray(0, bytes).indexOf(10);
          chunks.push(Buffer.from(HEADER_READ_BUFFER.subarray(0, newline >= 0 ? newline : bytes)));
          position += bytes;
          if (newline >= 0 || position >= stat.size) { complete = true; break; }
        }
        if (complete) firstLineText = Buffer.concat(chunks).toString('utf8');
      }
    }
    const first = firstLineText !== null ? JSON.parse(firstLineText) : null;
    const id = first?.type === 'session_meta' && typeof first.payload?.id === 'string' ? first.payload.id : '';
    identityCache.set(file, { fingerprint, id });
    return id;
  } catch (_) { return ''; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

module.exports = { nativeIdForFile };
