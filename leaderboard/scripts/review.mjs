// The maintainer's review desk. It needs LEADERBOARD_URL and LEADERBOARD_ADMIN_TOKEN.
//   npm run review                            accounts held back or hidden
//   npm run review -- <login>                 one account's latest and flagged days
//   npm run review -- <login> approve|hide
const { LEADERBOARD_URL: base, LEADERBOARD_ADMIN_TOKEN: token } = process.env;
const [login, action] = process.argv.slice(2);

const WHY = {
  limit: 'more tokens or output in a day than anyone should reach',
  output: 'more than half of a large day is output',
  surge: 'a day far above what is usual for this account',
  rewrite: 'old days grew a lot after the fact',
  total: 'a lifetime total only a handful of people reach'
};

const stop = (message) => { console.error(message); process.exit(1); };
const count = (value) => Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(value);
const money = (value) => `$${Math.round(value).toLocaleString('en-US')}`;
const time = (value) => value ? new Date(value).toISOString().slice(0, 16).replace('T', ' ') : 'never';
const largest = (rows) => Object.entries(rows).sort((a, b) => b[1] - a[1]).slice(0, 3)
  .map(([name, tokens]) => `${name} ${count(tokens)}`).join(', ');
const explain = (reasons) => reasons.map(reason => {
  const [kind, date] = reason.split(':');
  return `  ${kind === 'total' ? 'all time  ' : date}  ${WHY[kind] || kind}`;
});

async function ask(path, body) {
  const response = await fetch(new URL(`/v1/admin${path}`, base), {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const answer = await response.json().catch(() => ({}));
  if (response.status === 404) stop('No such account.');
  if (!response.ok) stop(`The service answered ${response.status} ${answer.error || ''}`);
  return answer;
}

if (!base || !token) stop('Set LEADERBOARD_URL and LEADERBOARD_ADMIN_TOKEN first.');
if (action && !['approve', 'hide'].includes(action)) stop('Use approve or hide.');

if (!login) {
  const { rows } = await ask('/review');
  if (!rows.length) console.log('Nothing to review.');
  for (const row of rows) {
    console.log([`${row.login}  ${row.status}  ${count(row.tokens)} tokens  last upload ${time(row.updatedAt)}`, ...explain(row.reasons)].join('\n'));
  }
} else {
  const account = await ask(`/accounts/${encodeURIComponent(login)}`);
  if (action) {
    await ask(`/accounts/${account.id}`, { action });
    console.log(action === 'hide' ? `${account.login} is hidden now.` : `${account.login} returns to the ranking within a minute.`);
  } else {
    console.log([
      `${account.login}  ${account.status}  https://github.com/${account.login}`,
      `${count(account.tokens)} tokens  ${money(account.cost)}  ${account.activeDays} active days  ${account.devices} devices  joined ${time(account.joinedAt)}`,
      ...(account.reasons.length ? ['', 'Held because', ...explain(account.reasons)] : []),
      '', 'Days',
      ...account.days.map(day => `${day.flagged ? '!' : ' '} ${day.date}  ${count(day.tokens).padStart(7)}  output ${count(day.output).padStart(6)}  ${money(day.cost).padStart(8)}  ${largest(day.tools)} | ${largest(day.models)}`),
      '', 'Uploads: UTC time, device, days changed, tokens added',
      ...account.uploads.slice(-10).map(([at, device, days, growth]) => `  ${time(at)}  ${device}  ${days}  ${count(growth)}`)
    ].join('\n'));
  }
}
