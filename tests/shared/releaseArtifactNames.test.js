'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap');
const { serializeToYaml } = require('builder-util');
const { MacUpdater } = require('electron-updater');
const { parseUpdateInfo } = require('electron-updater/out/providers/Provider');

const rootPackage = require('../../package.json');
const {
  referencedArtifactNames,
  verifyUpdaterArtifactNames
} = require('../../scripts/verify-updater-artifact-names');
const { mergeMacUpdaterMetadata } = require('../../scripts/merge-mac-updater-metadata');
const { refreshMacDmgMetadata, verifyMacUpdateArtifacts } = require('../../scripts/mac-update-artifacts');
const { resolveElectronVersionOverride } = require('../../scripts/electron-builder-version');
const { fullChangelogRange } = require('../../scripts/prepare-github-release-notes');
const { extractReleaseNotes } = require('../../src/shared/appUpdater');
const { MAC_APP_MIN_DARWIN_VERSION } = require('../../src/shared/macSystemRequirements');

function macUpdaterMetadata(version, arch) {
  return [
    `version: ${version}`,
    'files:',
    `  - url: Token-Monitor-${version}-${arch}.zip`,
    `    sha512: ${arch}-zip-hash`,
    '    size: 100',
    `  - url: Token-Monitor-${version}-${arch}.dmg`,
    `    sha512: ${arch}-dmg-hash`,
    '    size: 200',
    `path: Token-Monitor-${version}-${arch}.zip`,
    `sha512: ${arch}-zip-hash`,
    "releaseDate: '2026-07-21T00:00:00.000Z'",
    'releaseNotes: |',
    '  <!-- app-update-notes:en:start -->',
    '  ### Fixed',
    `  - ${arch} release notes survive metadata processing.`,
    '  <!-- app-update-notes:en:end -->',
    ''
  ].join('\n');
}

test('release artifact templates use GitHub-safe names', () => {
  const patterns = [
    rootPackage.build.mac.artifactName,
    rootPackage.build.linux.artifactName,
    rootPackage.build.nsis.artifactName,
    rootPackage.build.portable.artifactName
  ];
  assert.deepEqual(patterns, [
    'Token-Monitor-${version}-${arch}.${ext}',
    'Token-Monitor-${version}.${ext}',
    'Token-Monitor-Setup-${version}.${ext}',
    'Token-Monitor-${version}.${ext}'
  ]);
  for (const pattern of patterns) assert.doesNotMatch(pattern, /\s/);
});

test('release body template carries every localized release-note section', () => {
  const releaseTemplate = fs.readFileSync(
    path.join(__dirname, '..', '..', '.github', 'RELEASE_TEMPLATE.md'),
    'utf8'
  );
  const notes = extractReleaseNotes(releaseTemplate);
  assert.deepEqual(Object.keys(notes), ['en', 'zh', 'zh-TW', 'ko', 'ja']);
  for (const locale of Object.keys(notes)) {
    assert.ok(notes[locale].length > 0, `${locale} has no release-note groups`);
    assert.ok(notes[locale].every((group) => group.items.length > 0), `${locale} has an empty release-note group`);
  }
});

test('mac release scripts build native Apple Silicon and Intel artifacts with the Widget', () => {
  assert.deepEqual(rootPackage.build.mac.target, ['dmg', 'zip']);
  assert.match(rootPackage.scripts['dist:mac'], /--arm64/);
  assert.match(rootPackage.scripts['dist:mac:x64'], /--x64/);

  const workflow = fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(workflow, /os: macos-26\s+target: mac\s+arch: arm64\s+dist_script: dist:mac:widget/);
  assert.match(workflow, /os: macos-26-intel\s+target: mac\s+arch: x64\s+dist_script: dist:mac:widget:x64/);
  assert.doesNotMatch(workflow, /TOKEN_MONITOR_WIDGET_ENABLED: '0'/);
  assert.match(workflow, /TOKEN_MONITOR_APP_GROUP: \$\{\{ matrix\.target == 'mac' && vars\.TOKEN_MONITOR_APP_GROUP \|\| '' \}\}/);
  assert.match(workflow, /TOKEN_MONITOR_WIDGET_BUNDLE_ID: \$\{\{ matrix\.target == 'mac' && vars\.TOKEN_MONITOR_WIDGET_BUNDLE_ID \|\| '' \}\}/);
  assert.match(workflow, /TOKEN_MONITOR_WIDGET_KIND: \$\{\{ matrix\.target == 'mac' && vars\.TOKEN_MONITOR_WIDGET_KIND \|\| '' \}\}/);
  assert.match(workflow, /DEVELOPMENT_TEAM: \$\{\{ matrix\.target == 'mac' && vars\.DEVELOPMENT_TEAM \|\| '' \}\}/);
  assert.match(workflow, /for name in TOKEN_MONITOR_APP_GROUP TOKEN_MONITOR_WIDGET_BUNDLE_ID TOKEN_MONITOR_WIDGET_KIND DEVELOPMENT_TEAM/);
  assert.match(workflow, /if \[\[ "\$TOKEN_MONITOR_APP_GROUP" != group\.\* \]\]; then\s+echo "::error::Official macOS Widget releases require a group\.\* TOKEN_MONITOR_APP_GROUP"\s+exit 1/);
  assert.match(workflow, /TOKEN_MONITOR_APP_PROVISIONING_PROFILE_BASE64: \$\{\{ secrets\.TOKEN_MONITOR_APP_PROVISIONING_PROFILE_BASE64 \}\}/);
  assert.match(workflow, /TOKEN_MONITOR_WIDGET_PROVISIONING_PROFILE_BASE64: \$\{\{ secrets\.TOKEN_MONITOR_WIDGET_PROVISIONING_PROFILE_BASE64 \}\}/);
  assert.doesNotMatch(workflow, /if \[\[ "\$TOKEN_MONITOR_APP_GROUP" != group\.\* \]\]; then\s+exit 0/);
  assert.match(workflow, /for name in TOKEN_MONITOR_APP_PROVISIONING_PROFILE_BASE64 TOKEN_MONITOR_WIDGET_PROVISIONING_PROFILE_BASE64/);
  assert.match(workflow, /printf '%s' "\$TOKEN_MONITOR_APP_PROVISIONING_PROFILE_BASE64" \| base64 --decode > "\$app_profile"/);
  assert.match(workflow, /printf '%s' "\$TOKEN_MONITOR_WIDGET_PROVISIONING_PROFILE_BASE64" \| base64 --decode > "\$widget_profile"/);
  assert.match(workflow, /TOKEN_MONITOR_APP_PROVISIONING_PROFILE=\$app_profile/);
  assert.match(workflow, /TOKEN_MONITOR_WIDGET_PROVISIONING_PROFILE=\$widget_profile/);
  assert.match(workflow, /TOKEN_MONITOR_WIDGET_DISTRIBUTION: '1'[\s\S]*TOKEN_MONITOR_WIDGET_ARCH: \$\{\{ matrix\.arch \}\}/);
  assert.match(workflow, /npm run verify:mac:widget-app -- "\$app_path"/);
  assert.match(workflow, /artifacts\/token-monitor-mac-arm64\/latest-mac\.yml \\\s+artifacts\/token-monitor-mac-x64\/latest-mac\.yml/);
  assert.doesNotMatch(workflow, /latest-mac-(?:arm64|x64)\.yml/);

  const releaseTemplate = fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'RELEASE_TEMPLATE.md'), 'utf8');
  // Release notes can target the next version before the release commit bumps package.json.
  const { currentTag } = fullChangelogRange(releaseTemplate);
  const intelBullets = releaseTemplate.split('\n').filter((line) => line.startsWith('- **macOS Intel**'));
  const intelDmg = `Token-Monitor-${currentTag.slice(1)}-x64.dmg`;
  assert.equal(intelBullets.length, 5);
  for (const line of intelBullets) {
    assert.ok(line.includes(`[${intelDmg}](https://github.com/Javis603/token-monitor/releases/download/${currentTag}/${intelDmg})`));
  }
  const fullChangelogSummaries = releaseTemplate
    .split('\n')
    .filter((line) => line.startsWith('<summary><strong>Full Changelog:</strong>'));
  assert.equal(fullChangelogSummaries.length, 1);
  assert.match(fullChangelogSummaries[0], />v\d+\.\d+\.\d+\.\.\.v\d+\.\d+\.\d+<\/a>/);
  assert.match(fullChangelogSummaries[0], /https:\/\/github\.com\/Javis603\/token-monitor\/compare\/v\d+\.\d+\.\d+\.\.\.v\d+\.\d+\.\d+/);
  assert.match(releaseTemplate, /---\s*<details>\s*<summary>繁體中文 · 한국어 · 日本語<\/summary>/);
  // The updater reads a bounded prefix of the rendered feed entry, so the
  // generated changelog goes last, after every translated section.
  assert.match(
    releaseTemplate,
    /<!-- app-update-notes:ja:end -->[\s\S]*<\/details>\s*<\/details>\s*<details>\s*<summary><strong>Full Changelog:<\/strong> <a href="[^"]+">v\d+\.\d+\.\d+\.\.\.v\d+\.\d+\.\d+<\/a><\/summary>\s*<!-- github-generated-release-notes -->\s*<\/details>\s*$/
  );
});

test('mac release refreshes the DMG metadata after stapling and verifies the merged artifacts', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(workflow, /xcrun stapler validate "\$dmg_path"\s+node scripts\/mac-update-artifacts\.js refresh dist\/latest-mac\.yml "\$dmg_path"/);
  assert.match(workflow, /artifacts\/token-monitor-mac-x64\/latest-mac\.yml\s+node scripts\/mac-update-artifacts\.js verify release-artifacts\/latest-mac\.yml/);
});

test('mac release metadata and blockmaps match the final DMGs and ZIPs for both architectures', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-stapled-dmg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fixtures = [];
  for (const arch of ['arm64', 'x64']) {
    const zip = `Token-Monitor-1.2.3-${arch}.zip`;
    const dmg = `Token-Monitor-1.2.3-${arch}.dmg`;
    const zipPath = path.join(dir, zip);
    const dmgPath = path.join(dir, dmg);
    fs.writeFileSync(zipPath, `ZIP fixture for ${arch}`);
    fs.writeFileSync(dmgPath, `DMG fixture for ${arch}`);
    const zipBlockmap = `${zipPath}.blockmap`;
    const dmgBlockmap = `${dmgPath}.blockmap`;
    const zipInfo = await buildBlockMap(zipPath, 'gzip', zipBlockmap);
    const dmgInfo = await buildBlockMap(dmgPath, 'gzip', dmgBlockmap);
    const metadata = {
      version: '1.2.3',
      files: [{ url: zip, ...zipInfo }, { url: dmg, ...dmgInfo }],
      path: zip,
      sha512: zipInfo.sha512,
      releaseDate: '2026-07-21T00:00:00.000Z'
    };
    const metadataPath = path.join(dir, `latest-mac-${arch}.yml`);
    fs.writeFileSync(metadataPath, serializeToYaml(metadata, false, true));
    fixtures.push({
      metadataPath, metadata, dmgPath, dmgBlockmap, zipBlockmap,
      originalDmgBlockmap: fs.readFileSync(dmgBlockmap),
      originalZipBlockmap: fs.readFileSync(zipBlockmap)
    });
    fs.appendFileSync(dmgPath, `\nNotarization ticket fixture for ${arch}`);
  }

  const mergedPath = path.join(dir, 'latest-mac.yml');
  function merge() {
    fs.writeFileSync(mergedPath, mergeMacUpdaterMetadata(
      ...fixtures.map(({ metadataPath }) => fs.readFileSync(metadataPath, 'utf8'))
    ));
  }
  merge();
  await assert.rejects(verifyMacUpdateArtifacts(mergedPath), /size or SHA-512 does not match .*arm64\.dmg/);

  for (const fixture of fixtures) {
    await refreshMacDmgMetadata(fixture.metadataPath, fixture.dmgPath);
    const refreshed = parseUpdateInfo(fs.readFileSync(fixture.metadataPath, 'utf8'));
    assert.deepEqual({ ...refreshed, files: [refreshed.files[0], fixture.metadata.files[1]] }, fixture.metadata);
    assert.deepEqual(fs.readFileSync(fixture.zipBlockmap), fixture.originalZipBlockmap);
  }
  merge();
  await verifyMacUpdateArtifacts(mergedPath);

  const intel = fixtures[1];
  fs.writeFileSync(intel.dmgBlockmap, intel.originalDmgBlockmap);
  await assert.rejects(verifyMacUpdateArtifacts(mergedPath), /blockmap does not match .*x64\.dmg/);
});

test('release workflow uses the package Electron version on every platform', () => {
  assert.equal(rootPackage.devDependencies.electron, '45.7.0');
  assert.match(
    rootPackage.scripts['dist:linux'],
    /^npm run ensure:tokscale -- --platform=linux-x64 && electron-builder --config scripts\/electron-builder\.config\.js --linux --x64 --publish never$/
  );
  assert.equal(resolveElectronVersionOverride({}), undefined);
  assert.equal(
    resolveElectronVersionOverride({
      TOKEN_MONITOR_ELECTRON_TARGET: 'linux',
      TOKEN_MONITOR_LINUX_ELECTRON_VERSION: '43.2.0'
    }),
    '43.2.0'
  );
  assert.throws(
    () => resolveElectronVersionOverride({ TOKEN_MONITOR_LINUX_ELECTRON_VERSION: '43.2.0' }),
    /only valid for a Linux build/
  );
  const defaultConfig = execFileSync(
    process.execPath,
    ['-e', "process.stdout.write(String(require('./scripts/electron-builder.config.js').electronVersion || ''))"],
    {
      cwd: path.join(__dirname, '..', '..'),
      env: {
        ...process.env,
        TOKEN_MONITOR_ELECTRON_TARGET: '',
        TOKEN_MONITOR_LINUX_ELECTRON_VERSION: ''
      }
    }
  ).toString();
  assert.equal(defaultConfig, '');
  const configWithLinuxOverride = execFileSync(
    process.execPath,
    ['-e', "process.stdout.write(String(require('./scripts/electron-builder.config.js').electronVersion || ''))"],
    {
      cwd: path.join(__dirname, '..', '..'),
      env: {
        ...process.env,
        TOKEN_MONITOR_ELECTRON_TARGET: 'linux',
        TOKEN_MONITOR_LINUX_ELECTRON_VERSION: '43.2.0'
      }
    }
  ).toString();
  assert.equal(configWithLinuxOverride, '43.2.0');
  assert.throws(
    () => resolveElectronVersionOverride({
      TOKEN_MONITOR_ELECTRON_TARGET: 'linux',
      TOKEN_MONITOR_LINUX_ELECTRON_VERSION: '43.2'
    }),
    /must be an exact semver version/
  );

  const workflow = fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'workflows', 'release.yml'), 'utf8');
  assert.doesNotMatch(workflow, /TOKEN_MONITOR_LINUX_ELECTRON_VERSION\s*[:=]/);
  assert.match(workflow, /- name: Verify Electron packaging version\s+run: \|\s+node -e /);
  assert.match(workflow, /require\('\.\/scripts\/electron-builder\.config\.js'\)/);
  assert.match(workflow, /npm run \$\{\{ matrix\.dist_script \}\}/);
});

test('release icons use source assets without the legacy generator', () => {
  const projectRoot = path.join(__dirname, '..', '..');
  const iconSources = new Set([
    rootPackage.build.mac.icon,
    rootPackage.build.win.icon,
    rootPackage.build.linux.icon
  ]);

  for (const iconSource of iconSources) {
    assert.ok(fs.existsSync(path.join(projectRoot, iconSource)), `missing release icon source: ${iconSource}`);
  }
  assert.equal(rootPackage.scripts.icons, undefined);
  assert.equal(rootPackage.devDependencies['electron-icon-builder'], undefined);
});

test('extracts updater artifact names from url and path fields', () => {
  const names = referencedArtifactNames([
    'files:',
    '  - url: Token-Monitor-0.25.0-arm64.zip',
    'path: "Token-Monitor-0.25.0-arm64.zip"',
    "  - url: 'https://example.com/Token-Monitor-0.25.0-arm64.dmg'"
  ].join('\n'));
  assert.deepEqual(names, [
    'Token-Monitor-0.25.0-arm64.zip',
    'Token-Monitor-0.25.0-arm64.dmg'
  ]);
});

test('fails when updater metadata references an asset that will not be uploaded', (t) => {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-release-'));
  t.after(() => fs.rmSync(distDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(distDir, 'latest-mac.yml'), [
    'version: 0.25.0',
    'files:',
    '  - url: Token-Monitor-0.25.0-arm64.zip',
    'path: Token-Monitor-0.25.0-arm64.zip'
  ].join('\n'));

  assert.throws(
    () => verifyUpdaterArtifactNames(distDir),
    /latest-mac\.yml -> Token-Monitor-0\.25\.0-arm64\.zip/
  );

  fs.writeFileSync(path.join(distDir, 'Token-Monitor-0.25.0-arm64.zip'), 'artifact');
  assert.deepEqual(verifyUpdaterArtifactNames(distDir), {
    metadataFiles: ['latest-mac.yml']
  });
});

test('merges arm64 and x64 mac updater files into one architecture-aware feed', (t) => {
  const version = '0.33.0';
  const merged = mergeMacUpdaterMetadata(
    macUpdaterMetadata(version, 'arm64'),
    macUpdaterMetadata(version, 'x64')
  );
  assert.deepEqual(referencedArtifactNames(merged), [
    `Token-Monitor-${version}-arm64.zip`,
    `Token-Monitor-${version}-arm64.dmg`,
    `Token-Monitor-${version}-x64.zip`,
    `Token-Monitor-${version}-x64.dmg`
  ]);
  assert.match(merged, new RegExp(`^path: Token-Monitor-${version}-arm64\\.zip$`, 'm'));
  assert.match(merged, new RegExp(`^minimumSystemVersion: ${MAC_APP_MIN_DARWIN_VERSION.replaceAll('.', '\\.')}$`, 'm'));
  assert.equal((merged.match(/^minimumSystemVersion:/gm) || []).length, 1);
  assert.match(merged, /arm64 release notes survive metadata processing/);
  assert.doesNotMatch(merged, /x64 release notes survive metadata processing/);

  const files = referencedArtifactNames(merged).map((fileName) => ({
    url: new URL(`https://release.invalid/${fileName}`),
    info: { url: fileName }
  }));
  assert.deepEqual(
    MacUpdater.filterFilesForArch(files, true).map((file) => path.basename(file.url.pathname)),
    [`Token-Monitor-${version}-arm64.zip`, `Token-Monitor-${version}-arm64.dmg`]
  );
  assert.deepEqual(
    MacUpdater.filterFilesForArch(files, false).map((file) => path.basename(file.url.pathname)),
    [`Token-Monitor-${version}-x64.zip`, `Token-Monitor-${version}-x64.dmg`]
  );

  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-mac-release-'));
  t.after(() => fs.rmSync(distDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(distDir, 'latest-mac.yml'), merged);
  for (const fileName of referencedArtifactNames(merged)) {
    fs.writeFileSync(path.join(distDir, fileName), 'artifact');
  }
  assert.deepEqual(verifyUpdaterArtifactNames(distDir), {
    metadataFiles: ['latest-mac.yml']
  });
});

test('rejects mismatched or mislabelled mac updater metadata', () => {
  assert.throws(
    () => mergeMacUpdaterMetadata(
      macUpdaterMetadata('0.33.0', 'arm64'),
      macUpdaterMetadata('0.33.1', 'x64')
    ),
    /versions differ/
  );
  assert.throws(
    () => mergeMacUpdaterMetadata(
      macUpdaterMetadata('0.33.0', 'x64'),
      macUpdaterMetadata('0.33.0', 'arm64')
    ),
    /expected only arm64 artifacts/
  );
  assert.throws(
    () => mergeMacUpdaterMetadata(
      macUpdaterMetadata('0.33.0', 'arm64').replace(
        'files:',
        'minimumSystemVersion: 23.0.0\nfiles:'
      ),
      macUpdaterMetadata('0.33.0', 'x64')
    ),
    /does not match release policy/
  );
  assert.throws(
    () => mergeMacUpdaterMetadata(
      macUpdaterMetadata('0.33.0', 'arm64').replace(
        'files:',
        'minimumSystemVersion:\nfiles:'
      ),
      macUpdaterMetadata('0.33.0', 'x64')
    ),
    /empty top-level minimumSystemVersion/
  );
});

test('rejects stale or missing top-level mac updater paths', () => {
  const version = '0.33.0';
  const arm64Metadata = macUpdaterMetadata(version, 'arm64');
  const x64Metadata = macUpdaterMetadata(version, 'x64');

  assert.throws(
    () => mergeMacUpdaterMetadata(
      arm64Metadata.replace(
        `path: Token-Monitor-${version}-arm64.zip`,
        `path: Token-Monitor-${version}-x64.zip`
      ),
      x64Metadata
    ),
    /arm64 metadata path Token-Monitor-0\.33\.0-x64\.zip does not reference an arm64 artifact/
  );
  assert.throws(
    () => mergeMacUpdaterMetadata(
      arm64Metadata.replace(
        `path: Token-Monitor-${version}-arm64.zip`,
        `path: Other-Monitor-${version}-arm64.zip`
      ),
      x64Metadata
    ),
    /arm64 metadata path Other-Monitor-0\.33\.0-arm64\.zip is not present in its files list/
  );
  assert.throws(
    () => mergeMacUpdaterMetadata(
      arm64Metadata.replace(
        `path: Token-Monitor-${version}-arm64.zip`,
        `path: Token-Monitor-${version}-arm64.dmg`
      ),
      x64Metadata
    ),
    /arm64 metadata path Token-Monitor-0\.33\.0-arm64\.dmg is not a zip artifact/
  );
  assert.throws(
    () => mergeMacUpdaterMetadata(
      arm64Metadata.replace(`path: Token-Monitor-${version}-arm64.zip\n`, ''),
      x64Metadata
    ),
    /arm64 metadata must have exactly one top-level path/
  );
});
