import type { GlobalShortcut } from 'electron';
import shortcuts from './windowShortcut.js';

type Registry = Pick<GlobalShortcut, 'register' | 'unregister' | 'isRegistered'>;

export function createWindowShortcutRegistration(registry: Registry, toggle: () => void, log: (message: string) => void) {
  let active = '';

  function unregister() {
    if (!active) return;
    try { registry.unregister(active); } catch { /* best effort during shutdown */ }
    active = '';
  }

  function configure(shortcut: string, ready: boolean) {
    // An unrelated save must not release a working shortcut. A failed or
    // externally lost registration still gets the next save as a retry.
    if (ready && active && shortcut === active) {
      try { if (registry.isRegistered(active)) return true; } catch { /* fall through to registration */ }
    }
    unregister();
    if (!shortcut || !ready) return false;
    try {
      if (registry.register(shortcut, toggle)) {
        active = shortcut;
        return true;
      }
      log(`[shortcut] failed to register ${shortcut}`);
    } catch (error) {
      log(`[shortcut] failed to register ${shortcut}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return false;
  }

  function status(shortcut: string) {
    return shortcuts.windowToggleShortcutStatus(shortcut, shortcut === active);
  }

  return { configure, status, unregister };
}
