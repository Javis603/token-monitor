'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  readCodesignMetadata,
  verifyMacWidgetApp
} = require('../../scripts/verify-macos-widget-app');

const APP_ID = 'com.javis.tokenmonitor';
const WIDGET_BUNDLE_ID = 'com.javis.tokenmonitor.widget';
const WIDGET_KIND = 'com.tokenmonitor.dashboard';

function plistForApp() {
  return {
    CFBundleExecutable: 'Token Monitor',
    CFBundleIdentifier: APP_ID,
    CFBundleShortVersionString: '0.39.0',
    CFBundleVersion: '0.39.0'
  };
}

function plistForWidget(appGroup) {
  return {
    CFBundleIdentifier: WIDGET_BUNDLE_ID,
    TokenMonitorAppGroup: appGroup,
    TMWidgetKind: WIDGET_KIND,
    CFBundleShortVersionString: '0.39.0',
    CFBundleVersion: '0.39.0'
  };
}

function makeBundle({ appGroup, configAppGroup = appGroup, widgetInfoAppGroup = appGroup } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-widget-verifier-'));
  const appPath = path.join(root, 'Token Monitor.app');
  const contents = path.join(appPath, 'Contents');
  const extension = path.join(contents, 'PlugIns', 'TokenMonitorWidget.appex');
  const extensionContents = path.join(extension, 'Contents');
  const extensionExecutable = path.join(extensionContents, 'MacOS', 'TokenMonitorWidget');
  const reloader = path.join(contents, 'Resources', 'TokenMonitorWidgetReloader');
  const engine = path.join(contents, 'Resources', 'engine', 'tm-engine');
  const reloadLibrary = path.join(contents, 'Frameworks', 'libTokenMonitorWidgetReload.dylib');
  const configPath = path.join(contents, 'Resources', 'token-monitor-widget.json');
  const helpers = ['', ' (GPU)', ' (Plugin)', ' (Renderer)']
    .map((suffix) => path.join(contents, 'Frameworks', `Token Monitor Helper${suffix}.app`));
  fs.mkdirSync(path.join(contents, 'MacOS'), { recursive: true });
  fs.mkdirSync(path.dirname(extensionExecutable), { recursive: true });
  fs.mkdirSync(path.dirname(engine), { recursive: true });
  for (const helper of helpers) fs.mkdirSync(helper, { recursive: true });
  fs.writeFileSync(path.join(contents, 'Info.plist'), 'fixture');
  fs.writeFileSync(path.join(extensionContents, 'Info.plist'), 'fixture');
  fs.writeFileSync(path.join(contents, 'MacOS', 'Token Monitor'), 'fixture');
  fs.writeFileSync(extensionExecutable, 'fixture');
  fs.writeFileSync(reloader, 'fixture');
  fs.writeFileSync(engine, 'fixture');
  fs.writeFileSync(reloadLibrary, 'fixture');
  fs.writeFileSync(configPath, `${JSON.stringify({
    appGroup: configAppGroup,
    widgetKind: WIDGET_KIND,
    marketingVersion: '0.39.0',
    bundleVersion: '0.39.0'
  })}\n`);
  return {
    root,
    appPath,
    extension,
    helpers,
    engine,
    reloader,
    reloadLibrary,
    configPath,
    appInfo: plistForApp(),
    extensionInfo: plistForWidget(widgetInfoAppGroup)
  };
}

function entitlementXml(appGroup, {
  app = false,
  includeGroup = true,
  applicationIdentifier,
  teamIdentifier
} = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist><dict>
  ${applicationIdentifier ? `<key>com.apple.application-identifier</key><string>${applicationIdentifier}</string>` : ''}
  ${teamIdentifier ? `<key>com.apple.developer.team-identifier</key><string>${teamIdentifier}</string>` : ''}
  ${app ? '<key>com.apple.security.cs.allow-jit</key><true/>' : '<key>com.apple.security.app-sandbox</key><true/>'}
  ${includeGroup ? `<key>com.apple.security.application-groups</key><array><string>${appGroup}</string></array>` : ''}
</dict></plist>`;
}

function signatureText(teamIdentifier, authority = true, includeTeamIdentifier = true, identifier = APP_ID) {
  return [
    `Identifier=${identifier}`,
    includeTeamIdentifier ? `TeamIdentifier=${teamIdentifier}` : '',
    authority ? 'Authority=Developer ID Application: Example (ABCDE12345)' : ''
  ].filter(Boolean).join('\n');
}

function helperEntitlementXml(includeLibraryValidation = true) {
  return `<plist><dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
  ${includeLibraryValidation ? '<key>com.apple.security.cs.disable-library-validation</key><true/>' : ''}
</dict></plist>`;
}

function verifyFixture(bundle, {
  appGroup,
  distributionBuild = false,
  localDevelopmentSigning = !distributionBuild,
  developmentTeam,
  appTeam = 'ABCDE12345',
  widgetTeam = appTeam,
  reloadTeam = appTeam,
  appEntitlementGroup = appGroup,
  widgetEntitlementGroup = appGroup,
  helperLibraryValidation = true,
  engineSignatureValid = true,
  engineEntitlements = { status: 0, stdout: '', stderr: `Executable=${bundle.engine}` },
  authority = true,
  includeTeamIdentifier = true,
  includeProvisionedIdentity = true
} = {}) {
  const execFileSyncImpl = (command, args) => {
    if (command === 'plutil') {
      return JSON.stringify(args.at(-1) === path.join(bundle.appPath, 'Contents', 'Info.plist')
        ? bundle.appInfo
        : bundle.extensionInfo);
    }
    if (command === 'codesign' && args[0] === '--verify') {
      if (args.at(-1) === bundle.engine && args.includes('--strict') && !engineSignatureValid) {
        throw new Error('invalid engine signature');
      }
      return '';
    }
    if (command === 'codesign' && args[0] === '-dv') {
      return {
        stdout: '',
        stderr: args.at(-1) === bundle.extension
          ? signatureText(widgetTeam, authority, includeTeamIdentifier, WIDGET_BUNDLE_ID)
          : signatureText(args.at(-1) === bundle.reloadLibrary ? reloadTeam : appTeam, authority, includeTeamIdentifier)
      };
    }
    if (command === 'spctl') return '';
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  const spawnSyncImpl = (command, args) => {
    if (command === 'lipo') return { status: 0, stdout: 'x86_64\n', stderr: '' };
    if (command === 'codesign') {
      const filePath = args.at(-1);
      if (filePath === bundle.engine) {
        assert.deepEqual(args, ['-d', '--entitlements', '-', bundle.engine]);
        return engineEntitlements;
      }
      if (filePath === bundle.extension) {
        return { status: 0, stdout: '', stderr: entitlementXml(widgetEntitlementGroup, {
          app: false,
          applicationIdentifier: distributionBuild && includeProvisionedIdentity ? `${widgetTeam}.${WIDGET_BUNDLE_ID}` : null,
          teamIdentifier: distributionBuild && includeProvisionedIdentity ? widgetTeam : null
        }) };
      }
      if (filePath === bundle.appPath) {
        return { status: 0, stdout: '', stderr: entitlementXml(appEntitlementGroup, {
          app: true,
          applicationIdentifier: distributionBuild && includeProvisionedIdentity ? `${appTeam}.${APP_ID}` : null,
          teamIdentifier: distributionBuild && includeProvisionedIdentity ? appTeam : null
        }) };
      }
      if (bundle.helpers.includes(filePath)) {
        return { status: 0, stdout: '', stderr: helperEntitlementXml(helperLibraryValidation) };
      }
      return { status: 0, stdout: '', stderr: entitlementXml(appGroup, { app: false, includeGroup: false }) };
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  return verifyMacWidgetApp({
    appPath: bundle.appPath,
    targetArch: 'x64',
    appGroup,
    widgetBundleId: WIDGET_BUNDLE_ID,
    distributionBuild,
    localDevelopmentSigning,
    developmentTeam,
    distributionChannel: 'developer-id',
    execFileSyncImpl,
    spawnSyncImpl
  });
}

test('parses codesign metadata emitted on stderr', () => {
  const metadata = readCodesignMetadata('/tmp/Token Monitor.app', () => ({
    stdout: '',
    stderr: [
      'Identifier=com.javis.tokenmonitor',
      'TeamIdentifier=ABCDE12345',
      'Authority=Developer ID Application: Example (ABCDE12345)',
      'Authority=Developer ID Certification Authority'
    ].join('\n')
  }));
  assert.deepEqual(metadata, {
    identifier: 'com.javis.tokenmonitor',
    teamIdentifier: 'ABCDE12345',
    authorities: [
      'Developer ID Application: Example (ABCDE12345)',
      'Developer ID Certification Authority'
    ]
  });
});

test('packaged engine requires a strict signature and no entitlements in either signing mode', t => {
  const appGroup = 'group.com.example.tokenmonitor';
  const bundle = makeBundle({ appGroup });
  t.after(() => fs.rmSync(bundle.root, { recursive: true, force: true }));
  for (const localDevelopmentSigning of [false, true]) {
    const options = { appGroup, localDevelopmentSigning };
    assert.throws(() => verifyFixture(bundle, { ...options, engineSignatureValid: false }), /codesign verification failed for tm-engine/);
    assert.throws(() => verifyFixture(bundle, {
      ...options, engineEntitlements: { status: 1, stdout: '' }
    }), /cannot read tm-engine entitlements/);
    for (const stdout of [helperEntitlementXml(), '[Dict]\n  [Key] com.apple.security.network.client']) {
      assert.throws(() => verifyFixture(bundle, {
        ...options, engineEntitlements: { status: 0, stdout }
      }), /tm-engine must have no entitlements/);
    }
  }
  fs.unlinkSync(bundle.engine);
  assert.throws(() => verifyFixture(bundle, { appGroup }), /tm-engine is missing/);
});

test('local ad-hoc verification does not require a TeamIdentifier', (t) => {
  const appGroup = 'group.com.example.tokenmonitor';
  const bundle = makeBundle({ appGroup });
  t.after(() => fs.rmSync(bundle.root, { recursive: true, force: true }));
  assert.doesNotThrow(() => verifyFixture(bundle, { appGroup, includeTeamIdentifier: false }));
});

test('local verification rejects ad-hoc signing for a Team App Group', (t) => {
  const appGroup = 'ABCDE12345.tokenmonitor';
  const bundle = makeBundle({ appGroup });
  t.after(() => fs.rmSync(bundle.root, { recursive: true, force: true }));
  assert.throws(() => verifyFixture(bundle, {
    appGroup,
    includeTeamIdentifier: false
  }), /main app TeamIdentifier \(missing\) does not authorize Team App Group/);
});

test('local verification permits a Widget-only build revision for descriptor reindexing', (t) => {
  const appGroup = 'group.com.example.tokenmonitor';
  const bundle = makeBundle({ appGroup });
  t.after(() => fs.rmSync(bundle.root, { recursive: true, force: true }));
  bundle.extensionInfo.CFBundleVersion = '29';
  const config = JSON.parse(fs.readFileSync(bundle.configPath, 'utf8'));
  config.widgetBundleVersion = '29';
  fs.writeFileSync(bundle.configPath, `${JSON.stringify(config)}\n`);

  assert.doesNotThrow(() => verifyFixture(bundle, { appGroup }));
});

test('local ad-hoc verification requires every Electron helper to load the Electron Framework', (t) => {
  const appGroup = 'group.com.example.tokenmonitor';
  const bundle = makeBundle({ appGroup });
  t.after(() => fs.rmSync(bundle.root, { recursive: true, force: true }));

  assert.throws(() => verifyFixture(bundle, {
    appGroup,
    helperLibraryValidation: false
  }), /cannot load the ad-hoc-signed Electron Framework/);
});

test('cross-checks the expected App Group across config, Info.plist, and signed entitlements', (t) => {
  const appGroup = 'group.com.example.tokenmonitor';
  const bundle = makeBundle({ appGroup });
  t.after(() => fs.rmSync(bundle.root, { recursive: true, force: true }));
  assert.doesNotThrow(() => verifyFixture(bundle, { appGroup }));

  const configMismatch = makeBundle({ appGroup, configAppGroup: 'group.other.tokenmonitor' });
  t.after(() => fs.rmSync(configMismatch.root, { recursive: true, force: true }));
  assert.throws(() => verifyFixture(configMismatch, { appGroup }), /Widget config App Group/);

  const infoMismatch = makeBundle({ appGroup, widgetInfoAppGroup: 'group.other.tokenmonitor' });
  t.after(() => fs.rmSync(infoMismatch.root, { recursive: true, force: true }));
  assert.throws(() => verifyFixture(infoMismatch, { appGroup }), /Widget Info\.plist App Group/);

  assert.throws(() => verifyFixture(bundle, {
    appGroup,
    appEntitlementGroup: 'group.other.tokenmonitor'
  }), /main app entitlements App Group/);
  assert.throws(() => verifyFixture(bundle, {
    appGroup,
    widgetEntitlementGroup: 'group.other.tokenmonitor'
  }), /Widget extension entitlements App Group/);
});

test('formal verification matches signed Teams and requires Developer ID authority', (t) => {
  const appGroup = 'ABCDE12345.dev.example.tokenmonitor';
  const bundle = makeBundle({ appGroup });
  t.after(() => fs.rmSync(bundle.root, { recursive: true, force: true }));
  assert.doesNotThrow(() => verifyFixture(bundle, {
    appGroup,
    distributionBuild: true,
    localDevelopmentSigning: false,
    developmentTeam: 'ABCDE12345'
  }));

  assert.throws(() => verifyFixture(bundle, {
    appGroup,
    distributionBuild: true,
    localDevelopmentSigning: false,
    developmentTeam: 'ABCDE12345',
    appTeam: 'ZZZZZ99999',
    widgetTeam: 'ZZZZZ99999'
  }), /Team-prefixed App Group does not match/);
  assert.throws(() => verifyFixture(bundle, {
    appGroup,
    distributionBuild: true,
    localDevelopmentSigning: false,
    developmentTeam: 'ABCDE12345',
    widgetTeam: 'ZZZZZ99999'
  }), /Widget extension TeamIdentifier differs from main app/);
  assert.throws(() => verifyFixture(bundle, {
    appGroup,
    distributionBuild: true,
    localDevelopmentSigning: false,
    developmentTeam: 'ABCDE12345',
    reloadTeam: 'ZZZZZ99999'
  }), /timeline reload library TeamIdentifier differs from main app/);
  assert.throws(() => verifyFixture(bundle, {
    appGroup,
    distributionBuild: true,
    localDevelopmentSigning: false,
    developmentTeam: 'ABCDE12345',
    appTeam: 'ABCDE12345',
    widgetTeam: 'ABCDE12345',
    authority: false
  }), /missing a Developer ID Application authority/);
});

test('formal verification rejects a signed Team that differs from DEVELOPMENT_TEAM', (t) => {
  const appGroup = 'group.com.example.tokenmonitor';
  const bundle = makeBundle({ appGroup });
  t.after(() => fs.rmSync(bundle.root, { recursive: true, force: true }));
  assert.throws(() => verifyFixture(bundle, {
    appGroup,
    distributionBuild: true,
    localDevelopmentSigning: false,
    developmentTeam: 'ZZZZZ99999',
    appTeam: 'ABCDE12345',
    widgetTeam: 'ABCDE12345'
  }), /main app TeamIdentifier ABCDE12345 does not match DEVELOPMENT_TEAM ZZZZZ99999/);
});

test('formal group.* verification rejects signatures without their provisioned Apple identities', (t) => {
  const appGroup = 'group.com.example.tokenmonitor';
  const bundle = makeBundle({ appGroup });
  t.after(() => fs.rmSync(bundle.root, { recursive: true, force: true }));
  assert.throws(() => verifyFixture(bundle, {
    appGroup,
    distributionBuild: true,
    localDevelopmentSigning: false,
    developmentTeam: 'ABCDE12345',
    includeProvisionedIdentity: false
  }), /main app entitlement com\.apple\.application-identifier/);
});
