import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  BrowserWindow as ElectronBrowserWindow,
  BrowserWindowConstructorOptions,
  IpcMain,
  SaveDialogOptions,
  SaveDialogReturnValue,
  Session
} from 'electron';

export const VIDEO_PRESETS = {
  '4:5': { width: 1080, height: 1350, zoom: 1.5 },
  '1:1': { width: 1080, height: 1080, zoom: 1.35 },
  '16:9': { width: 1920, height: 1080, zoom: 1.5 }
} as const;

export type VideoRatio = keyof typeof VIDEO_PRESETS;

export const VIDEO_FPS = 30;
export const VIDEO_BITRATE = 10_000_000;
export const MAX_RECAP_VIDEO_BYTES = 256 * 1024 * 1024;
export const DEFAULT_VIDEO_TIMEOUT_MS = 180_000;
export const RECAP_VIDEO_PARTITION = 'recap-video-export';

const DEFAULT_VIDEO_BASENAME = 'token-monitor-recap';

export type RecapVideoSenderEvent = {
  sender?: { mainFrame?: unknown };
  senderFrame?: unknown;
};

export type RecapVideoDashboardWindow = {
  webContents: {
    mainFrame?: unknown;
    send: (channel: string, ...args: unknown[]) => void;
  };
  isDestroyed: () => boolean;
  once?: (event: 'closed', listener: () => void) => void;
  removeListener?: (event: 'closed', listener: () => void) => void;
};

export type RecapVideoExportWindow = Pick<
  ElectronBrowserWindow,
  'destroy' | 'isDestroyed' | 'loadFile' | 'on' | 'setContentSize'
> & {
  webContents: {
    mainFrame: unknown;
    setFrameRate: (fps: number) => void;
    setZoomFactor: (factor: number) => void;
    setWindowOpenHandler: (handler: () => { action: 'deny' }) => void;
    send: (channel: string, ...args: unknown[]) => void;
    on: (event: string, listener: (...args: unknown[]) => void) => void;
  };
};

export type RecapVideoFormat = {
  mimeType: string;
  ext: 'mp4' | 'webm';
  filterName: string;
};

export type RecapVideoRequestPayload = {
  snap?: {
    hasData?: unknown;
    rangeId?: unknown;
    chapterIds?: unknown;
  };
  ratio?: unknown;
  light?: unknown;
  hideNames?: unknown;
  showCost?: unknown;
  locale?: unknown;
  currency?: unknown;
  currencyRates?: unknown;
  compactTokenUnits?: unknown;
  vendorColors?: unknown;
  displayFont?: unknown;
  textScale?: unknown;
  mimeType?: unknown;
  defaultName?: unknown;
};

export type RecapVideoExportDeps<TWindow extends RecapVideoDashboardWindow = RecapVideoDashboardWindow> = {
  getDashboardWindow: () => TWindow | null | undefined;
  dialog: { showSaveDialog: (win: TWindow, options: SaveDialogOptions) => Promise<SaveDialogReturnValue> };
  getDownloadsPath: () => string;
  getSession: (partition: string) => Pick<Session, 'setDisplayMediaRequestHandler'>;
  createWindow: (options: BrowserWindowConstructorOptions) => RecapVideoExportWindow;
  videoHtmlPath: string;
  videoPreloadPath: string;
  timeoutMs?: number;
  fps?: number;
  bitrate?: number;
};

export function resolveVideoPreset(rawRatio: unknown): { ratio: VideoRatio; width: number; height: number; zoom: number } {
  const ratio: VideoRatio = rawRatio === '4:5' || rawRatio === '1:1' || rawRatio === '16:9' ? rawRatio : '16:9';
  return { ratio, ...VIDEO_PRESETS[ratio] };
}

export function resolveVideoFormat(rawMimeType: unknown): RecapVideoFormat {
  const normalized = String(rawMimeType || '').trim();
  if (/^video\/mp4(?:\s*;|$)/i.test(normalized)) {
    return { mimeType: normalized, ext: 'mp4', filterName: 'MP4 Video' };
  }
  if (/^video\/webm(?:\s*;|$)/i.test(normalized)) {
    return { mimeType: normalized, ext: 'webm', filterName: 'WebM Video' };
  }
  return { mimeType: '', ext: 'mp4', filterName: 'MP4 Video' };
}

export function sanitizeRecapVideoFilename(rawDefaultName: unknown, ext: 'mp4' | 'webm'): string {
  const rawName = path.basename(String(rawDefaultName || '').trim()).replace(/[^a-zA-Z0-9._-]/g, '-');
  if (!rawName || rawName === '.' || rawName === '..') return `${DEFAULT_VIDEO_BASENAME}.${ext}`;
  const stripped = rawName.replace(/\.(mp4|webm)$/i, '');
  if (!stripped || stripped === '.' || stripped === '..') return `${DEFAULT_VIDEO_BASENAME}.${ext}`;
  return `${stripped}.${ext}`;
}

function sanitizeCurrencyRates(raw: unknown): Record<string, number> | null {
  if (!raw || typeof raw !== 'object') return null;
  const out: Record<string, number> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const code = String(key || '').trim().toUpperCase();
    const rate = Number(value);
    if (/^[A-Z]{3}$/.test(code) && Number.isFinite(rate) && rate > 0) {
      out[code] = rate;
      count += 1;
    }
  }
  return count > 0 ? out : null;
}

function sanitizeVendorColors(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof key === 'string' && typeof value === 'string' && value.length <= 64) {
      out[key] = value;
    }
  }
  return out;
}

function toBytes(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return null;
}

function assertDashboardSender<TWindow extends RecapVideoDashboardWindow>(
  event: RecapVideoSenderEvent,
  getDashboardWindow: () => TWindow | null | undefined
): TWindow {
  const dashboardWindow = getDashboardWindow();
  if (
    !dashboardWindow ||
    dashboardWindow.isDestroyed() ||
    event?.sender !== dashboardWindow.webContents ||
    event?.senderFrame !== event?.sender?.mainFrame
  ) {
    throw new Error('unauthorized-dashboard-sender');
  }
  return dashboardWindow;
}

export function registerDashboardRecapVideoIpc<TWindow extends RecapVideoDashboardWindow>(
  ipcMain: Pick<IpcMain, 'handle'>,
  deps: RecapVideoExportDeps<TWindow>
): { cancelActive: () => void } {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_VIDEO_TIMEOUT_MS;
  const fps = deps.fps ?? VIDEO_FPS;
  const bitrate = deps.bitrate ?? VIDEO_BITRATE;

  type ActiveJob = {
    id: string;
    dashboardWindow: TWindow;
    window: RecapVideoExportWindow | null;
    session: Pick<Session, 'setDisplayMediaRequestHandler'>;
    defaultName: unknown;
    jobData: Record<string, unknown>;
    writingTempPath: string;
    finalizing: boolean;
    canceled: boolean;
    settled: boolean;
    cleaned: boolean;
    timer: ReturnType<typeof setTimeout> | null;
    onDashboardClosed: () => void;
    resolve: (result: { ok: true; canceled: boolean; filePath?: string; ext?: string }) => void;
    reject: (error: Error) => void;
  };

  let active: ActiveJob | null = null;

  function sendProgress(win: TWindow, activeFlag: boolean, progress: number): void {
    if (win.isDestroyed()) return;
    try {
      win.webContents.send('dashboard:videoProgress', { active: activeFlag, progress });
    } catch {}
  }

  function isJobSender(event: RecapVideoSenderEvent, jobId: unknown): jobId is string {
    return Boolean(
      active &&
      active.window &&
      !active.window.isDestroyed() &&
      typeof jobId === 'string' &&
      jobId === active.id &&
      event?.sender === active.window.webContents &&
      event?.senderFrame === active.window.webContents.mainFrame
    );
  }

  function releaseExportWindow(job: ActiveJob): void {
    if (active === job) {
      try {
        job.session.setDisplayMediaRequestHandler(null);
      } catch {}
    }
    if (job.window && !job.window.isDestroyed()) {
      try {
        job.window.destroy();
      } catch {}
    }
    job.window = null;
  }

  function unlinkTempSync(job: ActiveJob): void {
    if (!job.writingTempPath) return;
    try {
      fsSync.unlinkSync(job.writingTempPath);
    } catch {}
  }

  function cleanupJob(job: ActiveJob): void {
    if (job.cleaned) return;
    job.cleaned = true;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    try {
      job.dashboardWindow.removeListener?.('closed', job.onDashboardClosed);
    } catch {}
    releaseExportWindow(job);
    unlinkTempSync(job);
    if (active === job) active = null;
    sendProgress(job.dashboardWindow, false, 0);
  }

  function settleCancel(job: ActiveJob): boolean {
    if (job.settled) return false;
    job.canceled = true;
    job.settled = true;
    if (job.window && !job.window.isDestroyed()) {
      try {
        job.window.webContents.send('recapVideo:cancel', { id: job.id });
      } catch {}
    }
    cleanupJob(job);
    job.resolve({ ok: true, canceled: true });
    return true;
  }

  function settleFail(job: ActiveJob, code: string): void {
    if (job.settled) return;
    job.settled = true;
    cleanupJob(job);
    job.reject(new Error(code || 'recap-video-failed'));
  }

  ipcMain.handle('recapVideo:getJob', async (event) => {
    if (
      !active ||
      !active.window ||
      active.window.isDestroyed() ||
      event?.sender !== active.window.webContents ||
      event?.senderFrame !== active.window.webContents.mainFrame
    ) {
      throw new Error('unauthorized-video-worker');
    }
    return active.jobData;
  });

  ipcMain.handle('recapVideo:progress', async (event, payload: { id?: unknown; progress?: unknown } | undefined) => {
    if (!active || !isJobSender(event, payload?.id) || active.finalizing || active.settled || active.canceled) {
      return { ok: false };
    }
    const value = Number(payload?.progress);
    const clamped = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
    sendProgress(active.dashboardWindow, true, clamped);
    return { ok: true };
  });

  ipcMain.handle('recapVideo:done', async (event, payload: { id?: unknown; ext?: unknown; data?: unknown } | undefined) => {
    const job = active;
    if (!job || !isJobSender(event, payload?.id) || job.finalizing || job.settled || job.canceled) {
      return { ok: false };
    }
    const bytes = toBytes(payload?.data);
    if (!bytes || bytes.byteLength <= 0) {
      settleFail(job, 'empty-recap-video');
      return { ok: false };
    }
    if (bytes.byteLength > MAX_RECAP_VIDEO_BYTES) {
      settleFail(job, 'recap-video-too-large');
      return { ok: false };
    }

    job.finalizing = true;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    releaseExportWindow(job);

    if (job.dashboardWindow.isDestroyed()) {
      settleCancel(job);
      return { ok: true };
    }

    const actualExt: 'mp4' | 'webm' = payload?.ext === 'webm' ? 'webm' : 'mp4';
    const filterName = actualExt === 'webm' ? 'WebM Video' : 'MP4 Video';

    try {
      const defaultPath = path.join(deps.getDownloadsPath(), sanitizeRecapVideoFilename(job.defaultName, actualExt));
      const result = await deps.dialog.showSaveDialog(job.dashboardWindow, {
        defaultPath,
        filters: [{ name: filterName, extensions: [actualExt] }]
      });
      if (job.canceled || job.settled) return { ok: false };
      if (result.canceled || !result.filePath) {
        settleCancel(job);
        return { ok: true };
      }
      const dataBuffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      // Preserve an existing regular file's permissions on atomic overwrite; new files follow the OS umask.
      let existingMode: number | undefined;
      try {
        const existing = await fs.lstat(result.filePath);
        if (existing.isFile()) existingMode = existing.mode & 0o777;
      } catch {}
      // Write to a sibling temp file first so quitting mid-write never truncates the destination.
      const siblingTemp = path.join(path.dirname(result.filePath), `.token-monitor-recap-${job.id}.tmp`);
      job.writingTempPath = siblingTemp;
      try {
        await fs.writeFile(siblingTemp, dataBuffer, existingMode !== undefined ? { mode: existingMode } : undefined);
      } catch (writeErr) {
        try { fsSync.unlinkSync(siblingTemp); } catch {}
        job.writingTempPath = '';
        throw writeErr;
      }
      if (job.canceled || job.settled) {
        try { fsSync.unlinkSync(siblingTemp); } catch {}
        job.writingTempPath = '';
        return { ok: false };
      }
      // Non-cancellable commit point: rename replaces destination atomically and cannot race with cancel.
      job.settled = true;
      await fs.rename(siblingTemp, result.filePath);
      job.writingTempPath = '';
      cleanupJob(job);
      job.resolve({ ok: true, canceled: false, filePath: result.filePath, ext: actualExt });
      return { ok: true };
    } catch (err) {
      if (job.canceled) return { ok: false };
      console.warn('[recap-video] save failed:', err instanceof Error ? err.message : String(err));
      job.settled = true;
      cleanupJob(job);
      job.reject(new Error('recap-video-save-failed'));
      return { ok: false };
    }
  });

  ipcMain.handle('recapVideo:fail', async (event, payload: { id?: unknown; code?: unknown } | undefined) => {
    const job = active;
    if (!job || !isJobSender(event, payload?.id) || job.finalizing || job.settled) return { ok: false };
    settleFail(job, typeof payload?.code === 'string' ? payload.code : 'recap-video-failed');
    return { ok: true };
  });

  ipcMain.handle('dashboard:cancelVideo', async (event) => {
    assertDashboardSender(event, deps.getDashboardWindow);
    if (!active || active.settled) return { ok: true, canceled: false };
    return { ok: true, canceled: settleCancel(active) };
  });

  ipcMain.handle('dashboard:saveVideo', async (event, payload: RecapVideoRequestPayload | undefined) => {
    const dashboardWindow = assertDashboardSender(event, deps.getDashboardWindow);
    if (active) throw new Error('recap-video-in-progress');

    const snap = payload?.snap;
    if (!snap || snap.hasData !== true || !Array.isArray(snap.chapterIds) || snap.chapterIds.length === 0) {
      throw new Error('invalid-recap-video-payload');
    }

    const preset = resolveVideoPreset(payload?.ratio);
    const format = resolveVideoFormat(payload?.mimeType);
    const light = payload?.light === true;
    const hideNames = payload?.hideNames === true;
    const showCost = payload?.showCost !== false;
    const jobId = crypto.randomBytes(12).toString('hex');
    const exportSession = deps.getSession(RECAP_VIDEO_PARTITION);

    return new Promise((resolve, reject) => {
      const onDashboardClosed = () => {
        if (active?.id === jobId) settleCancel(active);
      };

      const job: ActiveJob = {
        id: jobId,
        dashboardWindow,
        window: null,
        session: exportSession,
        defaultName: payload?.defaultName,
        jobData: {
          id: jobId,
          snap,
          ratio: preset.ratio,
          width: preset.width,
          height: preset.height,
          zoom: preset.zoom,
          fps,
          bitrate,
          maxBytes: MAX_RECAP_VIDEO_BYTES,
          light,
          hideNames,
          showCost,
          locale: typeof payload?.locale === 'string' && payload.locale ? payload.locale : 'en',
          currency: typeof payload?.currency === 'string' && payload.currency ? payload.currency : 'USD',
          currencyRates: sanitizeCurrencyRates(payload?.currencyRates),
          compactTokenUnits: typeof payload?.compactTokenUnits === 'string' && payload.compactTokenUnits ? payload.compactTokenUnits : 'western',
          vendorColors: sanitizeVendorColors(payload?.vendorColors),
          displayFont: typeof payload?.displayFont === 'string' ? payload.displayFont : '',
          textScale: Number.isFinite(Number(payload?.textScale)) ? Math.max(0.75, Math.min(1.5, Number(payload?.textScale))) : 1,
          mimeType: format.mimeType
        },
        writingTempPath: '',
        finalizing: false,
        canceled: false,
        settled: false,
        cleaned: false,
        timer: null,
        onDashboardClosed,
        resolve,
        reject
      };

      active = job;
      sendProgress(dashboardWindow, true, 0);
      dashboardWindow.once?.('closed', onDashboardClosed);

      job.timer = setTimeout(() => {
        if (active === job && !job.finalizing && !job.settled) settleFail(job, 'recap-video-timeout');
      }, timeoutMs);
      job.timer.unref?.();

      try {
        const exportWin = deps.createWindow({
          width: preset.width,
          height: preset.height,
          useContentSize: true,
          enableLargerThanScreen: true,
          show: false,
          backgroundColor: light ? '#f7f7f5' : '#0e1013',
          webPreferences: {
            offscreen: true,
            backgroundThrottling: false,
            contextIsolation: true,
            nodeIntegration: false,
            zoomFactor: preset.zoom,
            session: exportSession as Session,
            preload: deps.videoPreloadPath
          }
        });
        job.window = exportWin;
        exportWin.setContentSize(preset.width, preset.height);
        exportWin.webContents.setFrameRate(fps);
        exportWin.webContents.on('paint', () => {});
        exportWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        exportWin.webContents.on('will-navigate', (navEvent: unknown) => {
          (navEvent as { preventDefault?: () => void })?.preventDefault?.();
        });
        exportWin.webContents.on('render-process-gone', () => {
          if (active === job && !job.finalizing && !job.settled) settleFail(job, 'recap-video-renderer-gone');
        });
        exportWin.on('closed', () => {
          if (active === job && !job.finalizing && !job.settled) settleFail(job, 'recap-video-window-closed');
        });
        exportSession.setDisplayMediaRequestHandler((request, callback) => {
          if (
            active === job &&
            job.window &&
            !job.window.isDestroyed() &&
            request.frame === job.window.webContents.mainFrame
          ) {
            callback({ video: job.window.webContents.mainFrame as never });
          } else {
            callback(null as never);
          }
        });
        void exportWin.loadFile(deps.videoHtmlPath).then(() => {
          if (active !== job || job.finalizing || job.settled || !job.window || job.window.isDestroyed()) return;
          job.window.webContents.setZoomFactor(preset.zoom);
        }).catch(() => {
          if (active === job && !job.finalizing && !job.settled) settleFail(job, 'recap-video-load-failed');
        });
      } catch {
        settleFail(job, 'recap-video-init-failed');
      }
    });
  });

  return {
    cancelActive() {
      if (active) settleCancel(active);
    }
  };
}
