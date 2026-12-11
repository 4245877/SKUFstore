import assert from 'node:assert/strict';
import { it } from 'node:test';
import { catalogIdentity, readRedirectManifest, renderNginxImageRedirects, renderNginxProductRedirects, validateProductRedirects } from '../src/lib/catalog-redirects.mjs';

it('generates case-sensitive routes for both locales and static navigation', () => {
  const redirects = validateProductRedirects([{ from: 'Old.miku', to: 'hatsune-miku' }], ['hatsune-miku']);
  const rules = renderNginxProductRedirects(redirects);
  assert.ok(rules.includes('~^/product/Old\\.miku(?:/|/index\\.html)?$ /product/hatsune-miku/;'));
  assert.ok(rules.includes('~^/en/product/Old\\.miku/index\\.txt$ /en/product/hatsune-miku/index.txt;'));
});

it('requires redirects to point directly to canonical exported products', () => {
  const rows = [{ from: 'old-figure', to: 'figure' }];
  assert.throws(() => validateProductRedirects(undefined, ['figure']));
  assert.throws(() => validateProductRedirects(rows, ['old-figure', 'figure']));
  assert.throws(() => validateProductRedirects(rows, ['unrelated-figure']));
  assert.throws(() => validateProductRedirects([...rows, ...rows], ['figure']));
  assert.throws(() => validateProductRedirects([{ from: '../other', to: 'figure' }], ['figure']));
});

it('rejects stale or mismatched private release inputs', () => {
  const products = [{ id: 'stable-id', slug: 'figure' }];
  const options = { version: 1, catalogIdentity: catalogIdentity(products), products: [], images: [] };
  assert.deepEqual(readRedirectManifest(options, products), { products: [], images: [] });
  assert.throws(() => readRedirectManifest(options, [{ id: 'different-id', slug: 'figure' }]));
});

it('generates direct, local legacy image redirects', () => {
  const from = 'catalog/large/old-stl.webp';
  const to = 'catalog/large/photo-001.webp';
  const result = renderNginxImageRedirects([{ from, to }]);
  assert.ok(result.includes('return 301 /uploads/catalog/large/photo-001.webp$is_args$args;'));
  assert.throws(() => renderNginxImageRedirects([{ from, to }, { from: to, to: from }]));
  assert.throws(() => renderNginxImageRedirects([{ from, to: 'https://elsewhere.test/photo.webp' }]));
});
