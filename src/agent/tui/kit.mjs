import { createContext, createElement as h, useContext } from 'react';
import { Box, Text } from 'ink';

export const mint = '#b7ead4';
export const danger = '#f47788';
export const warning = '#f1d973';
export const neutral = '#929eac';
// Ink's colour detection does not honor NO_COLOR like Node's styleText.
export const noColor = Boolean(process.env.NO_COLOR) && process.env.FORCE_COLOR === undefined;
export const richColor = !noColor && (process.stdout.hasColors?.(256) ?? Number(process.env.FORCE_COLOR) >= 2);
export const secondary = richColor ? { color: '#acbacb' } : { dimColor: true };
// Rules and empty bar tracks recede behind the data.
export const faint = richColor ? { color: '#4b5d73' } : { dimColor: true };

export function text(value, props = {}) {
  return h(Text, {
    wrap: 'truncate-end', ...props,
    color: noColor ? undefined : props.color, backgroundColor: noColor ? undefined : props.backgroundColor
  }, value);
}

export const muted = value => text(value, secondary);
export const heading = value => text(value, { bold: true });
// SF Mono draws this single-cell glyph with slightly rounded corners.
export const swatch = color => text('■ ', { color });
export const row = (...children) => h(Box, { justifyContent: 'space-between', height: 1 }, ...children);
export const group = (...children) => h(Box, null, ...children);
export const fixed = (...children) => h(Box, { flexShrink: 0 }, ...children);
export const gap = () => h(Box, { height: 1 });
// A label that gives way to the figures beside it.
export const label = (value, props = {}) =>
  h(Box, { flexGrow: 1, flexShrink: 1, paddingRight: 1 }, text(value, { wrap: 'truncate-middle', ...props }));

export function percent(tokens, total) {
  const rounded = Math.round(tokens / total * 100);
  return rounded ? rounded + '%' : '<1%';
}

export const Appearance = createContext({ framed: true, outline: false });

// Both styles reserve two rows and four columns. The frame switch should
// never move the data or change how many rows fit on screen.
export function Panel({ title, hint, width, children, primary = false }) {
  const { framed } = useContext(Appearance);
  const name = text(title, { bold: true, color: primary ? mint : '#c3d1e1' });
  return h(Box, { flexDirection: 'column', width },
    h(Box, { height: 1 },
      fixed(text(framed ? '╭─ ' : '  ', faint)),
      h(Box, { flexShrink: 1 }, name),
      h(Box, { flexGrow: 1, flexBasis: 0, marginLeft: 1, overflow: 'hidden' },
        framed && h(Text, faint, '─'.repeat(width))),
      hint && fixed(muted(' ' + hint + ' ')),
      fixed(text(framed ? '─╮' : '  ', faint))),
    h(Box, {
      flexDirection: 'column', flexGrow: 1, borderStyle: framed ? 'round' : undefined, borderTop: false,
      borderColor: faint.color, paddingX: framed ? 1 : 2, paddingBottom: framed ? 0 : 1
    }, children));
}

export function pair(width, left, right) {
  const half = Math.floor((width - 1) / 2);
  return h(Box, { gap: 1 }, left(half), right(width - 1 - half));
}

export function meter(fraction, width, color) {
  const filled = fraction > 0 ? Math.max(1, Math.min(width, Math.round(fraction * width))) : 0;
  return fixed(text('━'.repeat(filled), { color }), text((richColor ? '━' : '─').repeat(width - filled), faint));
}

export function strip(items, width, total) {
  // Keep boundaries visible when adjacent segments would use the same ink.
  const spacing = richColor && items.every((item, i) => !i || item.color !== items[i - 1].color) ? 0 : 1;
  const cells = width - spacing * (items.length - 1);
  let consumed = 0;
  let end = 0;
  const segments = items.map(({ tokens, color }, index) => {
    consumed += tokens;
    const next = Math.max(end + 1, Math.min(cells - (items.length - index - 1), Math.round(cells * consumed / total)));
    // Half blocks meet edge to edge. Repeating the legend swatch leaves
    // a notch at every cell boundary in SF Mono.
    const bar = text('▄'.repeat(next - end), { color, key: index });
    end = next;
    return bar;
  });
  return h(Box, { height: 1, gap: spacing }, ...segments);
}

// Braille has two columns of four dots per cell, numbered downwards
// except for the fourth row. Plot at dot resolution, then style each cell.
const dots = [[1, 2, 4, 64], [8, 16, 32, 128]];
const shades = ['#9fead4', '#7cdece', '#65c8cf', '#5bb0cc', '#5198c4', '#4b80b2', '#466c99', '#405c82'];

export function columns(values, height, width, outline) {
  const peak = Math.max(1, ...values);
  const levels = values.map(value => value / peak * height * 4);
  const last = levels.length - 1;
  // Monotone cubic slopes keep the curve inside each pair of samples.
  // A turning point has zero slope, so peaks never overshoot real totals.
  const slopes = levels.map((value, i) => {
    if (!i) return levels[1] - value;
    if (i === last) return value - levels[i - 1];
    const left = value - levels[i - 1];
    const right = levels[i + 1] - value;
    return left * right <= 0 ? 0 : 2 * left * right / (left + right);
  });
  const grid = Array.from({ length: height }, () => new Uint8Array(width));
  let previous;
  for (let x = 0; x < width * 2; x++) {
    const position = x * last / (width * 2 - 1);
    const i = Math.min(last - 1, Math.floor(position));
    const t = position - i;
    const value = levels[i] + (levels[i + 1] - levels[i]) * t * t * (3 - 2 * t)
      + t * (1 - t) * ((1 - t) * slopes[i] - t * slopes[i + 1]);
    const top = height * 4 - Math.min(height * 4, Math.ceil(value));
    const col = x >> 1;
    const start = outline ? Math.min(top, previous ?? top) : top;
    const bottom = outline ? Math.min(height * 4, Math.max(top, previous ?? top) + 2) : height * 4;
    for (let y = start; y < bottom; y++) grid[y >> 2][col] |= dots[x % 2][y % 4];
    previous = top;
  }
  return grid.map((cells, y) => {
    const fill = shades[Math.round(y * (shades.length - 1) / Math.max(1, height - 1))];
    // Colour by height. Highlighting the top cell of each column would
    // light all eight dots at once, leaving bright stripes in the valleys.
    const line = Array.from(cells, cell => cell ? String.fromCharCode(0x2800 + cell) : ' ').join('');
    return h(Box, { key: y, height: 1 },
      text(line.slice(0, -1), { color: outline ? '#8bd6d7' : fill, dimColor: !richColor && !outline }),
      text(line.slice(-1), { color: mint }));
  });
}

// lazygit-style key hints: the key in terminal ink, its action receding.
export function keys(...pairs) {
  return pairs.filter(Boolean).flatMap(([key, action], index) =>
    [text((index ? '   ' : '') + key + ' ', { key: 'k' + index }), h(Text, { key: 'a' + index, ...secondary }, action)]);
}

// The selected view in a tab bar. Without colour it falls back to inverse.
export function tab(value, active) {
  if (!active) return muted(' ' + value + ' ');
  return text(' ' + value + ' ', noColor ? { inverse: true } : { backgroundColor: '#204441', color: '#aff2d7', bold: true });
}
