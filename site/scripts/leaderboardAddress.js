// The public path carries a login. Numeric account IDs stay in the tab.
export function profileLogin(path) {
  return path.match(/(?:^|\/)u\/([a-z0-9][a-z0-9_-]{0,49})$/i)?.[1];
}

export function addressOf(state, href = location.href) {
  const url = new URL(state.user ? `../u/${encodeURIComponent(state.login)}` : "../leaderboard/", href);
  const language = new URL(href).searchParams.get("lang");
  if (!state.user && language) url.searchParams.set("lang", language);
  const defaults = { view: "people", period: "month", sort: "tokens", scope: "all" };
  for (const [key, fallback] of Object.entries(defaults)) {
    if (state[key] !== fallback) url.searchParams.set(key, state[key]);
  }
  return url.pathname + url.search;
}
