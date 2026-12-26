type Preferences = {
  collectionMode: 'live' | 'visible' | 'smart' | 'interval';
  collectionIntervalMs: number;
};
type Input = { [K in keyof Preferences]?: unknown };

const minute = 60_000;
const intervals = [5 * minute, 15 * minute, 30 * minute];
export const defaultCollectionPreferences: Readonly<Preferences> = {
  collectionMode: 'live',
  collectionIntervalMs: 5 * minute
};

// Older renderers sent Smart's runtime interval (10 min) as a preference.
// Only fixed choices can replace the saved interval used by Live and Interval.
export function normalizeCollectionPreferences(input: Input, fallback = defaultCollectionPreferences): Preferences {
  const mode = String(input.collectionMode ?? '').trim();
  const interval = Number(input.collectionIntervalMs);
  return {
    collectionMode: mode === 'visible' || mode === 'smart' || mode === 'interval' || mode === 'live' ? mode : fallback.collectionMode,
    collectionIntervalMs: intervals.includes(interval) ? interval : fallback.collectionIntervalMs
  };
}

export function collectionSchedule(settings: Preferences) {
  const { collectionMode, collectionIntervalMs } = settings;
  const visibleOnly = collectionMode === 'visible';
  const smart = collectionMode === 'smart' || visibleOnly;
  return {
    intervalMs: smart ? 10 * minute : collectionIntervalMs,
    watchEnabled: collectionMode !== 'interval',
    watchTriggersCollection: collectionMode === 'live',
    intervalRequiresActivity: smart,
    ...(visibleOnly ? { visibilityAdaptive: true } : {})
  };
}
