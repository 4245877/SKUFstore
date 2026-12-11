import assert from 'node:assert/strict';
import { it } from 'node:test';
import { catalogIdentity, productRedirectPages, readRedirectManifest, SITE_ORIGIN, validateProductRedirects } from '../src/lib/catalog-redirects.mjs';
import { findCatalogCodeSourceTerms, findCatalogSourceTerms, findCatalogValueSourceTerms } from '../src/lib/catalog-source-terms.mjs';
import { SITE_URL } from '../src/i18n/metadata.ts';

it('writes an instant, canonical redirect page for both locales', () => {
  const redirects = validateProductRedirects([{ from: 'hatsune-miku-old.v2', to: 'hatsune-miku' }], ['hatsune-miku']);
  const pages = productRedirectPages(redirects);
  assert.deepEqual(pages.map(({ locale, file, target }) => ({ locale, file, target })), [
    { locale: 'uk', file: 'product/hatsune-miku-old.v2/index.html', target: '/product/hatsune-miku/' },
    { locale: 'en', file: 'en/product/hatsune-miku-old.v2/index.html', target: '/en/product/hatsune-miku/' },
  ]);
  const [uk, en] = pages;
  assert.match(uk.html, /<html lang="uk">/);
  assert.match(en.html, /<html lang="en">/);
  assert.ok(en.html.includes('<link rel="canonical" href="https://www.skufnya.com/en/product/hatsune-miku/">'));
  assert.ok(en.html.includes('<meta http-equiv="refresh" content="0; url=https://www.skufnya.com/en/product/hatsune-miku/">'));
  assert.ok(en.html.includes('<meta name="robots" content="noindex">'));
  assert.ok(en.html.includes('location.replace("/en/product/hatsune-miku/"+location.search+location.hash)'));
  for (const page of pages) assert.doesNotMatch(page.html, /old\.v2|hatsune-miku-old/, 'The historical slug stays out of the page');
  const [underBasePath] = productRedirectPages(redirects, '/SKUFstore');
  assert.ok(underBasePath.html.includes('location.replace("/SKUFstore/product/hatsune-miku/"+location.search+location.hash)'));
  assert.ok(underBasePath.html.includes('<link rel="canonical" href="https://www.skufnya.com/product/hatsune-miku/">'));
});

it('encodes non-ASCII targets in links and keeps the decoded file path', () => {
  const [page] = productRedirectPages(validateProductRedirects([{ from: 'стара-фігурка', to: 'фігурка' }], ['фігурка']));
  assert.equal(page.file, 'product/стара-фігурка/index.html');
  assert.equal(page.target, `/product/${encodeURIComponent('фігурка')}/`);
});

it('requires redirects to point directly to canonical exported products', () => {
  const rows = [{ from: 'old-figure', to: 'figure' }];
  assert.throws(() => validateProductRedirects(undefined, ['figure']));
  assert.throws(() => validateProductRedirects(rows, ['old-figure', 'figure']));
  assert.throws(() => validateProductRedirects(rows, ['unrelated-figure']));
  assert.throws(() => validateProductRedirects([...rows, ...rows], ['figure']));
  for (const from of ['../other', 'a/b', '.hidden', '', 'x'.repeat(181)]) {
    assert.throws(() => validateProductRedirects([{ from, to: 'figure' }], ['figure']), undefined, from);
  }
});

it('rejects a stale or mismatched private redirect list', () => {
  const products = [{ id: 'stable-id', slug: 'figure' }];
  const list = { version: 1, catalogIdentity: catalogIdentity(products), products: [{ from: 'old-figure', to: 'figure' }] };
  assert.deepEqual(readRedirectManifest(list, products), [{ from: 'old-figure', to: 'figure' }]);
  assert.throws(() => readRedirectManifest(list, [{ id: 'different-id', slug: 'figure' }]), /different product IDs or slugs/);
  assert.throws(() => readRedirectManifest({ ...list, version: 2 }, products), /version/);
});

it('uses the published site origin', () => {
  assert.equal(SITE_ORIGIN, SITE_URL);
});

it('finds manufacturing-source terms the API rejects, and nothing else', () => {
  for (const term of [
    '3D printing', 'for-3d-printing', '3D‑печать', '3Д ПЕЧАТЬ', '3D-друк',
    'Модель для друку', 'трёхмерная печать', '3D-принтер', '3Д-принт', '3D-Druck', 'impression 3D',
    'three-dimensional printing', '3D-pringting', 'ready-to-print', 'STL/OBJ', 'FDM',
  ]) assert.notDeepEqual(findCatalogSourceTerms(term), [], term);
  for (const term of ['Фігурка зі смоли', 'Фотополімерна смола', 'Resin garage kit', 'CA3D', 'Final Fantasy XV']) {
    assert.deepEqual(findCatalogSourceTerms(term), [], term);
  }
  assert.deepEqual(findCatalogSourceTerms('Hatsune Miku for 3D printing — STL files'), ['3D printing', 'STL']);
});

it('finds file labels fused to a code or name in catalogue values', () => {
  for (const sku of ['SSTL-FIGURE-01', 'CSTL-FIG-001', 'SPSTL-FIG-002', 'STLBIG-FIGURE', 'FIGURE-GI-SSTL-DEFAULT', 'FIG_C3D_01']) {
    assert.notDeepEqual(findCatalogCodeSourceTerms(sku), [], sku);
  }
  assert.deepEqual(findCatalogCodeSourceTerms('SSTL-FIGURE-01-STD'), ['SSTL']);
  for (const sku of ['CASTLEVANIA-ALUCARD-001', 'GHOSTLY-01', 'GG-FIGURE-V3']) assert.deepEqual(findCatalogCodeSourceTerms(sku), [], sku);
  assert.deepEqual(findCatalogValueSourceTerms('Фігурка за даними сторінки StudioSTL.'), ['StudioSTL']);
  for (const text of ['Фігурка з арки Demon Castle', 'Pikky Prints', 'CA3D']) assert.deepEqual(findCatalogValueSourceTerms(text), [], text);
  // Whole files also carry random IDs, so the file scan reports whole words only.
  assert.deepEqual(findCatalogSourceTerms('{"id":"cmpb0li7r002ho829sukdstl"}'), []);
});
