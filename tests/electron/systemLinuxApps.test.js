// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseDesktopEntry, entryCommand, desktopIndex, linuxArtwork } = require('../../src/electron/systemMonitor/linuxApps.mts');
const { samplerClient } = require('../../src/electron/systemMonitor/samplerClient.mts');
const { processIcons } = require('../../src/electron/systemMonitor/processIcons.mts');

test('Linux icons reuse the worker desktop index without scanning in main', {skip:process.platform !== 'linux'}, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-icon-worker-'));
  const previous = process.env.XDG_DATA_HOME;
  const client = samplerClient();
  const child = require('node:child_process').spawn('/bin/sleep', ['30']);
  t.after(() => { child.kill(); });
  await require('node:events').once(child, 'spawn');
  try {
    process.env.XDG_DATA_HOME = home;
    fs.mkdirSync(path.join(home, 'applications'));
    const entry = path.join(home, 'applications/tm-icon-test.desktop');
    fs.writeFileSync(entry, '[Desktop Entry]\nType=Application\nName=Example\nIcon=tm-icon-test\nExec=/bin/sleep');
    fs.writeFileSync(path.join(home, 'applications/editor.desktop'),
      '[Desktop Entry]\nType=Application\nName=Editor\nIcon=editor\nExec=' + process.execPath + ' /opt/editor/editor.js');
    await client.rank();
    const {rows: processes} = await client.table();
    const self = processes.find(row => row.pid === process.pid);
    const sleeper = processes.find(row => row.pid === child.pid);
    assert.ok(sleeper && sleeper.start !== undefined && self);
    assert.deepEqual(await client.iconKeys([sleeper, {...sleeper,start:sleeper.start - 1}, self]),
      ['tm-icon-test', undefined, undefined]);
    // A second index would no longer find this entry.
    fs.unlinkSync(entry);
    const rows = [{pid: 9999999, name: 'tm-icon-test'}];
    const scan = t.mock.method(fs, 'readdirSync');
    const icons = processIcons(/** @type {typeof import('electron')} */ ({}), client.iconKeys);
    assert.deepEqual(await icons.decorate(rows), rows);
    assert.deepEqual(await client.iconKeys(rows), ['tm-icon-test']);
    assert.equal(scan.mock.callCount(), 0);
    icons.clear();
  } finally {
    client.close();
    if (previous === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = previous;
    fs.rmSync(home, {recursive:true, force:true});
  }
});

test('desktop entries keep the unlocalized name, icon and launched program', () => {
  const entry = parseDesktopEntry('code', [
    '[Desktop Entry]', 'Type=Application', 'Name[zh_TW]=程式碼', 'Name=Visual Studio Code',
    'Icon=vscode', 'Exec=/usr/share/code/code %F', 'StartupWMClass=Code',
    '[Desktop Action new-window]', 'Name=New Window', 'Exec=/usr/share/code/code --new-window'
  ].join('\n'));
  assert.deepEqual(entry, { id: 'code', name: 'Visual Studio Code', icon: 'vscode', command: '/usr/share/code/code', wmClass: 'code' });
  assert.equal(parseDesktopEntry('link', '[Desktop Entry]\nType=Link\nName=Docs'), undefined);
  assert.equal(parseDesktopEntry('gone', '[Desktop Entry]\nType=Application\nName=Gone\nHidden=true'), undefined);
});

test('Exec commands skip env assignments and resolve flatpak commands', () => {
  assert.equal(entryCommand('env BAMF_DESKTOP_FILE_HINT=/x.desktop /snap/bin/firefox %u'), '/snap/bin/firefox');
  assert.equal(entryCommand('"/opt/My App/app" --flag'), '/opt/My App/app');
  assert.equal(entryCommand('/usr/bin/flatpak run --branch=stable --command=spotify com.spotify.Client'), 'spotify');
  assert.equal(entryCommand('/usr/bin/flatpak run org.example.App'), undefined);
});

test('only the exact private executable identifies an app with a runtime name', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-runtime-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'applications'));
  const commands = ['/opt/editor/electron', '/opt/chat/electron', '/usr/bin/electron',
    '/usr/local/bin/node', '/usr/lib/electron/electron', '/opt/alias/node'];
  for (const [i, command] of commands.entries()) {
    fs.writeFileSync(path.join(home, 'applications', 'app' + i + '.desktop'),
      '[Desktop Entry]\nType=Application\nName=App' + i + '\nIcon=icon' + i + '\nExec=' + command);
  }
  t.mock.method(fs.promises, 'realpath', (/** @type {string} */ file) =>
    Promise.resolve(file === '/opt/alias/node' ? '/usr/bin/node' : file));
  const index = await desktopIndex({ env: { XDG_DATA_HOME: home, XDG_DATA_DIRS: home }, home });
  assert.equal(index.get('/opt/editor/electron')?.name, 'App0');
  assert.equal(index.get('/opt/chat/electron')?.icon, 'icon1');
  for (const key of ['electron', 'node', '/usr/bin/node', ...commands.slice(2)]) {
    assert.equal(index.has(key), false, key);
  }
});

test('desktop index honours data directory precedence and finds hicolor artwork without synchronous probes', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-linux-apps-'));
  try {
    const user = path.join(home, '.local/share');
    const system = path.join(home, 'usr/share');
    /** @param {string} file @param {string} text */
    const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
    write(path.join(user, 'applications/editor.desktop'), '[Desktop Entry]\nType=Application\nName=Mine\nExec=editor\nIcon=editor');
    write(path.join(system, 'applications/editor.desktop'), '[Desktop Entry]\nType=Application\nName=System\nExec=editor');
    write(path.join(system, 'applications/org.gnome.Nautilus.desktop'), '[Desktop Entry]\nType=Application\nName=Files\nExec=nautilus --new-window');
    write(path.join(user, 'applications/org.example.node.desktop'),
      '[Desktop Entry]\nType=Application\nName=Script Editor\nExec=/usr/bin/node /opt/editor/editor.js\nStartupWMClass=Node');
    write(path.join(user, 'applications/convert.desktop'),
      '[Desktop Entry]\nType=Application\nName=Convert\nExec=env PYTHONUTF8=1 python3.12 /opt/convert.py');
    const icon = path.join(system, 'icons/hicolor/48x48/apps/editor.png');
    const svg = path.join(system, 'icons/hicolor/scalable/apps/editor.svg');
    write(svg, '<svg/>');
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    fs.mkdirSync(path.dirname(icon), { recursive: true });
    fs.writeFileSync(icon, png, 'base64');
    const env = { XDG_DATA_HOME: user, XDG_DATA_DIRS: system };
    const index = await desktopIndex({ env, home });
    assert.equal(index.get('editor')?.name, 'Mine');
    assert.equal(index.get('nautilus')?.name, 'Files');
    assert.equal(index.get('node'), undefined);
    assert.equal(index.get('python3.12'), undefined);
    assert.equal(index.get('convert')?.name, 'Convert');
    const exists = t.mock.method(fs, 'existsSync');
    assert.equal(await linuxArtwork('editor', { env, home }), 'data:image/png;base64,' + png);
    assert.equal(await linuxArtwork(svg), 'data:image/svg+xml;base64,PHN2Zy8+');
    assert.equal(await linuxArtwork('missing', { env, home }), '');
    write(svg, 'x'.repeat(262145));
    assert.equal(await linuxArtwork(svg), '');
    assert.equal(exists.mock.callCount(), 0);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
