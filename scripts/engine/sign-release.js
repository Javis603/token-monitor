// @ts-check
'use strict';

const { createPrivateKey, sign } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { engineHash } = require('./identity');
const { MANIFEST, SIGNATURE, createManifest, verifyRelease } = require('./verify-release');

const dir = process.argv[2];
const secret = process.env.TM_ENGINE_MANIFEST_SIGNING_KEY;
if (!secret) throw new Error('Missing TM_ENGINE_MANIFEST_SIGNING_KEY');
const key = createPrivateKey(secret);
if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 signing key');
const hash = engineHash();
const manifest = createManifest(dir, hash);
fs.writeFileSync(path.join(dir, MANIFEST), manifest, { flag: 'wx' });
fs.writeFileSync(path.join(dir, SIGNATURE), sign(null, manifest, key), { flag: 'wx' });
verifyRelease(dir, hash);
