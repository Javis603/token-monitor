// @ts-check
'use strict';

// chokidar 6 watches directories, whose macOS events defer open SQLite WAL
// writes until the writer closes, and whose native reconciler re-lists whole
// directories when transient SQLite sidecars vanish before stat. chokidar 4
// watches files, but also opens one watch per directory and exceeds the macOS
// FSEvents limit on large trees. Native events therefore use platform watchers
// (macFileWatcher.js, winFileWatcher.js, linuxFileWatcher.js), while explicit
// or fallback polling keeps chokidar 4 on macOS and chokidar 6 elsewhere.
/** @param {string | string[]} paths @param {Record<string, any>} [options] */
function watch(paths, options) {
  if (process.platform === 'darwin') {
    return options?.usePolling
      ? require('chokidar-macos').watch(paths, options)
      : require('./macFileWatcher').watch(paths, options);
  }
  if (process.platform === 'win32' && !options?.usePolling) {
    return require('./winFileWatcher').watch(paths, options);
  }
  if (process.platform === 'linux' && !options?.usePolling) {
    return require('./linuxFileWatcher').watch(paths, options);
  }
  return require('chokidar').watch(paths, options);
}

module.exports = { watch };
