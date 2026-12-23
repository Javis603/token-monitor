// @ts-check
'use strict';

// chokidar 6 watches directories, whose macOS events defer open SQLite WAL
// writes until the writer closes. chokidar 4 watches files, but also opens one
// watch per directory and exceeds the FSEvents limit on large trees. Native
// events on macOS therefore use macFileWatcher.js, and polling keeps chokidar 4.
module.exports = process.platform === 'darwin'
  ? {
      /** @param {string | string[]} paths @param {Record<string, any>} [options] */
      watch: (paths, options) => options?.usePolling
        ? require('chokidar-macos').watch(paths, options)
        : require('./macFileWatcher').watch(paths, options)
    }
  : require('chokidar').default;
