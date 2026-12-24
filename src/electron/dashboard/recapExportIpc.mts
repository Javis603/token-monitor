import fs from 'node:fs/promises';
import path from 'node:path';
import type { Clipboard, ClipboardItem, IpcMain, NativeImage, SaveDialogOptions, SaveDialogReturnValue } from 'electron';

export const MAX_RECAP_PNG_DATA_URL_LENGTH = 16 * 1024 * 1024;
const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';
const DEFAULT_RECAP_FILENAME = 'token-monitor-recap.png';

export type RecapSenderEvent = {
  sender?: { mainFrame?: unknown };
  senderFrame?: unknown;
};

export type RecapDashboardWindow = {
  webContents: unknown;
  isDestroyed: () => boolean;
};

export type RecapNativeImage = Pick<NativeImage, 'isEmpty' | 'toPNG'>;

export type RecapExportDeps<TWindow extends RecapDashboardWindow = RecapDashboardWindow> = {
  getDashboardWindow: () => TWindow | null | undefined;
  nativeImage: { createFromDataURL: (dataUrl: string) => RecapNativeImage };
  clipboard: Pick<Clipboard, 'write'>;
  ClipboardItem: typeof ClipboardItem;
  dialog: { showSaveDialog: (win: TWindow, options: SaveDialogOptions) => Promise<SaveDialogReturnValue> };
  getDownloadsPath: () => string;
  writeFile?: (filePath: string, data: Buffer) => Promise<void>;
};

export type SaveRecapImagePayload = {
  dataUrl?: unknown;
  defaultName?: unknown;
};

export function sanitizeRecapFilename(rawDefaultName: unknown): string {
  const rawName = path.basename(String(rawDefaultName || '').trim()).replace(/[^a-zA-Z0-9._-]/g, '-');
  if (!rawName || rawName === '.' || rawName === '..') return DEFAULT_RECAP_FILENAME;
  return rawName.toLowerCase().endsWith('.png') ? rawName : `${rawName}.png`;
}

export function decodeDashboardRecapPng<TWindow extends RecapDashboardWindow>(
  event: RecapSenderEvent,
  dataUrl: unknown,
  deps: Pick<RecapExportDeps<TWindow>, 'getDashboardWindow' | 'nativeImage'>
): { dashboardWindow: TWindow; image: RecapNativeImage } {
  const dashboardWindow = deps.getDashboardWindow();
  if (
    !dashboardWindow ||
    dashboardWindow.isDestroyed() ||
    event?.sender !== dashboardWindow.webContents ||
    event?.senderFrame !== event?.sender?.mainFrame
  ) {
    throw new Error('unauthorized-dashboard-sender');
  }
  if (
    typeof dataUrl !== 'string' ||
    !dataUrl.startsWith(PNG_DATA_URL_PREFIX) ||
    dataUrl.length > MAX_RECAP_PNG_DATA_URL_LENGTH
  ) {
    throw new Error('invalid-recap-png');
  }
  const image = deps.nativeImage.createFromDataURL(dataUrl);
  if (!image || image.isEmpty()) throw new Error('empty-recap-png');
  return { dashboardWindow, image };
}

export function registerDashboardRecapIpc<TWindow extends RecapDashboardWindow>(
  ipcMain: Pick<IpcMain, 'handle'>,
  deps: RecapExportDeps<TWindow>
): void {
  const writeFile = deps.writeFile ?? ((filePath: string, data: Buffer) => fs.writeFile(filePath, data));

  ipcMain.handle('dashboard:copyImage', async (event, dataUrl: unknown) => {
    const { image } = decodeDashboardRecapPng(event, dataUrl, deps);
    const png = new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' });
    await deps.clipboard.write([new deps.ClipboardItem({ 'image/png': png })]);
    return { ok: true };
  });

  ipcMain.handle('dashboard:saveImage', async (event, payload: SaveRecapImagePayload | undefined) => {
    const { dashboardWindow, image } = decodeDashboardRecapPng(event, payload?.dataUrl, deps);
    const defaultPath = path.join(deps.getDownloadsPath(), sanitizeRecapFilename(payload?.defaultName));
    const result = await deps.dialog.showSaveDialog(dashboardWindow, {
      defaultPath,
      filters: [{ name: 'PNG Image', extensions: ['png'] }]
    });
    if (result.canceled || !result.filePath) return { ok: true, canceled: true };
    await writeFile(result.filePath, image.toPNG());
    return { ok: true, canceled: false, filePath: result.filePath };
  });
}
