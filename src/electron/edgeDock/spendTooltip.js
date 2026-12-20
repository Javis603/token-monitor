'use strict';

const path = require('node:path');
const { rectContains } = require('./geometry');
const { themeCssVarEntries } = require('../renderer/themePresets');

const SCREEN_MARGIN = 8;
const GAP = 4;

function createSpendTooltip({ platform, rendererDir, installNonActivatingInput, keepStationaryAcrossSpaces, logger }) {
  let win = null;
  let sharedView = null;
  let ready = false;
  let request = null;
  let sequence = 0;

  function close() {
    const tooltip = win;
    win = null;
    sharedView = null;
    request = null;
    ready = false;
    // Release the popup document and compositor resources between hovers.
    if (tooltip && !tooltip.isDestroyed()) tooltip.destroy();
  }

  function send() {
    if (!ready || !request) return;
    const { id, zoom, maxWidth, maxHeight, entries, themeColors, font } = request;
    const contents = sharedView.webContents;
    contents.setZoomFactor(zoom);
    const payload = {
      id, entries, font, theme: themeCssVarEntries(themeColors),
      maxWidth: maxWidth / zoom, maxHeight: maxHeight / zoom
    };
    const tooltip = win;
    // The sandboxed local page renders the serialized values as text.
    contents.executeJavaScript(`window.renderTooltip(${JSON.stringify(payload)})`).then(size =>
      painted(contents, { ...size, id })
    ).catch(error => {
      if (win !== tooltip || request?.id !== id) return;
      close();
      logger(`[edge-dock] spend tooltip rendering failed: ${error.message}`);
    });
  }

  function open(parent, workArea, payload, point, themeColors) {
    const { anchor, entries, keyboard, font, prefersBelow, update } = payload;
    if (![anchor?.x, anchor?.y, anchor?.width, anchor?.height].every(Number.isFinite)
      || anchor.width <= 0 || anchor.height <= 0 || !Array.isArray(entries) || !entries.length) return;
    const zoom = parent.webContents.getZoomFactor();
    const origin = parent.getContentBounds();
    const trigger = {
      x: origin.x + anchor.x * zoom, y: origin.y + anchor.y * zoom,
      width: anchor.width * zoom, height: anchor.height * zoom
    };
    if (update) {
      if (request?.parent === parent && ['x', 'y', 'width', 'height'].every(key => trigger[key] === request.trigger[key])) {
        request = { ...request, id: ++sequence, entries, themeColors };
        send();
      }
      return;
    }
    if (!rectContains(origin, { x: trigger.x + trigger.width / 2, y: trigger.y + trigger.height / 2 })) return;
    if (!keyboard && !rectContains(trigger, point)) return;
    const maxWidth = workArea.width - SCREEN_MARGIN * 2;
    const roomBelow = workArea.y + workArea.height - SCREEN_MARGIN - (trigger.y + trigger.height) - GAP;
    const roomAbove = trigger.y - workArea.y - SCREEN_MARGIN - GAP;
    const maxHeight = Math.floor(Math.max(roomBelow, roomAbove));
    if (maxHeight <= 0 || maxWidth <= 0) return;
    request = { id: ++sequence, parent, origin, trigger, keyboard, zoom, workArea, roomBelow, roomAbove, maxWidth, maxHeight, entries, font, themeColors, prefersBelow };

    if (!win) {
      const options = {
        parent, show: false, frame: false, focusable: false, transparent: true,
        resizable: false, movable: false, fullscreenable: false, skipTaskbar: true, hasShadow: false,
      };
      const { BaseWindow, WebContentsView } = require('electron');
      const tooltip = new BaseWindow({
        ...options, backgroundColor: '#00000000',
        ...(platform === 'darwin' ? { type: 'panel', roundedCorners: false } : { type: 'toolbar', thickFrame: false })
      });
      const contents = parent.webContents.clone();
      contents.setZoomMode('isolated');
      sharedView = new WebContentsView({ webContents: contents });
      sharedView.setBackgroundColor('#00000000');
      const { width, height } = tooltip.getContentBounds();
      sharedView.setBounds({ x: 0, y: 0, width, height });
      tooltip.contentView.addChildView(sharedView);
      // BaseWindow does not own the lifetime of its attached WebContents.
      tooltip.on('closed', () => { if (!contents.isDestroyed()) contents.close(); });
      win = tooltip;
      installNonActivatingInput(tooltip);
      if (platform === 'darwin') {
        tooltip.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
        keepStationaryAcrossSpaces(tooltip);
        tooltip.setHiddenInMissionControl?.(true);
      }
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('will-navigate', event => event.preventDefault());
      contents.on('render-process-gone', () => {
        if (win === tooltip) close();
      });
      tooltip.on('closed', () => {
        if (win !== tooltip) return;
        win = request = null;
        sharedView = null;
        ready = false;
      });
      contents.loadFile(path.join(rendererDir, 'edgeDock', 'spendTooltip.html')).then(() => {
        if (win !== tooltip) return;
        tooltip.setBackgroundColor('#00000000');
        ready = true;
        send();
      }).catch(error => {
        if (win !== tooltip) return;
        close();
        logger(`[edge-dock] spend tooltip failed to load: ${error.message}`);
      });
    } else {
      send();
    }
  }

  async function painted(sender, payload) {
    if (!request || sharedView?.webContents !== sender || payload?.id !== request.id) return;
    const { width, height } = payload;
    if (![width, height].every(value => Number.isFinite(value) && value > 0)) return;
    const { zoom, maxWidth, maxHeight, trigger, workArea, roomBelow, roomAbove, prefersBelow } = request;
    const w = Math.min(maxWidth, Math.ceil(width * zoom));
    const h = Math.min(maxHeight, Math.ceil(height * zoom));
    const right = workArea.x + workArea.width - SCREEN_MARGIN;
    const center = trigger.x + trigger.width / 2;
    const x = Math.round(Math.max(workArea.x + SCREEN_MARGIN, Math.min(right - w, center + 20 * zoom - w)));
    // Honor the card's ordinary tooltip placement when the display has room.
    const below = h <= roomBelow && (prefersBelow || h > roomAbove);
    const y = below ? Math.ceil(trigger.y + trigger.height + GAP) : Math.floor(trigger.y - h - GAP);
    request.bounds = { x, y, width: w, height: h };
    const tooltip = win;
    tooltip.setContentBounds(request.bounds);
    const position = { below, arrow: (center - x) / zoom };
    sharedView.setBounds({ x: 0, y: 0, width: w, height: h });
    await sender.executeJavaScript(`window.positionTooltip(${JSON.stringify(position)})`);
    if (win !== tooltip || request?.id !== payload.id) return;
    tooltip.showInactive();
    tooltip.setAlwaysOnTop(true, platform === 'win32' ? 'pop-up-menu' : 'floating');
  }

  function track(point) {
    if (!request) return false;
    const { parent, origin, trigger, bounds, keyboard } = request;
    const current = parent.getContentBounds();
    if (current.x !== origin.x || current.y !== origin.y || current.width !== origin.width || current.height !== origin.height
      || parent.webContents.getZoomFactor() !== request.zoom) {
      close();
      return false;
    }
    // Keep the tooltip and card alive across the small gap at the arrow.
    const bridge = bounds && {
      x: trigger.x - GAP, width: trigger.width + GAP * 2,
      y: Math.min(trigger.y, bounds.y + bounds.height),
      height: Math.max(trigger.y + trigger.height, bounds.y) - Math.min(trigger.y, bounds.y + bounds.height)
    };
    if (rectContains(bounds, point) || rectContains(bridge, point)) return true;
    if (!keyboard && !rectContains(trigger, point)) close();
    return false;
  }

  return { open, close, track, owns: candidate => candidate !== null && candidate === win };
}

module.exports = { createSpendTooltip };
