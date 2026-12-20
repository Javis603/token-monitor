// Edge Dock and Notch share one wake-up, but zoom can refresh Notch alone.
// Keep only each surface's deadline. Omission keeps its current reading,
// while null means the surface stopped.
type Cells = readonly { metric?: string; runningExpiresAt?: number }[] | null;

function nextExpiry(cells: Cells, projectedAt: number) {
  let next = 0;
  for (const cell of cells ?? []) {
    if (cell.metric !== 'sessions') continue;
    const expiry = cell.runningExpiresAt ?? 0;
    // A deadline crossed during projection still needs one repaint.
    // Ignore already stale readings so they cannot cause a polling loop.
    if (expiry > projectedAt && (!next || expiry < next)) next = expiry;
  }
  return next;
}

export function createDockSessionExpiry(repaint: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dockExpiry = 0;
  let notchExpiry = 0;

  function cancel() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    dockExpiry = notchExpiry = 0;
  }

  function earliest() {
    return dockExpiry && notchExpiry ? Math.min(dockExpiry, notchExpiry) : dockExpiry || notchExpiry;
  }

  function schedule(projectedAt: number, { dock, notch }: { dock?: Cells; notch?: Cells }) {
    const previous = earliest();
    if (dock !== undefined) dockExpiry = nextExpiry(dock, projectedAt);
    if (notch !== undefined) notchExpiry = nextExpiry(notch, projectedAt);
    const next = earliest();
    if (next === previous) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (!next) return;
    timer = setTimeout(() => {
      timer = undefined;
      dockExpiry = notchExpiry = 0;
      repaint();
    }, Math.max(1_000, next - Date.now() + 50));
  }

  return { schedule, cancel };
}
