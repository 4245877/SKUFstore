import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

/** Same origin as SITE_URL in src/i18n/metadata.ts; test/catalog-redirects.test.ts keeps them equal. */
export const SITE_ORIGIN = 'https://www.skufnya.com';

function isSlug(value) {
  return typeof value === 'string' && value.length <= 180 && /[\p{L}\p{N}]/u.test(value) &&
    /^[\p{L}\p{M}\p{N}._~-]+$/u.test(value) && !value.startsWith('.');
}

/**
 * @param {unknown} entries
 * @param {string[]} canonicalSlugs
 * @returns {{ from: string, to: string }[]}
 */
export function validateProductRedirects(entries, canonicalSlugs) {
  assert.ok(Array.isArray(entries), 'Missing product redirects in the private redirect list');
  const canonical = new Set(canonicalSlugs);
  const sources = new Set();
  return entries.map((entry) => {
    assert.ok(entry && isSlug(entry.from) && isSlug(entry.to), 'Invalid product redirect');
    assert.ok(!canonical.has(entry.from), 'Product redirect shadows a canonical URL');
    assert.ok(canonical.has(entry.to), 'Product redirect must target an exported product');
    assert.ok(!sources.has(entry.from), 'Duplicate product redirect');
    sources.add(entry.from);
    return { from: entry.from, to: entry.to };
  }).sort((a, b) => a.from.localeCompare(b.from, 'en'));
}

export function catalogIdentity(products) {
  const identities = products.map(({ id, slug }) => [id, slug]).sort();
  return createHash('sha256').update(JSON.stringify(identities)).digest('hex');
}

/** Reads the private list from GET /api/storefront-build/redirects for the catalogue this build rendered. */
export function readRedirectManifest(manifest, products) {
  assert.equal(manifest?.version, 1, 'Unsupported private redirect list version');
  assert.equal(manifest.catalogIdentity, catalogIdentity(products), 'Redirect list and static catalogue have different product IDs or slugs');
  return validateProductRedirects(manifest.products, products.map(({ slug }) => slug));
}

const LOCALES = [
  { locale: 'uk', prefix: '', title: 'Сторінку перенесено | SKUFnya', link: 'Перейти на сторінку товару' },
  { locale: 'en', prefix: '/en', title: 'Page moved | SKUFnya', link: 'Go to the product page' },
];

function escapeHtml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/**
 * GitHub Pages cannot answer with HTTP 301, so every historical product URL
 * gets a static page with an instant meta refresh and a canonical link, which
 * Google treats as a permanent redirect. The script keeps the query string
 * and, like Next Link, the optional Pages basePath. The old slug appears only
 * in the file path, never in the page.
 */
export function productRedirectPages(redirects, basePath = '') {
  return redirects.flatMap(({ from, to }) => LOCALES.map(({ locale, prefix, title, link }) => {
    const target = `${prefix}/product/${encodeURIComponent(to)}/`;
    const absolute = escapeHtml(SITE_ORIGIN + target);
    const html = [
      '<!DOCTYPE html>',
      `<html lang="${locale}">`,
      '<head>',
      '<meta charset="utf-8">',
      `<title>${title}</title>`,
      '<meta name="robots" content="noindex">',
      `<link rel="canonical" href="${absolute}">`,
      `<meta http-equiv="refresh" content="0; url=${absolute}">`,
      `<script>location.replace(${JSON.stringify(basePath + target)}+location.search+location.hash)</script>`,
      '</head>',
      '<body>',
      `<p><a href="${absolute}">${link}</a></p>`,
      '</body>',
      '</html>',
      '',
    ].join('\n');
    return { locale, file: `${prefix ? prefix.slice(1) + '/' : ''}product/${from}/index.html`, target, html };
  }));
}
