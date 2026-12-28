import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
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
  tempDir?: () => string;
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

export function alignVideoTargetExtension(targetPath: string, actualExt: 'mp4' | 'webm'): string {
  const currentExt = path.extname(targetPath).toLowerCase();
  const desired = `.${actualExt}`;
  if (currentExt === desired) return targetPath;
  if (currentExt === '.mp4' || currentExt === '.webm') {
    return `${targetPath.slice(0, -currentExt.length)}${desired}`;
  }
  return `${targetPath}${desired}`;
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

async function moveFile(source: string, target: string): Promise<void> {
  try {
    await fs.rename(source, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== 'EXDEV') throw error;
    await fs.copyFile(source, target);
    await fs.unlink(source).catch(() => {});
  }
}

async function moveFileNoClobber(source: string, target: string): Promise<'moved' | 'exists'> {
  try {
    await fs.copyFile(source, target, fs.constants.COPYFILE_EXCL);
    await fs.unlink(source).catch(() => {});
    return 'moved';
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') return 'exists';
    throw error;
  }
}

export function registerDashboardRecapVideoIpc<TWindow extends RecapVideoDashboardWindow>(
  ipcMain: Pick<IpcMain, 'handle'>,
  deps: RecapVideoExportDeps<TWindow>
): { cancelActive: () => void } {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_VIDEO_TIMEOUT_MS;
  const fps = deps.fps ?? VIDEO_FPS;
  const bitrate = deps.bitrate ?? VIDEO_BITRATE;
  const tempDir = deps.tempDir ?? (() => os.tmpdir());

  type ActiveJob = {
    id: string;
    dashboardWindow: TWindow;
    window: RecapVideoExportWindow | null;
    session: Pick<Session, 'setDisplayMediaRequestHandler'>;
    jobData: Record<string, unknown>;
    tempPath: string;
    targetPath: string;
    fileHandle: fs.FileHandle | null;
    totalBytes: number;
    writeChain: Promise<void>;
    canceled: boolean;
    settled: boolean;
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

  async function cleanupJob(job: ActiveJob, keepTarget: boolean): Promise<void> {
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    try {
      job.dashboardWindow.removeListener?.('closed', job.onDashboardClosed);
    } catch {}
    try {
      job.session.setDisplayMediaRequestHandler(null);
    } catch {}
    if (job.window && !job.window.isDestroyed()) {
      try {
        job.window.destroy();
      } catch {}
    }
    job.window = null;
    if (job.fileHandle) {
      const handle = job.fileHandle;
      job.fileHandle = null;
      await handle.close().catch(() => {});
    }
    if (!keepTarget) {
      await fs.unlink(job.tempPath).catch(() => {});
    }
    if (active === job) active = null;
    sendProgress(job.dashboardWindow, false, 0);
  }

  function settleCancel(job: ActiveJob): void {
    if (job.settled) return;
    job.canceled = true;
    job.settled = true;
    if (job.window && !job.window.isDestroyed()) {
      try {
        job.window.webContents.send('recapVideo:cancel', { id: job.id });
      } catch {}
    }
    void cleanupJob(job, false).finally(() => {
      job.resolve({ ok: true, canceled: true });
    });
  }

  function settleFail(job: ActiveJob, code: string): void {
    if (job.settled) return;
    job.settled = true;
    void cleanupJob(job, false).finally(() => {
      job.reject(new Error(code || 'recap-video-failed'));
    });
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
    if (!active || !isJobSender(event, payload?.id) || active.settled) return { ok: false };
    const value = Number(payload?.progress);
    const clamped = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
    sendProgress(active.dashboardWindow, true, clamped);
    return { ok: true };
  });

  ipcMain.handle('recapVideo:chunk', async (event, payload: { id?: unknown; data?: unknown } | undefined) => {
    const job = active;
    if (!job || !isJobSender(event, payload?.id) || job.settled || job.canceled) {
      return { ok: false };
    }
    const raw = payload?.data;
    const chunk = raw instanceof Uint8Array
      ? raw
      : ArrayBuffer.isView(raw)
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : raw instanceof ArrayBuffer
          ? new Uint8Array(raw)
          : null;
    if (!chunk || chunk.byteLength === 0) return { ok: true };
    if (job.totalBytes + chunk.byteLength > MAX_RECAP_VIDEO_BYTES) {
      settleFail(job, 'recap-video-too-large');
      return { ok: false };
    }
    job.totalBytes += chunk.byteLength;
    const copy = Buffer.from(chunk);
    job.writeChain = job.writeChain.then(async () => {
      if (job.settled || job.canceled || !job.fileHandle) return;
      await job.fileHandle.write(copy);
    });
    try {
      await job.writeChain;
      return { ok: true };
    } catch {
      settleFail(job, 'recap-video-write-failed');
      return { ok: false };
    }
  });

  ipcMain.handle('recapVideo:done', async (event, payload: { id?: unknown; ext?: unknown } | undefined) => {
    const job = active;
    if (!job || !isJobSender(event, payload?.id) || job.settled || job.canceled) {
      return { ok: false };
    }
    job.settled = true;
    try {
      await job.writeChain;
      if (job.fileHandle) {
        const handle = job.fileHandle;
        job.fileHandle = null;
        await handle.close();
      }
      if (job.totalBytes <= 0) {
        await cleanupJob(job, false);
        job.reject(new Error('empty-recap-video'));
        return { ok: false };
      }
      const actualExt: 'mp4' | 'webm' = payload?.ext === 'webm'
        ? 'webm'
        : payload?.ext === 'mp4'
          ? 'mp4'
          : (path.extname(job.targetPath).toLowerCase() === '.webm' ? 'webm' : 'mp4');
      let finalPath = alignVideoTargetExtension(job.targetPath, actualExt);
      if (finalPath === job.targetPath) {
        await moveFile(job.tempPath, finalPath);
      } else {
        const moved = await moveFileNoClobber(job.tempPath, finalPath);
        if (moved === 'exists') {
          if (job.dashboardWindow.isDestroyed()) {
            await cleanupJob(job, false);
            job.resolve({ ok: true, canceled: true });
            return { ok: true };
          }
          const confirm = await deps.dialog.showSaveDialog(job.dashboardWindow, {
            defaultPath: finalPath,
            filters: [{ name: actualExt === 'webm' ? 'WebM Video' : 'MP4 Video', extensions: [actualExt] }]
          });
          if (confirm.canceled || !confirm.filePath) {
            await cleanupJob(job, false);
            job.resolve({ ok: true, canceled: true });
            return { ok: true };
          }
          finalPath = confirm.filePath;
          await moveFile(job.tempPath, finalPath);
        }
      }
      await cleanupJob(job, true);
      job.resolve({ ok: true, canceled: false, filePath: finalPath, ext: actualExt });
      return { ok: true };
    } catch {
      await cleanupJob(job, false);
      job.reject(new Error('recap-video-save-failed'));
      return { ok: false };
    }
  });

  ipcMain.handle('recapVideo:fail', async (event, payload: { id?: unknown; code?: unknown } | undefined) => {
    const job = active;
    if (!job || !isJobSender(event, payload?.id) || job.settled) return { ok: false };
    settleFail(job, typeof payload?.code === 'string' ? payload.code : 'recap-video-failed');
    return { ok: true };
  });

  ipcMain.handle('dashboard:cancelVideo', async (event) => {
    assertDashboardSender(event, deps.getDashboardWindow);
    if (!active) return { ok: true, canceled: false };
    settleCancel(active);
    return { ok: true, canceled: true };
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
    const defaultFilename = sanitizeRecapVideoFilename(payload?.defaultName, format.ext);
    const defaultPath = path.join(deps.getDownloadsPath(), defaultFilename);

    const dialogResult = await deps.dialog.showSaveDialog(dashboardWindow, {
      defaultPath,
      filters: [{ name: format.filterName, extensions: [format.ext] }]
    });
    if (dialogResult.canceled || !dialogResult.filePath) {
      return { ok: true, canceled: true };
    }
    if (active) throw new Error('recap-video-in-progress');
    if (dashboardWindow.isDestroyed()) return { ok: true, canceled: true };

    const jobId = crypto.randomBytes(12).toString('hex');
    const tempPath = path.join(tempDir(), `token-monitor-recap-${jobId}.${format.ext}`);
    const fileHandle = await fs.open(tempPath, 'w');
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
        jobData: {
          id: jobId,
          snap,
          ratio: preset.ratio,
          width: preset.width,
          height: preset.height,
          zoom: preset.zoom,
          fps,
          bitrate,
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
        tempPath,
        targetPath: dialogResult.filePath,
        fileHandle,
        totalBytes: 0,
        writeChain: Promise.resolve(),
        canceled: false,
        settled: false,
        timer: null,
        onDashboardClosed,
        resolve,
        reject
      };

      active = job;
      sendProgress(dashboardWindow, true, 0);
      dashboardWindow.once?.('closed', onDashboardClosed);

      job.timer = setTimeout(() => {
        if (active === job && !job.settled) settleFail(job, 'recap-video-timeout');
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
          if (active === job && !job.settled) settleFail(job, 'recap-video-renderer-gone');
        });
        exportWin.on('closed', () => {
          if (active === job && !job.settled) settleFail(job, 'recap-video-window-closed');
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
            callback({});
          }
        });
        void exportWin.loadFile(deps.videoHtmlPath).then(() => {
          if (active !== job || job.settled || !job.window || job.window.isDestroyed()) return;
          job.window.webContents.setZoomFactor(preset.zoom);
        }).catch(() => {
          if (active === job && !job.settled) settleFail(job, 'recap-video-load-failed');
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
