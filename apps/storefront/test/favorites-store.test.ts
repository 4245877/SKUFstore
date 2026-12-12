import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApi, createBrowser, legacy, product, settle } from './account-fixture.ts';

function setup() {
  const api = createApi();
  const browser = createBrowser(api);
  return { api, browser, anna: api.user('anna'), bohdan: api.user('bohdan') };
}
/** Anna is signed in, and the API has her favourites. */
async function signedIn(...saved: string[]) {
  const context = setup();
  context.api.save('anna', ...saved);
  context.browser.signIn(context.anna);
  return { ...context, tab: await context.browser.openTab().start() };
}
const guest = (id: string) => legacy(id, { origin: 'guest' });
const ownersOf = (items: Array<{ productId: string; owner?: string }>) => Object.fromEntries(items.map((item) => [item.productId, item.owner ?? null]));

// ── Guests ───────────────────────────────────────────────────────────────────

test('guest: saving, removing and toggling live on the device and never repeat a product', async () => {
  const { api, browser } = setup();
  const tab = await browser.openTab().start();
  assert.equal(await tab.favorites.set(product('a'), true), true);
  assert.equal(await tab.favorites.set(product('b'), true), true);
  assert.equal(await tab.favorites.set(product('a'), true), true);
  assert.deepEqual(tab.ids(), ['b', 'a']);
  assert.deepEqual([...tab.favorites.getSnapshot().ids].sort(), ['a', 'b']);
  assert.ok(browser.stored().every((item) => item.origin === 'guest' && !item.owner));
  await tab.favorites.toggle(product('b'));
  assert.deepEqual(tab.ids(), ['a']);
  await tab.favorites.toggle(product('b'));
  assert.deepEqual(tab.ids(), ['b', 'a']);
  assert.equal(api.count('list') + api.count('add') + api.count('remove'), 0);

  const reopened = await browser.openTab().start();
  assert.deepEqual(reopened.ids(), ['b', 'a'], 'A reload restores the list');
});

test('guest: only what a card shows is written to the device', async () => {
  const { browser } = setup();
  const tab = await browser.openTab().start();
  await tab.favorites.set({ ...product('a'), account: { secret: true }, entry: 1 } as never, true);
  assert.deepEqual(Object.keys(browser.stored()[0]).sort(), ['addedAt', 'coverImage', 'currency', 'hasPriceRange', 'isAdult',
    'origin', 'priceFrom', 'productId', 'series', 'slug', 'title'].sort());
});

test('guest: tabs share one list, and neither undoes the other', async () => {
  const { browser } = setup();
  const [first, second] = [await browser.openTab().start(), await browser.openTab().start()];
  await first.favorites.set(product('a'), true);
  assert.deepEqual(second.ids(), ['a']);
  await second.favorites.set(product('b'), true);
  await first.favorites.set(product('a'), false);
  assert.deepEqual([first.ids(), second.ids()], [['b'], ['b']]);
});

test('guest: the saved list is ready at once, whatever the API does', async () => {
  for (const effect of ['hold', 'offline', 503, 500] as const) {
    const { api, browser } = setup();
    browser.seed(guest('a'), legacy('b'));
    api.fail('me', effect, { times: 9 });
    const tab = browser.openTab();
    tab.favorites.subscribe(() => {});
    const { status, mode } = tab.favorites.getSnapshot();
    assert.deepEqual([mode, status, tab.ids()], ['guest', 'ready', ['a', 'b']], String(effect));
    await settle();
    assert.equal(tab.favorites.getSnapshot().problem, { hold: null, offline: 'offline', 503: 'offline', 500: 'server' }[effect], String(effect));
    assert.deepEqual(tab.ids(), ['a', 'b']);
  }
});

test('guest: without a list the page waits for the answer who is signed in', async () => {
  const { api, browser } = setup();
  const held = api.fail('me', 'hold');
  const tab = browser.openTab();
  tab.favorites.subscribe(() => {});
  assert.equal(tab.favorites.getSnapshot().status, 'loading');
  held.release(); await settle();
  assert.equal(tab.favorites.getSnapshot().status, 'ready');
});

test('guest: a browser that refuses to store data is reported, and nothing pretends to be saved', async () => {
  const { browser } = setup();
  browser.storageBlocked = true;
  const tab = await browser.openTab().start();
  assert.equal(await tab.favorites.set(product('a'), true, 'Фігурка'), false);
  assert.deepEqual(tab.ids(), []);
  assert.deepEqual(tab.noticeKeys(), ['favorites.notAdded', 'favorites.storageBlocked']);
});

test('guest: clearing removes the whole list and says so', async () => {
  const { browser } = setup();
  browser.seed(guest('a'), legacy('b'), legacy('c', { owner: 'anna' }));
  const tab = await browser.openTab().start();
  assert.equal(await tab.favorites.clear(), true);
  assert.deepEqual(tab.ids(), []);
  assert.deepEqual(ownersOf(browser.stored()), { c: 'anna' }, 'What waits for an account is not the guest’s to clear');
  assert.deepEqual(tab.noticeKeys(), ['shop.yourFavoritesHaveBeenCleared']);
});

test('opening pages never rewrites what an earlier release saved', async () => {
  const { browser, anna } = setup();
  const raw = JSON.stringify([{ ...legacy('a'), unknownField: 1 }, legacy('a'), { broken: true }]);
  browser.storage.set('skufnya:favorites', raw);
  const tab = await browser.openTab().start();
  assert.deepEqual(tab.ids(), ['a']);
  assert.equal(browser.storage.get('skufnya:favorites'), raw);
  browser.signIn(anna);
  await browser.openTab().start();
  assert.equal(browser.storage.get('skufnya:favorites'), raw, 'Not even for a signed-in customer');
});

// ── Accounts ─────────────────────────────────────────────────────────────────

test('account: a click shows at once and reaches the API; other tabs and devices follow', async () => {
  const { api, browser, anna, tab } = await signedIn('a');
  const other = await browser.openTab().start();
  assert.deepEqual([tab.favorites.getSnapshot().mode, tab.ids()], ['account', ['a']]);
  const saving = tab.favorites.set(product('b'), true);
  assert.deepEqual(tab.ids(), ['b', 'a'], 'Before the API has answered');
  assert.equal(await saving, true);
  assert.deepEqual(api.saved('anna'), ['b', 'a']);
  assert.equal(browser.storage.has('skufnya:favorites'), false, 'An account’s list is not copied to the device');
  await browser.advance(400);
  assert.deepEqual(other.ids(), ['b', 'a']);

  const phone = createBrowser(api); phone.signIn(anna);
  const elsewhere = await phone.openTab().start();
  assert.deepEqual(elsewhere.ids(), ['b', 'a']);
  await elsewhere.favorites.set(product('a'), false);
  assert.deepEqual(api.saved('anna'), ['b']);
  await browser.advance(61_000); tab.emit('visible'); await settle();
  assert.deepEqual(tab.ids(), ['b'], 'Returning to an old tab brings the current list');
  assert.deepEqual(tab.noticeKeys(), []);
});

test('account: of many quick clicks the last one wins, with one request at a time', async () => {
  for (const [clicks, expected] of [[4, false], [5, true]] as const) {
    const { api, tab } = await signedIn();
    const held = api.fail('add', 'hold');
    const results = Array.from({ length: clicks }, () => tab.favorites.toggle(product('a')));
    assert.equal(tab.favorites.getSnapshot().ids.has('a'), expected, 'The heart follows the finger');
    await settle(); held.release();
    assert.ok((await Promise.all(results)).length);
    assert.deepEqual(api.saved('anna'), expected ? ['a'] : []);
    assert.equal(tab.favorites.getSnapshot().ids.has('a'), expected);
    assert.equal(api.mostInFlight.get('a'), 1, 'Requests for one product never overtake each other');
    assert.deepEqual(tab.noticeKeys(), []);
  }
});

test('account: a failure undoes only its own product', async () => {
  for (const [status, reason] of [[500, 'favorites.serverFailed'], [400, 'errors.generic'], [404, 'favorites.productUnavailable'], [429, 'errors.rateLimit']] as const) {
    const { api, browser, tab } = await signedIn('old');
    api.fail('add', status, { productId: 'b' });
    const results = await Promise.all([tab.favorites.set(product('a'), true), tab.favorites.set(product('b'), true, 'Друга'), tab.favorites.set(product('old'), false)]);
    assert.deepEqual(results, [true, false, true], String(status));
    assert.deepEqual([tab.ids(), api.saved('anna')], [['a'], ['a']]);
    assert.deepEqual(tab.notices, [{ tone: 'error', text: [{ key: 'favorites.notAdded', values: { title: 'Друга' } }, { key: reason }] }]);
    assert.deepEqual(browser.stored(), [], 'A refused favourite is not hidden on the device');
  }
});

test('account: a failed removal brings the product back', async () => {
  const { api, tab } = await signedIn('a', 'b');
  api.fail('remove', 500);
  const removing = tab.favorites.set(product('a'), false, 'Перша');
  assert.deepEqual(tab.ids(), ['b']);
  assert.equal(await removing, false);
  assert.deepEqual([tab.ids(), api.saved('anna')], [['a', 'b'], ['a', 'b']]);
  assert.deepEqual(tab.noticeKeys(), ['favorites.notRemoved', 'favorites.serverFailed']);
});

test('account: after a lost answer the store asks what is true', async () => {
  const { api, tab } = await signedIn('a');
  api.fail('add', 'lost');
  assert.equal(await tab.favorites.set(product('b'), true), true, 'The API had saved it');
  api.fail('remove', 'lost');
  assert.equal(await tab.favorites.set(product('a'), false), true);
  assert.deepEqual([tab.ids(), api.saved('anna')], [['b'], ['b']]);
  assert.deepEqual(tab.noticeKeys(), []);
});

test('account: an unconfirmed change is called unconfirmed, and settled after reconnecting', async () => {
  const { api, tab } = await signedIn('a');
  api.fail('add', 'lost'); api.fail('list', 'offline');
  assert.equal(await tab.favorites.set(product('b'), true, 'Друга'), false);
  assert.deepEqual(tab.notices, [{ tone: 'error', text: [{ key: 'favorites.unconfirmed', values: { title: 'Друга' } }] }]);
  assert.deepEqual([tab.ids(), tab.favorites.getSnapshot().problem], [['a'], 'offline'], 'The last confirmed list, marked as such');
  tab.emit('online'); await settle();
  assert.deepEqual([tab.ids(), tab.favorites.getSnapshot().problem], [['b', 'a'], null]);
});

test('account: without an event from the browser the list recovers by itself', async () => {
  const { api, browser, tab } = await signedIn('a');
  api.offline = true;
  await tab.favorites.set(product('b'), true);
  assert.equal(tab.favorites.getSnapshot().problem, 'offline');
  const before = api.calls.length;
  await browser.advance(60_000);
  assert.ok(api.calls.length - before <= 5, 'Attempts get rarer while nothing changes');
  api.offline = false;
  await browser.advance(120_000);
  assert.deepEqual([tab.favorites.getSnapshot().problem, tab.ids()], [null, ['a']]);
});

test('account: a list requested before a change cannot undo it', async () => {
  const { api, browser, anna } = setup();
  api.save('anna', 'a'); browser.signIn(anna);
  const tab = browser.openTab();
  const held = api.fail('list', 'hold');
  tab.favorites.subscribe(() => {}); await settle();
  assert.equal(tab.favorites.getSnapshot().status, 'loading');
  await tab.favorites.set(product('b'), true);
  await tab.favorites.set(product('a'), false);
  held.release(); await settle();
  assert.deepEqual([tab.ids(), api.saved('anna')], [['b'], ['b']]);
});

test('account: a change being sent survives a list that does not have it yet', async () => {
  const { api, tab } = await signedIn('a');
  const held = api.fail('add', 'hold');
  const saving = tab.favorites.set(product('b'), true);
  await tab.favorites.reload();
  assert.deepEqual(tab.ids(), ['b', 'a']);
  held.release(); await saving;
  assert.deepEqual(tab.ids(), ['b', 'a']);
});

test('account: an ended session is said aloud and never continues as a guest', async () => {
  const { api, browser, tab } = await signedIn('a');
  api.revoke('anna');
  assert.equal(await tab.favorites.set(product('b'), true), false);
  assert.deepEqual(tab.notices, [{ tone: 'error', text: [{ key: 'favorites.sessionEnded' }], action: { label: 'auth.signIn', href: '/login' } }]);
  assert.equal(tab.favorites.getSnapshot().mode, 'guest');
  assert.deepEqual([tab.ids(), browser.stored(), api.saved('anna')], [[], [], ['a']], 'Anna’s list is neither shown nor copied');
  assert.equal(api.count('add'), 1);
});

test('account: an unreachable API is a problem of the list, not the end of the account', async () => {
  for (const [effect, problem] of [['offline', 'offline'], [502, 'offline'], [500, 'server']] as const) {
    const { api, browser, anna } = setup();
    api.save('anna', 'a'); browser.signIn(anna);
    (await browser.openTab().start()).close();
    api.fail('me', effect, { times: 9 });
    const tab = await browser.openTab().start();
    const { mode, status, problem: shown, items } = tab.favorites.getSnapshot();
    assert.deepEqual({ mode, status, shown, items }, { mode: 'account', status: 'unavailable', shown: problem, items: [] }, String(effect));
    assert.equal(await tab.favorites.set(product('b'), true), false);
    assert.deepEqual(browser.stored(), [], 'Nothing turns into a guest’s favourite');
    assert.equal(tab.noticeKeys()[0], 'favorites.notAdded');
  }
});

test('account: a refusal nobody could confirm hides the account pages, not the list', async () => {
  const { api, browser, tab } = await signedIn('a');
  api.offline = true;
  assert.equal(await tab.session.endedBy(Object.assign(new Error('Unauthorized'), { status: 401 })), true);
  assert.equal(tab.session.getSnapshot().status, 'unavailable');
  assert.deepEqual([tab.favorites.getSnapshot().mode, tab.favorites.getSnapshot().problem, tab.ids()], ['account', 'offline', ['a']]);
  api.offline = false;
  await browser.advance(10_000);
  assert.equal(tab.session.getSnapshot().status, 'account', 'The background check opens them again');
  assert.deepEqual([tab.favorites.getSnapshot().problem, tab.ids(), tab.noticeKeys()], [null, ['a'], []]);
});

test('account: a product that has left the catalogue is hidden, and returns with it', async () => {
  const { api, tab } = await signedIn('a', 'b');
  api.unavailable.add('a');
  await tab.favorites.reload();
  assert.deepEqual([tab.ids(), api.saved('anna')], [['b'], ['a', 'b']]);
  api.unavailable.delete('a');
  await tab.favorites.reload();
  assert.deepEqual(tab.ids(), ['a', 'b']);
});

// ── Clearing the list ────────────────────────────────────────────────────────

test('account: clearing removes everything and reports it once', async () => {
  const ids = Array.from({ length: 11 }, (_, index) => `p${index}`);
  const { api, tab } = await signedIn(...ids);
  assert.equal(await tab.favorites.clear(), true);
  assert.deepEqual([tab.ids(), api.saved('anna'), api.count('remove')], [[], [], 11]);
  assert.deepEqual(tab.noticeKeys(), ['shop.yourFavoritesHaveBeenCleared']);
});

test('account: a partly failed clearing keeps exactly what the API kept', async () => {
  const { api, tab } = await signedIn('a', 'b', 'c', 'd', 'e');
  api.fail('remove', 500, { productId: 'b' }); api.fail('remove', 500, { productId: 'd' });
  assert.equal(await tab.favorites.clear(), false);
  assert.deepEqual([tab.ids(), api.saved('anna')], [['b', 'd'], ['b', 'd']]);
  assert.deepEqual(tab.notices, [{ tone: 'error', text: [
    { key: 'favorites.partlyCleared', values: { removed: 3, total: 5 } }, { key: 'favorites.serverFailed' }] }]);
});

test('account: clearing stops when the connection is lost', async () => {
  const ids = Array.from({ length: 20 }, (_, index) => `p${index}`);
  const { api, tab } = await signedIn(...ids);
  const clearing = tab.favorites.clear();
  api.offline = true;
  assert.equal(await clearing, false);
  assert.ok(api.count('remove') <= 4, 'The rest would fail as well');
  assert.equal(tab.noticeKeys()[0], 'favorites.partlyCleared');
  api.offline = false; tab.emit('online'); await settle();
  assert.deepEqual(tab.ids(), api.saved('anna'));
});

// ── From the device to the account ───────────────────────────────────────────

test('transfer: what a guest saved joins the account in the same order, without repeats', async () => {
  const { api, browser, anna } = setup();
  api.save('anna', 'c', 'x');
  const tab = await browser.openTab().start();
  for (const id of ['a', 'b', 'c']) await tab.favorites.set(product(id), true);
  browser.signIn(anna); tab.session.signedIn(anna);
  assert.deepEqual(tab.ids(), ['c', 'b', 'a'], 'The list does not blink while it moves');
  await settle();
  assert.deepEqual(api.saved('anna'), ['b', 'a', 'c', 'x']);
  assert.deepEqual([tab.ids(), browser.stored()], [['b', 'a', 'c', 'x'], []]);
  assert.deepEqual(tab.notices, [{ tone: 'success', text: [{ key: 'favorites.transferred', values: { count: 2 } }] }]);
  assert.equal(tab.favorites.getSnapshot().waiting, 0);

  const before = api.count('add');
  (await browser.openTab().start()).close();
  assert.equal(api.count('add'), before, 'Nothing is left to repeat');
});

test('transfer: a record leaves the device only after the API has confirmed it', async () => {
  const { api, browser, anna } = setup();
  browser.seed(guest('a'), guest('b'));
  const held = api.fail('add', 'hold');
  browser.signIn(anna);
  const tab = await browser.openTab().start();
  assert.deepEqual(ownersOf(browser.stored()), { a: 'anna', b: 'anna' });
  tab.close();
  held.release(); await settle();

  const next = await browser.openTab().start();
  assert.deepEqual([api.saved('anna'), browser.stored(), next.ids()], [['a', 'b'], [], ['a', 'b']], 'The next page finishes the work');
});

test('transfer: one failure leaves the others alone and is retried later', async () => {
  const { api, browser, anna } = setup();
  browser.seed(guest('a'), guest('b'), guest('c'));
  api.fail('add', 500, { productId: 'b' });
  browser.signIn(anna);
  const tab = await browser.openTab().start();
  assert.deepEqual(api.saved('anna'), ['a', 'c']);
  assert.deepEqual(ownersOf(browser.stored()), { b: 'anna' });
  assert.deepEqual([[...tab.ids()].sort(), tab.favorites.getSnapshot().waiting], [['a', 'b', 'c'], 1]);
  await browser.advance(6_000);
  assert.deepEqual([[...api.saved('anna')].sort(), browser.stored(), tab.favorites.getSnapshot().waiting], [['a', 'b', 'c'], [], 0]);
});

test('transfer: a lost connection pauses it, the restored one continues it', async () => {
  const { api, browser, anna } = setup();
  browser.seed(guest('a'), guest('b'), guest('c'));
  browser.signIn(anna);
  api.sending = (operation, productId) => { if (operation === 'add' && productId === 'b') api.offline = true; };
  const tab = await browser.openTab().start();
  assert.deepEqual(api.saved('anna'), ['c']);
  assert.equal(api.count('add', 'a'), 0, 'The rest would fail as well');
  assert.deepEqual(Object.keys(ownersOf(browser.stored())), ['a', 'b']);
  assert.equal(tab.favorites.getSnapshot().waiting, 2);
  api.sending = undefined; api.offline = false;
  tab.emit('online'); await settle();
  assert.deepEqual([api.saved('anna'), browser.stored()], [['a', 'b', 'c'], []]);
});

test('transfer: an answer lost after saving repeats nothing', async () => {
  const { api, browser, anna } = setup();
  browser.seed(guest('a'), guest('b'));
  browser.signIn(anna);
  api.fail('add', 'lost', { times: 2 });
  await browser.openTab().start();
  assert.deepEqual([api.saved('anna'), browser.stored(), api.count('add')], [['a', 'b'], [], 2]);
});

test('transfer: a product that is gone stays visible on the device and is offered again a day later', async () => {
  const { api, browser, anna } = setup();
  browser.seed(guest('a'), guest('gone'));
  api.unavailable.add('gone');
  browser.signIn(anna);
  const tab = await browser.openTab().start();
  assert.deepEqual([api.saved('anna'), tab.ids(), tab.favorites.getSnapshot().waiting], [['a'], ['gone', 'a'], 0]);
  assert.ok(browser.stored()[0].unavailableSince);
  await browser.advance(60 * 60_000); tab.emit('visible'); await settle();
  assert.equal(api.count('add', 'gone'), 1, 'Not with every page');

  api.unavailable.delete('gone');
  await browser.advance(24 * 60 * 60_000); tab.emit('visible'); await settle();
  assert.deepEqual([api.saved('anna'), browser.stored()], [['gone', 'a'], []]);
});

test('transfer: the customer can remove a product that is still waiting', async () => {
  const { api, browser, anna } = setup();
  browser.seed(guest('gone'));
  api.unavailable.add('gone');
  browser.signIn(anna);
  const tab = await browser.openTab().start();
  assert.equal(await tab.favorites.set(product('gone'), false), true);
  assert.deepEqual([tab.ids(), browser.stored(), api.count('remove')], [[], [], 0]);
});

test('transfer: a product removed while it is being moved stays removed', async () => {
  const { api, browser, anna } = setup();
  browser.seed(guest('a'), guest('b'));
  const held = api.fail('add', 'hold', { productId: 'b' });
  browser.signIn(anna);
  const tab = await browser.openTab().start();
  const removing = tab.favorites.set(product('b'), false);
  assert.deepEqual(tab.ids(), ['a']);
  held.release(); await settle();
  assert.equal(await removing, true);
  assert.deepEqual([tab.ids(), api.saved('anna'), browser.stored()], [['a'], ['a'], []]);
  assert.deepEqual(tab.notices.at(-1), { tone: 'success', text: [{ key: 'favorites.transferred', values: { count: 1 } }] });
});

test('transfer: two visible tabs at work leave no repeats and nothing behind', async () => {
  const { api, browser, anna } = setup();
  const [first, second] = [await browser.openTab().start(), await browser.openTab().start()];
  for (const id of ['a', 'b', 'c']) await first.favorites.set(product(id), true);
  browser.signIn(anna); first.session.signedIn(anna);
  await browser.advance(1_000);
  assert.deepEqual([...api.saved('anna')].sort(), ['a', 'b', 'c']);
  assert.deepEqual([browser.stored(), [...first.ids()].sort(), [...second.ids()].sort()], [[], ['a', 'b', 'c'], ['a', 'b', 'c']]);
});

test('account: many changes in a row cost the other visible tab one refresh', async () => {
  const { api, browser, tab } = await signedIn();
  const other = await browser.openTab().start();
  const lists = api.count('list');
  for (const id of ['a', 'b', 'c', 'd', 'e']) { await tab.favorites.set(product(id), true); await browser.advance(200); }
  await browser.advance(1_000);
  assert.deepEqual([api.count('list') - lists, other.ids()], [1, ['e', 'd', 'c', 'b', 'a']]);
});

test('transfer: a long list respects the request limit of the API', async () => {
  const { api, browser, anna } = setup();
  browser.seed(...Array.from({ length: 14 }, (_, index) => guest(`p${index}`)));
  browser.signIn(anna);
  const tab = await browser.openTab().start();
  assert.equal(api.count('add'), 10);
  await browser.advance(2_000);
  assert.equal(api.count('add'), 11);
  api.fail('add', 429);
  await browser.advance(2_000);
  assert.deepEqual([api.count('add'), tab.favorites.getSnapshot().waiting], [12, 3]);
  await browser.advance(30_000);
  assert.equal(api.count('add'), 12, 'A refusal for too many requests is respected');
  await browser.advance(40_000);
  assert.deepEqual([api.saved('anna').length, browser.stored()], [14, []]);
});

test('transfer: only the visible tab works', async () => {
  const { api, browser, anna } = setup();
  browser.seed(guest('a'));
  browser.signIn(anna);
  const hidden = browser.openTab(); hidden.visible = false;
  await hidden.start();
  assert.equal(api.count('add'), 0);
  hidden.show(); await settle();
  assert.deepEqual([api.saved('anna'), browser.stored()], [['a'], []]);
});

// ── Records of unknown owner ─────────────────────────────────────────────────

test('legacy: records of an earlier release move only after the customer confirms them', async () => {
  const { api, browser, anna } = setup();
  browser.seed(legacy('a'), legacy('b'), legacy('c'));
  api.save('anna', 'c');
  browser.signIn(anna);
  const tab = await browser.openTab().start();
  assert.deepEqual([tab.ids(), api.count('add')], [['c'], 0]);
  assert.deepEqual(tab.favorites.getSnapshot().recovery, { count: 2, declined: false }, 'Only what the account does not have');
  tab.favorites.recover(); await settle();
  assert.deepEqual([api.saved('anna'), browser.stored(), tab.favorites.getSnapshot().recovery], [['a', 'b', 'c'], [], null]);
});

test('legacy: declining keeps the records for guests and other accounts', async () => {
  const { api, browser, anna, bohdan } = setup();
  browser.seed(legacy('a'), legacy('b'));
  browser.signIn(anna);
  const tab = await browser.openTab().start();
  tab.favorites.keepOnDevice();
  assert.deepEqual(tab.favorites.getSnapshot().recovery, { count: 2, declined: true });
  assert.deepEqual([api.saved('anna'), tab.ids()], [[], []]);

  await tab.session.signOut(); browser.cookie = null;
  assert.deepEqual([tab.favorites.getSnapshot().mode, tab.ids()], ['guest', ['a', 'b']]);

  browser.signIn(bohdan); tab.session.signedIn(bohdan); await settle();
  assert.deepEqual(tab.favorites.getSnapshot().recovery, { count: 2, declined: false }, 'Bohdan has not been asked yet');
  assert.deepEqual(api.saved('bohdan'), []);
  tab.favorites.recover(); await settle();
  assert.deepEqual([api.saved('anna'), api.saved('bohdan'), browser.stored()], [[], ['a', 'b'], []]);
});

test('legacy: an interrupted recovery continues for the account that confirmed it', async () => {
  const { api, browser, anna, bohdan } = setup();
  browser.seed(legacy('a'), legacy('b'));
  browser.signIn(anna);
  const tab = await browser.openTab().start();
  api.offline = true;
  tab.favorites.recover(); await settle();
  assert.deepEqual(ownersOf(browser.stored()), { a: 'anna', b: 'anna' });
  tab.close(); api.offline = false;

  browser.signIn(bohdan);
  const other = await browser.openTab().start();
  assert.deepEqual([other.ids(), other.favorites.getSnapshot().recovery, api.saved('bohdan')], [[], null, []]);
  other.close();
  browser.signIn(anna);
  await browser.openTab().start();
  assert.deepEqual([api.saved('anna'), browser.stored()], [['a', 'b'], []]);
});

// ── Several accounts on one device ───────────────────────────────────────────

test('accounts: unsent records wait for their own account and are invisible to others', async () => {
  const { api, browser, anna, bohdan } = setup();
  browser.seed(guest('a'));
  const broken = api.fail('add', 503, { times: 99 });
  browser.signIn(anna);
  const tab = await browser.openTab().start();
  assert.deepEqual(ownersOf(browser.stored()), { a: 'anna' });
  await tab.session.signOut(); browser.cookie = null;
  assert.deepEqual(tab.ids(), [], 'A guest does not see them');
  await tab.favorites.set(product('g'), true);

  browser.signIn(bohdan); tab.session.signedIn(bohdan); await settle();
  assert.deepEqual(tab.ids(), ['g'], 'Bohdan gets what the guest saved after Anna had left');
  assert.deepEqual(ownersOf(browser.stored()), { g: 'bohdan', a: 'anna' });
  await tab.session.signOut(); browser.cookie = null;

  broken.times = 0;
  browser.signIn(anna); tab.session.signedIn(anna); await settle();
  assert.deepEqual([api.saved('anna'), api.saved('bohdan')], [['a'], []]);
  assert.deepEqual(ownersOf(browser.stored()), { g: 'bohdan' }, 'Bohdan’s record still waits for Bohdan');
});

test('accounts: a late answer of the previous account changes nothing for the next one', async () => {
  for (const tooLateToCancel of [false, true]) {
    const { api, browser, bohdan, tab } = await signedIn('a');
    api.tooLateToCancel = tooLateToCancel;
    api.save('bohdan', 'x');
    const lateList = api.fail('list', 'hold');
    const lateAdd = api.fail('add', 'hold');
    void tab.favorites.reload();
    const saving = tab.favorites.set(product('b'), true);
    await settle();
    await tab.session.signOut();
    browser.signIn(bohdan); tab.session.signedIn(bohdan); await settle();
    assert.deepEqual(tab.ids(), ['x']);
    lateList.release(); lateAdd.release(); await settle();
    assert.equal(await saving, false);
    assert.deepEqual([tab.ids(), tab.favorites.getSnapshot().problem], [['x'], null]);
    assert.deepEqual([api.saved('bohdan'), browser.stored()], [['x'], []]);
    assert.deepEqual(tab.noticeKeys(), [], 'Signing out on purpose needs no warning');
  }
});

test('accounts: a click on a page of the account that has left does nothing', async () => {
  const { api, browser, bohdan, tab } = await signedIn('a');
  // Bohdan signed in elsewhere, and this tab has not received the event yet.
  browser.signIn(bohdan);
  browser.storage.set('skufnya:session', '{"user":"bohdan"}');
  assert.equal(await tab.favorites.set(product('a'), false), false);
  await settle();
  assert.deepEqual([api.saved('anna'), api.saved('bohdan'), tab.session.getSnapshot().user], [['a'], [], bohdan]);
});

test('accounts: a guest click in a tab that has missed the sign-in still reaches the account', async () => {
  const { api, browser, tab } = await signedIn();
  browser.writeElsewhere('skufnya:favorites', JSON.stringify([guest('a')]));
  await settle();
  assert.deepEqual([api.saved('anna'), browser.stored(), tab.ids()], [['a'], [], ['a']]);
});

test('accounts: signing in again as the same customer loses nothing', async () => {
  const { api, browser, anna } = setup();
  browser.seed(guest('a'), guest('b'));
  browser.signIn(anna);
  const held = api.fail('add', 'hold', { productId: 'b' });
  const tab = await browser.openTab().start();
  browser.signIn(anna); tab.session.signedIn(anna); await settle();
  held.release();
  await browser.advance(10_000);
  assert.deepEqual([api.saved('anna'), browser.stored(), tab.ids()], [['a', 'b'], [], ['a', 'b']]);
});
