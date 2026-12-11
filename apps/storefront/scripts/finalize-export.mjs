// Next 15.0 requires a parameter even for an intentionally empty static catalog.
// Remove its internal 404 placeholder from the final deploy artifact, never a product.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { productRedirectPages, readRedirectManifest } from '../src/lib/catalog-redirects.mjs';
const root = path.resolve('out');
if (process.env.DEPLOY_TARGET === 'pages' && fs.existsSync(root)) {
  const snapshot = JSON.parse(fs.readFileSync('.next/cache/skufnya-build/catalog-snapshot.json'));
  // The Pages workflow fetches the private list of historical product slugs;
  // a local build without CATALOG_REDIRECTS_FILE writes no redirect pages.
  const manifestPath = process.env.CATALOG_REDIRECTS_FILE;
  const redirects = manifestPath
    ? readRedirectManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')), snapshot.items)
    : [];
  const basePath = process.env.USE_BASE_PATH === 'true' ? (process.env.NEXT_PUBLIC_BASE_PATH ?? '').replace(/\/+$/, '') : '';
  const pages = productRedirectPages(redirects, basePath);
  for (const page of pages) {
    const file = path.join(root, page.file);
    assert.ok(!fs.existsSync(file), `Redirect page would replace an exported page: ${page.file}`);
    assert.ok(fs.existsSync(path.join(root, decodeURIComponent(page.target), 'index.html')), `Redirect target has no exported page: ${page.target}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, page.html);
  }
  // Outside `out`: the verifiers need the list, the published artifact does not.
  fs.writeFileSync('.next/catalog-redirect-pages.json', JSON.stringify({
    version: 1, pages: pages.map(({ locale, file, target }) => ({ locale, file, target })),
  }, null, 2) + '\n');
  if (pages.length) console.log(`[catalog-export] wrote ${pages.length} product redirect pages`);
  if (snapshot.count === 0 && snapshot.items.length === 0 && snapshot.emptyConfirmed === true) {
    for (const prefix of ['product', 'en/product']) {
      const directory = path.join(root, prefix, '_skuf-empty-catalog');
      const html = path.join(directory, 'index.html');
      if (fs.existsSync(html)) {
        assert.ok(fs.readFileSync(html, 'utf8').includes('noindex'), 'Empty-catalog placeholder must be a 404');
        assert.ok(!fs.readFileSync(html, 'utf8').includes('"@type":"Product"'), 'Refusing to remove a product');
      }
      fs.rmSync(directory, { recursive: true, force: true });
      fs.rmSync(directory + '.txt', { force: true });
      fs.rmSync(directory + '.html', { force: true });
    }
    console.log('[catalog-export] confirmed empty catalog; removed internal Next 15 static 404 placeholders');
  }
}
