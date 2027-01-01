'use strict';

const { EventEmitter } = require('node:events');

// Return one report per requested window, or a single report for watch scans.
function scanOutput(args, report = { entries: [] }) {
  const names = args.flatMap((arg, index) => args[index - 1] === '--window' ? [arg.split(':')[0]] : []);
  return JSON.stringify(names.length
    ? { schemaVersion: 1, windows: Object.fromEntries(names.map(name => [name, report])) }
    : report);
}

function recordingScanSpawn(calls, report) {
  return (_bin, args) => {
    calls.push(args);
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true
    });
    setImmediate(() => {
      child.stdout.emit('data', scanOutput(args, report));
      child.emit('close', 0);
    });
    return child;
  };
}

module.exports = { scanOutput, recordingScanSpawn };
