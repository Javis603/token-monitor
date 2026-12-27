// The maintainer's review desk: who is held back, why, and the two decisions. Plain
// pages without scripts, behind the same GitHub sign-in as everyone's account page.
import githubProfileUrl from '../../src/shared/githubProfileUrl.js';
import catalog from '../../src/shared/clientCatalog.js';
import { purgePublic } from './account.js';
import { requireSameOrigin, signedInUser, toGitHub } from './auth.js';
import { removeFromBoards } from './boards.js';
import { HttpError } from './http.js';
import { BASE_STYLE, MARK, escape, htmlResponse } from './pages.js';
import { loadPrices } from './prices.js';
import { HIGH_TOTAL_TOKENS, MAX_DAY_OUTPUT, MAX_DAY_TOKENS } from './review.js';
import { parseRows } from './upload.js';
import { addDays, localDay, mergeRows, summarize } from './usage.js';

const CHART_DAYS = 60;
const RECENT_DAYS = 14;
const LISTED = 100;

export const SHORT_REASONS = {
  limit: '單日用量過高', output: '輸出量異常', surge: '用量突然大增', rewrite: '舊紀錄大幅增加', total: '累計用量極高'
};
const STATUS = { ok: '排行中', review: '等待審核', hidden: '已隱藏' };
const TOOLS = catalog.CLIENT_LABELS;

export const compact = (value) => Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 }).format(value);
export const shortDate = (date) => date.slice(5).split('-').map(Number).join('/');
const money = (value) => `$${Math.round(value / 1e6).toLocaleString('en-US')}`;
const percent = (part, whole) => `${Math.round(part / whole * 100)}%`;

function ago(time, now) {
  const minutes = Math.round((now - time) / 60_000);
  if (minutes < 1) return '剛剛';
  if (minutes < 60) return `${minutes} 分鐘前`;
  return minutes < 1440 ? `${Math.round(minutes / 60)} 小時前` : `${Math.round(minutes / 1440)} 天前`;
}

// A reason in words, with the figures as they are now: the day may have been
// corrected by a later upload.
function explain(reason, days) {
  const [kind, detail] = reason.split(':');
  if (kind === 'total') return ['累計', `超過 ${compact(HIGH_TOTAL_TOKENS * Number(detail))}，只有極少數人會達到`];
  const when = shortDate(detail);
  if (kind === 'rewrite') return [when, '這天的上傳令一星期前的舊紀錄增加超過一倍'];
  const { tokens, output } = days.find(day => day.date === detail) || { tokens: 0, output: 0 };
  if (kind === 'output') return [when, output > MAX_DAY_OUTPUT ? `輸出 ${compact(output)}，超過單日上限 ${compact(MAX_DAY_OUTPUT)}` : `輸出佔 ${percent(output, tokens || 1)}，一般遠低於一半`];
  if (kind === 'surge') {
    const earlier = days.filter(day => day.date < detail).map(day => day.tokens).sort((a, b) => a - b);
    const usual = earlier[Math.floor(earlier.length / 2)];
    return [when, `用了 ${compact(tokens)}${usual ? `，約為平日 ${compact(usual)} 的 ${compact(tokens / usual)} 倍` : ''}`];
  }
  return [when, tokens > MAX_DAY_TOKENS ? `用了 ${compact(tokens)}，超過單日上限 ${compact(MAX_DAY_TOKENS)}` : `曾超過單日上限，之後已更正為 ${compact(tokens)}`];
}

const STYLE = `${BASE_STYLE}
main{width:min(720px,100%);margin:0 auto;padding:20px 20px 0}
header{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:40px;margin-bottom:24px;color:#a3adbb}
.brand{display:flex;align-items:center;gap:8px}.brand svg{width:16px;height:16px;color:#eef5fb}
h1{margin:0;font-size:22px;font-weight:620;line-height:1.3;color:#f3fbf7}h2{margin:32px 0 10px;font-size:15px;font-weight:600}p{margin:0}
.dim,.none{color:#a3adbb}.none{padding:16px 0}.warn{color:#f4b46a}.bad{color:#f47788}.good{color:#b7ead4}
input{width:200px;min-height:36px;padding:0 12px;border:1px solid rgba(232,238,244,.16);border-radius:9px;background:rgba(255,255,255,.04);color:inherit;font:inherit}input::placeholder{color:#a3adbb}
.queue{margin:8px -12px 0;padding:0;list-style:none}.queue a{display:grid;grid-template-columns:40px minmax(0,1fr) auto;gap:0 12px;align-items:center;padding:10px 12px;border-radius:10px}
.queue a:hover{background:rgba(255,255,255,.05);text-decoration:none}.queue .face{width:40px;height:40px}.queue b,.queue span{display:block}.queue b{font-weight:600}
.queue div{min-width:0}.queue div *{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.end{text-align:right;font-variant-numeric:tabular-nums}
.who{display:grid;grid-template-columns:56px minmax(0,1fr) auto;gap:0 14px;align-items:center}.who .face{width:56px;height:56px}.who h1{overflow-wrap:anywhere}
.facts{display:flex;flex-wrap:wrap;gap:12px 28px;margin:20px 0 0}.facts dt{color:#a3adbb;font-size:12.5px}.facts dd{margin:0;font-size:17px;font-weight:600;font-variant-numeric:tabular-nums}
.why{display:grid;gap:6px;margin:0;padding:0;list-style:none}.why li{display:grid;grid-template-columns:48px minmax(0,1fr);text-wrap:pretty}.why b{font-weight:500;color:#f4b46a;font-variant-numeric:tabular-nums}
.bars{display:flex;align-items:flex-end;gap:2px;height:120px;border-bottom:1px solid rgba(232,238,244,.16)}.bars i{flex:1;min-width:0;border-radius:2px 2px 0 0;background:#6f7c8c}.bars i.flag{background:#f4b46a}
.scale{display:flex;justify-content:space-between;margin-top:6px;color:#a3adbb;font-size:12.5px;font-variant-numeric:tabular-nums}
.days{margin:0;padding:0;list-style:none}.days li{display:grid;grid-template-columns:48px repeat(3,minmax(0,1fr));gap:2px 12px;padding:9px 0;border-top:1px solid rgba(232,238,244,.09);font-variant-numeric:tabular-nums}
.days li:first-child{border:0}.days .dim{grid-column:2/-1;font-size:13px;overflow-wrap:anywhere}.days small{color:#a3adbb;font-size:12.5px}
summary{margin-top:28px;font-size:15px;font-weight:600;cursor:pointer}details[open] summary{margin-bottom:8px}
.notice{margin-bottom:20px;padding:10px 14px;border-radius:10px;background:rgba(244,180,106,.12);color:#f4b46a}
.decide{position:sticky;bottom:0;display:flex;flex-wrap:wrap;align-items:center;gap:10px 14px;margin:32px -20px 0;padding:14px 20px;border-top:1px solid rgba(232,238,244,.12);background:#0c0d0e}
.decide p{flex:1 1 240px;color:#a3adbb;font-size:13px;text-wrap:pretty}.decide button{min-width:104px}
@media(max-width:480px){.decide button{flex:1}.decide p{flex-basis:100%}header{margin-bottom:16px}.facts{display:grid;grid-template-columns:repeat(3,auto);justify-content:space-between}input{width:148px;font-size:16px}}`;

const shell = (title, body, options) => htmlResponse(`<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${escape(title)} · Token Monitor</title><style>${STYLE}</style><main>${body}</main></html>`, options);

const face = (id) => `<i class="face" style="background-image:url(https://avatars.githubusercontent.com/u/${Number(id)}?s=112)"></i>`;

async function queuePage(db, now) {
  const { results } = await db.prepare(`SELECT id, login, name, status, reasons, all_t, updated_at FROM accounts
    WHERE status <> 'ok' ORDER BY updated_at DESC LIMIT ${LISTED}`).all();
  const list = (status, empty) => {
    const rows = results.filter(row => row.status === status);
    if (!rows.length) return `<p class="none">${empty}</p>`;
    return `<ul class="queue">${rows.map((row) => {
      const kinds = [...new Set(JSON.parse(row.reasons).map(reason => SHORT_REASONS[reason.split(':')[0]]))].join('、');
      return `<li><a href="/review/${row.id}">${face(row.id)}<div><b>${escape(row.name || row.login)}</b><span class="${status === 'review' ? 'warn' : 'dim'}">${kinds || '由你隱藏'}</span></div>
<div class="end"><b>${compact(row.all_t)}</b><span class="dim">${row.updated_at ? ago(row.updated_at, now) : '未上傳'}</span></div></a></li>`;
    }).join('')}</ul>`;
  };
  return shell('審核', `<header><span class="brand">${MARK}排行榜審核</span><form action="/review"><input name="login" aria-label="GitHub 名稱" placeholder="查 GitHub 名稱" autocomplete="off" autocapitalize="off" spellcheck="false"></form></header>
<h1>等待審核</h1>${list('review', '沒有帳號等待審核。')}<h2>已隱藏</h2>${list('hidden', '沒有隱藏的帳號。')}`);
}

const names = (rows, label) => Object.entries(rows).sort((a, b) => b[1][0] - a[1][0]).slice(0, 4)
  .map(([name, [tokens]]) => `${escape(label(name))} ${compact(tokens)}`).join('、');

const dayList = (days) => `<ul class="days">${days.map(({ date, tokens, output, cost, tools, models, flagged }) => `<li><span${flagged ? ' class="warn"' : ''}>${shortDate(date)}</span>
<span>${compact(tokens)}</span><span><small>輸出</small> ${compact(output)}</span><span class="end">${money(cost)}</span>
<span class="dim">${names(tools, id => TOOLS[id] || id)}<br>${names(models, name => name)}</span></li>`).join('')}</ul>`;

function chart(days, today) {
  const byDate = new Map(days.map(day => [day.date, day]));
  const dates = Array.from({ length: CHART_DAYS }, (_, index) => addDays(today, index - CHART_DAYS + 1));
  const highest = Math.max(1, ...dates.map(date => byDate.get(date)?.tokens || 0));
  return `<div class="bars" role="img" aria-label="最近 ${CHART_DAYS} 天每日用量，最高 ${compact(highest)}">${dates.map((date) => {
    const day = byDate.get(date);
    return day ? `<i${day.flagged ? ' class="flag"' : ''} style="height:max(2px,${(day.tokens / highest * 100).toFixed(1)}%)" title="${shortDate(date)} · ${compact(day.tokens)}"></i>` : '<i></i>';
  }).join('')}</div><div class="scale"><span>${shortDate(dates[0])}</span><span>最高 ${compact(highest)}</span><span>${shortDate(today)}</span></div>`;
}

async function accountReview(db, id, now, notice) {
  const account = await db.prepare(`SELECT id, login, name, status, reasons, all_t, all_c, utc_offset, created_at, updated_at, upload_log
    FROM accounts WHERE id = ?`).bind(id).first();
  if (!account) return shell('找不到', `<header><a href="/review">‹ 審核</a></header><h1>找不到 #${id}</h1><p class="none">這個人沒有加入排行榜，或者已經離開。</p>`, { status: 404 });
  const [usage, above] = await db.batch([
    db.prepare('SELECT source, month, data FROM usage WHERE account_id = ?').bind(account.id),
    db.prepare("SELECT count(*) AS n FROM accounts WHERE status = 'ok' AND all_t > ?").bind(account.all_t)
  ]);
  await loadPrices(db);
  const reasons = JSON.parse(account.reasons);
  // A rewrite carries the date of the upload, which is not itself an unusual day.
  const rewritten = reasons.some(reason => reason.startsWith('rewrite:'));
  const flaggedDates = new Set(reasons.filter(reason => !reason.startsWith('rewrite:')).map(reason => reason.split(':')[1]));
  const days = [...mergeRows(parseRows(usage.results))].map(([date, day]) => {
    const { t: [tokens, cost, output], c: tools, m: models } = summarize([day]);
    return { date, tokens, cost, output, tools, models, flagged: flaggedDates.has(date) };
  }).sort((a, b) => a.date < b.date ? -1 : 1);
  const devices = new Set(usage.results.map(row => row.source)).size;
  const uploads = JSON.parse(account.upload_log).slice(-10).reverse();
  const flagged = days.filter(day => day.flagged).reverse();
  const github = githubProfileUrl(account.login);
  const held = account.status !== 'ok';
  const fact = (label, value) => `<div><dt>${label}</dt><dd>${value}</dd></div>`;
  const button = (action, label, kind) => `<button class="${kind}" name="action" value="${action}">${label}</button>`;

  return shell(account.login, `<header><a href="/review">‹ 審核</a>${github ? `<a href="${github}" target="_blank" rel="noopener">GitHub ↗</a>` : ''}</header>
${notice ? `<p class="notice" role="alert">${notice}</p>` : ''}
<div class="who">${face(account.id)}<div><h1>${escape(account.name || account.login)}</h1><p class="dim">@${escape(account.login)}</p></div><span class="${{ ok: 'good', review: 'warn', hidden: 'bad' }[account.status]}">${STATUS[account.status]}</span></div>
<dl class="facts">${fact('累計', compact(account.all_t))}${fact('成本', money(account.all_c))}${fact(held ? '上榜後總榜' : '總榜', `第 ${above.results[0].n + 1}`)}${fact('使用天數', days.length)}${fact('裝置', devices)}${fact('加入', ago(account.created_at, now))}</dl>
${reasons.length ? `<h2>扣起原因</h2><ul class="why">${reasons.map(reason => explain(reason, days)).map(([when, text]) => `<li><b>${when}</b><span>${text}</span></li>`).join('')}</ul>` : ''}
${days.length ? `<h2>每日用量</h2>${chart(days, localDay(now, account.utc_offset))}` : '<p class="none">還沒有上傳過用量。</p>'}
${flagged.length ? `<h2>可疑的日子</h2>${dayList(flagged)}` : ''}
${days.length ? `<details><summary>最近 ${RECENT_DAYS} 個使用日</summary>${dayList(days.slice(-RECENT_DAYS).reverse())}</details>` : ''}
${uploads.length ? `<details${rewritten ? ' open' : ''}><summary>最近上傳</summary><ul class="days">${uploads.map(([at, device, count, growth]) => `<li><span class="end" style="grid-column:1/3;text-align:left">${ago(at, now)}</span><span>${count} 天</span><span class="end">${growth < 0 ? '−' : '+'}${compact(Math.abs(growth))}</span><span class="dim" style="grid-column:1/-1">裝置 ${escape(device)}</span></li>`).join('')}</ul></details>` : ''}
<form class="decide" method="post"><input type="hidden" name="id" value="${account.id}"><input type="hidden" name="reasons" value="${escape(account.reasons)}">
<p>${{ review: '批准後一分鐘內上榜。隱藏可隨時恢復。', hidden: '恢復後一分鐘內上榜。', ok: '隱藏後立即離開排行榜，可隨時恢復。' }[account.status]}</p>
${account.status === 'ok' ? '' : button('approve', account.status === 'hidden' ? '恢復上榜' : '批准', 'primary')}${account.status === 'hidden' ? '' : button('hide', '隱藏', 'danger')}</form>`,
  { status: notice ? 409 : 200 });
}

// Approving clears only the reasons that were on the page, so one that arrived in the
// meantime is not waved through unseen. A new `rev` makes an upload that is under way
// start over, or it would write the old status back. Returns whether the decision was taken.
async function decide(db, ctx, form) {
  const id = Number(form.get('id'));
  const action = form.get('action');
  if (!Number.isSafeInteger(id) || !['approve', 'hide'].includes(action)) throw new HttpError(400, 'invalid_action');
  if (action === 'hide') {
    await db.batch([
      db.prepare("UPDATE accounts SET rev = rev + 1, status = 'hidden' WHERE id = ?").bind(id),
      // Hiding keeps the account, so the deletion trigger does not run.
      db.prepare("INSERT INTO meta (key, value) VALUES ('removals', 1) ON CONFLICT (key) DO UPDATE SET value = value + 1"),
      ...removeFromBoards(db, id)
    ]);
    await purgePublic(ctx);
    return true;
  }
  const [result] = await db.batch([
    db.prepare(`UPDATE accounts SET rev = rev + 1, status = 'ok', reported = 0, cleared = (SELECT json_group_array(value) FROM
      (SELECT value FROM json_each(cleared) UNION SELECT value FROM json_each(reasons))), reasons = '[]' WHERE id = ? AND reasons = ?`)
      .bind(id, String(form.get('reasons'))),
    db.prepare("DELETE FROM bans WHERE id = ?1 AND EXISTS (SELECT 1 FROM accounts WHERE id = ?1 AND status = 'ok')").bind(id)
  ]);
  return Boolean(result.meta.changes);
}

const redirect = (path) => new Response(null, { status: 303, headers: { location: path, 'cache-control': 'no-store' } });

export async function deskPage(request, env, ctx, id, now) {
  const db = env.LEADERBOARD;
  const path = id ? `/review/${id}` : '/review';
  const user = await signedInUser(request, env, now);
  if (!user) return toGitHub(request, env, path, now);
  // By number: a GitHub name can be given up and taken by someone else.
  if (user.id !== Number(env.MAINTAINER_ID)) throw new HttpError(404, 'not_found');
  if (request.method === 'POST') {
    requireSameOrigin(request);
    const form = await request.formData();
    if (form.get('id') !== String(id)) throw new HttpError(400, 'invalid_action');
    if (await decide(db, ctx, form)) return redirect(path);
    return accountReview(db, id, now, '這個帳號剛剛有新的紀錄。請再看一次才決定。');
  }
  if (id) return accountReview(db, id, now);
  const wanted = (new URL(request.url).searchParams.get('login') || '').trim().replace(/^@/, '');
  if (!/^[\w-]{1,50}$/.test(wanted)) return queuePage(db, now);
  const { results } = await db.prepare('SELECT id, name, login FROM accounts WHERE login_key = ? ORDER BY signed_in_at DESC')
    .bind(wanted.toLowerCase()).all();
  if (results.length === 1) return redirect(`/review/${results[0].id}`);
  const matches = results.map(row => `<li><a href="/review/${row.id}">${face(row.id)}<div><b>${escape(row.name || row.login)}</b><span class="dim">GitHub ID ${row.id}</span></div></a></li>`).join('');
  return shell('搜尋帳號', `<header><a href="/review">‹ 審核</a></header><h1>@${escape(wanted)}</h1>` +
    (matches ? `<ul class="queue">${matches}</ul>` : '<p class="none">找不到這個帳號。</p>'));
}
