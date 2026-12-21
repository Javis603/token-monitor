// @ts-check
'use strict';

const { normalizeTokscaleClientName } = require('../../history');

/** @typedef {{ date: string, clients: Array<{ client: string }> }} LedgerDay */
/** @typedef {{ contributions?: LedgerDay[], clearedDates?: string[] }} DeepTutorHistory */
/**
 * @typedef {object} DeepTutorArchiveOptions
 * @property {string[]} [clearDeepTutorClients] Period scan confirmed these partitions are empty.
 * @property {string[]} [reconcileDeepTutorClients] Partitions covered by a successful graph.
 * @property {boolean} [preserveDeepTutor]
 * @property {() => void} [onDeepTutorCleared]
 * @property {{ graph: { contributions: LedgerDay[] }, clients: string[], clearedDates: string[] } | null} [retainedDeepTutor]
 */

/**
 * Remember verified removals across midnight without mutating the published
 * snapshot. An older read-only archive can otherwise bring those rows back.
 * @param {DeepTutorHistory} state
 * @param {string} date
 */
function rememberDeepTutorClear(state, date) {
  if (!state.clearedDates?.includes(date)) state.clearedDates = [...(state.clearedDates || []), date];
  state.contributions = state.contributions?.filter(day => day.date !== date);
}

/**
 * A successful scan replaces both selected partitions on each observed date
 * and always covers Today. Keep omitted closed dates in memory for collectors
 * without a writable archive. Only those omitted rows need an overlay.
 * @param {DeepTutorHistory} state
 * @param {LedgerDay[]} days
 * @param {string[]} selected
 * @param {string} today
 * @param {boolean} todayOnly
 */
function rememberDeepTutorDays(state, days, selected, today, todayOnly) {
  const scanned = days.flatMap(day => {
    if (!Array.isArray(day?.clients) || !day.date || day.date > today) return [];
    const clients = day.clients.filter(row => selected.includes(normalizeTokscaleClientName(row?.client) || ''));
    return clients.length ? [{ date: day.date, clients }] : [];
  });
  const dates = new Set(scanned.map(day => day.date));
  const omitted = (state.contributions || []).filter(day => day.date < today && !dates.has(day.date));
  state.clearedDates = state.clearedDates?.filter(date => !dates.has(date));
  if (!dates.has(today) && state.contributions?.some(day => day.date === today)) rememberDeepTutorClear(state, today);
  state.contributions = [...omitted, ...scanned];
  return !todayOnly && omitted.length ? { contributions: omitted } : null;
}

module.exports = { rememberDeepTutorClear, rememberDeepTutorDays };
