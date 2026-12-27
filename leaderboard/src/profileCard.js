// @ts-check
import catalog from '../../src/shared/clientCatalog.js';
import { addDays } from './usage.js';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const month = date => MONTHS[Number(date.slice(5, 7)) - 1];

// The board is monthly. The activity count, tool shares and grid all cover
// the same 182 local dates, including today, regardless of the UTC date.
export function cardStats(detail) {
  const start = addDays(detail.today, 1 - 26 * 7);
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
  const standing = detail.periods.tokens.month;
  const year = detail.today.slice(0, 4);
  const firstYear = start.slice(0, 4);
  return {
    month: month(detail.today), year: firstYear === year ? year : firstYear + '–' + year.slice(2), standing,
    usage: standing ?? detail.mixes.month?.totals ?? { tokens: 0, cost: 0 },
    active: days.size, start, days, tools
  };
}

// Match the website's token intensity thresholds and original blue palette.
const shades = ['#e2e9f40b', '#5aaaff2e', '#78beff73', '#96d2ffcc', '#b4e6ff'];
const muted = '#a6b2c1';
const ink = '#f4f8fc';
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const text = (x, y, size, value, color = ink, weight = 500, anchor = 'start') =>
  `<text x="${x}" y="${y}" fill="${color}" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}">${escape(value)}</text>`;

function calendar({ days, start }) {
  const peak = Math.max(1, ...days.values());
  const cells = [];
  for (let i = 0; i < 182; i++) {
    const date = addDays(start, i);
    const x = 361 + Math.floor(i / 7) * 30;
    const ratio = (days.get(date) || 0) / peak;
    const level = ratio >= .75 ? 4 : ratio >= .5 ? 3 : ratio >= .25 ? 2 : ratio > 0 ? 1 : 0;
    if (date.endsWith('-01')) cells.push(text(x, 361, 21, month(date).slice(0, 3), muted));
    cells.push(`<rect x="${x}" y="${377 + i % 7 * 30}" width="25" height="25" rx="5" fill="${shades[level]}"/>`);
  }
  return cells.join('');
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

function identity({ login, name }, characters) {
  const handle = '@' + login;
  const letters = Array.from(name?.normalize('NFC').trim() || '');
  if (!letters.length || !letters.every(letter => characters.has(letter))) {
    return text(175, 100, Math.min(42, 640 / handle.length), handle, ink, 700);
  }
  const short = letters.length > 23 ? letters.slice(0, 22).join('') + '…' : letters.join('');
  return text(175, 81, Math.min(42, 640 / short.length), short, ink, 700)
    + text(175, 121, Math.min(26, 620 / handle.length), handle, muted);
}

export function cardSvg(detail, stats, { avatar, logo, icons, characters }) {
  const { standing, usage, active, tools } = stats;
  const rank = standing ? '#' + standing.rank.toLocaleString('en-US') : '—';
  const price = '$' + (usage.cost < 10000 ? usage.cost.toFixed(2) : compact.format(usage.cost));
  const metric = (x, label, value) => text(x, 187, 25, label, muted)
    + text(x, 264, Math.min(70, 390 / value.length), value, ink, 700);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" font-family="Inter">
    <defs>
      <linearGradient id="bg" x2="0%" y2="100%"><stop stop-color="#1b1e23"/><stop offset="1" stop-color="#101217"/></linearGradient>
      <clipPath id="circle"><circle cx="109" cy="86" r="45"/></clipPath>
    </defs>
    <rect width="1200" height="630" fill="url(#bg)"/>
    ${avatar ? image(64, 41, 90, avatar, 'clip-path="url(#circle)"') : '<circle cx="109" cy="86" r="45" fill="#243548"/>' + text(109, 100, 40, detail.login[0].toUpperCase(), ink, 700, 'middle')}
    ${identity(detail, characters)}
    ${image(873, 64, 44, logo)}${text(1136, 96, 28, 'Token Monitor', ink, 700, 'end')}
    <path d="M460 174v94M824 174v94M64 311h1072" stroke="#34383e"/>
    ${text(64, 187, 25, stats.month + ' rank', muted)}
    ${text(64, 264, Math.min(72, 288 / rank.length), rank, shades[4], 700)}
    ${standing ? text(76 + Math.min(209, rank.length * 48), 264, 28, 'of ' + compact.format(standing.people), muted) : ''}
    ${metric(508, 'Tokens', compact.format(usage.tokens))}${metric(872, 'Est. API cost', price)}
    ${text(64, 390, 50, active, ink, 700)}
    ${text(74 + String(active).length * 33, 390, 23, active === 1 ? 'active day' : 'active days', ink, 700)}
    ${text(64, 430, 21, 'Last 26 weeks · ' + stats.year, muted)}
    ${tools.map(({ id, name, percent }, i) => {
      const y = 513 + i * 48;
      const icon = Object.hasOwn(icons, id) ? image(64, y - 23, 28, icons[id]) : `<circle cx="78" cy="${y - 8}" r="7" fill="#86bcdf"/>`;
      return icon + text(103, y, Math.min(23, 175 / name.length), name) + text(311, y, 22, percent + '%', muted, 500, 'end');
    }).join('')}
    ${calendar(stats)}
  </svg>`;
}
