// Local static export only. All API responses are fixtures that keep the API's own order rules; no production writes.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { getTranslator } from '../src/i18n/translate.ts';
import { STORAGE_OBSERVER_HTML, STORAGE_OBSERVER_PATH, assertNoPersonalDataWritten, observeLocalStorageWrites, writtenKeys } from './local-storage-writes.mjs';
const t = getTranslator('uk');
const snapshot = JSON.parse(fs.readFileSync(process.env.SMOKE_SNAPSHOT || '.next/cache/skufnya-build/catalog-snapshot.json', 'utf8'));
const product = snapshot.items.find((p) => !p.isAdult && p.variants.length > 1);
assert.ok(product, 'fixture needs a product with a non-default variant');
const selected = product.variants.find((v) => !v.isDefault);
const namePattern = (name) => new RegExp(name.trim().split(/\s+/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'));
const colors = [
  { id: 'test-pearl', slug: 'pearl', name: 'Перламутровий', hexColor: '#EEEEEE', priceDelta: 200, isInStock: true, sortOrder: 0 },
  { id: 'test-black', slug: 'black', name: 'Чорний', hexColor: '#111111', priceDelta: 100, isInStock: true, sortOrder: 1 },
];
const output = process.env.SMOKE_OUTPUT || '/tmp/skuf-stage1/browser.json';
let revision = 0; // the API's current prices; the test raises them as an administrator would
let createCalls = [];
let quoteCalls = [];
const createKeys = []; // the Idempotency-Key header of every order request
const quoteAnswers = []; // the API's answer to every quote request
// The API's saved orders: { key, hash, userId, order }.
const serverOrders = [];
let orderHold = null; // the test may hold the answer to the next saved order
const base = process.env.SMOKE_BASE || 'http://127.0.0.1:54330';
assert.equal(new URL(base).hostname, '127.0.0.1', 'fixture checkout smoke must run only on a local static server');
// The API's side of the account: one session cookie decides /auth/me and every account route.
let authenticated = false;
let accountFavorites = [];
let favoritePosts = 0;
const guestAccountRequests = [];
let savedOrder;
const fixtureUser = { id: 'smoke-user', firstName: 'Тестовий', lastName: 'Покупець', email: 'buyer@example.invalid', phone: '+380501112233', username: 'smoke', role: 'USER', createdAt: '2026-09-16T12:00:00.000Z' };
// What the customer types into the checkout: personal data of the order.
const contact = { fullName: 'Тестовий Покупець', email: 'buyer@example.com', phone: '+380501112233', address: 'Узгодити з менеджером' };
let localWrites; // every write to localStorage, seen from a second document of the shop's origin
let localWriteKeys = [];
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE });
const context = await browser.newContext({ locale: process.env.SMOKE_LOCALE || 'de-DE', viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
const errors = [];
const consoleErrors = [];
const checks = [];
page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
const captured = {};
const httpErrors = [];
page.on('response', r => { if (r.status() >= 400) { httpErrors.push({ url: r.url(), status: r.status() }); if (![401,409].includes(r.status())) console.log('HTTP ERROR', r.status(), r.url()); } });
async function capture(label) {
  await page.waitForLoadState('networkidle');
  captured[label] = await page.evaluate(() => ({
    lang: document.documentElement.lang,
    header: document.querySelector('header').innerText.replace(/\s+/g, ' ').trim(),
    footer: document.querySelector('footer').innerText.replace(/\s+/g, ' ').trim(),
    title: document.title,
    canonical: document.querySelector('link[rel=canonical]')?.href || null,
    controls: [...document.querySelectorAll('header [aria-label],footer [aria-label]')].map(n => n.getAttribute('aria-label')),
    links: [...document.querySelectorAll('header a,footer a')].map(n => n.getAttribute('href')),
  }));
  assert.equal(captured[label].lang, 'uk');
}
page.on('pageerror', (e) => { errors.push(e.message); console.log('PAGE ERROR', page.url(), e.message); });
const norm = (text) => text.replace(/\s+/g, ' ').trim();
/** The number of a price as the shop prints it. */
const amount = (text) => Number(text.replace(/\D/g, ''));
/** A price as the shop prints it (formatPrice), with plain spaces. */
const money = (value) => norm(new Intl.NumberFormat('uk-UA', { style: 'currency', currencyDisplay: 'narrowSymbol', currency: 'UAH', minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(value));
async function until(condition, message) {
  const deadline = Date.now() + 15000;
  while (!condition()) { assert.ok(Date.now() < deadline, message); await page.waitForTimeout(50); }
}
/**
 * Since 2026-10-29 the order and the customer's data live in the tab's sessionStorage only. They are not in
 * localStorage, and no write put them there, not even one the shop's clean-up removed a moment later.
 */
async function expectNoOrderDataInLocalStorage(moment) {
  const local = await page.evaluate(() => ({ ...localStorage }));
  assert.equal(local['skufnya:last-order'], undefined, moment + ': the last order is not kept in localStorage');
  assert.equal(local['skufnya:orders'], undefined, moment + ': no order list in localStorage');
  const text = JSON.stringify(local);
  for (const [field, value] of Object.entries(contact)) assert.ok(!text.includes(value), `${moment}: localStorage holds the customer's ${field}`);
  const writes = await localWrites.writes(page);
  assertNoPersonalDataWritten(writes, contact, moment);
  localWriteKeys = writtenKeys(writes);
}
function price(body, at = revision) {
  const items = body.items.map((line) => {
    const variant = product.variants.find((v) => v.id === line.variantId);
    assert.ok(variant, 'checkout sent an actual variant id');
    assert.equal(line.productId, product.id);
    assert.equal(line.finish, 'MONO');
    assert.equal('price' in line, false);
    const color = colors.find((c) => c.slug === line.colorSlug);
    assert.ok(color, 'checkout sent structured colorSlug');
    const delta = color.priceDelta + at * 50;
    return { variantId: variant.id, productId: product.id, title: product.title, variantName: variant.name, sku: variant.sku, imageUrl: null, currency: 'UAH', unitPrice: variant.price + delta, qty: line.qty, totalPrice: (variant.price + delta) * line.qty,
      configurationSnapshot: { version: 1, finish: 'MONO', finishLabel: 'Монохромна версія', color: { ...color, priceDelta: delta }, baseUnitPrice: variant.price, finishPriceDelta: 0, currency: 'UAH' } };
  });
  const subtotal = items.reduce((sum, item) => sum + item.totalPrice, 0);
  const deliveryPrice = body.deliveryMethod === 'pickup' || subtotal >= 1500 ? 0 : 120;
  const total = subtotal + deliveryPrice;
  // As in the API (order-pricing.ts): the token stands for the whole calculation, delivery method included.
  const quoteToken = createHash('sha256').update(JSON.stringify({ items, currency: 'UAH', subtotal, deliveryPrice, total, deliveryMethod: body.deliveryMethod })).digest('hex');
  return { items, quoteToken, subtotal, deliveryPrice, total, currency: 'UAH', shippingPolicy: { currency: 'UAH', freeDeliveryThreshold: 1500, deliveryPrice: 120 } };
}
await context.route('**/*', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  if (url.hostname === '127.0.0.1') return url.pathname === STORAGE_OBSERVER_PATH ? route.fulfill({ contentType: 'text/html', body: STORAGE_OBSERVER_HTML }) : route.continue();
  if (request.resourceType() === 'image') return route.fulfill({ contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aE1sAAAAASUVORK5CYII=', 'base64') });
  if (url.hostname !== 'api.skufnya.com') throw new Error('Unexpected external request: ' + url);
  const path = url.pathname;
  const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const unauthorized = () => json({ error: 'UNAUTHORIZED', message: 'Unauthorized' }, 401);
  if (path === '/api/shipping/policy') return json({ currency: 'UAH', freeDeliveryThreshold: 1500, deliveryPrice: 120 });
  if (path === '/api/catalog/resin-colors') return json({ items: colors });
  if (path === '/api/catalog/products/home') return json({ items: [product] });
  if (path === '/api/catalog/products') return json({ items: [product], meta: { page: 1, pageCount: 1, total: 1, limit: 24 } });
  if (path === '/api/catalog/products/' + product.slug) return json(product);
  if (path === '/api/catalog/categories') return json({ items: [] });
  if (path === '/api/orders/quote') { const body = request.postDataJSON(); quoteCalls.push(body); const quote = price(body); quoteAnswers.push(quote); return json({ quote }); }
  if (path === '/api/orders' && request.method() === 'POST') {
    const body = request.postDataJSON();
    const key = request.headers()['idempotency-key'];
    createCalls.push(body);
    createKeys.push(key ?? null);
    // The API's order rules, in its order (orders.ts): a known key gets its own order back,
    // a total that is no longer true is refused, anything else becomes one new order.
    if (key !== undefined && !/^[a-zA-Z0-9_-]{16,100}$/.test(key)) return json({ error: 'INVALID_IDEMPOTENCY_KEY', message: 'Invalid idempotency key' }, 400);
    const userId = authenticated ? fixtureUser.id : null;
    const hash = JSON.stringify({ userId, body });
    const known = key && serverOrders.find((saved) => saved.key === key);
    if (known) return known.hash === hash ? json({ order: known.order }, 201) : json({ error: 'IDEMPOTENCY_CONFLICT', message: 'This key was already used for another order' }, 409);
    const quote = price(body);
    if (body.quoteToken && body.quoteToken !== quote.quoteToken) {
      return json({ error: 'ORDER_PRICE_CHANGED', message: 'Ціна або конфігурація змінилася. Перевірте оновлене замовлення та підтвердьте його ще раз.', details: { quote } }, 409);
    }
    savedOrder = { id: 'browser-order', number: 'SKF-BROWSER-TEST', status: 'pending', createdAt: '2026-09-16T12:00:00.000Z', currency: quote.currency, subtotal: quote.subtotal, deliveryPrice: quote.deliveryPrice, total: quote.total,
      customer: { fullName: body.fullName, email: body.email, phone: body.phone, city: body.city, address: body.address, deliveryMethod: body.deliveryMethod, paymentMethod: body.paymentMethod, contactMethod: null, contactValue: null, comment: body.comment ?? '' },
      items: quote.items.map((item, index) => ({ id: `line-${index}`, productId: item.productId, variantId: item.variantId, slug: product.slug, name: item.title, subtitle: item.variantName, imageUrl: null, series: null, price: item.unitPrice, quantity: item.qty, currency: item.currency, configurationSnapshot: item.configurationSnapshot })) };
    serverOrders.push({ key: key ?? null, hash, userId, order: savedOrder });
    // The order exists from here on, but the shop learns it only from the answer.
    if (orderHold) { const hold = orderHold; orderHold = null; await hold; }
    return json({ order: savedOrder }, 201);
  }
  if (path === '/api/auth/login' && request.method() === 'POST') { authenticated = true; return json({ user: fixtureUser }); }
  // The API tells a guest 401 on /auth/me and on every account route, never 200 without a user.
  if (path === '/api/auth/me') return authenticated ? json({ user: fixtureUser }) : unauthorized();
  if (/^\/api\/(account|orders\/my)(\/|$)/.test(path) && !authenticated) { guestAccountRequests.push(request.method() + ' ' + path); return unauthorized(); }
  if (path === '/api/account/favorites' && request.method() === 'GET') return json({ items: accountFavorites });
  if (path === '/api/account/favorites/' + product.id && request.method() === 'POST') {
    favoritePosts += 1;
    accountFavorites = [{ ...product, id: 'smoke-favorite', productId: product.id, createdAt: '2026-09-16T12:00:00.000Z' }];
    return json({ wished: true, item: accountFavorites[0] });
  }
  // An account lists only the orders placed in it (orders.ts filters by the session's user).
  const mine = serverOrders.filter((saved) => saved.userId === fixtureUser.id).map((saved) => saved.order);
  if (path === '/api/orders/my') return json({ items: mine, meta: { page: 1, limit: 20, total: mine.length, pageCount: mine.length ? 1 : 0 } });
  if (path.startsWith('/api/orders/my/')) {
    const id = decodeURIComponent(path.slice('/api/orders/my/'.length));
    const order = mine.find((item) => item.id === id || item.number === id);
    return order ? json({ order }) : json({ error: 'NOT_FOUND', message: 'Order not found' }, 404);
  }
  if (path.includes('/analytics')) return json({ ok: true });
  throw new Error('Unexpected API request: ' + request.method() + ' ' + path);
});
try {
  localWrites = await observeLocalStorageWrites(context, base);
  await page.goto(base + '/');
  await capture('home');
  assert.match(captured.home.header, /Безкоштовна доставка від 1\s?500\s?₴/i);
  await page.getByRole('button', { name: 'Пошук', exact: true }).first().click();
  await page.getByPlaceholder('Знайти фігурку, серію або бренд...').fill('figure');
  await page.getByRole('button', { name: 'Шукати', exact: true }).first().click();
  await page.waitForURL('**/catalog/**');
  assert.equal(new URL(page.url()).searchParams.get('q'), 'figure');
  await capture('catalog');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Відкрити меню' }).click();
  await page.getByRole('dialog', { name: 'Мобільна навігація' }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Закрити меню' }).click();
  await page.setViewportSize({ width: 1440, height: 1000 });
  checks.push('Header search, desktop/mobile navigation, live policy, Footer and uk language');
  await page.goto(`${base}/product/${product.slug}/`);
  await capture('product');
  await page.getByRole('button', { name: 'Додати до обраного', exact: true }).click();
  await page.waitForFunction(() => localStorage.getItem('skufnya:favorites') !== null);
  const favoritesBefore = await page.evaluate(() => localStorage.getItem('skufnya:favorites'));
  assert.ok(favoritesBefore);
  await page.goto(base + '/favorites/');
  // The saved list itself: the recommendations below it are not part of it.
  await page.locator('main').getByRole('heading', { name: product.title, exact: true }).first().waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('skufnya:favorites')), favoritesBefore);
  await capture('favorites');
  await page.goto(`${base}/product/${product.slug}/`);
  await page.getByRole('button', { name: namePattern(selected.name) }).first().click();
  await page.getByRole('button', { name: /Перламутровий/ }).click();
  await page.getByRole('button', { name: /Додати до кошика/ }).click();
  await page.getByRole('button', { name: /Чорний/ }).click();
  // The page prices the chosen variant and colour; the cart keeps that price only until the API answers.
  await page.waitForFunction(expected => Number(document.querySelector('main [class*="priceMain"]')?.innerText.replace(/\D/g, '')) === expected, selected.price + 100);
  // Two of one colour: the line, the quote and the order must all count both.
  await page.getByRole('button', { name: t('shop.increaseQuantity'), exact: true }).click();
  await page.getByRole('button', { name: /Додано до кошика|Додати до кошика/ }).click();
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('skufnya:cart')));
  assert.equal(stored.length, 2);
  assert.ok(stored.every((line) => line.variantId === selected.id && line.finish === 'MONO'));
  assert.deepEqual(new Set(stored.map((line) => line.colorSlug)), new Set(['pearl', 'black']));
  assert.equal(new Set(stored.map((line) => line.id)).size, 2, 'Each colour is a cart line of its own');
  assert.deepEqual(Object.fromEntries(stored.map((line) => [line.colorSlug, [line.quantity, line.price]])), { pearl: [1, selected.price + 200], black: [2, selected.price + 100] });
  const cartQuote = page.waitForResponse((response) => response.url().endsWith('/api/orders/quote'));
  await page.goto(`${base}/cart/`);
  await cartQuote;
  await page.waitForFunction(() => document.body.innerText.includes('Підсумок кошика') && !document.body.innerText.includes('Перевіряємо ціни та доставку'));
  await capture('cart');
  assert.ok(quoteCalls.length);
  assert.equal(await page.locator('[aria-disabled="true"]').count(), 0);
  // The cart asks the API about exactly its lines, without prices, and shows what the API calculated.
  assert.deepEqual(quoteCalls.at(-1).items.map((line) => [line.variantId, line.colorSlug, line.qty]), stored.map((line) => [line.variantId, line.colorSlug, line.quantity]));
  const cartPriced = quoteAnswers.at(-1);
  const cartRows = page.locator('main [class*="_cartItem__"]');
  assert.equal(await cartRows.count(), cartPriced.items.length);
  for (const [index, line] of cartPriced.items.entries()) {
    const row = cartRows.nth(index);
    assert.equal(amount(await row.locator('[class*="cartItemPriceVal"]').innerText()), line.unitPrice);
    assert.equal(Number(await row.locator('[class*="qtyValue"]').innerText()), line.qty);
    assert.equal(amount(await row.locator('[class*="cartItemSubtotalVal"]').innerText()), line.totalPrice);
  }
  const cartSummary = page.locator('main [class*="summaryCard"]').first();
  assert.equal(amount(await cartSummary.locator('[class*="summaryLineVal"]').first().innerText()), cartPriced.subtotal);
  assert.equal(amount(await cartSummary.locator('[class*="summaryTotalVal"]').innerText()), cartPriced.total);
  checks.push('Two colours of one variant are separate lines; the cart shows the API calculation of every price, quantity, line sum and total');
  // The customer signs in before confirming, so the API places the order in their account.
  await page.goto(base + '/login/?returnTo=%2Fcheckout%2F');
  await page.locator('input[name="email"]').fill(fixtureUser.email);
  await page.locator('input[name="password"]').fill('fixture-password');
  await page.locator('form:has(input[name="email"]) button[type="submit"]').click();
  await page.waitForURL((u) => u.pathname.replace(/\/$/, '') === '/checkout');
  await page.locator(`header a[aria-label="${t('nav.personalAccount')}"][href="/profile/"]`).first().waitFor();
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('skufnya:cart'))), stored, 'Signing in keeps the cart');
  await page.getByRole('radio', { name: /Самовивіз/ }).check();
  await page.getByPlaceholder('Наприклад, Михайло Петренко').fill(contact.fullName);
  await page.getByPlaceholder('name@example.com').fill(contact.email);
  await page.getByPlaceholder('+380 00 000 00 00').fill(contact.phone);
  await page.getByPlaceholder('Київ').fill('Київ');
  await page.getByPlaceholder('Наприклад, узгодити з менеджером').fill(contact.address);
  await capture('checkout');
  const reviewed = quoteAnswers.at(-1);
  assert.equal(quoteCalls.at(-1).deliveryMethod, 'pickup', 'The customer looks at the pickup total');
  assert.equal(amount(await page.locator('main [class*="grandTotal"] strong').innerText()), reviewed.total);
  const cartBeforeOrder = await page.evaluate(() => localStorage.getItem('skufnya:cart'));
  // The catalogue price changes after the customer has seen the total.
  revision = 1;
  const confirm = page.getByRole('button', { name: 'Підтвердити замовлення' });
  await confirm.click();
  await page.getByText('Ціни змінилися. Перевірте оновлену суму й підтвердьте замовлення ще раз.').waitFor();
  assert.equal(createCalls.length, 1);
  assert.equal(createCalls[0].quoteToken, reviewed.quoteToken, 'The order carries the total the customer has seen');
  assert.equal(serverOrders.length, 0, 'A total that is no longer true creates no order');
  assert.ok(await page.evaluate(() => !!localStorage.getItem('skufnya:cart')));
  assert.equal(await page.evaluate(() => localStorage.getItem('skufnya:cart')), cartBeforeOrder, 'The refused order leaves the cart as it was');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('skufnya:last-order')), null, 'No confirmation without an order');
  assert.equal(new URL(page.url()).pathname, '/checkout/');
  await expectNoOrderDataInLocalStorage('After the refused order');
  await page.waitForFunction(() => !document.body.innerText.includes('Перевіряємо ціни та доставку'));
  // The customer sees the API's new calculation, the old and the new total, and confirms the new one.
  const repriced = quoteAnswers.at(-1);
  assert.equal(quoteCalls.at(-1).deliveryMethod, 'pickup');
  assert.notEqual(repriced.quoteToken, reviewed.quoteToken);
  assert.ok(repriced.total > reviewed.total, 'The new total holds the new price');
  const problem = norm(await page.locator('main [role="alert"]').filter({ hasText: t('errors.quoteChanged') }).innerText());
  assert.ok(problem.includes(norm(t('checkout.priceChanged', { before: money(reviewed.total), after: money(repriced.total) }))), problem);
  assert.ok(!(await page.locator('body').innerText()).includes('Ціна або конфігурація змінилася'), 'The API message is not shown as it is');
  assert.equal(norm(await confirm.innerText()), norm(t('checkout.confirmTotal', { total: money(repriced.total) })));
  assert.equal(amount(await page.locator('main [class*="grandTotal"] strong').innerText()), repriced.total);
  // The API saves the reviewed order, and its answer is held: until it arrives nothing may count as placed.
  let releaseOrder;
  orderHold = new Promise((resolve) => { releaseOrder = resolve; });
  await confirm.click();
  await until(() => serverOrders.length === 1, 'The reviewed order did not reach the API');
  assert.equal(new URL(page.url()).pathname, '/checkout/', 'No success page before the answer');
  assert.equal(await page.evaluate(() => localStorage.getItem('skufnya:cart')), cartBeforeOrder, 'The cart stays until the API has confirmed the order');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('skufnya:last-order')), null, 'No confirmation before the answer');
  releaseOrder();
  await page.waitForURL('**/checkout/success/**');
  assert.equal(createCalls.length, 2);
  assert.equal(createCalls[1].quoteToken, repriced.quoteToken, 'The retry confirms the total shown after the change');
  assert.deepEqual(createCalls[1].items, createCalls[0].items, 'The retry orders the same lines');
  assert.match(createKeys[0] ?? '', /^[a-zA-Z0-9_-]{16,100}$/, 'Every order request has an idempotency key');
  assert.equal(createKeys[1], createKeys[0], 'The attempt keeps its key until the API confirms an order');
  assert.equal(serverOrders.length, 1, 'Two requests, one order');
  assert.equal(serverOrders[0].userId, fixtureUser.id, 'The order belongs to the signed-in customer');
  const lastOrder = await page.evaluate(() => JSON.parse(sessionStorage.getItem('skufnya:last-order')));
  assert.ok(lastOrder && 'data' in lastOrder && Number.isFinite(lastOrder.expiresAt), 'The confirmation is kept in sessionStorage as {data, expiresAt}');
  assert.ok(lastOrder.expiresAt > Date.now() && lastOrder.expiresAt <= Date.now() + 30 * 60 * 1000, 'The confirmation expires within 30 minutes');
  const order = lastOrder.data;
  assert.equal(order.items.length, 2);
  assert.equal(order.items[0].variantId, selected.id);
  assert.equal(order.total, price(createCalls[1]).total);
  assert.equal(order.items[0].price, price(createCalls[1]).items[0].unitPrice);
  assert.ok(order.items[0].configurationSnapshot.color.name);
  // The confirmation is the API's order, not the cart: its number, every line and every sum.
  assert.deepEqual([order.id, order.number, order.subtotal, order.deliveryPrice, order.total], [savedOrder.id, savedOrder.number, savedOrder.subtotal, savedOrder.deliveryPrice, savedOrder.total]);
  assert.equal(order.total, repriced.total, 'The order costs what the customer confirmed');
  assert.deepEqual(order.items.map((item) => [item.variantId, item.colorSlug, item.quantity, item.price]), savedOrder.items.map((item) => [item.variantId, item.configurationSnapshot.color.slug, item.quantity, item.price]));
  assert.equal(order.customer.email, contact.email, 'The tab keeps the contact details of its confirmation');
  assert.equal(await page.evaluate(() => localStorage.getItem('skufnya:cart')), null);
  await expectNoOrderDataInLocalStorage('After the confirmed order');
  assert.equal(await page.evaluate(() => localStorage.getItem('skufnya:pending-order-key')), null, 'A confirmed order ends its attempt');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('skufnya:checkout-draft')), null, 'A confirmed order clears its draft');
  await page.getByText(savedOrder.number, { exact: true }).first().waitFor();
  const shown = (await page.locator('main [class*="infoValue"]').allInnerTexts()).map(norm);
  assert.ok(shown.includes(savedOrder.number) && shown.includes(money(savedOrder.total)), JSON.stringify(shown));
  checks.push('Non-default variant, two resin colors, favorites/storage, cart quote, pickup, checkout 409/review/retry and saved snapshot');
  checks.push('The API refuses the outdated total and creates nothing; old and new totals are shown; the cart stays until the confirmed answer; the retry keeps its key and makes one order');
  checks.push('The confirmation is the API order in sessionStorage as {data, expiresAt} for at most 30 minutes; localStorage holds no order or contact data, and no write ever put them there, also none removed again');
  // The customer has been signed in since the checkout: the account lists the order placed in it.
  for (const [path, heading] of [['/profile/', 'Профіль'], ['/profile/orders/', 'Мої замовлення'], ['/profile/orders/details/?id=browser-order', savedOrder.number]]) {
    await page.goto(base + path);
    await page.getByRole('heading', { name: heading, exact: true }).first().waitFor();
    await capture(path);
  }
  await page.goto(base + '/profile/orders/');
  const detailsLink = page.locator('main a[href^="/profile/orders/details/"]');
  await detailsLink.waitFor();
  assert.equal(await detailsLink.getAttribute('href'), '/profile/orders/details/?id=browser-order');
  await detailsLink.hover();
  await page.waitForLoadState('networkidle');
  await detailsLink.click();
  await page.waitForURL('**/profile/orders/details/?id=browser-order');
  await page.getByRole('heading', { name: savedOrder.number, exact: true }).waitFor();
  await page.waitForLoadState('networkidle');
  // The account shows the order as the API saved it.
  assert.deepEqual((await page.locator('main [class*="itemMeta"]').allInnerTexts()).map(norm), savedOrder.items.map((item) => norm(`${item.quantity} × ${money(item.price)}`)));
  assert.equal(amount(await page.locator('main [class*="summaryTotal"] span').last().innerText()), savedOrder.total);
  checks.push('Profile order href, real Link navigation, details rendering and prefetch without 404');
  await expectNoOrderDataInLocalStorage('After the account pages');
  checks.push('The account pages wrote no order or contact data to localStorage either');
  assert.deepEqual(errors, []);
  assert.equal(httpErrors.filter(e => e.status === 404).length, 0, 'No profile or other prefetch 404 is allowed');
  assert.deepEqual(guestAccountRequests, [], 'Without a session the browser must not ask for account data');
  assert.equal(favoritePosts, 1, 'The favourite saved as a guest joins the account once');
  assert.equal(await page.evaluate(() => localStorage.getItem('skufnya:favorites')), '[]', 'The favourite leaves the device once the account has it');
  assert.ok(httpErrors.every(e =>
    (e.status === 401 && new URL(e.url).pathname === '/api/auth/me') ||
    (e.status === 409 && new URL(e.url).pathname === '/api/orders')), JSON.stringify(httpErrors));
  assert.equal(httpErrors.filter(e => e.status === 409).length, 1, 'Only the outdated total is refused');
  assert.ok(consoleErrors.every(e => /Failed to load resource: the server responded with a status of (401|409)/.test(e)), JSON.stringify(consoleErrors));
  checks.push('No unexpected HTTP/console/page/hydration errors, including profile prefetch');
  checks.push('One session answers /auth/me and the account; a guest asks for no account data; the guest favourite moves to the account once');
  for (const payload of [...quoteCalls, ...createCalls]) {
    assert.equal('locale' in payload, false);
    assert.equal('shippingCountry' in payload, false);
    assert.equal('market' in payload, false);
    if ('currency' in payload) assert.equal(payload.currency, 'UAH');
  }
  // Render evidence and exact financial payloads can be compared across baseline/candidate.
  fs.mkdirSync(dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify({ passed: true, browserLocale: process.env.SMOKE_LOCALE || 'de-DE', mode: 'fixture', productionWrites: 0, checks, captured, stored, quoteCalls, quoteAnswers, createCalls, createKeys, serverOrders: serverOrders.length, order, lastOrderExpiresAt: lastOrder.expiresAt, localStorageWriteKeys: localWriteKeys, favoritePosts, guestAccountRequests, errors, consoleErrors, httpErrors }, null, 2));
  console.log('PASS: product selection → distinct cart lines → server quote → stale-price rejection → reviewed retry → authoritative confirmation');
} catch (error) {
  fs.mkdirSync(dirname(output), { recursive: true });
  await page.screenshot({ path: join(dirname(output), 'browser-stage1-failure.png'), fullPage: true }).catch(() => {});
  fs.writeFileSync(join(dirname(output), 'browser-stage1-failure.txt'), await page.locator('body').innerText().catch(() => '<unavailable>'));
  throw error;
} finally { await browser.close(); }
