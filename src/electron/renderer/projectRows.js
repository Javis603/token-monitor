// @ts-check
'use strict';

/** @param {any} root @param {(projectKeyApi: any, aliases: any, rowPinPreferences: any) => any} factory */
(function exposeProjectRows(root, factory) {
  const projectKeyApi = typeof module === 'object' && module.exports
    ? require('../../shared/projectKey')
    : /** @type {any} */ (root)?.TokenMonitorProjectKey;
  const aliases = typeof module === 'object' && module.exports ? require('./modelAliases') : /** @type {any} */ (root)?.TokenMonitorModelAliases;
  const rowPinPreferences = typeof module === 'object' && module.exports
    ? require('./rowPinPreferences')
    : /** @type {any} */ (root)?.TokenMonitorRowPinPreferences;
  const api = factory(projectKeyApi, aliases, rowPinPreferences);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) /** @type {any} */ (root).TokenMonitorProjectRows = api;
})(typeof window !== 'undefined' ? window : null, /** @param {any} projectKeyApi @param {any} aliases @param {any} rowPinPreferences */ function createProjectRowsApi(projectKeyApi, aliases, rowPinPreferences) {
  const { canonicalProjectKey, deterministicProjectLabel } = projectKeyApi;
  const orderRowsWithPins = rowPinPreferences?.orderRowsWithPins || ((/** @type {any[]} */ rows) => rows);

  /** @param {any} entry @returns {number} */
  function projectTimestampValue(entry) {
    const raw = entry?.lastUsedAt || entry?.startedAt;
    if (!raw) return 0;
    const ms = Date.parse(raw);
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }

  /** @param {any} value @param {any} total @returns {number} */
  function unpricedTokensFor(value, total) {
    const missing = Number(value);
    const tokens = Number(total);
    return Number.isFinite(missing) && Number.isFinite(tokens)
      ? Math.min(Math.max(0, tokens), Math.max(0, Math.round(missing))) : 0;
  }

  /** @param {Record<string, number>} target @param {any} models @param {number} tokenLimit */
  function addModelTokens(target, models, tokenLimit) {
    if (!models || typeof models !== 'object' || Array.isArray(models)) return;
    let remaining = Math.max(0, Number(tokenLimit) || 0);
    for (const [model, value] of Object.entries(models).sort(([left], [right]) => left.localeCompare(right))) {
      if (!model || remaining <= 0) continue;
      const rawTokens = Number(value);
      const tokens = Math.min(remaining, Number.isFinite(rawTokens) ? Math.max(0, rawTokens) : 0);
      if (tokens <= 0) continue;
      target[model] = (target[model] || 0) + tokens;
      remaining -= tokens;
    }
  }

  // Unknown client slugs such as `constructor` must not resolve to Object.prototype members.
  /** @param {Record<string, string> | undefined} labels @param {string} key @returns {string} */
  function ownLabel(labels, key) {
    return labels && Object.prototype.hasOwnProperty.call(labels, key) ? labels[key] : '';
  }

  /** @param {any} stats @param {string} period @returns {boolean} */
  function projectBreakdownIncomplete(stats, period) {
    if (period === 'allTime') return stats?.projectsIncomplete === true;
    return Number(stats?.periodProjectsOmitted?.[period] || 0) > 0;
  }

  /** @param {(snapshot: any, deviceId: string) => any} read @param {any} [repaint] */
  function createPagedProjectReader(read, repaint) {
    /** @type {Map<string, any>} */
    const entries = new Map();
    /** @type {any} */
    let source;
    /** @type {any} */
    let memo;
    /** @param {any} stats @param {any} settings */
    return function attach(stats, settings) {
      if (source !== stats?.snapshot?.source || settings?.projectsEnabled === false) {
        entries.clear();
        memo = null;
        source = stats?.snapshot?.source;
      }
      if (!stats?.snapshot || settings?.projectsEnabled === false) return stats;
      const revisions = new Map(Object.entries(stats.allTimeProjectRevisions || {}).filter(([id]) =>
        stats.devices?.some((/** @type {any} */ device) => device.deviceId === id && device.allTimeProjectsOmitted && !device.allTimeProjectsIncomplete && device.projectsEnabled !== false)));
      for (const [id, entry] of entries) {
        if (revisions.get(id) !== entry.revision) entries.delete(id);
      }
      const available = new Map();
      for (const [id, revision] of revisions) {
        if (!entries.has(id)) entries.set(id, { revision, attempts: 0 });
        const entry = entries.get(id);
        if (entry.projects) available.set(id, entry.projects);
        if (!entry.projects && !entry.pending && Date.now() >= (entry.retryAt || 0)) {
          if (entry.attempts === 3) entry.attempts = 0;
          entry.pending = true;
          entry.attempts++;
          void Promise.resolve().then(() => read(stats.snapshot, id)).catch(() => null).then(projects => {
            if (entries.get(id) !== entry) return;
            entry.pending = false;
            if (projects) {
              entry.projects = projects;
              memo = null;
              repaint();
            } else {
              const delay = entry.attempts < 3 ? 2000 : 30_000;
              entry.retryAt = Date.now() + delay;
              setTimeout(() => { if (entries.get(id) === entry) repaint(); }, delay);
            }
          });
        }
      }
      if (!available.size || !stats.periods?.allTime) return stats;
      if (memo?.stats === stats && memo.settings === settings) return memo.result;
      const allTime = stats.periods.allTime;
      const modelIds = [...(stats.projectModelIds || [])];
      for (const projects of available.values()) {
        for (const row of Object.values(projects)) modelIds.push(...Object.keys(row.models || {}));
      }
      const resolve = aliases.createModelAliasResolver(settings?.modelAliases, modelIds, settings?.modelAliasGrouping);
      /** @param {Record<string, any> | undefined} rows */
      const projectRows = rows => Object.fromEntries(Object.entries(rows || {}).map(([key, row]) => {
        if (!row.models) return [key, row];
        /** @type {Record<string, number>} */
        const models = Object.create(null);
        const { rawProjectModels, ...project } = row;
        for (const [model, tokens] of Object.entries(rawProjectModels || row.models)) {
          const name = resolve(model);
          models[name] = (models[name] || 0) + Number(tokens);
        }
        return [key, { ...project, models }];
      }));
      const projects = Object.assign(Object.create(null), projectRows(allTime.projects));
      const devices = stats.devices.map((/** @type {any} */ device) => {
        const recovered = available.has(device.deviceId) ? projectRows(available.get(device.deviceId)) : null;
        if (!recovered) {
          const period = device.periods?.allTime;
          return period?.projects ? { ...device, periods: { ...device.periods, allTime: { ...period, projects: projectRows(period.projects) } } } : device;
        }
        for (const [key, value] of Object.entries(recovered)) {
          const previous = projects[key];
          if (!previous) {
            projects[key] = value;
            continue;
          }
          /** @type {Record<string, any>} */
          const project = { ...previous, label: deterministicProjectLabel(previous.label, value.label) };
          for (const field of ['tokens', 'costUsd', 'unpricedTokens']) {
            project[field] = (previous[field] || 0) + (value[field] || 0);
          }
          for (const field of ['clients', 'models']) {
            /** @type {Record<string, number>} */
            const counts = Object.assign(Object.create(null), previous[field]);
            for (const [k, count] of Object.entries(value[field] || {})) counts[k] = (counts[k] || 0) + Number(count);
            project[field] = counts;
          }
          projects[key] = project;
        }
        return { ...device, allTimeProjectsOmitted: false,
          periods: { ...device.periods, allTime: { ...device.periods?.allTime, projects: recovered } } };
      });
      const projectsIncomplete = devices.some((/** @type {any} */ device) => device.allTimeProjectsOmitted || device.allTimeProjectsIncomplete
        || (device.projectsEnabled === false && device.periods?.allTime?.totalTokens > 0));
      const result = { ...stats, devices, projectsIncomplete, periods: { ...stats.periods, allTime: { ...allTime, projects } } };
      memo = { stats, settings, result };
      return result;
    };
  }

  /** @param {Record<string, number> | undefined} clients @param {((client: string) => string | undefined) | undefined} colorFor @param {string} [fallbackColor] */
  function clientGradient(clients, colorFor, fallbackColor = '#73bdf5') {
    const entries = Object.entries(clients || {})
      .map(([client, value]) => ({ client, value: Math.max(0, Number(value || 0)) }))
      .filter((entry) => entry.value > 0)
      .sort((a, b) => b.value - a.value || a.client.localeCompare(b.client));
    if (entries.length === 0) return fallbackColor;
    const total = entries.reduce((sum, entry) => sum + entry.value, 0);
    const colors = entries.map((entry) => (typeof colorFor === 'function' ? colorFor(entry.client) : '') || fallbackColor);
    if (entries.length === 1) return colors[0];
    const stops = [`${colors[0]} 0%`];
    let cumulative = 0;
    for (let index = 0; index < entries.length - 1; index += 1) {
      const currentShare = entries[index].value / total * 100;
      const nextShare = entries[index + 1].value / total * 100;
      cumulative += currentShare;
      const blend = Math.min(1.5, currentShare / 2, nextShare / 2);
      stops.push(`${colors[index]} ${Math.max(0, cumulative - blend).toFixed(2)}%`);
      stops.push(`${colors[index + 1]} ${Math.min(100, cumulative + blend).toFixed(2)}%`);
    }
    stops.push(`${colors[colors.length - 1]} 100%`);
    return `linear-gradient(90deg, ${stops.join(', ')})`;
  }

  /**
   * @typedef {object} ProjectAccumulator
   * @property {string} key
   * @property {string} name
   * @property {number} value
   * @property {number} cost
   * @property {number} sortTime
   * @property {number} [unpricedTokens]
   * @property {Set<string>} clients
   * @property {Record<string, number>} clientTokens
   * @property {Record<string, number>} modelTokens
   */

  /**
   * @typedef {object} ProjectRow
   * @property {string} key
   * @property {string} name
   * @property {number} value
   * @property {number} cost
   * @property {number} sortTime
   * @property {number} [unpricedTokens]
   * @property {string[]} clients
   * @property {Record<string, number>} [clientTokens]
   * @property {Record<string, number>} [modelTokens]
   * @property {string} subtitle
   * @property {string} detail
   * @property {string} color
   * @property {string} barBackground
   * @property {Array<{ key: string, name: string, value: number, percent: number, color: string }>} accordionRows
   * @property {boolean} stale
   */

  /** @param {any} period @param {Record<string, any>} [options] @returns {ProjectRow[]} */
  function projectRowsForPeriod(period, options = {}) {
    /** @type {Map<string, ProjectAccumulator>} */
    const projects = new Map();
    // Callers may fold client aliases so the bar, drawer and legend share one attribution.
    const clientKey = typeof options.clientKey === 'function' ? options.clientKey : (/** @type {string} */ client) => client;
    const rollupEntries = Object.entries(period?.projects || {});
    if (rollupEntries.length > 0) {
      for (const [rawKey, entry] of rollupEntries) {
        if (!entry || typeof entry !== 'object') continue;
        const name = String(entry.label || rawKey || '').trim().normalize('NFC');
        const key = canonicalProjectKey(name || rawKey);
        if (!key || !name) continue;
        const clientTokens = Object.create(null);
        for (const [rawClient, value] of Object.entries(entry.clients || {})) {
          const tokens = Math.max(0, Number(value || 0));
          const client = clientKey(rawClient);
          if (tokens > 0) clientTokens[client] = (clientTokens[client] || 0) + tokens;
        }
        let project = projects.get(key);
        if (!project) {
          project = { key, name, value: 0, cost: 0, sortTime: 0, clients: new Set(), clientTokens: Object.create(null), modelTokens: Object.create(null) };
          projects.set(key, project);
        }
        project.name = deterministicProjectLabel(project.name, name);
        project.sortTime = Math.max(project.sortTime, projectTimestampValue(entry));
        const tokens = Math.max(0, Number(entry.tokens || 0));
        project.value += tokens;
        project.cost += Number(entry.costUsd || 0);
        const unpriced = unpricedTokensFor(entry.unpricedTokens, entry.tokens);
        if (unpriced > 0) project.unpricedTokens = (project.unpricedTokens || 0) + unpriced;
        addModelTokens(project.modelTokens, entry.models, tokens);
        for (const [client, tokens] of Object.entries(clientTokens)) {
          project.clients.add(client);
          project.clientTokens[client] = (Object.prototype.hasOwnProperty.call(project.clientTokens, client) ? project.clientTokens[client] : 0) + tokens;
        }
      }
      for (const session of Object.values(period?.sessions || {})) {
        const label = String(session?.projectLabel || '').trim().normalize('NFC');
        const key = canonicalProjectKey(label);
        const project = key ? projects.get(key) : undefined;
        if (!project) continue;
        project.sortTime = Math.max(project.sortTime, projectTimestampValue(session));
      }
    } else {
      for (const session of Object.values(period?.sessions || {})) {
        const label = String(session?.projectLabel || '').trim().normalize('NFC');
        const key = canonicalProjectKey(label);
        if (!key || !label) continue;
        let project = projects.get(key);
        if (!project) {
          project = { key, name: label, value: 0, cost: 0, sortTime: 0, clients: new Set(), clientTokens: Object.create(null), modelTokens: Object.create(null) };
          projects.set(key, project);
        }
        project.name = deterministicProjectLabel(project.name, label);
        project.sortTime = Math.max(project.sortTime, projectTimestampValue(session));
        const sessionTokens = Math.max(0, Number(session.totalTokens || 0));
        project.value += sessionTokens;
        project.cost += Number(session.costUsd || 0);
        const unpriced = unpricedTokensFor(session.unpricedTokens, sessionTokens);
        if (unpriced > 0) project.unpricedTokens = (project.unpricedTokens || 0) + unpriced;
        if (options.allowSessionModelAttribution !== false) {
          addModelTokens(project.modelTokens, session.models, sessionTokens);
        }
        if (session.client) {
          const client = clientKey(session.client);
          project.clients.add(client);
          project.clientTokens[client] = (Object.prototype.hasOwnProperty.call(project.clientTokens, client) ? project.clientTokens[client] : 0) + sessionTokens;
        }
      }
    }
    for (const [rawKey, entry] of Object.entries(options.nativeProjects || {})) {
      if (!entry || typeof entry !== 'object') continue;
      const name = String(entry.label || rawKey || '').trim().normalize('NFC');
      const key = canonicalProjectKey(name || rawKey);
      if (!key || !name) continue;
      let project = projects.get(key);
      if (!project) {
        project = { key, name, value: 0, cost: 0, sortTime: 0, clients: new Set(), clientTokens: Object.create(null), modelTokens: Object.create(null) };
        projects.set(key, project);
      }
      project.name = deterministicProjectLabel(project.name, name);
      project.sortTime = Math.max(project.sortTime, projectTimestampValue(entry));
      const tokens = Math.max(0, Number(entry.tokens || 0));
      project.value += tokens;
      // Native project telemetry is local reference data only; never promote
      // it to generic project cost.
      addModelTokens(project.modelTokens, entry.models, tokens);
      for (const [rawClient, value] of Object.entries(entry.clients || {})) {
        const tokens = Math.max(0, Number(value || 0));
        if (tokens <= 0) continue;
        const client = clientKey(rawClient);
        project.clients.add(client);
        project.clientTokens[client] = (project.clientTokens[client] || 0) + tokens;
      }
    }
    for (const session of Object.values(options.nativeSessions || {})) {
      const label = String(session?.projectLabel || '').trim().normalize('NFC');
      const key = canonicalProjectKey(label);
      const project = key ? projects.get(key) : undefined;
      if (!project) continue;
      project.sortTime = Math.max(project.sortTime, projectTimestampValue(session));
    }
    const sortBy = options.sortBy === 'recent' ? 'recent' : 'tokens';
    const rows = Array.from(projects.values()).map((project) => {
      const color = options.stableColor ? options.stableColor(project.key, options.fallbackColors || ['#73bdf5']) : '#73bdf5';
      const shareBy = options.shareBy === 'model' ? 'model' : 'tool';
      const shares = shareBy === 'model' ? project.modelTokens : project.clientTokens;
      const attributedTokens = Object.values(shares).reduce((sum, value) => sum + Number(value || 0), 0);
      const boundedShares = Object.assign(Object.create(null), shares);
      if (project.value > attributedTokens) boundedShares[''] = project.value - attributedTokens;
      /** @param {string} value */
      const shareColor = (value) => {
        if (shareBy === 'model') {
          if (!value) return options.unknownModelColor || 'var(--muted)';
          return (typeof options.modelColor === 'function' ? options.modelColor(value) : '') || color;
        }
        const candidate = value && Object.prototype.hasOwnProperty.call(options.clientColors || {}, value)
          ? options.clientColors[value]
          : '';
        return typeof candidate === 'string' && candidate ? candidate : color;
      };
      const accordionRows = Object.entries(boundedShares)
        .filter(([, value]) => Number(value) > 0)
        .map(([share, value]) => ({
          key: share || 'unknown',
          name: share
            ? (shareBy === 'model' ? share : (ownLabel(options.clientLabels, share) || share))
            : (shareBy === 'model' ? (options.unknownModelLabel || 'Unknown model') : (options.unknownClientLabel || 'Unknown')),
          value: Number(value),
          percent: project.value > 0 ? Number(value) / project.value * 100 : 0,
          color: shareColor(share)
        }))
        .sort((a, b) => b.value - a.value || a.name.localeCompare(b.name));
      return {
        ...project,
        ...(shareBy === 'model' ? { modelTokens: boundedShares } : { clientTokens: boundedShares }),
        clients: Array.from(project.clients).sort(),
        subtitle: '',
        detail: '',
        color,
        barBackground: clientGradient(boundedShares, shareColor, color),
        accordionRows,
        stale: false
      };
    });
    const hasMissingRecency = sortBy === 'recent'
      && options.fallbackToTokensOnMissingRecency === true
      && rows.some((row) => row.value > 0 && !(row.sortTime > 0));
    const effectiveSortBy = hasMissingRecency ? 'tokens' : sortBy;
    const sorted = rows.sort((a, b) => {
      const recent = (b.sortTime || 0) - (a.sortTime || 0);
      const tokens = b.value - a.value;
      return (effectiveSortBy === 'recent' ? recent || tokens : tokens)
        || b.cost - a.cost
        || a.name.localeCompare(b.name);
    });
    return orderRowsWithPins(sorted, options.pinnedKeys);
  }

  /**
   * @param {any} period
   * @param {Record<string, any>} [options]
   * @returns {boolean}
   */
  function hasMissingProjectRecency(period, options = {}) {
    /** @type {Map<string, number>} */
    const sortTimes = new Map();
    const rollupEntries = Object.entries(period?.projects || {});
    if (rollupEntries.length > 0) {
      for (const [rawKey, entry] of rollupEntries) {
        if (!entry || typeof entry !== 'object') continue;
        const name = String(entry.label || rawKey || '').trim().normalize('NFC');
        const key = canonicalProjectKey(name || rawKey);
        if (!key || !name) continue;
        const tokens = Math.max(0, Number(entry.tokens || 0));
        if (tokens <= 0 && !sortTimes.has(key)) continue;
        sortTimes.set(key, Math.max(sortTimes.get(key) || 0, projectTimestampValue(entry)));
      }
      for (const session of Object.values(period?.sessions || {})) {
        const label = String(session?.projectLabel || '').trim().normalize('NFC');
        const key = canonicalProjectKey(label);
        if (!key || !sortTimes.has(key)) continue;
        sortTimes.set(key, Math.max(sortTimes.get(key) || 0, projectTimestampValue(session)));
      }
    } else {
      for (const session of Object.values(period?.sessions || {})) {
        const label = String(session?.projectLabel || '').trim().normalize('NFC');
        const key = canonicalProjectKey(label);
        if (!key || !label) continue;
        const tokens = Math.max(0, Number(session.totalTokens || 0));
        if (tokens <= 0 && !sortTimes.has(key)) continue;
        sortTimes.set(key, Math.max(sortTimes.get(key) || 0, projectTimestampValue(session)));
      }
    }
    for (const [rawKey, entry] of Object.entries(options.nativeProjects || {})) {
      if (!entry || typeof entry !== 'object') continue;
      const name = String(entry.label || rawKey || '').trim().normalize('NFC');
      const key = canonicalProjectKey(name || rawKey);
      if (!key || !name) continue;
      const tokens = Math.max(0, Number(entry.tokens || 0));
      if (tokens <= 0 && !sortTimes.has(key)) continue;
      sortTimes.set(key, Math.max(sortTimes.get(key) || 0, projectTimestampValue(entry)));
    }
    for (const session of Object.values(options.nativeSessions || {})) {
      const label = String(session?.projectLabel || '').trim().normalize('NFC');
      const key = canonicalProjectKey(label);
      if (!key || !sortTimes.has(key)) continue;
      sortTimes.set(key, Math.max(sortTimes.get(key) || 0, projectTimestampValue(session)));
    }
    for (const sortTime of sortTimes.values()) {
      if (!(sortTime > 0)) return true;
    }
    return false;
  }

  /**
   * @param {any} device
   * @param {string} periodName
   * @param {number} nowMs
   * @returns {boolean}
   */
  function isDevicePeriodExpired(device, periodName, nowMs) {
    if (periodName === 'allTime') return false;
    const endsAt = device?.periodWindows?.[periodName]?.endsAt;
    if (endsAt) {
      const endMs = Date.parse(endsAt);
      if (Number.isFinite(endMs) && endMs > 0) return nowMs >= endMs;
    }
    const rawDate = device?.updatedAt || device?.receivedAt;
    const recordedAt = rawDate ? Date.parse(rawDate) : 0;
    if (!Number.isFinite(recordedAt) || recordedAt <= 0) return false;
    const recorded = new Date(recordedAt);
    const now = new Date(nowMs);
    if (periodName === 'today') return recorded.toISOString().slice(0, 10) !== now.toISOString().slice(0, 10);
    if (periodName === 'month') return recorded.toISOString().slice(0, 7) !== now.toISOString().slice(0, 7);
    return false;
  }

  /**
   * @param {any} stats
   * @param {{
   *   localDeviceId?: string,
   *   allTimeSessionsCurrent?: boolean,
   *   allTimeNativeProjects?: Record<string, any>,
   *   allTimeNativeSessions?: Record<string, any>
   * }} [options]
   * @returns {boolean}
   */
  function allTimeProjectRecencyUnavailable(stats, options = {}) {
    if (!stats) return false;
    if (projectBreakdownIncomplete(stats, 'allTime')) return true;
    const monthOmittedCount = Number(stats.sessionDetailsOmitted?.month || 0);
    if (monthOmittedCount > 0) {
      if (!Object.keys(stats.fixedRangeRevisions || {}).length) return true;
      const allTimeSessions = Object.values(stats.periods?.allTime?.sessions || {});
      if (allTimeSessions.length > 0 && allTimeSessions.every((/** @type {any} */ session) => session?.sourceDevice?.ambiguous === true)) {
        return true;
      }
    }
    const localId = options.localDeviceId;
    const devices = Array.isArray(stats.devices) ? stats.devices : [];
    const hasIncompleteDevice = devices.some((/** @type {any} */ device) => {
      if (!device || typeof device !== 'object') return false;
      const allTimeTokens = Number(device.periods?.allTime?.totalTokens || 0);
      if (allTimeTokens <= 0) return false;
      const monthTokens = Number(device.periods?.month?.totalTokens || 0);
      const monthOmitted = Number(device.sessionDetailsOmitted?.month || 0) > 0;
      const monthRecoverable = Boolean(stats.fixedRangeRevisions?.[device.deviceId]);
      if (localId && device.deviceId === localId) {
        return monthOmitted && !monthRecoverable && allTimeTokens <= monthTokens;
      }
      return allTimeTokens > monthTokens
        || !device.periods?.month
        || (monthOmitted && !monthRecoverable);
    });
    if (hasIncompleteDevice) return true;
    if (options.allTimeSessionsCurrent === true && stats.periods?.allTime
      && hasMissingProjectRecency(stats.periods.allTime, {
        nativeProjects: options.allTimeNativeProjects ?? stats.nativeProjects?.allTime,
        nativeSessions: options.allTimeNativeSessions ?? stats.nativeSessions?.allTime
      })) {
      return true;
    }
    return false;
  }

  /**
   * @param {any} stats
   * @param {string} periodName
   * @param {{ hubMode?: string, hasPagedSessionReader?: boolean, pagedReadExhausted?: boolean, nowMs?: number }} [options]
   * @returns {boolean}
   */
  function canRecoverPeriodSessionDetails(stats, periodName, options = {}) {
    if (options.hubMode === 'local' || !stats?.snapshot || options.hasPagedSessionReader === false || options.pagedReadExhausted) {
      return false;
    }
    const nowMs = options.nowMs ?? Date.now();
    const revisionMap = stats.fixedRangeRevisions || {};
    const omittedDevices = (stats.devices || []).filter((/** @type {any} */ device) =>
      device && Number(device.sessionDetailsOmitted?.[periodName] || 0) > 0 && !isDevicePeriodExpired(device, periodName, nowMs));
    return omittedDevices.length > 0 && omittedDevices.every((/** @type {any} */ device) =>
      Boolean(device.periodWindows?.today?.key && Object.hasOwn(revisionMap, device.deviceId) && revisionMap[device.deviceId]));
  }

  /**
   * @param {any} stats
   * @param {string} periodName
   * @param {{
   *   localDeviceId?: string,
   *   hubMode?: string,
   *   hasPagedSessionReader?: boolean,
   *   pagedReadExhausted?: boolean,
   *   sessionIncomplete?: boolean,
   *   detailsAvailable?: boolean,
   *   allTimeSessionsCurrent?: boolean,
   *   allTimeSessionsPending?: boolean,
   *   allTimeSessionsFailed?: boolean,
   *   allTimeNativeProjects?: Record<string, any>,
   *   allTimeNativeSessions?: Record<string, any>,
   *   nowMs?: number
   * }} [options]
   * @returns {boolean}
   */
  function isProjectSortAvailable(stats, periodName, options = {}) {
    if (periodName === 'today' || periodName === 'month') {
      const incomplete = options.sessionIncomplete ?? Number(stats?.sessionDetailsOmitted?.[periodName] || 0) > 0;
      if (incomplete && !options.detailsAvailable) {
        return canRecoverPeriodSessionDetails(stats, periodName, options);
      }
      return true;
    }
    if (periodName !== 'allTime') return true;
    if (allTimeProjectRecencyUnavailable(stats, options)) return false;
    if (stats?.snapshot && options.allTimeSessionsCurrent === false && options.allTimeSessionsFailed && !options.allTimeSessionsPending) {
      return false;
    }
    return true;
  }

  /**
   * @param {any} stats
   * @param {string} periodName
   * @param {{
   *   localDeviceId?: string,
   *   sessionIncomplete?: boolean,
   *   detailsAvailable?: boolean,
   *   allTimeSessionsCurrent?: boolean,
   *   allTimeSessionsPending?: boolean,
   *   allTimeSessionsFailed?: boolean,
   *   allTimeNativeProjects?: Record<string, any>,
   *   allTimeNativeSessions?: Record<string, any>
   * }} [options]
   * @returns {boolean}
   */
  function projectRecencyPendingOrUnavailable(stats, periodName, options = {}) {
    if (periodName === 'today' || periodName === 'month') {
      const incomplete = options.sessionIncomplete ?? Number(stats?.sessionDetailsOmitted?.[periodName] || 0) > 0;
      return incomplete && !options.detailsAvailable;
    }
    if (periodName === 'allTime') {
      if (allTimeProjectRecencyUnavailable(stats, options)) return true;
      if (stats?.snapshot && options.allTimeSessionsCurrent === false) return true;
      return false;
    }
    return false;
  }

  /**
   * @param {any} stats
   * @param {string} periodName
   * @param {string} sortMode
   * @param {{
   *   localDeviceId?: string,
   *   hubMode?: string,
   *   hasPagedSessionReader?: boolean,
   *   pagedReadExhausted?: boolean,
   *   sessionIncomplete?: boolean,
   *   detailsAvailable?: boolean,
   *   allTimeSessionsCurrent?: boolean,
   *   allTimeSessionsPending?: boolean,
   *   allTimeSessionsFailed?: boolean,
   *   allTimeNativeProjects?: Record<string, any>,
   *   allTimeNativeSessions?: Record<string, any>,
   *   nowMs?: number
   * }} [options]
   * @returns {boolean}
   */
  function isProjectSortPending(stats, periodName, sortMode, options = {}) {
    return sortMode === 'recent'
      && isProjectSortAvailable(stats, periodName, options)
      && projectRecencyPendingOrUnavailable(stats, periodName, options);
  }

  return {
    allTimeProjectRecencyUnavailable,
    canRecoverPeriodSessionDetails,
    canonicalProjectKey,
    clientGradient,
    createPagedProjectReader,
    isProjectSortAvailable,
    isProjectSortPending,
    projectBreakdownIncomplete,
    projectRecencyPendingOrUnavailable,
    projectRowsForPeriod
  };
});
