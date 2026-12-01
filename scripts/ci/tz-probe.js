'use strict';

// Preload-only instrumentation used by scripts/ci/timezone-manifest.js. It never
// changes the return value of the wrapped APIs; it only records local-time
// sensitivity for the owning test file.

const fs = require('node:fs');
const path = require('node:path');
const isProxy = require('node:util').types.isProxy;

const repoRoot = path.resolve(__dirname, '..', '..');
const reasons = new Set();
const probeDir = process.env.TZ_PROBE_DIR || '';
const realProcessEnvironment = process.env;

function normalizeOwner(file) {
  if (!file) return 'unknown';
  const resolved = path.resolve(file);
  const relative = path.relative(repoRoot, resolved);
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) return relative.split(path.sep).join('/');
  return resolved.split(path.sep).join('/');
}

function argvOwner() {
  if (process.execArgv.includes('--test') && !process.env.NODE_TEST_CONTEXT) return 'unknown';
  for (const arg of process.argv.slice(1)) {
    if (/\.test\.(?:cjs|mjs|js)$/.test(arg) && !/[*?{}]|\[|\]/.test(arg)) return normalizeOwner(arg);
  }
  return 'unknown';
}

const inheritedOwner = process.env.TZ_PROBE_OWNER;
const owner = inheritedOwner && inheritedOwner !== 'unknown' ? inheritedOwner : argvOwner();
if (owner !== 'unknown') process.env.TZ_PROBE_OWNER = owner;
else delete process.env.TZ_PROBE_OWNER;

function record(reason) {
  if (!reason || reasons.has(reason)) return;
  reasons.add(reason);
  writeRecord();
}

function writeRecord() {
  if (!probeDir) return;
  try {
    fs.mkdirSync(probeDir, { recursive: true });
    fs.appendFileSync(path.join(probeDir, `${process.pid}.jsonl`), `${JSON.stringify({
      owner, pid: process.pid, reasons: [...reasons].sort()
    })}\n`);
  } catch (_) {
    // Probe output must never decide whether the test under observation passes.
  }
}

process.once('exit', writeRecord);
writeRecord();

// ISO date-only forms and strings with an explicit offset are UTC or fixed.
// Other valid dates are compared with the same text forced to UTC: in a
// non-UTC zone (the manifest and --check always include Asia/Kathmandu) a
// local reading differs. Digit-bearing text that this runtime cannot parse is
// still sensitive because another zone may be able to parse it near the
// representable range limits.
function parsedStringIsTzSensitive(text, originalParse) {
  const parsed = originalParse(text);
  const isoDateOnly = /^(?:\d{4}|[+-]\d{6})(?:-\d{2}(?:-\d{2})?)?$/.test(text) && !/^-000000(?:-\d{2}(?:-\d{2})?)?$/.test(text);
  const explicitZone = /\d:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:z|(?:gmt|utc)?\s*[+-]\d{2}:?\d{2}|gmt|utc)$/i.test(text);
  if (isoDateOnly || explicitZone) return false;
  if (Number.isNaN(parsed)) return /[0-9]/.test(text);
  const forced = originalParse(`${text} UTC`);
  return Number.isNaN(forced) || forced !== parsed;
}

function installDateAndIntl(recordReason, isProxy) {
  const OriginalDate = globalThis.Date;
  const originalProto = OriginalDate.prototype;
  const originalGetTime = originalProto.getTime;
  const isOriginalDate = (value) => {
    try {
      originalGetTime.call(value);
      return true;
    } catch (_) {
      return false;
    }
  };
  const objectLike = (value) => value !== null && (typeof value === 'object' || typeof value === 'function');
  const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
  const prototypeChainHasProxy = (value) => {
    let current = value;
    while (objectLike(current)) {
      if (isProxy(current)) return true;
      try {
        current = Object.getPrototypeOf(current);
      } catch (_) {
        return true;
      }
    }
    return false;
  };
  const arrayIndex = (key) => {
    if (!/^(?:0|[1-9]\d*)$/.test(key)) return -1;
    const index = Number(key);
    return index < 4294967295 ? index : -1;
  };
  const localesAreSimple = (locales) => {
    if (locales === undefined || typeof locales === 'string') return true;
    if (prototypeChainHasProxy(locales) || !Array.isArray(locales)) return false;
    const lengthDescriptor = Object.getOwnPropertyDescriptor(locales, 'length');
    if (!lengthDescriptor || !hasOwn(lengthDescriptor, 'value') || typeof lengthDescriptor.value !== 'number') return false;
    let indexCount = 0;
    for (const key of Object.getOwnPropertyNames(locales)) {
      if (arrayIndex(key) < 0) continue;
      indexCount++;
      const descriptor = Object.getOwnPropertyDescriptor(locales, key);
      if (!descriptor || !hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string') return false;
    }
    return indexCount === lengthDescriptor.value;
  };
  const formatOptionNames = [
    'localeMatcher', 'calendar', 'numberingSystem', 'hour12', 'hourCycle',
    'timeZone', 'weekday', 'era', 'year', 'month', 'day', 'dayPeriod', 'hour',
    'minute', 'second', 'fractionalSecondDigits', 'timeZoneName', 'formatMatcher',
    'dateStyle', 'timeStyle'
  ];
  const formatOptionDescriptors = (options) => {
    if (!objectLike(options)) return null;
    const descriptors = new Map();
    let current = options;
    while (objectLike(current)) {
      if (isProxy(current)) return null;
      for (const name of formatOptionNames) {
        if (descriptors.has(name)) continue;
        let descriptor;
        try {
          descriptor = Object.getOwnPropertyDescriptor(current, name);
        } catch (_) {
          return null;
        }
        if (descriptor) descriptors.set(name, descriptor);
      }
      try {
        current = Object.getPrototypeOf(current);
      } catch (_) {
        return null;
      }
    }
    return descriptors;
  };
  const timeZoneIsLocal = (locales, options) => {
    if (!localesAreSimple(locales)) return true;
    const descriptors = formatOptionDescriptors(options);
    if (!descriptors) return true;
    for (const name of formatOptionNames) {
      const descriptor = descriptors.get(name);
      if (descriptor && (!hasOwn(descriptor, 'value') || objectLike(descriptor.value))) return true;
    }
    const timeZone = descriptors.get('timeZone');
    return !timeZone || timeZone.value === undefined;
  };
  const localMethods = [
    'getFullYear', 'getMonth', 'getDate', 'getDay', 'getHours', 'getMinutes',
    'getSeconds', 'getYear', 'getTimezoneOffset', 'setFullYear', 'setMonth',
    'setDate', 'setHours', 'setMinutes', 'setSeconds', 'setMilliseconds', 'setYear',
    'toString', 'toDateString', 'toTimeString'
  ];
  for (const name of localMethods) {
    const original = originalProto[name];
    if (typeof original !== 'function' || original.__tzProbeWrapped) continue;
    const wrapped = function (...args) {
      recordReason(`date-local:${name}`);
      return original.apply(this, args);
    };
    Object.defineProperty(wrapped, '__tzProbeWrapped', { value: true });
    Object.defineProperty(originalProto, name, { value: wrapped, writable: true, configurable: true });
  }
  for (const name of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) {
    const original = originalProto[name];
    if (typeof original !== 'function' || original.__tzProbeWrapped) continue;
    const wrapped = function (locales, options, ...rest) {
      if (timeZoneIsLocal(locales, options)) recordReason(`date-local:${name}`);
      return original.call(this, locales, options, ...rest);
    };
    Object.defineProperty(wrapped, '__tzProbeWrapped', { value: true });
    Object.defineProperty(originalProto, name, { value: wrapped, writable: true, configurable: true });
  }

  function DateProbe(...args) {
    if (new.target) {
      if (args.length >= 2) recordReason('date-constructor:local-components');
      else if (args.length === 1 && typeof args[0] === 'string' && parsedStringIsTzSensitive(args[0], OriginalDate.parse)) recordReason('date-constructor:local-string');
      else if (args.length === 1 && args[0] !== null && (typeof args[0] === 'object' || typeof args[0] === 'function') && !isOriginalDate(args[0])) {
        recordReason('date-constructor:coercible-object');
      }
      return Reflect.construct(OriginalDate, args, new.target);
    }
    recordReason('date-call:local-string');
    return OriginalDate();
  }
  Object.setPrototypeOf(DateProbe, OriginalDate);
  DateProbe.prototype = originalProto;
  Object.defineProperty(DateProbe, 'name', { value: 'Date', configurable: true });
  DateProbe.parse = function (value) {
    if (value !== null && (typeof value === 'object' || typeof value === 'function')) recordReason('date-parse:coercible');
    else if (parsedStringIsTzSensitive(String(value), OriginalDate.parse)) recordReason('date-parse:local-string');
    return OriginalDate.parse(value);
  };
  Object.defineProperty(originalProto, 'constructor', { value: DateProbe, writable: true, configurable: true });
  Object.defineProperty(globalThis, 'Date', { value: DateProbe, writable: true, configurable: true });

  const OriginalDateTimeFormat = globalThis.Intl?.DateTimeFormat;
  if (OriginalDateTimeFormat) {
    const originalDtfProto = OriginalDateTimeFormat.prototype;
    function DateTimeFormatProbe(...args) {
      const options = args[1];
      if (timeZoneIsLocal(args[0], options)) recordReason('intl:local-timezone');
      if (new.target) return Reflect.construct(OriginalDateTimeFormat, args, new.target);
      return Reflect.construct(OriginalDateTimeFormat, args, OriginalDateTimeFormat);
    }
    Object.setPrototypeOf(DateTimeFormatProbe, OriginalDateTimeFormat);
    DateTimeFormatProbe.prototype = originalDtfProto;
    Object.defineProperty(DateTimeFormatProbe, 'name', { value: 'DateTimeFormat', configurable: true });
    Object.defineProperty(originalDtfProto, 'constructor', { value: DateTimeFormatProbe, writable: true, configurable: true });
    Object.defineProperty(globalThis.Intl, 'DateTimeFormat', { value: DateTimeFormatProbe, writable: true, configurable: true });
  }
}

installDateAndIntl(record, isProxy);

function basenameCommand(command) {
  const text = String(command || '').trim();
  const first = text.split(/\s+/)[0] || text;
  return path.basename(first.replace(/^["']|["']$/g, '')) || 'unknown';
}

function nodeOptionsPathForms(file) {
  const normalized = path.normalize(file);
  let real = normalized;
  try { real = path.normalize(fs.realpathSync(normalized)); } catch (_) {}
  const forms = new Set([normalized, real]);
  for (const form of [normalized, real]) {
    forms.add(form.replace(/\\/g, '/'));
    forms.add(form.replace(/\\/g, '\\\\'));
  }
  return [...forms].map((form) => process.platform === 'win32' ? form.toLowerCase() : form);
}

function envKey(env, wanted) {
  if (!env || (typeof env !== 'object' && typeof env !== 'function')) return undefined;
  if (process.platform !== 'win32') {
    return Object.prototype.hasOwnProperty.call(env, wanted) ? wanted : undefined;
  }
  const lower = wanted.toLowerCase();
  return Object.keys(env).find((name) => name.toLowerCase() === lower);
}

function parseNodeOptionsEnv(value) {
  const args = [];
  let current = '';
  let inString = false;
  let hasCurrent = false;
  for (let index = 0; index < value.length; index++) {
    let char = value[index];
    if (char === '\\' && inString) {
      if (index + 1 === value.length) return args;
      char = value[++index];
    } else if (char === ' ' && !inString) {
      if (hasCurrent) args.push(current);
      current = '';
      hasCurrent = false;
      continue;
    } else if (char === '"') {
      inString = !inString;
      hasCurrent = true;
      continue;
    }
    current += char;
    hasCurrent = true;
  }
  if (hasCurrent) args.push(current);
  return args;
}

function nodeOptionsHaveProbe(value) {
  const args = parseNodeOptionsEnv(String(value));
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if ((arg === '-r' || arg === '--require') && probePathMatches(args[index + 1])) return true;
    if (arg.startsWith('--require=') && probePathMatches(arg.slice('--require='.length))) return true;
  }
  return false;
}

function envHasNodeOptions(env) {
  if (!env) return true;
  const key = envKey(env, 'NODE_OPTIONS');
  if (key === undefined) return false;
  return nodeOptionsHaveProbe(env[key]);
}

function probePathMatches(value) {
  if (typeof value !== 'string' || !value) return false;
  const candidate = new Set(nodeOptionsPathForms(value));
  return nodeOptionsPathForms(__filename).some((form) => candidate.has(form));
}

function execArgvHasProbe(execArgv) {
  if (!Array.isArray(execArgv)) return false;
  for (let index = 0; index < execArgv.length; index++) {
    const arg = String(execArgv[index]);
    if ((arg === '-r' || arg === '--require') && probePathMatches(execArgv[index + 1])) return true;
    if (arg.startsWith('--require=') && probePathMatches(arg.slice('--require='.length))) return true;
  }
  return false;
}

function envValue(env, wanted) {
  const key = envKey(env, wanted);
  return key === undefined ? undefined : String(env[key]);
}

function envHasProbeOutput(env) {
  const dir = envValue(env, 'TZ_PROBE_DIR');
  return Boolean(probeDir) && typeof dir === 'string' && path.resolve(dir) === path.resolve(probeDir);
}

function envHasProbeOwner(env) {
  const expected = owner === 'unknown' ? undefined : owner;
  return envValue(env, 'TZ_PROBE_OWNER') === expected;
}

let envReadSuppressed = 0;
function withoutEnvReadRecording(callback) {
  envReadSuppressed++;
  try { return callback(); } finally { envReadSuppressed--; }
}

function inspectChild(kind, command, args) {
  const isNode = kind === 'fork' || command === process.execPath;
  if (!isNode) {
    record(`child:${basenameCommand(command)}`);
    return;
  }
  const options = args.find((value) => value && typeof value === 'object' && !Array.isArray(value));
  const explicitEnv = Boolean(options && Object.prototype.hasOwnProperty.call(options, 'env'));
  const effectiveEnv = explicitEnv ? options.env : realProcessEnvironment;
  withoutEnvReadRecording(() => {
    if (!envHasNodeOptions(effectiveEnv) || !envHasProbeOutput(effectiveEnv) || (explicitEnv && !envHasProbeOwner(effectiveEnv))) {
      record('child-uninstrumented:node');
    }
  });
}

try {
  const childProcess = require('node:child_process');
  const promisifyCustom = require('node:util').promisify.custom;
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
    const original = childProcess[name];
    if (typeof original !== 'function' || original.__tzProbeWrapped) continue;
    const wrapped = function (command, ...args) {
      inspectChild(name, command, args);
      return withoutEnvReadRecording(() => original.call(this, command, ...args));
    };
    Object.defineProperty(wrapped, '__tzProbeWrapped', { value: true });
    Object.defineProperty(wrapped, 'name', { value: original.name, configurable: true });
    const custom = original[promisifyCustom];
    if (typeof custom === 'function') {
      wrapped[promisifyCustom] = function (command, ...args) {
        inspectChild(name, command, args);
        return withoutEnvReadRecording(() => custom.call(this, command, ...args));
      };
    }
    childProcess[name] = wrapped;
  }
} catch (_) {
  record('probe-error:child-process');
}

try {
  const workerThreads = require('node:worker_threads');
  const OriginalWorker = workerThreads.Worker;
  if (typeof OriginalWorker === 'function' && !OriginalWorker.__tzProbeWrapped) {
    function inspectWorker(options) {
      const opts = options && typeof options === 'object' ? options : {};
      const envSpecified = Object.prototype.hasOwnProperty.call(opts, 'env');
      let env = envSpecified ? opts.env : realProcessEnvironment;
      if (env === workerThreads.SHARE_ENV) env = realProcessEnvironment;
      const execArgv = Object.prototype.hasOwnProperty.call(opts, 'execArgv') ? opts.execArgv : process.execArgv;
      withoutEnvReadRecording(() => {
        const outputVisible = envHasProbeOutput(env);
        const preloaded = envHasNodeOptions(env) || execArgvHasProbe(execArgv);
        const ownerVisible = !envSpecified || envHasProbeOwner(env);
        if (!outputVisible || !preloaded || !ownerVisible) record('worker-uninstrumented');
      });
    }
    function WorkerProbe(...args) {
      if (!new.target) return OriginalWorker(...args);
      inspectWorker(args[1]);
      return withoutEnvReadRecording(() => Reflect.construct(OriginalWorker, args, new.target));
    }
    Object.setPrototypeOf(WorkerProbe, OriginalWorker);
    WorkerProbe.prototype = OriginalWorker.prototype;
    Object.defineProperty(WorkerProbe, '__tzProbeWrapped', { value: true });
    Object.defineProperty(WorkerProbe, 'name', { value: 'Worker', configurable: true });
    workerThreads.Worker = WorkerProbe;
  }
} catch (_) {
  record('probe-error:worker');
}


function isTzEnvironmentKey(key) {
  if (typeof key !== 'string') return false;
  return process.platform === 'win32' ? key.toLowerCase() === 'tz' : key === 'TZ';
}

function installEnvironmentProxy() {
  const realEnvironment = process.env;
  let active = false;
  const recordRead = (key) => {
    if (active && envReadSuppressed === 0 && isTzEnvironmentKey(key)) record('env:TZ');
  };
  const proxy = new Proxy(realEnvironment, {
    get(target, key) {
      recordRead(key);
      return Reflect.get(target, key);
    },
    has(target, key) {
      recordRead(key);
      return Reflect.has(target, key);
    },
    getOwnPropertyDescriptor(target, key) {
      recordRead(key);
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
    set(target, key, value) {
      return Reflect.set(target, key, value);
    },
    deleteProperty(target, key) {
      return Reflect.deleteProperty(target, key);
    }
  });
  Object.defineProperty(process, 'env', { value: proxy, writable: true, enumerable: true, configurable: true });
  active = true;
}

function installVmProbes(globalObject, recordReason, isProxy) {
  const OriginalDate = globalObject.Date;
  const originalProto = OriginalDate.prototype;
  const originalGetTime = originalProto.getTime;
  const isOriginalDate = (value) => {
    try {
      originalGetTime.call(value);
      return true;
    } catch (_) {
      return false;
    }
  };
  const objectLike = (value) => value !== null && (typeof value === 'object' || typeof value === 'function');
  const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
  const prototypeChainHasProxy = (value) => {
    let current = value;
    while (objectLike(current)) {
      if (isProxy(current)) return true;
      try {
        current = Object.getPrototypeOf(current);
      } catch (_) {
        return true;
      }
    }
    return false;
  };
  const arrayIndex = (key) => {
    if (!/^(?:0|[1-9]\d*)$/.test(key)) return -1;
    const index = Number(key);
    return index < 4294967295 ? index : -1;
  };
  const localesAreSimple = (locales) => {
    if (locales === undefined || typeof locales === 'string') return true;
    if (prototypeChainHasProxy(locales) || !Array.isArray(locales)) return false;
    const lengthDescriptor = Object.getOwnPropertyDescriptor(locales, 'length');
    if (!lengthDescriptor || !hasOwn(lengthDescriptor, 'value') || typeof lengthDescriptor.value !== 'number') return false;
    let indexCount = 0;
    for (const key of Object.getOwnPropertyNames(locales)) {
      if (arrayIndex(key) < 0) continue;
      indexCount++;
      const descriptor = Object.getOwnPropertyDescriptor(locales, key);
      if (!descriptor || !hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string') return false;
    }
    return indexCount === lengthDescriptor.value;
  };
  const formatOptionNames = [
    'localeMatcher', 'calendar', 'numberingSystem', 'hour12', 'hourCycle',
    'timeZone', 'weekday', 'era', 'year', 'month', 'day', 'dayPeriod', 'hour',
    'minute', 'second', 'fractionalSecondDigits', 'timeZoneName', 'formatMatcher',
    'dateStyle', 'timeStyle'
  ];
  const formatOptionDescriptors = (options) => {
    if (!objectLike(options)) return null;
    const descriptors = new Map();
    let current = options;
    while (objectLike(current)) {
      if (isProxy(current)) return null;
      for (const name of formatOptionNames) {
        if (descriptors.has(name)) continue;
        let descriptor;
        try {
          descriptor = Object.getOwnPropertyDescriptor(current, name);
        } catch (_) {
          return null;
        }
        if (descriptor) descriptors.set(name, descriptor);
      }
      try {
        current = Object.getPrototypeOf(current);
      } catch (_) {
        return null;
      }
    }
    return descriptors;
  };
  const timeZoneIsLocal = (locales, options) => {
    if (!localesAreSimple(locales)) return true;
    const descriptors = formatOptionDescriptors(options);
    if (!descriptors) return true;
    for (const name of formatOptionNames) {
      const descriptor = descriptors.get(name);
      if (descriptor && (!hasOwn(descriptor, 'value') || objectLike(descriptor.value))) return true;
    }
    const timeZone = descriptors.get('timeZone');
    return !timeZone || timeZone.value === undefined;
  };
  const localMethods = [
    'getFullYear', 'getMonth', 'getDate', 'getDay', 'getHours', 'getMinutes',
    'getSeconds', 'getYear', 'getTimezoneOffset', 'setFullYear', 'setMonth',
    'setDate', 'setHours', 'setMinutes', 'setSeconds', 'setMilliseconds', 'setYear',
    'toString', 'toDateString', 'toTimeString'
  ];
  const parsedStringIsTzSensitive = (text) => {
    const parsed = OriginalDate.parse(text);
    const isoDateOnly = /^(?:\d{4}|[+-]\d{6})(?:-\d{2}(?:-\d{2})?)?$/.test(text) && !/^-000000(?:-\d{2}(?:-\d{2})?)?$/.test(text);
    const explicitZone = /\d:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:z|(?:gmt|utc)?\s*[+-]\d{2}:?\d{2}|gmt|utc)$/i.test(text);
    if (isoDateOnly || explicitZone) return false;
    if (Number.isNaN(parsed)) return /[0-9]/.test(text);
    const forced = OriginalDate.parse(`${text} UTC`);
    return Number.isNaN(forced) || forced !== parsed;
  };
  for (const name of localMethods) {
    const original = originalProto[name];
    originalProto[name] = function (...args) {
      recordReason(`date-local:${name}`);
      return original.apply(this, args);
    };
  }
  for (const name of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) {
    const original = originalProto[name];
    originalProto[name] = function (locales, options, ...rest) {
      if (timeZoneIsLocal(locales, options)) recordReason(`date-local:${name}`);
      return original.call(this, locales, options, ...rest);
    };
  }
  function DateProbe(...args) {
    if (new.target) {
      if (args.length >= 2) recordReason('date-constructor:local-components');
      else if (args.length === 1 && typeof args[0] === 'string' && parsedStringIsTzSensitive(args[0])) recordReason('date-constructor:local-string');
      else if (args.length === 1 && args[0] !== null && (typeof args[0] === 'object' || typeof args[0] === 'function') && !isOriginalDate(args[0])) {
        recordReason('date-constructor:coercible-object');
      }
      return Reflect.construct(OriginalDate, args, new.target);
    }
    recordReason('date-call:local-string');
    return OriginalDate();
  }
  Object.setPrototypeOf(DateProbe, OriginalDate);
  DateProbe.prototype = originalProto;
  Object.defineProperty(DateProbe, 'name', { value: 'Date', configurable: true });
  DateProbe.parse = function (value) {
    if (value !== null && (typeof value === 'object' || typeof value === 'function')) recordReason('date-parse:coercible');
    else if (parsedStringIsTzSensitive(String(value))) recordReason('date-parse:local-string');
    return OriginalDate.parse(value);
  };
  Object.defineProperty(originalProto, 'constructor', { value: DateProbe, writable: true, configurable: true });
  globalObject.Date = DateProbe;
  const OriginalDateTimeFormat = globalObject.Intl?.DateTimeFormat;
  if (OriginalDateTimeFormat) {
    function DateTimeFormatProbe(...args) {
      const options = args[1];
      if (timeZoneIsLocal(args[0], options)) recordReason('intl:local-timezone');
      if (new.target) return Reflect.construct(OriginalDateTimeFormat, args, new.target);
      return Reflect.construct(OriginalDateTimeFormat, args, OriginalDateTimeFormat);
    }
    Object.setPrototypeOf(DateTimeFormatProbe, OriginalDateTimeFormat);
    DateTimeFormatProbe.prototype = OriginalDateTimeFormat.prototype;
    Object.defineProperty(DateTimeFormatProbe, 'name', { value: 'DateTimeFormat', configurable: true });
    Object.defineProperty(OriginalDateTimeFormat.prototype, 'constructor', { value: DateTimeFormatProbe, writable: true, configurable: true });
    globalObject.Intl.DateTimeFormat = DateTimeFormatProbe;
  }
}

try {
  const vm = require('node:vm');
  const originalCreateContext = vm.createContext;
  const originalRunInContext = vm.runInContext;
  const originalRunInNewContext = vm.runInNewContext;
  const instrumentedContexts = new WeakSet();
  const bridgeName = `__tokenMonitorTzProbeRecord_${process.pid}_${Math.random().toString(36).slice(2)}`;

  function instrumentContext(context) {
    if (!context || (typeof context !== 'object' && typeof context !== 'function') || instrumentedContexts.has(context)) return;
    instrumentedContexts.add(context);
    let previous;
    let canRestore = false;
    try {
      previous = Object.getOwnPropertyDescriptor(context, bridgeName);
      canRestore = true;
      Object.defineProperty(context, bridgeName, { value: { record, isProxy }, configurable: true });
      originalRunInContext(`(${installVmProbes.toString()})(globalThis, ${bridgeName}.record, ${bridgeName}.isProxy)`, context);
    } catch (_) {
      record('vm');
    } finally {
      if (canRestore) {
        try {
          if (previous) Object.defineProperty(context, bridgeName, previous);
          else delete context[bridgeName];
        } catch (_) {}
      }
    }
  }

  if (typeof originalCreateContext === 'function') {
    vm.createContext = function (contextObject, options) {
      const context = originalCreateContext.call(this, contextObject, options);
      instrumentContext(context);
      return context;
    };
  }
  if (typeof originalRunInContext === 'function') {
    vm.runInContext = function (code, context, options) {
      instrumentContext(context);
      return originalRunInContext.call(this, code, context, options);
    };
  }
  function contextOptionsFrom(options) {
    const contextOptions = {};
    const aliases = { contextName: 'name', contextOrigin: 'origin', contextCodeGeneration: 'codeGeneration' };
    for (const [source, target] of Object.entries(aliases)) {
      if (options && options[source] !== undefined) contextOptions[target] = options[source];
    }
    if (options && options.microtaskMode !== undefined) contextOptions.microtaskMode = options.microtaskMode;
    return contextOptions;
  }

  if (typeof originalRunInNewContext === 'function') {
    vm.runInNewContext = function (code, contextObject, options) {
      const context = originalCreateContext(contextObject, contextOptionsFrom(options));
      instrumentContext(context);
      return originalRunInContext(code, context, options);
    };
  }

  if (vm.Script?.prototype) {
    const originalScriptRunInContext = vm.Script.prototype.runInContext;
    const originalScriptRunInNewContext = vm.Script.prototype.runInNewContext;
    if (typeof originalScriptRunInContext === 'function') {
      vm.Script.prototype.runInContext = function (context, options) {
        instrumentContext(context);
        return originalScriptRunInContext.call(this, context, options);
      };
    }
    if (typeof originalScriptRunInNewContext === 'function') {
      vm.Script.prototype.runInNewContext = function (contextObject, options) {
        const context = originalCreateContext(contextObject, contextOptionsFrom(options));
        instrumentContext(context);
        return originalScriptRunInContext.call(this, context, options);
      };
    }
  }
} catch (_) {
  record('vm');
}

try {
  require('node:module').syncBuiltinESMExports();
} catch (_) {
  record('probe-error:sync-esm');
}

try {
  const sqlite = require('node:sqlite');
  const proto = sqlite.DatabaseSync?.prototype;
  const stripSqlComments = (sql) => {
    const text = String(sql || '');
    let output = '';
    let closingQuote = null;
    let index = 0;
    while (index < text.length) {
      const char = text[index];
      if (closingQuote) {
        output += char;
        if (char === closingQuote) {
          if (text[index + 1] === closingQuote) {
            output += text[index + 1];
            index += 2;
            continue;
          }
          closingQuote = null;
        }
        index++;
        continue;
      }
      if (char === "'" || char === '"' || char === '`') {
        closingQuote = char;
        output += char;
        index++;
        continue;
      }
      if (char === '[') {
        closingQuote = ']';
        output += char;
        index++;
        continue;
      }
      if (char === '-' && text[index + 1] === '-') {
        output += ' ';
        index += 2;
        while (index < text.length && text[index] !== '\n') index++;
        continue;
      }
      if (char === '/' && text[index + 1] === '*') {
        output += ' ';
        index += 2;
        while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index++;
        if (index < text.length) index += 2;
        continue;
      }
      output += char;
      index++;
    }
    return output;
  };
  const sensitiveSql = (sql) => {
    // Match both the raw text and a spelling with comments stripped only
    // outside quoted tokens, so a "--" inside a string literal cannot hide a call.
    const raw = String(sql || '');
    const uncommented = stripSqlComments(raw);
    return [raw, uncommented].some((form) => {
      const text = form.replace(/["`[\]]/g, '');
      return /\blocaltime\b/i.test(text) || /\b(?:date|time|datetime|strftime|julianday|unixepoch)\s*\(/i.test(text);
    });
  };
  for (const name of ['exec', 'prepare']) {
    const original = proto?.[name];
    if (typeof original !== 'function' || original.__tzProbeWrapped) continue;
    const wrapped = function (sql, ...args) {
      if (sensitiveSql(sql)) record(`sqlite:${name}`);
      return original.call(this, sql, ...args);
    };
    Object.defineProperty(wrapped, '__tzProbeWrapped', { value: true });
    proto[name] = wrapped;
  }
} catch (_) {
  // node:sqlite is absent on unsupported runtimes; tests using it fail there regardless.
}

installEnvironmentProxy();
