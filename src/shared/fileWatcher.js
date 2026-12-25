// @ts-check
'use strict';

// chokidar 6 watches directories, whose macOS events defer open SQLite WAL
// writes until the writer closes. chokidar 4 watches files, but also opens one
// watch per directory and exceeds the FSEvents limit on large trees. Native
// events on macOS therefore use macFileWatcher.js, and polling keeps chokidar 4.
// Windows recursive notifications include open writes. Keep Chokidar 6
// for Linux and for explicit or fallback polling on Windows.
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
  return require('chokidar').watch(paths, options);
}

module.exports = { watch };
