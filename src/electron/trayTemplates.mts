import fs from 'node:fs';
import type { NativeImage } from 'electron';
import catalog from '../shared/clientCatalog.js';
import limits from '../shared/limits/providers.js';
import credentials from '../shared/credentialStore.js';
import trayIcons from './renderer/trayProviderIcons.js';

// Cache only standalone built-in marks. A generated frame can contain
// account information, and plugin artwork can change independently of the app.
const ids = new Set(['app', ...catalog.CLIENT_IDS, ...limits.LIMIT_PROVIDER_IDS, ...trayIcons.TRAY_ICON_VARIANT_IDS]);
type Mark = Pick<NativeImage, 'getSize' | 'toBitmap' | 'isTemplateImage'>;
type Bitmaps = Record<string, string>;

export function createTrayTemplates(file: string, version: string, size: number) {
  const bytes = size * size * 4;
  let lastSaved: Bitmaps = {};

  function read() {
    try {
      if (fs.statSync(file).size > ids.size * (bytes * 2 + 100)) return {};
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved?.version !== version || saved.size !== size) return {};
      const marks: Bitmaps = {};
      for (const id of ids) {
        const data = saved.marks?.[id];
        if (typeof data !== 'string') continue;
        const pixels = Buffer.from(data, 'base64');
        if (pixels.length === bytes && pixels.toString('base64') === data && pixels.some(value => value !== 0)) marks[id] = data;
      }
      lastSaved = marks;
      return marks;
    } catch {
      return {};
    }
  }

  function save(icons: Record<string, Mark>) {
    const marks: Bitmaps = {};
    for (const id of ids) {
      const icon = icons[id];
      if (!icon?.isTemplateImage()) continue;
      const { width, height } = icon.getSize();
      if (width !== size || height !== size) continue;
      const pixels = icon.toBitmap();
      if (pixels.length === bytes) marks[id] = pixels.toString('base64');
    }
    // The widget can deliver just the app mark before the first stats.
    if (!marks.app || Object.keys(marks).every(id => marks[id] === lastSaved[id])) return;
    try {
      credentials.writePrivateJsonAtomic(file, { version, size, marks });
      lastSaved = marks;
    } catch {
      // A read-only profile can still use the in-memory icons.
    }
  }

  return { read, save };
}
