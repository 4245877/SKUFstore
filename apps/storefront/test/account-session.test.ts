import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApi, createBrowser, settle } from './account-fixture.ts';

const MARKER = 'skufnya:session';
function setup() {
  const api = createApi();
  const browser = createBrowser(api);
  return { api, browser, anna: api.user('anna'), bohdan: api.user('bohdan') };
}
/** A tab whose session store is running, without favourites. */
async function open(browser: ReturnType<typeof createBrowser>) {
  const tab = browser.openTab();
  tab.session.subscribe(() => {});
  await settle();
  return tab;
}

test('a confirmed account is remembered by its id alone; a guest leaves no trace', async () => {
  const { browser, anna } = setup();
  const guest = await open(browser);
  assert.equal(guest.session.getSnapshot().status, 'guest');
  assert.equal(browser.storage.size, 0);

  browser.signIn(anna);
  const tab = await open(browser);
  const { status, user, expectedUserId, endReason } = tab.session.getSnapshot();
  assert.deepEqual({ status, user, expectedUserId, endReason }, { status: 'account', user: anna, expectedUserId: 'anna', endReason: null });
  assert.equal(browser.storage.get(MARKER), '{"user":"anna"}');
});

test('a failed connection never turns an account into a guest', async () => {
  const { api, browser, anna } = setup();
  browser.signIn(anna);
  const first = await open(browser);
  api.offline = true;
  assert.equal((await first.session.refresh()).status, 'account', 'A confirmed account stays confirmed');

  const second = await open(browser);
  const snapshot = second.session.getSnapshot();
  assert.deepEqual([snapshot.status, snapshot.expectedUserId, snapshot.failure], ['unavailable', 'anna', 'connection']);
  api.offline = false;
  second.emit('online'); await settle();
  assert.equal(second.session.getSnapshot().status, 'account');
});

test('an ended session becomes a guest with a reason, and what was typed stays', async () => {
  const { api, browser, anna } = setup();
  browser.signIn(anna);
  const tab = await open(browser);
  const before = tab.session.getSnapshot().generation;
  const signal = tab.session.signal();
  api.revoke('anna');
  await tab.session.refresh();
  const { status, user, expectedUserId, endReason, generation } = tab.session.getSnapshot();
  assert.deepEqual({ status, user, expectedUserId, endReason }, { status: 'guest', user: null, expectedUserId: null, endReason: 'expired' });
  assert.equal(generation, before); assert.equal(tab.privateDataCleared(), 0);
  assert.ok(signal.aborted, 'Requests of the ended session must not go on');
  // The next page still knows why the customer is a guest now.
  assert.equal((await open(browser)).session.getSnapshot().endReason, 'expired');
});

test('signing out clears the account everywhere in the browser', async () => {
  const { api, browser, anna } = setup();
  browser.signIn(anna);
  const tab = await open(browser);
  const other = await open(browser);
  const signals = [tab.session.signal(), other.session.signal()];
  const checks = api.count('me');
  assert.equal(await tab.session.signOut(), 'signed-out');
  for (const { session, privateDataCleared } of [tab, other]) {
    const { status, user, endReason, generation } = session.getSnapshot();
    assert.deepEqual({ status, user, endReason, generation }, { status: 'guest', user: null, endReason: 'signed-out', generation: 1 });
    assert.equal(privateDataCleared(), 1);
  }
  assert.ok(signals.every((signal) => signal.aborted));
  assert.equal(api.count('me'), checks, 'The other tab follows the marker without asking the API');
  assert.equal(browser.storage.get(MARKER), '{"user":null}');
});

test('a failed sign-out is reported as what it is', async () => {
  const { api, browser, anna } = setup();
  browser.signIn(anna);
  const tab = await open(browser);
  api.fail('logout', 500);
  assert.equal(await tab.session.signOut(), 'failed');
  assert.equal(tab.session.getSnapshot().status, 'account');

  api.offline = true;
  assert.equal(await tab.session.signOut(), 'unknown');
  assert.equal(tab.session.getSnapshot().status, 'account');
  api.offline = false;

  // The API revoked the session, only its answer was lost.
  api.fail('logout', 'lost');
  assert.equal(await tab.session.signOut(), 'signed-out');
  assert.equal(tab.session.getSnapshot().endReason, 'signed-out');
});

test('a sign-out nobody could confirm is recognised by the next successful check', async () => {
  const { api, browser, anna } = setup();
  browser.signIn(anna);
  const tab = await open(browser);
  api.fail('logout', 'lost'); api.fail('me', 'offline');
  assert.equal(await tab.session.signOut(), 'unknown');
  await tab.session.refresh();
  assert.deepEqual([tab.session.getSnapshot().status, tab.session.getSnapshot().endReason], ['guest', 'signed-out']);
  assert.equal(tab.privateDataCleared(), 1);
});

test('repeated clicks send one sign-out request', async () => {
  const { api, browser, anna } = setup();
  browser.signIn(anna);
  const tab = await open(browser);
  assert.deepEqual(await Promise.all([tab.session.signOut(), tab.session.signOut()]), ['signed-out', 'signed-out']);
  assert.equal(api.count('logout'), 1); assert.equal(tab.session.getSnapshot().generation, 1);
});

test('an answer about the previous account is ignored', async () => {
  for (const tooLateToCancel of [false, true]) {
    const { api, browser, anna, bohdan } = setup();
    api.tooLateToCancel = tooLateToCancel;
    browser.signIn(anna);
    const tab = await open(browser);
    const held = api.fail('me', 'hold');
    const late = tab.session.refresh();
    await settle();
    await tab.session.signOut();
    browser.signIn(bohdan);
    tab.session.signedIn(bohdan);
    held.release(); await late;
    assert.equal(tab.session.getSnapshot().user, bohdan);
  }
});

test('a late answer to a sign-out does not sign out the next account unnoticed', async () => {
  const { api, browser, anna, bohdan } = setup();
  browser.signIn(anna);
  const tab = await open(browser);
  const other = await open(browser);
  const held = api.fail('logout', 'hold');
  const signingOut = tab.session.signOut();
  await settle();
  browser.signIn(bohdan); other.session.signedIn(bohdan); await settle();
  assert.equal(tab.session.getSnapshot().user, bohdan);
  held.release();
  assert.equal(await signingOut, 'signed-out'); await settle();
  assert.equal(tab.session.getSnapshot().user, bohdan, 'It was Anna who signed out');

  // In a browser that answer also removes the cookie Bohdan has received meanwhile.
  const again = api.fail('logout', 'hold');
  const second = tab.session.signOut(); await settle();
  browser.signIn(anna); other.session.signedIn(anna); await settle();
  browser.cookie = null; again.release(); await second; await settle();
  assert.deepEqual([tab.session.getSnapshot().status, other.session.getSnapshot().status], ['guest', 'guest']);
});

test('another account drops the private data of the previous one; the same account keeps it', async () => {
  const { api, browser, anna, bohdan } = setup();
  browser.signIn(anna);
  const tab = await open(browser);
  api.revoke('anna'); await tab.session.refresh();
  browser.signIn(anna); tab.session.signedIn(anna);
  assert.deepEqual([tab.privateDataCleared(), tab.session.getSnapshot().generation], [0, 0]);

  api.revoke('anna'); await tab.session.refresh();
  browser.signIn(bohdan); tab.session.signedIn(bohdan);
  assert.deepEqual([tab.privateDataCleared(), tab.session.getSnapshot().generation], [1, 1]);
});

test('signing in or switching accounts in one tab reaches the others', async () => {
  const { browser, anna, bohdan } = setup();
  const tab = await open(browser);
  const other = await open(browser);
  browser.signIn(anna); tab.session.signedIn(anna); await settle();
  assert.equal(other.session.getSnapshot().user, anna);
  assert.equal(other.session.getSnapshot().generation, 0, 'A guest page loses nothing by a sign-in');
  browser.signIn(bohdan); tab.session.signedIn(bohdan); await settle();
  assert.deepEqual([other.session.getSnapshot().user, other.session.getSnapshot().generation], [bohdan, 1]);
});

test('a page from the back/forward cache follows a sign-out it has missed', async () => {
  const { browser, anna } = setup();
  browser.signIn(anna);
  const frozen = await open(browser);
  // A frozen page receives no storage events.
  browser.storage.set(MARKER, '{"user":null}'); browser.cookie = null;
  frozen.emit('restored');
  assert.equal(frozen.session.getSnapshot().status, 'guest', 'Without waiting for the API');
});

test('simultaneous checks share a request, and returning to a tab asks at most once a minute', async () => {
  const { api, browser, anna } = setup();
  browser.signIn(anna);
  const tab = await open(browser);
  assert.equal(api.count('me'), 1);
  await Promise.all([tab.session.refresh(), tab.session.refresh(), tab.session.refresh()]);
  assert.equal(api.count('me'), 2);
  tab.emit('visible'); await settle();
  assert.equal(api.count('me'), 2);
  await browser.advance(61_000); tab.emit('visible'); await settle();
  assert.equal(api.count('me'), 3);
});

test('the store works without localStorage', async () => {
  const { api, browser, anna } = setup();
  browser.storageBlocked = true;
  browser.signIn(anna);
  const tab = await open(browser);
  assert.equal(tab.session.getSnapshot().status, 'account');
  tab.emit('visible'); await settle();
  assert.equal(tab.session.getSnapshot().status, 'account', 'A missing marker is not a sign-out');
  api.offline = true;
  assert.equal((await tab.session.refresh()).status, 'account');
  api.offline = false;
  assert.equal(await tab.session.signOut(), 'signed-out');
  assert.equal(tab.session.getSnapshot().status, 'guest');
});

test('a marker that can no longer be updated is not followed', async () => {
  const { api, browser, anna, bohdan } = setup();
  browser.signIn(anna);
  const tab = await open(browser);
  browser.storageFull = true;
  browser.signIn(bohdan); tab.session.signedIn(bohdan);
  const checks = api.count('me');
  tab.session.sync(); tab.emit('visible'); await settle();
  assert.deepEqual([tab.session.getSnapshot().user, api.count('me')], [bohdan, checks]);
});

test('a damaged marker is treated as absent', async () => {
  for (const value of ['{', '[]', '"anna"', '{"user":7}', 'null']) {
    const { browser } = setup();
    browser.storage.set(MARKER, value);
    const { status, expectedUserId, endReason } = (await open(browser)).session.getSnapshot();
    assert.deepEqual([status, expectedUserId, endReason], ['guest', null, null], value);
  }
});
