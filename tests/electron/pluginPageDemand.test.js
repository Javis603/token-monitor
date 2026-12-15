// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { runtimeFixture } = require('../helpers/trustedPlugin');

/** @param {import('node:test').TestContext} t */
async function openPage(t) {
  const f = await runtimeFixture(t);
  await f.install();
  await f.invoke('plugins:setEnabled', { id: 'trusted-fixture', enabled: true });
  f.invoke('plugins:openPage', 'trusted-fixture/panel');
  const page = f.windows.at(-1);
  page.visible = false;
  return { f, page };
}

test('a visible detached page keeps one backend across calls before the show event', async t => {
  const { f, page } = await openPage(t);
  f.main.hide();
  // On macOS show() can return with isVisible() true before 'show' arrives.
  page.show = () => { page.visible = true; };
  page.emit('ready-to-show');

  const call = f.handlers.get('plugins:call');
  assert.equal(await call(f.event(page), 'trusted-fixture', 'echo', 'detached'), 'detached');
  assert.equal(await call(f.event(f.main), 'trusted-fixture', 'echo', 'main'), 'main');
  assert.equal(f.children.length, 1);
  assert.equal(f.runtime.manager.backendCount(), 1);
  const messages = page.webContents.sent.length;
  page.emit('show');
  assert.equal(page.webContents.sent.length, messages, 'the delayed event does not publish a duplicate view');
  page.hide();
  assert.equal(f.runtime.manager.backendCount(), 0);
  page.emit('show');
  assert.equal(f.runtime.manager.backendCount(), 0, 'a stale event cannot reactivate a hidden page');
});

test('a detached page waits for actual visibility and shares demand with the main window', async t => {
  const { f, page } = await openPage(t);
  page.show = () => {};
  page.emit('ready-to-show');
  assert.equal(f.runtime.manager.backendCount(), 0);
  page.visible = true;
  page.emit('show');
  assert.equal(f.runtime.manager.backendCount(), 1);
  f.send(f.main, 'page');
  page.destroy();
  assert.equal(f.runtime.manager.backendCount(), 1, 'the main page still needs the backend');
  f.send(f.main, 'page', []);
  assert.equal(f.runtime.manager.backendCount(), 0);
});
