import type { ProcessIdentity } from './appNames.mts';
import { processStart } from '../../shared/system/windows.js';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// The executable behind a process and the name Task Manager shows for it, its
// FileDescription. Protected or exited processes have neither.
export function windowsApps() {
  const koffi = require('koffi');
  const kernel32 = koffi.load('kernel32.dll');
  const version = koffi.load('version.dll');
  const open = kernel32.func('void * __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)');
  const image = kernel32.func('int __stdcall QueryFullProcessImageNameW(void *process, uint32_t flags, void *name, _Inout_ uint32_t *size)');
  const times = kernel32.func('int __stdcall GetProcessTimes(void*, void*, void*, void*, void*)');
  const created = Buffer.alloc(8), exit = Buffer.alloc(8), kernel = Buffer.alloc(8), user = Buffer.alloc(8);
  const close = kernel32.func('int __stdcall CloseHandle(void *handle)');
  const infoSize = version.func('uint32_t __stdcall GetFileVersionInfoSizeW(const char16_t *file, void *handle)');
  const info = version.func('int __stdcall GetFileVersionInfoW(const char16_t *file, uint32_t handle, uint32_t size, void *data)');
  const query = version.func('int __stdcall VerQueryValueW(void *block, const char16_t *sub, _Out_ void **value, _Out_ uint32_t *size)');
  const names = new Map<string, string>();

  function executable({pid, start}: ProcessIdentity) {
    let handle;
    try {
      handle = open(0x1000, 0, pid); // PROCESS_QUERY_LIMITED_INFORMATION
      if (!handle) return;
      if (start !== undefined && (!times(handle, created, exit, kernel, user) || processStart(created.readBigInt64LE()) !== start)) return;
      const buffer = Buffer.alloc(32768 * 2);
      const size = [32768];
      if (!image(handle, 0, buffer, size)) return;
      return buffer.toString('utf16le', 0, size[0] * 2);
    } catch { return; }
    finally { if (handle) close(handle); }
  }
  function description(file: string) {
    const bytes = infoSize(file, null);
    if (!bytes || bytes > 1 << 20) return;
    const data = Buffer.alloc(bytes);
    if (!info(file, 0, bytes, data)) return;
    const value = [null], size = [0];
    const languages = ['040904b0', '040904e4', '04090000'];
    if (query(data, '\\VarFileInfo\\Translation', value, size) && size[0] >= 4) {
      // Each declared translation is a language and code page pair.
      const pairs = koffi.decode(value[0], koffi.array('uint16_t', 2 * Math.min(64, Math.floor(size[0] / 4)))) as number[];
      const declared = [];
      for (let i = 0; i < pairs.length; i += 2) declared.push(pairs[i].toString(16).padStart(4, '0') + pairs[i + 1].toString(16).padStart(4, '0'));
      languages.unshift(...declared);
    }
    for (const language of languages) {
      if (query(data, '\\StringFileInfo\\' + language + '\\FileDescription', value, size) && size[0] > 1) {
        const text = String(koffi.decode(value[0], 'char16_t', size[0])).replace(/\0.*$/s, '').trim();
        if (text) return text;
      }
    }
  }
  function name(file: string) {
    let known = names.get(file);
    if (known === undefined) {
      try { known = description(file); } catch { /* Unreadable version resources keep the file name. */ }
      known ||= path.win32.basename(file).replace(/\.exe$/i, '');
      if (names.size >= 256) names.delete(names.keys().next().value || '');
      names.set(file, known);
    }
    return known;
  }
  return { executable, name };
}
