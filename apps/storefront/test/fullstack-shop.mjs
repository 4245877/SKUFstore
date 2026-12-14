// The shop as a customer sees it: browser profiles, their tabs and the things one
// can do on a page. Scenarios in browser-fullstack.mjs read as a list of actions.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getTranslator } from '../src/i18n/translate.ts';
import { siteOrigin } from './fullstack-harness.mjs';

export const FAVORITES_KEY = 'skufnya:favorites';
export const CART_KEY = 'skufnya:cart';
export const DESKTOP = { width: 1440, height: 1000 };
export const MOBILE = { width: 390, height: 844 };

export async function until(read, accept, message, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let value;
  for (;;) {
    value = await read();
    if (accept(value)) return value;
    if (Date.now() > deadline) assert.fail(`${message}; last value: ${JSON.stringify(value)}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
export const same = expected => value => JSON.stringify(value) === JSON.stringify(expected);
export const sameSet = expected => value => JSON.stringify([...value].sort()) === JSON.stringify([...expected].sort());
const slugOf = href => /\/product\/([^/]+)/.exec(href)[1];

/** One browser profile: its own cookies and storage, one or several tabs. */
export class Device {
  constructor(context, locale) {
    this.context = context; this.locale = locale; this.t = getTranslator(locale);
    this.pageErrors = []; this.consoleErrors = []; this.missing = [];
  }
  /** `locale` is the language chosen on the site; `browserLocale` is the browser's own, which the site must not follow. */
  static async open(browser, { locale = 'uk', browserLocale = locale, viewport = DESKTOP } = {}) {
    const mobile = viewport === MOBILE;
    const context = await browser.newContext({ locale: browserLocale === 'en' ? 'en-US' : 'uk-UA', viewport, hasTouch: mobile, isMobile: mobile });
    const device = new Device(context, locale);
    device.tab = await device.newTab();
    return device;
  }
  async newTab() {
    const page = await this.context.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => this.pageErrors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') this.consoleErrors.push(message.text()); });
    page.on('response', response => { if (response.status() >= 400 && response.url().startsWith(siteOrigin)) this.missing.push(response.url()); });
    return new Tab(this, page);
  }
  cookies() { return this.context.cookies().then(cookies => cookies.map(cookie => cookie.name)); }
  /** Leaves the browser with the cookies it will still have after so many minutes. */
  async passTime(minutes) {
    const then = Date.now() / 1000 + minutes * 60;
    for (const { name, expires } of await this.context.cookies()) if (expires !== -1 && expires < then) await this.context.clearCookies({ name });
  }
}

export class Tab {
  constructor(device, page) { this.device = device; this.page = page; this.t = device.t; }
  get main() { return this.page.locator('main').last(); }
  url(route) { return siteOrigin + (this.device.locale === 'en' ? `/en${route}` : route); }
  async goto(route) { await this.page.goto(this.url(route)); }
  reload() { return this.page.reload(); }
  path() { return new URL(this.page.url()).pathname + new URL(this.page.url()).search; }
  waitForPath(route) { return this.page.waitForURL(url => url.pathname === new URL(this.url(route)).pathname); }
  /** The whole address, character by character: page, query and fragment. */
  expectAddress(route) { return until(() => this.page.url(), value => value === this.url(route), `The address must be ${this.url(route)}`); }
  /** Leaves for another page by a link of this one, without loading a new document. */
  follow(route) { return this.main.locator(`a[href^="${new URL(this.url(route)).pathname.replace(/\/$/, '')}"]`).first().click(); }
  button(key, values) { return this.page.getByRole('button', { name: this.t(key, values), exact: true }); }

  // Storage
  storage(key) { return this.page.evaluate(name => JSON.parse(localStorage.getItem(name) ?? 'null'), key); }
  async saved() { return (await this.storage(FAVORITES_KEY)) ?? []; }
  expectDevice(products, message = 'The device must hold exactly these favourites') {
    return until(async () => (await this.saved()).map(item => item.productId), sameSet(products.map(product => product.id)), message);
  }
  /** Writes records the way an earlier release left them, before the shop's own code runs. */
  async seed(items, key = FAVORITES_KEY) {
    await this.page.route('**/seed', route => route.fulfill({ contentType: 'text/html', body: '<title>seed</title>' }));
    await this.page.goto(`${siteOrigin}/seed`);
    await this.page.evaluate(([key, value]) => localStorage.setItem(key, JSON.stringify(value)), [key, items]);
    await this.page.unroute('**/seed');
  }

  // Messages
  notices() { return this.page.locator('[class*="StoreNotices_notice"]'); }
  notice(key, values) { return this.notices().filter({ hasText: this.t(key, values) }); }
  async expectNotice(key, values) { await this.notice(key, values).first().waitFor(); }
  /** A message must not cover the total and the button at the bottom of the list. */
  async expectNoticesAboveSummary() {
    const summary = this.page.getByRole('complementary', { name: this.t('shop.favoritesSummary') });
    await until(async () => {
      const [bar, notice] = [await summary.boundingBox(), await this.notices().last().boundingBox()];
      return bar && notice && { bar: bar.y, notice: notice.y + notice.height };
    }, edges => Boolean(edges) && edges.notice <= edges.bar, 'A message must not cover the total of the list', 2000);
  }
  async expectNoNotices() { assert.deepEqual(await this.notices().allInnerTexts(), [], 'Nothing has to be said here'); }

  // Header
  counter() {
    return this.page.locator('header a[href$="/favorites/"], header a[href$="/favorites"]').last().getAttribute('aria-label')
      .then(label => Number(/\((\d+)\)/.exec(label ?? '')?.[1]));
  }
  expectCounter(count) { return until(() => this.counter(), value => value === count, `The header counter must show ${count}`); }
  accountLink() { return this.page.locator(`header a[aria-label="${this.t('nav.personalAccount')}"]`); }
  expectSignedIn(signedIn) {
    return until(() => this.accountLink().getAttribute('href'), href => href.includes(signedIn ? '/profile' : '/login'), `The header must show ${signedIn ? 'an account' : 'a guest'}`);
  }
  signOutButton(scope = this.page) { return scope.getByRole('button', { name: this.t('auth.signOutEverywhere'), exact: true }); }
  /** Opens the menu that holds the sign-out button at this width and returns the button. */
  async openSignOutMenu() {
    if (this.page.viewportSize().width < 800) {
      await this.button('header.openMenu').click();
      return this.signOutButton(this.page.locator('#mobile-nav'));
    }
    await this.page.locator('header nav').getByRole('link', { name: this.t('nav.catalog') }).first().hover();
    return this.signOutButton(this.page.locator('header nav'));
  }

  // Catalogue cards
  card(product) { return this.page.locator('article').filter({ has: this.page.locator(`a[href*="/product/${product.slug}"]`) }).first(); }
  heart(product) { return this.card(product).locator('button[aria-pressed]'); }
  expectHeart(product, wished) {
    return until(() => this.heart(product).getAttribute('aria-pressed'), value => value === String(wished), `The card heart of ${product.slug} must be ${wished}`);
  }
  /** By default a search that finds the products 1–9. */
  async openCatalog(query = '?q=STAND-0') { await this.goto(`/catalog/${query}`); await this.page.locator('article button[aria-pressed]').first().waitFor(); }
  cardSlugs() { return this.page.locator('article a[href*="/product/"]').evaluateAll(links => links.map(link => link.getAttribute('href'))).then(hrefs => hrefs.map(slugOf)); }

  // Product page
  productHeart() { return this.page.getByRole('button', { name: new RegExp(`^(${this.t('shop.addToFavorites')}|${this.t('shop.savedToFavorites')})$`) }); }
  async openProduct(product) { await this.goto(`/product/${product.slug}/`); await this.productHeart().waitFor(); }
  expectProductHeart(wished) {
    const label = this.t(wished ? 'shop.savedToFavorites' : 'shop.addToFavorites');
    return until(() => this.productHeart().innerText().then(text => text.trim()), value => value === label, `The product button must read "${label}"`);
  }

  color(name) { return this.page.getByRole('button', { name: new RegExp(`^${name}`) }); }
  async chooseQuantity(quantity) {
    const shown = this.page.locator('[class*="quantityValue"]');
    await shown.waitFor();
    for (let left = quantity - Number(await shown.innerText()); left !== 0; left -= Math.sign(left)) {
      await this.button(left > 0 ? 'shop.increaseQuantity' : 'shop.decreaseQuantity').click();
    }
    assert.equal(await shown.innerText(), String(quantity));
  }
  async addToCart() {
    await this.page.getByRole('button', { name: this.t('shop.addToCart') }).first().click();
    await this.page.getByRole('button', { name: this.t('shop.addedToCart') }).waitFor();
  }

  // Cart
  cartRow(product) { return this.page.locator('[class*="CartPage_cartItem__"]').filter({ has: this.page.locator(`a[href*="/product/${product.slug}"]`) }); }
  expectInCart(product, quantity) {
    return until(() => this.cartRow(product).locator('[class*="qtyValue"]').allInnerTexts(), same([String(quantity)]), `The cart must show ${quantity} of ${product.slug}`);
  }
  changeInCart(product, key) { return this.cartRow(product).getByRole('button', { name: this.t(key), exact: true }); }

  // Favourites page
  async openFavorites() { await this.goto('/favorites/'); }
  items() { return this.page.locator('[role="listitem"]'); }
  listedItem(product) { return this.items().filter({ hasText: product.title }); }
  listedTitles() { return this.items().locator('h3').allInnerTexts().then(titles => titles.map(title => title.trim())); }
  listedSlugs() { return this.items().locator('h3 a').evaluateAll(links => links.map(link => link.getAttribute('href'))).then(hrefs => hrefs.map(slugOf)); }
  expectListed(products, message = 'The favourites page must list exactly the saved products') {
    return until(() => this.listedSlugs(), sameSet(products.map(product => product.slug)), message);
  }
  async expectEmptyList() { await this.page.getByRole('heading', { name: this.t('shop.nothingSaved') }).waitFor(); }
  removeListed(product) { return this.listedItem(product).getByRole('button', { name: this.t('shop.removeFromFavorites') }).first().click(); }
  async listTotal() { return Number((await this.page.locator('[class*="summaryItemValueAccent"]').innerText()).replace(/\D/g, '')); }
  statusLine() { return this.page.locator('[class*="FavoritesPage_listStatus"]'); }
  recoveryCard() { return this.page.getByRole('region', { name: this.t('favorites.recoveryTitle') }); }

  // Account
  async submitLogin(user) {
    await this.page.locator('input[name="email"]').fill(user.email);
    await this.page.locator('input[name="password"]').fill(user.password);
    const answered = this.page.waitForResponse(response => response.url().endsWith('/api/auth/login') && response.request().method() === 'POST');
    await this.page.locator('form:has(input[name="email"]) button[type="submit"]').click();
    assert.equal((await answered).status(), 200, 'The synthetic customer must be able to sign in');
    await this.page.waitForURL(url => !url.pathname.includes('/login'));
  }
  async login(user) { await this.goto('/login/'); await this.submitLogin(user); }
  /** The sign-in form in the language of the site, and the whole address it leads back to. */
  async expectSignInForm(returnTo) {
    await this.page.waitForURL(url => url.pathname.endsWith('/login/'));
    const { pathname, searchParams } = new URL(this.page.url());
    assert.equal(pathname, new URL(this.url('/login/')).pathname, 'The sign-in form must keep the language of the site');
    assert.equal(searchParams.get('returnTo'), returnTo, 'The sign-in form must know the whole way back');
    await this.page.locator('input[name="password"]').waitFor();
    assert.equal(await this.page.locator('html').getAttribute('lang'), this.device.locale);
  }
  /** Collects the sign-in forms this tab is sent to from now on, those it leaves at once included. */
  watchSignInForms() {
    const seen = new Set();
    this.page.on('framenavigated', frame => { if (new URL(frame.url()).pathname.includes('/login')) seen.add(frame.url()); });
    return () => assert.deepEqual([...seen], [this.page.url()], 'One redirect and one way back, nothing in between');
  }
  /** Neither the text nor the fields of the page may hold anything of this customer. */
  async expectNothingOf(user) {
    const shown = await this.page.evaluate(() => [document.body.innerText, ...[...document.querySelectorAll('input')].map(field => field.value)].join('\n'));
    for (const secret of [user.email, user.lastName]) assert.ok(!shown.includes(secret), `The page still shows "${secret}"`);
  }
  /** Goes to the imitated Google and gives it one of its two answers: `allow` or `deny`. */
  async openGoogle() { await this.page.getByRole('button', { name: /Google/ }).click(); await this.page.waitForURL('**/google-consent?**'); }
  answerGoogle(answer) { return this.page.locator(`#${answer}`).click(); }
  expectSignInProblem(key) { return this.page.getByRole('alert').filter({ hasText: this.t(key) }).waitFor(); }

  // Checkout
  async fillCart(product, quantity = 1) {
    await this.goto(`/product/${product.slug}/`);
    const add = this.page.getByRole('button', { name: this.t('shop.addToCart') }).first();
    for (let count = 0; count < quantity; count += 1) {
      await add.waitFor(); await add.click();
      await this.page.getByRole('button', { name: this.t('shop.addedToCart') }).waitFor();
    }
    await until(() => this.storage(CART_KEY), value => value?.[0]?.quantity === quantity, 'The cart must hold the product');
  }
  delivery(key) { return this.page.getByRole('radio', { name: this.t(key) }); }
  payment(key) { return this.page.getByRole('radio', { name: this.t(key) }); }
  nameField() { return this.page.getByPlaceholder(this.t('shop.forExampleMykhailoPetrenko')); }
  emailField() { return this.page.getByPlaceholder('name@example.com'); }
  phoneField() { return this.page.getByPlaceholder('+380 00 000 00 00'); }
  /** Fills the form and returns the buyer's address, unique for each order. */
  async openCheckout() {
    const buyer = `buyer-${randomUUID().slice(0, 8)}@stand.test`;
    await this.goto('/checkout/');
    await this.delivery('shop.pickup').check();
    await this.nameField().fill('Тестовий Покупець');
    await this.emailField().fill(buyer);
    await this.phoneField().fill('+380501112233');
    await this.page.getByPlaceholder(this.t('shop.kyiv')).fill('Київ');
    await this.page.getByPlaceholder(this.t('shop.forExampleArrangeWithTheStore')).fill('Узгодити з менеджером');
    await this.expectPriced();
    return buyer;
  }
  comment() { return this.page.locator('textarea'); }
  submit() { return this.page.locator('form button[type="submit"]').last(); }
  expectPriced() { return until(() => this.submit().isEnabled(), Boolean, 'The order must get a price'); }
  problem() { return this.page.locator('main [role="alert"]'); }
  /** The problem box must say all of `expected` and none of `forbidden`. */
  async expectProblem(expected, forbidden = []) {
    const has = key => text => text.includes(Array.isArray(key) ? this.t(...key) : this.t(key));
    const text = await until(() => this.problem().allInnerTexts().then(texts => texts.join('\n')), value => expected.every(key => has(key)(value)),
      `The checkout must explain: ${expected.join(', ')}`);
    for (const key of forbidden) assert.ok(!has(key)(text), `The checkout must not say "${key}": ${text}`);
    return text;
  }
  expectPlaced() { return this.page.waitForURL('**/checkout/success/**'); }
  async total() {
    const text = await this.page.locator('[class*="grandTotal"] strong').innerText();
    return Number(text.replace(/[^\d]/g, ''));
  }
  expectTotal(total) { return until(() => this.total(), value => value === total, `The total must be ${total}`); }
}
