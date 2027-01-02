'use strict';

const fs = require('node:fs');
const { parseArgs } = require('node:util');
const { readDailyHistoryArchive, repairWorkbuddyDailyHistory } = require('../src/shared/dailyHistoryArchive');

const usage = 'Usage: node scripts/repair-workbuddy-history.js --archive <file> --graph <file> --time-zone <IANA zone> --date <YYYY-MM-DD> [--date <YYYY-MM-DD> …] --output <new file>';

function main() {
  const { values } = parseArgs({
    options: {
      archive: { type: 'string' },
      graph: { type: 'string' },
      'time-zone': { type: 'string' },
      date: { type: 'string', multiple: true },
      output: { type: 'string' },
      help: { type: 'boolean' }
    }
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const { archive: source, graph: graphPath, 'time-zone': timeZone, date: dates, output } = values;
  if (!source || !graphPath || !timeZone || !dates?.length || !output) throw new Error(usage);
  const calendar = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
  });
  const { year, month, day } = Object.fromEntries(calendar.formatToParts().map(part => [part.type, part.value]));
  const graph = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  const result = repairWorkbuddyDailyHistory(readDailyHistoryArchive({ path: source, required: true }), graph, {
    timeZone, dates, todayKey: `${year}-${month}-${day}`
  });
  if (result.changes.length === 0) {
    console.log('No lower matching WorkBuddy observations found for the selected dates.');
    return;
  }
  fs.writeFileSync(output, JSON.stringify(result.archive, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  for (const { date, modelId, before, after } of result.changes) {
    console.log(`${date} ${modelId}: ${before} → ${after} tokens`);
  }
  console.log(`Wrote repaired archive to ${output}.`);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
