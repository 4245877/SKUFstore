import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, test } from 'node:test';
import {
  addAccountFavorite, apiFetch, createOrder, getAccountFavorites, getSessionUser, loginAccount, logoutAccount, removeAccountFavorite,
  type CreateOrderInput,
} from '../src/lib/api.ts';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

// The base address depends on the environment: relative in tests, absolute in a build.
const pathOf = (url: unknown) => new URL(String(url), 'http://api.invalid').pathname;

/** What the browser is asked to send. */
function capture(answer: () => Response = () => new Response('{}')) {
  const sent: Array<{ url: string; init: RequestInit; headers: Headers }> = [];
  globalThis.fetch = (async (url, init) => {
    sent.push({ url: String(url), init: init!, headers: new Headers(init?.headers) });
    return answer();
  }) as typeof fetch;
  return sent;
}

test('Content-Type describes a JSON body and is absent without one', async () => {
  for (const [title, init, expected] of [
    ['GET', {}, null],
    ['HEAD', { method: 'HEAD' }, null],
    ['POST without a body', { method: 'POST' }, null],
    ['DELETE without a body', { method: 'DELETE' }, null],
    ['POST with an empty string', { method: 'POST', body: '' }, null],
    ['POST with null', { method: 'POST', body: null }, null],
    ['POST with JSON', { method: 'POST', body: '{"a":1}' }, 'application/json'],
    ['PATCH with JSON', { method: 'PATCH', body: '{"a":1}' }, 'application/json'],
    ['DELETE with JSON', { method: 'DELETE', body: '{"a":1}' }, 'application/json'],
    ['a type chosen by the caller', { method: 'POST', body: 'a', headers: { 'content-type': 'text/plain' } }, 'text/plain'],
    // For these bodies the browser writes the type itself, with the boundary or charset.
    ['FormData', { method: 'POST', body: new FormData() }, null],
    ['URLSearchParams', { method: 'POST', body: new URLSearchParams({ a: '1' }) }, null],
    ['Blob', { method: 'POST', body: new Blob(['a'], { type: 'image/png' }) }, null],
    ['bytes', { method: 'POST', body: new Uint8Array([1, 2]) }, null],
  ] as Array<[string, Parameters<typeof apiFetch>[1], string | null]>) {
    const sent = capture();
    await apiFetch('/api/test', init);
    assert.equal(sent[0].headers.get('Content-Type'), expected, title);
    assert.equal(sent[0].init.body, init.body, title);
  }
});

test('other headers, cookies, cache mode and cancellation reach fetch unchanged', async () => {
  const sent = capture();
  const controller = new AbortController();
  await apiFetch('/api/test', { method: 'POST', body: '{}', credentials: 'include', cache: 'no-store', signal: controller.signal, headers: { 'Idempotency-Key': 'key' } });
  const { init, headers } = sent[0];
  assert.deepEqual([...headers], [['content-type', 'application/json'], ['idempotency-key', 'key']]);
  assert.deepEqual([init.method, init.credentials, init.cache], ['POST', 'include', 'no-store']);
  assert.ok(init.signal, 'Every request can be stopped');
  controller.abort(); await assert.rejects(apiFetch('/api/test', { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(sent.length, 1, 'A cancelled request is not sent');
});

test('account requests without a body announce none, and carry the session', async () => {
  const sent = capture(() => new Response('{"items":[],"user":null,"ok":true}'));
  await addAccountFavorite('a/b'); await removeAccountFavorite('a/b'); await logoutAccount(); await getAccountFavorites(); await getSessionUser();
  assert.deepEqual(sent.map(({ url, init, headers }) => [init.method ?? 'GET', pathOf(url), headers.get('Content-Type'), init.credentials]), [
    ['POST', '/api/account/favorites/a%2Fb', null, 'include'], ['DELETE', '/api/account/favorites/a%2Fb', null, 'include'],
    ['POST', '/api/auth/logout', null, 'include'], ['GET', '/api/account/favorites', null, 'include'], ['GET', '/api/auth/me', null, 'include'],
  ]);
  const json = capture(() => new Response('{"user":{"id":"u"},"order":{"id":"o"}}'));
  await loginAccount({ email: 'a@example.invalid', password: 'x' });
  await createOrder({ items: [] } as unknown as CreateOrderInput);
  assert.deepEqual(json.map(({ headers }) => headers.get('Content-Type')), ['application/json', 'application/json']);
});

test('the same holds on the wire, where fetch adds headers of its own', async () => {
  const received: Array<[string, string | undefined, string | undefined]> = [];
  const server = http.createServer((request, response) => {
    request.resume().on('end', () => {
      received.push([request.method!, request.headers['content-type'], request.headers['content-length']]);
      response.end('{}');
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  globalThis.fetch = ((url, init) => originalFetch(`http://127.0.0.1:${port}${pathOf(url)}`, init)) as typeof fetch;
  try {
    const form = new FormData(); form.set('photo', new Blob(['x']), 'x.txt');
    await apiFetch('/api/test'); await apiFetch('/api/test', { method: 'POST' }); await apiFetch('/api/test', { method: 'DELETE' });
    await apiFetch('/api/test', { method: 'POST', body: '{"a":1}' }); await apiFetch('/api/test', { method: 'POST', body: form });
  } finally { server.closeAllConnections(); server.close(); }
  assert.deepEqual(received.slice(0, 4), [['GET', undefined, undefined], ['POST', undefined, '0'], ['DELETE', undefined, undefined], ['POST', 'application/json', '7']]);
  assert.match(received[4][1]!, /^multipart\/form-data; boundary=/);
});

test('errors keep their status and payload, timeouts and lost connections keep their kind', async () => {
  capture(() => new Response('{"error":"PRODUCT_NOT_FOUND","message":"Not found"}', { status: 404 }));
  await assert.rejects(addAccountFavorite('a'), { status: 404, payload: { error: 'PRODUCT_NOT_FOUND', message: 'Not found' } });
  globalThis.fetch = (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch;
  await assert.rejects(addAccountFavorite('a'), { name: 'ApiConnectionError', code: 'NETWORK_ERROR' });
  globalThis.fetch = ((_url, init) => new Promise((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  })) as typeof fetch;
  await assert.rejects(addAccountFavorite('a', { timeoutMs: 20 }), { name: 'ApiConnectionError', code: 'REQUEST_TIMEOUT' });
});

test('a missing session is an answer, a missing answer is not', async () => {
  for (const response of [() => new Response('{}', { status: 401 }), () => new Response('{}', { status: 403 }), () => new Response('{"user":null}')]) {
    capture(response);
    assert.equal(await getSessionUser(), null);
  }
  capture(() => new Response('{"user":{"id":"u1"}}'));
  assert.deepEqual(await getSessionUser(), { id: 'u1' });
  capture(() => new Response('{}', { status: 500 }));
  await assert.rejects(getSessionUser({ maxAttempts: 1 }), { status: 500 });
});
