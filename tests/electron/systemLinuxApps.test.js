// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseDesktopEntry, entryCommand, desktopIndex, iconFile } = require('../../src/electron/systemMonitor/linuxApps.mts');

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

test('desktop index honours data directory precedence and finds hicolor artwork', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-linux-apps-'));
  try {
    const user = path.join(home, '.local/share');
    const system = path.join(home, 'usr/share');
    /** @param {string} file @param {string} text */
    const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
    write(path.join(user, 'applications/editor.desktop'), '[Desktop Entry]\nType=Application\nName=Mine\nExec=editor\nIcon=editor');
    write(path.join(system, 'applications/editor.desktop'), '[Desktop Entry]\nType=Application\nName=System\nExec=editor');
    write(path.join(system, 'applications/org.gnome.Nautilus.desktop'), '[Desktop Entry]\nType=Application\nName=Files\nExec=nautilus --new-window');
    write(path.join(system, 'icons/hicolor/48x48/apps/editor.png'), 'png');
    write(path.join(system, 'icons/hicolor/scalable/apps/editor.svg'), '<svg/>');
    const env = { XDG_DATA_HOME: user, XDG_DATA_DIRS: system };
    const index = desktopIndex({ env, home });
    assert.equal(index.get('editor')?.name, 'Mine');
    assert.equal(index.get('nautilus')?.name, 'Files');
    assert.equal(iconFile('editor', { env, home }), path.join(system, 'icons/hicolor/48x48/apps/editor.png'));
    assert.equal(iconFile('missing', { env, home }), undefined);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
