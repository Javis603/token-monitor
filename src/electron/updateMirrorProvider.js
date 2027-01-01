// @ts-check
'use strict';

const {
  buildMirroredUpdateUrl,
  isGitHubUpdateUrl,
  safeNormalizeUpdateMirrorUrl
} = require('../shared/appUpdater');

/** @type {WeakSet<object>} */
const wrappedExecutors = new WeakSet();

/**
 * Reconstruct the target URL from a builder-util-runtime RequestOptions object.
 * @param {Record<string, any>} options
 * @returns {string}
 */
function requestOptionsUrl(options) {
  if (!options || typeof options !== 'object') return '';
  const host = options.hostname || options.host;
  if (typeof host !== 'string' || !host) return '';
  const protocol = typeof options.protocol === 'string' && options.protocol ? options.protocol : 'https:';
  const port = options.port && !host.includes(':') ? `:${options.port}` : '';
  const pathname = typeof options.path === 'string' && options.path ? options.path : '/';
  return `${protocol}//${host}${port}${pathname}`;
}

/**
 * Rewrite builder-util-runtime RequestOptions to route through a configured mirror prefix.
 * Returns null if the request should remain direct.
 * @param {Record<string, any>} options
 * @param {string} mirrorUrl
 * @returns {{ options: Record<string, any>, targetUrl: string, mirroredUrl: string } | null}
 */
function mirrorRequestOptions(options, mirrorUrl) {
  const prefix = safeNormalizeUpdateMirrorUrl(mirrorUrl);
  if (!prefix) return null;
  const targetUrl = requestOptionsUrl(options);
  if (!targetUrl || !isGitHubUpdateUrl(targetUrl)) return null;
  const mirroredUrl = buildMirroredUpdateUrl(targetUrl, prefix);
  if (mirroredUrl === targetUrl) return null;
  const parsed = new URL(mirroredUrl);
  /** @type {Record<string, any>} */
  const next = {
    ...options,
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    path: `${parsed.pathname}${parsed.search}`
  };
  delete next.host;
  if (parsed.port) next.port = parsed.port;
  else delete next.port;
  if (options.headers && typeof options.headers === 'object') {
    const headers = { ...options.headers };
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'host') delete headers[key];
    }
    next.headers = headers;
  }
  return { options: next, targetUrl, mirroredUrl };
}

/**
 * Wrap electron-updater's httpExecutor so GitHub update metadata and installer
 * downloads automatically use the configured mirror prefix and fall back to
 * direct GitHub URLs if the mirror fails.
 * @param {{ httpExecutor?: any }} updater
 * @param {{
 *   getMirrorUrl: () => string,
 *   onFallback?: (info: { targetUrl: string, mirrorUrl: string, error: unknown }) => void,
 *   logger?: (...args: any[]) => void
 * }} config
 */
function installUpdateMirrorExecutor(updater, { getMirrorUrl, onFallback, logger = console.warn }) {
  const executor = updater?.httpExecutor;
  if (!executor || typeof executor !== 'object' || wrappedExecutors.has(executor)) return false;
  wrappedExecutors.add(executor);

  const readMirror = () => safeNormalizeUpdateMirrorUrl(typeof getMirrorUrl === 'function' ? getMirrorUrl() : '');
  const reportFallback = (/** @type {string} */ targetUrl, /** @type {string} */ mirrorUrl, /** @type {unknown} */ error) => {
    const message = error instanceof Error ? error.message : String(error || 'unknown error');
    logger(`[update-mirror] mirror request failed (${mirrorUrl}), falling back to direct GitHub: ${message}`);
    if (typeof onFallback === 'function') onFallback({ targetUrl, mirrorUrl, error });
  };

  if (typeof executor.request === 'function') {
    const originalRequest = executor.request.bind(executor);
    executor.request = async (/** @type {Record<string, any>} */ options, /** @type {any} */ cancellationToken, /** @type {any} */ redirectCount) => {
      const mirror = readMirror();
      const rewritten = mirror ? mirrorRequestOptions(options, mirror) : null;
      if (!rewritten) return originalRequest(options, cancellationToken, redirectCount);
      try {
        return await originalRequest(rewritten.options, cancellationToken, redirectCount);
      } catch (error) {
        if (cancellationToken?.cancelled) throw error;
        reportFallback(rewritten.targetUrl, mirror, error);
        return originalRequest(options, cancellationToken, redirectCount);
      }
    };
  }

  if (typeof executor.download === 'function') {
    const originalDownload = executor.download.bind(executor);
    executor.download = async (/** @type {URL | string} */ url, /** @type {string} */ destination, /** @type {any} */ options) => {
      const mirror = readMirror();
      const targetStr = url instanceof URL ? url.href : String(url || '');
      if (!mirror || !isGitHubUpdateUrl(targetStr)) return originalDownload(url, destination, options);
      const mirroredStr = buildMirroredUpdateUrl(targetStr, mirror);
      if (mirroredStr === targetStr) return originalDownload(url, destination, options);
      const mirroredArg = url instanceof URL ? new URL(mirroredStr) : mirroredStr;
      try {
        return await originalDownload(mirroredArg, destination, options);
      } catch (error) {
        if (options?.cancellationToken?.cancelled) throw error;
        reportFallback(targetStr, mirror, error);
        return originalDownload(url, destination, options);
      }
    };
  }

  if (typeof executor.downloadToBuffer === 'function') {
    const originalDownloadToBuffer = executor.downloadToBuffer.bind(executor);
    executor.downloadToBuffer = async (/** @type {URL | string} */ url, /** @type {any} */ options) => {
      const mirror = readMirror();
      const targetStr = url instanceof URL ? url.href : String(url || '');
      if (!mirror || !isGitHubUpdateUrl(targetStr)) return originalDownloadToBuffer(url, options);
      const mirroredStr = buildMirroredUpdateUrl(targetStr, mirror);
      if (mirroredStr === targetStr) return originalDownloadToBuffer(url, options);
      const mirroredArg = url instanceof URL ? new URL(mirroredStr) : mirroredStr;
      try {
        return await originalDownloadToBuffer(mirroredArg, options);
      } catch (error) {
        if (options?.cancellationToken?.cancelled) throw error;
        reportFallback(targetStr, mirror, error);
        return originalDownloadToBuffer(url, options);
      }
    };
  }

  return true;
}

module.exports = {
  installUpdateMirrorExecutor,
  mirrorRequestOptions,
  requestOptionsUrl
};
