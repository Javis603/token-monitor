/* The public leaderboard page. build.mjs bundles it only when a service address
   is configured, and fills in LEADERBOARD_API and APP_MESSAGES. The ranking
   itself, one person and sharing live here; the numbers, colours, icons, heatmap
   and most wording are the App's own modules. */
import { cardStats, cardSvg, iconFile } from "../../leaderboard/src/profileCard.js";
import charts from "../../src/electron/renderer/usageCharts.js";
import view from "../../src/electron/renderer/leaderboardView.js";
import catalog from "../../src/shared/clientCatalog.js";
import compactTokens from "../../src/shared/compactTokens.js";
import githubProfileUrl from "../../src/shared/githubProfileUrl.js";
import leaderboardRead from "../../src/shared/leaderboardRead.js";
import currency from "../../src/shared/currency.js";
import vendors from "../../src/shared/vendorPresentation.js";
import { addressOf, pinProfile, profileLogin, validId } from "./leaderboardAddress.js";
import { TEXT } from "./leaderboardText.js";

/* global LEADERBOARD_API, APP_MESSAGES */
const PERIODS = ["day", "yesterday", "week", "month", "all"];
const VIEWS = ["people", "tools", "models"];
const SCOPES = ["all", "near", "following"];
const SORTS = ["tokens", "cost"];
const PAGE_SIZE = 50;
/** A ranking shorter than this shows its free places. */
const SHORT_BOARD = 7;
// Match the service's publication intervals, including the tool bar above every list.
const FRESH_MS = 60_000;
const MIX_FRESH_MS = 5 * 60_000;
const YEAR_DAYS = 369;
/** Rows in each list of a person. */
const SHARES = 6;
const ME_KEY = "token-monitor-leaderboard-me";
const TRIP_KEY = "token-monitor-leaderboard-sign-in";
const FOLLOWING_KEY = "token-monitor-leaderboard-following";
const PERIOD_LABELS = { day: "dashboard.period.today", yesterday: "dashboard.period.yesterday", week: "dashboard.period.week", month: "dashboard.period.month", all: "dashboard.period.allTime" };

const byId = (id) => document.getElementById(id);
const locale = () => (TEXT[document.documentElement.lang] ? document.documentElement.lang : "en");
const fill = (text, params) => text.replace(/\{(\w+)\}/g, (_, key) => params[key] ?? "");
const say = (key, params = {}) => fill(TEXT[locale()][key], params);
const app = (key, params = {}) => fill(APP_MESSAGES[locale()][key], params);
const tokens = (value) => compactTokens.formatCompactTokens(value);
const cost = view.costFormatter(currency, () => "USD");
const count = (value) => Number(value).toLocaleString("en-US");
/** A distance, in the unit people are ranked by. */
const short = (value) => (state.sort === "cost" ? cost : tokens)(value);
/** What someone is ranked by, with every token. Everything else is short. */
const amount = (row, id) => (id === "cost" ? cost(row.cost) : count(row.tokens));
const nameOf = (person) => person.name || person.login;
const avatarUrl = (id, size) => `https://avatars.githubusercontent.com/u/${id}?s=${size}&v=4`;
/** Brands drawn in black would vanish on this page, so they take the light one of its bars. */
const darkBrands = new Set(vendors.VENDOR_PRESENTATION.filter(vendor => vendor.widgetInk).map(vendor => vendor.id));
const LIGHT_BRAND = "#aab5c4";
const toolColor = (id) => (darkBrands.has(id) ? LIGHT_BRAND : charts.clientColors[id] || charts.clientColors.default);
const modelColor = (name) => (darkBrands.has(vendors.modelVendorFor(name)) ? LIGHT_BRAND : charts.modelColor(name));
const toolName = (id) => (id === "other" ? say("otherTools") : catalog.CLIENT_LABELS[id] || id);
const modelName = (name) => (name === "other" ? app("leaderboard.other") : name);

function readSaved(key, fallback, from = "localStorage") {
  try { return JSON.parse(window[from].getItem(key)) ?? fallback; } catch { return fallback; }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* the page works without storage */ }
}
/** Who signed in here, as { id, login, name }. */
const account = () => {
  const saved = readSaved(ME_KEY, null);
  return validId(saved?.id) && typeof saved.login === "string" ? saved : null;
};
const me = () => account()?.id;
/** By number, here and below: a GitHub name can be given up and taken by someone else. */
const following = () => view.followedIds(readSaved(FOLLOWING_KEY, []));
const isMe = (row) => !row.placeholder && row.id === account()?.id;

/** @returns {any} An element; strings become text, never markup. */
function h(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (name === "on") for (const [type, run] of Object.entries(value)) node.addEventListener(type, run);
    else if (name === "style") for (const [property, amount_] of Object.entries(value)) node.style.setProperty(property, amount_);
    else if (value !== false && value !== null && value !== undefined) node.setAttribute(name, value === true ? "" : value);
  }
  return put(node, ...children);
}
/** Replaces what a node holds; lists are flattened and null leaves nothing. */
function put(node, ...children) {
  node.replaceChildren(...children.flat().filter(child => child !== null && child !== undefined));
  return node;
}
const button = (className, label, run, attributes = {}) => h("button", { type: "button", class: className, on: { click: run }, ...attributes }, label);

function icon(id) {
  const file = iconFile(id);
  return file ? h("span", { class: "lb-icon", style: { "--icon": `url("${new URL(`../app/assets/icons/${file}.svg`, location.href)}")` } }) : h("span", { class: "lb-icon is-dot" });
}
const modelIcon = (name) => icon(vendors.modelVendorFor(name));

function avatar(person, size) {
  const node = h("span", { class: "lb-avatar", style: { "--size": `${size}px` }, "aria-hidden": "true" }, nameOf(person).slice(0, 1).toUpperCase());
  const image = h("img", { src: avatarUrl(person.id, size * 2), alt: "", width: size, height: size, loading: size > 40 ? "eager" : "lazy", decoding: "async", on: { error: () => image.remove() } });
  node.append(image);
  if (person.live) node.append(h("i", { class: "lb-live", "data-tip": say("live") }));
  return node;
}
/** The green dot in words, for a screen reader. */
const liveNote = (person) => (person.live ? h("span", { class: "lb-unseen" }, say("live")) : null);

function rankChart(ranks, width, height) {
  const holder = h("span", { class: "lb-trend", "aria-hidden": "true" });
  const path = view.rankLine(ranks, width, height);
  const [x, y] = path.match(/([\d.]+),([\d.]+)$/)?.slice(1) || [];
  if (path) holder.innerHTML = `<svg viewBox="0 0 ${width} ${height}"><path d="${path}"/><circle cx="${x}" cy="${y}" r="2.2"/></svg>`;
  return holder;
}

const move = (places) => h("span", { class: `lb-move${places > 0 ? " is-up" : ""}` },
  places ? [h("span", {}, places > 0 ? "▲" : "▼"), String(Math.abs(places))] : null);

// ---- Address and data --------------------------------------------------------

/** What the address asks for. Defaults stay out of it. */
function readAddress() {
  const query = new URLSearchParams(location.search);
  const pick = (name, allowed, fallback) => (allowed.includes(query.get(name)) ? query.get(name) : fallback);
  const login = profileLogin(location.pathname);
  // A history entry opened from a row already knows which account was selected.
  const id = history.state?.id;
  const user = login && validId(id) ? id : null;
  const scope = pick("scope", SCOPES, "all");
  return { user, login, view: pick("view", VIEWS, "people"), period: pick("period", PERIODS, "month"), sort: pick("sort", SORTS, "tokens"), scope: scope === "near" && !me() ? "all" : scope };
}

/** Leaves for GitHub. Where the page was waits in this tab, under a name only this tab knows. */
function signIn() {
  const trip = { state: crypto.randomUUID(), path: location.pathname + location.search, entry: history.state };
  sessionStorage.setItem(TRIP_KEY, JSON.stringify(trip));
  location.assign(`${LEADERBOARD_API}/signin?state=${trip.state}`);
}
/** Back from there. An answer this tab did not ask for says nothing about who is reading. */
function finishSignIn() {
  const answer = Object.fromEntries(new URLSearchParams(location.hash.slice(1)));
  if (!answer.state) return;
  const trip = readSaved(TRIP_KEY, null, "sessionStorage");
  const asked = trip?.state === answer.state;
  history.replaceState(asked ? trip.entry : null, "", asked ? trip.path : location.pathname + location.search);
  if (!asked) return;
  sessionStorage.removeItem(TRIP_KEY);
  if (answer.login && validId(Number(answer.id))) save(ME_KEY, { id: Number(answer.id), login: answer.login, name: answer.name });
}
function signOut() {
  localStorage.removeItem(ME_KEY);
  if (state.scope === "near") go({ scope: "all" }, { replace: true });
  else show();
}

pinProfile(history, Number(document.documentElement.dataset.profileId));
finishSignIn();
let state = readAddress();
/** Lists by address, so going back shows them at once. */
const lists = new Map();
const people = new Map();
/** The reader's own row and neighbours, by period, sort and account ID. */
const nearby = new Map();
const pendingNearby = new Map();

const listDeadline = () => AbortSignal.timeout(15_000);

async function get(path, signal) {
  const response = await fetch(LEADERBOARD_API + path, { signal });
  if (!response.ok) throw Object.assign(new Error(`Leaderboard returned ${response.status}`), { status: response.status, response });
  const result = await response.json();
  if (result?.version !== undefined && response.headers) {
    result.cache = { control: response.headers.get("cache-control"), age: response.headers.get("age") };
  }
  return result;
}

const listKey = (of = state) => {
  if (of.view !== "people") return `${of.period}|${of.view}`;
  return `${of.period}|${of.sort}|${of.scope === "near" ? "near|" + me() : of.scope}`;
};
/** The ranking of everyone, which also has the totals above every list. */
const everyone = () => ({ ...state, view: "people", scope: "all" });
/** What everyone together used, drawn above every list. */
const everyTool = () => ({ ...state, view: "tools" });
/** Without a rank trend a row has neither its line nor its arrow. */
const hasTrend = () => state.view === "people" && view.hasRankTrend(state.period);
const placeKey = (of = state, id = me()) => `${of.period}|${of.sort}|${id}`;

async function fetchList({ view, period, sort, scope }, offset, refresh, signal, id, includeRank, includeTools, limit) {
  const fresh = refresh ? "&refresh=1" : "";
  if (view !== "people") return { ...await get(`/v1/${view}?period=${period}${fresh}`, signal), done: true };
  const place = `period=${period}&sort=${sort}${fresh}`;
  if (scope === "following") {
    const ids = following();
    const board = ids.length ? await get(`/v1/people?${place}&ids=${ids.join(",")}`, signal) : { rows: [] };
    return { ...board, done: true };
  }
  if (scope === "near") return { ...await fetchNearby({ period, sort }, id, { refresh, full: true, signal }), done: true };
  const around = includeRank && id ? `&around=${id}` : "";
  const extras = around + (includeTools ? "&tools=1" : "") + (limit ? `&limit=${limit}` : "");
  const board = await leaderboardRead.readBoard(`/v1/board?${place}&offset=${offset}`, extras, signal, get);
  // Counted in places, because someone who just left the ranking is missing from the rows.
  const end = offset + PAGE_SIZE;
  return { ...board, end, done: end >= board.people };
}

/** Not being ranked in this period is an answer, not a failure. */
async function readNearby(path) {
  const dispatchedAt = Date.now();
  let board;
  try {
    board = await get(path, listDeadline());
  } catch (error) {
    if (error.status !== 404) throw error;
    const { error: code, version, builtAt, people } = await error.response.json();
    if (code !== "not_ranked" || !Number.isSafeInteger(version) || version < 0) throw error;
    board = { version, builtAt, people, rows: [] };
  }
  return { ...board, complete: true, at: view.boardFreshFrom(board, dispatchedAt) };
}

async function fetchNearby(of, id, { refresh = false, full = false, version, signal } = {}) {
  signal?.throwIfAborted();
  const key = placeKey(of, id);
  const held = nearby.get(key);
  if (!refresh && held && (!full || held.complete) && (version === undefined || held.version >= version) && Date.now() - held.at < FRESH_MS) return held;
  const path = `/v1/board?period=${of.period}&sort=${of.sort}${refresh ? "&refresh=1" : ""}&near=${id}`;
  // A lookup has one network deadline, shared by all readers of that URL.
  if (!pendingNearby.has(path)) {
    pendingNearby.set(path, readNearby(path).finally(() => pendingNearby.delete(path)));
  }
  const pending = pendingNearby.get(path);
  if (!signal) return pending;
  // The list's retry can run out of time while another reader still needs the lookup.
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function updateSiblings(of, version) {
  const key = listKey(of);
  for (const scope of SCOPES) {
    const siblingKey = listKey({ ...of, scope });
    if (siblingKey !== key && view.invalidateOlder(lists, siblingKey, version) && siblingKey === listKey()) {
      paintRows();
      if (!document.hidden && !state.user) void loadList();
    }
  }
}

async function loadList({ more = false, of = state, force = false } = {}) {
  const key = listKey(of);
  const held = lists.get(key);
  const freshMs = of.view === "people" ? FRESH_MS : MIX_FRESH_MS;
  const offsets = of.view === "people" && of.scope === "all" ? (key === listKey() ? currentPages() : [0]) : undefined;
  const fresh = !force && view.hasRanking(held) && Date.now() - held.at < freshMs;
  const needed = fresh ? offsets?.filter(offset => !held.pages?.has(offset)) : offsets;
  const needsRank = () => key === listKey() && me() && of.view === "people" && of.scope !== "near";
  if (more ? !held?.rows || held.done : fresh && !needed?.length) {
    if (!more && needsRank() && !held.loading) void findMe(held);
    return;
  }
  if (held?.loading) {
    if (!more && held.loading === "more") held.refreshAfterPage = true;
    return;
  }
  const entry = held || { rows: null };
  const reusedTotals = key === listKey() && scopeTotals();
  const previousVersion = entry.version;
  lists.set(key, Object.assign(entry, { loading: more ? "more" : true, failed: false }));
  try {
    const id = me();
    // The original read and its one retry share a deadline.
    const signal = listDeadline();
    const startedAt = Date.now();
    const toolsKey = listKey({ ...of, view: "tools" });
    const tools = lists.get(toolsKey);
    const includeTools = offsets && !more && !fresh && !tools?.loading && (!tools?.rows || startedAt - tools.at >= MIX_FRESH_MS);
    if (includeTools) entry.loading = "withTools";
    const { board: next, refreshed } = await view.readBoardPage(entry, { more, force, offsets: needed, visible: offsets, reader: needsRank() ? id : 0 },
      (offset, refresh, includeRank, limit) => fetchList(of, offset, refresh, signal, id, includeRank && !fresh && needsRank(), includeTools && offset === needed?.[0], limit));
    force = refreshed;
    if (lists.get(key) !== entry) return;
    const mix = next.toolMix;
    if (next !== entry && includeTools && mix?.builtAt && lists.get(toolsKey) === tools && !tools?.loading && mix.builtAt >= (tools?.builtAt ?? 0)) {
      // Tools publish separately. Map their age at the edge onto the reader's clock.
      const builtAt = next.servedAt ? startedAt - (next.servedAt - mix.builtAt) - Number(next.cache?.age || 0) * 1000 : mix.builtAt;
      const at = view.boardFreshFrom({ builtAt }, startedAt, MIX_FRESH_MS);
      lists.set(toolsKey, { ...mix, at, done: true });
    }
    if (!more || previousVersion !== next.version) {
      entry.at = next.at ?? view.boardFreshFrom(next, startedAt, freshMs);
      if (of.view === "people") {
        updateSiblings(of, next.version);
        const mine = nearby.get(placeKey(of, id));
        if (mine && (mine.version ?? 0) < next.version) mine.at = 0;
        if (of.scope === "near") rememberNearby(of, id, { ...next, at: entry.at });
      }
    }
    // A retired list can still hold an empty page map. Only All is paginated.
    if (!offsets) delete entry.pages;
    // A refresh can omit a neighbourhood or return a rank miss without totals.
    Object.assign(entry, next, { around: next.around, tokens: next.tokens, cost: next.cost });
    if (entry.pages && entry.pages.size * PAGE_SIZE < entry.end) checkViewport();
  } catch {
    if (lists.get(key) !== entry) return;
    if (of.view === "people" && entry.version > previousVersion) updateSiblings(of, entry.version);
    entry.failed = more && view.hasRanking(entry) ? "more" : "refresh";
  }
  // Older Workers may omit the requested totals. The usual freshness check
  // also handles a failed ranking read without fetching fresh totals twice.
  if (entry.loading === "withTools" && !document.hidden && !state.user && key === listKey(everyone())) {
    void loadList({ of: everyTool() });
  }
  entry.loading = false;
  if (key === listKey()) {
    // Only the read that replaced the totals knows whether All is needed.
    if (reusedTotals && !document.hidden && !state.user && !scopeTotals()) void loadList({ of: everyone() });
    // A personal lookup must never delay publishing a removal or observing the next page.
    if (!entry.failed && needsRank()) void findMe(entry, force);
    paintRows();
  } else if (key === listKey(everyone()) || key === listKey(everyTool())) paintTotals();
  if (more && entry.refreshAfterPage) {
    entry.refreshAfterPage = false;
    if (key === listKey() && !state.user) resumeBoard();
  }
}

const asked = new Map();
/** Asks for a person once at a time, so an old answer cannot arrive after a newer one. */
function loadPerson(id) {
  if (!asked.has(id)) asked.set(id, fetchPerson(id).finally(() => asked.delete(id)));
  return asked.get(id);
}

async function fetchPerson(id) {
  const held = people.get(id);
  if (held?.detail && Date.now() - held.at < FRESH_MS) return;
  try {
    const detail = await get(`/v1/profiles/${id}`, listDeadline());
    if (detail.id !== id) throw new Error("Unexpected GitHub account");
    people.set(id, { detail, at: Date.now() });
  } catch (error) {
    // Someone who left is gone from an open page too; any other failure keeps what it shows.
    const missing = error.status === 404;
    if (missing || !held?.detail) people.set(id, { missing, failed: true });
  }
  if (state.user === id) paintPerson();
}

/** A person floats over the ranking: opening one is a step in the history, changes inside replace it. */
function go(change, { replace = false } = {}) {
  const inside = Boolean(state.user);
  const next = { ...state, ...change };
  const entry = { opened: inside ? history.state?.opened : Boolean(next.user), id: validId(next.user) ? next.user : null };
  if (inside || replace) history.replaceState(entry, "", addressOf(next));
  else history.pushState(entry, "", addressOf(next));
  state = next;
  if (inside && next.user) showPerson();
  else show();
}
/** Closing goes back to the ranking as it was, or to it from a shared link. */
function leavePerson() {
  if (history.state?.opened) history.back();
  else go({ user: null });
}

// ---- Ranking -----------------------------------------------------------------

const SLIDE_MS = 320;
/** The last move of each group's selection. A group drawn again meanwhile carries on with it. */
const slides = new Map();
const pillObserver = new ResizeObserver(entries => { for (const { target } of entries) slidePill(target, false); });
/** The App's sliding selection, in the look and timing the site already copies from it. */
function slidePill(holder, animate = true) {
  const active = holder.querySelector('[aria-pressed="true"]');
  let pill = holder.querySelector(".seg-indicator");
  if (!active?.offsetWidth) return pill?.remove();
  const to = [active.offsetLeft, active.offsetWidth];
  const look = ([left, width]) => ({ width: `${width}px`, transform: `translateX(${left}px)` });
  let slide = slides.get(holder.dataset.group);
  const isThere = String(slide?.to) === String(to);
  if (isThere && pill) return;
  if (!isThere) {
    // Where the selection is at this moment, also when its group was just drawn again.
    const done = slide?.motion?.effect.getComputedTiming().progress ?? 1;
    slide = { from: animate && slide ? slide.from.map((start, index) => start + (slide.to[index] - start) * done) : to, to, at: performance.now() };
    slides.set(holder.dataset.group, slide);
  }
  if (!pill) holder.prepend(pill = h("span", { class: "seg-indicator is-ready is-instant", "aria-hidden": "true" }));
  Object.assign(pill.style, look(to));
  const passed = performance.now() - slide.at;
  if (passed < SLIDE_MS && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    slide.motion = pill.animate([look(slide.from), look(to)], { duration: SLIDE_MS, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    slide.motion.currentTime = passed;
  }
}

function choices(group, entries, current, pick) {
  const holder = document.querySelector(`[data-group="${group}"]`);
  const focused = holder.contains(document.activeElement) ? document.activeElement.dataset.id : "";
  for (const old of holder.querySelectorAll("button")) old.remove();
  holder.append(...entries.map(([id, label]) => button("", label, () => { if (id !== current) pick(id); }, { "aria-pressed": String(id === current), "data-id": id })));
  if (!holder.matches(".lb-kinds")) {
    slidePill(holder);
    pillObserver.observe(holder);
  }
  if (focused) holder.querySelector(`[data-id="${focused}"]`)?.focus({ preventScroll: true });
}
const periodChoices = (group) => choices(group, PERIODS.map(id => [id, app(PERIOD_LABELS[id])]), state.period, period => { picked = NO_DAY; go({ period }); });

function title() {
  const month = new Date().toLocaleDateString(locale(), { month: "long" });
  return say(state.period, { month });
}

const sortedTitle = (title) => `${title} · ${app(`leaderboard.sort.${state.sort}`)}`;

/** The header: a way to sign in, or who did. */
function paintAccount() {
  const who = account();
  const entry = byId("lbSignIn");
  const menu = byId("lbAccount");
  entry.hidden = Boolean(who);
  menu.hidden = !who;
  entry.textContent = say("signIn");
  entry.onclick = signIn;
  if (!who) return;
  const summary = menu.querySelector("summary");
  summary.setAttribute("aria-label", nameOf(who));
  if (summary.dataset.of !== `${who.id}`) put(summary, avatar(who, 28));
  summary.dataset.of = who.id;
  const item = (label, run) => button("", label, run, { role: "menuitem" });
  put(menu.querySelector(".lang-pop"), h("p", {}, h("b", {}, nameOf(who)), h("small", {}, `@${who.login}`)),
    people.get(who.id)?.missing ? null : item(say("myPage"), () => go({ user: who.id, login: who.login })),
    item(say("manage"), () => location.assign(`${LEADERBOARD_API}/account`)), item(say("signOut"), signOut));
}

function paintBoard() {
  document.title = `${title()} · Token Monitor`;
  periodChoices("period");
  choices("view", [["people", say("members")], ["tools", app("leaderboard.tools")], ["models", app("leaderboard.models")]], state.view, next => go({ view: next, scope: "all" }));
  choices("scope", state.view !== "people" ? [] : SCOPES.filter(id => id !== "near" || me()).map(id => [id, app(`leaderboard.scope.${id}`)]), state.scope, scope => go({ scope }));
  // It finds people, so it stays with their list.
  byId("lbSearch").hidden = state.view !== "people";
  const input = byId("lbSearch").querySelector("input");
  input.placeholder = say("search");
  input.setAttribute("aria-label", say("search"));
  paintRows();
  paintAccount();
  refreshBoard();
}

const currentPages = () => view.visiblePages(byId("lbRows"));

function fillVisible() {
  const list = lists.get(listKey());
  if (!state.user && !document.hidden && list?.pages && list.pages.size * PAGE_SIZE < list.end && !list.failed && !list.loading
    && currentPages().some(offset => !list.pages.has(offset) && offset < list.people)) void loadList();
}

const { resume: resumeBoard, schedule: scheduleRefresh, stop: stopRefresh, checkViewport } = view.onLeaderboardReturn(document, () => {
  if (state.user) refreshPerson();
  else refreshBoard();
}, fillVisible);

// Nearby and Following also carry the totals for the entire publication.
// Never use their rows as an All page.
function scopeTotals() {
  if (state.view !== "people" || state.scope === "all") return;
  const list = lists.get(listKey());
  if (view.hasRanking(list) && !list.failed && list.version != null
    && list.people != null && list.tokens != null && list.cost != null) return list;
}

function refreshBoard() {
  if (state.user || document.hidden) return stopRefresh();
  scheduleRefresh();
  const key = listKey();
  const reuse = scopeTotals();
  void loadList();
  if (!reuse && key !== listKey(everyone())) void loadList({ of: everyone() });
  if (key !== listKey(everyTool()) && lists.get(listKey(everyone()))?.loading !== "withTools") {
    void loadList({ of: everyTool() });
  }
}

function rememberNearby(of, id, mine) {
  const key = placeKey(of, id);
  if (nearby.get(key)?.version > mine.version) return;
  nearby.set(key, mine);
  const tab = lists.get(listKey({ ...of, view: "people", scope: "near" }));
  if (me() === id && tab && !tab.loading && tab.version !== mine.version) tab.at = 0;
  if (!mine.rows.length && me() === id) void loadPerson(id).then(() => { paintPin(); paintAccount(); });
}

// A previously prefetched totals page can become the visible ranking.
async function findMe(board, force = false) {
  const of = state;
  const id = me();
  const version = board?.version;
  const held = nearby.get(placeKey());
  if (held && Date.now() - held.at < FRESH_MS && (version === undefined || held.version === version)) return;
  try {
    const local = of.scope === "all" && board && view.nearbyFromPage(board, id);
    if (board) board.nearPending = !local;
    let mine = local ? { ...local, version, people: board.people, builtAt: board.builtAt, at: board.at }
      : await fetchNearby(of, id, { version, refresh: force });
    if (!force && mine.version < version) {
      force = true;
      mine = await fetchNearby(of, id, { refresh: true });
    }
    if (id !== me()) return;
    const key = listKey(of);
    const current = lists.get(key);
    if (board && mine.version > current?.version) {
      // Replacing the entry also retires any pending page of the old list.
      rememberNearby(of, id, mine);
      view.invalidateOlder(lists, key, mine.version);
      lists.set(key, { ...lists.get(key), loading: false, failed: force && "refresh" });
      updateSiblings(of, mine.version);
      if (key === listKey()) {
        // Retire the old DOM now, even if the replacement must wait for visibility.
        paintRows();
        if (!force && !document.hidden && !state.user) void loadList({ force: true });
      }
      return;
    }
    if (board && current !== board) return;
    if (board?.version !== undefined && mine.version !== board.version) return;
    rememberNearby(of, id, mine);
    if (!board && state.user) {
      for (const scope of SCOPES) view.invalidateOlder(lists, listKey({ ...of, view: "people", scope }), mine.version);
    }
  } catch { /* An unavailable rank leaves the public list usable. */ }
  finally {
    if (board && board.version === version) board.nearPending = false;
    if (!board || board === lists.get(listKey())) paintPin();
  }
}

function paintHead() {
  const head = byId("lbHead");
  const isPeople = state.view === "people";
  const focused = head.contains(document.activeElement) ? document.activeElement.dataset.id : "";
  // While another list loads, the rows of the last one are still below it, or its free places.
  const shown = isPeople && byId("lbRows").querySelector(".lb-row");
  const trends = shown ? !shown.matches(".is-plain") : hasTrend();
  head.className = `lb-row lb-head${trends ? "" : " is-plain"}`;
  put(head, h("span"), h("span", {}, isPeople ? say("members") : app(`leaderboard.${state.view}`)),
    trends ? h("span", { class: "lb-trend" }, app("leaderboard.rankTrend")) : null, h("span", { class: "lb-mix" }, say(isPeople ? "mix" : "people")),
    ...SORTS.map(id => (isPeople
      ? button(figureClass(id), app(`leaderboard.sort.${id}`), () => { if (state.sort !== id) go({ sort: id }); }, { "data-id": id, "aria-label": `${app("leaderboard.sort")}: ${app(`leaderboard.sort.${id}`)}`, "aria-pressed": String(state.sort === id) })
      : h("span", { class: figureClass(id) }, app(`leaderboard.sort.${id}`)))));
  if (focused) head.querySelector(`[data-id="${focused}"]`)?.focus({ preventScroll: true });
}
const figureClass = (id) => `lb-figure is-${id}${id === (state.view === "people" ? state.sort : "tokens") ? " is-sorted" : ""}`;
const figure = (row, id) => h("span", { class: figureClass(id) }, amount(row, id));

function personRow(row, note = `@${row.login}`) {
  const mix = h("span", { class: "lb-mix" }, row.tools.map(tool => h("i", { style: { "flex-grow": tool.tokens, "--c": toolColor(tool.name) } })));
  mix.dataset.tip = row.tools.map(tool => `${toolName(tool.name)}\t${tokens(tool.tokens)}`).join("\n");
  return h("a", { class: `lb-row${hasTrend() ? "" : " is-plain"}${isMe(row) ? " is-me" : ""}`, href: addressOf({ ...state, user: row.id, login: row.login }), "data-person": row.id, style: { "--c": toolColor(row.tools[0]?.name) } },
    h("span", { class: `lb-rank${row.rank <= 3 ? ` is-top-${row.rank}` : ""}` }, count(row.rank)),
    h("span", { class: "lb-who" }, avatar(row, 36), h("span", {}, h("b", {}, nameOf(row), liveNote(row)), h("small", {}, note))),
    hasTrend() ? rankChart(row.trend || [], 130, 24) : null, mix, SORTS.map(id => figure(row, id)));
}

function mixRow(row, index, most) {
  const isTool = state.view === "tools";
  // Many tools or models at once, so the row has no place of its own.
  const isRest = row.name === "other";
  return h("div", { class: "lb-row is-plain", style: { "--c": isTool ? toolColor(row.name) : modelColor(row.name) } },
    h("span", { class: `lb-rank${index < 3 && !isRest ? ` is-top-${index + 1}` : ""}` }, isRest ? "" : String(index + 1)),
    h("span", { class: "lb-who" }, isTool ? icon(row.name) : modelIcon(row.name), h("span", {}, h("b", {}, isTool ? toolName(row.name) : modelName(row.name)), h("small", {}, isRest && !isTool ? say("unlisted") : say("users", { count: count(row.people) })))),
    h("span", { class: "lb-mix is-share" }, h("i", { style: { width: `${row.people / most * 100}%` } })), figure(row, "tokens"), figure(row, "cost"));
}

const ghost = (kind = "", width = null) => h("i", { class: `lb-ghost ${kind}`, style: width ? { width } : {} });

/** The places of a list that is loading, or that nobody has taken yet. */
function ghostRows(length = 12, taken = 0) {
  const isPeople = state.view === "people";
  return Array.from({ length }, (_, index) => h("div", { class: `lb-row is-pending${hasTrend() ? "" : " is-plain"}`, "aria-hidden": "true", style: { opacity: 1 - index / (length + 1) } },
    h("span", { class: "lb-rank" }, taken === null ? "—" : String(taken + index + 1)),
    h("span", { class: "lb-who" }, ghost("is-face"), ghost("", "46%")), hasTrend() ? h("span", { class: "lb-trend" }, ghost()) : null, h("span", { class: "lb-mix" }, ghost()),
    ...SORTS.map(id => h("span", { class: figureClass(id) }, ghost("is-end")))));
}

const unavailable = (retry) => h("div", { class: "lb-empty" }, h("p", {}, app("leaderboard.errorUnavailable")), button("lb-button", app("leaderboard.retry"), retry));

/** What everyone used in this period. The last totals stay until the next ones arrive. */
function paintTotals() {
  paintTools();
  const ranking = scopeTotals() || lists.get(listKey(everyone()));
  if (ranking?.rows && !view.hasRanking(ranking)) return;
  const holder = byId("lbTotals");
  holder.classList.toggle("is-loading", !ranking?.rows && !ranking?.failed);
  if (ranking?.rows && !ranking.people) return put(holder, h("p", {}, app("leaderboard.empty")));
  if (!ranking?.rows && !ranking?.failed && holder.childElementCount) return;
  const total = (label, value) => h("div", {}, h("span", {}, label), h("b", {}, ranking?.rows ? value() : ranking?.failed ? "—" : ghost("is-figure")));
  put(holder, total(app("leaderboard.sort.tokens"), () => tokens(ranking.tokens)), total(say("estimated"), () => view.costSummary(document, cost, ranking.cost)), total(say("members"), () => count(ranking.people)));
}

const LEGEND_TOOLS = 6;
const BAND_TOOLS = 12;
/** Which tools everyone's tokens went to. The last picture stays until the next one arrives. */
function paintTools() {
  const list = lists.get(listKey(everyTool()));
  const holder = byId("lbTools");
  holder.classList.toggle("is-loading", !list?.rows && !list?.failed);
  if (!list?.rows && !list?.failed) {
    if (holder.childElementCount) return;
    holder.dataset.of = "";
    return holder.replaceChildren(h("div", { class: "lb-mix" }, ghost()));
  }
  // Drawn once, so more rows arriving below take neither the focus nor the note away.
  const of = `${listKey(everyTool())}|${list.at}|${locale()}`;
  if (holder.dataset.of === of) return;
  holder.dataset.of = of;
  const rows = list.rows || [];
  const named = rows.filter(row => row.name !== "other").slice(0, BAND_TOOLS);
  const rest = { name: "other", tokens: 0, cost: 0 };
  for (const row of rows) if (!named.includes(row)) { rest.tokens += row.tokens; rest.cost += row.cost; }
  const parts = [...named, ...(rest.tokens ? [rest] : [])];
  const part = (row) => h("i", { style: { "flex-grow": row.tokens, "--c": toolColor(row.name) }, "data-tip": `${toolName(row.name)}\n${app("leaderboard.sort.tokens")}\t${tokens(row.tokens)}\n${app("leaderboard.sort.cost")}\t${cost(row.cost)}` });
  holder.replaceChildren(...(parts.length ? [h("div", { class: "lb-mix", ...stepped(app("leaderboard.tools")), "aria-valuenow": "0" }, parts.map(part)),
    h("ul", {}, parts.slice(0, LEGEND_TOOLS).map(row => h("li", { style: { "--c": toolColor(row.name) } }, toolName(row.name), h("b", {}, tokens(row.tokens)))))] : []));
}

let moreObserver;
let ownObserver;
/** Rows already on the page stay there; only a new list replaces them. */
let painted = { key: "", rows: 0, at: 0 };

let replay;
function paintReplay(list) {
  const launch = byId("lbReplay");
  const key = `${listKey()}|${locale()}|${me()}`;
  const selected = hasTrend() ? view.replayRows(list?.rows ?? []) : [];
  launch.hidden = !selected.length;
  if (replay && (launch.hidden || replay.key !== key)) {
    replay.close();
    replay = null;
  }
  if (state.user) replay?.pause();
  launch.textContent = app("leaderboard.replay");
  launch.setAttribute("aria-expanded", String(Boolean(replay)));
  launch.onclick = () => {
    if (replay) {
      replay.close();
      replay = null;
    } else {
      const { period, sort } = state;
      const player = view.openReplay(byId("lbReplayHost"), selected.map(row => row.id), sort,
        (ids, metric) => get(`/v1/people?period=${period}&sort=${metric}&ids=${ids.join(",")}&replay=1`, listDeadline()),
        app, person => personRow({ ...selected.find(row => row.id === person.id), ...person }), tokens, cost, {
          beforeReveal() {
            const focused = document.activeElement;
            if (byId("lbHead").contains(focused) || byId("lbRows").contains(focused)) launch.focus({ preventScroll: true });
          }
        });
      replay = { key, ...player };
    }
    launch.setAttribute("aria-expanded", String(Boolean(replay)));
  };
}

function paintRows() {
  const list = lists.get(listKey());
  paintReplay(list);
  const holder = byId("lbRows");
  moreObserver?.disconnect();
  ownObserver?.disconnect();
  paintTotals();
  const signature = `${listKey()}|${locale()}|${me()}|${list?.version}`;
  holder.classList.toggle("is-loading", !list?.rows && !list?.failed);
  if (!list?.rows || (list.failed && !list.rows.length)) {
    if (list?.failed) holder.replaceChildren(unavailable(() => void loadList()));
    else holder.replaceChildren(...ghostRows());
    painted = { key: "", rows: 0, at: 0 };
  } else {
    const appending = painted.key === signature && painted.at === list.at && painted.rows < list.rows.length && list.rows[0] === painted.first;
    const most = Math.max(1, ...list.rows.map(row => row.people || 0));
    const start = appending ? painted.rows : 0;
    const fresh = list.rows.slice(start).map((row, index) => {
      if (state.view !== "people") return mixRow(row, index, most);
      const node = row.placeholder ? ghostRows(1, row.rank - 1)[0] : personRow(row);
      const offset = Math.floor((row.rank - 1) / PAGE_SIZE) * PAGE_SIZE;
      if (state.scope === "all" && (index === 0 || list.rows[start + index - 1].rank <= offset)) node.dataset.pageOffset = String(offset);
      return node;
    });
    const focused = !appending && holder.contains(document.activeElement) && document.activeElement.dataset.person;
    if (!appending) holder.replaceChildren();
    holder.querySelector(".lb-empty")?.remove();
    holder.append(...fresh);
    if (focused) fresh.find(row => row.dataset.person === focused)?.focus({ preventScroll: true });
    const isWholeBoard = state.view === "people" && state.scope === "all";
    if (!list.rows.length && isWholeBoard) holder.replaceChildren(...ghostRows());
    else if (!list.rows.length) holder.replaceChildren(h("p", { class: "lb-empty" }, app(state.scope === "following" ? "leaderboard.followingEmpty" : "leaderboard.empty")));
    else if (!appending && isWholeBoard && list.done && list.people < SHORT_BOARD) holder.append(...ghostRows(SHORT_BOARD - list.people, list.people));
    painted = { key: signature, rows: list.rows.length, at: list.at, first: list.rows[0] };
    // Watching again right after a failure would ask the service without pause.
    if (list.failed === "refresh") holder.append(unavailable(() => void loadList({ force: true })));
    else if (list.failed === "more") holder.append(unavailable(() => void loadList({ more: true })));
    else if (!list.done && view.hasRanking(list)) {
      // One callback can carry both "out of view" and "in view".
      moreObserver = new IntersectionObserver(entries => { if (!document.hidden && !state.user && entries.some(entry => entry.isIntersecting)) void loadList({ more: true }); }, { rootMargin: "1200px" });
      if (list.rows.length) moreObserver.observe(holder.lastElementChild);
    }
  }
  paintHead();
  paintPin();
}

/** The bottom bar: the reader's place while their row is off screen, or how to join. */
function paintPin() {
  const pin = byId("lbPin");
  const held = nearby.get(placeKey());
  const list = lists.get(listKey());
  const mismatch = list?.version !== undefined && list.version !== held?.version;
  if (mismatch && list.nearPending && state.view === "people" && state.scope !== "near" && me()) {
    pin.hidden = false;
    pin.className = "lb-glass";
    pin.replaceChildren(...ghostRows(1, null));
    return;
  }
  const rows = held?.rows || [];
  const mine = rows.find(isMe);
  pin.hidden = state.view !== "people" || state.scope === "near" || (Boolean(me()) && (mismatch || (!mine && !people.get(me())?.missing)));
  if (pin.hidden) return;
  if (!mine) {
    pin.className = "lb-glass is-invite";
    pin.replaceChildren(h("span", {}, me() ? say("unranked", { login: account().login }) : say("invite")), h("a", { class: "lb-button is-primary", href: "../#download" }, say("get")));
    return;
  }
  // The place above, or for first place the one below.
  const rival = rows.find(row => row.rank === (mine.rank - 1 || 2));
  const distance = rival && app(mine.rank === 1 ? "leaderboard.lead" : "leaderboard.gap", { value: short(Math.abs(rival[state.sort] - mine[state.sort])), rank: rival.rank });
  pin.className = pin.classList.contains("is-away") ? "lb-glass is-away" : "lb-glass";
  pin.replaceChildren(personRow(mine, distance));
  const inList = byId("lbRows").querySelector(".is-me");
  if (!inList) return pin.classList.remove("is-away");
  ownObserver?.disconnect();
  ownObserver = new IntersectionObserver(entries => { pin.classList.toggle("is-away", entries.at(-1).isIntersecting); });
  ownObserver.observe(inList);
}

// ---- Search ------------------------------------------------------------------

function setupSearch() {
  const box = byId("lbSearch");
  const input = box.querySelector("input");
  const found = box.querySelector("div");
  let timer;
  let asked = 0;
  let shown = "";
  const close = () => { asked += 1; found.hidden = true; };
  const run = async () => {
    const query = input.value.trim();
    if (!query) return close();
    const own = asked += 1;
    const rows = await get(`/v1/search?q=${encodeURIComponent(query)}`).then(answer => answer.rows, () => null);
    if (own !== asked || query !== input.value.trim()) return;
    shown = query;
    found.replaceChildren(...(rows?.length ? rows.slice(0, 8).map(row => h("a", { href: addressOf({ ...state, user: row.id, login: row.login }), "data-person": row.id }, avatar(row, 26), h("b", {}, nameOf(row), liveNote(row)), h("small", {}, `@${row.login}`)))
      : [h("p", {}, rows ? say("noMatch") : app("leaderboard.errorUnavailable"))]));
    found.hidden = false;
  };
  input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(run, 200); });
  input.addEventListener("focus", () => {
    const query = input.value.trim();
    if (query && query === shown) found.hidden = false;
    else if (query) void run();
  });
  box.addEventListener("keydown", event => {
    const links = [...found.querySelectorAll("a")];
    const at = links.indexOf(document.activeElement);
    if (event.key === "Escape") { close(); input.focus(); }
    else if (event.key === "Enter" && document.activeElement === input) links[0]?.click();
    else if (event.key === "ArrowDown" && links.length) links[Math.min(at + 1, links.length - 1)].focus();
    else if (event.key === "ArrowUp" && at >= 0) (links[at - 1] || input).focus();
    else return;
    event.preventDefault();
  });
  document.addEventListener("pointerdown", event => { if (box.contains(event.target)) return; close(); input.blur(); });
  box.addEventListener("click", event => { if (event.target.closest("a")) { close(); input.value = ""; } });
}

// ---- One person --------------------------------------------------------------

let heatMetric = "tokens";
/** Whether the days are split by tools or by models. */
let dailyKind = "tools";
/** The day picked in the calendar, and whose it is. */
const NO_DAY = { id: null, date: "" };
let picked = NO_DAY;
/** Which figure below the calendar keeps its days bright. */
let lit = -1;
const KINDS = {
  tools: { label: "leaderboard.tools", mark: icon, name: toolName, color: toolColor },
  models: { label: "leaderboard.models", mark: modelIcon, name: modelName, color: modelColor }
};

function heatmap(detail, cell, gap) {
  const rows = charts.computeHeatmapIntensities(detail.days.map(([date, tokens_, cost_]) => ({ date, tokens: tokens_, cost: cost_ })));
  const start = new Date(`${detail.today}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - YEAR_DAYS);
  return charts.contribHeatmap(rows, { cell, gap, intensityKey: heatMetric === "cost" ? "costIntensity" : "tokenIntensity", startDate: start.toISOString().slice(0, 10), endDate: detail.today });
}

function dayLabel(date) {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString(locale(), { month: "short", day: "numeric", timeZone: "UTC" });
}

function monthLabel({ label }) {
  return new Date(`${label.slice(0, 7)}-01T00:00:00Z`).toLocaleDateString(locale(), { month: "short", timeZone: "UTC" });
}

function dailyBars(detail) {
  const { name: nameFor, color } = KINDS[dailyKind];
  const { days, names, colors, most } = view.dailyMix(detail, dailyKind, state.sort, color);
  const paint = (name) => colors.get(name) || "var(--ink-mute)";
  const bar = ({ date, total, parts }) => h("span", { "data-tip": [`${dayLabel(date)}\t${short(total)}`, ...parts.map(([name, value]) => `${nameFor(name)}\t${short(value)}`)].join("\n") },
    h("i", { style: { height: `${total / most * 100}%` } }, parts.map(([name, value]) => h("u", { style: { "flex-grow": value / total * 100, "--c": paint(name) } }))));
  return h("div", { class: "lb-daily" }, h("div", { "data-focus": "daily", ...stepped(say("daily")) }, days.map(bar)),
    h("p", {}, h("span", {}, dayLabel(days[0].date)), h("span", {}, dayLabel(days.at(-1).date))),
    h("ul", {}, names.map(name => h("li", { style: { "--c": paint(name) } }, nameFor(name)))));
}

function shareRow(mark, name, value, note, width, color) {
  return h("div", { class: "lb-share-row", style: { "--c": color } }, mark, h("span", {}, name), h("b", {}, value), h("small", {}, note), h("u", {}, h("i", { style: { width: `${width}%` } })));
}

const section = (heading, note, ...content) => h("section", {}, h("h3", {}, heading, h("small", {}, note)), ...content);

/** Tools or models with their bars. What has no public name is many things at once, so it comes last at any size. */
function shareRows(rows, kind) {
  const { mark, name, color } = KINDS[kind];
  const most = Math.max(...rows.map(row => row.tokens), 1);
  return rows.slice(0, SHARES).sort((a, b) => (a.name === "other") - (b.name === "other"))
    .map(row => shareRow(mark(row.name), name(row.name), tokens(row.tokens), cost(row.cost), row.tokens / most * 100, color(row.name)));
}

/** Token types in the order and colours of the App's Dashboard. */
const TYPES = [["input", "dashboard.anatomy.input", "var(--sky)"], ["cacheRead", "dashboard.anatomy.cacheRead", "var(--mint)"], ["cacheWrite", "dashboard.anatomy.cacheWrite", "#b394f4"], ["output", "leaderboard.output", "#f4a073"], ["unclassified", "dashboard.tooltip.unclassified", "var(--ink-mute)"]];
/** One bar for all types, with the amounts below it. */
function typeBar(totals) {
  const share = (value, total) => new Intl.NumberFormat(locale(), { style: "percent", maximumFractionDigits: 1 }).format(value / total);
  const prompt = totals.cacheRead + totals.cacheWrite + totals.input;
  const types = TYPES.filter(([key]) => totals[key] > 0);
  return [h("div", { class: "lb-mix", "data-focus": "types", ...stepped(app("dashboard.anatomy.title")) }, types.map(([key, label, color]) => h("i", { style: { "flex-grow": totals[key] / totals.tokens * 100, "--c": color }, "data-tip": `${app(label)}\n${tokens(totals[key])}\t${share(totals[key], totals.tokens)}` }))),
    h("ul", {}, types.map(([key, label, color]) => h("li", { style: { "--c": color } }, app(label), h("b", {}, tokens(totals[key])))),
      prompt ? h("li", { class: "is-rate" }, app("dashboard.hero.cacheHit"), h("b", {}, share(totals.cacheRead, prompt))) : null)];
}

/** What the period was made of, or the day picked in the calendar. */
function usageLists(detail) {
  const date = picked.id === detail.id ? picked.date : "";
  const day = date && view.dayOf(detail, date);
  // Without usage in this period there is nothing to split up.
  const mix = view.mixOf(detail, state.period, date);
  const { totals = {} } = mix || {};
  const during = day ? "" : app(PERIOD_LABELS[state.period]);
  return h("div", { class: "lb-use" },
    day ? h("header", {}, h("h3", {}, dayLabel(day[0])), h("b", {}, `${count(day[1])} ${app("leaderboard.sort.tokens")}`), h("span", {}, cost(day[2])),
      // A day without tokens is not in the list, and may have had messages.
      day[1] ? h("span", {}, `${app("dashboard.stat.messages")} ${count(day[3])}`) : null,
      button("lb-button", app(PERIOD_LABELS[state.period]), () => pickDay(document.querySelector(".lb-heat .is-picked")))) : null,
    totals.tokens ? [h("div", { class: "lb-types" }, section(app("dashboard.anatomy.title"), during, typeBar(totals))),
      h("div", { class: "lb-shares" }, Object.keys(KINDS).map(kind => section(app(KINDS[kind].label), during, shareRows(mix[kind], kind))))] : null);
}

/** All time, beside the name. */
const TOTALS = ["dashboard.stat.totalTokens", "dashboard.stat.totalCost", "dashboard.stat.messages"];
/** What the calendar adds up to, below it. */
const DAY_FIGURES = ["trends.activeDays", "trends.currentStreak", "trends.longestStreak", "trends.peakDay"];
/** The name on GitHub, with the mark from the page's header. */
const githubLink = ({ login }) => h("a", { href: githubProfileUrl(login), rel: "noopener", "aria-label": `GitHub @${login}` }, document.querySelector(".nav-github-link svg").cloneNode(true), `@${login}`);

const totalList = (values) => h("dl", { class: "lb-total" }, TOTALS.map((label, index) => h("div", {}, h("dd", {}, values[index]), h("dt", {}, app(label)))));

/** Each figure about the days, with the days it is about. */
function dayFigures(detail) {
  const { activeDays, streak, peak } = detail;
  const dates = view.figureDays(detail);
  return [count(activeDays), count(streak.current), count(streak.longest), tokens(peak.tokens)].map((value, index) => [value, dates[index]]);
}

/** Leaves only the days of one figure bright in the calendar, and names them above it. -1 brings all of them back. */
function lightDays(at) {
  const holder = byId("lbPerson");
  const { detail } = people.get(state.user) || {};
  if (!detail || !holder.querySelector(".lb-stats button")) return;
  const dates = dayFigures(detail)[at]?.[1] || [];
  const bright = new Set(dates);
  const heat = holder.querySelector(".lb-heat");
  heat.classList.toggle("is-lit", bright.size > 0);
  for (const cell of heat.querySelectorAll(".heat")) cell.classList.toggle("is-on", bright.has(cell.dataset.d));
  holder.querySelector(".lb-range").textContent = at > 0 && dates.length ? [...new Set([dates[0], dates.at(-1)])].map(dayLabel).join(" – ") : "";
  holder.querySelectorAll(".lb-stats button").forEach((figure, index) => figure.setAttribute("aria-pressed", String(index === lit)));
  // A narrow screen shows only a part of the year: the middle of these days, the day picked, or else the newest weeks.
  const shown = at > 0 && dates.length ? dates : [heat.querySelector(".is-picked")?.dataset.d];
  const [first, last] = [shown[0], shown.at(-1)].map(date => heat.querySelector(`[data-d="${date}"]`)?.getBoundingClientRect());
  heat.scrollLeft = first && last ? heat.scrollLeft + (first.left + last.right) / 2 - heat.getBoundingClientRect().left - heat.clientWidth / 2 : heat.scrollWidth;
}

/** The panel while its numbers are on the way: the same parts in the same places. */
function pendingPerson() {
  const showTrend = view.hasRankTrend(state.period);
  const row = [...lists.values()].flatMap(list => list.rows || []).find(other => other.id === state.user);
  const face = row ? avatar(row, 76) : ghost("is-face");
  if (row) face.dataset.of = row.id;
  const canvas = h("div", { class: "lb-heat" });
  canvas.innerHTML = charts.heatmapSvg(heatmap({ days: [], today: new Date().toISOString().slice(0, 10) }, 16, 4), { radius: 3.5, monthLabel });
  const shares = () => Array.from({ length: 4 }, () => h("div", { class: "lb-share-row" }, null, ghost("", "60%"), h("b", {}, ghost("", "38px")), h("small", {}, ghost("is-end")), h("u")));
  return [h("header", { class: "lb-profile" }, face, h("div", {}, h("h2", {}, row ? nameOf(row) : ghost("is-figure")), h("p", {}, row ? githubLink(row) : null)), totalList(TOTALS.map(() => ghost("is-figure"))), h("div", { class: "lb-actions" }, ghost("is-action"))),
    h("div", { class: "lb-now" }, h("div", { class: "lb-standing" }, h("div", {}, h("span", {}, title()), h("strong", {}, ghost("is-figure"))), SORTS.map(id => h("div", {}, h("span", {}, app(`leaderboard.sort.${id}`)), h("b", {}, ghost("is-figure")))), h("div", { class: "lb-periods", "data-group": "person-period" })),
    h("div", { class: showTrend ? "lb-pair" : "lb-pair is-single" }, section(sortedTitle(say("daily")), "", ghost("is-chart")),
      showTrend ? section(app("leaderboard.rankTrend"), "", ghost("is-chart")) : null)),
    h("section", { class: "lb-activity" }, h("h3", {}, app("dashboard.heatmap.title")), canvas, h("div", { class: "lb-stats" }, DAY_FIGURES.map(label => h("button", { type: "button", disabled: "" }, h("b", {}, ghost("is-figure")), h("span", {}, app(label)))))),
    h("div", { class: "lb-use" }, h("div", { class: "lb-types" }, section(app("dashboard.anatomy.title"), "", h("div", { class: "lb-mix" }, ghost()), h("ul", {}, h("li", {}, ghost("", "120px"))))),
      h("div", { class: "lb-shares" }, ["leaderboard.tools", "leaderboard.models"].map(label => section(app(label), "", shares()))))];
}

function paintPerson() {
  const holder = byId("lbPerson").firstElementChild;
  const { detail, missing, failed } = people.get(state.user) || {};
  const close = h("div", { class: "lb-close" }, button("", "", () => byId("lbPerson").close(), { "aria-label": say("close"), "data-focus": "close" }));
  if (!detail) {
    document.title = `@${state.login} · Token Monitor`;
    byId("lbPerson").setAttribute("aria-label", document.title);
    const text = missing ? say("notFound") : app("leaderboard.errorUnavailable");
    if (!failed) {
      const focused = holder.contains(document.activeElement) ? document.activeElement.dataset.id : "";
      put(holder, close, pendingPerson());
      periodChoices("person-period");
      if (focused) holder.querySelector(`[data-id="${focused}"]`)?.focus({ preventScroll: true });
      return;
    }
    holder.replaceChildren(close, h("div", { class: "lb-empty" }, h("p", {}, text), missing ? null : button("lb-button", app("leaderboard.retry"), () => void loadPerson(state.user))));
    return;
  }
  const { periods, totals, login } = detail;
  if (state.login !== login) {
    state = { ...state, login };
    history.replaceState(history.state, "", addressOf(state));
  }
  const standing = periods[state.sort][state.period];
  const mine = isMe(detail);
  const { full, label } = view.followChoice(following(), detail.id);
  const past = view.rankTrend(detail, state.sort, state.period);
  const ranks = past.map(entry => entry[1]);
  const moved = new Set(ranks).size > 1;
  document.title = `${nameOf(detail)} · Token Monitor`;
  byId("lbPerson").setAttribute("aria-label", `@${login}`);

  // Kept across repaints, so the picture does not blink.
  const shown = holder.querySelector(".lb-profile > .lb-avatar");
  const face = shown?.dataset.of === `${detail.id}` ? shown : avatar(detail, 76);
  face.dataset.of = detail.id;
  const actions = h("div", { class: "lb-actions" },
    mine ? null : button("lb-button", app(label, { count: view.FOLLOW_LIMIT }), () => {
      const { next } = view.followChoice(following(), detail.id);
      if (next) save(FOLLOWING_KEY, next);
      for (const key of lists.keys()) if (key.endsWith("|following")) lists.delete(key);
      paintPerson();
    }, { "data-focus": "follow", disabled: full }),
    button("lb-button is-primary", say("share"), () => void openShare(detail), { "data-focus": "share" }));

  const rise = view.rankLine(ranks, 560, 120);
  const [x, y] = rise.match(/([\d.]+),([\d.]+)$/)?.slice(1) || [];
  const trend = h("div", { class: "lb-rise" });
  if (rise) trend.innerHTML = `${charts.areaLineSvg({ width: 560, height: 120, linePath: rise, areaPath: `${rise}V120H2Z` })}<i style="left:${x / 5.6}%;top:${y / 1.2}%"></i>`;

  const canvas = h("div", { class: "lb-heat", "data-focus": "heat", ...stepped(app("dashboard.heatmap.title"), 7) });
  canvas.innerHTML = charts.heatmapSvg(heatmap(detail, 16, 4), { radius: 3.5, monthLabel });
  if (picked.id === detail.id) canvas.querySelector(`[data-d="${picked.date}"]`)?.classList.add("is-picked");
  const metric = h("div", { class: "lb-tabs", "data-group": "heat" });
  const legend = h("div", { class: "lb-legend" }, app("home.less"), [0, 1, 2, 3, 4].map(level => h("i", { class: `lvl-${level}` })), app("home.more"));

  const own = nearby.get(placeKey())?.rows.find(isMe);
  const difference = own && standing && !mine ? standing[state.sort] - own[state.sort] : 0;
  const focused = holder.contains(document.activeElement) ? document.activeElement.dataset.focus || document.activeElement.dataset.id : "";
  put(holder, close,
    h("header", { class: "lb-profile" }, face, h("div", {}, h("h2", {}, nameOf(detail), liveNote(detail)), h("p", {}, githubLink(detail))), totalList([tokens(totals.tokens), view.costSummary(document, cost, totals.cost), tokens(totals.messages)]), actions),
    h("div", { class: "lb-now" }, h("div", { class: "lb-standing" },
      h("div", {}, h("span", {}, title()), h("strong", {}, standing ? count(standing.rank) : "—", standing ? h("small", {}, `/ ${count(standing.people)}`) : null, standing?.move ? move(standing.move) : null)),
      SORTS.map(id => h("div", {}, h("span", {}, app(`leaderboard.sort.${id}`)), h("b", {}, standing ? amount(standing, id) : "—"))),
      h("div", { class: "lb-periods", "data-group": "person-period" })),
    difference ? h("p", { class: "lb-gap" }, app(difference > 0 ? "leaderboard.more" : "leaderboard.less", { value: short(Math.abs(difference)) })) : null,
    h("div", { class: `lb-pair${moved ? "" : " is-single"}` },
      h("section", {}, h("h3", {}, sortedTitle(say("daily")), h("div", { class: "lb-tabs", "data-group": "daily" })), dailyBars(detail)),
      moved ? section(app("leaderboard.rankTrend"), app("leaderboard.best", { rank: Math.min(...ranks) }), trend, h("p", { class: "lb-ends" }, h("span", {}, dayLabel(past[0][0])), h("span", {}, dayLabel(past.at(-1)[0])))) : null)),
    h("section", { class: "lb-activity" }, h("h3", {}, h("span", {}, app("dashboard.heatmap.title")), h("small", { class: "lb-range", role: "status" }), legend, metric), canvas,
      h("div", { class: "lb-stats" }, dayFigures(detail).map(([value, dates], index) => h("button", { type: "button", "data-focus": `days-${index}`, ...(dates.length ? {} : { disabled: "" }) }, h("b", {}, value), h("span", {}, app(DAY_FIGURES[index])))))),
    usageLists(detail));
  periodChoices("person-period");
  choices("daily", Object.keys(KINDS).map(kind => [kind, app(KINDS[kind].label)]), dailyKind, kind => { dailyKind = kind; paintPerson(); });
  choices("heat", SORTS.map(id => [id, app(`leaderboard.sort.${id}`)]), heatMetric, id => { heatMetric = id; paintPerson(); });
  if (focused) holder.querySelector(`[data-focus="${focused}"], [data-id="${focused}"]`)?.focus({ preventScroll: true });
  lightDays(lit);
}

/** The lists below the calendar show this day, or the period again when it already was the one. The rest is not drawn again. */
function pickDay(cell) {
  const { detail } = people.get(state.user) || {};
  if (!detail || !cell) return;
  const isOpen = cell.matches(".is-picked");
  picked = { id: detail.id, date: isOpen ? "" : cell.dataset.d };
  cell.closest("svg").querySelector(".is-picked")?.classList.remove("is-picked");
  cell.classList.toggle("is-picked", !isOpen);
  const lists_ = usageLists(detail);
  document.querySelector(".lb-use").replaceWith(lists_);
  // The button that brings the period back is gone now.
  if (isOpen) document.querySelector(".lb-heat").focus({ preventScroll: true });
  else lists_.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
}

// ---- Sharing -----------------------------------------------------------------

function asDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

// SVGs decoded as images cannot load external resources. Inline the assets
// before drawing to canvas, keeping the card usable if any asset is missing.
async function cardImage(url) {
  try {
    const response = await fetch(url);
    if (!response.ok) return "";
    return await asDataUrl(await response.blob());
  } catch {
    return "";
  }
}

async function shareCard(detail) {
  // Capture the selected period and sort before waiting for any images.
  const stats = cardStats(detail, state);
  const icons = {};
  const [avatar, logo, fontCss] = await Promise.all([
    cardImage(avatarUrl(detail.id, 180)),
    cardImage("../assets/icon-192.png"),
    import("./leaderboardFonts.js").then(module => module.fontCss).catch(() => ""),
    ...stats.tools.map(async ({ id }) => {
      const file = iconFile(id);
      if (!file) return;
      const icon = await cardImage(`../app/assets/icons/${file}.svg`);
      if (icon) icons[id] = icon;
    })
  ]);
  const font = fontCss ? "Inter, system-ui, sans-serif" : "system-ui, sans-serif";
  return cardSvg(detail, stats, { avatar, logo, icons, font, fontCss });
}

async function asPng(svg) {
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  const canvas = Object.assign(document.createElement("canvas"), { width: 1200, height: 630 });
  canvas.getContext("2d").drawImage(image, 0, 0);
  return new Promise((resolve, reject) => canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error("No image"))), "image/png"));
}

async function openShare(detail) {
  const dialog = byId("lbShare");
  hideTip();
  const link = new URL(addressOf({ ...state, login: detail.login }), location.href);
  const png = await asPng(await shareCard(detail));
  const file = new File([png], `${detail.login}-token-monitor.png`, { type: "image/png" });
  const picture = URL.createObjectURL(png);
  const copy = button("lb-button", say("copy"), () => navigator.clipboard.writeText(link.href).then(() => { copy.textContent = say("copied"); }, () => prompt(say("copy"), link.href)));
  // Phones hand the picture and the link to another app; elsewhere it is saved.
  const canSend = matchMedia("(pointer: coarse)").matches && navigator.canShare?.({ files: [file] });
  const send = canSend ? button("lb-button is-primary", say("share"), () => navigator.share({ files: [file], url: link.href }).catch(() => {}))
    : h("a", { class: "lb-button is-primary", href: picture, download: file.name }, say("save"));
  dialog.setAttribute("aria-label", say("share"));
  dialog.replaceChildren(h("img", { src: picture, alt: "", width: 1200, height: 630 }), h("div", {}, send, copy, button("lb-button is-plain", say("close"), () => dialog.close())));
  dialog.addEventListener("close", () => URL.revokeObjectURL(picture), { once: true });
  dialog.showModal();
}

// ---- Page --------------------------------------------------------------------

function show() {
  paintBoard();
  if (state.user) showPerson();
  else byId("lbPerson").close();
}

function showPerson() {
  const dialog = byId("lbPerson");
  if (!dialog.open) { picked = NO_DAY; lit = -1; }
  hideTip();
  paintPerson();
  if (!dialog.open) {
    dialog.showModal();
    dialog.scrollTop = 0;
  }
  refreshPerson();
}

function refreshPerson() {
  if (document.hidden) return;
  scheduleRefresh();
  // The gap compares this profile with the reader's rank for the same period.
  const key = placeKey();
  if (me() && me() !== state.user && Date.now() - (nearby.get(key)?.at ?? 0) >= FRESH_MS) {
    void findMe().then(() => { if (state.user && placeKey() === key) paintPerson(); });
  }
  void loadPerson(state.user);
}

const TIPPED = "[data-tip], rect.heat";
const tip = byId("lbTip");
const hideTip = () => tip.hidePopover();
const tipText = ({ dataset }) => dataset.tip ?? `${dayLabel(dataset.d)}\n${app("leaderboard.sort.tokens")}\t${tokens(dataset.t)}\n${app("leaderboard.sort.cost")}\t${cost(Number(dataset.cost))}`;

function showTip(target) {
  const text = target && tipText(target);
  if (!text) return hideTip();
  tip.replaceChildren(...text.split("\n").map(line => h("div", {}, line.split("\t").map(part => h("span", {}, part)))));
  // Shown last, it lies above an open dialog.
  tip.hidePopover();
  tip.showPopover();
  const box = target.getBoundingClientRect();
  const left = Math.min(Math.max(8, box.left + box.width / 2 - tip.offsetWidth / 2), document.documentElement.clientWidth - tip.offsetWidth - 8);
  const above = box.top - tip.offsetHeight - 8;
  tip.style.left = `${left}px`;
  tip.style.top = `${above > 70 ? above : box.bottom + 8}px`;
}

/** Makes a chart one stop for the keyboard. Its days are read with the arrow keys, `across` of them to the side. */
const stepped = (label, across = 1) => ({ tabindex: "0", role: "slider", "aria-readonly": "true", "aria-label": label, "data-across": String(across) });

function stepTo(chart, index) {
  const days = [...chart.querySelectorAll(TIPPED)];
  const at = Math.min(Math.max(index, 0), days.length - 1);
  chart.querySelector(".is-at")?.classList.remove("is-at");
  days[at].classList.add("is-at");
  for (const [name, value] of [["valuemin", 0], ["valuemax", days.length - 1], ["valuenow", at], ["valuetext", tipText(days[at]).replaceAll("\n", ", ").replaceAll("\t", " ")]]) chart.setAttribute(`aria-${name}`, value);
  days[at].scrollIntoView({ block: "nearest", inline: "nearest" });
  // Scrolling hides the note, so it comes after that.
  requestAnimationFrame(() => { if (chart.contains(document.activeElement)) showTip(days[at]); });
}

const figureAt = ({ target }) => [...document.querySelectorAll("#lbPerson .lb-stats button")].indexOf(target.closest(".lb-stats button"));

function setupTips() {
  document.addEventListener("pointerover", event => showTip(event.target.closest?.(TIPPED)));
  document.addEventListener("focusin", event => {
    if (event.target.dataset.across && event.target.matches(":focus-visible")) stepTo(event.target, Number(event.target.getAttribute("aria-valuenow") ?? Infinity));
  });
  document.addEventListener("focusout", event => {
    if (!event.target.dataset.across) return;
    event.target.querySelector(".is-at")?.classList.remove("is-at");
    hideTip();
  });
  document.addEventListener("keydown", event => {
    const chart = event.target;
    if (event.key === "Enter" && chart.matches?.(".lb-heat")) return pickDay(chart.querySelector(".is-at"));
    if (!chart.dataset?.across || event.metaKey || event.ctrlKey || event.altKey) return;
    const move = { ArrowLeft: -chart.dataset.across, ArrowRight: +chart.dataset.across, ArrowUp: -1, ArrowDown: 1, Home: -Infinity, End: Infinity }[event.key];
    if (!move) return;
    event.preventDefault();
    stepTo(chart, Number(chart.getAttribute("aria-valuenow")) + move);
  });
  byId("lbPerson").addEventListener("click", event => {
    pickDay(event.target.closest("rect.heat"));
    const at = figureAt(event);
    if (at < 0) return;
    lit = lit === at ? -1 : at;
    lightDays(lit);
  });
  // A mouse only has to point at a figure. A finger taps it, and taps again to let go.
  for (const type of ["pointerover", "pointerout"]) byId("lbPerson").addEventListener(type, event => {
    const at = figureAt(event);
    if (at >= 0 && event.pointerType === "mouse") lightDays(type === "pointerover" ? at : lit);
  });
  addEventListener("scroll", hideTip, { passive: true, capture: true });
}

document.addEventListener("click", event => {
  const link = event.target.closest?.("a[data-person]");
  if (!link || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  go({ user: Number(link.dataset.person), login: profileLogin(link.pathname) });
});
// Only the area around a dialog's content is the dialog itself. A press that starts inside stays inside.
for (const dialog of [byId("lbPerson"), byId("lbShare")]) {
  let outside = false;
  dialog.addEventListener("pointerdown", event => { outside = event.target === dialog; });
  dialog.addEventListener("click", event => { if (outside && event.target === dialog) dialog.close(); });
}
byId("lbPerson").addEventListener("close", () => { hideTip(); if (state.user) leavePerson(); });
addEventListener("popstate", () => { state = readAddress(); show(); });
history.scrollRestoration = "manual";
// The shared site script sets the language, then announces it; it also names the page.
addEventListener("token-monitor-languagechange", show);
setupSearch();
setupTips();
