// @ts-check
'use strict';

/**
 * Leave half the website's 15-second deadline for the plain page if the
 * optional rank or tool query stalls. Both attempts share the outer deadline.
 * @template T
 * @param {string} page
 * @param {string} extras
 * @param {AbortSignal} deadline
 * @param {(path: string, signal: AbortSignal) => Promise<T>} get
 */
async function readBoard(page, extras, deadline, get) {
  if (!extras || !AbortSignal.any) return get(page, deadline);
  const bundle = AbortSignal.any([deadline, AbortSignal.timeout(7500)]);
  try {
    return await get(page + extras, bundle);
  } catch (error) {
    // Respect rate limits and rebuild delays. Worker query failures return 500.
    const status = /** @type {{status?: number}} */ (error)?.status;
    if (deadline.aborted || (status ? status !== 500 : !bundle.aborted)) throw error;
    return get(page, deadline);
  }
}

module.exports = { readBoard };
