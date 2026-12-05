'use strict';

// Renders the resting collapsed Notch waveform in native CoreAnimation layers
// so Chromium's compositor, GPU Helper, and CVDisplayLink can sleep at 0% CPU.
const WAVE_DURATION = 0.525;
const WAVE_MIN_SCALE = 0.4;
const WAVE_DELAYS = [0.2, 0.55, 0.85, 0.35, 0.7];
const WAVE_REPEAT_COUNT = 3.4e38;
const WAVE_Z_POSITION = 1000;

let cachedApi;

function parseCssColor(value) {
  if (typeof value !== 'string') return null;
  const m = value.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
  if (!m) return null;
  const c = [m[1], m[2], m[3], m[4] === undefined ? 1 : m[4]].map(Number);
  if (!c.every(Number.isFinite)) return null;
  return [c[0] / 255, c[1] / 255, c[2] / 255, c[3]].map(v => Math.max(0, Math.min(1, v)));
}

function loadApi() {
  if (cachedApi !== undefined) return cachedApi;
  cachedApi = null;
  const koffi = require('koffi');
  const appkit = koffi.load('/System/Library/Frameworks/AppKit.framework/AppKit');
  const quartz = koffi.load('/System/Library/Frameworks/QuartzCore.framework/QuartzCore');
  const objc = koffi.load('/usr/lib/libobjc.A.dylib');
  const cls = objc.func('objc_getClass', 'uintptr_t', ['str']);
  const selRaw = objc.func('sel_registerName', 'uintptr_t', ['str']);
  if (!cls('CALayer') || !cls('CABasicAnimation') || !cls('CAMediaTimingFunction')) return (cachedApi = null);

  const sels = new Map();
  const sel = (name) => sels.get(name) ?? sels.set(name, selRaw(name)).get(name);
  const fn = (ret, args) => {
    const send = objc.func('objc_msgSend', ret, ['uintptr_t', 'uintptr_t', ...args]);
    return (target, name, ...rest) => send(target, sel(name), ...rest);
  };
  const point = koffi.struct('TokenMonitorWavePoint', { x: 'double', y: 'double' });
  const size = koffi.struct('TokenMonitorWaveSize', { width: 'double', height: 'double' });
  const rect = koffi.struct('TokenMonitorWaveRect', { origin: point, size });
  const frame = process.arch === 'x64'
    ? objc.func('objc_msgSend_stret', 'void', [koffi.out(koffi.pointer(rect)), 'uintptr_t', 'uintptr_t'])
    : objc.func('objc_msgSend', rect, ['uintptr_t', 'uintptr_t']);

  const get = fn('uintptr_t', []);
  const call = fn('void', []);
  const flag = fn('bool', []);
  const put = fn('void', ['uintptr_t']);
  const doubleObj = fn('uintptr_t', ['double']);
  const strObj = fn('uintptr_t', ['str']);
  const colorObj = fn('uintptr_t', ['double', 'double', 'double', 'double']);

  cachedApi = {
    appkit, quartz, objc, cls, get, call, flag, put,
    getDouble: fn('double', []),
    double: fn('void', ['double']),
    float: fn('void', ['float']),
    putTwo: fn('void', ['uintptr_t', 'uintptr_t']),
    setFrame: fn('void', [rect]),
    object: fn('uintptr_t', ['uintptr_t']),
    scalar: (value) => doubleObj(cls('NSNumber'), 'numberWithDouble:', value),
    str: (value) => strObj(cls('NSString'), 'stringWithUTF8String:', value),
    getBounds(view) {
      if (process.arch !== 'x64') return frame(view, sel('bounds'));
      const out = {};
      frame(out, view, sel('bounds'));
      return out;
    },
    cgColor(css) {
      const [r, g, b, a] = parseCssColor(css) || [1, 1, 1, 1];
      return get(colorObj(cls('NSColor'), 'colorWithSRGBRed:green:blue:alpha:', r, g, b, a), 'CGColor');
    },
    withoutAnimation(callback) {
      const tx = cls('CATransaction');
      call(tx, 'begin');
      try { put(tx, 'setDisableActions:', 1); callback(); }
      finally { call(tx, 'commit'); }
    },
    isMainThread: () => flag(cls('NSThread'), 'isMainThread')
  };
  return cachedApi;
}

function createMacNotchWave(win, { api = loadApi() } = {}) {
  if (!api) throw new Error('QuartzCore unavailable');
  if (!api.isMainThread()) throw new Error('AppKit requires the main thread');
  const handle = win.getNativeWindowHandle();
  const view = handle.length >= 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE());
  const window = api.get(view, 'window');
  if (!window || !api.get(window, 'contentView')) throw new Error('Window content view unavailable');

  let container = 0, visible = false, lastKey = '', disposed = false;
  const barLayers = [];

  function attachAnimation(layer, index) {
    const anim = api.object(api.cls('CABasicAnimation'), 'animationWithKeyPath:', api.str('transform.scale.y'));
    api.put(anim, 'setFromValue:', api.scalar(1));
    api.put(anim, 'setToValue:', api.scalar(WAVE_MIN_SCALE));
    api.double(anim, 'setDuration:', WAVE_DURATION);
    api.double(anim, 'setTimeOffset:', WAVE_DELAYS[index % WAVE_DELAYS.length]);
    api.put(anim, 'setAutoreverses:', 1);
    api.put(anim, 'setRemovedOnCompletion:', 0);
    api.float(anim, 'setRepeatCount:', WAVE_REPEAT_COUNT);
    const timing = api.object(api.cls('CAMediaTimingFunction'), 'functionWithName:', api.str('easeInEaseOut'));
    if (timing) api.put(anim, 'setTimingFunction:', timing);
    api.putTwo(layer, 'addAnimation:forKey:', anim, api.str('notch-wave'));
  }

  function hide() {
    if (!visible) return;
    visible = false; lastKey = '';
    if (!container) return;
    api.withoutAnimation(() => {
      for (const layer of barLayers) api.call(layer, 'removeAllAnimations');
      api.put(container, 'setHidden:', 1);
    });
  }

  function syncBarCount(targetCount) {
    while (barLayers.length > targetCount) {
      const extra = barLayers.pop();
      api.call(extra, 'removeAllAnimations');
      api.call(extra, 'removeFromSuperlayer');
      api.call(extra, 'release');
    }
    const previous = barLayers.length;
    while (barLayers.length < targetCount) {
      const created = api.get(api.cls('CALayer'), 'layer');
      if (!created) throw new Error('CALayer bar initialization failed');
      api.get(created, 'retain');
      api.put(container, 'addSublayer:', created);
      barLayers.push(created);
    }
    return previous;
  }

  return {
    update(bars) {
      if (disposed || win.isDestroyed()) return;
      if (!Array.isArray(bars) || !bars.length) { hide(); return; }
      // Re-read contentView per update in case Electron swaps it (e.g. setVibrancy(null)).
      const contentView = api.get(window, 'contentView');
      const rootLayer = contentView && api.get(contentView, 'layer');
      if (!rootLayer) throw new Error('Window content layer unavailable');
      const bounds = api.getBounds(contentView);
      const flipped = api.flag(rootLayer, 'isGeometryFlipped');
      const scale = api.getDouble(window, 'backingScaleFactor') || 2;
      const key = JSON.stringify([bars, bounds.size.height, flipped, scale]);
      if (visible && container && api.get(container, 'superlayer') === rootLayer && key === lastKey) return;
      const wasVisible = visible;
      api.withoutAnimation(() => {
        if (!container) {
          container = api.get(api.cls('CALayer'), 'layer');
          if (!container) throw new Error('CALayer initialization failed');
          api.get(container, 'retain');
          api.double(container, 'setZPosition:', WAVE_Z_POSITION);
          api.put(container, 'setHidden:', 1);
        }
        if (api.get(container, 'superlayer') !== rootLayer) api.put(rootLayer, 'addSublayer:', container);
        const previousCount = syncBarCount(bars.length);
        for (let i = 0; i < bars.length; i += 1) {
          const bar = bars[i], layer = barLayers[i];
          const y = flipped ? bar.y : bounds.size.height - (bar.y + bar.height);
          api.setFrame(layer, 'setFrame:', { origin: { x: bar.x, y }, size: { width: bar.width, height: bar.height } });
          api.double(layer, 'setCornerRadius:', Math.min(bar.width, bar.height) / 2);
          api.double(layer, 'setContentsScale:', scale);
          api.put(layer, 'setBackgroundColor:', api.cgColor(bar.color));
          if (!wasVisible || i >= previousCount) attachAnimation(layer, i);
        }
        api.put(container, 'setHidden:', 0);
      });
      visible = true; lastKey = key;
    },
    dispose({ windowClosed = false } = {}) {
      if (disposed) return;
      disposed = true;
      try {
        if (container && !windowClosed && !win.isDestroyed()) {
          api.withoutAnimation(() => {
            for (const layer of barLayers) api.call(layer, 'removeAllAnimations');
            api.call(container, 'removeFromSuperlayer');
          });
        }
      } finally {
        while (barLayers.length) api.call(barLayers.pop(), 'release');
        if (container) { api.call(container, 'release'); container = 0; }
        visible = false; lastKey = '';
      }
    }
  };
}

module.exports = { createMacNotchWave, parseCssColor };
