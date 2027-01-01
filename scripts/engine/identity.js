// @ts-check
'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isUtf8 } = require('node:buffer');

const ENGINE_ROOT = path.resolve(__dirname, '../../engine');
const localDirs = new Set(['.git', '.cache', '.idea', '.vscode', 'node_modules']);

/** @param {string} root */
function engineFiles(root) {
  /** @type {string[]} */
  const files = [];
  /** @param {string} dir */
  function visit(dir) {
    const full = path.join(root, dir);
    if (fs.lstatSync(full).isSymbolicLink()) throw new Error('Symlink in engine inputs: ' + full);
    for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
      const file = path.posix.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error('Symlink in engine inputs: ' + file);
      if (entry.name.includes('\\') || entry.name.includes('\uFFFD')) throw new Error('Ambiguous path: ' + file);
      if (entry.isDirectory()) {
        if (file !== 'target' && !localDirs.has(entry.name)) visit(file);
      } else if (!entry.isFile()) {
        throw new Error('Non-regular engine input: ' + file);
      } else if (file !== 'UPSTREAM.md' && entry.name !== '.DS_Store') {
        files.push(file);
      }
    }
  }
  visit('');
  return files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

/** @param {string} file @param {Buffer} bytes */
function normalized(file, bytes) {
  if (file.endsWith('.bin') || bytes.includes(0) || !isUtf8(bytes)) return bytes;
  return Buffer.from(bytes.toString('utf8').replaceAll('\r\n', '\n'));
}

function engineHash(root = ENGINE_ROOT) {
  const hash = createHash('sha256').update('tm-engine-v1\0');
  /** @param {Buffer} bytes */
  function frame(bytes) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.length));
    hash.update(length).update(bytes);
  }
  for (const file of engineFiles(root)) {
    frame(Buffer.from(file));
    frame(normalized(file, fs.readFileSync(path.join(root, file))));
  }
  return hash.digest('hex');
}

if (require.main === module) console.log(engineHash());
module.exports = { ENGINE_ROOT, engineFiles, engineHash };
