'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const filename = path.resolve(__dirname, '../../src/electron/tray.js');
const compiled = new Module(filename, module);
compiled.filename = filename;
compiled.paths = module.paths;

const normalRequire = compiled.require.bind(compiled);
const electronStub = {
  screen: {
    getPrimaryDisplay() {
      throw new Error('Electron screen is unavailable under node:test');
    }
  }
};
compiled.require = (request) => request === 'electron' ? electronStub : normalRequire(request);
compiled._compile(fs.readFileSync(filename, 'utf8'), filename);

module.exports = compiled.exports;
