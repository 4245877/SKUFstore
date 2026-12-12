import { useEffect, useRef, useState } from 'react';
import { getCatalogProductBySlug, getCatalogProducts, type CatalogProductDetail, type CatalogProductListItem } from './api';
import type { FavoriteEntry } from './favorites';

type CurrentProduct = CatalogProductListItem | CatalogProductDetail;
type CurrentProducts = ReadonlyMap<string, CurrentProduct | null>;

// A few products are cheaper to ask for one by one; a long list would use up the
// API's request quota, while the whole catalogue takes only a couple of pages.
const ONE_BY_ONE = 5;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const REQUEST = { cache: 'no-store', retry: false, timeoutMs: 8_000 } as const;

/**
 * Today's catalogue data for favourites known only from this device; null means
 * that the catalogue does not have the product now. The saved list is already on
 * the screen: this corrects it in the background and stays silent without an
 * answer. Products are matched by id, because a slug may have changed since.
 */
export function useCurrentProducts(entries: readonly FavoriteEntry[], locale: string): CurrentProducts {
  const [current, setCurrent] = useState<CurrentProducts>(() => new Map());
  const checked = useRef(new Set<string>());
  const key = entries.map((entry) => entry.productId).sort().join('\n');

  useEffect(() => {
    const missing = new Map(entries.filter((entry) => !checked.current.has(entry.productId))
      .map((entry) => [entry.productId, entry.slug]));
    if (!missing.size) return;
    const controller = new AbortController();
    const init = { ...REQUEST, signal: controller.signal };

    function add(products: Array<readonly [string, CurrentProduct | null]>) {
      for (const [productId] of products) { checked.current.add(productId); missing.delete(productId); }
      if (products.length) setCurrent((previous) => new Map([...previous, ...products]));
    }

    async function update() {
      const seen = new Set<string>();
      let total = Number.POSITIVE_INFINITY;
      for (let page = 1; missing.size > ONE_BY_ONE && page <= MAX_PAGES; page += 1) {
        const { items, meta } = await getCatalogProducts({ page, limit: PAGE_SIZE, locale }, init);
        for (const item of items) seen.add(item.id);
        total = meta.total;
        add(items.filter((item) => missing.has(item.id)).map((item) => [item.id, item]));
        if (page >= meta.pageCount) break;
      }
      // A complete traversal proves the absence of everything it did not contain.
      if (seen.size >= total) { add([...missing.keys()].map((productId) => [productId, null])); return; }
      for (const [productId, slug] of [...missing]) {
        try {
          const product = await getCatalogProductBySlug(slug, init);
          // A namesake under the same address is not the product that was saved.
          if (product.id === productId) add([[productId, product]]);
        } catch (error) {
          if ((error as { status?: number }).status !== 404) throw error;
          add([[productId, null]]);
        }
      }
    }

    update().catch(() => { /* The saved data stays on the screen. */ });
    return () => controller.abort();
    // The key stands for the entries: their other fields do not matter here.
  }, [key, locale]);

  return current;
}
