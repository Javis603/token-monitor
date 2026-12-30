// @ts-check
// The public path carries a login. Numeric account IDs stay in the tab.
/** @param {string} path */
export function profileLogin(path) {
  return path.match(/(?:^|\/)u\/([a-z0-9][a-z0-9_-]{0,49})$/i)?.[1];
}

/** @param {{ user: number | null, login?: string, view: string, period: string, sort: string, scope: string }} state */
export function addressOf(state, href = location.href) {
  const url = new URL(state.user && state.login ? `../u/${encodeURIComponent(state.login)}` : "../leaderboard/", href);
  const language = new URL(href).searchParams.get("lang");
  if (!state.user && language) url.searchParams.set("lang", language);
  const defaults = { view: "people", period: "month", sort: "tokens", scope: "all" };
  for (const key of /** @type {(keyof typeof defaults)[]} */ (Object.keys(defaults))) {
    if (state[key] !== defaults[key]) url.searchParams.set(key, state[key]);
  }
  return url.pathname + url.search;
}

/** @param {number} id */
export const validId = id => Number.isSafeInteger(id) && id > 0;

/**
 * Pin direct visits before a sign-in round trip or a later login reassignment.
 * @param {Pick<History, "state" | "replaceState">} history
 * @param {number} profileId
 */
export function pinProfile(history, profileId) {
  if (!validId(history.state?.id) && validId(profileId)) history.replaceState({ ...history.state, id: profileId }, "");
}
