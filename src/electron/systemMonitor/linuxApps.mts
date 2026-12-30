import type { ProcessIdentity } from './appNames.mts';
import { unixShell } from './processTable.mts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type DesktopEntry = { id: string; name: string; icon?: string; command?: string; wmClass?: string };

// Desktop Entry Specification: the first group holds the keys; unlocalized
// Name is the fallback every launcher understands.
export function parseDesktopEntry(id: string, text: string): DesktopEntry | undefined {
  const keys = new Map<string, string>();
  let inEntry = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('[')) { inEntry = line === '[Desktop Entry]'; continue; }
    const at = line.indexOf('=');
    if (!inEntry || at < 1 || line.startsWith('#')) continue;
    const key = line.slice(0, at).trim();
    if (!keys.has(key)) keys.set(key, line.slice(at + 1).trim());
  }
  const name = keys.get('Name');
  if (!name || keys.get('Type') !== 'Application' || keys.get('Hidden') === 'true') return;
  return { id, name, icon: keys.get('Icon') || undefined, command: entryCommand(keys.get('Exec')),
    wmClass: keys.get('StartupWMClass')?.toLowerCase() || undefined };
}

// The program an Exec line starts, skipping `env` assignments and resolving
// `flatpak run --command=` launchers to the sandboxed command.
export function entryCommand(exec: string | undefined) {
  if (!exec) return;
  const words = exec.match(/"(?:\\.|[^"\\])*"|\S+/g)?.map(word => word.replace(/^"|"$/g, '')) || [];
  let index = 0;
  if (path.basename(words[0] || '') === 'env') {
    index++;
    while (index < words.length && (/^\w+=/.test(words[index]) || words[index].startsWith('-'))) index++;
  }
  const command = words[index];
  if (path.basename(command || '') === 'flatpak') {
    const named = words.find(word => word.startsWith('--command='));
    return named ? named.slice('--command='.length) : undefined;
  }
  return command;
}

function dataDirs(env: NodeJS.ProcessEnv, home: string) {
  const user = env.XDG_DATA_HOME || path.join(home, '.local/share');
  const system = (env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(path.delimiter).filter(Boolean);
  return [...new Set([user, ...system, path.join(home, '.local/share/flatpak/exports/share'),
    '/var/lib/flatpak/exports/share', '/var/lib/snapd/desktop'])];
}

export async function desktopIndex({ env = process.env, home = os.homedir() } = {}) {
  const byKey = new Map<string, DesktopEntry>();
  const add = (key: string | undefined, entry: DesktopEntry) => {
    if (!key || byKey.has(key)) return;
    // A bundled runtime can identify an app by its resolved path. Its bare
    // name and shared installations cannot distinguish unrelated scripts.
    const program = path.basename(key);
    const runtime = unixShell.test(program) || /^(node(js)?|python[\d.]*|ruby[\d.]*|perl|java|dotnet|electron)$/i.test(program);
    if (runtime && (!key.startsWith('/') || /\/(?:s?bin|lib(?:32|64|exec)?)\//.test(key))) return;
    byKey.set(key, entry);
  };
  // Earlier data directories take precedence for the same desktop file ID.
  const seen = new Set<string>();
  for (const base of dataDirs(env, home)) {
    const root = path.join(base, 'applications');
    let files: string[];
    try { files = (await fs.promises.readdir(root, { recursive: true })).map(String).filter(file => file.endsWith('.desktop')); } catch { continue; }
    for (const file of files) {
      const id = file.replaceAll(path.sep, '-').slice(0, -'.desktop'.length);
      if (seen.has(id)) continue;
      seen.add(id);
      let entry;
      try { entry = parseDesktopEntry(id, await fs.promises.readFile(path.join(root, file), 'utf8')); } catch { continue; }
      if (!entry) continue;
      const command = entry.command;
      if (command?.startsWith('/')) {
        try { add(await fs.promises.realpath(command), entry); } catch { /* A missing program can still match by name. */ }
      }
      add(command && path.basename(command).toLowerCase(), entry);
      add(entry.wmClass, entry);
      add(id.toLowerCase(), entry);
      add(id.split('.').at(-1)?.toLowerCase(), entry);
    }
  }
  return byKey;
}

// Prefer the largest raster and then scalable artwork in the hicolor theme,
// which the Icon Theme Specification requires applications to install into.
async function iconFile(icon: string, env: NodeJS.ProcessEnv, home: string) {
  async function available(file: string) {
    try {
      const stat = await fs.promises.stat(file);
      return stat.isFile() && stat.size <= 262144;
    } catch { return false; }
  }
  if (path.isAbsolute(icon)) return await available(icon) ? icon : undefined;
  const themes = [path.join(home, '.local/share/icons'), path.join(home, '.icons'),
    ...dataDirs(env, home).map(dir => path.join(dir, 'icons'))];
  for (const base of themes) {
    for (const size of ['256x256', '128x128', '96x96', '64x64', '48x48', 'scalable', '32x32']) {
      for (const extension of size === 'scalable' ? ['svg'] : ['png']) {
        const file = path.join(base, 'hicolor', size, 'apps', icon + '.' + extension);
        if (await available(file)) return file;
      }
    }
  }
  for (const extension of ['png', 'svg']) {
    const file = path.join('/usr/share/pixmaps', icon + '.' + extension);
    if (await available(file)) return file;
  }
}

// Keep filesystem I/O asynchronous in Electron and let <img> decode the artwork.
export async function linuxArtwork(icon: string, { env = process.env, home = os.homedir() } = {}) {
  const file = await iconFile(icon, env, home);
  if (!file) return '';
  const data = await fs.promises.readFile(file);
  if (data.length > 262144) return '';
  const mime = file.endsWith('.svg') ? 'svg+xml'
    : data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? 'png'
    : data[0] === 0xff && data[1] === 0xd8 ? 'jpeg' : null;
  return mime ? 'data:image/' + mime + ';base64,' + data.toString('base64') : '';
}

export function linuxApps() {
  let index: ReturnType<typeof desktopIndex> | undefined;
  let built = 0;
  function entries() {
    // All groups and icons share one in-flight scan, refreshed every five minutes.
    if (!index || Date.now() - built > 300000) { index = desktopIndex(); built = Date.now(); }
    return index;
  }
  async function entry({pid, name, start}: ProcessIdentity) {
    const known = await entries();
    let program: string | undefined;
    try { program = (await fs.promises.readlink('/proc/' + pid + '/exe')).replace(/ \(deleted\)$/, ''); } catch {
      // Other users' executables are unreadable; their argv[0] is public.
      try { program = (await fs.promises.readFile('/proc/' + pid + '/cmdline', 'utf8')).split('\0')[0]; } catch { /* Exited. */ }
    }
    const match = program && (known.get(program) || known.get(path.basename(program).toLowerCase()));
    if (match && start !== undefined) {
      const stat = await fs.promises.readFile('/proc/' + pid + '/stat', 'utf8').catch(() => '');
      if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]) !== start) return;
    }
    return match || (name ? known.get(name.toLowerCase()) : undefined);
  }
  return { entry };
}
