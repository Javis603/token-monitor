'use strict';

const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join } = require('node:path');
const { gunzipSync } = require('node:zlib');
const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap');
const { serializeToYaml } = require('builder-util');
const { parseUpdateInfo } = require('electron-updater/out/providers/Provider');
const { artifactNameFromReference } = require('./verify-updater-artifact-names');

async function readMacMetadata(metadataPath) {
  const metadata = parseUpdateInfo(await readFile(metadataPath, 'utf8'), basename(metadataPath), metadataPath);
  if (!Array.isArray(metadata?.files) || metadata.files.length === 0) {
    throw new Error(`${metadataPath} has no Mac updater file entries`);
  }
  return metadata;
}

async function refreshMacDmgMetadata(metadataPath, dmgPath) {
  const dmgName = basename(dmgPath);
  if (!dmgName.endsWith('.dmg')) throw new Error(`Expected a DMG, got ${dmgName}`);
  const metadata = await readMacMetadata(metadataPath);
  const entries = metadata.files.filter(({ url }) => artifactNameFromReference(url) === dmgName);
  if (entries.length !== 1) throw new Error(`Expected exactly one updater entry for ${dmgName}`);

  // Stapling changes the DMG after electron-builder hashes it. Use the same
  // builder to generate the external blockmap and metadata from the final bytes.
  const { size, sha512 } = await buildBlockMap(dmgPath, 'gzip', `${dmgPath}.blockmap`);
  Object.assign(entries[0], { size, sha512 });
  await writeFile(metadataPath, serializeToYaml(metadata, false, true));
}

async function verifyMacUpdateArtifacts(metadataPath) {
  const metadata = await readMacMetadata(metadataPath);
  const legacyZip = metadata.files.find(({ url }) => url === metadata.path && url.endsWith('.zip'));
  if (!legacyZip || metadata.sha512 !== legacyZip.sha512) {
    throw new Error('Mac updater path and SHA-512 must match a ZIP entry');
  }

  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'token-monitor-mac-update-'));
  try {
    const expectedBlockmap = join(temporaryDirectory, 'expected.blockmap');
    for (const entry of metadata.files) {
      const name = artifactNameFromReference(entry.url);
      const artifact = join(dirname(metadataPath), name);
      const { size, sha512 } = await buildBlockMap(artifact, 'gzip', expectedBlockmap);
      if (entry.size !== size || entry.sha512 !== sha512) {
        throw new Error(`Mac updater size or SHA-512 does not match ${name}`);
      }
      // Compare the map contents so runner compression differences are immaterial.
      const expected = gunzipSync(await readFile(expectedBlockmap));
      const actual = gunzipSync(await readFile(`${artifact}.blockmap`));
      if (!actual.equals(expected)) throw new Error(`Mac updater blockmap does not match ${name}`);
    }
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function main([command, metadataPath, dmgPath]) {
  if (command === 'refresh' && metadataPath && dmgPath) {
    await refreshMacDmgMetadata(metadataPath, dmgPath);
  } else if (command === 'verify' && metadataPath && !dmgPath) {
    await verifyMacUpdateArtifacts(metadataPath);
    console.log(`Verified Mac updater files and blockmaps in ${metadataPath}`);
  } else {
    throw new Error('Usage: node scripts/mac-update-artifacts.js refresh <latest-mac.yml> <dmg> or verify <latest-mac.yml>');
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { refreshMacDmgMetadata, verifyMacUpdateArtifacts };
