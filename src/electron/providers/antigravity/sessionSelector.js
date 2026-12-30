'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { readAntigravityCliEmail } = require('../../../shared/providers/antigravity/cliQuota');

// Antigravity 2.x on macOS can retain a classic and a unified session.
// Only select an existing pair. Never copy, replace or refresh Keychain entries.
async function slotEmail(slot) {
  const { stdout } = await promisify(execFile)('/usr/bin/security',
    ['find-generic-password', '-s', 'gemini', '-a', slot, '-w'],
    { timeout: 5000, maxBuffer: 65536 });
  const prefix = 'go-keyring-base64:';
  if (!stdout.startsWith(prefix)) return null;
  const data = JSON.parse(Buffer.from(stdout.slice(prefix.length), 'base64').toString('utf8'));
  if (Boolean(data.unified) !== (slot === 'antigravity-unified')) return null;
  return data.id_token_email?.trim().toLowerCase() || null;
}

function emptyMarker(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size || stat.nlink !== 1 || stat.uid !== process.getuid()) throw new Error('Unknown session marker');
  return stat;
}

async function selectExistingSession(target, {
  directory = path.join(os.homedir(), '.gemini'),
  emailFor = slotEmail,
  current = readAntigravityCliEmail
} = {}) {
  const file = path.join(directory, 'antigravity-unified-session');
  const create = () => fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  try {
    const before = emptyMarker(file);
    const active = await current();
    if (!active) return null;
    if (active === target) return { ok: true, email: active };
    const classic = await emailFor('antigravity').catch(() => null);
    const unified = await emailFor('antigravity-unified').catch(() => null);
    if (active !== (before ? unified : classic) || target !== (before ? classic : unified)) return null;
    if (emptyMarker(file)?.ino !== before?.ino) return { ok: false };
    if (before) fs.unlinkSync(file);
    else create();
    const created = !before && emptyMarker(file);
    try {
      const email = await current();
      if (email === target) return { ok: true, email };
    } catch {
      // Restore the previous selector if verification failed.
    }
    if (before) create();
    else if (created && emptyMarker(file)?.ino === created.ino) fs.unlinkSync(file);
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

module.exports = { selectExistingSession };
