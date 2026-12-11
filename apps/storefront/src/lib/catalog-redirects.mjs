import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

function isSlug(value) {
  return typeof value === 'string' && value.length <= 180 && /[\p{L}\p{N}]/u.test(value) &&
    /^[\p{L}\p{M}\p{N}._~-]+$/u.test(value);
}

/**
 * @param {unknown} entries
 * @param {string[]} canonicalSlugs
 * @returns {{ from: string, to: string }[]}
 */
export function validateProductRedirects(entries, canonicalSlugs) {
  assert.ok(Array.isArray(entries), 'Missing product redirects in the private release file');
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

export function renderNginxProductRedirects(redirects, basePath = '') {
  assert.match(basePath, /^(?:\/[a-z0-9_-]+)*$/i, 'Invalid redirect base path');
  const lines = ['# Generated from the catalogue snapshot used to build this release.'];
  for (const { from, to } of redirects) {
    assert.ok(isSlug(from) && isSlug(to), 'Invalid product redirect');
    const source = from.replaceAll('.', '\\.');
    for (const prefix of [`${basePath}/product`, `${basePath}/en/product`]) {
      const oldPath = `${prefix}/${source}`;
      const target = `${prefix}/${encodeURIComponent(to)}/`;
      lines.push(`~^${oldPath}(?:/|/index\\.html)?$ ${target};`);
      lines.push(`~^${oldPath}/index\\.txt$ ${target}index.txt;`);
    }
  }
  return lines.join('\n') + '\n';
}

export function catalogIdentity(products) {
  const identities = products.map(({ id, slug }) => [id, slug]).sort();
  return createHash('sha256').update(JSON.stringify(identities)).digest('hex');
}

export function readRedirectManifest(manifest, products) {
  assert.equal(manifest?.version, 1, 'Unsupported private redirect file version');
  assert.equal(manifest.catalogIdentity, catalogIdentity(products), 'Redirect file and static catalogue have different product IDs or slugs');
  assert.ok(Array.isArray(manifest.images), 'Missing image redirect list');
  return {
    products: validateProductRedirects(manifest.products, products.map(({ slug }) => slug)),
    images: manifest.images,
  };
}

export function renderNginxImageRedirects(entries) {
  const imageKey = /^catalog\/(?:thumbs\/|large\/|og\/)?[A-Za-z0-9][A-Za-z0-9._-]*\.(?:jpe?g|png|webp|avif)$/i;
  const sources = new Set();
  const lines = ['# Include inside the public API server that serves /uploads/.'];
  for (const { from, to } of entries) {
    assert.ok(typeof from === 'string' && typeof to === 'string' && imageKey.test(from) && imageKey.test(to),
      'Image redirect must use local catalogue keys');
    assert.ok(!sources.has(from) && !entries.some(entry => entry.from === to), 'Duplicate or chained image redirect');
    sources.add(from);
    lines.push(`location = /uploads/${from} {`,
      '    add_header Cache-Control "public, max-age=300";',
      `    return 301 /uploads/${to}$is_args$args;`, '}');
  }
  return lines.join('\n') + '\n';
}
