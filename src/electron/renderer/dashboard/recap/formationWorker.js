// @ts-check
'use strict';

// Both sides keep the field for the visit. Only a layout's own buffers
// transfer, so another beat can still use the same seeds.
(function startFormationWorker(/** @type {any} */ scope) {
  scope.importScripts('model.js', 'formations.js');
  /** @type {any} */
  let field;
  /** @type {any} */
  let snap;
  scope.onmessage = (/** @type {MessageEvent} */ { data }) => {
    if (data.snap) {
      snap = data.snap;
      field = data.field || scope.TokenMonitorRecapFormations.dealParticles(snap);
      return;
    }
    const { id, beat, options, ticket } = data;
    if (data.preview) {
      if (!scope.TokenMonitorRecapStage) scope.importScripts('engine.js', 'stage.js', 'card.js');
      const sheet = new OffscreenCanvas(1, 1);
      const maker = scope.TokenMonitorRecapEngine.createGpuEngine(sheet);
      if (!maker) return;
      try {
        const { art, shape, frame } = scope.TokenMonitorRecapCard.prepareArt(field, snap, options);
        scope.TokenMonitorRecapStage.drawStill(maker, field, shape, frame);
        // Keep the same intermediate 2D surface as the full-size export.
        const copy = new OffscreenCanvas(frame.width, frame.height);
        const ctx = copy.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(sheet, 0, 0);
        const picture = copy.transferToImageBitmap();
        scope.postMessage({ ticket, layout: { art, picture } }, [picture]);
      } finally {
        maker.dispose();
      }
      return;
    }
    const make = scope.TokenMonitorRecapFormations.beatsOf(id, snap)[beat];
    const layout = make.layout(field, { ...options, snap });
    const buffers = [layout.pos.buffer, layout.col.buffer, layout.delay.buffer];
    if (layout.lines) buffers.push(layout.lines.buffer);
    if (id === 'open') buffers.push(layout.origin.buffer, layout.originCol.buffer);
    scope.postMessage({ ticket, layout, field: id === 'open' ? field : undefined }, buffers);
  };
})(self);
