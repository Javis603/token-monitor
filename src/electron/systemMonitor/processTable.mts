import path from 'node:path';
import type { createSampler } from '../../shared/system/sampler.js';

type Row = ReturnType<ReturnType<typeof createSampler>['processList']>[number];

export const unixShell = /^(bash|csh|dash|fish|ksh|nu|sh|tcsh|zsh)$/i;

export async function processTable(rows: Row[], bundleFor: (row: Row) => string | undefined,
  nameFor: (row: Row) => string | undefined | Promise<string | undefined> = () => undefined) {
  const byPid = new Map(rows.map(row=>[row.pid,row]));
  // Keep paths in main. Choose the oldest member so newly spawned helpers
  // cannot change which row anchors an open group.
  const bundles = new Map<string, Row>();
  const paths = new Map<number, string>();
  for (const row of rows) {
    const bundle=bundleFor(row);
    if (!bundle) continue;
    paths.set(row.pid,bundle);
    const old=bundles.get(bundle);
    if (!old || (row.start ?? row.pid)<(old.start ?? old.pid) ||
        (row.start===old.start && row.pid<old.pid)) bundles.set(bundle,row);
  }
  const groupNames = new Map<number, Promise<string>>();
  const result = rows.map(async row=>{
    const bundle = paths.get(row.pid);
    let root = row;
    if (bundle) {
      root = bundles.get(bundle)!;
    } else {
      const seen = new Set<number>();
      while (root.ppid && root.ppid>1 && !seen.has(root.pid)) {
        seen.add(root.pid);
        const parent = byPid.get(root.ppid);
        if (!parent || (parent.start && root.start && parent.start>root.start)) break;
        // An OS launcher or interactive shell is not the application.
        if (unixShell.test(parent.name) ||
            /^(explorer|services|svchost|systemd|cmd|powershell|pwsh|gnome-shell|plasmashell)$/i.test(parent.name)) break;
        root = parent;
      }
    }
    const group = root.pid;
    if (bundle) return {...row,group,app:path.basename(bundle).slice(0,-4)};
    let app = groupNames.get(group);
    if (!app) {
      app = Promise.resolve(nameFor(root)).then(name => name || root.name);
      groupNames.set(group,app);
    }
    return {...row,group,app:await app};
  });
  return {rows:await Promise.all(result)};
}
