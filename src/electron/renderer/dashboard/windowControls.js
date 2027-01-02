// @ts-check
'use strict';

(function exposeWindowControls(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) Object.assign(root, { TokenMonitorWindowControls: api });
})(typeof window !== 'undefined' ? window : null, () => {
  // The Windows 11 caption icons: a 10 DIP box drawn with 1 DIP lines. Windows
  // hints them to whole pixels, and a scaled SVG would blur at 125-175%, so
  // every straight edge is placed in device pixels here.
  /** @param {number} scale */
  function icons(scale) {
    const box = Math.round(10 * scale);
    const line = Math.max(1, Math.round(scale));
    // The window behind shows past the front one by its line and a gap.
    const behind = Math.max(line + 1, Math.round(2 * scale));
    const middle = Math.round((box - line) / 2);
    const corner = Math.floor(1.5 * scale) + line / 2;
    const arc = 3 * scale;
    // Where the front window covers the rounded corner of the one behind it.
    const tip = behind + corner - Math.sqrt(corner ** 2 - (corner - line) ** 2);
    // Diagonals look lighter than straight lines of the same width.
    const cross = 1.2 * scale;
    const near = cross / 2;
    const far = box - near;
    /** @param {number} top @param {number} size */
    const square = (top, size) => `<rect x="${line / 2}" y="${top + line / 2}" width="${size - line}" height="${size - line}" rx="${corner - line / 2}" stroke-width="${line}"/>`;
    /** @param {string} name @param {string} shapes */
    const svg = (name, shapes) => `<svg class="window-icon-${name}" aria-hidden="true" width="${box / scale}" height="${box / scale}" viewBox="0 0 ${box} ${box}" fill="none" stroke="currentColor">${shapes}</svg>`;
    return {
      minimize: svg('minimize', `<path d="M0 ${middle + line / 2}H${box}" stroke-width="${line}"/>`),
      maximize: svg('maximize', square(0, box)),
      restore: svg('restore', square(behind, box - behind)
        + `<path fill="currentColor" stroke="none" d="M${tip} ${line}A${corner} ${corner} 0 0 1 ${behind + corner} 0H${box - arc}A${arc} ${arc} 0 0 1 ${box} ${arc}V${box - behind - corner}A${corner} ${corner} 0 0 1 ${box - line} ${box - tip}V${arc}A${arc - line} ${arc - line} 0 0 0 ${box - arc} ${line}Z"/>`),
      close: svg('close', `<path d="M${near} ${near}L${far} ${far}M${far} ${near}L${near} ${far}" stroke-width="${cross}" stroke-linecap="round"/>`)
    };
  }

  /**
   * Draws the icons, and again whenever the display scale or app zoom changes.
   * @param {{ minimize: HTMLElement, maximize: HTMLElement, close: HTMLElement }} buttons
   * @param {Window} view
   */
  function install(buttons, view) {
    function draw() {
      const scale = view.devicePixelRatio;
      const { minimize, maximize, restore, close } = icons(scale);
      buttons.minimize.innerHTML = minimize;
      buttons.maximize.innerHTML = maximize + restore;
      buttons.close.innerHTML = close;
      view.matchMedia(`(resolution: ${scale}dppx)`).addEventListener('change', draw, { once: true });
    }
    draw();
  }

  return { icons, install };
});
