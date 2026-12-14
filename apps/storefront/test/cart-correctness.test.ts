import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { applyCartQuote, cartLineIssue, cartLineKey, cartOrderItems, MAX_LINE_QUANTITY, normalizeCart, orderCartItems } from '../src/lib/cart-lines.ts';
import { addCartItem, readCart, formatPrice, removeCartItem, updateCartItemQuantity } from '../src/lib/demo-store.ts';
import type { CartItem } from '../src/lib/cart-lines.ts';
import type { OrderQuote, OrderRecord } from '../src/lib/api.ts';

function line(overrides: Partial<CartItem> = {}): CartItem {
  const selection = { variantId: 'cmvariant1', finish: 'MONO' as const, colorSlug: 'pearl' };
  return { ...selection, id: cartLineKey(selection), productId: 'cmproduct1', slug: 'figure', name: 'Figure', price: 1400, currency: 'UAH', quantity: 1, ...overrides };
}
function quote(): OrderQuote {
  return { quoteToken: 'a'.repeat(64), currency: 'UAH', subtotal: 1500, deliveryPrice: 0, total: 1500,
    shippingPolicy: { currency: 'UAH', freeDeliveryThreshold: 1500, deliveryPrice: 120 },
    items: [{ productId: 'cmproduct1', variantId: 'cmvariant1', title: 'Figure', variantName: 'Selected L', sku: 'L', imageUrl: null,
      currency: 'UAH', unitPrice: 1500, qty: 1, totalPrice: 1500,
      configurationSnapshot: { version: 1, finish: 'MONO', finishLabel: 'Монохромна версія', color: { id: 'cmcolor1', slug: 'pearl', name: 'Перламутровий', hexColor: '#EEEEEE', priceDelta: 200 }, baseUnitPrice: 1300, finishPriceDelta: 0, currency: 'UAH' } }] };
}
const originalWindow = globalThis.window;
function storage(raw: unknown) {
  const data = new Map<string, string>([['skufnya:cart', JSON.stringify(raw)]]);
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    localStorage: { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value) }, dispatchEvent: () => true,
  } });
  return data;
}
afterEach(() => { Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow }); });

describe('cart identity, migration and authoritative amounts', () => {
  it('uses the explicit hryvnia symbol across server and browser Intl versions', () => {
    assert.match(formatPrice(1500), /₴/);
  });
  it('deduplicates only identical configurations; colors and variants remain separate', () => {
    storage([]);
    addCartItem(line());
    addCartItem(line({ colorSlug: 'black' }));
    addCartItem(line({ variantId: 'cmvariant2' }));
    addCartItem(line());
    const items = readCart();
    assert.equal(items.length, 3);
    assert.equal(new Set(items.map((item) => item.id)).size, 3);
    assert.equal(items.find((item) => item.variantId === 'cmvariant1' && item.colorSlug === 'pearl')?.quantity, 2);
  });
  it('checkout sends real variantId and structured options without trusting cached prices', () => {
    assert.deepEqual(cartOrderItems([line()]), [{ variantId: 'cmvariant1', productId: 'cmproduct1', finish: 'MONO', colorSlug: 'pearl', qty: 1 }]);
    assert.equal('price' in cartOrderItems([line()])[0], false);
  });
  it('migrates composite-id localStorage lines, retains quantities and backs up the original once', () => {
    const original = [line({ id: 'cmvariant1:MONO:pearl', variantId: undefined, quantity: 2 }), line({ id: 'cmvariant1:MONO:black', variantId: undefined, quantity: 3 })];
    const data = storage(original);
    const migrated = readCart();
    assert.equal(migrated.length, 2);
    assert.deepEqual(migrated.map((item) => [item.variantId, item.finish, item.colorSlug, item.quantity]), [['cmvariant1', 'MONO', 'pearl', 2], ['cmvariant1', 'MONO', 'black', 3]]);
    assert.deepEqual(JSON.parse(data.get('skufnya:cart:legacy-backup')!), original.map((item) => JSON.parse(JSON.stringify(item))));
    assert.deepEqual(readCart(), migrated);
    assert.deepEqual(JSON.parse(data.get('skufnya:cart')!), migrated.map((item) => JSON.parse(JSON.stringify(item))));
  });
  it('preserves ambiguous AUTO/product-only lines and blocks checkout instead of guessing', () => {
    const items = normalizeCart([
      line({ id: 'cmvariant1:MONO:AUTO', variantId: undefined }),
      line({ id: 'cmproduct1', variantId: undefined, productId: undefined }),
      line({ id: 'cmproduct1:MONO:pearl', variantId: undefined }),
      line({ id: 'bad:MONO:pearl:extra', variantId: undefined }),
    ]);
    assert.equal(items.length, 4);
    for (const item of items) { assert.ok(item.configurationIssue); assert.throws(() => cartOrderItems([item])); }
  });
  it('preserves a legacy bare variant with an explicit different productId', () => {
    const [item] = normalizeCart([line({ id: 'cmvariant1', variantId: undefined, finish: undefined, colorSlug: undefined })]);
    assert.equal(item.variantId, 'cmvariant1');
    assert.equal(item.configurationIssue, undefined);
  });
  it('updates displayed line price, configuration and totals from the server quote', () => {
    const authoritative = quote();
    authoritative.items[0].productSlug = 'figure';
    const items = applyCartQuote([line({ slug: 'previous-figure-url' })], authoritative);
    assert.equal(items[0].slug, 'figure');
    assert.equal(items[0].price, 1500);
    assert.match(items[0].subtitle!, /Перламутровий/);
    assert.equal(items.reduce((sum, item) => sum + item.price * item.quantity, 0), authoritative.subtotal);
    assert.equal(authoritative.subtotal + authoritative.deliveryPrice, authoritative.total);
    assert.equal(cartOrderItems(items)[0].variantId, 'cmvariant1');
  });
  it('rejects a quote that substitutes a variant, color, quantity or product', () => {
    for (const change of [{ variantId: 'wrong' }, { productId: 'wrong' }, { qty: 2 }]) {
      const authoritative = quote(); Object.assign(authoritative.items[0], change);
      assert.throws(() => applyCartQuote([line()], authoritative));
    }
    const authoritative = quote(); authoritative.items[0].configurationSnapshot.color!.slug = 'black';
    assert.throws(() => applyCartQuote([line()], authoritative));
  });
  it('stores confirmation lines from the order response, including prices and configuration', () => {
    const order = { items: [{ id: 'order-line', productId: 'cmproduct1', variantId: 'cmvariant1', slug: 'figure', name: 'Figure', subtitle: 'Selected L', price: 1500, quantity: 1, currency: 'UAH', configurationSnapshot: quote().items[0].configurationSnapshot }] } as OrderRecord;
    const [item] = orderCartItems(order);
    assert.equal(item.price, 1500);
    assert.equal(item.variantId, 'cmvariant1');
    assert.equal(item.configurationSnapshot?.color?.priceDelta, 200);
    assert.match(item.subtitle!, /Перламутровий/);
  });
  it('still reads old order response items with no configuration snapshot', () => {
    const order = { items: [{ id: 'old', variantId: 'cmvariant1', productId: 'cmproduct1', slug: 'figure', name: 'Figure', subtitle: 'Original variant', price: 900, quantity: 1, currency: 'UAH' }] } as OrderRecord;
    assert.equal(orderCartItems(order)[0].subtitle, 'Original variant');
  });
});

describe('quantity of one configuration', () => {
  const quantities = () => readCart().map((item) => item.quantity);

  it('accepts every quantity that the API accepts', () => {
    assert.equal(MAX_LINE_QUANTITY, 100, 'MAX_CONFIGURATION_QTY of the API');
    for (const quantity of [1, 99, 100]) {
      const [item] = normalizeCart([line({ quantity })]);
      assert.equal(cartLineIssue(item), null);
      assert.equal(cartOrderItems([item])[0].qty, quantity);
    }
  });
  it('keeps a quantity above the limit as it is and blocks the order until the buyer changes it', () => {
    storage([line({ quantity: 150 })]);
    const [item] = readCart();
    assert.deepEqual([item.quantity, cartLineIssue(item)], [150, 'quantity']);
    assert.equal(item.configurationIssue, undefined, 'The variant and the color are fine');
    assert.throws(() => cartOrderItems([item]), /quantity/);
    updateCartItemQuantity(item.id, item.quantity - 1);
    assert.deepEqual(quantities(), [100]);
    assert.equal(cartLineIssue(readCart()[0]), null);
  });
  it('never guesses a quantity that cannot be read', () => {
    for (const quantity of [0, -1, -100, 1.5, 2.5, NaN, Infinity, 1e300, '5', null, undefined, {}]) {
      storage([line({ quantity: quantity as number })]);
      const [item] = readCart();
      assert.deepEqual([item.quantity, cartLineIssue(item)], [0, 'quantity'], String(quantity));
      assert.throws(() => cartOrderItems([item]), /quantity/);
      updateCartItemQuantity(item.id, item.quantity + 1);
      assert.deepEqual(quantities(), [1]);
    }
  });
  it('adds repeated lines up, also above the limit, and loses none of them', () => {
    const [allowed, ...none] = normalizeCart([line({ quantity: 60 }), line({ quantity: 40 })]);
    assert.deepEqual([allowed.quantity, cartLineIssue(allowed), none.length], [100, null, 0]);
    const [exceeded, ...rest] = normalizeCart([line({ quantity: 60 }), line({ colorSlug: 'black', quantity: 5 }), line({ quantity: 60 })]);
    assert.deepEqual([exceeded.quantity, cartLineIssue(exceeded)], [120, 'quantity']);
    assert.deepEqual(rest.map((item) => [item.quantity, cartLineIssue(item)]), [[5, null]]);
  });
  it('releases the lines that the previous version of the shop blocked because of their quantity', () => {
    const configurationIssue = 'Уточніть варіант і колір на сторінці товару та додайте його знову.';
    const key = line().id;
    storage([line({ quantity: 60 }), line({ id: `${key}:1`, quantity: 60, configurationIssue }), line({ colorSlug: 'black', quantity: 150, configurationIssue })]);
    const [repeated, large, ...none] = readCart();
    assert.deepEqual([repeated.id, repeated.quantity, cartLineIssue(repeated)], [key, 120, 'quantity']);
    assert.deepEqual([large.quantity, cartLineIssue(large), none.length], [150, 'quantity', 0]);
    updateCartItemQuantity(repeated.id, 70);
    updateCartItemQuantity(large.id, 100);
    assert.deepEqual(cartOrderItems(readCart()).map((item) => item.qty), [70, 100]);
  });
  it('a line without a variant or color still asks for them, whatever its quantity', () => {
    for (const quantity of [1, 150]) {
      const [item] = normalizeCart(normalizeCart([line({ id: 'cmvariant1:MONO:AUTO', variantId: undefined, quantity })]));
      assert.equal(cartLineIssue(item), 'selection');
      assert.throws(() => cartOrderItems([item]), /selection/);
    }
  });
  it('adding puts the whole quantity into the cart or changes nothing and says so', () => {
    storage([line({ quantity: 99 })]);
    assert.deepEqual(addCartItem(line()), { added: true, inCart: 100 });
    assert.deepEqual(addCartItem(line()), { added: false, inCart: 100 });
    assert.deepEqual(quantities(), [100]);
    storage([]);
    assert.deepEqual(addCartItem(line({ quantity: 60 })), { added: true, inCart: 60 });
    assert.deepEqual(addCartItem(line({ quantity: 60 })), { added: false, inCart: 60 });
    assert.deepEqual(addCartItem(line({ colorSlug: 'black', quantity: 100 })), { added: true, inCart: 100 });
    assert.deepEqual(quantities(), [100, 60]);
  });
  it('changing one line stays within the limits and leaves the others alone', () => {
    storage([line({ quantity: 99 }), line({ colorSlug: 'black', quantity: 0 }), line({ colorSlug: 'ivory', quantity: 150 })]);
    const [first] = readCart();
    for (const [requested, expected] of [[100, 100], [101, 100], [1, 1], [0, 1], [-5, 1]]) {
      updateCartItemQuantity(first.id, requested);
      assert.deepEqual(quantities(), [expected, 0, 150]);
    }
    removeCartItem(first.id);
    assert.deepEqual(quantities(), [0, 150]);
  });
});
