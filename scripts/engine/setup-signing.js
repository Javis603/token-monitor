// @ts-check
'use strict';

// One-time maintainer command. Never invoked by CI, npm or a build.
const { generateKeyPairSync } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { PUBLIC_KEY_PATH } = require('./verify-release');

function setup() {
  const repo = 'Javis603/token-monitor';
  const name = 'TM_ENGINE_MANIFEST_SIGNING_KEY';
  if (fs.existsSync(PUBLIC_KEY_PATH)) throw new Error('Engine public key already exists');
  const existing = execFileSync('gh', ['secret', 'list', '--repo', repo, '--json', 'name'], { encoding: 'utf8' });
  if (JSON.parse(existing).some(/** @param {{name: string}} item */ item => item.name === name)) {
    throw new Error('Refusing to rotate an existing engine signing key');
  }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  fs.writeFileSync(PUBLIC_KEY_PATH, publicKey.export({ type: 'spki', format: 'pem' }), { flag: 'wx' });
  execFileSync('gh', ['secret', 'set', name, '--repo', repo], {
    input: privateKey.export({ type: 'pkcs8', format: 'pem' }), stdio: ['pipe', 'inherit', 'inherit']
  });
  console.log('Commit the public key at ' + PUBLIC_KEY_PATH);
}

if (require.main === module) setup();
