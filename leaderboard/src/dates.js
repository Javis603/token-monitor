// @ts-check
// Calendar arithmetic shared by the service and browser without the price catalog.
export const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (key, days) => dayKey(Date.parse(key) + days * 86_400_000);
