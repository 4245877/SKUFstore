import { getSourceProductPresentation } from '../i18n/catalog-policy.ts';
import { readStored, writeStored } from './browser-page.ts';

/** What a card needs to show a saved product before, or without, an answer from the API. */
export type FavoriteSnapshot = {
  productId: string;
  slug: string;
  title: string;
  series?: string | null;
  priceFrom: number;
  /** У товара несколько активных вариаций с разной ценой: цену подписываем «від». */
  hasPriceRange?: boolean;
  currency: string;
  isAdult?: boolean;
  coverImage?: { url: string; alt: string | null } | null;
};

/**
 * A product saved on this device. Every record says whose it is:
 * - `owner` — an account it is being moved to; nobody else may see it;
 * - `origin: 'guest'` — saved while nobody was signed in, so it follows the next sign-in;
 * - neither — saved by an earlier release, which wrote here for guests and for
 *   signed-in customers alike. Its owner is unknown: only a person can tell.
 */
export type LocalFavorite = FavoriteSnapshot & {
  addedAt: string;
  origin?: 'guest';
  owner?: string;
  /** Accounts that chose to leave a record of unknown owner on the device. */
  declinedBy?: string[];
  /** When the API last answered that the product is not available. */
  unavailableSince?: string;
};

export const FAVORITES_KEY = 'skufnya:favorites';

type Image = { url: string; alt: string | null; isCover?: boolean };
type Named = { name?: string } | null;
type CatalogProduct = {
  id: string; slug: string; title: string; priceFrom: number; currency: string; isAdult: boolean;
  pricing?: { hasPriceRange: boolean }; series?: string | null;
  franchise?: Named; brand?: Named; category?: Named;
  coverImage?: Image | null; images?: Image[];
};

/** The same record whichever heart was clicked, in the language of the catalogue itself. */
export function toFavorite(source: CatalogProduct): FavoriteSnapshot {
  const product = getSourceProductPresentation(source);
  const cover = product.coverImage ?? product.images?.find((image) => image.isCover) ?? product.images?.[0];
  return {
    productId: product.id, slug: product.slug, title: product.title,
    series: product.series ?? product.franchise?.name ?? product.brand?.name ?? product.category?.name ?? null,
    priceFrom: product.priceFrom, hasPriceRange: product.pricing?.hasPriceRange === true,
    currency: product.currency, isAdult: product.isAdult,
    coverImage: cover ? { url: cover.url, alt: cover.alt ?? product.title } : null,
  };
}

export const isUnowned = (item: LocalFavorite) => !item.owner;
export const isGuestRecord = (item: LocalFavorite) => !item.owner && item.origin === 'guest';
export const isLegacyRecord = (item: LocalFavorite) => !item.owner && item.origin !== 'guest';

const text = (value: unknown) => (typeof value === 'string' ? value : '');

function toRecord(value: unknown): LocalFavorite | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<LocalFavorite>;
  if (!text(raw.productId) || !text(raw.slug)) return null;
  return {
    ...raw,
    productId: raw.productId!, slug: raw.slug!, title: text(raw.title) || raw.slug!,
    priceFrom: Number.isFinite(raw.priceFrom) ? raw.priceFrom! : 0, currency: text(raw.currency) || 'UAH',
    addedAt: text(raw.addedAt),
    declinedBy: Array.isArray(raw.declinedBy) ? raw.declinedBy : undefined,
  };
}

function parse(raw: string | null): LocalFavorite[] {
  let values: unknown;
  try { values = JSON.parse(raw ?? '[]'); } catch { return []; }
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  return values.map(toRecord).filter((item): item is LocalFavorite => {
    if (!item) return false;
    const key = JSON.stringify([item.productId, item.owner ?? null]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export type FavoritesStorageDeps = { read(): string | null; write(value: string): boolean };

export function createFavoritesStorage(deps: FavoritesStorageDeps) {
  return {
    /** Reading never writes: merely opening a page must not touch saved data. */
    all: () => parse(deps.read()),
    /**
     * Always starts from what is stored now, so that tabs do not undo each other.
     * Returns false when the browser did not save the change.
     */
    update(change: (items: LocalFavorite[]) => LocalFavorite[]): boolean {
      const before = parse(deps.read());
      const after = change(before);
      return after === before || JSON.stringify(after) === JSON.stringify(before) || deps.write(JSON.stringify(after));
    },
  };
}

export type FavoritesStorage = ReturnType<typeof createFavoritesStorage>;

export const favoritesStorage = createFavoritesStorage({
  read: () => readStored('localStorage', FAVORITES_KEY),
  write: (value) => writeStored('localStorage', FAVORITES_KEY, value),
});
