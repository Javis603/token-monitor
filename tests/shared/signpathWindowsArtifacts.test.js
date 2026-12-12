'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');

const {
  windowsApplicationProductVersion,
  expectedWindowsApplication,
  expectedWindowsArtifacts,
  windowsAppUpdateConfig,
  writeWindowsAppUpdateConfig,
  prepareUnsignedWindowsApplication,
  prepareUnsignedWindowsArtifacts,
  patchLatestYamlForSignedFile,
  applySignedWindowsApplication,
  applySignedWindowsArtifacts
} = require('../../scripts/signpath-windows-artifacts');

const VERSION = '0.30.0';
const APPLICATION = 'Token Monitor.exe';
const INSTALLER = `Token-Monitor-Setup-${VERSION}.exe`;
const PORTABLE = `Token-Monitor-${VERSION}.exe`;
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const SAMPLE_YAML = [
  `version: ${VERSION}`,
  'files:',
  `  - url: ${INSTALLER}`,
  '    sha512: unsigned-hash==',
  '    size: 111111',
  '    blockMapSize: 2222',
  `path: ${INSTALLER}`,
  'sha512: unsigned-hash==',
  "releaseDate: '2026-07-18T00:00:00.000Z'",
  'releaseNotes: |',
  '  <!-- app-update-notes:en:start -->',
  '  ### Fixed',
  '  - Signed updater notes survive metadata processing.',
  '  <!-- app-update-notes:en:end -->',
  ''
].join('\n');

function openingTagAttributes(xml, tagName) {
  const tags = [];
  const tagPattern = new RegExp(`<${tagName}\\b([^>]*)>`, 'g');
  for (const tagMatch of xml.matchAll(tagPattern)) {
    const attributes = {};
    for (const attributeMatch of tagMatch[1].matchAll(/([\w-]+)="([^"]*)"/g)) {
      attributes[attributeMatch[1]] = attributeMatch[2];
    }
    tags.push(attributes);
  }
  return tags;
}

test('SignPath configurations restrict every signed PE to the release product metadata', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  const artifactXml = fs.readFileSync(
    path.join(PROJECT_ROOT, '.github', 'signpath', 'artifact-configuration.xml'),
    'utf8'
  );
  const installerXml = fs.readFileSync(
    path.join(PROJECT_ROOT, '.github', 'signpath', 'installer-only-artifact-configuration.xml'),
    'utf8'
  );
  const applicationXml = fs.readFileSync(
    path.join(PROJECT_ROOT, '.github', 'signpath', 'application-artifact-configuration.xml'),
    'utf8'
  );

  assert.deepEqual(openingTagAttributes(artifactXml, 'parameter'), [
    { name: 'version', required: 'true' }
  ]);
  assert.deepEqual(openingTagAttributes(artifactXml, 'pe-file'), [
    {
      path: 'installer/Token-Monitor-Setup-${version}.exe',
      'product-name': pkg.productName,
      'product-version': '${version}'
    },
    {
      path: 'portable/Token-Monitor-${version}.exe',
      'product-name': pkg.productName,
      'product-version': '${version}'
    }
  ]);
  assert.deepEqual(openingTagAttributes(installerXml, 'parameter'), [
    { name: 'version', required: 'true' }
  ]);
  assert.deepEqual(openingTagAttributes(installerXml, 'pe-file'),
    openingTagAttributes(artifactXml, 'pe-file').slice(0, 1));
  assert.deepEqual(openingTagAttributes(applicationXml, 'parameter'), [
    { name: 'version', required: 'true' }
  ]);
  assert.deepEqual(openingTagAttributes(applicationXml, 'pe-file'), [
    {
      path: `application/${pkg.productName}.exe`,
      'product-name': pkg.productName,
      'product-version': '${version}'
    }
  ]);
  assert.equal(pkg.build.win.verifyUpdateCodeSignature, true);
  assert.equal(pkg.build.win.signtoolOptions.publisherName, 'SignPath Foundation');
});

test('release workflow signs the application before packaging and publishes only the Windows installer', () => {
  const workflow = fs.readFileSync(
    path.join(PROJECT_ROOT, '.github', 'workflows', 'release.yml'),
    'utf8'
  );
  const unpacked = workflow.indexOf('npm run dist:win:dir');
  const compressBridgeApplication = workflow.indexOf('name: Compress the Windows bridge application signing artifact');
  const uploadApplication = workflow.indexOf('name: Upload unsigned Windows application');
  const signApplication = workflow.indexOf('artifact-configuration-slug: application');
  const extractBridgeApplication = workflow.indexOf('name: Extract the signed Windows bridge application');
  const applyApplication = workflow.indexOf('name: Apply signed Windows application');
  const prepackaged = workflow.indexOf('name: Package Windows application');
  const signArtifacts = workflow.indexOf('name: Code-sign Windows artifacts (SignPath)');
  const rebuildBlockmap = workflow.indexOf('node scripts/signpath-windows-artifacts.js apply-artifacts');

  assert.ok(unpacked >= 0);
  for (const step of [
    'Prepare Windows application for signing',
    'Upload unsigned Windows application',
    'Wait for unsigned Windows application to be listed',
    'Code-sign Windows application (SignPath)',
    'Apply signed Windows application',
    'Verify Windows application Authenticode signature'
  ]) {
    assert.ok(workflow.includes(`- name: ${step}\n        if: matrix.target == 'win' && steps.windows-update-policy.outputs.sign_application == 'true'`), step);
  }
  assert.ok(workflow.includes("- name: Code-sign Windows artifacts (SignPath)\n        if: matrix.target == 'win' && steps.windows-update-policy.outputs.authenticode == 'true'"));
  assert.match(
    workflow,
    /artifact-configuration-slug: application[\s\S]*?version: \$\{\{ toJSON\(steps\.prepare-unsigned-win-app\.outputs\.product_version\) \}\}/
  );
  assert.match(
    workflow,
    /artifact-configuration-slug: installer-only[\s\S]*?version: \$\{\{ toJSON\(steps\.prepare-unsigned-win\.outputs\.version\) \}\}/
  );
  assert.match(workflow, /run: npm run dist:win:prepackaged:installer\n/);
  assert.doesNotMatch(workflow, /dist:win:prepackaged(?!:installer)|outputs\.portable/);
  assert.match(workflow, /dist\/Token-Monitor-Setup-\*\.exe\n/);
  assert.match(workflow, /release-artifacts\/Token-Monitor-Setup-\*\.exe\n/);
  assert.match(workflow, /path: \$\{\{ runner\.temp \}\}\/signpath-artifact-input\s/);
  assert.match(workflow, /archive: \$\{\{ steps\.windows-update-policy\.outputs\.is_bridge != 'true' \}\}/);
  assert.match(workflow, /skip-decompress: \$\{\{ steps\.windows-update-policy\.outputs\.is_bridge == 'true' \}\}/);
  assert.ok(unpacked < compressBridgeApplication);
  assert.ok(compressBridgeApplication < uploadApplication);
  assert.ok(uploadApplication < signApplication);
  assert.ok(signApplication < extractBridgeApplication);
  assert.ok(extractBridgeApplication < applyApplication);
  assert.ok(applyApplication < prepackaged);
  assert.ok(prepackaged < signArtifacts);
  assert.ok(signArtifacts < rebuildBlockmap);
});

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-signpath-'));
  const distDir = path.join(root, 'dist');
  const inputDir = path.join(root, 'input');
  const signedDir = path.join(root, 'signed');
  const appDir = path.join(distDir, 'win-unpacked');
  const packageJsonPath = path.join(root, 'package.json');
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(
    packageJsonPath,
    JSON.stringify({
      name: 'token-monitor',
      version: VERSION,
      productName: 'Token Monitor',
      build: {
        win: {
          verifyUpdateCodeSignature: true,
          signtoolOptions: { publisherName: 'SignPath Foundation' }
        },
        nsis: { artifactName: 'Token-Monitor-Setup-${version}.${ext}' },
        portable: { artifactName: 'Token-Monitor-${version}.${ext}' },
        publish: [{ provider: 'github', owner: 'Javis603', repo: 'token-monitor' }]
      }
    })
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, distDir, inputDir, signedDir, appDir, packageJsonPath };
}

function writeUnsignedApplication(fixture) {
  fs.writeFileSync(path.join(fixture.appDir, APPLICATION), 'unsigned-application');
}

function writeSignedApplication(fixture) {
  fs.mkdirSync(path.join(fixture.signedDir, 'application'), { recursive: true });
  fs.writeFileSync(
    path.join(fixture.signedDir, 'application', APPLICATION),
    'signed-application-bytes'
  );
}

function writeUnsignedArtifacts(fixture) {
  fs.writeFileSync(path.join(fixture.distDir, INSTALLER), 'unsigned-installer');
  fs.writeFileSync(path.join(fixture.distDir, PORTABLE), 'unsigned-portable');
  fs.writeFileSync(path.join(fixture.distDir, `${INSTALLER}.blockmap`), 'stale-blockmap');
  fs.writeFileSync(path.join(fixture.distDir, 'latest.yml'), SAMPLE_YAML);
}

function writeSignedArtifacts(fixture) {
  fs.mkdirSync(path.join(fixture.signedDir, 'installer'), { recursive: true });
  fs.mkdirSync(path.join(fixture.signedDir, 'portable'), { recursive: true });
  fs.writeFileSync(path.join(fixture.signedDir, 'installer', INSTALLER), 'signed-installer-bytes');
  fs.writeFileSync(path.join(fixture.signedDir, 'portable', PORTABLE), 'signed-portable-bytes');
}

test('expectedWindowsArtifacts resolves the public installer and portable names from package.json', (t) => {
  const fixture = makeFixture(t);
  assert.deepEqual(expectedWindowsArtifacts(fixture.packageJsonPath), {
    version: VERSION,
    installer: INSTALLER,
    portable: PORTABLE
  });
});

test('expectedWindowsApplication resolves the branded executable from package.json', (t) => {
  const fixture = makeFixture(t);
  assert.deepEqual(expectedWindowsApplication(fixture.packageJsonPath, {}), {
    version: VERSION,
    productVersion: `${VERSION}.0`,
    productName: 'Token Monitor',
    application: APPLICATION
  });
});

test('windows application ProductVersion mirrors electron-builder four-part metadata', () => {
  const pkg = { version: VERSION, build: {} };
  assert.equal(windowsApplicationProductVersion(pkg, {}), `${VERSION}.0`);
  assert.equal(windowsApplicationProductVersion(pkg, { BUILD_NUMBER: '42' }), `${VERSION}.42`);
  assert.equal(
    windowsApplicationProductVersion({ ...pkg, build: { buildNumber: '7' } }, { BUILD_NUMBER: '42' }),
    `${VERSION}.7`
  );
  assert.equal(
    windowsApplicationProductVersion({ ...pkg, shortVersionWindows: '3.2.1.9' }, {}),
    '3.2.1.9'
  );
});

test('writes the updater config skipped by electron-builder prepackaged mode', (t) => {
  const fixture = makeFixture(t);
  writeUnsignedApplication(fixture);
  const expected = [
    'owner: "Javis603"',
    'repo: "token-monitor"',
    'provider: "github"',
    'updaterCacheDirName: "token-monitor-updater"',
    'publisherName:',
    '  - "SignPath Foundation"',
    ''
  ].join('\n');

  assert.equal(windowsAppUpdateConfig(fixture.packageJsonPath), expected);
  const result = writeWindowsAppUpdateConfig(fixture);
  assert.equal(fs.readFileSync(result.updateConfigPath, 'utf8'), expected);
});

test('refuses to write an updater config without publisher verification', (t) => {
  const fixture = makeFixture(t);
  const pkg = JSON.parse(fs.readFileSync(fixture.packageJsonPath, 'utf8'));
  pkg.build.win.verifyUpdateCodeSignature = false;
  fs.writeFileSync(fixture.packageJsonPath, JSON.stringify(pkg));

  assert.throws(
    () => windowsAppUpdateConfig(fixture.packageJsonPath),
    /must explicitly verify the expected code-signing publisher/
  );
});

test('refuses updater publish configurations with multiple providers', (t) => {
  const fixture = makeFixture(t);
  const pkg = JSON.parse(fs.readFileSync(fixture.packageJsonPath, 'utf8'));
  pkg.build.publish.push({ provider: 'generic', url: 'https://example.test/updates' });
  fs.writeFileSync(fixture.packageJsonPath, JSON.stringify(pkg));

  assert.throws(
    () => windowsAppUpdateConfig(fixture.packageJsonPath),
    /require exactly one publish provider/
  );
});

test('refuses updater publish fields the prepackaged writer does not preserve', (t) => {
  const fixture = makeFixture(t);
  const pkg = JSON.parse(fs.readFileSync(fixture.packageJsonPath, 'utf8'));
  pkg.build.publish[0].channel = 'beta';
  fs.writeFileSync(fixture.packageJsonPath, JSON.stringify(pkg));

  assert.throws(
    () => windowsAppUpdateConfig(fixture.packageJsonPath),
    /support exactly the GitHub publish fields owner, provider, repo/
  );
});

test('refuses a platform publish override the prepackaged writer would ignore', (t) => {
  const fixture = makeFixture(t);
  const pkg = JSON.parse(fs.readFileSync(fixture.packageJsonPath, 'utf8'));
  pkg.build.win.publish = [{ provider: 'generic', url: 'https://example.test/updates' }];
  fs.writeFileSync(fixture.packageJsonPath, JSON.stringify(pkg));

  assert.throws(
    () => windowsAppUpdateConfig(fixture.packageJsonPath),
    /do not support a build\.win\.publish override/
  );
});

test('refuses prerelease versions whose update channel electron-builder would derive', (t) => {
  const fixture = makeFixture(t);
  const pkg = JSON.parse(fs.readFileSync(fixture.packageJsonPath, 'utf8'));
  pkg.version = '0.31.0-beta.1';
  fs.writeFileSync(fixture.packageJsonPath, JSON.stringify(pkg));

  assert.throws(
    () => windowsAppUpdateConfig(fixture.packageJsonPath),
    /do not support prerelease update channels/
  );
});

test('expectedWindowsArtifacts rejects unsafe output names and output-parameter versions', (t) => {
  const fixture = makeFixture(t);
  const pkg = JSON.parse(fs.readFileSync(fixture.packageJsonPath, 'utf8'));
  pkg.version = '0.30.0\nportable=malicious.exe';
  fs.writeFileSync(fixture.packageJsonPath, JSON.stringify(pkg));
  assert.throws(() => expectedWindowsArtifacts(fixture.packageJsonPath), /Unsupported package version/);

  pkg.version = VERSION;
  pkg.build.portable.artifactName = '..\\Token-Monitor-${version}.${ext}';
  fs.writeFileSync(fixture.packageJsonPath, JSON.stringify(pkg));
  assert.throws(() => expectedWindowsArtifacts(fixture.packageJsonPath), /Unsupported Windows artifactName/);
});

test('expectedWindowsApplication rejects an unsafe product name', (t) => {
  const fixture = makeFixture(t);
  const pkg = JSON.parse(fs.readFileSync(fixture.packageJsonPath, 'utf8'));
  pkg.productName = '..\\Token Monitor';
  fs.writeFileSync(fixture.packageJsonPath, JSON.stringify(pkg));
  assert.throws(() => expectedWindowsApplication(fixture.packageJsonPath), /Unsupported productName/);
});

test('prepareUnsignedWindowsApplication creates an exact application signing input', (t) => {
  const fixture = makeFixture(t);
  writeUnsignedApplication(fixture);
  fs.mkdirSync(fixture.inputDir);
  fs.writeFileSync(path.join(fixture.inputDir, 'stale.exe'), 'stale');

  const result = prepareUnsignedWindowsApplication(fixture);

  assert.equal(result.relativePath, `application/${APPLICATION}`);
  assert.deepEqual(fs.readdirSync(fixture.inputDir), ['application']);
  assert.equal(
    fs.readFileSync(path.join(fixture.inputDir, 'application', APPLICATION), 'utf8'),
    'unsigned-application'
  );
});

test('prepareUnsignedWindowsApplication fails when the branded executable is absent', (t) => {
  const fixture = makeFixture(t);
  assert.throws(
    () => prepareUnsignedWindowsApplication(fixture),
    /Expected unpacked application executable is missing/
  );
});

test('applySignedWindowsApplication replaces only the branded executable', (t) => {
  const fixture = makeFixture(t);
  writeUnsignedApplication(fixture);
  writeSignedApplication(fixture);

  applySignedWindowsApplication(fixture);

  assert.equal(
    fs.readFileSync(path.join(fixture.appDir, APPLICATION), 'utf8'),
    'signed-application-bytes'
  );
});

test('applySignedWindowsApplication rejects missing or extra signed executables', (t) => {
  const fixture = makeFixture(t);
  writeUnsignedApplication(fixture);
  writeSignedApplication(fixture);
  fs.writeFileSync(path.join(fixture.signedDir, 'unexpected.exe'), 'unexpected');

  assert.throws(() => applySignedWindowsApplication(fixture), /must contain exactly/);
  assert.equal(
    fs.readFileSync(path.join(fixture.appDir, APPLICATION), 'utf8'),
    'unsigned-application'
  );
});

test('prepareUnsignedWindowsArtifacts creates a strict two-directory signing input', (t) => {
  const fixture = makeFixture(t);
  writeUnsignedArtifacts(fixture);
  fs.mkdirSync(fixture.inputDir);
  fs.writeFileSync(path.join(fixture.inputDir, 'stale.exe'), 'stale');

  const result = prepareUnsignedWindowsArtifacts(fixture);

  assert.equal(result.relativePaths.installer, `installer/${INSTALLER}`);
  assert.equal(result.relativePaths.portable, `portable/${PORTABLE}`);
  assert.deepEqual(fs.readdirSync(fixture.inputDir).sort(), ['installer', 'portable']);
  assert.equal(
    fs.readFileSync(path.join(fixture.inputDir, 'installer', INSTALLER), 'utf8'),
    'unsigned-installer'
  );
  assert.equal(
    fs.readFileSync(path.join(fixture.inputDir, 'portable', PORTABLE), 'utf8'),
    'unsigned-portable'
  );
});

test('prepareUnsignedWindowsArtifacts fails when an expected build is absent', (t) => {
  const fixture = makeFixture(t);
  fs.writeFileSync(path.join(fixture.distDir, INSTALLER), 'unsigned-installer');

  assert.throws(() => prepareUnsignedWindowsArtifacts(fixture), /Top-level Windows artifacts must be exactly/);
});

test('prepareUnsignedWindowsArtifacts rejects an extra top-level executable that final upload would publish', (t) => {
  const fixture = makeFixture(t);
  writeUnsignedArtifacts(fixture);
  fs.writeFileSync(path.join(fixture.distDir, 'unexpected-helper.exe'), 'unsigned-extra');

  assert.throws(() => prepareUnsignedWindowsArtifacts(fixture), /unexpected-helper\.exe/);
});

test('patchLatestYamlForSignedFile updates sha512/size and removes stale blockMapSize', () => {
  const { text, matched, complete } = patchLatestYamlForSignedFile(SAMPLE_YAML, {
    fileName: INSTALLER,
    sha512: 'signed-hash==',
    size: 222222
  });

  assert.equal(matched, true);
  assert.equal(complete, true);
  assert.match(text, new RegExp(`- url: ${INSTALLER.replaceAll('.', '\\.')}`));
  assert.match(text, /sha512: signed-hash==/);
  assert.match(text, /size: 222222/);
  assert.doesNotMatch(text, /blockMapSize/);
  assert.equal((text.match(/signed-hash==/g) || []).length, 2);
});

test('patchLatestYamlForSignedFile leaves unrelated updater metadata unchanged', () => {
  const { text, matched, complete } = patchLatestYamlForSignedFile(SAMPLE_YAML, {
    fileName: PORTABLE,
    sha512: 'signed-hash==',
    size: 222222
  });
  assert.equal(matched, false);
  assert.equal(complete, false);
  assert.equal(text, SAMPLE_YAML);
});

test('patchLatestYamlForSignedFile reports an incomplete matching entry instead of silently shipping it', () => {
  const malformed = SAMPLE_YAML.replace('    size: 111111\n', '');
  const { matched, complete } = patchLatestYamlForSignedFile(malformed, {
    fileName: INSTALLER,
    sha512: 'signed-hash==',
    size: 222222
  });
  assert.equal(matched, true);
  assert.equal(complete, false);
});

test('applySignedWindowsArtifacts replaces both exes and repairs installer update metadata', async (t) => {
  const fixture = makeFixture(t);
  writeUnsignedArtifacts(fixture);
  writeSignedArtifacts(fixture);

  const result = await applySignedWindowsArtifacts(fixture);

  assert.equal(fs.readFileSync(path.join(fixture.distDir, INSTALLER), 'utf8'), 'signed-installer-bytes');
  assert.equal(fs.readFileSync(path.join(fixture.distDir, PORTABLE), 'utf8'), 'signed-portable-bytes');
  assert.equal(result.size, Buffer.byteLength('signed-installer-bytes'));
  assert.deepEqual(result.patchedYmlFiles, ['latest.yml']);

  const blockmap = JSON.parse(
    zlib.gunzipSync(fs.readFileSync(path.join(fixture.distDir, `${INSTALLER}.blockmap`))).toString()
  );
  assert.equal(blockmap.version, '2');
  assert.equal(blockmap.files[0].name, 'file');

  const patchedYaml = fs.readFileSync(path.join(fixture.distDir, 'latest.yml'), 'utf8');
  assert.match(patchedYaml, new RegExp(`sha512: ${result.sha512.replace(/[+/=]/g, '\\$&')}`));
  assert.match(patchedYaml, /Signed updater notes survive metadata processing/);
  assert.doesNotMatch(patchedYaml, /blockMapSize/);
  assert.doesNotMatch(patchedYaml, new RegExp(PORTABLE.replaceAll('.', '\\.')));
});

test('installer-only signing excludes portable builds and repairs the same updater metadata', async (t) => {
  const fixture = { ...makeFixture(t), installerOnly: true };
  writeUnsignedArtifacts(fixture);
  writeSignedArtifacts(fixture);

  assert.throws(() => prepareUnsignedWindowsArtifacts(fixture), new RegExp(PORTABLE));
  fs.rmSync(path.join(fixture.distDir, PORTABLE));
  const staged = prepareUnsignedWindowsArtifacts(fixture);
  assert.deepEqual(staged.relativePaths, { installer: `installer/${INSTALLER}` });
  assert.deepEqual(fs.readdirSync(fixture.inputDir), ['installer']);

  await assert.rejects(() => applySignedWindowsArtifacts(fixture), /must contain exactly/);
  fs.rmSync(path.join(fixture.signedDir, 'portable', PORTABLE));
  const applied = await applySignedWindowsArtifacts(fixture);
  assert.deepEqual(applied.patchedYmlFiles, ['latest.yml']);
  assert.equal(fs.readFileSync(path.join(fixture.distDir, INSTALLER), 'utf8'), 'signed-installer-bytes');
  assert.ok(fs.existsSync(path.join(fixture.distDir, `${INSTALLER}.blockmap`)));
});

test('applySignedWindowsArtifacts rejects missing or extra signed executables before replacing output', async (t) => {
  const fixture = makeFixture(t);
  writeUnsignedArtifacts(fixture);
  writeSignedArtifacts(fixture);
  fs.writeFileSync(path.join(fixture.signedDir, 'unexpected.exe'), 'unexpected');

  await assert.rejects(() => applySignedWindowsArtifacts(fixture), /must contain exactly/);
  assert.equal(fs.readFileSync(path.join(fixture.distDir, INSTALLER), 'utf8'), 'unsigned-installer');
  assert.equal(fs.readFileSync(path.join(fixture.distDir, PORTABLE), 'utf8'), 'unsigned-portable');
});

test('applySignedWindowsArtifacts rejects a missing or extra top-level release executable', async (t) => {
  const fixture = makeFixture(t);
  writeUnsignedArtifacts(fixture);
  writeSignedArtifacts(fixture);
  fs.rmSync(path.join(fixture.distDir, PORTABLE));

  await assert.rejects(() => applySignedWindowsArtifacts(fixture), /Top-level Windows artifacts must be exactly/);
  assert.equal(fs.readFileSync(path.join(fixture.distDir, INSTALLER), 'utf8'), 'unsigned-installer');

  fs.writeFileSync(path.join(fixture.distDir, PORTABLE), 'unsigned-portable');
  fs.writeFileSync(path.join(fixture.distDir, 'unexpected-helper.exe'), 'unsigned-extra');
  await assert.rejects(() => applySignedWindowsArtifacts(fixture), /unexpected-helper\.exe/);
  assert.equal(fs.readFileSync(path.join(fixture.distDir, INSTALLER), 'utf8'), 'unsigned-installer');
});

test('applySignedWindowsArtifacts refuses stale updater metadata', async (t) => {
  const fixture = makeFixture(t);
  writeUnsignedArtifacts(fixture);
  writeSignedArtifacts(fixture);
  fs.writeFileSync(path.join(fixture.distDir, 'latest.yml'), 'version: 0.30.0\n');

  await assert.rejects(() => applySignedWindowsArtifacts(fixture), /not referenced by any updater metadata/);
});

test('applySignedWindowsArtifacts refuses incomplete updater metadata', async (t) => {
  const fixture = makeFixture(t);
  writeUnsignedArtifacts(fixture);
  writeSignedArtifacts(fixture);
  fs.writeFileSync(path.join(fixture.distDir, 'latest.yml'), SAMPLE_YAML.replace('    size: 111111\n', ''));

  await assert.rejects(() => applySignedWindowsArtifacts(fixture), /incomplete updater entry/);
});
