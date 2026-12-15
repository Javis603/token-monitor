import { registerSubscriptionIpc } from './editor.mts';
import { createDesktopSubscriptions } from './runtime.mts';

type RuntimeHost = Parameters<typeof createDesktopSubscriptions>[0];
type Delivery = Parameters<typeof registerSubscriptionIpc>[1];
type Desktop = Pick<RuntimeHost, 'saveSettings' | 'effectiveHubConfig' | 'fetchFromHub' | 'pushSettingsToRenderer'>
  & Pick<Delivery, 'settingsForRenderer' | 'syncDockSurfaces' | 'windows'>
  & {
    readonly settings: ReturnType<RuntimeHost['getSettings']>;
    readonly embeddedHub: { hub: ReturnType<RuntimeHost['embeddedHub']> } | null;
    readonly cloudRuntime: ReturnType<RuntimeHost['cloudRuntime']>;
    readonly pluginRuntime: { refreshBusinessData(): void } | null;
  };

// Settings and services can be replaced after startup. Read them at the
// point of use and register IPC against the same editor as discovery.
export function connectDesktopSubscriptions(desktop: Desktop) {
  const runtime = createDesktopSubscriptions({
    getSettings: () => desktop.settings,
    saveSettings: desktop.saveSettings,
    effectiveHubConfig: desktop.effectiveHubConfig,
    fetchFromHub: desktop.fetchFromHub,
    embeddedHub: () => desktop.settings.hubMode === 'host' ? desktop.embeddedHub?.hub ?? null : null,
    cloudRuntime: () => desktop.cloudRuntime,
    refreshBusinessData: () => desktop.pluginRuntime?.refreshBusinessData(),
    pushSettingsToRenderer: desktop.pushSettingsToRenderer
  });

  function registerIpc(ipcMain: Parameters<typeof registerSubscriptionIpc>[0]) {
    registerSubscriptionIpc(ipcMain, {
      editor: runtime.editor,
      currentHubIdentity: runtime.currentHubIdentity,
      settingsForRenderer: desktop.settingsForRenderer,
      syncDockSurfaces: desktop.syncDockSurfaces,
      windows: desktop.windows
    });
  }

  return { ...runtime, registerIpc };
}
