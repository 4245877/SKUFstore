// Local exported pages with fixture API only. No requests reach production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolveProductPresentation } from '../src/i18n/catalog-policy.ts';
import { getTranslator } from '../src/i18n/translate.ts';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const results = [];
const browserLocales = process.env.SMOKE_LOCALE ? [process.env.SMOKE_LOCALE] : ['uk-UA', 'en-US'];
const routeLocales = process.env.SMOKE_ROUTE_LOCALE ? [process.env.SMOKE_ROUTE_LOCALE] : ['uk', 'en'];
const base = process.env.SMOKE_BASE || 'http://127.0.0.1:54332';
assert.equal(new URL(base).hostname, '127.0.0.1');
const snapshot = JSON.parse(fs.readFileSync(process.env.SMOKE_SNAPSHOT || '.next/cache/skufnya-build/catalog-snapshot.json', 'utf8'));
const range = snapshot.items.find(p => !p.isAdult && p.pricing?.hasPriceRange);
const single = snapshot.items.find(p => !p.isAdult && !p.pricing?.hasPriceRange);
assert.ok(range && single);
const legacy = { ...snapshot.items.find(p => !p.isAdult && p.id !== range.id && p.id !== single.id), pricing: undefined };
const products = [range, single, legacy];
// Saved on this device by an earlier release and missing from the account. Today's catalogue gives it a price range.
const extra = snapshot.items.find(p => !p.isAdult && p.pricing?.hasPriceRange && !products.some(known => known.id === p.id));
assert.ok(extra);
const resinColors = snapshot.resinColors || [];
const customer = { id: 'price-user', username: 'price', email: 'price@example.invalid', role: 'USER', createdAt: '2026-09-17T00:00:00Z' };
const accountFavorites = products.map(p => ({ ...p, productId: p.id, createdAt: '2026-09-17T00:00:00Z' }));
async function run(routeLocale, browserLocale) {
const t = getTranslator(routeLocale);
const titleFor = product => resolveProductPresentation(product, routeLocale).title;
const localized = path => routeLocale === 'en' ? '/en' + path : path;
const m = routeLocale === 'en' ? { from: 'from ', favorite: 'Add to favorites', list: 'List' } : { from: 'від ', favorite: 'Додати до обраного', list: 'Список' };
let signedIn = false; // the API's session cookie: the sign-in form sets it, the API may end it
const apiCalls = [], unexpected = [];
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE });
const context = await browser.newContext({ locale: browserLocale, viewport: { width: 1440, height: 1000 } });
await context.route('**/*', async route => {
  const request = route.request(), url = new URL(request.url());
  if (url.hostname === '127.0.0.1') return route.continue();
  const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  if (request.resourceType() === 'image') return route.fulfill({ contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aE1sAAAAASUVORK5CYII=', 'base64') });
  assert.equal(url.hostname, 'api.skufnya.com', 'Unexpected external request');
  apiCalls.push({ method: request.method(), path: url.pathname, signedIn });
  if (url.pathname === '/api/shipping/policy') return json({ currency: 'UAH', freeDeliveryThreshold: 1500, deliveryPrice: 120 });
  if (url.pathname === '/api/catalog/products/home') return json({ items: products });
  if (url.pathname === '/api/catalog/products') return json({ items: products, meta: { page: 1, pageCount: 1, total: 3, limit: 24 } });
  if (url.pathname === '/api/catalog/categories') return json({ items: [] });
  if (url.pathname === '/api/catalog/resin-colors') return json({ items: resinColors });
  const detail = [...products, extra].find(product => url.pathname === '/api/catalog/products/' + product.slug);
  if (detail) return json(detail);
  if (url.pathname === '/api/auth/login' && request.method() === 'POST') { signedIn = true; return json({ user: customer }); }
  // As the API answers: one session decides /auth/me and the account's favourites; without it both are 401.
  if (request.method() === 'GET' && ['/api/auth/me', '/api/account/favorites'].includes(url.pathname)) {
    if (!signedIn) return json({ error: 'UNAUTHORIZED', message: 'Unauthorized' }, 401);
    return json(url.pathname === '/api/auth/me' ? { user: customer } : { items: accountFavorites });
  }
  if (url.pathname.includes('/analytics')) return json({ ok: true });
  // Nothing else belongs to this scenario, account writes included: no convenient 401 for them.
  unexpected.push(request.method() + ' ' + url.pathname);
  return json({ error: 'UNEXPECTED_FIXTURE_REQUEST' }, 501);
});
const page = await context.newPage();
const errors = [], httpErrors = [], unexpectedConsole = [], checks = [];
page.on('pageerror', e => errors.push(e.message));
// A guest's session check is the only request the API may refuse here.
const isGuestCheck = (status, address) => status === 401 && new URL(address).pathname === '/api/auth/me';
page.on('response', r => { if (r.status() >= 400 && !isGuestCheck(r.status(), r.url())) httpErrors.push({ url: r.url(), status: r.status() }); });
page.on('console', message => {
  if (message.type() !== 'error' && !/hydration|#418/i.test(message.text())) return;
  if (/Failed to load resource.*401/.test(message.text()) && isGuestCheck(401, message.location().url)) return;
  unexpectedConsole.push(message.text());
});
const normalized = s => s.replace(/\s/g, ' ');
const amount = s => Number(s.replace(/\D/g, ''));
/** Neither a broken number nor an empty price may reach the page. Cards print UAH as грн, product pages as ₴. */
function validPrice(value) {
  assert.doesNotMatch(value, /NaN|Infinity|undefined|null/, value);
  assert.match(value, /\d.*(₴|грн)/, value);
}
async function label(node, p) {
  const value = normalized(await node.innerText());
  assert.equal(value.startsWith(m.from), p.pricing?.hasPriceRange === true, `${p.title}: ${value}`);
  assert.ok(value.includes(normalized(p.priceFrom.toLocaleString('uk-UA'))), value);
  assert.equal(amount(value), p.priceFrom, value);
  validPrice(value);
}
async function go(path) { await page.goto(base + localized(path)); await page.waitForLoadState('networkidle'); }
async function reload() { await page.reload(); await page.waitForLoadState('networkidle'); }
const favoriteList = () => page.locator(`main [role="list"][aria-label="${t('shop.favoriteFigures')}"]`);
const favoriteCard = p => favoriteList().locator('article').filter({ has: page.getByRole('heading', { name: titleFor(p), exact: true }) });
/** The saved list itself must hold exactly these products: the recommendations below it do not count. */
async function expectFavorites(expected) {
  for (const p of expected) await favoriteCard(p).waitFor();
  assert.equal(await favoriteList().locator('article').count(), expected.length, 'The list must hold nothing but ' + expected.map(titleFor).join(', '));
  for (const p of expected) await label(favoriteCard(p).locator('[class*="_cardPrice__"], [class*="_listCardPrice__"]'), p);
}
/** Everything a saved card says, to compare before and after a reload. */
const cardTexts = async () => (await favoriteList().locator('article').allInnerTexts()).map(s => s.replace(/\s+/g, ' ').trim()).sort();
/** The header must agree with the list on who is looking. */
const expectSignedIn = state => page.locator(`header a[aria-label="${t('nav.personalAccount')}"][href="${localized(state ? '/profile/' : '/login/')}"]`).first().waitFor();
const readFavorites = () => page.evaluate(() => JSON.parse(localStorage.getItem('skufnya:favorites') || '[]'));
async function expectDeviceFavorites(expected, message) {
  const deadline = Date.now() + 10000;
  for (;;) {
    const actual = await readFavorites();
    try { assert.deepEqual(actual, expected, message); return; } catch (error) { if (Date.now() > deadline) throw error; }
    await page.waitForTimeout(100);
  }
}
/** A product page prices one configuration, the default variant in the default colour: exactly, without від/from. */
async function productPrice(p) {
  const variant = p.variants.find(v => v.isDefault) ?? p.variants[0];
  const colorSlug = p.attributes?.merchant?.defaultColorSlug || (resinColors.find(c => c.isInStock) ?? resinColors[0])?.slug;
  const expected = variant.price + (resinColors.find(c => c.slug === colorSlug)?.priceDelta ?? 0);
  const value = normalized(await page.locator('main [class*="_priceMain__"]').first().innerText());
  assert.equal(amount(value), expected, `${p.title}: ${value}`);
  assert.doesNotMatch(value, /від|from/i, value);
  validPrice(value);
}
try {
  await go('/');
  for (const p of products) {
    const card = page.locator('main a').filter({ has: page.getByRole('heading', { name: titleFor(p), exact: true }) }).first();
    await label(card.locator('[class*="_cardPrice__"]'), p);
  }
  checks.push('home: range, single, legacy DTO');
  await go('/catalog/');
  for (const p of products) {
    const card = page.locator('article').filter({ hasText: titleFor(p) });
    await label(card.locator('[class*="_cardPrice__"]'), p);
    if (p !== legacy) await card.getByRole('button', { name: m.favorite, exact: true }).click();
  }
  const storage = await page.evaluate(() => localStorage.getItem('skufnya:favorites'));
  assert.equal(JSON.parse(storage).find(p => p.productId === range.id).hasPriceRange, true);
  assert.equal(JSON.parse(storage).find(p => p.productId === single.id).hasPriceRange, false);
  checks.push('catalog: range, single, fallback; guest snapshot retains range');
  await go('/favorites/'); await expectFavorites([range, single]);
  const guestTexts = await cardTexts();
  await page.getByRole('button', { name: m.list, exact: true }).click(); await expectFavorites([range, single]);
  await reload(); await expectFavorites([range, single]);
  assert.deepEqual(await cardTexts(), guestTexts, 'A reload keeps every price and detail of the saved cards');
  assert.equal(await page.evaluate(() => localStorage.getItem('skufnya:favorites')), storage);
  checks.push('favorites grid/list/reload preserves price labels and storage');
  for (const p of products) {
    await go('/product/' + p.slug + '/'); await productPrice(p);
    await reload(); await productPrice(p);
  }
  checks.push('product page: the exact price of the default configuration for range, single and legacy DTO, also after reload');
  await page.evaluate(() => localStorage.removeItem('skufnya:favorites'));
  await go('/product/' + range.slug + '/');
  await page.getByRole('button', { name: m.favorite, exact: true }).click();
  await page.waitForFunction(() => localStorage.getItem('skufnya:favorites') !== null);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('skufnya:favorites'))[0].hasPriceRange), true);
  const guestRecord = (await readFavorites())[0];
  assert.equal(guestRecord.origin, 'guest', 'A guest saves a record of their own');
  await go('/favorites/');
  await expectFavorites([range]);
  checks.push('product → guest favorite retains range');
  // Existing snapshots without the optional field remain readable and unmodified.
  const old = { productId: single.id, slug: single.slug, title: single.title, priceFrom: single.priceFrom, currency: 'UAH', addedAt: '2026-09-16T00:00:00Z' };
  await page.evaluate(value => localStorage.setItem('skufnya:favorites', JSON.stringify([value])), old);
  await go('/favorites/');
  await expectFavorites([single]);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('skufnya:favorites'))), [old]);
  checks.push('legacy favorites persistence requires no migration');
  // Before signing in the device holds the guest's own record and two records of an earlier release,
  // whose owner nobody knows (FAV-02). The account has range, single and legacy, but not extra.
  const oldExtra = { productId: extra.id, slug: extra.slug, title: extra.title, priceFrom: extra.priceFrom, currency: 'UAH', addedAt: '2026-09-15T00:00:00Z' };
  await page.evaluate(items => localStorage.setItem('skufnya:favorites', JSON.stringify(items)), [guestRecord, old, oldExtra]);
  await go('/login/?returnTo=%2Ffavorites%2F');
  await page.locator('input[name="email"]').fill(customer.email);
  await page.locator('input[name="password"]').fill('fixture-password');
  await page.locator('form:has(input[name="email"]) button[type="submit"]').click();
  await page.waitForURL(u => u.pathname === localized('/favorites/')); await page.waitForLoadState('networkidle');
  await expectSignedIn(true);
  await expectFavorites(products);
  // Nothing of unknown owner moves without the customer's word: it is offered, and stays on the device meanwhile.
  await page.locator('main').getByRole('heading', { name: t('favorites.recoveryTitle'), exact: true }).waitFor();
  await expectDeviceFavorites([old, oldExtra], 'The guest record joins the account (which has it) and leaves the device; the old records stay as they were');
  const accountTexts = await cardTexts();
  await page.getByRole('button', { name: m.list, exact: true }).click(); await expectFavorites(products);
  await reload(); await expectSignedIn(true); await expectFavorites(products);
  assert.deepEqual(await cardTexts(), accountTexts, 'A reload keeps every price and detail of the account list');
  assert.deepEqual(await readFavorites(), [old, oldExtra]);
  checks.push('account favorites: range, single, legacy DTO');
  checks.push('Signed in through the form, /auth/me and the account list agree: the list holds the account products only, in grid, list and after reload; the guest record joins the account, old records wait for confirmation (FAV-02)');
  // The session ends: the account's list goes, and the device shows its own records with today's prices.
  signedIn = false;
  await go('/favorites/');
  await expectSignedIn(false);
  await expectFavorites([single, extra]);
  await page.getByText(t('favorites.signInToSee')).waitFor();
  assert.deepEqual(await readFavorites(), [old, oldExtra], 'The device keeps its own records');
  assert.ok(apiCalls.some(call => call.path === '/api/account/favorites' && call.signedIn), 'The account list comes from the API');
  assert.deepEqual(apiCalls.filter(call => call.path.startsWith('/api/account/') && !call.signedIn), [], 'Without a session the browser must not ask for account data');
  checks.push('After the session ends only the favorites of this device are shown, an old record with today\'s price range');
  assert.deepEqual(errors, []); assert.deepEqual(httpErrors, []);
  assert.deepEqual(unexpected, [], 'Every API request is part of the scenario');
  assert.deepEqual(unexpectedConsole, []);
  results.push({ passed: true, routeLocale, browserLocale, checks, pageErrors: errors, httpErrors, unexpected, unexpectedConsole });
  console.log(JSON.stringify(results.at(-1)));
} catch (error) { results.push({ passed: false, routeLocale, browserLocale, error: error.stack, checks, pageErrors: errors, httpErrors, unexpected, unexpectedConsole, url: page.url() }); console.log(JSON.stringify(results.at(-1))); } finally { await browser.close(); }
}
for (const browserLocale of browserLocales) for (const routeLocale of routeLocales) await run(routeLocale, browserLocale);
const output = { passed: results.filter(r => r.passed).length, failed: results.filter(r => !r.passed).length, skipped: 0, mode: 'fixture', productionWrites: 0, results };
if (process.env.SMOKE_OUTPUT) fs.writeFileSync(process.env.SMOKE_OUTPUT, JSON.stringify(output, null, 2));
console.log(JSON.stringify({ passed: output.passed, failed: output.failed, skipped: 0 }));
if (output.failed) process.exitCode = 1;
