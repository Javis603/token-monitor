import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export type Adapter = { id: string; name: string; integrated?: boolean; memory?: number; shared?: number };

// Every physical GPU, keyed like the sampler's per-adapter readings. Electron's
// own GPU info names only the adapter Chromium renders with, which on hybrid
// laptops is the integrated one.
export function windowsAdapters(): Adapter[] {
  const koffi = require('koffi');
  const gdi = koffi.load('gdi32.dll');
  const enumerate = gdi.func('int __stdcall D3DKMTEnumAdapters2(void *args)');
  const query = gdi.func('int __stdcall D3DKMTQueryAdapterInfo(void *args)');
  const close = gdi.func('int __stdcall D3DKMTCloseAdapter(void *args)');
  const args = Buffer.alloc(16);
  if (enumerate(args) !== 0) return [];
  const count = Math.min(args.readUInt32LE(0), 64);
  const list = Buffer.alloc(20 * count);
  args.writeUInt32LE(count, 0);
  args.writeBigUInt64LE(BigInt(koffi.address(list)), 8);
  if (enumerate(args) !== 0) return [];
  const adapters: Adapter[] = [];
  for (let i = 0; i < args.readUInt32LE(0); i++) {
    const handle = list.readUInt32LE(i * 20);
    // D3DKMT_QUERYADAPTERINFO: handle, type, data pointer, data size.
    const info = (type: number, size: number) => {
      const data = Buffer.alloc(size), request = Buffer.alloc(24);
      request.writeUInt32LE(handle, 0);
      request.writeInt32LE(type, 4);
      request.writeBigUInt64LE(BigInt(koffi.address(data)), 8);
      request.writeUInt32LE(size, 16);
      return query(request) === 0 ? data : undefined;
    };
    try {
      const flags = info(15, 4)?.readUInt32LE(0) ?? 0; // KMTQAITYPE_ADAPTERTYPE
      if (flags & 4) continue; // SoftwareDevice: the Basic Render Driver.
      const registry = info(8, 2080); // KMTQAITYPE_ADAPTERREGISTRYINFO
      const name = registry?.toString('utf16le', 0, 520).replace(/\0.*$/s, '').trim();
      if (!name) continue;
      const segments = info(3, 24); // KMTQAITYPE_GETSEGMENTSIZE
      const low = list.readUInt32LE(i * 20 + 4), high = list.readUInt32LE(i * 20 + 8);
      adapters.push({
        id: '0x' + high.toString(16).padStart(8, '0') + '_0x' + low.toString(16).padStart(8, '0'),
        name, integrated: flags & 32 ? true : flags & 16 ? false : undefined,
        memory: segments ? Number(segments.readBigUInt64LE(0)) : undefined,
        shared: segments ? Number(segments.readBigUInt64LE(16)) : undefined
      });
    } finally {
      const request = Buffer.alloc(4);
      request.writeUInt32LE(handle, 0);
      close(request);
    }
  }
  return adapters;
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
