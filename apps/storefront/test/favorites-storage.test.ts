import assert from 'node:assert/strict';
import { test } from 'node:test';
import { legacy } from './account-fixture.ts';
import { createFavoritesStorage, isGuestRecord, isLegacyRecord, isUnowned, toFavorite } from '../src/lib/favorites-storage.ts';

function device(raw: string | null, writable = true) {
  const state = { raw, writes: 0 };
  const storage = createFavoritesStorage({
    read: () => state.raw,
    write(value) { if (!writable) return false; state.raw = value; state.writes += 1; return true; },
  });
  return { state, storage };
}

test('damaged or foreign data never breaks the list and is not rewritten by reading', () => {
  for (const raw of [null, '', '{', 'null', '{}', '"text"', '[null, 1, [], {"productId": 5, "slug": "x"}, {"productId": "a"}]']) {
    const { state, storage } = device(raw);
    assert.deepEqual(storage.all(), [], String(raw));
    assert.equal(state.raw, raw);
  }
  const { storage } = device(JSON.stringify([{ productId: 'a', slug: 'figure-a', priceFrom: 'NaN', title: 7 }]));
  const [item] = storage.all();
  assert.deepEqual([item.title, item.priceFrom, item.currency, item.addedAt], ['figure-a', 0, 'UAH', '']);
});

test('a product is stored once for everyone and once per account it waits for', () => {
  const { storage } = device(JSON.stringify([legacy('a'), legacy('a'), legacy('a', { owner: 'anna' }), legacy('a', { owner: 'anna' }), legacy('a', { owner: 'bohdan' })]));
  assert.deepEqual(storage.all().map((item) => item.owner ?? null), [null, 'anna', 'bohdan']);
});

test('every record is a guest’s, an account’s or of unknown owner', () => {
  const kinds = [legacy('a'), legacy('a', { origin: 'guest' }), legacy('a', { origin: 'guest', owner: 'anna' }), legacy('a', { owner: 'anna' })]
    .map((item) => [isLegacyRecord(item), isGuestRecord(item), isUnowned(item)]);
  assert.deepEqual(kinds, [[true, false, true], [false, true, true], [false, false, false], [false, false, false]]);
});

test('an update starts from what is stored now, skips empty writes and reports refused ones', () => {
  const { state, storage } = device(JSON.stringify([legacy('a')]));
  assert.equal(storage.update((items) => items), true);
  assert.equal(storage.update((items) => [...items]), true);
  assert.equal(state.writes, 0);
  state.raw = JSON.stringify([legacy('b'), legacy('a')]);
  assert.equal(storage.update((items) => items.filter((item) => item.productId !== 'a')), true);
  assert.deepEqual(storage.all().map((item) => item.productId), ['b']);
  assert.equal(device('[]', false).storage.update(() => [legacy('a')]), false);
});

test('every heart saves the same record: source language, resolved cover and series', () => {
  const card = {
    id: 'p1', slug: 'figure-p1', title: 'Фігурка', priceFrom: 900, currency: 'UAH', isAdult: false, pricing: { hasPriceRange: true },
    franchise: { name: 'Серія' }, brand: { name: 'Бренд' }, category: { name: 'Категорія' },
    coverImage: { url: '/uploads/1.webp', alt: null }, secret: 'no',
  };
  const expected = {
    productId: 'p1', slug: 'figure-p1', title: 'Фігурка', series: 'Серія', priceFrom: 900, hasPriceRange: true,
    currency: 'UAH', isAdult: false, coverImage: { url: '/uploads/1.webp', alt: 'Фігурка' },
  };
  assert.deepEqual(toFavorite(card), expected);
  // The product page has a gallery instead of a ready cover.
  const { coverImage, ...page } = card;
  assert.deepEqual(toFavorite({ ...page, images: [{ url: '/uploads/2.webp', alt: 'інше' }, { ...coverImage, isCover: true }] }), expected);
  assert.deepEqual(toFavorite({ ...page, images: [] }).coverImage, null);
  assert.equal(toFavorite({ ...card, franchise: null, brand: null }).series, 'Категорія');
});
