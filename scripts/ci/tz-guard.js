'use strict';

// Exits non-zero unless the process really runs in process.env.TZ: one instant
// must render with the same offset locally and in the explicitly named zone.
// An unknown zone fails too (Intl rejects it, or the runtime silently uses UTC).
const zone = process.env.TZ;
const now = new Date();
const show = options => now.toLocaleString('en-US', { ...options, timeZoneName: 'longOffset' });
let named;
try {
  named = show({ timeZone: zone });
} catch (error) {
  console.error(`::error::TZ=${zone} is not a valid time zone: ${error.message}`);
  process.exit(1);
}
if (!zone || named !== show({})) {
  console.error(`::error::TZ=${zone} is not applied: local time is ${show({})}`);
  process.exit(1);
}
console.log(`TZ=${zone} applied (${named})`);
