// @ts-check
import catalog from '../../src/shared/clientCatalog.js';
import vendors from '../../src/shared/vendorPresentation.js';
import { addDays } from './dates.js';

export function iconFile(id) {
  return Object.hasOwn(vendors.ROW_ICON_MASKS, id) ? vendors.ROW_ICON_MASKS[id] : null;
}

const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

// Count the last 12 months through the user's
// local today, starting after the previous anniversary (Feb 28 for Feb 29).
export function cardStats(detail, { sort = 'tokens', period = 'all' } = {}) {
  const previous = Number(detail.today.slice(0, 4)) - 1;
  const anniversary = previous + (detail.today.endsWith('-02-29') ? '-02-28' : detail.today.slice(4));
  const start = addDays(anniversary, 1);
  const days = new Map();
  const totals = new Map();
  let total = 0;
  for (const [date, tokens, , , tools] of detail.days) {
    if (date < start || date > detail.today || !tokens) continue;
    days.set(date, tokens);
    total += tokens;
    for (const [id, count] of tools) totals.set(id, (totals.get(id) || 0) + count);
  }
  const tools = [...totals].filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1]).slice(0, 2)
    .map(([id, count]) => ({
      id, name: Object.hasOwn(catalog.CLIENT_LABELS, id) ? catalog.CLIENT_LABELS[id] : id, percent: Math.round(100 * count / total)
    }));
  // Keep rank, tokens and cost on the same published snapshot. The profile's
  // live totals can be newer and are used only before a rank is available.
  const standing = detail.periods[sort][period];
  const usage = standing ?? (period === 'all' ? detail.totals : null);
  const month = new Date(detail.today).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
  const label = { day: 'Today’s', yesterday: 'Yesterday’s', week: 'Weekly', month, all: 'All-time' }[period];
  const rankLabel = label + (sort === 'cost' ? ' cost rank' : ' rank');
  return { standing, usage, rankLabel, active: days.size, start, today: detail.today, days, tools };
}

// Match the website's token intensity thresholds and original blue palette.
const shades = ['#ffffff09', '#5aaaff2e', '#78beff73', '#96d2ffcc', '#b4e6ff'];
const muted = '#a6b2c1';
const ink = '#f4f8fc';
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const text = (x, y, size, value, color = ink, weight = 500, anchor = 'start') =>
  `<text x="${x}" y="${y}" fill="${color}" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}">${escape(value)}</text>`;

// Inter Medium advances for printable ASCII, in hundredths of an em. SVG text
// cannot be measured in the Worker, and a flat estimate leaves uneven gaps.
const advances = `
  27 30 49 64 65 99 65 31 37 37 52 67 30 46 30 37 65 42 62 63 66 60 63 57 63 63 30 32 67 67 67 53
  98 71 66 73 72 60 59 75 74 27 58 69 57 91 76 77 64 77 65 65 65 74 71 100 70 70 64 37 37 37 48 46
  34 57 62 58 62 59 38 62 60 25 25 56 25 89 60 60 62 62 39 54 34 60 57 83 56 58 56 44 35 44 67`.trim().split(/\s+/).map(Number);
export const textWidth = (value, size) =>
  Array.from(value).reduce((sum, letter) => sum + (advances[letter.charCodeAt(0) - 32] ?? 100), 0) * size / 100;

function calendar({ days, start, today }) {
  const peak = Math.max(1, ...days.values());
  const cells = [];
  const offset = new Date(start).getUTCDay();
  const count = (Date.parse(today) - Date.parse(start)) / 86_400_000 + 1;
  const columns = Math.ceil((offset + count) / 7);
  const step = (1072 - 16.4) / (columns - 1);
  for (let i = 0; i < count; i++) {
    const date = addDays(start, i);
    const x = 64 + Math.floor((offset + i) / 7) * step;
    const y = 407 + (offset + i) % 7 * step;
    const ratio = (days.get(date) || 0) / peak;
    const level = ratio >= .75 ? 4 : ratio >= .5 ? 3 : ratio >= .25 ? 2 : ratio > 0 ? 1 : 0;
    if (date.endsWith('-01')) {
      cells.push(text(Math.min(x, 1094), 577, 20, MONTHS[Number(date.slice(5, 7)) - 1], muted));
    }
    cells.push(`<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="16.4" height="16.4" rx="4" fill="${shades[level]}"/>`);
  }
  return cells.join('');
}

function metric(x, width, label, value, color = ink) {
  const size = Math.min(62, (width - 52) / (value.length * .71));
  return `<rect x="${x}" y="158" width="${width}" height="150" rx="20" fill="#20242b" stroke="#30353d"/>`
    + text(x + 26, 201, Math.min(25, (width - 52) / (label.length * .54)), label, '#b1bdcc')
    + text(x + 26, 277, size, value, color, 700);
}

const image = (x, y, size, uri, clip = '') =>
  `<image x="${x}" y="${y}" width="${size}" height="${size}" href="${uri}" ${clip}/>`;

// Use the bundled bold face's Unicode map, not a language guess. Inter
// ships a format 12 cmap (start, end, first glyph per 12-byte group).
export function fontCharacters(buffer) {
  const view = new DataView(buffer);
  const chars = new Set();
  for (let i = 0; i < view.getUint16(4); i++) {
    const record = 12 + i * 16;
    if (view.getUint32(record) !== 0x636d6170) continue; // cmap
    const table = view.getUint32(record + 8);
    for (let j = 0; j < view.getUint16(table + 2); j++) {
      const map = table + view.getUint32(table + 8 + j * 8);
      if (view.getUint16(map) !== 12) continue;
      for (let k = 0; k < view.getUint32(map + 12); k++) {
        const group = map + 16 + k * 12;
        const start = view.getUint32(group);
        const end = view.getUint32(group + 4);
        const first = view.getUint32(group + 8);
        for (let code = first ? start : start + 1; code <= end; code++) chars.add(String.fromCodePoint(code));
      }
      return chars;
    }
  }
  return chars;
}

function displayName(name, characters) {
  const letters = Array.from(name?.normalize('NFC').trim() || '');
  if (!letters.length || (characters && !letters.every(letter => characters.has(letter)))) return '';
  return letters.length > 23 ? letters.slice(0, 22).join('') + '…' : letters.join('');
}

export function cardSvg(detail, stats, { avatar, logo, icons, characters, font = 'Inter', fontCss = '' }) {
  const { standing, usage, active, tools } = stats;
  const name = displayName(detail.name, characters);
  const handle = '@' + detail.login;
  const brandCenter = name ? 66 : 86;
  const identity = name
    ? text(175, 81, Math.min(42, 640 / name.length), name, ink, 700)
      + text(175, 121, Math.min(26, 620 / handle.length), handle, muted)
    : text(175, 100, Math.min(42, 640 / handle.length), handle, ink, 700);
  const rank = standing ? '#' + standing.rank.toLocaleString('en-US') : '—';
  const price = usage ? '$' + (usage.cost < 10000
    ? usage.cost.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : compact.format(usage.cost)) : '—';
  // Keep each percentage beside its name, with a wider gap between tools. Names
  // shrink together only when the row beside the activity summary runs out.
  const iconSpace = 36;
  const percentGap = 10;
  const toolGap = 32;
  const percentWidths = tools.map(tool => textWidth(tool.percent + '%', 23));
  const fixed = percentWidths.reduce((sum, width) => sum + iconSpace + percentGap + width, toolGap * (tools.length - 1));
  const names = tools.reduce((sum, tool) => sum + textWidth(tool.name, 1), 0);
  const toolSize = Math.min(23, (1136 - 480 - fixed) / names);
  let toolX = 1136 - fixed - names * toolSize;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" font-family="${font}">
    <defs>${fontCss ? `<style>${fontCss}</style>` : ''}
      <linearGradient id="bg" x2="0%" y2="100%"><stop stop-color="#1b1e23"/><stop offset="1" stop-color="#101217"/></linearGradient>
      <clipPath id="circle"><circle cx="109" cy="86" r="45"/></clipPath>
    </defs>
    <rect width="1200" height="630" fill="url(#bg)"/>
    ${avatar ? image(64, 41, 90, avatar, 'clip-path="url(#circle)"') : '<circle cx="109" cy="86" r="45" fill="#243548"/>' + text(109, 100, 40, detail.login[0].toUpperCase(), ink, 700, 'middle')}
    ${identity}
    ${logo ? image(873, brandCenter - 22, 44, logo) : ''}${text(1136, brandCenter + 10, 28, 'Token Monitor', ink, 700, 'end')}
    ${metric(64, 262, stats.rankLabel, rank, shades[4])}
    ${metric(344, 386, 'Tokens', usage ? compact.format(usage.tokens) : '—')}
    ${metric(748, 388, 'Spent', price)}
    ${text(64, 372, 26, active + (active === 1 ? ' active day' : ' active days'), ink, 700)}
    ${text(276, 372, 23, '·  Last 12 months', muted)}
    ${tools.map(({ id, name, percent }, i) => {
      const x = toolX;
      const percentX = x + iconSpace + textWidth(name, toolSize) + percentGap;
      toolX = percentX + percentWidths[i] + toolGap;
      // Use the silhouette, like the App's row masks, even for multicolour artwork.
      const icon = Object.hasOwn(icons, id)
        ? `<mask id="tool${i}" mask-type="alpha">${image(x, 349, 27, icons[id])}</mask>`
          + `<rect x="${x}" y="349" width="27" height="27" fill="#fff" mask="url(#tool${i})"/>`
        : `<circle cx="${x + 13}" cy="362" r="7" fill="#86bcdf"/>`;
      return icon + text(x + iconSpace, 371, toolSize, name)
        + text(percentX, 371, 23, percent + '%', muted);
    }).join('')}
    ${calendar(stats)}
  </svg>`;
}
