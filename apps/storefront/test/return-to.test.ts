import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localizeHref, unprefixedPath } from '../src/i18n/paths.ts';
import { sanitizeReturnTo, signInHref } from '../src/lib/return-to.ts';

const ORIGIN = 'https://shop.test';
/** Where a page at this address sends a guest, given to the browser as the shop gives it. */
function signInFormOf(address: string, locale: 'uk' | 'en') {
  const { pathname, search, hash } = new URL(localizeHref(locale, address), ORIGIN);
  Object.assign(globalThis, { window: { location: { search, hash } } });
  return new URL(localizeHref(locale, signInHref(unprefixedPath(pathname))), ORIGIN);
}

test('the sign-in form leads back to the whole address, in the same language', () => {
  for (const address of [
    '/profile/', '/profile', '/profile/settings/#phone', '/catalog/?sort=price_asc&page=2#filters',
    '/profile/orders/details/?id=cmx1',
    '/profile/orders/details/?id=cmx1&tag=a&tag=b&empty=&flag#items',
    // Written once, written once more by somebody else, and not written at all.
    '/profile/orders/details/?a=e-mail%20%2B%20sms&b=e-mail+sms&c=a%2Fb%3Fc%3Dd%26e&d=100%25&e=%2520#%D1%82%23',
    '/profile/orders/details/?id=cmx1&returnTo=%2Fprofile%2F%3Fid%3D2&next=https://evil.example/',
  ]) {
    for (const locale of ['uk', 'en'] as const) {
      const form = signInFormOf(address, locale);
      assert.equal(form.pathname, locale === 'en' ? '/en/login' : '/login');
      assert.deepEqual([...form.searchParams.keys()], ['returnTo'], 'The address is one value');
      assert.equal(form.hash, '');
      const returnTo = sanitizeReturnTo(form.searchParams.get('returnTo'));
      assert.equal(returnTo, address);
      assert.equal(localizeHref(locale, returnTo), locale === 'en' ? `/en${address}` : address);
    }
  }
});

test('a backslash in a query does not cost the way back', () => {
  Object.assign(globalThis, { window: { location: { search: '?id=cmx1&path=a\\b', hash: '#c\\d' } } });
  const returnTo = new URL(signInHref('/profile/orders/details/'), ORIGIN).searchParams.get('returnTo');
  assert.equal(sanitizeReturnTo(returnTo), '/profile/orders/details/?id=cmx1&path=a%5Cb#c%5Cd');
  assert.equal(new URL(returnTo!, ORIGIN).searchParams.get('path'), 'a\\b', 'The value stays what it was');
});

test('an address that already names a language follows the language of the form', () => {
  for (const [value, uk, en] of [
    ['/en/profile/settings/?a=1#b', '/profile/settings/?a=1#b', '/en/profile/settings/?a=1#b'],
    ['/en?a=1', '/?a=1', '/en/?a=1'],
    ['/en', '/', '/en/'],
    ['/', '/', '/en/'],
    ['/english-figures/', '/english-figures/', '/en/english-figures/'],
  ]) {
    assert.equal(sanitizeReturnTo(value), value);
    assert.equal(localizeHref('uk', sanitizeReturnTo(value)), uk);
    assert.equal(localizeHref('en', sanitizeReturnTo(value)), en);
  }
});

test('nothing but a page of the shop is a way back', () => {
  for (const value of [
    null, undefined, '', 'profile', ' /profile', 'https://evil.example/', 'HTTPS://evil.example', 'javascript:alert(1)', 'data:text/html,x',
    '//evil.example/', '///evil.example/', '/\\evil.example/', '\\\\evil.example/', '/\t/evil.example/', '/\n/evil.example/', '/en//evil.example/', '/en/\\evil.example/',
    '/profile/../../evil/', '/%2e%2e/evil/', '/en/../evil/', '/profile/%E0%A4%A', '/profile/?id=a b',
    '/de/profile/', '/uk/profile/', '/en/en/profile/', '/en/de/profile/', '/api/auth/logout', '/uploads/catalog/a.webp', '/_next/static/a.js',
  ]) {
    assert.equal(sanitizeReturnTo(value), '/profile', JSON.stringify(value));
  }
});
