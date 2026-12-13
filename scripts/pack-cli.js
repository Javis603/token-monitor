'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const app = require('../package.json');
const pin = require('./vendor/tokscale.json');

// Stage an independent CLI manifest. Never inherit desktop lifecycle scripts,
// Electron dependencies, a checkout .env or scanner binaries from this host.
function stageCli(dir) {
  const runtime = ['@clack/prompts', 'chokidar', 'chokidar-macos', 'dotenv', 'ink', 'koffi', 'react', 'semver', 'undici'];
  const dependencies = Object.fromEntries(runtime.map(name => {
    const version = app.dependencies[name] || app.devDependencies[name];
    if (!version) throw new Error('Missing CLI dependency: ' + name);
    return [name, version];
  }));
  dependencies.tokscale = pin.baseVersion;
  const manifest = {
    name: 'token-monitor-cli',
    version: app.version,
    description: 'Token Monitor Agent, terminal dashboard and standalone sync Hub.',
    license: app.license, author: app.author, repository: app.repository, engines: app.engines,
    bin: { tm: 'src/agent/cli.js', 'token-monitor-cli': 'src/agent/cli.js' },
    dependencies
  };
  for (const file of ['LICENSE', 'scripts/vendor/tokscale.json', 'scripts/ensure-vendored-tokscale.js', 'scripts/vendoredTokscale.js']) {
    fs.cpSync(path.join(root, file), path.join(dir, file));
  }
  for (const folder of ['src/agent', 'src/hub', 'src/shared']) {
    fs.cpSync(path.join(root, folder), path.join(dir, folder), {
      recursive: true,
      filter: file => {
        const stat = fs.lstatSync(file);
        return !path.basename(file).startsWith('.') && (stat.isDirectory() || (stat.isFile() && (path.basename(file) === 'LICENSE' || /\.(m?js|json)$/.test(file))));
      }
    });
  }
  fs.copyFileSync(path.join(root, 'docs/cli-npm.md'), path.join(dir, 'README.md'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.chmodSync(path.join(dir, manifest.bin.tm), 0o755);
}

function packCli() {
  const output = path.join(root, 'dist', 'cli');
  fs.mkdirSync(output, { recursive: true });
  const stage = fs.mkdtempSync(path.join(output, 'stage-'));
  try {
    stageCli(stage);
    const args = ['pack', '--ignore-scripts', '--json', '--pack-destination', output];
    const result = execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd: stage, encoding: 'utf8' });
    const [pack] = JSON.parse(result);
    console.log(path.join(output, pack.filename));
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

if (require.main === module) packCli();
module.exports = { stageCli };
