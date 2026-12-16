import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export type Adapter = { id: string; name: string; integrated?: boolean; memory?: number; shared?: number };

type Query = (type: number, size: number, init?: (data: Buffer) => void) => Buffer | undefined;
let d3dkmt: { koffi: any; enumerate: (args: Buffer) => number; query: (args: Buffer) => number; close: (args: Buffer) => number } | undefined;

// Visit each adapter D3DKMT reports with its LUID string, matching the PDH
// instances the sampler reads. Handles are closed before returning.
function eachWindowsAdapter(visit: (id: string, info: Query) => void) {
  if (!d3dkmt) {
    const koffi = require('koffi');
    const gdi = koffi.load('gdi32.dll');
    d3dkmt = { koffi,
      enumerate: gdi.func('int __stdcall D3DKMTEnumAdapters2(void *args)'),
      query: gdi.func('int __stdcall D3DKMTQueryAdapterInfo(void *args)'),
      close: gdi.func('int __stdcall D3DKMTCloseAdapter(void *args)') };
  }
  const {koffi, enumerate, query, close} = d3dkmt;
  const args = Buffer.alloc(16);
  if (enumerate(args) !== 0) return;
  const count = Math.min(args.readUInt32LE(0), 64);
  const list = Buffer.alloc(20 * count);
  args.writeUInt32LE(count, 0);
  args.writeBigUInt64LE(BigInt(koffi.address(list)), 8);
  if (enumerate(args) !== 0) return;
  for (let i = 0; i < args.readUInt32LE(0); i++) {
    const handle = list.readUInt32LE(i * 20);
    const low = list.readUInt32LE(i * 20 + 4), high = list.readUInt32LE(i * 20 + 8);
    // D3DKMT_QUERYADAPTERINFO: handle, type, data pointer, data size.
    const info: Query = (type, size, init) => {
      const data = Buffer.alloc(size), request = Buffer.alloc(24);
      init?.(data);
      request.writeUInt32LE(handle, 0);
      request.writeInt32LE(type, 4);
      request.writeBigUInt64LE(BigInt(koffi.address(data)), 8);
      request.writeUInt32LE(size, 16);
      return query(request) === 0 ? data : undefined;
    };
    try {
      visit('0x' + high.toString(16).padStart(8, '0') + '_0x' + low.toString(16).padStart(8, '0'), info);
    } finally {
      const request = Buffer.alloc(4);
      request.writeUInt32LE(handle, 0);
      close(request);
    }
  }
}

// Every physical GPU, keyed like the sampler's per-adapter readings. Electron's
// own GPU info names only the adapter Chromium renders with, which on hybrid
// laptops is the integrated one.
export function windowsAdapters(): Adapter[] {
  const adapters: Adapter[] = [];
  eachWindowsAdapter((id, info) => {
    const flags = info(15, 4)?.readUInt32LE(0) ?? 0; // KMTQAITYPE_ADAPTERTYPE
    if (flags & 4) return; // SoftwareDevice: the Basic Render Driver.
    const registry = info(8, 2080); // KMTQAITYPE_ADAPTERREGISTRYINFO
    const name = registry?.toString('utf16le', 0, 520).replace(/\0.*$/s, '').trim();
    if (!name) return;
    const segments = info(3, 24); // KMTQAITYPE_GETSEGMENTSIZE
    adapters.push({
      id, name, integrated: flags & 32 ? true : flags & 16 ? false : undefined,
      memory: segments ? Number(segments.readBigUInt64LE(0)) : undefined,
      shared: segments ? Number(segments.readBigUInt64LE(16)) : undefined
    });
  });
  return adapters;
}

export type AdapterSensors = { id: string; asleep?: boolean; temp?: number; mhz?: number; fan?: number };

// Temperature, clock and fan from the kernel's performance data, as Task Manager
// and System Informer read them. These queries do not wake a sleeping discrete
// GPU, but its temperature then holds the last reading; a 3D engine with no
// clock range marks it asleep instead.
export function windowsAdapterSensors(): AdapterSensors[] {
  const sensors: AdapterSensors[] = [];
  eachWindowsAdapter((id, info) => {
    const caps = info(63, 40); // KMTQAITYPE_ADAPTERPERFDATA_CAPS
    if (!caps || !(caps.readUInt32LE(28) || caps.readUInt32LE(24))) return; // No temperature or fan sensors.
    const node = info(61, 56); // KMTQAITYPE_NODEPERFDATA, node 0 (3D engine) on physical adapter 0
    const perf = info(62, 64); // KMTQAITYPE_ADAPTERPERFDATA
    if (!node || !perf) return;
    if (!node.readBigUInt64LE(16)) return void sensors.push({ id, asleep: true });
    const temp = perf.readUInt32LE(56) / 10, fan = perf.readUInt32LE(48), mhz = Number(node.readBigUInt64LE(8)) / 1e6;
    sensors.push({ id, temp: temp > 0 ? temp : undefined, mhz: mhz > 0 ? mhz : undefined, fan: fan > 0 ? fan : undefined });
  });
  return sensors;
}

// Vendor and device names from the system PCI ID database (hwdata/pciutils),
// shortened like a product name: "AD107 [GeForce RTX 4060]" from "NVIDIA
// Corporation" becomes "NVIDIA GeForce RTX 4060".
export function pciName(vendor: string, device: string, database: string) {
  // A bracket holds the marketing name; vendor brackets list aliases ("AMD/ATI").
  const short = (name: string) => name.match(/\[([^\]]+)\]/)?.[1].split('/')[0]
    ?? name.replace(/,?\s+(Inc\.|Corporation|Corp\.|Co\., Ltd\.|Ltd\.|Limited)$/i, '');
  let vendorName: string | undefined;
  for (const line of database.split('\n')) {
    if (!vendorName) {
      if (line.startsWith(vendor + '  ')) vendorName = short(line.slice(6).trim());
      continue;
    }
    if (!line || line.startsWith('#')) continue; // Comments may sit between devices.
    if (!line.startsWith('\t')) break;
    if (line.startsWith('\t' + device + '  ')) {
      const model = line.slice(7).trim().match(/\[([^\]]+)\]/)?.[1] ?? line.slice(7).trim();
      return { vendor: vendorName, name: model.startsWith(vendorName) ? model : vendorName + ' ' + model };
    }
  }
  return { vendor: vendorName };
}

export async function linuxAdapters(): Promise<Adapter[]> {
  let database = '';
  for (const file of ['/usr/share/hwdata/pci.ids', '/usr/share/misc/pci.ids']) {
    try { database = await fs.promises.readFile(file, 'utf8'); break; } catch { /* Try the next location. */ }
  }
  const adapters: Adapter[] = [];
  const cards = fs.existsSync('/sys/class/drm') ? fs.readdirSync('/sys/class/drm').filter(card => /^card\d+$/.test(card)) : [];
  const text = (file: string) => { try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; } };
  for (const card of cards) {
    const device = '/sys/class/drm/' + card + '/device';
    const vendor = text(device + '/vendor').replace(/^0x/, ''), model = text(device + '/device').replace(/^0x/, '');
    if (!vendor || !model) continue;
    let id = card;
    try { id = path.basename(fs.realpathSync(device)); } catch { /* Keep the card name. */ }
    // Unlisted devices (virtual adapters, for example) keep the vendor and driver.
    let driver = '';
    try { driver = path.basename(fs.realpathSync(device + '/driver')); } catch { /* No bound driver. */ }
    const known = pciName(vendor, model, database);
    adapters.push({ id, name: known.name ?? ((known.vendor ?? vendor + ':' + model) + (driver ? ' (' + driver + ')' : '')),
      memory: Number(text(device + '/mem_info_vram_total')) || undefined });
  }
  return adapters;
}
