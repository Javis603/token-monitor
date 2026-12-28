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
  /** @type {(() => void) | null} */
  let cancelAttempt = null;
  /** @type {MediaStream | null} */
  let stream = null;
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

  /**
   * Attempts one MediaRecorder codec candidate. If the encoder fails to
   * initialize (synchronously on construct/start, or asynchronously via
   * onerror before any chunk is emitted), returns `{ retry: true }` so the
   * caller can move to the next supported candidate cleanly.
   * @param {MediaStream} mediaStream
   * @param {string} mimeType
   * @param {number} bitrate
   * @param {string} jobId
   * @param {(onComplete: () => void) => void} beginPlayback
   * @param {() => void} stopPlayback
   */
  async function attemptCodec(mediaStream, mimeType, bitrate, jobId, beginPlayback, stopPlayback) {
    /** @type {MediaRecorder} */
    let candidate;
    try {
      candidate = new MediaRecorder(mediaStream, { mimeType, videoBitsPerSecond: bitrate });
    } catch {
      return { retry: true, ext: '' };
    }
    recorder = candidate;

    let receivedChunk = false;
    let discarded = false;
    let chunkFailed = false;
    let chunkChain = Promise.resolve();

    /** @type {(value: { retry: boolean, ext: string }) => void} */
    let settleAttempt = () => {};
    /** @type {(err: Error) => void} */
    let failAttempt = () => {};
    let settled = false;
    /** @param {{ retry: boolean, ext: string }} value */
    const finish = (value) => {
      if (settled) return;
      settled = true;
      settleAttempt(value);
    };
    /** @param {Error} err */
    const fail = (err) => {
      if (settled) return;
      settled = true;
      failAttempt(err);
    };

    const outcome = new Promise((resolve, reject) => {
      settleAttempt = resolve;
      failAttempt = reject;
    });

    candidate.ondataavailable = (event) => {
      if (canceled || discarded || chunkFailed || !event.data || event.data.size === 0) return;
      receivedChunk = true;
      const blob = event.data;
      chunkChain = chunkChain.then(async () => {
        if (canceled || discarded || chunkFailed) return;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (canceled || discarded || chunkFailed) return;
        const res = await bridge.chunk(jobId, bytes);
        if (!res?.ok) {
          chunkFailed = true;
          fail(new Error('recap-video-chunk-failed'));
        }
      }).catch((err) => {
        if (discarded) return;
        chunkFailed = true;
        fail(err instanceof Error ? err : new Error('recap-video-chunk-failed'));
      });
    };

    /** @type {() => void} */
    let resolveStop = () => {};
    const stopped = new Promise((resolve) => { resolveStop = () => resolve(undefined); });
    candidate.onstop = () => {
      resolveStop();
      if (canceled) finish({ retry: false, ext: '' });
    };
    cancelAttempt = () => finish({ retry: false, ext: '' });

    candidate.onerror = () => {
      if (canceled) {
        discarded = true;
        candidate.ondataavailable = null;
        finish({ retry: false, ext: '' });
        return;
      }
      if (!receivedChunk) {
        discarded = true;
        candidate.ondataavailable = null;
        stopPlayback();
        if (candidate.state !== 'inactive') {
          try { candidate.stop(); } catch (_) {}
        }
        finish({ retry: true, ext: '' });
        return;
      }
      fail(new Error('recap-video-recorder-error'));
    };

    try {
      candidate.start(250);
    } catch {
      recorder = null;
      return { retry: true, ext: '' };
    }

    beginPlayback(async () => {
      if (settled || canceled) return;
      if (candidate.state !== 'inactive') {
        try { candidate.stop(); } catch (_) {}
      }
      await stopped;
      await chunkChain;
      if (canceled || chunkFailed) {
        finish({ retry: false, ext: '' });
        return;
      }
      if (!receivedChunk) {
        finish({ retry: true, ext: '' });
        return;
      }
      const ext = mimeType.toLowerCase().startsWith('video/webm') ? 'webm' : 'mp4';
      finish({ retry: false, ext });
    });

    const result = await outcome;
    if (result.retry) {
      discarded = true;
      candidate.ondataavailable = null;
      stopPlayback();
      if (candidate.state !== 'inactive') {
        try { candidate.stop(); } catch (_) {}
      }
      await Promise.race([stopped, new Promise((r) => setTimeout(r, 200))]);
      await chunkChain.catch(() => {});
    }
    recorder = null;
    cancelAttempt = null;
    return result;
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
      cancelAttempt?.();
      stopTracks();
    });

    try {
      applySurface(job);
      if (document.fonts?.ready) await document.fonts.ready;

      const locale = job.locale || 'en';
      const currency = job.currency || 'USD';
      const units = job.compactTokenUnits || 'western';
      const vendorColors = job.vendorColors || {};

      if (job.currencyRates && currencyApi?.configureRates) {
        currencyApi.configureRates(job.currencyRates);
      }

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

      const candidates = viewApi.listVideoMimeTypes(
        (/** @type {string} */ type) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type),
        job.mimeType
      );
      if (!candidates.length) throw new Error('recap-video-unsupported-codec');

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

      /** @type {(() => void) | null} */
      let onPlaybackComplete = null;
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
          onComplete: () => {
            const cb = onPlaybackComplete;
            onPlaybackComplete = null;
            cb?.();
          }
        }
      });

      let recordedExt = '';
      for (const mimeType of candidates) {
        if (canceled) break;
        const result = await attemptCodec(
          stream,
          mimeType,
          job.bitrate || 10_000_000,
          jobId,
          (onComplete) => {
            onPlaybackComplete = onComplete;
            controller.startRecordedSnapshot(job.snap, { locale });
            controller.setActive(true);
          },
          () => {
            onPlaybackComplete = null;
            controller.setActive(false);
          }
        );
        if (!result.retry) {
          recordedExt = result.ext;
          break;
        }
      }

      stopTracks();
      if (canceled) return;
      if (!recordedExt) throw new Error('recap-video-unsupported-codec');

      reportProgress(jobId, 1);
      await bridge.done(jobId, recordedExt);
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
