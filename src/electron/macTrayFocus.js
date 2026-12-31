'use strict';

const tools = new Map([
  ['com.openai.codex', 'codex'],
  ['com.google.antigravity', 'antigravity'],
  ['com.anthropic.claudefordesktop', 'claude'],
  ['com.todesktop.230313mzl4w4u92', 'cursor']
]);

// Use NSWorkspace's main-queue notification, without polling or reading window titles.
// Only the supported provider id leaves this module.
function observeWorkspace(onActivate) {
  const koffi = require('koffi');
  const objc = koffi.load('/usr/lib/libobjc.A.dylib');
  const system = koffi.load('/usr/lib/libSystem.B.dylib');
  const appKit = koffi.load('/System/Library/Frameworks/AppKit.framework/AppKit');
  const sel = objc.func('sel_registerName', 'uintptr_t', ['str']);
  const cls = objc.func('objc_getClass', 'uintptr_t', ['str']);
  const bind = (result, ...args) => objc.func('objc_msgSend', result, ['uintptr_t', 'uintptr_t', ...args]);
  const get = bind('uintptr_t');
  const string = bind('str');
  const workspace = get(cls('NSWorkspace'), sel('sharedWorkspace'));
  const center = get(workspace, sel('notificationCenter'));
  const name = koffi.decode(appKit.symbol('NSWorkspaceDidActivateApplicationNotification'), 'uintptr_t');
  const queue = get(cls('NSOperationQueue'), sel('mainQueue'));
  const read = () => {
    const app = get(workspace, sel('frontmostApplication'));
    const id = app && get(app, sel('bundleIdentifier'));
    if (id) onActivate(string(id, sel('UTF8String')));
  };

  // As with the Notch gesture monitor, retain the global block until removal.
  const descriptorType = koffi.struct({ reserved: 'uintptr_t', size: 'uintptr_t' });
  const blockType = koffi.struct({ isa: 'void *', flags: 'int', reserved: 'int', invoke: 'void *', descriptor: 'void *' });
  const descriptor = Buffer.alloc(koffi.sizeof(descriptorType));
  const block = Buffer.alloc(koffi.sizeof(blockType));
  const invoke = koffi.register(() => setImmediate(readIfLive), koffi.pointer(koffi.proto('void', ['void *', 'void *'])));
  let live = true;
  function readIfLive() { if (live) read(); }
  koffi.encode(descriptor, descriptorType, { reserved: 0, size: block.length });
  koffi.encode(block, blockType, { isa: system.symbol('_NSConcreteGlobalBlock'), flags: 1 << 28, reserved: 0, invoke, descriptor });
  const add = bind('uintptr_t', 'uintptr_t', 'uintptr_t', 'uintptr_t', 'void *');
  const token = add(center, sel('addObserverForName:object:queue:usingBlock:'), name, 0, queue, block);
  setImmediate(readIfLive);
  return () => {
    live = false;
    bind('void', 'uintptr_t')(center, sel('removeObserver:'), token);
    setImmediate(() => {
      koffi.unregister(invoke);
      block.fill(0);
      descriptor.fill(0);
    });
  };
}

function createTrayFocus(publish, observe = observeWorkspace) {
  let stop = null;
  let current = '';
  function activate(id) {
    const next = tools.get(id);
    if (!next || next === current) return;
    current = next;
    publish(next);
  }
  function enable(enabled) {
    if (enabled && !stop) {
      try { stop = observe(activate); }
      catch { stop = () => {}; }
    } else if (!enabled && stop) {
      stop();
      stop = null;
      current = '';
    }
  }
  return { enable, current: () => current };
}

module.exports = { createTrayFocus };
