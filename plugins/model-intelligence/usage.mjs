// Keep model revisions and variants separate. Accept unqualified names only
// when a single benchmark entry owns the alias.
export function usageProfile(models, usage) {
  const ids = new Map();
  for (const { id, slug, name } of models) {
    for (const value of [id, slug, name, id.split('/').pop(), slug?.split('/').pop()]) {
      if (!value) continue;
      const key = value.toLowerCase();
      ids.set(key, ids.has(key) && ids.get(key) !== id ? null : id);
    }
  }
  const totals = new Map();
  const profile = { totals, input:0, output:0, read:0, write:0, unknown:0 };
  for (const { model, totalTokens, outputTokens, cacheReadTokens, cacheWriteTokens, unclassifiedTokens } of usage) {
    const id = ids.get(model?.trim().toLowerCase());
    if (!id || !(totalTokens > 0)) continue;
    totals.set(id, (totals.get(id) ?? 0) + totalTokens);
    const read = cacheReadTokens ?? 0, write = cacheWriteTokens ?? 0, unknown = unclassifiedTokens ?? 0;
    const input = totalTokens - read - write - unknown - (outputTokens ?? 0);
    if (Math.min(read,write,unknown,outputTokens ?? 0,input) < 0) {
      profile.unknown += totalTokens;
      continue;
    }
    if (outputTokens == null) profile.unknown += input;
    else {
      profile.input += input;
      profile.output += outputTokens;
    }
    profile.read += read;
    profile.write += write;
    profile.unknown += unknown;
  }
  return profile;
}

export function matchedUsage(models, usage) {
  return usageProfile(models, usage).totals;
}

export function watchUsage(data, context, show) {
  let closed = false, generation = 0, unsubscribe;
  const { period } = context;
  function stop() {
    closed = true;
    unsubscribe?.();
  }
  async function read(first) {
    const request = ++generation;
    const current = () => !closed && generation === request;
    try {
      const filter = await context.getDeviceFilter();
      if (!current()) return;
      const query = { resource:'models', period, filter, page:{limit:500} };
      if (first) {
        const off = await data.subscribe(query, event => {
          if (closed) return;
          if (event.type === 'snapshot') consume(event.value).catch(fail);
          if (event.type === 'invalidate') {
            if (event.reset) {
              stop();
              show('reset');
            } else if (event.refetch) read(false);
          }
        });
        if (closed) off();
        else unsubscribe = off;
      } else {
        await consume(await data.query(query));
      }
      async function consume(page) {
        const rows = [];
        while (current()) {
          if (page.availability !== 'available') return show('unavailable');
          rows.push(...page.rows);
          if (!page.pageInfo.hasMore) return show('ready', rows);
          page = await data.query({...query, page:{limit:500,cursor:page.pageInfo.nextCursor}});
        }
      }
    } catch { fail(); }
    function fail() { if (current()) show('unavailable'); }
  }
  if (['today','yesterday','week','last7','last30','month','allTime'].includes(period)) read(true);
  else show('unavailable');
  return stop;
}
