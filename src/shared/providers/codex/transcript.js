'use strict';

const fs = require('node:fs');
const zlib = require('node:zlib');
const { scanZstdFrames } = require('../dsh/sessionFiles');

const MAX_COMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_DECODED_BYTES = 64 * 1024 * 1024;
const MAX_FRAMES = 4096;
const ZSTD_MAGIC = 0xFD2FB528;
const ZSTD_MAX_HEADER_BYTES = 18;
const HEADER_PEEK_THRESHOLD_BYTES = 64 * 1024;
const BIG_MAX_DECODED_BYTES = BigInt(MAX_DECODED_BYTES);

function isCompressedCodexTranscript(file) {
  return String(file).endsWith('.jsonl.zst');
}

function hasValidZstdFramePrefix(buffer, offset = 0) {
  return buffer.length - offset >= 5
    && buffer.readUInt32LE(offset) === ZSTD_MAGIC
    && (buffer.readUInt8(offset + 4) & 0x18) === 0;
}

// RFC 8878 §3.1.1.1.2: read the optional Frame_Content_Size from a frame header
// without decompressing payload bytes, so transcripts declaring more than
// MAX_DECODED_BYTES fail before reading or decoding multi-megabyte streams.
function readZstdFrameContentSize(buffer, offset = 0) {
  if (!hasValidZstdFramePrefix(buffer, offset)) return null;
  const descriptor = buffer.readUInt8(offset + 4);
  const contentSizeFlag = descriptor >>> 6;
  const singleSegment = (descriptor & 0x20) !== 0;
  const dictionaryFlag = descriptor & 0x03;
  const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
  const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
  if (contentSizeBytes === 0) return null;
  const fieldOffset = offset + 5 + (singleSegment ? 0 : 1) + dictionaryBytes;
  if (buffer.length - fieldOffset < contentSizeBytes) return null;
  if (contentSizeBytes === 1) return buffer.readUInt8(fieldOffset);
  if (contentSizeBytes === 2) return buffer.readUInt16LE(fieldOffset) + 256;
  if (contentSizeBytes === 4) return buffer.readUInt32LE(fieldOffset);
  const size = buffer.readBigUInt64LE(fieldOffset);
  return size > BIG_MAX_DECODED_BYTES ? MAX_DECODED_BYTES + 1 : Number(size);
}

// Metadata, identity and current-turn readers walk a single rollout
// synchronously. Share its immutable bytes only for that call. Never retain
// transcript text between sessions, ticks, workers or detail requests.
let current = null;
function withTranscriptRead(file, run) {
  if (!isCompressedCodexTranscript(file)) return run();
  const previous = current;
  current = { file };
  try { return run(); }
  finally { current = previous; }
}

function signature(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

// Node's synchronous decoder stops after one frame. Consume every frame, with
// one total output budget and a bounded decoder window, rather than silently
// reading only the first frame or accepting a corrupt/partial transcript.
function readCompressedCodexTranscript(file, { fs: fsApi = fs } = {}) {
  let fd;
  try {
    fd = fsApi.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const slot = current?.file === file && fsApi === fs ? current : null;
    const stat = slot ? fsApi.fstatSync(fd, { bigint: true }) : fsApi.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_COMPRESSED_BYTES) {
      throw new Error('Compressed Codex transcript exceeds the input budget or is empty');
    }
    // Keep open, no-follow, input bounds and descriptor validation on
    // every request, even when the decode can be reused.
    const key = slot && signature(stat);
    if (slot && slot.key === key) {
      if (slot.error) throw slot.error;
      return slot.bytes;
    }
    const fail = (error) => {
      try {
        if (slot && signature(fsApi.fstatSync(fd, { bigint: true })) === key) {
          slot.key = key;
          slot.bytes = null;
          slot.error = error;
        }
      } catch (_) { /* Keep the original transcript error. */ }
      throw error;
    };
    const size = Number(stat.size);
    let input;
    let read = 0;
    if (size > HEADER_PEEK_THRESHOLD_BYTES) {
      const header = Buffer.allocUnsafe(ZSTD_MAX_HEADER_BYTES);
      while (read < ZSTD_MAX_HEADER_BYTES) {
        const count = fsApi.readSync(fd, header, read, ZSTD_MAX_HEADER_BYTES - read, read);
        if (!count) throw new Error('Incomplete compressed Codex transcript read');
        read += count;
      }
      if (!hasValidZstdFramePrefix(header, 0)) {
        fail(new Error('Incomplete, corrupt or excessive Zstandard frames'));
      }
      const firstFrameSize = readZstdFrameContentSize(header, 0);
      if (firstFrameSize !== null && firstFrameSize > MAX_DECODED_BYTES) {
        fail(new Error('Codex transcript exceeds the decode budget'));
      }
      input = Buffer.allocUnsafe(size);
      header.copy(input, 0, 0, read);
    } else {
      input = Buffer.allocUnsafe(size);
    }
    while (read < input.length) {
      const count = fsApi.readSync(fd, input, read, input.length - read, read);
      if (!count) throw new Error('Incomplete compressed Codex transcript read');
      read += count;
    }
    const frames = scanZstdFrames(input, MAX_FRAMES);
    if (!frames.length || frames.at(-1).end !== input.length) {
      fail(new Error('Incomplete, corrupt or excessive Zstandard frames'));
    }
    let declaredBytes = 0;
    for (const frame of frames) {
      const contentSize = readZstdFrameContentSize(input, frame.start);
      if (contentSize !== null) {
        declaredBytes += contentSize;
        if (declaredBytes > MAX_DECODED_BYTES) {
          fail(new Error('Codex transcript exceeds the decode budget'));
        }
      }
    }
    const chunks = [];
    let length = 0;
    for (const frame of frames) {
      if (length >= MAX_DECODED_BYTES) fail(new Error('Codex transcript exceeds the decode budget'));
      let decoded;
      try {
        decoded = zlib.zstdDecompressSync(input.subarray(frame.start, frame.end), {
          maxOutputLength: MAX_DECODED_BYTES - length,
          params: { [zlib.constants.ZSTD_d_windowLogMax]: 26 }
        });
      } catch (error) {
        fail(error);
      }
      chunks.push(decoded);
      length += decoded.length;
    }
    const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length);
    if (slot && signature(fsApi.fstatSync(fd, { bigint: true })) === key) {
      slot.key = key;
      slot.bytes = bytes;
      slot.error = null;
    }
    return bytes;
  } finally {
    if (fd !== undefined) fsApi.closeSync(fd);
  }
}

module.exports = { withTranscriptRead, MAX_COMPRESSED_BYTES, MAX_DECODED_BYTES, isCompressedCodexTranscript, readCompressedCodexTranscript };
