import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { searchUserHistory, listUserBookmarks, listTopSites, listReadingList, listRecentlyClosedSessions, listSessionDevices } from '../src/background/userBrowserState.js';

const manifest = JSON.parse(await readFile(new URL('../src/manifest.json', import.meta.url), 'utf8'));
for (const permission of ['history', 'bookmarks', 'topSites', 'readingList', 'sessions']) {
  assert(!manifest.permissions.includes(permission), `${permission} must not be requested`);
  assert(!manifest.optional_permissions?.includes(permission), `${permission} must not be optional either`);
}
// Verified unused in the codebase (no chrome.clipboard / chrome.notifications /
// chrome.favicon calls; page clipboard goes through scripting + CDP grants).
for (const permission of ['clipboardRead', 'clipboardWrite', 'notifications', 'favicon', 'downloads.ui']) {
  assert(!manifest.permissions.includes(permission), `${permission} must not be requested`);
  assert(!manifest.optional_permissions?.includes(permission), `${permission} must not be optional either`);
}
// A hostile/mock browser API would fail the test if any disabled function consulted it.
globalThis.chrome = new Proxy({}, { get: (_, key) => { throw new Error(`Unexpected chrome access: ${String(key)}`); } });
for (const fn of [searchUserHistory, listUserBookmarks, listTopSites, listReadingList, listRecentlyClosedSessions, listSessionDevices]) {
  const result = await fn({});
  assert.equal(result.success, false);
  assert.equal(result.unavailable, true);
  assert.match(result.error, /disabled/);
}
console.log('Browser privacy boundaries passed');
