'use client';

import { formatLocaleDate } from '../../../i18n/presentation';
import { countNoun } from '../../../i18n/presentation';
import { useI18n } from '../../../i18n/client';
import { resolveProductPresentation } from '../../../i18n/catalog-policy';
import type { PublishedLocale } from '../../../i18n/locales';
import type { Translator } from '../../../i18n/translate';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import Link from '../../../i18n/navigation';
import { useRouter } from '../../../i18n/navigation';
import s from './FavoritesPage.module.css';
import {
  getCatalogProducts,
  resolveMediaUrl,
  type AccountFavoriteItem,
  type CatalogProductListItem,
  type CatalogProductDetail,
} from '../../../lib/api';
import { favorites, type FavoriteEntry } from '../../../lib/favorites';
import { toFavorite } from '../../../lib/favorites-storage';
import { notices } from '../../../lib/notices';
import { useAccountSession } from '../../../lib/use-account-session';
import { useCurrentProducts } from '../../../lib/use-current-products';
import { useFavorites } from '../../../lib/use-favorites';
import {
  IconBow,
  IconCart,
  IconGrid,
  IconHeart,
  IconList,
  IconTrash,
} from '../../../components/icons';

type ViewMode = 'grid' | 'list';
type SortKey = 'added' | 'price-asc' | 'price-desc' | 'name';

type FavoriteItem = {
  productId: string;
  slug: string;
  name: string;
  series: string;
  price: number;
  /** Цена товара — это цена «від»: у него несколько активных вариаций с разной ценой. */
  hasPriceRange: boolean;
  currency: string;
  metaLabel: string | null;
  imageUrl: string | null;
  imageAlt: string | null;
  addedAt: string;
  /** The catalogue does not have the product now: nothing to open, choose or add up. */
  isUnavailable: boolean;
  entry: FavoriteEntry;
};

type FavoriteView = Omit<FavoriteItem, 'isUnavailable' | 'entry'>;
const NO_ENTRIES: readonly FavoriteEntry[] = [];

function formatPrice(value: number, currency: string) {
  return new Intl.NumberFormat('uk-UA', {
    style: 'currency',
    currency,
    maximumFractionDigits: 0,
  }).format(value);
}

function getSeriesLabel(t: Translator, ...values: Array<string | null | undefined>) {
  return values.find((value) => Boolean(value?.trim()))?.trim() ?? t('shop.skufnyaCatalog');
}

function getMetaLabel(...values: Array<string | null | undefined>) {
  return values.find((value) => Boolean(value?.trim()))?.trim() ?? null;
}

function mapAccountFavorite(t: Translator, source: AccountFavoriteItem, locale: PublishedLocale): FavoriteView {
  const item = resolveProductPresentation(source, locale);
  return {
    productId: item.productId,
    slug: item.slug,
    name: item.title,
    series: getSeriesLabel(t, 
      item.series,
      item.franchise?.name as string | undefined,
      item.brand?.name as string | undefined,
      item.category?.name as string | undefined,
    ),
    price: item.priceFrom,
    hasPriceRange: Boolean(item.pricing?.hasPriceRange),
    currency: item.currency,
    metaLabel: getMetaLabel(
      item.defaultVariant?.sizeLabel,
      item.category?.name as string | undefined,
    ),
    imageUrl: item.coverImage?.url ?? null,
    imageAlt: item.coverImage?.alt ?? item.title,
    addedAt: item.createdAt,
  };
}

function mapLocalFavorite(t: Translator, item: FavoriteEntry): FavoriteView {
  return {
    productId: item.productId,
    slug: item.slug,
    name: item.title,
    series: getSeriesLabel(t, item.series),
    price: item.priceFrom,
    hasPriceRange: Boolean(item.hasPriceRange),
    currency: item.currency,
    metaLabel: null,
    imageUrl: item.coverImage?.url ?? null,
    imageAlt: item.coverImage?.alt ?? item.title,
    addedAt: item.addedAt,
  };
}

function mapCatalogProduct(t: Translator, source: CatalogProductListItem | CatalogProductDetail, addedAt: string, locale: PublishedLocale): FavoriteView {
  const product = resolveProductPresentation(source, locale);
  return {
    productId: product.id,
    slug: product.slug,
    name: product.title,
    series: getSeriesLabel(t, 
      product.series,
      product.franchise?.name as string | undefined,
      product.brand?.name as string | undefined,
      product.category?.name as string | undefined,
    ),
    price: product.priceFrom,
    hasPriceRange: Boolean(product.pricing?.hasPriceRange),
    currency: product.currency,
    metaLabel: getMetaLabel(product.category?.name as string | undefined),
    imageUrl: product.coverImage?.url ?? null,
    imageAlt: product.coverImage?.alt ?? product.title,
    addedAt,
  };
}

/** The freshest data there is: the account's, then today's catalogue, then what was saved with the click. */
function toItem(t: Translator, entry: FavoriteEntry, locale: PublishedLocale, current?: CatalogProductListItem | CatalogProductDetail | null): FavoriteItem {
  const view = entry.account ? mapAccountFavorite(t, entry.account, locale)
    : current ? mapCatalogProduct(t, current, entry.addedAt, locale) : mapLocalFavorite(t, entry);
  return { ...view, entry, isUnavailable: !entry.account && (current === null || Boolean(entry.unavailableSince)) };
}

/** An unavailable product has no page to open. */
function ProductLink({ item, className, children }: { item: FavoriteItem; className?: string; children: ReactNode }) {
  return item.isUnavailable ? <span className={className}>{children}</span>
    : <Link href={`/product/${item.slug}`} className={className}>{children}</Link>;
}

function ItemPrice({ item }: { item: FavoriteItem }) {
  const { t } = useI18n();
  if (item.isUnavailable) return <>{t('favorites.unavailable')}</>;
  return <>{item.hasPriceRange ? t('shop.from') : ''}{formatPrice(item.price, item.currency)}</>;
}

function GridCard({
  item,
  onRemove,
  onAddToCart,
}: {
  item: FavoriteItem;
  onRemove: (item: FavoriteItem) => void;
  onAddToCart: (item: FavoriteItem) => void;
}) {
  const { locale, t, path } = useI18n();

  return (
    <article className={s.card}>
      <div className={s.cardImageWrap}>
        <ProductLink item={item} className={s.cardLink}>
          {item.imageUrl ? (
            <img
              src={resolveMediaUrl(item.imageUrl) || ''}
              alt={item.imageAlt || item.name}
              loading="lazy"
              decoding="async"
              className={s.cardImage}
            />
          ) : (
            <div className={s.cardImagePlaceholder}>
              <span className={s.cardImageIcon}>
                <IconBow size={44} strokeWidth={1.2} />
              </span>
              <span className={s.cardImageLabel}>{item.metaLabel || t('shop.figure_975')}</span>
            </div>
          )}
        </ProductLink>

        <button
          type="button"
          className={`${s.cardHeartBtn} ${s.isWished}`}
          onClick={() => onRemove(item)}
          title={t('shop.removeFromFavorites')}
          aria-label={t('shop.removeFromFavorites')}
        >
          <IconHeart size={16} filled />
        </button>

        {!item.isUnavailable && (
          <div className={s.cardActions}>
            <button type="button" className={s.cardBtn} onClick={() => onAddToCart(item)}>
              {t('shop.chooseAVariant')} </button>
          </div>
        )}
      </div>

      <div className={s.cardBody}>
        <p className={s.cardSeries}>{item.series}</p>
        <h3 className={s.cardName}>
          <ProductLink item={item}>{item.name}</ProductLink>
        </h3>

        <div className={s.cardMeta}>
          <span className={s.cardPrice}><ItemPrice item={item} /></span>
          <span className={s.cardScale}>{item.metaLabel || t('shop.figure_975')}</span>
        </div>

        <div className={s.cardFooter}>
          <span className={s.cardAddedDate}>{formatLocaleDate(item.addedAt, locale, 'short')}</span>
        </div>
      </div>
    </article>
  );
}

function ListCard({
  item,
  onRemove,
  onAddToCart,
}: {
  item: FavoriteItem;
  onRemove: (item: FavoriteItem) => void;
  onAddToCart: (item: FavoriteItem) => void;
}) {
  const { locale, t, path } = useI18n();

  return (
    <article className={s.listCard}>
      <div className={s.listCardImage}>
        {item.imageUrl ? (
          <img
            src={resolveMediaUrl(item.imageUrl) || ''}
            alt={item.imageAlt || item.name}
            loading="lazy"
            decoding="async"
            className={s.listCardImageFull}
          />
        ) : (
          <span className={s.listCardImagePlaceholderIcon}>
            <IconBow size={38} strokeWidth={1.2} />
          </span>
        )}
      </div>

      <div className={s.listCardBody}>
        <div className={s.listCardTop}>
          <p className={s.listCardSeries}>{item.series}</p>
          <h3 className={s.listCardName}>
            <ProductLink item={item}>{item.name}</ProductLink>
          </h3>
        </div>

        <div className={s.listCardBottom}>
          <span className={s.listCardPrice}><ItemPrice item={item} /></span>
          <div className={s.listCardMeta}>
            {item.metaLabel ? <span className={s.listCardScale}>{item.metaLabel}</span> : null}
          </div>
        </div>
      </div>

      <div className={s.listCardActions}>
        <button
          type="button"
          className={s.listCardActionBtn}
          onClick={() => onAddToCart(item)}
          disabled={item.isUnavailable}
        >
          <span className={s.listCardActionIcon}>
            <IconCart size={16} />
          </span>
          {t('shop.chooseAVariant')} </button>

        <button
          type="button"
          className={`${s.listCardActionBtn} ${s.listCardActionBtnDanger}`}
          onClick={() => onRemove(item)}
          title={t('shop.removeFromFavorites')}
          aria-label={t('shop.removeFromFavorites')}
        >
          <span className={s.listCardActionIcon}>
            <IconHeart size={16} filled />
          </span>
          {t('shop.remove')} </button>
      </div>
    </article>
  );
}

/** Says where the list on the screen comes from whenever that is not simply "from the server, just now". */
function ListStatus() {
  const { t } = useI18n();
  const { mode, status, problem, items, waiting } = useFavorites();
  const { endReason } = useAccountSession();
  const [isRetrying, setIsRetrying] = useState(false);
  const [isWaiting, setIsWaiting] = useState(false);
  const hasWaiting = waiting > 0;

  // An ordinary transfer after signing in takes a moment and needs no comment.
  useEffect(() => {
    if (!hasWaiting) { setIsWaiting(false); return; }
    const timer = setTimeout(() => setIsWaiting(true), 1_500);
    return () => clearTimeout(timer);
  }, [hasWaiting]);

  const sessionEnded = mode === 'guest' && endReason === 'expired';
  // With nothing at all to show, the page explains the problem in place of the list.
  const showProblem = problem !== null && (status === 'ready' || items.length > 0);
  if (!sessionEnded && !showProblem && !isWaiting) return null;
  return (
    <div className={s.listStatus} role="status">
      {sessionEnded && (
        <p>{t('favorites.signInToSee')}{' '}
          <Link href="/login?returnTo=%2Ffavorites%2F">{t('auth.signIn')}</Link></p>
      )}
      {showProblem && (
        <p>{t(problem === 'offline' ? 'favorites.savedWhileOffline' : 'favorites.savedWhileFailing')}{' '}
          <button
            type="button"
            disabled={isRetrying}
            onClick={() => { setIsRetrying(true); void favorites.reload().finally(() => setIsRetrying(false)); }}
          >
            {t('shop.checkAgain')}
          </button></p>
      )}
      {isWaiting && <p>{t('favorites.waiting', { count: waiting })}</p>}
    </div>
  );
}

/**
 * Earlier releases saved favourites here for guests and for signed-in customers
 * alike. Whose they are is unknown, so nothing moves without this confirmation.
 */
function RecoveryOffer() {
  const { t } = useI18n();
  const { recovery } = useFavorites();
  const { user } = useAccountSession();
  if (!recovery || !user) return null;
  if (recovery.declined) {
    return (
      <div className={s.listStatus}>
        <p>{t('favorites.recoveryDeclined', { count: recovery.count })}{' '}
          <button type="button" onClick={() => favorites.recover()}>{t('favorites.recoveryAccept')}</button></p>
      </div>
    );
  }
  return (
    <section className={s.recovery} aria-labelledby="favorites-recovery-title">
      <h2 id="favorites-recovery-title" className={s.recoveryTitle}>{t('favorites.recoveryTitle')}</h2>
      <p>{t('favorites.recoveryText', { count: recovery.count, account: user.email })}</p>
      <div className={s.recoveryActions}>
        <button type="button" className={s.emptyCta} onClick={() => favorites.recover()}>{t('favorites.recoveryAccept')}</button>
        <button type="button" className={s.toolbarBtn} onClick={() => favorites.keepOnDevice()}>{t('favorites.recoveryDecline')}</button>
      </div>
    </section>
  );
}

export default function FavoritesPage() {
  const { locale, t, path } = useI18n();

  const router = useRouter();
  const { mode, status, problem, items: entries, ids: favoriteIds } = useFavorites();
  const current = useCurrentProducts(mode === 'guest' ? entries : NO_ENTRIES, locale);
  const items = useMemo(
    () => entries.map((entry) => toItem(t, entry, locale, current.get(entry.productId))),
    [entries, current, locale],
  );
  const [view, setView] = useState<ViewMode>('grid');
  const [sort, setSort] = useState<SortKey>('added');
  const [isClearing, setIsClearing] = useState(false);
  const [isRetrying, setIsRetrying] = useState(false);
  const [suggestions, setSuggestions] = useState<CatalogProductListItem[]>([]);

  useEffect(() => {
    let active = true;

    void getCatalogProducts({ page: 1, limit: 8, locale })
      .then((response) => {
        if (!active) return;
        setSuggestions(response.items.map(product => resolveProductPresentation(product, locale)));
      })
      .catch((error) => {
        console.error(error);
      });

    return () => {
      active = false;
    };
  }, [locale]);

  const sorted = useMemo(() => {
    const arr = [...items];

    if (sort === 'added') arr.sort((a, b) => b.addedAt.localeCompare(a.addedAt));
    if (sort === 'price-asc') arr.sort((a, b) => a.price - b.price);
    if (sort === 'price-desc') arr.sort((a, b) => b.price - a.price);
    if (sort === 'name') arr.sort((a, b) => a.name.localeCompare(b.name, locale));

    return arr;
  }, [items, sort, locale]);

  const totalPrice = items.reduce((acc, item) => acc + (item.isUnavailable ? 0 : item.price), 0);

  const visibleSuggestions = useMemo(() => {
    return suggestions
      .filter((item) => !favoriteIds.has(item.id))
      .slice(0, 4);
  }, [suggestions, favoriteIds]);

  function handleAddToCart(item: FavoriteItem) {
    router.push(`/product/${encodeURIComponent(item.slug)}/`);
  }

  // The store reports failures itself, wherever the customer is by then.
  async function handleRemove(item: FavoriteItem) {
    if (await favorites.set(item.entry, false, item.name)) {
      notices.show({ tone: 'success', text: [{ key: 'shop.valueRemovedFromFavorites', values: { value1: item.name } }] });
    }
  }

  async function handleClearAll() {
    setIsClearing(true);
    await favorites.clear();
    setIsClearing(false);
  }

  async function handleAddSuggestion(product: CatalogProductListItem) {
    if (await favorites.set(toFavorite(product), true, product.title)) {
      notices.show({ tone: 'success', text: [{ key: 'shop.valueAddedToFavorites', values: { value1: product.title } }] });
    }
  }

  function handleRetry() {
    setIsRetrying(true);
    void favorites.reload().finally(() => setIsRetrying(false));
  }

  return (
    <div className={s.page}>
      <header className={s.pageHeader}>
        <div className={s.headerInner}>
          <div className={s.headerLeft}>
            <nav className={s.breadcrumb} aria-label={t('account.navigation')}>
              <Link href="/" className={s.breadcrumbLink}>{t('account.home')}</Link>
              <span className={s.breadcrumbSep}>›</span>
              <span className={s.breadcrumbCurrent}>{t('account.favorites_137')}</span>
            </nav>

            <p className={s.headerEyebrow}>{t('shop.favorites')}</p>
            <h1 className={s.headerTitle}>
              {t('shop.my')} <span className={s.headerTitleAccent}>{t('shop.favorites')}</span>
              <span className={s.headerTitleJp}>{t('shop.yourFavoriteFigures')}</span>
            </h1>
          </div>

          <div className={s.headerRight}>
            <div className={s.headerCount}>
              <span className={s.headerCountIcon}>
                <IconHeart size={17} filled />
              </span>
              <span className={s.headerCountText}>{items.length}</span>
              <span className={s.headerCountLabel}>{countNoun(t, locale, items.length, 'figures')}</span>
            </div>
          </div>
        </div>
      </header>

      {items.length > 0 && (
        <div className={s.toolbar} role="toolbar" aria-label={t('shop.manageFavorites')}>
          <div className={s.toolbarInner}>
            <div className={s.toolbarLeft}>
              <span className={`${s.toolbarTab} ${s.toolbarTabActive}`}>
                {t('shop.all')} <span className={s.toolbarTabCount}>{items.length}</span>
              </span>
            </div>

            <div className={s.toolbarRight}>
              <select
                className={s.sortSelect}
                value={sort}
                onChange={(e) => setSort(e.target.value as SortKey)}
                aria-label={t('shop.sort_1001')}
              >
                <option value="added">{t('shop.dateAdded')}</option>
                <option value="price-asc">{t('shop.priceLowToHigh_1003')}</option>
                <option value="price-desc">{t('shop.priceHighToLow_1004')}</option>
                <option value="name">{t('shop.name')}</option>
              </select>

              <div className={s.toolbarSep} />

              <div className={s.viewToggle} role="group" aria-label={t('shop.viewOptions')}>
                <button
                  type="button"
                  className={`${s.viewBtn} ${view === 'grid' ? s.viewBtnActive : ''}`}
                  onClick={() => setView('grid')}
                  aria-pressed={view === 'grid'}
                  title={t('shop.grid')}
                >
                  <IconGrid size={14} />
                </button>
                <button
                  type="button"
                  className={`${s.viewBtn} ${view === 'list' ? s.viewBtnActive : ''}`}
                  onClick={() => setView('list')}
                  aria-pressed={view === 'list'}
                  title={t('shop.list')}
                >
                  <IconList size={14} />
                </button>
              </div>

              <div className={s.toolbarSep} />

              <button
                type="button"
                className={`${s.toolbarBtn} ${s.toolbarBtnDanger}`}
                onClick={() => void handleClearAll()}
                disabled={isClearing}
              >
                <IconTrash size={13} />
                {isClearing ? t('favorites.clearing') : t('shop.clearAll')} </button>
            </div>
          </div>
        </div>
      )}

      <main className={s.main}>
        <ListStatus />
        <RecoveryOffer />
        {items.length === 0 && status === 'loading' ? (
          <div className={s.emptyState} role="status" aria-live="polite">
            <div className={s.emptyIllustration} aria-hidden="true">
              <div className={s.emptyCircle}>
                <IconHeart size={56} strokeWidth={1} />
              </div>
              <div className={s.emptyDot} />
              <div className={s.emptyDot} />
            </div>
            <span className={s.emptyJp}>{t('shop.loading_1010')}</span>
            <h2 className={s.emptyTitle}>{t('shop.loadingFavorites')}</h2>
          </div>
        ) : items.length === 0 && status === 'unavailable' ? (
          <div className={s.emptyState} role="status" aria-live="polite">
            <div className={s.emptyIllustration} aria-hidden="true">
              <div className={s.emptyCircle}>
                <IconHeart size={56} strokeWidth={1} />
              </div>
              <div className={s.emptyDot} />
              <div className={s.emptyDot} />
            </div>
            <h2 className={s.emptyTitle}>
              {t(problem === 'offline' ? 'favorites.offlineTitle' : 'favorites.failedTitle')}
            </h2>
            <p className={s.emptyText}>
              {t(problem === 'offline' ? 'favorites.offlineText' : 'favorites.failedText')} </p>
            <button type="button" className={s.emptyCta} onClick={handleRetry} disabled={isRetrying}>
              {t('shop.checkAgain')} </button>
          </div>
        ) : items.length === 0 ? (
          <div className={s.emptyState} role="status" aria-live="polite">
            <div className={s.emptyIllustration} aria-hidden="true">
              <div className={s.emptyCircle}>
                <IconBow size={60} strokeWidth={1} />
              </div>
              <div className={s.emptyDot} />
              <div className={s.emptyDot} />
            </div>
            <span className={s.emptyJp}>{t('shop.emptyList')}</span>
            <h2 className={s.emptyTitle}>
              {t('shop.nothingSaved')} <span className={s.emptyTitleAccent}>{t('shop.yet')}</span>
            </h2>
            <p className={s.emptyText}>
              {t('shop.saveFiguresYouLikeBySelectingThe')} </p>
            <Link href="/catalog" className={s.emptyCta}>
              {t('shop.browseCatalog')} </Link>
          </div>
        ) : view === 'grid' ? (
          <div className={s.grid} role="list" aria-label={t('shop.favoriteFigures')}>
            {sorted.map((item) => (
              <div key={item.productId} role="listitem">
                <GridCard
                  item={item}
                  onRemove={(favorite) => void handleRemove(favorite)}
                  onAddToCart={handleAddToCart}
                />
              </div>
            ))}
          </div>
        ) : (
          <div className={s.gridList} role="list" aria-label={t('shop.favoriteFigures')}>
            {sorted.map((item) => (
              <div key={item.productId} role="listitem">
                <ListCard
                  item={item}
                  onRemove={(favorite) => void handleRemove(favorite)}
                  onAddToCart={handleAddToCart}
                />
              </div>
            ))}
          </div>
        )}
      </main>

      {visibleSuggestions.length > 0 && (
        <section className={s.suggestions} aria-label={t('shop.youMayAlsoLike_1019')}>
          <div className={s.suggestionsInner}>
            <div className={s.suggestionsHead}>
              <div>
                <p className={s.suggestionsLabel}>{t('shop.recommended')}</p>
                <h2 className={s.suggestionsTitle}>
                  {t('shop.youMay')} <span className={s.suggestionsTitleAccent}>{t('shop.alsoLike')}</span>
                </h2>
              </div>
              <Link href="/catalog" className={s.suggestionsLink}>
                {t('shop.fullCatalog')} </Link>
            </div>

            <div className={s.suggestionsGrid}>
              {visibleSuggestions.map((item) => (
                <article key={item.id} className={s.suggestCard}>
                  <div className={s.suggestCardImageWrap}>
                    <Link href={`/product/${item.slug}`} className={s.cardLink}>
                      {item.coverImage?.url ? (
                        <img
                          src={resolveMediaUrl(item.coverImage.url) || ''}
                          alt={item.coverImage.alt || item.title}
                          loading="lazy"
                          decoding="async"
                          className={s.cardImage}
                        />
                      ) : (
                        <div className={s.suggestCardImagePlaceholder}>
                          <IconBow size={36} strokeWidth={1.2} />
                        </div>
                      )}
                    </Link>
                  </div>

                  <div className={s.suggestCardBody}>
                    <p className={s.suggestCardSeries}>
                      {getSeriesLabel(t, 
                        item.series,
                        item.franchise?.name as string | undefined,
                        item.brand?.name as string | undefined,
                        item.category?.name as string | undefined,
                      )}
                    </p>

                    <h3 className={s.suggestCardName}>
                      <Link href={`/product/${item.slug}`}>{item.title}</Link>
                    </h3>

                    <div className={s.suggestCardBottom}>
                      <span className={s.suggestCardPrice}>
                        {item.pricing?.hasPriceRange ? t('shop.from') : ''}
                        {formatPrice(item.priceFrom, item.currency)}
                      </span>

                      <button
                        type="button"
                        className={s.suggestCardWishBtn}
                        onClick={() => void handleAddSuggestion(item)}
                        title={t('shop.saveToFavorites')}
                        aria-label={t('shop.saveToFavorites')}
                      >
                        <IconHeart size={14} />
                      </button>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          </div>
        </section>
      )}

      {items.length > 0 && (
        <div
          className={`${s.summaryBar} ${s.summaryBarVisible}`}
          role="complementary"
          aria-label={t('shop.favoritesSummary')}
        >
          <div className={s.summaryBarInner}>
            <div className={s.summaryInfo}>
              <div className={s.summaryItem}>
                <span className={s.summaryItemLabel}>{t('shop.figures_1028')}</span>
                <span className={s.summaryItemValue}>{items.length}</span>
              </div>

              <div className={s.summaryDivider} />

              <div className={s.summaryItem}>
                <span className={s.summaryItemLabel}>{t('shop.totalValue')}</span>
                <span className={`${s.summaryItemValue} ${s.summaryItemValueAccent}`}>
                  {formatPrice(totalPrice, items[0]?.currency || 'UAH')}
                </span>
              </div>
            </div>

            <div className={s.summaryActions}>
              <Link href="/catalog" className={s.summaryBtnSecondary}>
                {t('shop.continueBrowsing')} </Link>
              <p>{t('shop.chooseAVariantAndColorOnEach')}</p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
