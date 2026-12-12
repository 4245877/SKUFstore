// Every write to localStorage during a browser test, also one the shop deletes a moment later.
// The shop removes 'skufnya:last-order' and 'skufnya:orders' from localStorage on every read and write
// (private-session.ts), so its end state alone hides a copy written there. A second document of the same
// origin is told of each change by a 'storage' event, whichever way the page made it (setItem, a property
// assignment, a method saved before any test code ran). That document runs no code of the shop.
import assert from 'node:assert/strict';

/** The observer's empty page: the test's route serves it on the shop's own origin. */
export const STORAGE_OBSERVER_PATH = '/__local-storage-writes__/';
export const STORAGE_OBSERVER_HTML = `<!doctype html><meta charset="utf-8"><title>localStorage writes</title><script>
const area = window.localStorage;
window.localWrites = [];
window.addEventListener('storage', (event) => {
  if (event.storageArea === area && event.key !== null && event.newValue !== null) window.localWrites.push({ key: event.key, value: event.newValue });
});
</script>`;

/** Keys of an order and its customer: they belong to the tab's sessionStorage only. */
const ORDER_KEYS = ['skufnya:last-order', 'skufnya:orders'];

/** Opens the observer beside the shop. Call it before the shop's first page is loaded. */
export async function observeLocalStorageWrites(context, base) {
  const observer = await context.newPage();
  await observer.goto(new URL(STORAGE_OBSERVER_PATH, base).href);
  let probes = 0;
  return {
    /** Every write so far, in order: the observer is told of the probe only after every earlier write. */
    async writes(page) {
      const probe = `skufnya-test:probe-${++probes}`;
      await page.evaluate((key) => { localStorage.setItem(key, '1'); localStorage.removeItem(key); }, probe);
      await observer.waitForFunction((key) => window.localWrites.some((write) => write.key === key), probe, { polling: 50, timeout: 10_000 });
      return observer.evaluate(() => window.localWrites.filter((write) => !write.key.startsWith('skufnya-test:')));
    },
  };
}

/** No write may put an order key or a value of the customer into localStorage. Messages name the key and the field, never the value. */
export function assertNoPersonalDataWritten(writes, personal, moment) {
  assert.ok(writes.some((write) => write.key === 'skufnya:cart'), `${moment}: the observer has seen the shop's own writes to localStorage`);
  for (const { key, value } of writes) {
    assert.ok(!ORDER_KEYS.includes(key), `${moment}: ${key} was written to localStorage`);
    for (const [field, data] of Object.entries(personal)) assert.ok(!value.includes(data), `${moment}: the customer's ${field} was written to localStorage under ${key}`);
  }
}

/** The keys written, for the report: never the values. */
export const writtenKeys = (writes) => [...new Set(writes.map((write) => write.key))];
