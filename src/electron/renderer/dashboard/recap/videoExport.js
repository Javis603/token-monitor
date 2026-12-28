// @ts-check
'use strict';

(function runRecapVideoExport() {
  /** @type {any} */
  const win = window;
  const bridge = win.tokenMonitorRecapVideo;
  const viewApi = win.TokenMonitorRecapView;
  const i18nApi = win.TokenMonitorI18n;
  const currencyApi = win.TokenMonitorCurrency;
  const compactTokenApi = win.TokenMonitorCompactTokens;
  const compactMoneyApi = win.TokenMonitorCompactMoney;
  const clientCatalog = win.TokenMonitorClientCatalog;
  const vendorPresentation = win.TokenMonitorVendorPresentation;
  const container = document.getElementById('recapExportPane');

  if (!bridge || !viewApi || !container) return;

  let canceled = false;
  /** @type {MediaRecorder | null} */
  let recorder = null;
  /** @type {MediaStream | null} */
  let stream = null;
  let chunkChain = Promise.resolve();
  let lastProgressAt = 0;
  let lastProgressPct = -1;

  /** @param {string} id @param {number} progress */
  function reportProgress(id, progress) {
    const pct = Math.round(progress * 100);
    const now = performance.now();
    if (pct === lastProgressPct && now - lastProgressAt < 400) return;
    lastProgressPct = pct;
    lastProgressAt = now;
    void bridge.progress(id, progress).catch(() => {});
  }

  /** @param {number} ms */
  function formatDurationCompact(ms) {
    const totalMinutes = Math.max(0, Math.round(Number(ms || 0) / 60000));
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours > 0) return `${hours}h ${minutes}m`;
    if (minutes > 0) return `${minutes}m`;
    return '0m';
  }

  /** @param {string} id */
  function clientDisplayLabel(id) {
    if (clientCatalog?.clientDisplayLabel) return clientCatalog.clientDisplayLabel(id);
    if (clientCatalog?.CLIENT_LABELS?.[id]) return clientCatalog.CLIENT_LABELS[id];
    return String(id || '');
  }

  /** @param {any} job */
  function applySurface(job) {
    const root = document.documentElement;
    const light = job.light === true;
    root.dataset.recapSurface = light ? 'light' : 'dark';
    root.lang = job.locale || 'en';
    root.style.setProperty('--ui-text-scale', String(job.textScale || 1));
    if (job.displayFont) root.style.setProperty('--display-font', job.displayFont);
  }

  function stopTracks() {
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch (_) {}
      }
      stream = null;
    }
  }

  async function main() {
    const job = await bridge.getJob();
    const jobId = job.id;

    bridge.onCancel((/** @type {any} */ payload) => {
      if (payload?.id && payload.id !== jobId) return;
      canceled = true;
      if (recorder && recorder.state !== 'inactive') {
        try { recorder.stop(); } catch (_) {}
      }
      stopTracks();
    });

    try {
      applySurface(job);
      if (document.fonts?.ready) await document.fonts.ready;

      const locale = job.locale || 'en';
      const currency = job.currency || 'USD';
      const units = job.compactTokenUnits || 'western';
      const vendorColors = job.vendorColors || {};

      /** @param {string} key @param {Record<string, unknown>} [vars] */
      const t = (key, vars) => (i18nApi?.translate ? i18nApi.translate(locale, key, vars) : key);
      /** @param {number} value */
      const formatTokens = (value) => compactTokenApi.formatCompactTokens(value, units, locale);
      /** @param {number} usd */
      const formatCost = (usd) => {
        const amount = currencyApi.convertUsd(usd, currency);
        const whole = amount >= 100 && amount < compactTokenApi.compactTokenUnitThreshold(units, locale);
        return compactMoneyApi.formatCompactCurrencyFromUsd(usd, currency, units, locale, whole ? { fractionDigits: 0 } : {});
      };
      /** @param {number} usd @param {number} finalUsd */
      const formatCostInFull = (usd, finalUsd) => {
        const whole = currencyApi.convertUsd(finalUsd, currency) >= 100;
        return currencyApi.formatCurrencyAmount(currencyApi.convertUsd(usd, currency), currency, whole ? 0 : undefined);
      };

      const picked = viewApi.pickVideoMimeType((/** @type {string} */ type) =>
        typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type)
      );
      const mimeType = (job.mimeType && typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(job.mimeType))
        ? job.mimeType
        : picked.mimeType;
      if (!mimeType) throw new Error('recap-video-unsupported-codec');
      const ext = mimeType.toLowerCase().startsWith('video/mp4') ? 'mp4' : 'webm';

      stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: job.width, max: job.width },
          height: { ideal: job.height, max: job.height },
          frameRate: { ideal: job.fps, max: job.fps }
        },
        audio: false
      });

      if (canceled) {
        stopTracks();
        return;
      }

      /** @type {() => void} */
      let resolveComplete = () => {};
      /** @type {(err: Error) => void} */
      let rejectComplete = () => {};
      const playbackFinished = new Promise((resolve, reject) => {
        resolveComplete = () => resolve(undefined);
        rejectComplete = reject;
      });

      const controller = viewApi.createRecapController({
        container,
        t,
        getTodayKey: () => job.snap?.endDate || new Date().toISOString().slice(0, 10),
        formatTokens,
        formatDuration: formatDurationCompact,
        formatCost,
        formatCostInFull,
        clientLabel: clientDisplayLabel,
        clientIcon: (/** @type {string} */ id) => (vendorPresentation?.ROW_ICON_MASKS?.[id] ? `row-icon-${id}` : ''),
        vendorColor: (/** @type {string} */ id) => vendorColors[id] || '#73bdf5',
        reduceMotion: () => false,
        record: {
          hideNames: job.hideNames === true,
          onProgress: (/** @type {number} */ p) => {
            if (!canceled) reportProgress(jobId, p);
          },
          onComplete: () => resolveComplete()
        }
      });

      let chunkFailed = false;
      recorder = new MediaRecorder(stream, {
        mimeType,
        videoBitsPerSecond: job.bitrate || 10_000_000
      });

      recorder.ondataavailable = (event) => {
        if (canceled || chunkFailed || !event.data || event.data.size === 0) return;
        const blob = event.data;
        chunkChain = chunkChain.then(async () => {
          if (canceled || chunkFailed) return;
          const bytes = new Uint8Array(await blob.arrayBuffer());
          const res = await bridge.chunk(jobId, bytes);
          if (!res?.ok) {
            chunkFailed = true;
            rejectComplete(new Error('recap-video-chunk-failed'));
          }
        }).catch((err) => {
          chunkFailed = true;
          rejectComplete(err instanceof Error ? err : new Error('recap-video-chunk-failed'));
        });
      };

      const recorderStopped = new Promise((resolve, reject) => {
        if (!recorder) { resolve(undefined); return; }
        recorder.onstop = () => resolve(undefined);
        recorder.onerror = () => reject(new Error('recap-video-recorder-error'));
      });

      recorder.start(250);

      controller.startRecordedSnapshot(job.snap, { locale });
      controller.setActive(true);

      await playbackFinished;
      if (canceled) {
        stopTracks();
        return;
      }

      if (recorder.state !== 'inactive') {
        recorder.stop();
      }
      await recorderStopped;
      stopTracks();
      await chunkChain;
      if (canceled || chunkFailed) return;

      reportProgress(jobId, 1);
      await bridge.done(jobId, ext);
    } catch (error) {
      stopTracks();
      if (!canceled) {
        const code = error instanceof Error && error.message ? error.message : 'recap-video-failed';
        await bridge.fail(jobId, code).catch(() => {});
      }
    }
  }

  void main();
})();
