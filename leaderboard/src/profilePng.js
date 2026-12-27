// @ts-check
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import wasm from '@resvg/resvg-wasm/index_bg.wasm';
import medium from '@expo-google-fonts/inter/500Medium/Inter_500Medium.ttf';
import bold from '@expo-google-fonts/inter/700Bold/Inter_700Bold.ttf';
import logoBytes from '../../site/assets/icon-192.png';
import claude from '../../site/assets/icons/claude.svg';
import codex from '../../site/assets/icons/codex.svg';
import copilot from '../../site/assets/icons/copilot.svg';
import cursor from '../../site/assets/icons/cursor.svg';
import gemini from '../../site/assets/icons/gemini.svg';
import opencode from '../../site/assets/icons/opencode.svg';
import openclaw from '../../site/assets/icons/openclaw.svg';
import { cardStats, cardSvg, fontCharacters } from './profileCard.js';

// This module is loaded only for image requests. Share initialization across
// concurrent misses in the same isolate, never retain a person's image.
let ready;
const fontBuffers = [new Uint8Array(medium), new Uint8Array(bold)];
const characters = fontCharacters(bold);
const logo = 'data:image/png;base64,' + new Uint8Array(logoBytes).toBase64();
const icons = Object.fromEntries(Object.entries({ claude, codex, copilot, cursor, gemini, opencode, openclaw })
  .map(([id, svg]) => [id, 'data:image/svg+xml;base64,' + new TextEncoder().encode(svg.replaceAll(/#000000|currentColor/g, '#ffffff')).toBase64()]));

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
  const svg = cardSvg(detail, cardStats(detail), { avatar, logo, icons, characters });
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
