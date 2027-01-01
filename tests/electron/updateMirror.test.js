'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  buildMirroredUpdateUrl,
  checkLatestRelease,
  isGitHubUpdateUrl,
  normalizeUpdateMirrorUrl,
  RELEASES_LATEST_URL,
  safeNormalizeUpdateMirrorUrl,
  UPDATE_MIRROR_INVALID_URL_CODE
} = require('../../src/shared/appUpdater');
const {
  installUpdateMirrorExecutor,
  mirrorRequestOptions
} = require('../../src/electron/updateMirrorProvider');
const { appUpdateErrorMessageKey } = require('../../src/electron/renderer/appUpdatePresentation');

test('normalizeUpdateMirrorUrl handles blank values, trailing slashes, subpaths and invalid URLs', () => {
  assert.equal(normalizeUpdateMirrorUrl(''), '');
  assert.equal(normalizeUpdateMirrorUrl('   '), '');
  assert.equal(normalizeUpdateMirrorUrl(null), '');
  assert.equal(normalizeUpdateMirrorUrl(undefined), '');

  assert.equal(normalizeUpdateMirrorUrl('https://gh-proxy.com'), 'https://gh-proxy.com/');
  assert.equal(normalizeUpdateMirrorUrl('https://gh-proxy.com/'), 'https://gh-proxy.com/');
  assert.equal(normalizeUpdateMirrorUrl('https://gh-proxy.com///'), 'https://gh-proxy.com/');
  assert.equal(normalizeUpdateMirrorUrl('  https://mirror.example.com/gh  '), 'https://mirror.example.com/gh/');
  assert.equal(normalizeUpdateMirrorUrl('https://mirror.example.com/gh/'), 'https://mirror.example.com/gh/');
  assert.equal(normalizeUpdateMirrorUrl('http://127.0.0.1:8080/proxy'), 'http://127.0.0.1:8080/proxy/');

  for (const invalid of [
    'gh-proxy.com',
    'ftp://gh-proxy.com/',
    'javascript:alert(1)',
    'file:///tmp/mirror',
    'https://user:pass@gh-proxy.com/',
    'https://gh-proxy.com/?url=',
    'https://gh-proxy.com/#frag'
  ]) {
    assert.throws(() => normalizeUpdateMirrorUrl(invalid), { code: UPDATE_MIRROR_INVALID_URL_CODE }, invalid);
    assert.equal(safeNormalizeUpdateMirrorUrl(invalid), '', invalid);
  }
});

test('buildMirroredUpdateUrl prefixes GitHub update URLs cleanly without touching localhost or double-prefixing', () => {
  const releaseUrl = 'https://github.com/Javis603/token-monitor/releases/download/v0.118.0/latest.yml';
  assert.equal(buildMirroredUpdateUrl(releaseUrl, ''), releaseUrl);
  assert.equal(buildMirroredUpdateUrl(releaseUrl, 'https://gh-proxy.com'), `https://gh-proxy.com/${releaseUrl}`);
  assert.equal(buildMirroredUpdateUrl(releaseUrl, 'https://gh-proxy.com/'), `https://gh-proxy.com/${releaseUrl}`);
  assert.equal(
    buildMirroredUpdateUrl(`https://gh-proxy.com/${releaseUrl}`, 'https://gh-proxy.com/'),
    `https://gh-proxy.com/${releaseUrl}`,
    'already-mirrored URL must not be prefixed twice'
  );

  const assetUrl = 'https://release-assets.githubusercontent.com/github-production-release-asset/123/installer.exe';
  assert.equal(buildMirroredUpdateUrl(assetUrl, 'https://gh-proxy.com/'), `https://gh-proxy.com/${assetUrl}`);

  const localhostUrl = 'http://127.0.0.1:51234/Token-Monitor-0.118.0-mac.zip';
  assert.equal(isGitHubUpdateUrl(localhostUrl), false);
  assert.equal(buildMirroredUpdateUrl(localhostUrl, 'https://gh-proxy.com/'), localhostUrl);
});

test('checkLatestRelease uses configured mirror and falls back to direct GitHub on mirror failure', async () => {
  const originalFetch = global.fetch;
  try {
    // 1. Mirror succeeds directly.
    const seen = [];
    global.fetch = async (url) => {
      seen.push(url);
      return { ok: true, json: async () => ({ tag_name: 'v0.120.0' }) };
    };
    const mirrored = await checkLatestRelease('0.118.0', { mirrorUrl: 'https://gh-proxy.com' });
    assert.equal(mirrored.ok, true);
    assert.equal(mirrored.newer, true);
    assert.equal(mirrored.latest.version, '0.120.0');
    assert.equal(mirrored.mirrorFallback, undefined);
    assert.deepEqual(seen, [`https://gh-proxy.com/${RELEASES_LATEST_URL}`]);

    // 2. Mirror returns 502 -> falls back to direct GitHub.
    seen.length = 0;
    const fallbacks = [];
    global.fetch = async (url) => {
      seen.push(url);
      if (url.startsWith('https://gh-proxy.com/')) return { ok: false, status: 502 };
      return { ok: true, json: async () => ({ tag_name: 'v0.120.0' }) };
    };
    const recovered = await checkLatestRelease('0.118.0', {
      mirrorUrl: 'https://gh-proxy.com/',
      onMirrorFallback: (info) => fallbacks.push(info)
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.mirrorFallback, true);
    assert.equal(fallbacks.length, 1);
    assert.deepEqual(seen, [`https://gh-proxy.com/${RELEASES_LATEST_URL}`, RELEASES_LATEST_URL]);

    // 3. Mirror returns 200 OK non-JSON HTML page -> falls back to direct GitHub.
    seen.length = 0;
    global.fetch = async (url) => {
      seen.push(url);
      if (url.startsWith('https://gh-proxy.com/')) {
        return { ok: true, json: async () => { throw new SyntaxError('Unexpected token <'); } };
      }
      return { ok: true, json: async () => ({ tag_name: 'v0.120.0' }) };
    };
    const htmlRecovered = await checkLatestRelease('0.118.0', { mirrorUrl: 'https://gh-proxy.com/' });
    assert.equal(htmlRecovered.ok, true);
    assert.equal(htmlRecovered.mirrorFallback, true);
    assert.deepEqual(seen, [`https://gh-proxy.com/${RELEASES_LATEST_URL}`, RELEASES_LATEST_URL]);

    // 4. Both mirror and direct fail -> surfaces mirrorUnavailable error kind.
    seen.length = 0;
    global.fetch = async (url) => {
      seen.push(url);
      throw new Error('fetch failed');
    };
    const failed = await checkLatestRelease('0.118.0', { mirrorUrl: 'https://gh-proxy.com/' });
    assert.equal(failed.ok, false);
    assert.equal(failed.errorKind, 'mirrorUnavailable');
    assert.equal(failed.mirrorFailed, true);
    assert.equal(appUpdateErrorMessageKey(failed.errorKind), 'settings.appUpdate.mirrorError');
    assert.deepEqual(seen, [`https://gh-proxy.com/${RELEASES_LATEST_URL}`, RELEASES_LATEST_URL]);
  } finally {
    global.fetch = originalFetch;
  }
});

test('installUpdateMirrorExecutor mirrors request, download and downloadToBuffer with direct fallback and cancellation support', async () => {
  const rewritten = mirrorRequestOptions({
    protocol: 'https:',
    hostname: 'github.com',
    path: '/Javis603/token-monitor/releases/latest',
    headers: { Host: 'github.com', Accept: 'application/json' }
  }, 'https://gh-proxy.com/prefix');
  assert.equal(rewritten.options.hostname, 'gh-proxy.com');
  assert.equal(rewritten.options.path, '/prefix/https://github.com/Javis603/token-monitor/releases/latest');
  assert.equal(rewritten.options.headers.Host, undefined);
  assert.equal(rewritten.options.headers.Accept, 'application/json');

  let mirror = 'https://gh-proxy.com/';
  let failMirror = false;
  const calls = [];
  const fallbacks = [];
  const updater = {
    httpExecutor: {
      async request(options) {
        calls.push({ method: 'request', hostname: options.hostname, path: options.path });
        if (failMirror && options.hostname === 'gh-proxy.com') throw new Error('mirror timeout');
        return `ok:${options.hostname}${options.path}`;
      },
      async download(url, destination) {
        calls.push({ method: 'download', href: url.href, destination });
        if (failMirror && url.hostname === 'gh-proxy.com') throw new Error('mirror 503');
        return destination;
      },
      async downloadToBuffer(url) {
        calls.push({ method: 'downloadToBuffer', href: url.href });
        if (failMirror && url.hostname === 'gh-proxy.com') throw new Error('mirror reset');
        return Buffer.from(url.href);
      }
    }
  };
  assert.equal(installUpdateMirrorExecutor(updater, {
    getMirrorUrl: () => mirror,
    onFallback: (info) => fallbacks.push(info),
    logger: () => {}
  }), true);
  assert.equal(installUpdateMirrorExecutor(updater, { getMirrorUrl: () => mirror, logger: () => {} }), false, 'idempotent install');

  // Successful mirrored calls.
  const reqRes = await updater.httpExecutor.request({
    protocol: 'https:', hostname: 'github.com', path: '/Javis603/token-monitor/releases.atom'
  });
  assert.equal(reqRes, 'ok:gh-proxy.com/https://github.com/Javis603/token-monitor/releases.atom');
  const dlUrl = new URL('https://github.com/Javis603/token-monitor/releases/download/v0.118.0/setup.exe');
  await updater.httpExecutor.download(dlUrl, '/tmp/setup.exe', {});
  const buf = await updater.httpExecutor.downloadToBuffer(new URL(`${dlUrl.href}.blockmap`), {});
  assert.equal(buf.toString(), `https://gh-proxy.com/${dlUrl.href}.blockmap`);

  // Localhost URLs (e.g. macOS Squirrel proxy) stay direct.
  const localUrl = new URL('http://127.0.0.1:45678/update.zip');
  await updater.httpExecutor.download(localUrl, '/tmp/update.zip', {});
  assert.equal(calls.at(-1).href, localUrl.href);

  // Mirror errors fall back cleanly to direct GitHub.
  failMirror = true;
  const fallbackReq = await updater.httpExecutor.request({
    protocol: 'https:', hostname: 'github.com', path: '/Javis603/token-monitor/releases/latest'
  });
  assert.equal(fallbackReq, 'ok:github.com/Javis603/token-monitor/releases/latest');
  await updater.httpExecutor.download(dlUrl, '/tmp/setup.exe', {});
  assert.equal(calls.at(-1).href, dlUrl.href);
  const fallbackBuf = await updater.httpExecutor.downloadToBuffer(new URL(`${dlUrl.href}.blockmap`), {});
  assert.equal(fallbackBuf.toString(), `${dlUrl.href}.blockmap`);
  assert.equal(fallbacks.length, 3);

  // Cancelled mirror requests do not fall back.
  const beforeCancelled = calls.length;
  await assert.rejects(
    () => updater.httpExecutor.request(
      { protocol: 'https:', hostname: 'github.com', path: '/Javis603/token-monitor/releases/latest' },
      { cancelled: true }
    ),
    /mirror timeout/
  );
  assert.equal(calls.length, beforeCancelled + 1);

  // Clearing mirror reverts immediately to direct requests.
  mirror = '';
  const directReq = await updater.httpExecutor.request({
    protocol: 'https:', hostname: 'github.com', path: '/Javis603/token-monitor/releases/latest'
  });
  assert.equal(directReq, 'ok:github.com/Javis603/token-monitor/releases/latest');
});
