// Tells the maintainer on Discord that accounts wait for review. It runs with the
// board job, so a failed message is sent again a minute later and many accounts
// share one message.
import { SHORT_REASONS, compact, shortDate } from './desk.js';

const LISTED = 10;

function describe(reasons) {
  const dates = {};
  for (const reason of JSON.parse(reasons)) {
    const [kind, detail] = reason.split(':');
    (dates[kind] ||= []).push(...(kind === 'total' ? [] : [shortDate(detail)]));
  }
  return Object.entries(dates).map(([kind, list]) => SHORT_REASONS[kind] + (list.length ? `（${list.slice(-3).join('、')}）` : '')).join('、');
}

export async function reportHeld(env) {
  if (!env.DISCORD_WEBHOOK_URL) return;
  const db = env.LEADERBOARD;
  const { results: held } = await db.prepare(`SELECT id, login, reasons, all_t FROM accounts
    WHERE status = 'review' AND reported = 0 ORDER BY all_t DESC`).all();
  if (!held.length) return;

  const desk = `${env.SERVICE_URL}/review`;
  const lines = held.slice(0, LISTED).map(row =>
    `**[${row.login}](${desk}/${row.login})** · ${compact(row.all_t)} tokens\n${describe(row.reasons)}`);
  if (held.length > LISTED) lines.push(`另外還有 ${held.length - LISTED} 個`);
  // The address is a secret, so a failure is logged without it.
  const response = await fetch(env.DISCORD_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({
      allowed_mentions: { parse: [] },
      embeds: [{ title: `${held.length} 個帳號等待審核`, url: desk, color: 0xf4b46a, description: lines.join('\n\n') }]
    })
  }).catch(error => ({ ok: false, status: error.name }));
  if (!response.ok) {
    console.error('Discord did not take the review message:', response.status);
    return;
  }
  // Someone approved meanwhile is reported again when something new holds them back.
  await db.prepare("UPDATE accounts SET reported = 1 WHERE status = 'review' AND id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(held.map(row => row.id))).run();
}
