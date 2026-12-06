// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

/** @param {string} command @param {string[]} args @param {{cwd: string, env: NodeJS.ProcessEnv}} options */
function startWindowsStatusLine(command, args, options) {
  const child = spawn(process.execPath, [__filename, command, ...args], {
    ...options, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  });
  /** @type {NodeJS.Timeout | undefined} */
  let killTimer;
  child.once('close', () => clearTimeout(killTimer));
  return {
    child,
    stop() {
      if (killTimer || child.exitCode !== null || !child.pid) return;
      if (child.connected) child.send('stop', () => {});
      killTimer = setTimeout(() => child.kill(), 1200);
    }
  };
}

/** @param {string} value */
function quoteArgument(value) {
  return '"' + value.replace(/(\\*)"/g, (_, slashes) => slashes + slashes + '\\"')
    .replace(/\\+$/, slashes => slashes + slashes) + '"';
}

/** @param {string} command @param {string[]} args */
async function runConsole(command, args) {
  if (!['x64', 'arm64'].includes(process.arch)) return false;
  const koffi = require('koffi');
  const kernel = koffi.load('kernel32.dll');
  koffi.struct('TmAgyCoord', { x: 'int16_t', y: 'int16_t' });
  const startup = koffi.struct('TmAgyStartup', {
    size: 'uint32_t', reserved: 'void *', desktop: 'void *', title: 'void *',
    x: 'uint32_t', y: 'uint32_t', width: 'uint32_t', height: 'uint32_t',
    xChars: 'uint32_t', yChars: 'uint32_t', fill: 'uint32_t', flags: 'uint32_t',
    show: 'uint16_t', reservedSize: 'uint16_t', reservedBytes: 'void *',
    stdin: 'void *', stdout: 'void *', stderr: 'void *', attributes: 'void *'
  });
  koffi.struct('TmAgyProcess', {
    process: 'void *', thread: 'void *', pid: 'uint32_t', tid: 'uint32_t'
  });
  const closeHandle = kernel.func('int CloseHandle(void *)');
  const openFile = kernel.func('void *CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)');
  const createPipe = kernel.func('int CreatePipe(_Out_ void **, _Out_ void **, void *, uint32_t)');
  const createConsole = kernel.func('int32_t CreatePseudoConsole(TmAgyCoord, void *, void *, uint32_t, _Out_ void **)');
  const closeConsole = kernel.func('void ClosePseudoConsole(void *)');
  const initAttributes = kernel.func('int InitializeProcThreadAttributeList(void *, uint32_t, uint32_t, _Inout_ size_t *)');
  const updateAttribute = kernel.func('int UpdateProcThreadAttribute(void *, uint32_t, uintptr_t, void *, size_t, void *, void *)');
  const deleteAttributes = kernel.func('void DeleteProcThreadAttributeList(void *)');
  const createProcess = kernel.func('int CreateProcessW(str16, void *, void *, void *, int, uint32_t, void *, str16, TmAgyStartup *, _Out_ TmAgyProcess *)');
  const createJob = kernel.func('void *CreateJobObjectW(void *, void *)');
  const setJob = kernel.func('int SetInformationJobObject(void *, int, void *, uint32_t)');
  const assignJob = kernel.func('int AssignProcessToJobObject(void *, void *)');
  const stopJob = kernel.func('int TerminateJobObject(void *, uint32_t)');
  const stopProcess = kernel.func('int TerminateProcess(void *, uint32_t)');
  const resume = kernel.func('uint32_t ResumeThread(void *)');
  const wait = kernel.func('uint32_t WaitForSingleObject(void *, uint32_t)');
  const peek = kernel.func('int PeekNamedPipe(void *, void *, uint32_t, void *, _Out_ uint32_t *, void *)');
  const read = kernel.func('int ReadFile(void *, void *, uint32_t, _Out_ uint32_t *, void *)');

  const handles = new Set();
  /** @param {any} handle */
  const own = handle => {
    if (!handle || koffi.address(handle) === 0xffffffffffffffffn) throw Error('Windows handle unavailable');
    handles.add(handle);
    return handle;
  };
  /** @param {any} handle */
  const close = handle => {
    if (handles.delete(handle)) closeHandle(handle);
  };
  const pipe = () => {
    const reader = [null], writer = [null];
    if (!createPipe(reader, writer, null, 0)) throw Error('Windows pipe unavailable');
    return [own(reader[0]), own(writer[0])];
  };
  const consoleHandle = [null];
  let attributes;
  let attributesReady = false;
  try {
    // Hold existing regular files with FILE_SHARE_READ. A cooperating user
    // process can still read them, while writes and replacements fail quickly.
    const home = process.env.USERPROFILE || os.homedir();
    for (const relative of ['antigravity-cli/settings.json', 'config/config.json']) {
      const file = path.join(home, '.gemini', relative);
      const real = fs.realpathSync.native(file);
      if (file.toLowerCase() !== real.toLowerCase() || !fs.lstatSync(file).isFile()) return false;
      own(openFile(file, 0x80000000, 1, null, 3, 0x80, null));
    }
    const job = own(createJob(null, null));
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on supported 64-bit platforms.
    const limits = Buffer.alloc(144);
    limits.writeUInt32LE(0x2000, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (!setJob(job, 9, limits, limits.length)) return false;

    const [inputReader, inputWriter] = pipe();
    const [outputReader, outputWriter] = pipe();
    if (createConsole({ x: 100, y: 24 }, inputReader, outputWriter, 0, consoleHandle) !== 0) return false;
    const bytes = [0];
    initAttributes(null, 1, 0, bytes);
    attributes = Buffer.alloc(Number(bytes[0]));
    attributesReady = Boolean(initAttributes(attributes, 1, 0, bytes));
    if (!attributesReady || !updateAttribute(attributes, 0, 0x00020016, consoleHandle[0], 8, null, null)) return false;
    const line = Buffer.from([command, ...args].map(quoteArgument).join(' ') + '\0', 'utf16le');
    /** @type {{process?: any, thread?: any}} */
    const info = {};
    // STARTF_USESTDHANDLES with null handles lets ConPTY supply the console
    // handles, even when the helper itself has redirected standard I/O.
    // Assign the suspended process to the Job before it can spawn descendants.
    if (!createProcess(command, line, null, null, 0, 0x00080004, null, null,
      { size: koffi.sizeof(startup), flags: 0x100, attributes }, info)) return false;
    const cli = own(info.process);
    const thread = own(info.thread);
    close(inputReader);
    close(outputWriter);
    if (!assignJob(job, cli)) {
      stopProcess(cli, 1);
      wait(cli, 1000);
      return false;
    }
    if (resume(thread) === 0xffffffff) return false;
    close(thread);
    const stop = () => stopJob(job, 1);
    const onMessage = (/** @type {unknown} */ message) => { if (message === 'stop') stop(); };
    process.on('message', onMessage);
    process.once('disconnect', stop);
    if (!process.connected) stop();
    try {
      const discard = Buffer.alloc(8192);
      const available = [0], consumed = [0];
      await new Promise(resolve => {
        const poll = setInterval(() => {
          if (peek(outputReader, null, 0, null, available, null) && available[0] > 0) {
            read(outputReader, discard, Math.min(available[0], discard.length), consumed, null);
          }
          if (wait(cli, 0) !== 258) {
            clearInterval(poll);
            resolve(null);
          }
        }, 15);
      });
    } finally {
      process.removeListener('message', onMessage);
      process.removeListener('disconnect', stop);
      stop();
      close(inputWriter);
      close(outputReader);
    }
    return true;
  } finally {
    if (attributesReady) deleteAttributes(attributes);
    for (const handle of handles) close(handle);
    if (consoleHandle[0]) closeConsole(consoleHandle[0]);
  }
}

if (require.main === module) {
  const [command, ...args] = process.argv.slice(2);
  // No console content or provider errors cross the helper boundary.
  runConsole(command, args).then(
    result => { process.exitCode = result ? 0 : 1; },
    () => { process.exitCode = 1; }
  ).finally(() => { if (process.connected) process.disconnect?.(); });
}

module.exports = { startWindowsStatusLine };
