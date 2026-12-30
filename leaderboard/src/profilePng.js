// @ts-check
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import wasm from '@resvg/resvg-wasm/index_bg.wasm';
import medium from '@expo-google-fonts/inter/500Medium/Inter_500Medium.ttf';
import bold from '@expo-google-fonts/inter/700Bold/Inter_700Bold.ttf';
import logoBytes from '../../site/assets/icon-192.png';
import * as marks from './profileIcons.js';
import { cardStats, cardSvg, fontCharacters, iconFile } from './profileCard.js';

// This module is loaded only for image requests. Share initialization across
// concurrent misses in the same isolate, never retain a person's image.
let ready;
const fontBuffers = [new Uint8Array(medium), new Uint8Array(bold)];
const characters = fontCharacters(bold);
const logo = 'data:image/png;base64,' + new Uint8Array(logoBytes).toBase64();

// Only encode the tools shown on this card.
function cardIcons(tools) {
  const icons = {};
  for (const { id } of tools) {
    const file = iconFile(id);
    if (!file || !Object.hasOwn(marks, file)) continue;
    icons[id] = 'data:image/svg+xml;base64,' + new TextEncoder().encode(marks[file]).toBase64();
  }
  return icons;
}

async function avatarFor(id) {
  const response = await fetch(`https://avatars.githubusercontent.com/u/${id}?s=180&v=4`, {
    redirect: 'manual', signal: AbortSignal.timeout(2000)
  });
  const type = response.headers.get('content-type')?.split(';')[0];
  if (response.status !== 200 || !['image/png', 'image/jpeg'].includes(type)) return null;
  return 'data:' + type + ';base64,' + (await response.bytes()).toBase64();
}

export async function profilePng(detail) {
  const [avatar] = await Promise.all([avatarFor(detail.id).catch(() => null), ready ??= initWasm(wasm)]);
  const stats = cardStats(detail);
  const icons = cardIcons(stats.tools);
  const svg = cardSvg(detail, stats, { avatar, logo, icons, characters });
  const renderer = new Resvg(svg, { font: { fontBuffers, defaultFontFamily: 'Inter' } });
  let frame;
  try {
    frame = renderer.render();
    return frame.asPng();
  } finally {
    frame?.free();
    renderer.free();
  }
}
