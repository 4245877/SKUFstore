// Full-stack browser scenarios: the exported storefront, the real API, PostgreSQL
// and Redis. Only the network between them is imitated (see fullstack-harness.mjs).
// Start the stand from the SKUFnya repository first, then:
//
//   node --experimental-strip-types test/browser-fullstack.mjs
//
// FULLSTACK_EXPORT_ROOT           an existing export to test instead of building one
// FULLSTACK_PREVIOUS_EXPORT_ROOT  the release being replaced, for the upgrade-* scenarios
// FULLSTACK_ONLY                  a comma-separated list of scenario ids or their prefixes
// FULLSTACK_OUTPUT                where to write the JSON report
// FULLSTACK_SCREENSHOTS           a directory for screenshots of failed scenarios
// CHROMIUM_EXECUTABLE, PLAYWRIGHT_MODULE  as in the other browser scripts
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { apiOrigin, buildExport, control, siteOrigin, startProxy, startSite } from './fullstack-harness.mjs';
import { CART_KEY, Device, MOBILE, same, sameSet, until } from './fullstack-shop.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

const FAVORITE = /^\/api\/account\/favorites\/[^/]+$/;
const FAVORITES = /^\/api\/account\/favorites$/;
const ORDERS = /^\/api\/orders$/;
const QUOTE = /^\/api\/orders\/quote$/;
const ME = /^\/api\/auth\/me$/;
const LOGOUT = /^\/api\/auth\/logout$/;

const previousRoot = process.env.FULLSTACK_PREVIOUS_EXPORT_ROOT && path.resolve(process.env.FULLSTACK_PREVIOUS_EXPORT_ROOT);
const proxy = await startProxy();
proxy.reset(`10.255.${randomInt(0, 255)}.${randomInt(1, 255)}`); // the build
// The previous run on this stand may have ended with a changed price or title.
await control('catalog/restore');
const root = path.resolve(process.env.FULLSTACK_EXPORT_ROOT || await buildExport());
const site = await startSite(root);
// No other host can be found: a sign-in that went past the imitated Google would fail, not reach the real one.
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE,
  args: ['--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1'] });

// The API limits requests per client address. Every scenario is a new client, and
// every run has a network of its own: the limits of the previous one may still count.
const network = `10.${randomInt(1, 255)}.${randomInt(0, 255)}`;
let address = 0;
const newAddress = () => { address += 1; proxy.clientIp = `${network}.${address}`; };

const scenarios = [];
/**
 * `audit` names the findings of the 2026-12-11 audit that a scenario covers. The
 * options name what would otherwise be a defect: error statuses the real API is
 * expected to answer with, and files the site is expected not to have.
 */
const scenario = (id, audit, title, run, { refusals = [], missing = null } = {}) => scenarios.push({ id, audit, title, run, refusals, missing });

const products = new Map((await control('catalog/list')).map(product => [product.slug, product]));
const product = number => products.get(`stand-figure-${String(number).padStart(2, '0')}`);
const [first, second, third, fourth] = [1, 2, 3, 4].map(product);
/** A record as the release of December 2026 wrote it, for guests and signed-in customers alike. */
const legacy = (item, extra = {}) => ({ productId: item.id, slug: item.slug, title: item.title, series: 'Тестова серія',
  priceFrom: item.priceFrom, hasPriceRange: false, currency: 'UAH', isAdult: false, coverImage: null, addedAt: '2026-11-01T10:00:00.000Z', ...extra });
const newCustomer = async (...favorites) => {
  const user = await control('users/create');
  if (favorites.length) await control('favorites/add', { userId: user.id, productIds: favorites.map(item => item.id) });
  return user;
};
const expectDatabase = (user, items, message = 'The database must hold exactly these favourites') =>
  until(() => control('favorites/list', { userId: user.id }), sameSet(items.map(item => item.id)), message);
/** A cart line as the release of December 2026 stored it. */
const cartLine = (item, quantity) => {
  const selection = { variantId: item.variants[0].id, finish: 'MONO', colorSlug: 'ivory' };
  return { id: JSON.stringify(Object.values(selection)), ...selection, productId: item.id, slug: item.slug, name: item.title, price: item.priceFrom, quantity, currency: 'UAH' };
};
const ordersOf = email => control('orders/list', { email });
const notificationsOf = email => control('notifications/list', { email });
/** Every write to favourites the API has answered or lost since the scenario began. */
const writes = item => proxy.calls.filter(call => !call.preflight && ['POST', 'DELETE'].includes(call.method) && call.path.endsWith(`/favorites/${item.id}`));

// ── API-01, NET-01 ───────────────────────────────────────────────────────────

scenario('api-product-page', 'API-01', 'A signed-in customer saves and removes a product on its page', async ({ tab }) => {
  const user = await newCustomer();
  await tab.login(user);
  await tab.openProduct(first);
  await tab.productHeart().click();
  await expectDatabase(user, [first], 'The API must store the favourite');
  await tab.expectProductHeart(true);
  await tab.productHeart().click();
  await expectDatabase(user, [], 'The API must remove the favourite');
  await tab.expectProductHeart(false);
  for (const call of writes(first)) {
    assert.equal(call.status, 200); assert.equal(call.contentType, null, 'A request without a body must not announce JSON');
  }
});

scenario('net-preflights', 'NET-01', 'Public pages cause no CORS preflight, JSON requests still do', async ({ tab }) => {
  for (const route of ['/', '/catalog/', `/product/${first.slug}/`, '/favorites/']) {
    await tab.goto(route); await tab.page.waitForLoadState('networkidle');
  }
  const reads = proxy.calls.filter(call => call.method === 'GET');
  assert.ok(reads.length >= 8, 'The pages must have read the API');
  assert.deepEqual(reads.filter(call => call.contentType), [], 'A GET has no body to describe');
  assert.deepEqual(proxy.preflights().filter(call => !call.path.includes('/analytics/')).map(call => call.path), []);
  proxy.calls.length = 0;
  await tab.fillCart(second); await tab.goto('/cart/');
  await until(() => proxy.requests('POST', /\/orders\/quote$/).length, count => count > 0, 'The cart must be priced');
  assert.ok(proxy.preflights().some(call => call.path === '/api/orders/quote'), 'A JSON POST keeps its preflight');
  assert.equal(proxy.requests('POST', /\/orders\/quote$/)[0].contentType, 'application/json');
});

// ── FAV-01: one list everywhere ──────────────────────────────────────────────

scenario('favorites-guest', 'FAV-01', 'Guest: cards, product page, suggestions, counter and list share the device’s list', async ({ tab }) => {
  await tab.openCatalog();
  await tab.heart(first).click(); await tab.expectHeart(first, true); await tab.expectCounter(1);
  await tab.openProduct(first); await tab.expectProductHeart(true);
  await tab.openProduct(second); await tab.productHeart().click(); await tab.expectCounter(2);
  await tab.reload(); await tab.expectProductHeart(true); await tab.expectCounter(2);
  await tab.openFavorites(); await tab.expectListed([first, second]);
  await tab.button('shop.saveToFavorites').first().click();
  await until(() => tab.listedSlugs(), slugs => slugs.length === 3, 'A suggestion must join the list');
  await tab.expectCounter(3);
  for (const item of [first, second]) { await tab.removeListed(item); await tab.expectNotice('shop.valueRemovedFromFavorites', { value1: item.title }); }
  await tab.expectCounter(1);
  await tab.button('shop.clearAll').click(); await tab.expectEmptyList(); await tab.expectCounter(0);
  await tab.expectDevice([]);
  await tab.openCatalog(); await tab.expectHeart(first, false);
  assert.equal(proxy.calls.filter(call => /account\/favorites/.test(call.path)).length, 0, 'A guest has no list in the API');
});

scenario('favorites-guest-tabs', 'FAV-01', 'Guest: open tabs follow each other without a reload', async ({ device, tab }) => {
  const other = await device.newTab();
  await tab.openCatalog(); await other.openFavorites(); await other.expectEmptyList();
  await tab.heart(first).click(); await tab.heart(second).click();
  await other.expectListed([first, second]); await other.expectCounter(2);
  await other.removeListed(first);
  await tab.expectHeart(first, false); await tab.expectHeart(second, true); await tab.expectCounter(1);
});

scenario('favorites-account-everywhere', 'FAV-01', 'Account: the card, product page, counter, list and database agree', async ({ tab }) => {
  const user = await newCustomer();
  await tab.login(user);
  await tab.openCatalog();
  await tab.heart(first).click();
  await tab.expectHeart(first, true);
  await expectDatabase(user, [first], 'A heart in the catalogue must reach the account');
  await tab.expectCounter(1);
  await tab.reload(); await tab.expectHeart(first, true); await tab.expectCounter(1);
  await tab.openProduct(first); await tab.expectProductHeart(true);
  await tab.openFavorites(); await tab.expectListed([first]); await tab.expectCounter(1);
  await tab.removeListed(first);
  await tab.expectEmptyList(); await tab.expectCounter(0); await expectDatabase(user, []);
  await tab.button('shop.saveToFavorites').first().click();
  await until(() => tab.listedSlugs(), slugs => slugs.length === 1, 'A suggestion must join the list');
  const [slug] = await tab.listedSlugs();
  await expectDatabase(user, [products.get(slug)]);
  await tab.expectDevice([], 'An account’s list is not copied to the device');
});

scenario('favorites-account-tabs', 'FAV-01', 'Account: open tabs follow each other without a reload', async ({ device, tab }) => {
  const user = await newCustomer(first);
  await tab.login(user);
  const other = await device.newTab();
  await other.openFavorites(); await other.expectListed([first]);
  await tab.openCatalog(); await tab.heart(second).click(); await expectDatabase(user, [first, second]);
  await other.expectListed([first, second]); await other.expectCounter(2);
  await other.removeListed(first); await expectDatabase(user, [second]);
  await tab.expectHeart(first, false); await tab.expectCounter(1);
});

scenario('favorites-account-devices', 'FAV-01', 'Account: the list follows the customer to another device', async ({ tab, open }) => {
  const user = await newCustomer();
  await tab.login(user);
  await tab.openCatalog(); await tab.heart(first).click(); await tab.heart(second).click(); await expectDatabase(user, [first, second]);
  const phone = (await open({ viewport: MOBILE })).tab;
  await phone.openCatalog(); await phone.expectHeart(first, false);
  await phone.login(user);
  await phone.openFavorites(); await phone.expectListed([first, second]);
  await phone.removeListed(second); await phone.expectNoticesAboveSummary(); await expectDatabase(user, [first]);
  await tab.reload(); await tab.expectHeart(second, false); await tab.expectHeart(first, true); await tab.expectCounter(1);
});

scenario('favorites-fast-clicks', 'FAV-01, FAV-03', 'Account: after many quick clicks the last one is what is saved', async ({ tab }) => {
  const user = await newCustomer();
  await tab.login(user); await tab.openCatalog();
  proxy.fail('POST', FAVORITE, 'delay', { times: 99, delayMs: 250 }); proxy.fail('DELETE', FAVORITE, 'delay', { times: 99, delayMs: 60 });
  const click = async (item, times) => { for (let count = 0; count < times; count += 1) await tab.heart(item).click(); };
  await click(first, 5); await click(second, 4);
  await tab.expectHeart(first, true); await tab.expectHeart(second, false);
  await expectDatabase(user, [first]);
  await tab.page.waitForLoadState('networkidle');
  await tab.expectHeart(first, true); await tab.expectHeart(second, false); await tab.expectCounter(1);
  await expectDatabase(user, [first]);
  for (const item of [first, second]) {
    const sent = writes(item);
    for (let index = 1; index < sent.length; index += 1) assert.notEqual(sent[index].method, sent[index - 1].method, 'A request never repeats the previous one');
  }
  await tab.expectNoNotices();
});

// ── FAV-01: products that change or leave ────────────────────────────────────

scenario('favorites-guest-changed-products', 'FAV-01', 'Guest: prices, names and addresses are refreshed, missing products are marked', async ({ tab }) => {
  const gone = await control('catalog/create-extra');
  await control('catalog/old-slug', { productId: third.id, slug: 'stand-old-address' });
  await tab.seed([legacy(first, { priceFrom: 1 }), legacy(third, { slug: 'stand-old-address', title: 'Стара назва' }), legacy(fourth), legacy(gone)]);
  await control('catalog/status', { productId: fourth.id, status: 'DRAFT' });
  await control('catalog/delete-extra', { productId: gone.id });
  const before = await tab.device.context.newPage().then(async page => { await page.goto(tab.url('/contacts/')); const raw = await page.evaluate(() => localStorage.getItem('skufnya:favorites')); await page.close(); return raw; });
  await tab.openFavorites();
  await tab.expectListed([first, third], 'Products of the catalogue link to their current pages');
  await until(() => tab.items().filter({ hasText: tab.t('favorites.unavailable') }).count(), count => count === 2, 'Missing products must be marked');
  assert.equal(await tab.listedItem(fourth).getByRole('link').count(), 0, 'An unavailable product has no page');
  assert.equal(await tab.listedItem(fourth).getByRole('button', { name: tab.t('shop.chooseAVariant') }).count(), 0);
  assert.ok((await tab.listedTitles()).includes(third.title));
  await tab.expectCounter(4);
  await until(() => tab.listTotal(), total => total === first.priceFrom + third.priceFrom, 'The total counts available products only');
  assert.equal(await tab.page.evaluate(() => localStorage.getItem('skufnya:favorites')), before, 'Viewing must not rewrite saved data');
  await tab.removeListed(gone); await tab.expectCounter(3); await tab.expectDevice([first, third, fourth]);
  // Links to the saved addresses are prefetched until the catalogue has answered.
}, { refusals: [404], missing: /\/product\/stand-(old-address|extra-)/ });

scenario('favorites-account-unavailable', 'FAV-01, FAV-03', 'Account: an unavailable product hides and returns; saving one is refused honestly', async ({ tab }) => {
  const user = await newCustomer(first, second);
  await tab.login(user); await tab.openCatalog(); await tab.expectCounter(2);
  await control('catalog/status', { productId: second.id, status: 'ARCHIVED' });
  await control('catalog/status', { productId: third.id, status: 'DRAFT' });
  await tab.heart(third).click();
  await tab.expectNotice('favorites.notAdded', { title: third.title }); await tab.expectNotice('favorites.productUnavailable');
  await tab.expectHeart(third, false);
  await tab.openFavorites(); await tab.expectListed([first]); await tab.expectCounter(1);
  await expectDatabase(user, [first, second], 'Hiding is not deleting');
  await control('catalog/status', { productId: second.id, status: 'ACTIVE' });
  await tab.reload(); await tab.expectListed([first, second]);
}, { refusals: [404] });

// ── FAV-02: from the device to the account ───────────────────────────────────

scenario('transfer-sign-in', 'FAV-02', 'A guest’s list joins the account once, in order and without repeats', async ({ tab }) => {
  const user = await newCustomer(third, fourth);
  await tab.openCatalog();
  for (const item of [first, second, third]) await tab.heart(item).click();
  await tab.expectCounter(3);
  await tab.login(user);
  await expectDatabase(user, [first, second, third, fourth]);
  await tab.expectDevice([]); await tab.expectNotice('favorites.transferred', { count: 2 }); await tab.expectCounter(4);
  assert.equal(writes(third).length, 0, 'The account already had this one');
  await tab.openFavorites();
  // The two that were in the account before share a timestamp, so their own order does not matter.
  await until(async () => (await tab.listedTitles()).slice(0, 2), same([second.title, first.title]), 'The newest must stay first');
  const sent = proxy.requests('POST', FAVORITE).length;
  await tab.reload(); await tab.expectCounter(4);
  assert.equal(proxy.requests('POST', FAVORITE).length, sent, 'Nothing is sent twice');
});

scenario('transfer-registration', 'FAV-02, AUTH-01', 'A new customer keeps what they saved before registering', async ({ tab }) => {
  await tab.openCatalog(); await tab.heart(first).click(); await tab.heart(second).click();
  const key = randomUUID().slice(0, 8);
  const email = `user-${key}@stand.test`;
  // The stand sends no mail: the API refuses to, and the code is entered as if it had arrived.
  proxy.fail('POST', /\/auth\/register\/request-code$/, 'status', { status: 200, body: { ok: true } });
  await tab.goto('/register/');
  const submit = tab.page.getByRole('form', { name: tab.t('auth.registrationForm') }).locator('button[type="submit"]');
  const fill = (label, value) => tab.page.getByLabel(tab.t(label), { exact: false }).first().fill(value);
  await fill('auth.firstName', 'Тест'); await fill('account.lastName', 'Новий'); await fill('auth.email', email); await fill('auth.username', `stand-${key}`);
  const passwords = tab.page.locator('input[autocomplete="new-password"]');
  for (let index = 0; index < await passwords.count(); index += 1) await passwords.nth(index).fill('Stand-password-2026');
  // The real checkbox is invisible: a drawn one lies over it.
  for (const box of await tab.page.locator('form input[type="checkbox"]').all()) await box.check({ force: true });
  await submit.click();
  await control('users/registration-code', { email, code: '123456' });
  await tab.page.locator('input[inputmode="numeric"]').fill('123456');
  await submit.click();
  await tab.waitForPath('/profile/');
  await expectDatabase(await control('users/by-email', { email }), [first, second]);
  await tab.expectDevice([]); await tab.expectCounter(2); await tab.expectSignedIn(true);
});

scenario('transfer-legacy-confirm', 'FAV-02', 'Records of unknown owner are offered, never moved silently, and kept when confirmed', async ({ tab }) => {
  const user = await newCustomer(third);
  await tab.login(user);
  await tab.seed([legacy(first), legacy(second), legacy(third)]);
  await tab.openCatalog();
  await tab.expectNotice('favorites.recoveryHint', { count: 2 });
  await tab.expectHeart(first, false); await tab.expectCounter(1); await expectDatabase(user, [third]);
  await tab.notice('favorites.recoveryHint', { count: 2 }).getByRole('link', { name: tab.t('favorites.recoveryOpen') }).click();
  await tab.waitForPath('/favorites/');
  assert.ok((await tab.recoveryCard().innerText()).includes(user.email), 'The customer must see whose list it will join');
  await tab.expectListed([third]);
  await tab.button('favorites.recoveryAccept').click();
  await expectDatabase(user, [first, second, third]);
  await tab.expectListed([first, second, third]); await tab.expectDevice([]); await tab.expectNotice('favorites.transferred', { count: 2 });
  await until(() => tab.recoveryCard().count(), count => count === 0, 'Nothing is left to recover');
});

scenario('transfer-legacy-decline', 'FAV-02', 'Declined records stay on the device for their real owner', async ({ tab }) => {
  const [anna, bohdan] = [await newCustomer(), await newCustomer()];
  await tab.login(anna);
  await tab.seed([legacy(first), legacy(second)]);
  await tab.openFavorites();
  await tab.button('favorites.recoveryDecline').click();
  await tab.statusLine().filter({ hasText: tab.t('favorites.recoveryDeclined', { count: 2 }) }).waitFor();
  await tab.reload(); await tab.statusLine().waitFor(); assert.equal(await tab.recoveryCard().count(), 0, 'The answer is remembered');
  await tab.goto('/profile/'); await tab.signOutButton(tab.main).click(); await tab.expectSignedIn(false);
  await tab.openFavorites(); await tab.expectListed([first, second], 'A guest of this device still has them');
  await tab.login(bohdan); await tab.openFavorites();
  await tab.button('favorites.recoveryAccept').click();
  await expectDatabase(bohdan, [first, second]); await expectDatabase(anna, []); await tab.expectDevice([]);
});

scenario('transfer-partial', 'FAV-02', 'One failed product waits on the device and moves later', async ({ tab }) => {
  const user = await newCustomer();
  await tab.openCatalog(); for (const item of [first, second, third]) await tab.heart(item).click();
  const broken = proxy.fail('POST', new RegExp(`/favorites/${second.id}$`), 'status', { status: 500, times: 99 });
  await tab.login(user);
  await expectDatabase(user, [first, third]); await tab.expectDevice([second], 'Only the failed product stays on the device');
  await tab.openFavorites(); await tab.expectListed([first, second, third]); await tab.expectCounter(3);
  await tab.statusLine().filter({ hasText: tab.t('favorites.waiting', { count: 1 }) }).waitFor();
  broken.left = 0;
  await until(() => control('favorites/list', { userId: user.id }), list => list.length === 3, 'The transfer must continue by itself', 15000);
  await tab.expectDevice([]); await until(() => tab.statusLine().count(), count => count === 0, 'Nothing waits any more');
});

scenario('transfer-offline', 'FAV-02', 'A transfer cut off by the network continues when it returns', async ({ device, tab }) => {
  const user = await newCustomer();
  await tab.openCatalog(); for (const item of [first, second, third]) await tab.heart(item).click();
  proxy.fail('POST', new RegExp(`/favorites/${second.id}$`), 'drop');
  proxy.fail('GET', FAVORITES, 'delay', { delayMs: 0 }); // the list the transfer starts from arrives,
  proxy.fail('GET', FAVORITES, 'drop', { times: 2 }); // the one that would settle the lost request does not
  await tab.login(user);
  await until(() => writes(second).length, count => count > 0, 'The transfer must have started');
  proxy.offline = true;
  await tab.expectDevice([second, third], 'What was not confirmed stays');
  await tab.expectCounter(3);
  proxy.offline = false;
  await device.context.setOffline(true); await device.context.setOffline(false);
  await expectDatabase(user, [first, second, third]); await tab.expectDevice([]);
});

scenario('transfer-closed-tab', 'FAV-02', 'Closing the page in the middle loses and repeats nothing', async ({ device, tab }) => {
  const user = await newCustomer();
  await tab.openCatalog(); for (const item of [first, second, third]) await tab.heart(item).click();
  const held = proxy.fail('POST', new RegExp(`/favorites/${second.id}$`), 'hold');
  await tab.login(user);
  await expectDatabase(user, [first, second], 'The second answer is on its way');
  await tab.expectDevice([second, third]);
  await tab.page.close(); held.release();
  const next = await device.newTab();
  await next.openFavorites(); await next.expectListed([first, second, third]);
  await expectDatabase(user, [first, second, third]); await next.expectDevice([]);
});

scenario('transfer-two-accounts', 'FAV-02', 'What waits for one account is never seen by, or given to, another', async ({ tab }) => {
  const [anna, bohdan] = [await newCustomer(), await newCustomer(fourth)];
  const broken = proxy.fail('POST', FAVORITE, 'status', { status: 503, times: 99 });
  await tab.openCatalog(); await tab.heart(first).click();
  await tab.login(anna); await until(() => writes(first).length, count => count > 0, 'The transfer must have been tried');
  await tab.goto('/profile/'); await tab.signOutButton(tab.main).click(); await tab.expectSignedIn(false);
  await tab.expectCounter(0);
  broken.left = 0;
  await tab.login(bohdan); await tab.openFavorites(); await tab.expectListed([fourth]); await tab.expectCounter(1);
  assert.equal(await tab.recoveryCard().count(), 0, 'Anna’s product is not offered to Bohdan');
  await expectDatabase(bohdan, [fourth]); await expectDatabase(anna, []);
  await tab.expectDevice([first]);
  await tab.goto('/profile/'); await tab.signOutButton(tab.main).click(); await tab.expectSignedIn(false);
  await tab.login(anna); await expectDatabase(anna, [first]); await expectDatabase(bohdan, [fourth]); await tab.expectDevice([]);
});

// ── FAV-03: failures are told as they are ────────────────────────────────────

scenario('errors-refused', 'FAV-03', 'A refused change is undone alone and explained', async ({ tab }) => {
  const user = await newCustomer(fourth);
  await tab.login(user); await tab.openCatalog(); await tab.expectHeart(fourth, true);
  proxy.fail('POST', new RegExp(`/favorites/${first.id}$`), 'status', { status: 500 });
  proxy.fail('POST', new RegExp(`/favorites/${second.id}$`), 'status', { status: 400, body: { error: 'BAD_REQUEST' } });
  proxy.fail('DELETE', new RegExp(`/favorites/${fourth.id}$`), 'status', { status: 500 });
  for (const item of [first, second, third, fourth]) await tab.heart(item).click();
  await tab.expectNotice('favorites.notAdded', { title: first.title });
  await tab.expectNotice('favorites.notAdded', { title: second.title });
  await tab.expectNotice('favorites.notRemoved', { title: fourth.title });
  for (const [item, wished] of [[first, false], [second, false], [third, true], [fourth, true]]) await tab.expectHeart(item, wished);
  await tab.expectCounter(2); await expectDatabase(user, [third, fourth]); await tab.expectDevice([], 'A refused favourite must not hide on the device');
  await tab.heart(first).click(); await tab.expectHeart(first, true); await expectDatabase(user, [first, third, fourth]);
});

scenario('errors-lost-answer', 'FAV-03', 'After a lost answer the page shows what the API has', async ({ tab }) => {
  const user = await newCustomer(second);
  await tab.login(user); await tab.openCatalog();
  proxy.fail('POST', FAVORITE, 'lose'); await tab.heart(first).click();
  await expectDatabase(user, [first, second]);
  proxy.fail('DELETE', FAVORITE, 'lose'); await tab.heart(second).click();
  await expectDatabase(user, [first]);
  await tab.page.waitForLoadState('networkidle');
  await tab.expectHeart(first, true); await tab.expectHeart(second, false); await tab.expectCounter(1); await tab.expectNoNotices();
  // This one never reached the API.
  proxy.fail('POST', FAVORITE, 'drop'); await tab.heart(third).click();
  await tab.expectNotice('favorites.notAdded', { title: third.title }); await tab.expectHeart(third, false); await expectDatabase(user, [first]);
});

scenario('errors-timeout', 'FAV-03', 'A request without an answer is given up and checked', async ({ tab }) => {
  const user = await newCustomer();
  await tab.login(user); await tab.openProduct(first);
  const held = proxy.fail('POST', FAVORITE, 'hold');
  await tab.productHeart().click(); await tab.expectProductHeart(true);
  const checks = proxy.requests('GET', FAVORITES).length;
  await until(() => proxy.requests('GET', FAVORITES).length, count => count > checks, 'The list must be read again after the timeout', 14000);
  await tab.expectProductHeart(true); await tab.expectNoNotices(); await expectDatabase(user, [first]);
  held.release();
});

scenario('errors-connection', 'FAV-03', 'An unconfirmed change is called unconfirmed and settled after reconnecting', async ({ device, tab }) => {
  const user = await newCustomer(second);
  await tab.login(user); await tab.openCatalog(); await tab.expectHeart(second, true);
  proxy.fail('POST', FAVORITE, 'lose'); proxy.fail('GET', FAVORITES, 'drop', { times: 9 });
  await tab.heart(first).click();
  await tab.expectNotice('favorites.unconfirmed', { title: first.title });
  await tab.expectHeart(first, false); await tab.expectHeart(second, true); await tab.expectSignedIn(true);
  for (const rule of proxy.rules) rule.left = 0;
  await device.context.setOffline(true); await device.context.setOffline(false);
  await tab.expectHeart(first, true); await tab.expectCounter(2); await expectDatabase(user, [first, second]);
});

scenario('errors-session-ended', 'FAV-03, AUTH-01', 'A session ended elsewhere is announced; nothing is saved for a guest instead', async ({ tab }) => {
  const user = await newCustomer(second);
  await tab.login(user); await tab.openCatalog(); await tab.expectCounter(1);
  await control('users/revoke', { userId: user.id });
  await tab.heart(first).click();
  await tab.expectNotice('favorites.sessionEnded'); await tab.expectHeart(first, false); await tab.expectSignedIn(false);
  await tab.expectDevice([]); await expectDatabase(user, [second]);
  await tab.notices().getByRole('link', { name: tab.t('auth.signIn') }).click();
  await tab.page.waitForURL('**/login/**'); await tab.submitLogin(user);
  assert.equal(tab.path(), '/catalog/?q=STAND-0', 'The customer returns to the page they were on');
  await tab.expectHeart(second, true);
  await control('users/revoke', { userId: user.id });
  await tab.openFavorites(); await tab.statusLine().filter({ hasText: tab.t('favorites.signInToSee') }).waitFor(); await tab.expectListed([]);
}, { refusals: [401] });

scenario('errors-clear-partly', 'FAV-03', 'Clearing the list reports exactly what was removed', async ({ tab }) => {
  const user = await newCustomer(first, second, third, fourth);
  await tab.login(user); await tab.openFavorites(); await tab.expectListed([first, second, third, fourth]);
  proxy.fail('DELETE', new RegExp(`/favorites/${second.id}$`), 'status', { status: 500 });
  await tab.button('shop.clearAll').click();
  await tab.expectNotice('favorites.partlyCleared', { removed: 3, total: 4 }); await tab.expectNoticesAboveSummary();
  await tab.expectListed([second]); await tab.expectCounter(1); await expectDatabase(user, [second]);
  await tab.button('shop.clearAll').click();
  await tab.expectNotice('shop.yourFavoritesHaveBeenCleared'); await tab.expectEmptyList(); await expectDatabase(user, []);
});

scenario('errors-late-list', 'FAV-03', 'A list requested before a change never undoes it', async ({ tab }) => {
  const user = await newCustomer(second);
  await tab.login(user); await tab.page.waitForLoadState('networkidle');
  const held = proxy.fail('GET', FAVORITES, 'hold');
  await tab.openCatalog(); await until(() => held.hits, hits => hits === 1, 'The list must be on its way');
  await tab.heart(first).click(); await expectDatabase(user, [first, second]);
  held.release();
  await tab.expectHeart(second, true); await tab.expectHeart(first, true); await tab.expectCounter(2);
});

scenario('errors-account-api-down', 'FAV-03, FAV-04', 'Account: without the API the account stays an account', async ({ device, tab }) => {
  const user = await newCustomer(first, second);
  await tab.login(user); await tab.openFavorites(); await tab.expectListed([first, second]);
  proxy.offline = true;
  await tab.reload();
  await tab.page.getByRole('heading', { name: tab.t('favorites.offlineTitle') }).waitFor({ timeout: 20000 });
  await tab.expectSignedIn(true); await tab.expectListed([]);
  assert.equal(await tab.page.getByRole('heading', { name: tab.t('shop.nothingSaved') }).count(), 0, 'An unknown list is not an empty one');
  await tab.goto('/profile/'); await tab.page.getByText(tab.t('account.weCouldnTCheckYourSignIn')).waitFor({ timeout: 20000 });
  assert.equal(tab.path(), '/profile/', 'A network failure is no reason to ask for a password');
  proxy.offline = false;
  await tab.button('shop.checkAgain').click(); await tab.main.getByText(user.email).first().waitFor();
  await tab.openFavorites(); await tab.expectListed([first, second]);
  // An error of the server itself is told apart from a lost connection.
  for (const pattern of [ME, FAVORITES]) proxy.fail('GET', pattern, 'status', { status: 500, times: 99 });
  await tab.reload(); await tab.page.getByRole('heading', { name: tab.t('favorites.failedTitle') }).waitFor({ timeout: 20000 });
  for (const rule of proxy.rules) rule.left = 0;
  await device.context.setOffline(true); await device.context.setOffline(false);
  await tab.expectListed([first, second]);
});

// ── FAV-04 ───────────────────────────────────────────────────────────────────

for (const [id, label, options] of [['favorites-guest-api-down', 'desktop', {}], ['favorites-guest-api-down-en', 'phone, English', { locale: 'en', viewport: MOBILE }]]) {
  scenario(id, 'FAV-04', `Guest: the saved list appears within a second while the API is down (${label})`, async ({ open }) => {
    const { tab } = await open(options);
    await tab.openCatalog();
    for (const item of [first, second, third]) await tab.heart(item).click();
    await tab.expectCounter(3);
    proxy.offline = true;
    await tab.goto('/favorites/');
    const start = Date.now();
    await until(() => tab.items().count(), count => count === 3, 'The saved products must appear', 60000);
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 1000, `The list took ${elapsed} ms`);
    await tab.statusLine().filter({ hasText: tab.t('favorites.savedWhileOffline') }).waitFor({ timeout: 20000 });
    await tab.removeListed(third); await tab.expectCounter(2);
    proxy.offline = false;
    await tab.button('shop.checkAgain').click();
    await until(() => tab.statusLine().count(), count => count === 0, 'The connection is back');
    return { elapsedMs: elapsed };
  });
}

// ── AUTH-01 ──────────────────────────────────────────────────────────────────

scenario('sign-out-profile', 'AUTH-01', 'Signing out ends the session and leaves nothing personal behind', async ({ device, tab }) => {
  const user = await newCustomer(first);
  await tab.login(user); await tab.openFavorites(); await tab.expectListed([first]);
  await tab.fillCart(second); await tab.openCheckout();
  await tab.goto('/profile/'); await tab.main.getByText(user.email).first().waitFor();
  await tab.page.getByText(tab.t('auth.signOutExplained')).waitFor();
  const before = await control('users/session-version', { userId: user.id });
  await tab.signOutButton(tab.main).click();
  await tab.waitForPath('/'); await tab.expectNotice('auth.signedOutEverywhere'); await tab.expectSignedIn(false); await tab.expectCounter(0);
  assert.equal(await control('users/session-version', { userId: user.id }), before + 1, 'The API must revoke the session');
  assert.ok(!(await device.cookies()).includes('__Host-access_token'), 'The browser must forget the session');
  const stored = await tab.page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
  for (const secret of [user.email, user.lastName, 'Тестовий Покупець', '+380501112233']) assert.ok(!stored.includes(secret), `The browser still holds "${secret}"`);
  assert.equal((await tab.storage(CART_KEY)).length, 1, 'The cart belongs to the device');
  const [call] = proxy.requests('POST', LOGOUT);
  assert.deepEqual([call.status, call.contentType], [200, null]);
  await tab.openFavorites(); await tab.expectEmptyList(); await expectDatabase(user, [first], 'The account keeps its favourites');
  await tab.goto('/profile/'); await tab.page.waitForURL('**/login/**');
  assert.equal(await tab.page.getByText(user.email).count(), 0);
  await tab.submitLogin(user); await tab.waitForPath('/profile/'); await tab.expectCounter(1);
});

scenario('sign-out-menus', 'AUTH-01', 'The menus on a computer and a phone offer to sign out only to a customer', async ({ open }) => {
  for (const options of [{}, { viewport: MOBILE }, { viewport: MOBILE, locale: 'en' }]) {
    newAddress();
    const { tab } = await open(options);
    await tab.goto('/contacts/');
    assert.equal(await (await tab.openSignOutMenu()).count(), 0, 'A guest has nothing to sign out of');
    const user = await newCustomer();
    await tab.login(user); await tab.goto('/contacts/'); await tab.expectSignedIn(true);
    const button = await tab.openSignOutMenu();
    await button.click({ trial: true }); // the phone menu slides in
    const box = await button.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= tab.page.viewportSize().width, 'The button must fit the screen');
    await button.click(); await tab.waitForPath('/'); await tab.expectNotice('auth.signedOutEverywhere'); await tab.expectSignedIn(false);
  }
});

scenario('sign-out-all-devices', 'AUTH-01', 'Signing out on one device ends the sessions on the others, as promised', async ({ tab, open }) => {
  const user = await newCustomer(first);
  await tab.login(user); await tab.goto('/profile/'); await tab.main.getByText(user.email).first().waitFor();
  const phone = (await open({ viewport: MOBILE })).tab;
  await phone.login(user); await phone.goto('/profile/'); await phone.main.getByText(user.email).first().waitFor();
  await tab.signOutButton(tab.main).click(); await tab.expectNotice('auth.signedOutEverywhere');
  await phone.goto('/profile/orders/'); await phone.page.waitForURL('**/login/**');
  assert.equal(await phone.page.getByText(user.email).count(), 0);
  await phone.expectSignedIn(false);
  await phone.submitLogin(user); await phone.waitForPath('/profile/orders/');
}, { refusals: [401] });

scenario('sign-out-failure', 'AUTH-01', 'A failed sign-out says so and keeps the account', async ({ tab }) => {
  const user = await newCustomer();
  await tab.login(user); await tab.goto('/profile/');
  const button = tab.signOutButton(tab.main);
  proxy.fail('POST', LOGOUT, 'status', { status: 500 });
  await button.click(); await tab.expectNotice('auth.signOutFailed'); await tab.main.getByText(user.email).first().waitFor();
  proxy.offline = true;
  await button.click(); await tab.expectNotice('auth.signOutUnconfirmed'); assert.equal(tab.path(), '/profile/'); await tab.expectSignedIn(true);
  proxy.offline = false;
  // The API ended the session, only its answer was lost.
  proxy.fail('POST', LOGOUT, 'lose');
  await button.click(); await tab.waitForPath('/'); await tab.expectNotice('auth.signedOutEverywhere'); await tab.expectSignedIn(false);
});

scenario('sign-out-other-tab', 'AUTH-01', 'An open profile in another tab closes at once', async ({ device, tab }) => {
  const user = await newCustomer(first);
  await tab.login(user);
  const other = await device.newTab();
  await other.goto('/profile/'); await other.main.getByText(user.email).first().waitFor();
  await tab.goto('/contacts/'); await (await tab.openSignOutMenu()).click(); await tab.expectSignedIn(false);
  await other.main.getByText(other.t('auth.signedOutEverywhere')).waitFor();
  assert.equal(await other.page.getByText(user.email).count(), 0, 'Personal data must disappear');
  await other.expectSignedIn(false); await other.expectCounter(0);
  await other.main.getByRole('link', { name: other.t('account.signIn') }).click(); await other.page.waitForURL('**/login/**');
  assert.equal(new URL(other.page.url()).searchParams.get('returnTo'), '/profile/');
});

scenario('sign-out-back-button', 'AUTH-01', 'The back button does not bring the profile back', async ({ tab }) => {
  const user = await newCustomer();
  await tab.login(user); await tab.goto('/profile/'); await tab.main.getByText(user.email).first().waitFor();
  await tab.signOutButton(tab.main).click(); await tab.waitForPath('/');
  await tab.page.goBack();
  await until(() => tab.main.innerText(), text => text.includes(tab.t('auth.signedOutEverywhere')), 'The page must say that nobody is signed in');
  assert.equal(await tab.page.getByText(user.email).count(), 0);
  await tab.goto('/contacts/'); await tab.page.goBack(); await tab.page.waitForLoadState('networkidle');
  assert.equal(await tab.page.getByText(user.email).count(), 0);
});

scenario('accounts-switch', 'AUTH-01, FAV-01', 'The next account sees only its own data, even when late answers arrive', async ({ tab }) => {
  const [anna, bohdan] = [await newCustomer(first), await newCustomer(second)];
  await tab.login(anna); await tab.openCatalog(); await tab.expectHeart(first, true);
  const lateAdd = proxy.fail('POST', new RegExp(`/favorites/${third.id}$`), 'hold');
  await tab.heart(third).click(); await expectDatabase(anna, [first, third]);
  await (await tab.openSignOutMenu()).click(); await tab.waitForPath('/');
  await tab.page.locator(`a[href="${new URL(tab.url('/login/')).pathname}"]`).first().click(); await tab.page.waitForURL('**/login/**');
  await tab.submitLogin(bohdan); lateAdd.release();
  await tab.openFavorites(); await tab.expectListed([second]); await tab.expectCounter(1);
  await tab.goto('/profile/'); await tab.main.getByText(bohdan.email).first().waitFor();
  assert.equal(await tab.page.getByText(anna.email).count(), 0);
  await expectDatabase(bohdan, [second]); await expectDatabase(anna, [first, third]); await tab.expectDevice([]);
});

scenario('session-ended-profile', 'AUTH-01', 'A session ended elsewhere leads to the sign-in form and back', async ({ tab }) => {
  const user = await newCustomer();
  await tab.login(user); await tab.goto('/profile/'); await tab.main.getByText(user.email).first().waitFor();
  await control('users/revoke', { userId: user.id });
  await tab.goto('/profile/settings/'); await tab.page.waitForURL('**/login/**');
  assert.equal(await tab.page.getByText(user.email).count(), 0);
  await tab.submitLogin(user); await tab.waitForPath('/profile/settings/');
}, { refusals: [401] });

// ── AUTH-NAV: the way back through the sign-in form ──────────────────────────

const MY_ORDERS = /^\/api\/orders\/my(\/|$)/;
const PROFILE = /^\/api\/account\/profile$/;
const SETTINGS = '/profile/settings/';

/** A customer, the device they used and the orders they have placed on it through the shop. */
const customerWithOrders = async (open, ...items) => {
  const user = await newCustomer();
  const { tab } = await open();
  await tab.login(user);
  const orders = [];
  for (const item of items) {
    await tab.fillCart(item);
    const email = await tab.openCheckout();
    await tab.submit().click(); await tab.expectPlaced();
    orders.push(...await ordersOf(email));
  }
  assert.deepEqual(orders.map(order => order.userId), items.map(() => user.id), 'The orders must belong to the customer');
  newAddress();
  return { user, orders, tab };
};
/** This order and no other: the number and the product are unique in the stand. */
const expectOrder = async (tab, order, item) => {
  await tab.main.getByRole('heading', { name: order.orderNumber, level: 1, exact: true }).waitFor();
  await tab.main.getByRole('link', { name: item.title, exact: true }).waitFor();
};
const expectAccountPage = (tab, user) => tab.main.getByText(user.email).first().waitFor();
/** Long enough for an answer that has just been let go to do its harm. */
const aMoment = () => new Promise(resolve => setTimeout(resolve, 500));

for (const locale of ['uk', 'en']) {
  scenario(`auth-nav-order-link-${locale}`, 'AUTH-NAV-01', `A guest follows a link to an order, signs in and sees that very order (${locale})`, async ({ open }) => {
    const { user, orders: [order, later] } = await customerWithOrders(open, product(13), product(14));
    const { tab } = await open({ locale });
    // Every part of the address has to come back as it was written: neither decoded nor encoded once more.
    const address = `/profile/orders/details/?id=${order.id}&from=e-mail%20%2B%20sms&tag=a%2Fb&tag=100%25#items`;
    proxy.calls.length = 0;
    await tab.goto(address); await tab.expectSignInForm(address);
    assert.deepEqual(proxy.calls.filter(call => MY_ORDERS.test(call.path)), [], 'A guest has no orders to ask for');
    await tab.submitLogin(user);
    await expectOrder(tab, order, product(13)); await tab.expectAddress(address);
    assert.ok(!(await tab.main.innerText()).includes(later.orderNumber), 'The other order must not be mixed up with it');
    await tab.reload(); await expectOrder(tab, order, product(13)); await tab.expectAddress(address);
  });
}

scenario('auth-nav-order-link-stranger', 'AUTH-NAV-01', 'The same link tells another customer nothing about the order', async ({ open }) => {
  const { user, orders: [order] } = await customerWithOrders(open, product(13));
  const { tab } = await open();
  const address = `/profile/orders/details/?id=${order.id}`;
  await tab.goto(address); await tab.expectSignInForm(address);
  proxy.calls.length = 0;
  await tab.submitLogin(await newCustomer());
  await tab.main.getByRole('heading', { name: tab.t('account.orderNotFound') }).waitFor(); await tab.expectAddress(address);
  assert.deepEqual(proxy.requests('GET', MY_ORDERS).map(call => `${call.path.split('/').at(-1)} ${call.status}`), [`${order.id} 404`]);
  const shown = await tab.page.locator('body').innerText();
  for (const secret of [order.orderNumber, product(13).title, 'Тестовий Покупець', user.lastName]) assert.ok(!shown.includes(secret), `A stranger sees "${secret}"`);
}, { refusals: [404] });

scenario('auth-nav-order-signed-out', 'AUTH-NAV-01', 'An order closed by a sign-out in another tab can be opened again from the message', async ({ open }) => {
  const { user, orders: [order], tab } = await customerWithOrders(open, product(13));
  const address = `/profile/orders/details/?id=${order.id}#items`;
  const other = await tab.device.newTab();
  await other.goto(address); await expectOrder(other, order, product(13));
  await tab.goto('/contacts/'); await (await tab.openSignOutMenu()).click(); await tab.expectSignedIn(false);
  await other.main.getByText(other.t('auth.signedOutEverywhere')).waitFor();
  assert.ok(!(await other.page.locator('body').innerText()).includes(order.orderNumber), 'The order must disappear at once');
  await other.main.getByRole('link', { name: other.t('account.signIn') }).click();
  await other.expectSignInForm(address); await other.submitLogin(user);
  await expectOrder(other, order, product(13)); await other.expectAddress(address);
});

// The settings page and the guard around it ask the API separately, the page first. The answers may
// come in any order, and one given while the session was alive may come after one that denies it.
const answeredBeforeTheEnd = rule => until(() => proxy.requests('GET', ME).filter(call => call.rule === rule.action).map(call => call.status), same([200]), 'The API must have answered while the session was alive');
for (const [id, title, open] of [
  ['page-first', 'the page is refused while the guard is still waiting', async (tab, end) => {
    await end();
    proxy.fail('GET', ME, 'delay', { delayMs: 0 });
    const late = proxy.fail('GET', ME, 'hold');
    await tab.follow(SETTINGS);
    return late;
  }],
  ['guard-first', 'the guard is refused while the page is still waiting', async (tab, end) => {
    await end();
    const late = proxy.fail('GET', ME, 'hold');
    await tab.follow(SETTINGS);
    return late;
  }],
  ['stale-guard', 'the guard’s answer is older than the end of the session', async (tab, end) => {
    const page = proxy.fail('GET', ME, 'stall');
    const late = proxy.fail('GET', ME, 'hold');
    await tab.follow(SETTINGS);
    await answeredBeforeTheEnd(late); await end();
    page.release();
    return late;
  }],
]) {
  scenario(`auth-nav-settings-${id}`, 'AUTH-NAV-02', `The session ends before the settings load, and ${title}`, async ({ tab }) => {
    const user = await newCustomer();
    await tab.login(user); await expectAccountPage(tab, user);
    const expectOneRedirect = tab.watchSignInForms();
    const late = await open(tab, () => control('users/revoke', { userId: user.id }));
    await tab.expectSignInForm(SETTINGS); await tab.expectNothingOf(user);
    late.release(); await aMoment();
    await tab.expectSignInForm(SETTINGS); await tab.expectSignedIn(false); await tab.expectNothingOf(user); expectOneRedirect();
    await tab.submitLogin(user); await tab.waitForPath(SETTINGS); await expectAccountPage(tab, user);
  }, { refusals: [401] });
}

/** The settings with one change typed in but not saved yet. */
const openEditedSettings = async (tab, address = SETTINGS) => {
  const user = await newCustomer();
  await tab.login(user); await tab.goto(address); await expectAccountPage(tab, user);
  const phone = () => tab.page.getByPlaceholder('+380 XX XXX XX XX');
  await phone().fill('+380501112233');
  const expectOneRedirect = tab.watchSignInForms();
  return { user, phone, expectOneRedirect, end: () => control('users/revoke', { userId: user.id }), save: () => tab.button('account.saveChanges').click() };
};

for (const locale of ['uk', 'en']) {
  scenario(`auth-nav-settings-save-${locale}`, 'AUTH-NAV-02', `The session ends before the settings are saved: the sign-in form leads back to them (${locale})`, async ({ open }) => {
    const { tab } = await open({ locale });
    const address = `${SETTINGS}?from=menu#phone`;
    const { user, phone, expectOneRedirect, end, save } = await openEditedSettings(tab, address);
    await end(); await save();
    await tab.expectSignInForm(address); await tab.expectNothingOf(user); await tab.expectSignedIn(false); expectOneRedirect();
    await tab.submitLogin(user); await tab.expectAddress(address); await expectAccountPage(tab, user);
    assert.equal(await phone().inputValue(), '', 'What the API refused must not look saved');
    await phone().fill('+380501112233'); await save();
    await tab.page.getByText(tab.t('account.yourChangesHaveBeenSaved'), { exact: true }).waitFor();
    assert.deepEqual(proxy.requests('PATCH', PROFILE).map(call => call.status), [401, 200]);
  }, { refusals: [401] });
}

scenario('auth-nav-settings-save-slow', 'AUTH-NAV-02', 'After a refusal nothing personal is shown while the API is asked who is signed in', async ({ tab }) => {
  const { user, end, save } = await openEditedSettings(tab);
  await end();
  const check = proxy.fail('GET', ME, 'hold');
  await save();
  await until(() => check.hits, hits => hits === 1, 'The API must be asked who is signed in');
  await tab.expectNothingOf(user); await tab.expectAddress(SETTINGS);
  check.release();
  await tab.expectSignInForm(SETTINGS); await tab.submitLogin(user); await tab.waitForPath(SETTINGS); await expectAccountPage(tab, user);
}, { refusals: [401] });

scenario('auth-nav-settings-save-stale', 'AUTH-NAV-02', 'An answer from before the end of the session cannot overrule the refusal', async ({ device, tab }) => {
  const { user, expectOneRedirect, end, save } = await openEditedSettings(tab);
  const late = proxy.fail('GET', ME, 'hold');
  await device.context.setOffline(true); await device.context.setOffline(false); // makes the shop ask
  await answeredBeforeTheEnd(late); await end(); await save();
  await tab.expectSignInForm(SETTINGS);
  late.release(); await aMoment();
  await tab.expectSignInForm(SETTINGS); await tab.expectSignedIn(false); await tab.expectNothingOf(user); expectOneRedirect();
  await tab.submitLogin(user); await tab.waitForPath(SETTINGS); await expectAccountPage(tab, user);
}, { refusals: [401] });

scenario('auth-nav-settings-save-offline', 'AUTH-NAV-02', 'Refused and then cut off: the account stays closed until the API can be asked', async ({ tab }) => {
  const { user, end, save } = await openEditedSettings(tab);
  await end();
  proxy.fail('GET', ME, 'drop', { times: 99 });
  await save();
  await tab.main.getByText(tab.t('account.weCouldnTCheckYourSignIn')).waitFor({ timeout: 20000 });
  await tab.expectNothingOf(user); await tab.expectAddress(SETTINGS);
  for (const rule of proxy.rules) rule.left = 0;
  await tab.button('shop.checkAgain').click();
  await tab.expectSignInForm(SETTINGS); await tab.submitLogin(user); await tab.waitForPath(SETTINGS); await expectAccountPage(tab, user);
}, { refusals: [401] });

scenario('auth-nav-settings-save-refused', 'AUTH-NAV-02', 'A refusal that is not about the session: the customer stays, and so does what they typed', async ({ tab }) => {
  const { phone, save } = await openEditedSettings(tab);
  proxy.fail('PATCH', PROFILE, 'status', { status: 403, body: { error: 'FORBIDDEN' } });
  const before = proxy.requests('GET', ME).length;
  await save();
  await tab.page.getByText(tab.t('errors.generic'), { exact: true }).waitFor();
  assert.deepEqual(proxy.requests('GET', ME).slice(before).map(call => call.status), [200], 'The API must have been asked who is signed in');
  await tab.expectAddress(SETTINGS); await tab.expectSignedIn(true);
  assert.equal(await phone().inputValue(), '+380501112233');
  await save(); await tab.page.getByText(tab.t('account.yourChangesHaveBeenSaved'), { exact: true }).waitFor();
});

scenario('auth-nav-account-pages', 'AUTH-NAV-02', 'No account page has a way out of its own: each leads to the form that leads back to it', async ({ open }) => {
  const { user, orders: [order], tab } = await customerWithOrders(open, product(13));
  for (const [from, to] of [[SETTINGS, '/profile/'], ['/profile/', '/profile/orders/'], ['/profile/orders/', `/profile/orders/details/?id=${order.id}`]]) {
    newAddress();
    await tab.goto(from); await tab.main.locator(`a[href^="${to.split('?')[0].replace(/\/$/, '')}"]`).first().waitFor();
    await control('users/revoke', { userId: user.id });
    // The page is answered, the guard is not. The profile asks the same question as the guard, and asks it first.
    if (to === '/profile/') proxy.fail('GET', ME, 'delay', { delayMs: 0 });
    const guard = proxy.fail('GET', ME, 'hold');
    await tab.follow(to);
    await tab.expectSignInForm(to); await tab.expectNothingOf(user);
    guard.release();
    await tab.submitLogin(user); await tab.expectAddress(to);
    await (to.includes('?id=') ? expectOrder(tab, order, product(13)) : tab.main.getByText(to === '/profile/' ? user.email : order.orderNumber).first().waitFor());
  }
}, { refusals: [401] });

scenario('auth-nav-sign-out', 'AUTH-NAV-02, AUTH-01', 'Signing out is never mistaken for an expired session', async ({ tab }) => {
  const user = await newCustomer();
  await tab.login(user); await expectAccountPage(tab, user);
  const answer = proxy.fail('POST', LOGOUT, 'hold');
  await tab.signOutButton(tab.main).click();
  await until(() => proxy.requests('POST', LOGOUT).map(call => call.status), same([200]), 'The API must have ended the session');
  await tab.follow(SETTINGS); // refused, while the answer to the sign-out is still on its way
  await tab.main.getByText(tab.t('auth.signedOutEverywhere')).waitFor();
  await tab.expectAddress(SETTINGS); await tab.expectNothingOf(user);
  answer.release();
  await tab.waitForPath('/'); await tab.expectNotice('auth.signedOutEverywhere'); await tab.expectSignedIn(false);
}, { refusals: [401] });

for (const [locale, browserLocale] of [['en', 'uk'], ['uk', 'en']]) {
  scenario(`auth-nav-google-cancelled-${locale}`, 'AUTH-NAV-03', `Cancelling Google sign-in keeps the language of the site, whatever the browser speaks (${locale})`, async ({ open }) => {
    const user = await newCustomer();
    const { tab } = await open({ locale, browserLocale });
    const back = new URL(tab.url(SETTINGS)).pathname;
    await tab.goto(SETTINGS); await tab.expectSignInForm(SETTINGS);
    await tab.openGoogle(); await tab.answerGoogle('deny');
    await tab.expectSignInForm(back); await tab.expectSignInProblem('auth.signInWasCancelled');
    await tab.submitLogin(user); await tab.expectAddress(SETTINGS); await expectAccountPage(tab, user);
    assert.equal(await tab.page.locator('html').getAttribute('lang'), locale);
    await tab.follow('/profile/'); await tab.waitForPath('/profile/'); await expectAccountPage(tab, user);
  });
}

scenario('auth-nav-google-order', 'AUTH-NAV-01, AUTH-NAV-03', 'A link to an order survives a cancelled Google sign-in as well', async ({ open }) => {
  const { user, orders: [order] } = await customerWithOrders(open, product(13));
  const { tab } = await open({ locale: 'en', browserLocale: 'uk' });
  const address = `/profile/orders/details/?id=${order.id}&tag=a%2Fb%20c#items`;
  await tab.goto(address); await tab.expectSignInForm(address);
  await tab.openGoogle(); await tab.answerGoogle('deny');
  await tab.expectSignInForm(`/en${address}`); await tab.expectSignInProblem('auth.signInWasCancelled');
  await tab.submitLogin(user); await expectOrder(tab, order, product(13)); await tab.expectAddress(address);
});

scenario('auth-nav-google-again', 'AUTH-NAV-03', 'After a cancelled or refused Google sign-in the next attempt ends on the page the customer wanted', async ({ open }) => {
  const key = randomUUID().slice(0, 8);
  const google = { sub: `stand-${key}`, email: `google-${key}@stand.test`, email_verified: true, given_name: 'Google', family_name: key };
  const { tab } = await open({ locale: 'en', browserLocale: 'uk' });
  await tab.goto('/register/'); await tab.openGoogle(); await tab.answerGoogle('deny');
  await tab.expectSignInForm('/en/profile'); await tab.expectSignInProblem('auth.signInWasCancelled');
  await tab.goto(SETTINGS); await tab.expectSignInForm(SETTINGS);
  await tab.openGoogle(); await tab.answerGoogle('deny'); await tab.expectSignInForm(`/en${SETTINGS}`);
  await control('google/profile', google);
  await tab.openGoogle(); await tab.answerGoogle('allow');
  await tab.waitForPath(SETTINGS); await expectAccountPage(tab, google); await tab.expectSignedIn(true);
  // An address that already has a password is never linked silently. This refusal keeps the language too.
  const user = await newCustomer();
  const { tab: other } = await open({ locale: 'en', browserLocale: 'uk' });
  await control('google/profile', { ...google, sub: `other-${key}`, email: user.email });
  await other.goto(SETTINGS); await other.expectSignInForm(SETTINGS);
  await other.openGoogle(); await other.answerGoogle('allow');
  await other.expectSignInForm(`/en${SETTINGS}`); await other.expectSignInProblem('auth.accountLinkRequiresSignIn'); await other.expectSignedIn(false);
  await other.submitLogin(user); await other.expectAddress(SETTINGS); await expectAccountPage(other, user);
});

scenario('auth-nav-google-late', 'AUTH-NAV-03', 'A quarter of an hour on Google’s page costs the attempt, not the language or the way back', async ({ open }) => {
  const device = await open({ locale: 'en', browserLocale: 'uk' });
  const { tab } = device;
  await tab.goto(SETTINGS); await tab.expectSignInForm(SETTINGS);
  for (const [answer, problem] of [['deny', 'auth.signInWasCancelled'], ['allow', 'auth.yourSignInSessionExpiredOrWas']]) {
    await tab.openGoogle(); await device.passTime(15);
    assert.ok(!(await device.cookies()).includes('oauth_state'), 'The attempt itself must have expired');
    await tab.answerGoogle(answer);
    await tab.expectSignInForm(`/en${SETTINGS}`); await tab.expectSignInProblem(problem); await tab.expectSignedIn(false);
  }
  assert.ok(!(await device.cookies()).includes('__Host-access_token'), 'A late consent signs nobody in');
});

scenario('auth-nav-return-address', 'AUTH-NAV-01, AUTH-NAV-03', 'Without a usable way back the customer stays in the shop, in their language and signed in', async ({ open }) => {
  const user = await newCustomer();
  for (const returnTo of [null, 'https://evil.example/', '//evil.example/', '/\\evil.example/', '/de/profile/', '/profile/%E0%A4%A']) {
    newAddress();
    const { tab } = await open({ locale: 'en', browserLocale: 'uk' });
    await tab.goto(returnTo === null ? '/login/' : `/login/?returnTo=${encodeURIComponent(returnTo)}`);
    await tab.openGoogle(); await tab.answerGoogle('deny');
    await tab.expectSignInForm('/en/profile'); await tab.expectSignInProblem('auth.signInWasCancelled');
    await tab.goto(returnTo === null ? '/login/' : `/login/?returnTo=${encodeURIComponent(returnTo)}`);
    await tab.submitLogin(user); await tab.expectAddress('/profile/'); await expectAccountPage(tab, user);
  }
});

// ── CAT-01 ───────────────────────────────────────────────────────────────────

scenario('catalog-traversal', 'CAT-01', 'Walking every catalogue page shows each product once in every sort order', async ({ tab }) => {
  const result = {};
  for (const sort of ['newest', 'price_asc', 'price_desc', 'title_asc']) {
    newAddress();
    const seen = [];
    await tab.openCatalog(`?sort=${sort}`);
    for (let page = 1; seen.length < products.size; page += 1) {
      if (page > 1) await tab.page.getByRole('link', { name: tab.t('shop.nextPage') }).click();
      await tab.page.locator('nav [aria-current="page"]').filter({ hasText: new RegExp(`^${page}$`) }).waitFor();
      const expected = Math.min(24, products.size - seen.length);
      seen.push(...await until(() => tab.cardSlugs(), slugs => slugs.length === expected, `Page ${page} must show ${expected} products`));
    }
    result[sort] = { shown: seen.length, unique: new Set(seen).size };
  }
  for (const [sort, { shown, unique }] of Object.entries(result)) assert.deepEqual({ sort, shown, unique }, { sort, shown: products.size, unique: products.size }, JSON.stringify(result));
  return result;
});

// ── CHK-01 ───────────────────────────────────────────────────────────────────

const orderKeys = () => [...new Set(proxy.requests('POST', ORDERS).map(call => call.idempotencyKey))];
const POSSIBLE_ORDER = 'assistance.submit';

scenario('checkout-totals', 'CHK-01', 'The customer pays what the page says: delivery, free delivery and pickup', async ({ tab }) => {
  for (const [item, quantity, delivery, expected] of [[product(3), 1, 'shop.courierDelivery', 900 + 120], [product(5), 1, 'shop.ukrposhtaBranch', 2000], [product(4), 2, 'shop.pickup', 2800], [product(6), 1, 'shop.pickup', 900]]) {
    newAddress();
    await tab.fillCart(item, quantity);
    const email = await tab.openCheckout();
    await tab.delivery(delivery).check(); await tab.expectTotal(expected); await tab.expectPriced();
    await tab.submit().click(); await tab.expectPlaced();
    const [order, ...others] = await ordersOf(email);
    assert.equal(others.length, 0); assert.equal(order.grandTotal, expected);
    assert.equal(order.grandTotal, order.subtotal + order.deliveryPrice);
    assert.deepEqual([order.items[0].productId, order.items[0].qty], [item.id, quantity]);
    // The success page reads the order after it hydrates: wait for the number, do not read once.
    await until(() => tab.main.innerText(), text => text.includes(order.orderNumber), 'The customer must see the order number');
    assert.deepEqual(await tab.storage(CART_KEY) ?? [], []);
  }
});

scenario('checkout-price-changed', 'CHK-01', 'A price conflict shows both totals, asks again and never hints at a created order', async ({ tab }) => {
  const item = product(12);
  await tab.fillCart(item);
  const email = await tab.openCheckout();
  const before = await tab.total();
  await control('catalog/price', { productId: item.id, price: item.priceFrom + 250 });
  await tab.submit().click();
  const text = await tab.expectProblem(['errors.quoteChanged'], [POSSIBLE_ORDER]);
  const numbers = text.replace(/[^\d]+/g, ' ').replace(/(\d) (?=\d{3}\b)/g, '$1').split(' ').map(Number);
  assert.ok(numbers.includes(before) && numbers.includes(before + 250), `Both totals must be named: ${text}`);
  assert.deepEqual(await ordersOf(email), []);
  await tab.expectTotal(before + 250);
  assert.ok((await tab.submit().innerText()).replace(/\D/g, '').includes(String(before + 250)), 'The button names the sum being confirmed');
  await tab.submit().click(); await tab.expectPlaced();
  const orders = await ordersOf(email);
  assert.deepEqual(orders.map(order => order.grandTotal), [before + 250]); assert.equal(orderKeys().length, 1);
}, { refusals: [409] });

scenario('checkout-details-changed', 'CHK-01', 'A renamed product is not presented as a price change', async ({ tab }) => {
  const item = product(11);
  await tab.fillCart(item);
  const email = await tab.openCheckout();
  await control('catalog/rename', { productId: item.id, title: 'Оновлена назва фігурки' });
  await tab.submit().click();
  await tab.expectProblem([['checkout.detailsChanged', { total: await tab.page.locator('[class*="grandTotal"] strong').innerText() }]], [POSSIBLE_ORDER, 'errors.quoteChanged']);
  assert.deepEqual(await ordersOf(email), []);
  await tab.submit().click(); await tab.expectPlaced(); assert.equal((await ordersOf(email)).length, 1);
}, { refusals: [409] });

scenario('checkout-refused', 'CHK-01', 'A certain refusal is called a refusal', async ({ tab }) => {
  const item = product(10);
  await tab.fillCart(item);
  const email = await tab.openCheckout();
  proxy.fail('POST', ORDERS, 'status', { status: 429, body: { error: 'TOO_MANY_REQUESTS' } });
  await tab.submit().click(); await tab.expectProblem(['checkout.notPlaced', 'errors.rateLimit'], [POSSIBLE_ORDER]);
  await tab.comment().fill('Виправлено'); await until(() => tab.problem().count(), count => count === 0, 'An edit answers the refusal');
  await control('catalog/status', { productId: item.id, status: 'ARCHIVED' });
  await tab.submit().click(); await tab.expectProblem(['checkout.notPlaced', 'errors.unavailable'], [POSSIBLE_ORDER]);
  assert.deepEqual(await ordersOf(email), []); assert.equal((await tab.storage(CART_KEY)).length, 1);
  await control('catalog/status', { productId: item.id, status: 'ACTIVE' });
  await tab.submit().click(); await tab.expectPlaced();
  assert.equal((await ordersOf(email)).length, 1); assert.equal(orderKeys().length, 1, 'A refusal does not use the key up');
}, { refusals: [400] });

scenario('checkout-lost-answer', 'CHK-01', 'A lost answer and a plain retry lead to the one order that exists', async ({ tab }) => {
  await tab.fillCart(product(13));
  const email = await tab.openCheckout();
  proxy.fail('POST', ORDERS, 'lose');
  await tab.submit().click(); await tab.expectProblem([POSSIBLE_ORDER, 'errors.network'], ['checkout.notPlaced']);
  assert.equal((await ordersOf(email)).length, 1, 'The API stored the order, only its answer was lost');
  await tab.submit().click(); await tab.expectPlaced();
  const [order, ...others] = await ordersOf(email);
  assert.equal(others.length, 0); assert.equal(orderKeys().length, 1);
  await until(() => tab.main.innerText(), text => text.includes(order.orderNumber), 'The customer must see the order number');
});

scenario('checkout-lost-answer-edited', 'CHK-01', 'A lost answer, an edit and a retry still leave one order', async ({ tab }) => {
  const item = product(13);
  await tab.fillCart(item);
  const email = await tab.openCheckout();
  proxy.fail('POST', ORDERS, 'lose');
  await tab.submit().click(); await tab.expectProblem([POSSIBLE_ORDER]);
  await tab.comment().fill('Зателефонуйте перед відправленням');
  await tab.expectProblem([POSSIBLE_ORDER]);
  await tab.submit().click(); await tab.expectProblem(['checkout.alreadyPlaced'], [POSSIBLE_ORDER, 'checkout.notPlaced']);
  assert.equal(orderKeys().length, 1, 'An unknown result must never be retried with a new key');
  assert.equal((await ordersOf(email)).length, 1, 'The customer must not get a second order');
  assert.equal(await tab.submit().isDisabled(), true); assert.equal((await tab.storage(CART_KEY)).length, 1);
  // One more order remains possible, as a deliberate choice.
  await tab.button('checkout.placeAnother').click();
  await tab.submit().click(); await tab.expectPlaced();
  assert.equal((await ordersOf(email)).length, 2); assert.equal(orderKeys().length, 2);
}, { refusals: [409] });

scenario('checkout-unknown-reload', 'CHK-01', 'An unknown result survives a reload, an error of the server and other refusals', async ({ device, tab }) => {
  await tab.fillCart(product(13));
  const email = await tab.openCheckout();
  proxy.fail('POST', ORDERS, 'lose'); await tab.submit().click(); await tab.expectProblem([POSSIBLE_ORDER]);
  await tab.reload(); await tab.expectProblem([POSSIBLE_ORDER]); await tab.expectPriced();
  proxy.fail('POST', ORDERS, 'status', { status: 500 }); await tab.submit().click(); await tab.expectProblem([POSSIBLE_ORDER], ['checkout.notPlaced']);
  proxy.fail('POST', ORDERS, 'status', { status: 429 }); await tab.submit().click();
  await tab.expectProblem([POSSIBLE_ORDER, 'errors.rateLimit'], ['checkout.notPlaced']);
  const other = await device.newTab();
  await other.goto('/checkout/'); await other.expectProblem([POSSIBLE_ORDER]);
  await tab.submit().click(); await tab.expectPlaced();
  assert.equal((await ordersOf(email)).length, 1); assert.equal(orderKeys().length, 1);
});

scenario('checkout-server-error', 'CHK-01', 'After a server error the retry places the order once', async ({ tab }) => {
  await tab.fillCart(product(13));
  const email = await tab.openCheckout();
  proxy.fail('POST', ORDERS, 'status', { status: 500 });
  await tab.submit().click(); await tab.expectProblem([POSSIBLE_ORDER], ['checkout.notPlaced']);
  assert.deepEqual(await ordersOf(email), []);
  await tab.comment().fill('Інший коментар'); await tab.submit().click(); await tab.expectPlaced();
  assert.deepEqual((await ordersOf(email)).map(order => order.comment), ['Інший коментар']); assert.equal(orderKeys().length, 1);
});

scenario('checkout-double-click', 'CHK-01', 'A double click sends one order', async ({ tab }) => {
  await tab.fillCart(product(13));
  const email = await tab.openCheckout();
  proxy.fail('POST', ORDERS, 'delay', { delayMs: 300 });
  await tab.submit().evaluate(button => { button.click(); button.click(); button.form.requestSubmit(); });
  await tab.expectPlaced();
  assert.equal(proxy.requests('POST', ORDERS).length, 1); assert.equal((await ordersOf(email)).length, 1);
});

scenario('checkout-session-ended', 'CHK-01, AUTH-01', 'An ended session is named, and the order is never silently a guest’s', async ({ tab }) => {
  const user = await newCustomer();
  await tab.login(user); await tab.fillCart(product(13));
  const email = await tab.openCheckout();
  await control('users/revoke', { userId: user.id });
  await tab.submit().click(); await tab.expectProblem(['checkout.sessionEnded'], [POSSIBLE_ORDER]); await tab.expectSignedIn(false);
  assert.deepEqual(await ordersOf(email), []);
  await tab.problem().getByRole('link', { name: tab.t('auth.signIn') }).click(); await tab.page.waitForURL('**/login/**');
  await tab.submitLogin(user); await tab.waitForPath('/checkout/');
  assert.equal(await tab.page.getByPlaceholder('name@example.com').inputValue(), email, 'The form must survive signing in');
  await tab.expectPriced(); await tab.submit().click(); await tab.expectPlaced();
  assert.deepEqual((await ordersOf(email)).map(order => order.userId), [user.id]);
}, { refusals: [401] });

scenario('checkout-english-phone', 'CHK-01', 'Checkout messages are translated and fit a phone', async ({ open }) => {
  const { tab } = await open({ locale: 'en', viewport: MOBILE });
  const item = product(12);
  await tab.fillCart(item);
  const email = await tab.openCheckout();
  const fits = async () => assert.ok(await tab.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Nothing may stick out of the screen');
  await control('catalog/price', { productId: item.id, price: item.priceFrom + 250 });
  await tab.submit().click(); await tab.expectProblem(['errors.quoteChanged'], [POSSIBLE_ORDER]); await fits();
  proxy.fail('POST', ORDERS, 'lose'); await tab.submit().click(); await tab.expectProblem([POSSIBLE_ORDER]); await fits();
  await tab.comment().fill('Please call first'); await tab.submit().click(); await tab.expectProblem(['checkout.alreadyPlaced']); await fits();
  assert.doesNotMatch(await tab.problem().first().innerText(), /[Ѐ-ӿ]/u);
  assert.equal((await ordersOf(email)).length, 1);
}, { refusals: [409] });

// ── ORD-01 ───────────────────────────────────────────────────────────────────

const BLACK = { slug: 'stand-black', name: 'Тестовий чорний', priceDelta: 100 };

scenario('order-color-to-order', 'ORD-01', 'A color that is made to order is marked and can be ordered', async ({ tab }) => {
  const item = product(14);
  await control('catalog/color', { slug: BLACK.slug, isInStock: false });
  await tab.openProduct(item);
  await tab.color(BLACK.name).filter({ hasText: tab.t('color.madeToOrder') }).click(); await tab.addToCart();
  const email = await tab.openCheckout(); await tab.expectTotal(item.priceFrom + BLACK.priceDelta);
  await tab.submit().click(); await tab.expectPlaced();
  const [order, ...others] = await ordersOf(email);
  assert.deepEqual([others.length, order.grandTotal, order.items[0].configurationSnapshot.color.slug], [0, item.priceFrom + BLACK.priceDelta, BLACK.slug]);
  assert.equal((await notificationsOf(email)).length, 1);
});

scenario('order-color-hidden', 'ORD-01', 'A color hidden after its price was shown: no order, no notification, the cart stays', async ({ tab }) => {
  const item = product(14);
  await tab.openProduct(item); await tab.color(BLACK.name).click(); await tab.addToCart();
  const email = await tab.openCheckout();
  const cart = await tab.storage(CART_KEY);
  await control('catalog/color', { slug: BLACK.slug, isActive: false });
  await tab.submit().click(); await tab.expectProblem(['checkout.notPlaced', 'errors.unavailable'], [POSSIBLE_ORDER]);
  assert.deepEqual([await ordersOf(email), await notificationsOf(email), await tab.storage(CART_KEY)], [[], [], cart]);
  // Neither a cart opened later nor the product page offers it any more.
  await tab.goto('/cart/'); await tab.main.getByText(tab.t('errors.unavailable')).waitFor();
  await tab.openProduct(item); await until(() => tab.color(BLACK.name).count(), count => count === 0, 'A hidden color must not be offered');
  await control('catalog/color', { slug: BLACK.slug, isActive: true });
  await tab.goto('/checkout/'); await tab.expectPriced(); await tab.submit().click(); await tab.expectPlaced();
  assert.deepEqual([(await ordersOf(email)).length, (await notificationsOf(email)).length, orderKeys().length], [1, 1, 1]);
}, { refusals: [400] });

scenario('order-color-hidden-retry', 'ORD-01', 'A lost answer is asked for again after the color was hidden: the one order comes back', async ({ tab }) => {
  await tab.openProduct(product(14)); await tab.color(BLACK.name).click(); await tab.addToCart();
  const email = await tab.openCheckout();
  proxy.fail('POST', ORDERS, 'lose');
  await tab.submit().click(); await tab.expectProblem([POSSIBLE_ORDER]);
  await control('catalog/color', { slug: BLACK.slug, isActive: false });
  await tab.submit().click(); await tab.expectPlaced();
  assert.deepEqual([(await ordersOf(email)).length, (await notificationsOf(email)).length, orderKeys().length], [1, 1, 1]);
});

scenario('order-without-stock', 'ORD-01', 'PREORDER, BACKORDER and an empty shelf do not stop an order', async ({ tab }) => {
  for (const [item, saleType] of [[product(15), 'PREORDER'], [product(16), 'BACKORDER'], [product(17), 'IN_STOCK']]) {
    newAddress();
    await control('catalog/sale', { productId: item.id, saleType, stockQty: 0 });
    await tab.fillCart(item);
    const email = await tab.openCheckout(); await tab.submit().click(); await tab.expectPlaced();
    assert.deepEqual((await ordersOf(email)).map(order => order.items[0].productId), [item.id], saleType);
  }
});

// ── CHK-04 ───────────────────────────────────────────────────────────────────

scenario('checkout-contacts', 'CHK-04', 'The form explains wrong details in its language, the order holds them in one form', async ({ open }) => {
  for (const [options, payment, paymentMethod] of [[{}, 'content.60AdvancePayment', 'partial-prepayment'],
    [{ locale: 'en', viewport: MOBILE }, 'content.fullAdvancePayment', 'full-prepayment']]) {
    const { tab } = await open(options);
    newAddress();
    await tab.fillCart(product(13));
    const email = await tab.openCheckout(); await tab.payment(payment).check();
    const sent = proxy.requests('POST', ORDERS).length;
    for (const [field, wrong, message] of [
      [tab.nameField(), '   ', 'shop.enterYourFirstAndLastName'], [tab.nameField(), 'Я', 'shop.enterYourFirstAndLastName'], [tab.nameField(), '---', 'shop.enterYourFirstAndLastName'],
      [tab.phoneField(), '+380 50 111 22', 'shop.checkYourPhoneNumber'], [tab.phoneField(), 'тел. 050 111 22 33', 'shop.checkYourPhoneNumber'], [tab.phoneField(), '123456789012345678', 'shop.checkYourPhoneNumber']]) {
      const right = await field.inputValue();
      await field.fill(wrong); await tab.submit().click(); await tab.expectProblem([message], [POSSIBLE_ORDER]);
      await field.fill(right); await until(() => tab.problem().count(), count => count === 0, 'An edit answers the problem');
    }
    assert.equal(proxy.requests('POST', ORDERS).length, sent, 'Wrong details are not sent');
    await tab.nameField().fill("  Мар'яна   Нечуй-Левицька "); await tab.phoneField().fill('8 (050) 111-22-33');
    await tab.submit().click(); await tab.expectPlaced();
    const orders = (await ordersOf(email)).map(order => [order.fullName, order.phone, order.paymentMethod, order.status]);
    assert.deepEqual(orders, [["Мар'яна Нечуй-Левицька", '+380501112233', paymentMethod, 'PENDING']]);
  }
});

scenario('checkout-contacts-refused', 'CHK-04', 'A field that only the API refuses is named too', async ({ tab }) => {
  await tab.fillCart(product(13));
  const email = await tab.openCheckout();
  await tab.emailField().fill(email.replace('@', '..x@'));
  await tab.submit().click(); await tab.expectProblem(['checkout.notPlaced', 'shop.checkYourEmailAddress'], [POSSIBLE_ORDER, 'errors.validation']);
  await tab.emailField().fill(email); await tab.submit().click(); await tab.expectPlaced();
  assert.deepEqual([(await ordersOf(email)).length, orderKeys().length], [1, 1]);
}, { refusals: [400] });

// ── CART-01 ──────────────────────────────────────────────────────────────────

const LIMIT = ['shop.quantityLimit', { max: 100 }];
const WRONG_QUANTITY = ['errors.cartQuantity', { max: 100 }];

scenario('cart-limit', 'CART-01', 'One hundred is the limit of the product page, the cart, the price and the order', async ({ tab }) => {
  const item = product(12);
  const shown = key => tab.main.getByText(tab.t(...key));
  await tab.openProduct(item);
  await tab.chooseQuantity(60); await tab.addToCart();
  // Another 60 would make 120: nothing is added, and nothing is said to be.
  await tab.button('shop.addedToCart').waitFor({ state: 'detached' });
  await tab.button('shop.addToCart').click(); await shown(['shop.quantityNotAdded', { count: 60, max: 100 }]).waitFor();
  assert.deepEqual([await tab.button('shop.addedToCart').count(), (await tab.storage(CART_KEY)).map(line => line.quantity)], [0, [60]]);
  await tab.chooseQuantity(100); await shown(LIMIT).waitFor();
  assert.deepEqual([await tab.button('shop.increaseQuantity').isDisabled(), await shown(['shop.quantityNotAdded', { count: 60, max: 100 }]).count()], [true, 0]);
  await tab.chooseQuantity(39); await tab.addToCart();
  await tab.goto('/cart/'); await tab.expectInCart(item, 99);
  await tab.changeInCart(item, 'shop.increase').click(); await tab.expectInCart(item, 100); await shown(LIMIT).waitFor();
  assert.equal(await tab.changeInCart(item, 'shop.increase').isDisabled(), true);
  const email = await tab.openCheckout(); await tab.expectTotal(item.priceFrom * 100);
  await tab.submit().click(); await tab.expectPlaced();
  const orders = (await ordersOf(email)).map(order => [order.grandTotal, order.items.map(line => [line.qty, line.totalPrice])]);
  assert.deepEqual(orders, [[item.priceFrom * 100, [[100, item.priceFrom * 100]]]]);
});

scenario('cart-old-quantities', 'CART-01', 'A stored quantity that cannot be ordered is neither cut nor guessed', async ({ open }) => {
  const { tab } = await open({ locale: 'en', viewport: MOBILE });
  const item = product(12);
  for (const [quantities, found, change, ordered] of [[[150], 150, 'shop.decrease', 100], [[60, 60], 120, 'shop.decrease', 100], [[2.5], 0, 'shop.increase', 1], [[-3], 0, 'shop.increase', 1]]) {
    newAddress();
    await tab.seed(quantities.map(quantity => cartLine(item, quantity)), CART_KEY);
    const asked = proxy.requests('POST', QUOTE).length;
    await tab.goto('/checkout/'); await tab.main.getByText(tab.t(...WRONG_QUANTITY)).waitFor();
    assert.equal(await tab.submit().isDisabled(), true);
    await tab.goto('/cart/'); await tab.expectInCart(item, found);
    await tab.cartRow(item).getByRole('alert').filter({ hasText: tab.t(...WRONG_QUANTITY) }).waitFor();
    assert.equal(proxy.requests('POST', QUOTE).length, asked, 'There is nothing to price yet');
    assert.ok(await tab.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Nothing may stick out of the screen');
    await tab.changeInCart(item, change).click(); await tab.expectInCart(item, ordered);
    const email = await tab.openCheckout(); await tab.expectTotal(item.priceFrom * ordered);
    await tab.submit().click(); await tab.expectPlaced();
    assert.deepEqual((await ordersOf(email)).map(order => order.items.map(line => line.qty)), [[ordered]]);
  }
});

// ── Replacing the previous release ───────────────────────────────────────────

if (previousRoot) {
  // The previous release asks for an account's favourites on behalf of guests too, and a page
  // that is open during the replacement may prefetch code of the release that has just gone.
  const replaced = { refusals: [401], missing: /\/_next\/static\// };

  scenario('upgrade-account', 'FAV-02', 'A signed-in customer of the previous release recovers what it kept on the device', async ({ tab }) => {
    const user = await newCustomer(third);
    site.root = previousRoot;
    await tab.login(user); await tab.openCatalog();
    for (const item of [first, second]) await tab.heart(item).click();
    await tab.expectCounter(2); await expectDatabase(user, [third], 'The previous release never saved these');
    site.root = root;
    await tab.reload(); await tab.expectSignedIn(true); await tab.expectCounter(1);
    await tab.openFavorites(); await tab.expectListed([third]);
    await tab.button('favorites.recoveryAccept').click();
    await expectDatabase(user, [first, second, third]); await tab.expectListed([first, second, third]); await tab.expectDevice([]);
  }, replaced);

  scenario('upgrade-guest', 'FAV-02', 'A guest of the previous release loses neither favourites nor the cart', async ({ tab }) => {
    site.root = previousRoot;
    await tab.openCatalog(); for (const item of [first, second]) await tab.heart(item).click();
    await tab.fillCart(product(12));
    site.root = root;
    await tab.openFavorites(); await tab.expectListed([first, second]); await tab.expectCounter(2);
    const email = await tab.openCheckout(); await tab.submit().click(); await tab.expectPlaced();
    assert.equal((await ordersOf(email)).length, 1);
  }, replaced);

  scenario('upgrade-cart', 'CART-01', 'Lines that the previous release blocked because of their quantity can be corrected and ordered', async ({ tab }) => {
    const [item, other] = [product(12), product(15)];
    await tab.seed([cartLine(item, 60), cartLine(item, 60), cartLine(other, 150)], CART_KEY);
    site.root = previousRoot;
    await tab.goto('/cart/');
    await until(() => tab.storage(CART_KEY), lines => lines.filter(line => line.configurationIssue).length === 2, 'The previous release blocks both');
    site.root = root;
    await tab.reload();
    for (const [line, found] of [[item, 120], [other, 150]]) {
      await tab.expectInCart(line, found); await tab.changeInCart(line, 'shop.decrease').click(); await tab.expectInCart(line, 100);
    }
    const email = await tab.openCheckout(); await tab.submit().click(); await tab.expectPlaced();
    assert.deepEqual((await ordersOf(email)).map(order => order.items.map(line => line.qty)), [[100, 100]]);
  }, replaced);

  scenario('upgrade-rollback', 'FAV-02', 'The previous release still reads what the new one saved', async ({ tab }) => {
    await tab.openCatalog(); for (const item of [first, second]) await tab.heart(item).click();
    await tab.fillCart(product(12));
    site.root = previousRoot;
    await tab.openCatalog(); await tab.expectHeart(first, true); await tab.expectCounter(2);
    await tab.openFavorites(); await tab.expectListed([first, second]);
    const email = await tab.openCheckout(); await tab.submit().click(); await tab.expectPlaced();
    assert.equal((await ordersOf(email)).length, 1);
  }, replaced);
}

// ── Runner ───────────────────────────────────────────────────────────────────

const only = process.env.FULLSTACK_ONLY?.split(',').map(item => item.trim()).filter(Boolean);
const selected = scenarios.filter(item => !only || only.some(prefix => item.id.startsWith(prefix)));
assert.ok(selected.length, 'No scenario matches FULLSTACK_ONLY');
const report = [];

for (const item of selected) {
  const devices = [];
  const open = async options => { const device = await Device.open(browser, options); devices.push(device); return device; };
  const started = Date.now();
  const record = { id: item.id, audit: item.audit, title: item.title, passed: false };
  newAddress();
  proxy.reset(proxy.clientIp);
  site.root = root;
  await control('catalog/restore');
  try {
    // Most scenarios need one ordinary device; those that choose their own get no extra one.
    const device = /\{[^}]*\btab\b[^}]*\}/.test(item.run.toString().split('=>')[0]) ? await open() : null;
    record.details = await item.run({ device, tab: device?.tab, open });
    // A guest’s check answers 401, and the stand has no delivery directories. Everything else must be provoked or expected.
    const refusals = proxy.refusals.filter(call => !(call.status === 401 && ME.test(call.path)) && !item.refusals.includes(call.status));
    assert.deepEqual(refusals.map(call => `${call.status} ${call.method} ${call.path}`), [], 'Unexpected refusals of the API');
    for (const { pageErrors, consoleErrors, missing } of devices) {
      assert.deepEqual(pageErrors, [], 'Uncaught page errors');
      assert.deepEqual(missing.filter(url => !item.missing?.test(url)), [], 'Missing pages or files of the site');
      const ignored = proxy.brokeConnections ? /^(Failed to load resource|ApiConnectionError)/ : /^Failed to load resource/;
      assert.deepEqual(consoleErrors.filter(text => !ignored.test(text)), [], 'Unexpected console errors');
    }
    record.passed = true;
  } catch (error) {
    record.error = String(error?.message ?? error).split('\n').slice(0, 12).join(' | ').slice(0, 900);
    record.calls = proxy.calls.filter(call => !call.preflight).slice(-30).map(call => `${new Date(call.at).toISOString().slice(14, 23)} ${call.method} ${call.path} ${call.status}${call.rule ? ` (${call.rule})` : ''}`);
    if (process.env.FULLSTACK_SCREENSHOTS) {
      fs.mkdirSync(process.env.FULLSTACK_SCREENSHOTS, { recursive: true });
      for (const [index, device] of devices.entries()) await device.tab.page.screenshot({ path: path.join(process.env.FULLSTACK_SCREENSHOTS, `${item.id}-${index}.png`) }).catch(() => {});
    }
  } finally {
    for (const device of devices) await device.context.close().catch(() => {});
  }
  record.seconds = Math.round((Date.now() - started) / 100) / 10;
  report.push(record);
  console.log(`${record.passed ? 'ok  ' : 'FAIL'} ${item.id} [${item.audit}] ${record.seconds}s${record.error ? `\n     ${record.error}` : ''}${record.details ? ` ${JSON.stringify(record.details)}` : ''}`);
}

await browser.close();
await proxy.close();
await site.close();
const failed = report.filter(record => !record.passed);
if (process.env.FULLSTACK_OUTPUT) fs.writeFileSync(process.env.FULLSTACK_OUTPUT, JSON.stringify({ site: siteOrigin, api: apiOrigin, passed: report.length - failed.length, failed: failed.length, scenarios: report }, null, 2));
console.log(`\n${report.length - failed.length} of ${report.length} scenarios passed`);
process.exitCode = failed.length ? 1 : 0;
