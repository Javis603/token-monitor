'use strict';
const { normalizeAppearance } = require('../../shared/plugins/appearance');

function prepareSkinSettings(current, skin) {
  return {
    authorSkin: { ref: skin.ref, appearance: normalizeAppearance(skin.appearance || {}) },
    patch: {
      ...(Object.keys(skin.colors || {}).length ? { macGlassFollowSystem: false, themeSolid: false } : {}),
      themeColors: { ...current.themeColors, ...skin.colors },
      vendorColors: { ...current.vendorColors, ...skin.vendorColors }
    }
  };
}
module.exports = { prepareSkinSettings };
