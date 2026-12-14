import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { createOrder, type CreateOrderInput } from '../src/lib/api.ts';
import { clearOrderAttempt, hasUnresolvedOrder, orderFailureKind } from '../src/lib/order-attempt.ts';

const KEY = 'skufnya:pending-order-key';
const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
let local: Map<string, string>; let session: Map<string, string>; let blocked: boolean;
let keys: string[]; let answers: Array<Response | Error>;

beforeEach(() => {
  local = new Map(); session = new Map(); blocked = false; keys = []; answers = [];
  const storage = (map: Map<string, string>) => ({
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { if (blocked) throw new DOMException('full', 'QuotaExceededError'); map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: storage(local), sessionStorage: storage(session) } });
  globalThis.fetch = (async (_url, init) => {
    keys.push(new Headers(init?.headers).get('Idempotency-Key')!);
    assert.equal(hasUnresolvedOrder(), true, 'A reload during the request must find its outcome open');
    const answer = answers.shift()!;
    if (answer instanceof Error) throw answer;
    return answer;
  }) as typeof fetch;
  clearOrderAttempt();
});
afterEach(() => { globalThis.fetch = originalFetch; Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow }); });

const placed = () => new Response('{"order":{"id":"order-1"}}', { status: 201 });
const refusal = (status: number, error?: string) => new Response(JSON.stringify({ error }), { status });
const lost = () => new TypeError('Failed to fetch');
const payload = (extra: Partial<CreateOrderInput> = {}) => ({
  email: 'buyer@example.invalid', fullName: 'Private Buyer', phone: '+380501234567', city: 'Kyiv', address: 'Private Address',
  deliveryMethod: 'pickup', paymentMethod: 'full-prepayment', currency: 'UAH', items: [{ variantId: 'v1', qty: 1 }], ...extra,
}) as CreateOrderInput;
/** Sends an order that fails, and says how the checkout must present it. */
async function failWith(answer: Response | Error, extra?: Partial<CreateOrderInput>) {
  answers.push(answer);
  let kind: ReturnType<typeof orderFailureKind> | undefined;
  await assert.rejects(createOrder(payload(extra)), (error) => { kind = orderFailureKind(error); return true; });
  return kind;
}

test('only an explicit refusal means that there is no order', async () => {
  for (const [answer, expected] of [
    [refusal(409, 'ORDER_PRICE_CHANGED'), 'price-changed'], [refusal(409, 'IDEMPOTENCY_CONFLICT'), 'already-placed'],
    [refusal(400, 'BAD_REQUEST'), 'refused'], [refusal(400, 'INVALID_ORDER_ITEMS'), 'refused'], [refusal(401, 'UNAUTHORIZED'), 'refused'],
    [refusal(429), 'refused'], [refusal(404), 'refused'],
    [refusal(408), 'unknown'], [refusal(500), 'unknown'], [refusal(502), 'unknown'], [refusal(503), 'unknown'], [refusal(504), 'unknown'],
    [lost(), 'unknown'], [new Response('<html>', { status: 200 }), 'unknown'], [new Response('{"order":{}}', { status: 201 }), 'unknown'],
  ] as const) {
    clearOrderAttempt();
    const label = answer instanceof Response ? `${answer.status}` : answer.message;
    assert.equal(await failWith(answer), expected, label);
    assert.equal(hasUnresolvedOrder(), expected === 'unknown', label);
  }
});

test('one key serves the whole checkout, whatever is edited, until an order is confirmed', async () => {
  await failWith(refusal(409, 'ORDER_PRICE_CHANGED'));
  await failWith(lost(), { quoteToken: 'b'.repeat(64) });
  await failWith(refusal(500), { comment: 'Edited', deliveryMethod: 'courier' });
  answers.push(placed());
  await createOrder(payload({ comment: 'Edited again' }));
  assert.equal(new Set(keys).size, 1); assert.match(keys[0], /^[a-zA-Z0-9_-]{16,100}$/);
  assert.deepEqual([local.size, session.size, hasUnresolvedOrder()], [0, 0, false]);
  answers.push(placed());
  await createOrder(payload());
  assert.notEqual(keys[4], keys[0], 'The next order is a new one');
});

test('a refusal after a lost answer says nothing about the first request', async () => {
  for (const [status, code] of [[401, 'UNAUTHORIZED'], [429, undefined], [400, 'BAD_REQUEST']] as const) {
    clearOrderAttempt();
    await failWith(lost());
    assert.equal(await failWith(refusal(status, code)), 'unknown', String(code ?? status));
  }
  // These answers come after the API has looked the key up, so there is no earlier order either.
  for (const code of ['ORDER_PRICE_CHANGED', 'INVALID_ORDER_ITEMS', 'INVALID_CONFIGURATION', 'INVALID_RESIN_COLOR', 'QUANTITY_LIMIT_EXCEEDED']) {
    clearOrderAttempt();
    await failWith(lost());
    await failWith(refusal(code === 'ORDER_PRICE_CHANGED' ? 409 : 400, code));
    assert.equal(hasUnresolvedOrder(), false, code);
  }
});

test('the key and the open outcome survive a reload and reach other tabs, the order itself is never stored', async () => {
  await failWith(lost());
  const stored = local.get(KEY)!;
  assert.deepEqual(Object.keys(JSON.parse(stored)).sort(), ['expiresAt', 'key', 'unresolved']);
  assert.doesNotMatch(stored + JSON.stringify([...session]), /Private|buyer|\+380/);
  session.clear();
  assert.equal(hasUnresolvedOrder(), true);
  answers.push(placed());
  await createOrder(payload());
  assert.equal(keys[0], keys[1]);
});

test('a checkout that was interrupted by the update keeps its key', async () => {
  const key = 'legacy-key-0123456789';
  session.set(KEY, JSON.stringify({ fingerprint: 'abc', key, expiresAt: Date.now() + 60_000 }));
  assert.equal(hasUnresolvedOrder(), true, 'The earlier release did not record how its request ended');
  answers.push(placed());
  await createOrder(payload({ comment: 'Edited' }));
  assert.deepEqual([keys, session.size, local.size], [[key], 0, 0]);
});

test('expired and damaged records are replaced', async () => {
  for (const value of ['{', 'null', JSON.stringify({ key: 'short', expiresAt: Date.now() + 60_000 }),
    JSON.stringify({ key: 'expired-key-0123456789', expiresAt: Date.now() - 1, unresolved: true })]) {
    local.set(KEY, value);
    assert.equal(hasUnresolvedOrder(), false);
    answers.push(placed());
    await createOrder(payload());
    assert.doesNotMatch(keys.at(-1)!, /short|expired/);
  }
});

test('without storage the open page still repeats the same key', async () => {
  blocked = true;
  assert.equal(await failWith(lost()), 'unknown');
  answers.push(placed());
  await createOrder(payload({ comment: 'Edited' }));
  assert.equal(keys[0], keys[1]);
  assert.equal(hasUnresolvedOrder(), false);
});
