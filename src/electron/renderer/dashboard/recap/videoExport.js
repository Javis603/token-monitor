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
    root.dataset.reduceMotion = 'off';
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
   * Concatenates recorded Blob chunks into one contiguous byte buffer.
   * @param {Blob[]} chunks
   */
  async function concatChunks(chunks) {
    const parts = await Promise.all(chunks.map((blob) => blob.arrayBuffer()));
    let total = 0;
    for (const part of parts) total += part.byteLength;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(new Uint8Array(part), offset);
      offset += part.byteLength;
    }
    return out;
  }

  /**
   * Attempts one MediaRecorder codec candidate in memory. If the encoder fails
   * to initialize (synchronously or via onerror/onstop before emitting any
   * chunk), discards its buffer and returns `{ retry: true }`.
   * @param {MediaStream} mediaStream
   * @param {string} mimeType
   * @param {number} bitrate
   * @param {number} maxBytes
   * @param {(onComplete: () => void) => void} beginPlayback
   * @param {() => void} stopPlayback
   */
  async function attemptCodec(mediaStream, mimeType, bitrate, maxBytes, beginPlayback, stopPlayback) {
    /** @type {MediaRecorder} */
    let candidate;
    try {
      candidate = new MediaRecorder(mediaStream, { mimeType, videoBitsPerSecond: bitrate });
    } catch {
      return { retry: true, ext: '', bytes: null };
    }
    recorder = candidate;

    /** @type {Blob[]} */
    const chunks = [];
    let totalBytes = 0;
    let discarded = false;
    let stopRequested = false;
    let settled = false;

    /** @type {(value: { retry: boolean, ext: string, bytes: Uint8Array | null }) => void} */
    let settleAttempt = () => {};
    /** @type {(err: Error) => void} */
    let failAttempt = () => {};
    /** @param {{ retry: boolean, ext: string, bytes: Uint8Array | null }} value */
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

    /** @type {() => void} */
    let resolveStop = () => {};
    const stopped = new Promise((resolve) => { resolveStop = () => resolve(undefined); });
    const requestStop = () => {
      stopRequested = true;
      if (candidate.state !== 'inactive') {
        try { candidate.stop(); } catch (_) {}
      }
    };

    candidate.ondataavailable = (event) => {
      if (canceled || discarded || !event.data || event.data.size === 0) return;
      totalBytes += event.data.size;
      if (totalBytes > maxBytes) {
        discarded = true;
        candidate.ondataavailable = null;
        stopPlayback();
        requestStop();
        fail(new Error('recap-video-too-large'));
        return;
      }
      chunks.push(event.data);
    };

    candidate.onstop = () => {
      resolveStop();
      if (canceled) {
        finish({ retry: false, ext: '', bytes: null });
        return;
      }
      if (discarded || stopRequested) return;
      stopPlayback();
      if (chunks.length === 0) {
        discarded = true;
        candidate.ondataavailable = null;
        finish({ retry: true, ext: '', bytes: null });
        return;
      }
      fail(new Error('recap-video-stopped-unexpectedly'));
    };

    cancelAttempt = () => {
      stopRequested = true;
      finish({ retry: false, ext: '', bytes: null });
    };

    candidate.onerror = () => {
      if (canceled) {
        discarded = true;
        candidate.ondataavailable = null;
        finish({ retry: false, ext: '', bytes: null });
        return;
      }
      if (chunks.length === 0) {
        discarded = true;
        candidate.ondataavailable = null;
        stopPlayback();
        requestStop();
        finish({ retry: true, ext: '', bytes: null });
        return;
      }
      fail(new Error('recap-video-recorder-error'));
    };

    try {
      candidate.start(250);
    } catch {
      recorder = null;
      cancelAttempt = null;
      return { retry: true, ext: '', bytes: null };
    }

    beginPlayback(async () => {
      try {
        if (settled || canceled) return;
        requestStop();
        await stopped;
        if (settled || canceled || discarded) {
          finish({ retry: false, ext: '', bytes: null });
          return;
        }
        if (chunks.length === 0) {
          finish({ retry: true, ext: '', bytes: null });
          return;
        }
        const bytes = await concatChunks(chunks);
        if (settled || canceled || discarded) {
          finish({ retry: false, ext: '', bytes: null });
          return;
        }
        const ext = mimeType.toLowerCase().startsWith('video/webm') ? 'webm' : 'mp4';
        finish({ retry: false, ext, bytes });
      } catch {
        fail(new Error('recap-video-read-failed'));
      }
    });

    const result = await outcome;
    if (result.retry) {
      discarded = true;
      candidate.ondataavailable = null;
      stopPlayback();
      requestStop();
      await Promise.race([stopped, new Promise((r) => setTimeout(r, 200))]);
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
      cancelAttempt?.();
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
      const maxBytes = Number(job.maxBytes) || 256 * 1024 * 1024;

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
          fps: job.fps,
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
      /** @type {Uint8Array | null} */
      let recordedBytes = null;
      for (const mimeType of candidates) {
        if (canceled) break;
        const result = await attemptCodec(
          stream,
          mimeType,
          job.bitrate || 10_000_000,
          maxBytes,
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
          recordedBytes = result.bytes;
          break;
        }
      }

      stopTracks();
      if (canceled) return;
      if (!recordedExt || !recordedBytes || recordedBytes.byteLength === 0) {
        throw new Error('recap-video-unsupported-codec');
      }

      reportProgress(jobId, 1);
      await bridge.done(jobId, recordedExt, recordedBytes);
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
