// One generation per committed source change. The generation is also used by
// render snapshots, uploads and manual reads, including switches back to A.
type Source = 'local' | 'client' | 'host' | 'icloud';
type Hub = { start(): Promise<unknown>, stop(): Promise<unknown> };
type Host<H extends { hub: Hub }> = {
  generation(): number;
  stopConsumers(): void;
  stopCloud(): Promise<void>;
  stopHost(): Promise<void>;
  createHost(onFailure: (error: Error) => void): H;
  publishHost(handle: H): void;
  hostFailed(error: unknown): void;
  startLocal(): void;
  startClient(): void;
  startCloud(): Promise<void>;
  refreshShared(): void;
  reconcileSubscriptions(): void;
  reportError(error: unknown): void;
};

export function createSourceLifecycle<H extends { hub: Hub }>(host: Host<H>) {
  let pending: Promise<void> | null = null;
  let closed = false;

  async function openHost(current: () => boolean) {
    const failed = (error: unknown) => {
      if (!current()) return;
      host.hostFailed(error);
      host.startLocal();
    };
    let handle: H;
    try {
      handle = host.createHost(failed);
      // The embedded worker terminates itself if binding fails.
      await handle.hub.start();
    } catch (error) {
      failed(error);
      return false;
    }
    if (!current()) {
      // Never install this handle, even briefly. Release its port before the
      // next queued bind, including a secret change on the same port.
      await handle.hub.stop();
      return false;
    }
    host.publishHost(handle);
    return true;
  }

  function select(source: Source) {
    if (closed) return;
    const generation = host.generation();
    const current = () => !closed && generation === host.generation();
    // Fence writers and collectors immediately, even if another bind is pending.
    const cloudStop = host.stopCloud();
    host.stopConsumers();
    // Detach the old host in this turn too. Synchronous consumers (including
    // subscription edits) must never see it under the new settings.
    const hostStop = host.stopHost();
    const previous = pending;
    const run = async () => {
      await Promise.all([previous, cloudStop, hostStop]);
      if (!current()) return;
      switch (source) {
        case 'host':
          if (!await openHost(current) || !current()) return;
          host.refreshShared();
          break;
        case 'client':
          host.startClient();
          host.refreshShared();
          break;
        case 'icloud':
          await host.startCloud();
          if (!current()) return;
          break;
        case 'local':
          host.startLocal();
          break;
      }
      // Each Hub has its own subscription queue. Its network deadline must
      // never hold the next source change open.
      host.reconcileSubscriptions();
    };
    const operation = run().catch(error => {
      if (current()) host.reportError(error);
    }).finally(() => {
      if (pending === operation) pending = null;
    });
    pending = operation;
  }

  return {
    select,
    get pending() { return pending; },
    // Quit must not wait for an in-flight request on the embedded server.
    close() { closed = true; }
  };
}

// A live event can arrive before the initial read returns. A detached host
// must also lose the right to publish that pending read on worker failure.
export function observeHostStats<T>(
  hub: { onStats(listener: (stats: T, reason?: string) => void): () => void, getStats(): Promise<T> },
  emit: (stats: T, reason: string) => void,
  onError: (error: unknown) => void
) {
  let active = true;
  let received = false;
  const unsubscribe = hub.onStats((stats, reason) => {
    if (!active) return;
    received = true;
    emit(stats, reason || 'hub');
  });
  void hub.getStats().then(stats => {
    if (active && !received) emit(stats, 'snapshot');
  }).catch(error => { if (active) onError(error); });
  return () => {
    active = false;
    unsubscribe();
  };
}
