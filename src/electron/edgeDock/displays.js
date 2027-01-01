// @ts-check
'use strict';

/**
 * The connected displays as Settings lists them, numbered from left to right so
 * two monitors of the same model can still be told apart.
 * @param {Pick<Electron.Screen, 'getAllDisplays' | 'getPrimaryDisplay'>} screen
 */
function edgeDockDisplayChoices(screen) {
  const primaryId = screen.getPrimaryDisplay().id;
  return [...screen.getAllDisplays()]
    .sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y)
    .map(({ id, label }) => ({ id: String(id), label: label || '', primary: id === primaryId }));
}

module.exports = { edgeDockDisplayChoices };
