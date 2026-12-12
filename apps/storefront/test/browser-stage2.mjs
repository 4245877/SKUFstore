// Local static export only. All API responses are fixtures; no production writes.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getTranslator } from '../src/i18n/translate.ts';
import { resolveProductPresentation } from '../src/i18n/catalog-policy.ts';
import { STORAGE_OBSERVER_HTML, STORAGE_OBSERVER_PATH, assertNoPersonalDataWritten, observeLocalStorageWrites, writtenKeys } from './local-storage-writes.mjs';
const results = [];
const browserLocales = process.env.SMOKE_LOCALE ? [process.env.SMOKE_LOCALE] : ['uk-UA', 'en-US'];
const routeLocales = process.env.SMOKE_ROUTE_LOCALE ? [process.env.SMOKE_ROUTE_LOCALE] : ['uk', 'en'];
const notFoundHtml = fs.readFileSync(path.join(process.env.SMOKE_EXPORT_ROOT || 'out', '404.html'), 'utf8');
const snapshot = JSON.parse(fs.readFileSync(process.env.SMOKE_SNAPSHOT || '.next/cache/skufnya-build/catalog-snapshot.json', 'utf8'));
const product = snapshot.items.find((p) => !p.isAdult && p.variants.filter(v => v.isActive).length > 1);
assert.ok(product, 'fixture needs a product with a non-default variant');
const selected = product.variants.find((v) => v.isActive && !v.isDefault);
const namePattern = (name) => new RegExp(name.trim().split(/\s+/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'));
const colors = [
  { id: 'test-pearl', slug: 'pearl', name: 'Перламутровий', hexColor: '#EEEEEE', priceDelta: 200, isInStock: true, sortOrder: 0 },
  { id: 'test-black', slug: 'black', name: 'Чорний', hexColor: '#111111', priceDelta: 100, isInStock: true, sortOrder: 1 },
];
// What the customer types into the checkout: synthetic personal data of the order.
const contact = { fullName: 'Тестовий Покупець', email: 'buyer@example.com', phone: '+380501112233', address: 'Узгодити з менеджером' };
async function run(routeLocale, browserLocale) {
const t = getTranslator(routeLocale);
const localized = p => routeLocale === 'en' ? '/en' + p : p;
let revision = 0;
let boundaryPrice = null;
let loginFailure = true;
let registerFailure = true;
let quoteFailure = false;
const authCalls = [];
const shippingChecks = [];
let createCalls = [];
let quoteCalls = [];
let failNextCreate = true;
const base = process.env.SMOKE_BASE || 'http://127.0.0.1:54332';
assert.equal(new URL(base).hostname, '127.0.0.1', 'fixture checkout smoke must run only on a local static server');
// The API's side of the account: whose session the cookie is (null for a guest), the favourites of
// each account, and every request for account data that came without a session (there must be none).
let sessionUser = null;
let sessionAnswer = Promise.resolve();
const accountFavorites = new Map();
let favoritePosts = 0;
const guestAccountRequests = [];
const oauthReturnPaths = [];
let savedOrder; // the order this visit places, as a guest
const orderLookups = []; // every order an account asked for by its address, and whether the API gave it
const fixtureUser = { id: 'smoke-user', firstName: 'Test', lastName: 'Buyer', email: 'buyer@example.invalid', phone: '+380501112233', username: 'smoke', role: 'USER', createdAt: '2026-09-16T12:00:00.000Z' };
// Another customer of the shop, with an order of their own.
const otherUser = { id: 'other-user', firstName: 'Other', lastName: 'Customer', email: 'other@example.invalid', phone: '+380509998877', username: 'other', role: 'USER', createdAt: '2026-09-02T12:00:00.000Z' };
// Someone who registers during the visit, with an e-mail and a username that no account has yet.
const newCustomer = { firstName: 'New', lastName: 'Registrant', email: 'registrant@example.invalid', username: 'fixtureregistrant' };
let registeredUser = null; // the account the API creates for them
const meAnswers = []; // whose account each /auth/me was answered with (null for a guest)
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE });
const context = await browser.newContext({ locale: browserLocale, viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
page.setDefaultTimeout(15000);
const activeRequests = new Set();
let lastNetworkEvent = Date.now();
page.on('request', request => { activeRequests.add(request); lastNetworkEvent = Date.now(); });
for (const event of ['requestfinished', 'requestfailed']) {
  page.on(event, request => { activeRequests.delete(request); lastNetworkEvent = Date.now(); });
}
async function settleNetwork() {
  // SPA navigation can leave networkidle satisfied while Link prefetches are queued.
  // Complete those requests before the test unloads their document.
  const deadline = Date.now() + 30000;
  while (activeRequests.size || Date.now() - lastNetworkEvent < 1000) {
    assert.ok(Date.now() < deadline, 'Stage 2 network did not settle: ' + [...activeRequests].map(request => request.url()).join(', '));
    await page.waitForTimeout(100);
  }
}
async function goto(url) {
  await settleNetwork();
  const response = await page.goto(url);
  await settleNetwork();
  return response;
}
const errors = [];
const consoleErrors = [];
const checks = [];
function check(message) { checks.push(message); console.log(JSON.stringify({ routeLocale, browserLocale, check: message })); }
page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
const captured = {};
const httpErrors = [];
page.on('response', r => { if (r.status() >= 400) { httpErrors.push({ url: r.url(), status: r.status() }); if (![400,401,404,409].includes(r.status())) console.log('HTTP ERROR', r.status(), r.url()); } });
async function visit(route) {
  const response = await goto(base + localized(route));
  assert.equal(response.status(), 200, route);
  await settleNetwork();
  assert.equal(await page.locator('html').getAttribute('lang'), routeLocale);
  assert.equal(new URL(page.url()).pathname, new URL(base + localized(route)).pathname);
}
/** What an informational page owes its language: a heading, no Ukrainian on English pages, links inside the locale. */
async function expectLocalizedPage(route) {
  assert.ok(await page.locator('h1').count(), 'Missing page heading ' + route);
  if (routeLocale === 'en') assert.doesNotMatch(await page.evaluate(() => { const copy = document.body.cloneNode(true); copy.querySelectorAll('header, footer, [role=dialog], script, style').forEach(node => node.remove()); return copy.textContent; }), /[\u0400-\u04FF]/u, 'Untranslated general page ' + route);
  const links = await page.locator('a[href^="/"]').evaluateAll(nodes => nodes.filter(n => !n.closest('header,footer,[role=dialog]')).map(n => n.getAttribute('href')));
  assert.ok(links.every(href => routeLocale === 'en' ? href.startsWith('/en/') : !href.startsWith('/en/')), 'General-page link leaves current locale ' + route);
}
/** An account page opened without a session: closed until the API answers, then the sign-in form in the same language. */
async function expectSignInInsteadOf(route) {
  await settleNetwork();
  let answer;
  sessionAnswer = new Promise(resolve => { answer = resolve; });
  const response = await page.goto(base + localized(route));
  assert.equal(response.status(), 200, route);
  await page.locator('main').getByText(t('account.checkingSignIn'), { exact: true }).waitFor();
  assert.equal(await page.locator('main h1').count(), 0, 'An account page must stay closed until the API has answered ' + route);
  answer();
  await page.waitForURL(u => u.pathname === localized('/login/'));
  await settleNetwork();
  assert.equal(new URL(page.url()).searchParams.get('returnTo'), route, 'The sign-in form must know the whole way back, including the ?id= of an order link');
  assert.equal(await page.locator('html').getAttribute('lang'), routeLocale);
  await page.locator('form input[name="password"]').waitFor();
  await expectLocalizedPage('/login/');
  assert.ok(!(await page.locator('body').innerText()).includes(fixtureUser.email), 'Nothing of the account may stay on the screen');
}
/** An order that is not the account's own, opened by its address: the API refuses it, and nothing of it is shown. */
async function expectOrderClosed(order, reference) {
  await page.getByRole('heading', { name: t('account.orderNotFound'), level: 1, exact: true }).waitFor();
  await settleNetwork();
  assert.deepEqual(orderLookups.at(-1), { userId: sessionUser.id, id: reference, found: false }, 'The account asks the API, which refuses an order placed outside it');
  const shown = await page.locator('main').innerText();
  assert.ok(!shown.includes(order.number), 'The account shows the number of an order that is not its own');
  for (const field of ['fullName', 'email', 'phone']) assert.ok(!shown.includes(order.customer[field]), `The account shows the ${field} of an order that is not its own`);
}
async function submitLogin(email = fixtureUser.email) {
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill('fixture-password');
  await page.locator('form:has(input[name="email"]) button[type="submit"]').click();
}
async function capture(label) {
  await settleNetwork();
  captured[label] = await page.evaluate(() => ({
    lang: document.documentElement.lang,
    header: document.querySelector('header').innerText.replace(/\s+/g, ' ').trim(),
    footer: document.querySelector('footer').innerText.replace(/\s+/g, ' ').trim(),
    title: document.title,
    canonical: document.querySelector('link[rel=canonical]')?.href || null,
    controls: [...document.querySelectorAll('header [aria-label],footer [aria-label]')].map(n => n.getAttribute('aria-label')),
    links: [...document.querySelectorAll('header a,footer a')].map(n => n.getAttribute('href')),
  }));
  assert.equal(captured[label].lang, routeLocale);
  assert.equal(new URL(page.url()).pathname.startsWith('/en/'), routeLocale === 'en', 'Browser locale may not redirect route locale');
}
page.on('pageerror', (e) => { errors.push(e.message); console.log('PAGE ERROR', page.url(), e.message); });
function price(body) {
  const items = body.items.map((line) => {
    const variant = product.variants.find((v) => v.id === line.variantId);
    assert.ok(variant, 'checkout sent an actual variant id');
    assert.equal(line.productId, product.id);
    assert.equal(line.finish, 'MONO');
    assert.equal('price' in line, false);
    const color = colors.find((c) => c.slug === line.colorSlug);
    assert.ok(color, 'checkout sent structured colorSlug');
    const delta = color.priceDelta + revision * 50;
    const unitPrice = boundaryPrice ?? variant.price + delta;
    return { variantId: variant.id, productId: product.id, title: product.title, variantName: variant.name, sku: variant.sku, imageUrl: null, currency: 'UAH', unitPrice, qty: line.qty, totalPrice: unitPrice * line.qty,
      configurationSnapshot: { version: 1, finish: 'MONO', finishLabel: 'Монохромна версія', color: { ...color, priceDelta: delta }, baseUnitPrice: boundaryPrice === null ? variant.price : boundaryPrice - delta, finishPriceDelta: 0, currency: 'UAH' } };
  });
  const subtotal = items.reduce((sum, item) => sum + item.totalPrice, 0);
  const deliveryPrice = body.deliveryMethod === 'pickup' || subtotal >= 1500 ? 0 : 120;
  return { items, quoteToken: (body.deliveryMethod === 'pickup' ? (revision ? 'd' : 'c') : (revision ? 'b' : 'a')).repeat(64), subtotal, deliveryPrice, total: subtotal + deliveryPrice, currency: 'UAH', shippingPolicy: { currency: 'UAH', freeDeliveryThreshold: 1500, deliveryPrice: 120 } };
}
/** An order as the API answers with it (orders.ts toOrderDto): the priced lines and sums, the customer of the request. */
function orderOf(id, number, createdAt, body) {
  const quote = price(body);
  return { id, number, createdAt, status: 'pending', currency: quote.currency, subtotal: quote.subtotal, deliveryPrice: quote.deliveryPrice, total: quote.total, carrier: null, trackingNumber: null,
    customer: { fullName: body.fullName, email: body.email, phone: body.phone, city: body.city, address: body.address, deliveryMethod: body.deliveryMethod, paymentMethod: body.paymentMethod, contactMethod: null, contactValue: null, comment: body.comment ?? '' },
    items: quote.items.map((item, index) => ({ id: `${id}-line-${index}`, productId: item.productId, variantId: item.variantId, slug: product.slug, name: item.title, subtitle: item.variantName, imageUrl: null, series: null, price: item.unitPrice, quantity: item.qty, currency: item.currency, configurationSnapshot: item.configurationSnapshot })) };
}
// The API's orders, each with the account it was placed in (orders.ts: the session's user, null for a guest).
// The account has ordered before; another customer has an order of their own.
const orderLine = (colorSlug, qty) => ({ productId: product.id, variantId: selected.id, finish: 'MONO', colorSlug, qty });
const accountOrder = orderOf('account-order', 'SKF-ACCOUNT-TEST', '2026-09-14T09:30:00.000Z', { items: [orderLine('pearl', 1), orderLine('black', 1)], deliveryMethod: 'pickup', paymentMethod: 'full-prepayment', fullName: 'Test Buyer', email: fixtureUser.email, phone: fixtureUser.phone, city: 'Київ', address: contact.address });
const otherOrder = orderOf('other-order', 'SKF-OTHER-TEST', '2026-09-15T15:00:00.000Z', { items: [orderLine('black', 2)], deliveryMethod: 'pickup', paymentMethod: 'full-prepayment', fullName: 'Other Customer', email: otherUser.email, phone: otherUser.phone, city: 'Львів', address: contact.address });
const serverOrders = [{ userId: fixtureUser.id, order: accountOrder }, { userId: otherUser.id, order: otherOrder }];
await context.route('**/*', async (route) => {
  const url = new URL(route.request().url());
  if (url.hostname === '127.0.0.1') {
    if (['/de/', '/uk/', '/en/missing-stage2-route/', '/missing-stage2-route/'].includes(url.pathname)) return route.fulfill({ status: 404, contentType: 'text/html', body: notFoundHtml });
    if (url.pathname === STORAGE_OBSERVER_PATH) return route.fulfill({ contentType: 'text/html', body: STORAGE_OBSERVER_HTML });
    return route.continue();
  }
  if (route.request().resourceType() === 'image') return route.fulfill({ contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aE1sAAAAASUVORK5CYII=', 'base64') });
  if (url.hostname !== 'api.skufnya.com') throw new Error('Unexpected external request: ' + url);
  const path = url.pathname;
  const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  if (path === '/api/shipping/policy') return json({ currency: 'UAH', freeDeliveryThreshold: 1500, deliveryPrice: 120 });
  if (path === '/api/catalog/resin-colors') return json({ items: colors });
  if (path === '/api/catalog/products/home') return json({ items: [product] });
  if (path === '/api/catalog/products') return json({ items: [product], meta: { page: 1, pageCount: 1, total: 1, limit: 24 } });
  if (path === '/api/catalog/products/' + product.slug) return json(product);
  if (path === '/api/catalog/categories') return json({ items: [] });
  if (path === '/api/orders/quote') {
    const body = route.request().postDataJSON(); quoteCalls.push(body);
    if (quoteFailure) return json({ error: 'INVALID_RESIN_COLOR', message: 'Backend source-language message must not leak' }, 400);
    return json({ quote: price(body) });
  }
  if (path === '/api/auth/login') {
    const body = route.request().postDataJSON(); authCalls.push({ path, body });
    const user = [fixtureUser, otherUser].find((candidate) => candidate.email === body.email);
    if (loginFailure || !user) return json({ error: 'INVALID_CREDENTIALS', message: 'Backend source-language message must not leak' }, 401);
    sessionUser = user; return json({ user });
  }
  // A navigation answered with 204 leaves the sign-in page where it is.
  if (path === '/api/auth/oauth/google/start') { oauthReturnPaths.push(url.searchParams.get('returnTo')); return route.fulfill({ status: 204 }); }
  if (path === '/api/auth/register/request-code') { authCalls.push({ path, body: route.request().postDataJSON() }); return json({ ok: true }); }
  if (path === '/api/auth/register') {
    const body = route.request().postDataJSON(); authCalls.push({ path, body });
    // As auth.ts: an e-mail or a username that has an account already is refused before the code is checked.
    const taken = [fixtureUser, otherUser].find((user) => user.email === body.email || user.username === body.username);
    if (taken) return json({ error: taken.email === body.email ? 'EMAIL_ALREADY_EXISTS' : 'USERNAME_ALREADY_EXISTS', message: 'Backend source-language message must not leak' }, 409);
    if (registerFailure) return json({ error: 'INVALID_VERIFICATION_CODE', message: 'Backend source-language message must not leak' }, 400);
    // A new account made of the form, signed in at once: no order, favourite or detail of another account comes with it.
    registeredUser = { id: 'registered-user', firstName: body.firstName, lastName: body.lastName, email: body.email, phone: null, username: body.username, role: 'USER', createdAt: '2026-09-17T12:00:00.000Z' };
    sessionUser = registeredUser; return json({ user: registeredUser }, 201);
  }
  // The API tells a guest 401 on /auth/me and on every account route, never 200 without a user.
  if (path === '/api/auth/me') { await sessionAnswer; meAnswers.push(sessionUser?.id ?? null); return sessionUser ? json({ user: sessionUser }) : json({ error: 'UNAUTHORIZED', message: 'Unauthorized' }, 401); }
  if (/^\/api\/(account|orders\/my)(\/|$)/.test(path) && !sessionUser) {
    guestAccountRequests.push(route.request().method() + ' ' + path);
    return json({ error: 'UNAUTHORIZED', message: 'Unauthorized' }, 401);
  }
  if (path === '/api/account/profile') { const body = route.request().postDataJSON(); authCalls.push({ path, body }); return json({ user: { ...sessionUser, ...body } }); }
  if (path === '/api/account/favorites') return json({ items: accountFavorites.get(sessionUser.id) ?? [] });
  if (path === '/api/account/favorites/' + product.id && route.request().method() === 'POST') {
    favoritePosts += 1;
    const item = { ...product, id: 'smoke-favorite', productId: product.id, createdAt: '2026-09-16T12:00:00.000Z' };
    accountFavorites.set(sessionUser.id, [item]);
    return json({ wished: true, item });
  }
  if (path === '/api/np/warehouses' || path.includes('/nova-poshta/')) return json({ items: [] });
  if (path === '/api/orders') {
    const body = route.request().postDataJSON();
    createCalls.push(body);
    if (failNextCreate) {
      failNextCreate = false; revision = 1;
      return json({ error: 'ORDER_PRICE_CHANGED', message: 'Ціна змінилася. Перевірте оновлене замовлення.' }, 409);
    }
    const quote = price(body);
    assert.equal(body.quoteToken, quote.quoteToken);
    savedOrder = orderOf('browser-order', 'SKF-BROWSER-TEST', '2026-09-16T12:00:00.000Z', body);
    // As in orders.ts: the order belongs to the session's user, and to no account without a session.
    serverOrders.push({ userId: sessionUser?.id ?? null, order: savedOrder });
    return json({ order: savedOrder }, 201);
  }
  if (path === '/api/orders/my' || path.startsWith('/api/orders/my/')) {
    // An account sees only the orders placed in it, newest first (orders.ts: where userId is the session's
    // user). Any other order, a guest's or another customer's, is 404 to it, by id and by number alike.
    const mine = serverOrders.filter((saved) => saved.userId === sessionUser.id).map((saved) => saved.order).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (path === '/api/orders/my') return json({ items: mine, meta: { page: 1, limit: 20, total: mine.length, pageCount: Math.ceil(mine.length / 20) } });
    const id = decodeURIComponent(path.slice('/api/orders/my/'.length));
    const order = mine.find((item) => item.id === id || item.number === id);
    orderLookups.push({ userId: sessionUser.id, id, found: Boolean(order) });
    return order ? json({ order }) : json({ error: 'NOT_FOUND', message: 'Order not found' }, 404);
  }
  if (path.includes('/analytics')) return json({ ok: true });
  throw new Error('Unexpected API request: ' + route.request().method() + ' ' + path);
});
try {
  const localWrites = await observeLocalStorageWrites(context, base);
  for (const route of ['/contacts/', '/delivery/', '/payment/', '/returns/', '/privacy/', '/terms/', '/faq/', '/user-data-deletion/', '/forgot-password/', '/checkout/failed/']) {
    await visit(route);
    await expectLocalizedPage(route);
  }
  check('Legal, delivery, payment, contacts, FAQ, password help and failed order pages are localized with current-locale links');
  for (const route of ['/profile/', '/profile/addresses/', '/profile/orders/', '/profile/settings/']) await expectSignInInsteadOf(route);
  check('A guest gets the sign-in form of the current locale instead of every account page, with the way back');
  await visit('/verify/');
  await page.getByRole('button', { name: t('shop.iAmUnder18ReturnToThe'), exact: true }).click();
  await page.waitForURL(u => u.pathname.replace(/\/$/, '') === localized('/catalog'));
  assert.equal(await page.evaluate(() => localStorage.getItem('skufnya:age_verified')), null);
  const ageReturn = '/catalog/?q=Sans#catalog-search';
  await visit('/verify/?returnTo=' + encodeURIComponent(ageReturn));
  await page.getByRole('button', { name: t('shop.iAm18OrOlder'), exact: false }).click();
  await page.waitForURL(u => u.pathname === localized('/catalog/') && u.searchParams.get('q') === 'Sans' && u.hash === '#catalog-search');
  assert.equal(await page.evaluate(() => localStorage.getItem('skufnya:age_verified')), 'true');
  check('Age verification and decline preserve current locale; accepted return preserves query/fragment and the existing age key');
  await visit('/cart/'); await page.getByRole('heading', { name: t('shop.yourCartIsEmpty'), exact: true }).waitFor();
  await visit('/checkout/'); await page.getByText(t('shop.addAProductToYourCartTo'), { exact: true }).waitFor();
  await visit('/checkout/success/'); await page.getByText(t('shop.informationAboutThisOrderIsUnavailableTry'), { exact: true }).waitFor();
  await visit('/favorites/'); assert.equal(await page.locator('main article').count(), 0);
  check('Empty cart, empty favorites, empty checkout and missing success state');
  await visit('/login/');
  await submitLogin();
  await page.getByText(t('errors.invalidCredentials'), { exact: true }).waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(), /Backend source-language message/);
  await visit('/register/');
  const registration = page.getByRole('form', { name: t('auth.registrationForm') });
  await registration.locator('button[type="submit"]').click();
  await page.getByRole('alert').filter({ hasText: t('auth.firstNameIsRequired') }).first().waitFor();
  await page.getByPlaceholder(t('auth.sakura'), { exact: true }).fill(newCustomer.firstName);
  await page.getByPlaceholder(t('auth.tanaka'), { exact: true }).fill(newCustomer.lastName);
  await page.getByPlaceholder('sakura@example.com').fill(newCustomer.email);
  await page.getByPlaceholder('sakura_collector').fill(newCustomer.username);
  await page.getByPlaceholder(t('auth.atLeast8Characters'), { exact: true }).fill('fixture-password');
  await page.getByPlaceholder(t('auth.repeatYourPassword'), { exact: true }).fill('fixture-password');
  await registration.locator('label:has(input[type="checkbox"]) > span[aria-hidden="true"]').first().click();
  await registration.locator('button[type="submit"]').click();
  await page.getByPlaceholder('123456').waitFor();
  await page.getByPlaceholder('123456').fill('123456');
  await registration.locator('button[type="submit"]').click();
  await page.getByText(t('errors.codeInvalid'), { exact: true }).waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(), /Backend source-language message/);
  check('Sign-in API error, registration validation, code request and localized verification-code API error; payloads contain no locale');
  await goto(base + localized('/'));
  await capture('home');
  assert.ok(captured.home.header.toLowerCase().includes(t('header.freeDelivery', { amount: '1 500 ₴' }).toLowerCase()));
  await page.getByRole('button', { name: t('header.search'), exact: true }).first().click();
  await page.getByPlaceholder(t('header.searchPlaceholder')).fill('figure');
  await page.locator('#search-bar').getByRole('button', { name: t('header.searchSubmit'), exact: true }).click();
  await page.waitForURL(u => u.pathname.replace(/\/$/, '') === localized('/catalog') && u.searchParams.get('q') === 'figure');
  assert.equal(new URL(page.url()).searchParams.get('q'), 'figure');
  await capture('catalog');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: t('header.openMenu') }).click();
  await page.getByRole('dialog', { name: t('header.mobileNavigation') }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: t('header.closeMenu') }).click();
  await page.setViewportSize({ width: 1440, height: 1000 });
  check('Header search, desktop/mobile navigation, 1500 UAH policy, Footer and route language');
  await goto(base + localized(`/product/${product.slug}/`));
  await capture('product');
  await page.getByRole('button', { name: t('shop.addToFavorites'), exact: true }).click();
  await page.waitForFunction(() => localStorage.getItem('skufnya:favorites') !== null);
  const favoritesBefore = await page.evaluate(() => localStorage.getItem('skufnya:favorites'));
  assert.ok(favoritesBefore);
  await goto(base + localized('/favorites/'));
  await page.getByRole('heading', { name: resolveProductPresentation(product, routeLocale).title, exact: true }).first().waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('skufnya:favorites')), favoritesBefore);
  await capture('favorites');
  await goto(base + localized(`/product/${product.slug}/`));
  await page.getByRole('button', { name: namePattern(selected.name) }).first().click();
  await page.getByRole('button', { name: /Перламутровий/ }).click();
  await page.getByRole('button', { name: t('shop.addToCart') }).click();
  await page.getByRole('button', { name: /Чорний/ }).click();
  await page.getByRole('button', { name: new RegExp(t('shop.addedToCart') + '|' + t('shop.addToCart')) }).click();
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('skufnya:cart')));
  assert.equal(stored.length, 2);
  assert.ok(stored.every((line) => line.variantId === selected.id && line.finish === 'MONO'));
  assert.deepEqual(new Set(stored.map((line) => line.colorSlug)), new Set(['pearl', 'black']));
  // Both roots share the existing keys and switch through document navigation.
  const favoriteStorage = await page.evaluate(() => localStorage.getItem('skufnya:favorites'));
  const cartStorage = await page.evaluate(() => localStorage.getItem('skufnya:cart'));
  const target = routeLocale === 'uk' ? 'en' : 'uk';
  await settleNetwork();
  await page.locator(`header a[hreflang="${target}"]`).first().click();
  await page.waitForURL(u => u.pathname === (target === 'en' ? '/en' : '') + `/product/${product.slug}/`);
  await settleNetwork();
  assert.equal(await page.locator('html').getAttribute('lang'), target);
  assert.equal(await page.evaluate(() => localStorage.getItem('skufnya:favorites')), favoriteStorage);
  assert.equal(await page.evaluate(() => localStorage.getItem('skufnya:cart')), cartStorage);
  assert.equal(await page.evaluate(() => localStorage.getItem('skufnya:age_verified')), 'true');
  await settleNetwork();
  await page.locator(`header a[hreflang="${routeLocale}"]`).first().click();
  await page.waitForURL(u => u.pathname === localized(`/product/${product.slug}/`));
  await settleNetwork();
  assert.equal(await page.evaluate(() => localStorage.getItem('skufnya:cart')), cartStorage);
  check('Document language switches retain the shared cart, favorites, selected real variant and color configurations');
  // Exercise the threshold as authoritative backend results, not client estimates.
  for (const amount of [1499, 1500, 1501]) {
    boundaryPrice = amount;
    await page.evaluate(line => localStorage.setItem('skufnya:cart', JSON.stringify([line])), stored[0]);
    const responsePromise = page.waitForResponse(r => new URL(r.url()).pathname === '/api/orders/quote');
    await visit('/cart/');
    const response = await responsePromise; const { quote } = await response.json();
    const deliveryPrice = amount >= 1500 ? 0 : 120;
    assert.equal(quote.currency, 'UAH'); assert.equal(quote.subtotal, amount); assert.equal(quote.deliveryPrice, deliveryPrice); assert.equal(quote.total, amount + deliveryPrice);
    assert.deepEqual(quote.shippingPolicy, { currency: 'UAH', freeDeliveryThreshold: 1500, deliveryPrice: 120 });
    await page.getByRole('heading', { name: t('shop.cartSummary'), exact: true }).waitFor();
    await page.waitForFunction(m => !document.body.innerText.includes(m), t('shop.checkingPricesAndDelivery'));
    const summary = page.locator('[class*="summaryCard"]').first();
    const subtotalText = (await summary.locator('[class*="summaryLineVal"]').first().innerText()).replace(/\s/g, ' ');
    const totalText = (await summary.locator('[class*="summaryTotalVal"]').innerText()).replace(/\s/g, ' ');
    assert.ok(subtotalText.includes(new Intl.NumberFormat('uk-UA').format(amount).replace(/\s/g, ' ')), subtotalText);
    assert.ok(totalText.includes(new Intl.NumberFormat('uk-UA').format(amount + deliveryPrice).replace(/\s/g, ' ')), totalText);
    assert.match(totalText, /(?:₴|грн)/);
    const shippingText = (await summary.locator('[class*="summaryLineVal"]').nth(1).innerText()).replace(/\s/g, ' ');
    assert.ok(deliveryPrice === 0 ? shippingText === t('shop.free') : shippingText.includes('120'), shippingText);
    shippingChecks.push({ subtotal: amount, deliveryPrice, total: amount + deliveryPrice, currency: quote.currency, shippingPolicy: quote.shippingPolicy });
  }
  boundaryPrice = 1499;
  await visit('/checkout/');
  const pickupPromise = page.waitForResponse(r => new URL(r.url()).pathname === '/api/orders/quote' && r.request().postDataJSON().deliveryMethod === 'pickup');
  await page.getByRole('radio', { name: new RegExp(t('shop.pickup')) }).check();
  const pickup = (await (await pickupPromise).json()).quote;
  assert.equal(pickup.subtotal, 1499); assert.equal(pickup.deliveryPrice, 0); assert.equal(pickup.total, 1499);
  shippingChecks.push({ subtotal: pickup.subtotal, deliveryPrice: pickup.deliveryPrice, total: pickup.total, currency: pickup.currency, shippingPolicy: pickup.shippingPolicy });
  quoteFailure = true; await visit('/cart/');
  await page.getByText(t('errors.unavailable'), { exact: true }).waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(), /Backend source-language message/);
  // A cart saved on UK must have English presentation even when no quote can supply a snapshot.
  const uk = getTranslator('uk'), en = getTranslator('en');
  const ukCartLine = { ...stored[0], subtitle: stored[0].subtitle.replace(` · ${t('shop.monochromeVersion')} · `, ` · ${uk('shop.monochromeVersion')} · `) };
  assert.equal(ukCartLine.configurationSnapshot, undefined);
  await page.evaluate(line => localStorage.setItem('skufnya:cart', JSON.stringify([line])), ukCartLine);
  await goto(base + '/cart/'); await settleNetwork();
  await page.getByText(uk('errors.unavailable'), { exact: true }).waitFor();
  const unavailableCartStorage = await page.evaluate(() => localStorage.getItem('skufnya:cart'));
  await settleNetwork();
  await page.locator('header a[hreflang="en"]').first().click();
  await page.waitForURL(u => u.pathname === '/en/cart/');
  await page.getByText(en('errors.unavailable'), { exact: true }).waitFor();
  for (const route of ['/en/cart/', '/en/checkout/']) {
    if (route.endsWith('/checkout/')) await goto(base + route);
    await settleNetwork();
    await page.getByText(en('errors.unavailable'), { exact: true }).waitFor();
    const visible = await page.locator('body').innerText();
    assert.doesNotMatch(visible, /Монохромна версія|Backend source-language message/);
    assert.ok(visible.includes(en('shop.monochromeVersion')));
    assert.ok(visible.includes(colors.find(color => color.slug === ukCartLine.colorSlug).name), 'Keep the original catalog color name');
    assert.equal(await page.evaluate(() => localStorage.getItem('skufnya:cart')), unavailableCartStorage, 'Presentation must not rewrite stored selections');
    if (route.endsWith('/checkout/')) assert.equal(await page.getByRole('button', { name: en('shop.confirmOrder') }).isDisabled(), true);
  }
  check('UK cart switches to English cart/checkout with localized finish and safe error even when quote fails; storage/source color are preserved');
  quoteFailure = false; boundaryPrice = null;
  await page.evaluate(items => localStorage.setItem('skufnya:cart', JSON.stringify(items)), stored);
  check('1499 UAH charges 120, 1500/1501 UAH are free, pickup at 1499 is free, unavailable quote is localized and does not leak backend prose');
  const cartQuote = page.waitForResponse((response) => response.url().endsWith('/api/orders/quote'));
  await goto(base + localized('/cart/'));
  await cartQuote;
  await page.waitForFunction(m => document.body.innerText.includes(m.heading) && !document.body.innerText.includes(m.loading), { heading: t('shop.cartSummary'), loading: t('shop.checkingPricesAndDelivery') });
  await capture('cart');
  if (routeLocale === 'en') {
    const visibleCart = await page.locator('body').innerText();
    assert.doesNotMatch(visibleCart, /Монохромна версія/);
    assert.ok(visibleCart.includes(t('shop.monochromeVersion')));
    for (const color of colors) assert.ok(visibleCart.includes(color.name), 'Source catalog color name must be retained');
  }
  assert.ok(quoteCalls.length);
  assert.equal(await page.locator('[aria-disabled="true"]').count(), 0);
  await goto(base + localized('/checkout/'));
  await page.getByRole('radio', { name: new RegExp(t('shop.pickup')) }).check();
  await page.getByPlaceholder(t('shop.forExampleMykhailoPetrenko')).fill(contact.fullName);
  await page.getByPlaceholder('name@example.com').fill(contact.email);
  await page.getByPlaceholder('+380 00 000 00 00').fill(contact.phone);
  await page.getByPlaceholder(t('shop.kyiv')).fill('Київ');
  await page.getByPlaceholder(t('shop.forExampleArrangeWithTheStore')).fill(contact.address);
  await page.locator('input[name="paymentMethod"][value="full-prepayment"]').check();
  await settleNetwork();
  const draftBeforeSwitch = await page.evaluate(() => JSON.parse(sessionStorage.getItem('skufnya:checkout-draft')));
  assert.ok(draftBeforeSwitch, 'The shared checkout draft exists before document navigation');
  const quoteCallsBeforeSwitch = quoteCalls.length;
  for (const nextLocale of [target, routeLocale]) {
    await settleNetwork();
    await page.locator(`header a[hreflang="${nextLocale}"]`).first().click();
    await page.waitForURL(u => u.pathname === (nextLocale === 'en' ? '/en' : '') + '/checkout/');
    await settleNetwork();
    const nextT = getTranslator(nextLocale);
    assert.equal(await page.locator('html').getAttribute('lang'), nextLocale);
    assert.equal(await page.locator('input[name="deliveryMethod"][value="pickup"]').isChecked(), true);
    assert.equal(await page.locator('input[name="paymentMethod"][value="full-prepayment"]').isChecked(), true);
    assert.equal(await page.getByPlaceholder(nextT('shop.forExampleMykhailoPetrenko')).inputValue(), contact.fullName);
    assert.equal(await page.getByPlaceholder('name@example.com').inputValue(), contact.email);
    assert.equal(await page.getByPlaceholder('+380 00 000 00 00').inputValue(), contact.phone);
    assert.equal(await page.getByPlaceholder(nextT('shop.kyiv')).inputValue(), 'Київ');
    assert.equal(await page.getByPlaceholder(nextT('shop.forExampleArrangeWithTheStore')).inputValue(), contact.address);
    const { expiresAt, ...storedDraft } = await page.evaluate(() => JSON.parse(sessionStorage.getItem('skufnya:checkout-draft')));
    assert.deepEqual(storedDraft, { version: draftBeforeSwitch.version, form: draftBeforeSwitch.form });
    assert.ok(expiresAt > Date.now() && expiresAt <= Date.now() + 30 * 60 * 1000, 'The restored draft must still expire');
  }
  assert.ok(quoteCalls.length > quoteCallsBeforeSwitch);
  assert.ok(quoteCalls.slice(quoteCallsBeforeSwitch).every(call => call.deliveryMethod === 'pickup'), 'Locale remount must never quote the default delivery method');
  await page.reload();
  await settleNetwork();
  assert.equal(await page.locator('input[name="deliveryMethod"][value="pickup"]').isChecked(), true);
  assert.equal(await page.locator('input[name="paymentMethod"][value="full-prepayment"]').isChecked(), true);
  check('Checkout language switches and reload preserve delivery, payment, contact/address draft and pickup quote contract');
  await capture('checkout');
  const confirm = page.getByRole('button', { name: t('shop.confirmOrder') });
  await confirm.click();
  await page.getByRole('alert').filter({ hasText: t('errors.quoteChanged') }).waitFor();
  assert.equal(createCalls.length, 1);
  assert.equal(createCalls[0].quoteToken, 'c'.repeat(64), 'First submit uses the reviewed pickup quote token');
  assert.ok(await page.evaluate(() => !!localStorage.getItem('skufnya:cart')));
  await page.waitForFunction(m => !document.body.innerText.includes(m), t('shop.checkingPricesAndDelivery'));
  await confirm.click();
  await page.waitForURL('**/checkout/success/**');
  assert.equal(createCalls.length, 2);
  assert.equal(createCalls[1].quoteToken, 'd'.repeat(64), 'Reviewed retry must use the refreshed quote token');
  assert.notEqual(createCalls[0].quoteToken, createCalls[1].quoteToken);
  assert.deepEqual(createCalls[0].items, createCalls[1].items);
  const lastOrder = await page.evaluate(() => JSON.parse(sessionStorage.getItem('skufnya:last-order')));
  assert.ok(lastOrder?.expiresAt > Date.now() && lastOrder.expiresAt <= Date.now() + 30 * 60 * 1000);
  assert.equal(await page.evaluate(() => localStorage.getItem('skufnya:last-order')), null);
  // Not even for a moment: the shop's clean-up would remove a copy before the line above could see it.
  assertNoPersonalDataWritten(await localWrites.writes(page), contact, 'After the confirmed order');
  const order = lastOrder.data;
  assert.equal(order.items.length, 2);
  assert.equal(order.items[0].variantId, selected.id);
  assert.equal(order.total, price(createCalls[1]).total);
  assert.equal(order.items[0].price, price(createCalls[1]).items[0].unitPrice);
  assert.ok(order.items[0].configurationSnapshot.color.name);
  assert.equal(order.items[0].configurationSnapshot.finishLabel, 'Монохромна версія', 'Display translation must not rewrite the backend historical snapshot');
  assert.equal(await page.evaluate(() => localStorage.getItem('skufnya:cart')), null);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('skufnya:checkout-draft')), null, 'Successful order clears its UI draft');
  assert.equal(createCalls[0].deliveryMethod, 'pickup');
  assert.equal(createCalls[0].paymentMethod, 'full-prepayment');
  assert.equal(createCalls[1].deliveryMethod, 'pickup');
  assert.equal(createCalls[1].paymentMethod, 'full-prepayment');
  check('Non-default variant, two resin colors, favorites/storage, cart quote, pickup, checkout 409/review/retry and saved snapshot');
  assert.deepEqual(serverOrders.at(-1), { userId: null, order: savedOrder }, 'Without a session the API saves a guest order');
  // The guest opens the request from the confirmation. The order belongs to no account: the account asks
  // for a sign-in, keeps the way back, and after it the API refuses the order to the account.
  await settleNetwork();
  await page.getByRole('link', { name: t('shop.viewRequest'), exact: true }).click();
  await page.waitForURL(u => u.pathname === localized('/login/'));
  await settleNetwork();
  assert.equal(new URL(page.url()).searchParams.get('returnTo'), `/profile/orders/details/?id=${savedOrder.id}`);
  loginFailure = false;
  await submitLogin();
  await page.waitForURL(u => u.pathname === localized('/profile/orders/details/') && u.searchParams.get('id') === savedOrder.id);
  await expectOrderClosed(savedOrder, savedOrder.id);
  check('Signed in after a guest checkout, the account refuses the guest order opened from its confirmation and shows nothing of it');
  for (const [path, heading] of [['/profile/', t('account.profile')], ['/profile/orders/', t('account.myOrders')], [`/profile/orders/details/?id=${accountOrder.id}`, accountOrder.number]]) {
    await goto(base + localized(path));
    await page.getByRole('heading', { name: heading, exact: true }).first().waitFor();
    await capture(path);
    await page.getByText(t('account.awaitingConfirmation'), { exact: true }).first().waitFor();
    const orderCopy = await page.locator('main').innerText();
    assert.match(orderCopy, routeLocale === 'en' ? /September/ : /вересня/, 'Order dates use the route locale');
    if (routeLocale === 'en') assert.doesNotMatch(orderCopy, /Монохромна версія|Очікує підтвердження|вересня/);
    assert.ok(orderCopy.includes(accountOrder.number), 'The account shows its own order on ' + path);
    for (const foreign of [savedOrder, otherOrder]) assert.ok(!orderCopy.includes(foreign.number), 'The account shows an order that is not its own on ' + path);
  }
  check('Profile order statuses, order dates and historical finish presentation use the route locale');
  await goto(base + localized('/profile/orders/'));
  await page.locator('main article').first().waitFor();
  assert.deepEqual(await page.locator('main article [class*="orderNumber"]').allInnerTexts(), [accountOrder.number], 'The account lists the orders placed in it, nothing else');
  const detailsLink = page.locator(`main a[href^="${localized('/profile/orders/details/')}"]`);
  await detailsLink.waitFor();
  assert.equal(await detailsLink.getAttribute('href'), localized(`/profile/orders/details/?id=${accountOrder.id}`));
  await detailsLink.hover();
  await settleNetwork();
  await detailsLink.click();
  await page.waitForURL(`**/profile/orders/details/?id=${accountOrder.id}`);
  await page.getByRole('heading', { name: accountOrder.number, exact: true }).waitFor();
  await settleNetwork();
  check('Profile order href, real Link navigation, details rendering and prefetch without 404');
  // Another customer's order, opened by its number in this account.
  await goto(base + localized(`/profile/orders/details/?id=${otherOrder.number}`));
  await expectOrderClosed(otherOrder, otherOrder.number);
  check('An account lists and opens only its own orders; another customer\'s order is refused by the API and shows nothing');
  await visit('/favorites/');
  assert.deepEqual(await page.locator('main article h3').allInnerTexts(), [resolveProductPresentation(product, routeLocale).title]);
  assert.equal(await page.evaluate(() => localStorage.getItem('skufnya:favorites')), '[]', 'A favorite confirmed by the account leaves the device');
  sessionUser = null;
  await visit('/favorites/');
  await page.getByText(t('favorites.signInToSee')).waitFor();
  assert.equal(await page.locator('main article').count(), 0, 'The list of an account needs its session');
  await expectSignInInsteadOf(`/profile/orders/details/?id=${accountOrder.id}`);
  assert.ok(!(await page.locator('body').innerText()).includes(accountOrder.number), 'The address of an order must not open it without a session');
  check('A favorite saved as a guest joins the account; without a session neither the account list nor an order is shown');
  // Another customer signs in on this device: their account lists their own order only, and the order of
  // the account signed in before is refused to them as well.
  await visit('/login/');
  await submitLogin(otherUser.email);
  await page.waitForURL(u => u.pathname.replace(/\/$/, '') === localized('/profile'));
  await page.getByRole('heading', { name: t('account.profile'), level: 1, exact: true }).waitFor();
  await visit('/profile/orders/');
  await page.locator('main article').first().waitFor();
  assert.deepEqual(await page.locator('main article [class*="orderNumber"]').allInnerTexts(), [otherOrder.number], 'Another account lists only its own orders');
  await goto(base + localized(`/profile/orders/details/?id=${accountOrder.id}`));
  await expectOrderClosed(accountOrder, accountOrder.id);
  check('Another customer on the same device sees only their own orders; the previous account\'s order is refused to them');
  await visit('/profile/settings/');
  await page.getByPlaceholder(t('account.enterYourFirstName'), { exact: true }).fill('Updated');
  await page.getByRole('button', { name: t('account.saveChanges'), exact: true }).click();
  await page.getByText(t('account.yourChangesHaveBeenSaved'), { exact: true }).waitFor();
  sessionUser = null; registerFailure = false;
  await visit('/register/');
  const successfulRegistration = page.getByRole('form', { name: t('auth.registrationForm') });
  await page.getByPlaceholder(t('auth.sakura'), { exact: true }).fill(newCustomer.firstName);
  await page.getByPlaceholder(t('auth.tanaka'), { exact: true }).fill(newCustomer.lastName);
  await page.getByPlaceholder('sakura@example.com').fill(newCustomer.email);
  await page.getByPlaceholder('sakura_collector').fill(newCustomer.username);
  await page.getByPlaceholder(t('auth.atLeast8Characters'), { exact: true }).fill('fixture-password');
  await page.getByPlaceholder(t('auth.repeatYourPassword'), { exact: true }).fill('fixture-password');
  await successfulRegistration.locator('label:has(input[type="checkbox"]) > span[aria-hidden="true"]').first().click();
  await successfulRegistration.locator('button[type="submit"]').click();
  await page.getByPlaceholder('123456').fill('123456');
  const answersBeforeRegistration = meAnswers.length;
  await successfulRegistration.locator('button[type="submit"]').click();
  await page.waitForURL(u => u.pathname.replace(/\/$/, '') === localized('/profile'));
  await page.getByRole('heading', { name: t('account.profile'), level: 1, exact: true }).waitFor();
  await settleNetwork();
  check('Successful fixture sign-in, registration and profile settings save retain locale and existing API payload contracts');
  // The registration made an account of its own (auth.ts creates the user from the form and signs it in): its session,
  // settings, orders and favourites are its own, and nothing of the accounts signed in on this device before shows.
  const foreign = [fixtureUser.email, fixtureUser.phone, otherUser.email, otherUser.phone, accountOrder.number, otherOrder.number];
  const expectNothingForeign = async (where) => {
    const shown = await page.locator('body').innerText();
    for (const value of foreign) assert.ok(!shown.includes(value), `The new account sees "${value}" on ${where}`);
  };
  assert.equal(await page.getByText(t('account.noOrdersYet'), { exact: true }).count(), 1, 'A new account has no latest order');
  await expectNothingForeign('/profile/');
  await visit('/profile/settings/');
  await page.getByRole('heading', { name: t('account.profileSettings'), level: 1, exact: true }).waitFor();
  const field = (placeholder) => page.getByPlaceholder(placeholder, { exact: true }).inputValue();
  assert.deepEqual(
    { firstName: await field(t('account.enterYourFirstName')), lastName: await field(t('account.enterYourLastName')), email: await field('name@example.com'), phone: await field('+380 XX XXX XX XX') },
    { firstName: newCustomer.firstName, lastName: newCustomer.lastName, email: newCustomer.email, phone: '' }, 'The settings show the new account');
  await expectNothingForeign('/profile/settings/');
  await visit('/profile/orders/');
  await page.getByText(t('account.noOrdersYet'), { exact: true }).waitFor();
  assert.equal(await page.locator('main article').count(), 0, 'A new account has no orders');
  await expectNothingForeign('/profile/orders/');
  await visit('/favorites/');
  await page.getByText(t('shop.emptyList'), { exact: true }).waitFor();
  assert.equal(await page.locator('main article').count(), 0, 'A new account has no favourites');
  await expectNothingForeign('/favorites/');
  assert.ok(registeredUser && ![fixtureUser.id, otherUser.id].includes(registeredUser.id), 'The API created a new account');
  assert.equal(sessionUser, registeredUser, 'The session is that of the new account');
  const answers = meAnswers.slice(answersBeforeRegistration);
  assert.ok(answers.length > 0 && answers.every((id) => id === registeredUser.id), '/auth/me answers with the new account: ' + JSON.stringify(answers));
  check('Registration creates an account of its own: /auth/me answers with it, and it gets no order, favourite or personal data of the accounts before it');
  sessionUser = null;
  await expectSignInInsteadOf('/profile/addresses/');
  for (const nextLocale of [target, routeLocale]) {
    await settleNetwork();
    await page.locator(`header a[hreflang="${nextLocale}"]`).first().click();
    await page.waitForURL(u => u.pathname === (nextLocale === 'en' ? '/en' : '') + '/login/');
    await settleNetwork();
    assert.equal(await page.locator('html').getAttribute('lang'), nextLocale);
    assert.equal(new URL(page.url()).searchParams.get('returnTo'), '/profile/addresses/', 'A change of language must keep the way back');
  }
  await page.getByRole('button', { name: t('auth.signInWithGoogle'), exact: true }).click();
  await settleNetwork();
  assert.deepEqual(oauthReturnPaths, [localized('/profile/addresses/')], 'Google sign-in returns to the same page and language');
  await submitLogin();
  await page.waitForURL(u => u.pathname === localized('/profile/addresses/'));
  const expectAddresses = async () => {
    await page.getByRole('heading', { name: t('account.addressHelp'), level: 1, exact: true }).waitFor();
    await page.getByText(t('account.addressHelpText'), { exact: true }).waitFor();
    await expectLocalizedPage('/profile/addresses/');
  };
  await expectAddresses();
  await visit('/profile/addresses/');
  await expectAddresses();
  check('Sign-in leads back to the address page in the chosen language; a customer sees it localized with current-locale links');
  const localWriteLog = await localWrites.writes(page);
  assertNoPersonalDataWritten(localWriteLog, { ...contact, password: 'fixture-password', accountEmail: fixtureUser.email, otherAccountEmail: otherUser.email, registeredAccountEmail: newCustomer.email }, 'At the end of the visit');
  check('No write to localStorage carried the order, the customer\'s data, a password or an account e-mail, also none removed again');
  assert.deepEqual(errors, []);
  // The only 404s are the API refusing orders that were not the asking account's own.
  const refusedOrders = [`/api/orders/my/${savedOrder.id}`, `/api/orders/my/${otherOrder.number}`, `/api/orders/my/${accountOrder.id}`];
  assert.deepEqual(httpErrors.filter(e => e.status === 404).map(e => new URL(e.url).pathname), refusedOrders, 'No profile or other prefetch 404 is allowed');
  assert.deepEqual(orderLookups.filter(lookup => !lookup.found), [
    { userId: fixtureUser.id, id: savedOrder.id, found: false }, { userId: fixtureUser.id, id: otherOrder.number, found: false }, { userId: otherUser.id, id: accountOrder.id, found: false }]);
  assert.deepEqual(guestAccountRequests, [], 'Without a session the browser must not ask for account data');
  assert.equal(favoritePosts, 1, 'A favorite joins the account once, however many pages and sign-ins follow');
  assert.ok(httpErrors.every(e =>
    (e.status === 400 && ['/api/orders/quote', '/api/auth/register'].includes(new URL(e.url).pathname)) ||
    (e.status === 401 && ['/api/auth/login', '/api/auth/me'].includes(new URL(e.url).pathname)) ||
    (e.status === 404 && refusedOrders.includes(new URL(e.url).pathname)) ||
    (e.status === 409 && new URL(e.url).pathname === '/api/orders')), JSON.stringify(httpErrors));
  assert.ok(consoleErrors.every(e => /Failed to load resource: the server responded with a status of (400|401|404|409)/.test(e)), JSON.stringify(consoleErrors));
  assert.equal(consoleErrors.filter(e => /status of 404/.test(e)).length, refusedOrders.length, 'Every 404 in the console is a refused order');
  check('No unexpected HTTP/console/page/hydration errors, including profile prefetch');
  const errorsBefore404 = errors.length;
  const consoleBefore404 = consoleErrors.length;
  const httpBefore404 = httpErrors.length;
  for (const invalidRoute of ['/de/', '/uk/', '/en/missing-stage2-route/', '/missing-stage2-route/', '/404.html']) {
    const response = await goto(base + invalidRoute); assert.equal(response.status(), invalidRoute === '/404.html' ? 200 : 404);
    await settleNetwork();
    assert.equal(await page.locator('html').getAttribute('lang'), 'uk', 'Global404 keeps the default document locale');
    await page.getByRole('heading', { name: '404', exact: true }).waitFor();
    const englishLink = page.locator('header a[hreflang="en"]').first();
    await englishLink.waitFor();
    const href = await englishLink.getAttribute('href');
    assert.equal(href, '/en/');
    await settleNetwork();
    await englishLink.click();
    await page.waitForURL(base + '/en/');
    await settleNetwork();
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    assert.equal(errors.length, errorsBefore404, 'An unmatched or reserved path must not crash the locale switcher');
  }
  assert.ok(consoleErrors.slice(consoleBefore404).every(message => /Failed to load resource: the server responded with a status of 404/.test(message)), JSON.stringify(consoleErrors.slice(consoleBefore404)));
  assert.ok(httpErrors.slice(httpBefore404).every(response => response.status === 404 && ['/de/', '/uk/', '/en/missing-stage2-route/', '/missing-stage2-route/'].includes(new URL(response.url).pathname)), JSON.stringify(httpErrors.slice(httpBefore404)));
  check('Global404 renders under reserved UK/DE and missing EN paths without locale-switcher or hydration exceptions');
  for (const payload of [...quoteCalls, ...createCalls, ...authCalls.map(c => c.body)]) {
    assert.equal('locale' in payload, false);
    assert.equal('shippingCountry' in payload, false);
    assert.equal('market' in payload, false);
    if ('currency' in payload) assert.equal(payload.currency, 'UAH');
  }
  const financial = { stored, quoteCalls, createCalls, order, shippingChecks };
  const orders = { saved: serverOrders.map(({ userId, order: { number } }) => ({ userId, number })), lookups: orderLookups };
  results.push({ passed: true, routeLocale, browserLocale, checks, captured, financial, orders, localStorageWriteKeys: writtenKeys(localWriteLog), authCalls, errors, consoleErrors, httpErrors });
  console.log(JSON.stringify({ passed: true, routeLocale, browserLocale, checks: checks.length }));
} catch (error) {
  const outputDirectory = process.env.SMOKE_OUTPUT ? path.dirname(process.env.SMOKE_OUTPUT) : '/tmp/skuf-stage2';
  fs.mkdirSync(outputDirectory, { recursive: true });
  await page.screenshot({ path: path.join(outputDirectory, `browser-${routeLocale}-${browserLocale}-failure.png`), fullPage: true }).catch(() => {});
  results.push({ passed: false, routeLocale, browserLocale, checks, error: error.stack, errors, consoleErrors, httpErrors, body: await page.locator('body').innerText().catch(() => '<unavailable>') });
  console.log(JSON.stringify({ passed: false, routeLocale, browserLocale, error: error.stack }));
} finally { await browser.close(); }
}
for (const browserLocale of browserLocales) for (const routeLocale of routeLocales) await run(routeLocale, browserLocale);
const passed = results.filter(r => r.passed);
if (passed.length > 1) {
  const comparable = result => ({ stored: result.financial.stored.map(({ id, variantId, productId, finish, colorSlug, price, quantity, currency }) => ({ id, variantId, productId, finish, colorSlug, price, quantity, currency })), quoteCalls: [...new Set(result.financial.quoteCalls.map(JSON.stringify))].sort(), createCalls: result.financial.createCalls, shippingChecks: result.financial.shippingChecks, items: result.financial.order.items, subtotal: result.financial.order.subtotal, deliveryPrice: result.financial.order.deliveryPrice, total: result.financial.order.total, currency: result.financial.order.currency });
  for (const result of passed.slice(1)) {
    try { assert.deepEqual(comparable(result), comparable(passed[0]), `Financial behavior differs in ${result.routeLocale}/${result.browserLocale}`); result.checks.push('Financial amounts, variants, colors, policy, pickup and quote/create payloads equal the other locale combinations'); }
    catch (error) { result.passed = false; result.error = error.stack; }
  }
}
const output = { passed: results.filter(r => r.passed).length, failed: results.filter(r => !r.passed).length, skipped: 0, mode: 'fixture', productionWrites: 0, results };
if (process.env.SMOKE_OUTPUT) fs.writeFileSync(process.env.SMOKE_OUTPUT, JSON.stringify(output, null, 2));
console.log(JSON.stringify({ passed: output.passed, failed: output.failed, skipped: 0, productionWrites: 0 }));
if (output.failed) process.exitCode = 1;
