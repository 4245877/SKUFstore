import { publicCatalogAttributes } from './public-catalog-attributes.ts';
import { clearPrivateOrderData } from './private-session.ts';
import { beginOrderAttempt, clearOrderAttempt } from './order-attempt.ts';
import type { LocalizedCatalogFields } from '../i18n/catalog-policy';
import { ApiConnectionError } from './catalog-errors.ts';

// apps/storefront/src/lib/api.ts

function normalizeBaseUrl(value?: string) {
  return value?.trim().replace(/\/+$/, '') ?? '';
}

const IS_PAGES_BUILD = process.env.DEPLOY_TARGET === 'pages';

const INTERNAL_API_URL = normalizeBaseUrl(process.env.API_INTERNAL_URL);
const PUBLIC_API_URL = normalizeBaseUrl(process.env.NEXT_PUBLIC_API_URL);
const PUBLIC_MEDIA_URL =
  normalizeBaseUrl(process.env.NEXT_PUBLIC_MEDIA_URL) || PUBLIC_API_URL;

function getApiBase() {
  if (typeof window === 'undefined') {
    if (IS_PAGES_BUILD) {
      return PUBLIC_API_URL || INTERNAL_API_URL;
    }

    return INTERNAL_API_URL || PUBLIC_API_URL;
  }

  return PUBLIC_API_URL;
}

export function buildApiUrl(path: string) {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const base = getApiBase();
  return base ? `${base}${normalizedPath}` : normalizedPath;
}

function normalizeStorageKey(value?: string | null) {
  const trimmed = value?.trim().replace(/^\/+/, '') ?? '';

  if (!trimmed) return '';

  return trimmed
    .replace(/^uploads\/media\/+/i, '')
    .replace(/^uploads\/+/i, '')
    .replace(/^media\/+/i, '');
}

function normalizeUploadsPath(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return '';

  const normalized = normalizeStorageKey(trimmed);

  return normalized ? `/uploads/${normalized}` : '';
}

function toUploadsPath(value: string) {
  const trimmed = value.trim();

  if (!trimmed) return '';

  if (/^(data|blob):/i.test(trimmed)) return trimmed;

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      return normalizeUploadsPath(`${url.pathname}${url.search}${url.hash}`);
    } catch {
      return normalizeUploadsPath(trimmed);
    }
  }

  if (trimmed.startsWith('/uploads/')) {
    return normalizeUploadsPath(trimmed);
  }

  return normalizeUploadsPath(trimmed);
}

type ApiErrorPayload = {
  error?: string;
  message?: string;
  details?: unknown;
};

type ApiFetchInit = RequestInit & {
  next?: { revalidate?: number; tags?: string[] };
  retry?: boolean;
  maxAttempts?: number;
  timeoutMs?: number;
  /** Потолок на все попытки вместе с паузами между ними. */
  totalBudgetMs?: number;
};

type AnyRecord = Record<string, any>;

const RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

/**
 * Во время `next build` страницу убивает `staticPageGenerationTimeout` — 60
 * секунд по умолчанию. Любой бюджет одного HTTP-запроса обязан с запасом
 * помещаться внутрь этого окна: иначе медленный API виден в логе Actions не как
 * ошибка запроса, а как безымянное «page took more than 60 seconds», после чего
 * Next повторяет страницу ещё дважды и роняет весь экспорт.
 *
 * Отсюда правило: попытка короче окна страницы в разы, а сумма всех попыток и
 * пауз между ними — тоже короче окна. Тогда недоступный API даёт понятную
 * ошибку за секунды, а не съедает 60 c x 3.
 */
const STATIC_PAGE_GENERATION_TIMEOUT_MS = 60_000;
const BUILD_ATTEMPT_TIMEOUT_MS = 8_000;
const BUILD_TOTAL_BUDGET_MS = Math.floor(STATIC_PAGE_GENERATION_TIMEOUT_MS / 3);

const MAX_API_FETCH_ATTEMPTS = IS_PAGES_BUILD ? 3 : 5;
const DEFAULT_API_FETCH_TIMEOUT_MS = IS_PAGES_BUILD
  ? BUILD_ATTEMPT_TIMEOUT_MS
  : 20_000;
const MAX_RETRY_DELAY_MS = IS_PAGES_BUILD ? 2_000 : 15_000;
// Retry-After от @fastify/rate-limit доходит до 60 секунд — ровно столько живёт
// страница целиком. На сборке ждём заметно меньше и предпочитаем сдаться с
// ошибкой, чем молча упереться в таймаут генерации.
const MAX_RETRY_AFTER_MS = IS_PAGES_BUILD ? 5_000 : 60_000;

const API_DEBUG =
  IS_PAGES_BUILD || process.env.STOREFRONT_API_DEBUG === '1';

function logApiAttempt(fields: Record<string, string | number>) {
  if (!API_DEBUG || typeof window !== 'undefined') return;

  // Только метод, путь и тайминги: query у витрины — это page/limit, а тела,
  // заголовки и куки в лог не попадают.
  const line = Object.entries(fields)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');

  console.log(`[api] ${line}`);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(value: string | null) {
  if (!value) return null;

  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }

  const dateMs = Date.parse(value);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }

  return null;
}

function getRetryDelayMs(response: Response, bodyText: string, attempt: number) {
  const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));

  if (retryAfterMs !== null) {
    return Math.min(retryAfterMs, MAX_RETRY_AFTER_MS);
  }

  const bodyMatch = bodyText.match(/retry in\s+(\d+)\s+seconds?/i);

  if (bodyMatch?.[1]) {
    return Math.min(Number(bodyMatch[1]) * 1000, MAX_RETRY_AFTER_MS);
  }

  return Math.min(1000 * 2 ** attempt, MAX_RETRY_DELAY_MS);
}

function getNetworkRetryDelayMs(attempt: number) {
  return Math.min(1000 * 2 ** attempt, MAX_RETRY_DELAY_MS);
}

function parsePayload<T>(bodyText: string): T | ApiErrorPayload | null {
  if (!bodyText) return null;

  try {
    return JSON.parse(bodyText) as T | ApiErrorPayload;
  } catch {
    return null;
  }
}

export async function apiFetch<T>(path: string, init: ApiFetchInit = {}): Promise<T> {
  const {
    retry = true,
    maxAttempts,
    timeoutMs = DEFAULT_API_FETCH_TIMEOUT_MS,
    totalBudgetMs = IS_PAGES_BUILD ? BUILD_TOTAL_BUDGET_MS : undefined,
    ...fetchInit
  } = init;

  const startedAt = Date.now();
  const deadline =
    totalBudgetMs === undefined ? null : startedAt + totalBudgetMs;
  const remainingBudget = () =>
    deadline === null ? Number.POSITIVE_INFINITY : deadline - Date.now();

  const headers = new Headers(fetchInit.headers ?? {});

  // Content-Type описывает тело, поэтому без тела его нет: API отклоняет пустой
  // JSON (400), а GET с этим заголовком браузер предваряет лишним CORS-preflight.
  // JSON у витрины — всегда строка; FormData, URLSearchParams и Blob сообщают
  // свой тип сами.
  if (typeof fetchInit.body === 'string' && fetchInit.body !== '' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const url = buildApiUrl(path);
  const safeMethod = ['GET', 'HEAD', 'OPTIONS'].includes((fetchInit.method ?? 'GET').toUpperCase());
  const attempts =
    retry === false || !safeMethod ? 1 : Math.max(1, maxAttempts ?? MAX_API_FETCH_ATTEMPTS);

  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (fetchInit.signal?.aborted) throw fetchInit.signal.reason ?? new DOMException('Request cancelled', 'AbortError');
    const budgetLeft = remainingBudget();

    if (budgetLeft <= 0) {
      const spent = Date.now() - startedAt;
      const error = new Error(
        `Request budget of ${totalBudgetMs}ms exhausted for ${path} after ${attempt} attempt(s) (${spent}ms)`,
      );

      logApiAttempt({
        path,
        attempt: `${attempt}/${attempts}`,
        outcome: 'budget-exhausted',
        spentMs: spent,
      });

      throw lastError instanceof Error ? lastError : error;
    }

    // Таймаут попытки не может пережить общий бюджет: иначе последняя попытка
    // утащила бы страницу за её собственный лимит генерации.
    const attemptTimeoutMs = Math.max(1, Math.min(timeoutMs, budgetLeft));
    const attemptStartedAt = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), attemptTimeoutMs);

    const externalSignal = fetchInit.signal;
    const abortFromExternalSignal = () => controller.abort();

    if (externalSignal?.aborted) {
      controller.abort();
    } else {
      externalSignal?.addEventListener('abort', abortFromExternalSignal, {
        once: true,
      });
    }

    let response: Response;
    let bodyText = '';

    try {
      response = await fetch(url, {
        ...fetchInit,
        headers,
        signal: controller.signal,
      });

      bodyText = await response.text();
    } catch (error) {
      // Navigation/unmount cancellation is not an outage and must not retry.
      if (externalSignal?.aborted) throw error;
      const timedOut = controller.signal.aborted;
      const connectionError = new ApiConnectionError(timedOut ? 'timeout' : 'network', error);
      lastError = connectionError;

      logApiAttempt({
        path,
        attempt: `${attempt + 1}/${attempts}`,
        outcome: timedOut ? 'timeout' : 'network-error',
        durationMs: Date.now() - attemptStartedAt,
        timeoutMs: attemptTimeoutMs,
      });

      if (attempt < attempts - 1) {
        const delayMs = Math.min(
          getNetworkRetryDelayMs(attempt),
          Math.max(0, remainingBudget()),
        );

        if (delayMs > 0 || remainingBudget() > 0) {
          await sleep(delayMs);
          continue;
        }
      }

      throw connectionError;
    } finally {
      clearTimeout(timeout);
      externalSignal?.removeEventListener('abort', abortFromExternalSignal);
    }

    const payload = parsePayload<T>(bodyText);

    logApiAttempt({
      path,
      attempt: `${attempt + 1}/${attempts}`,
      outcome: response.ok ? 'ok' : `http-${response.status}`,
      durationMs: Date.now() - attemptStartedAt,
      timeoutMs: attemptTimeoutMs,
      rateLimitRemaining: response.headers.get('x-ratelimit-remaining') ?? '-',
    });

    if (response.ok) {
      return payload as T;
    }
    if (attempt < attempts - 1 && RETRY_STATUSES.has(response.status)) {
      const delayMs = Math.min(
        getRetryDelayMs(response, bodyText, attempt),
        Math.max(0, remainingBudget()),
      );

      if (remainingBudget() > delayMs) {
        await sleep(delayMs);
        continue;
      }
    }

    const errorPayload = payload as ApiErrorPayload | null;

    const error = new Error(
      errorPayload?.message ||
        errorPayload?.error ||
        bodyText ||
        `Request failed with status ${response.status}`,
    ) as Error & { status?: number; payload?: ApiErrorPayload | null };

    error.status = response.status;
    error.payload = errorPayload;

    throw error;
  }

  throw lastError instanceof Error ? lastError : new Error(`Request failed for ${path}`);
}

/** The session is missing, expired or revoked. A failed connection proves nothing about it. */
export function isAuthError(error: unknown) {
  const status = (error as { status?: number } | null)?.status;
  return status === 401 || status === 403;
}

async function apiFetchWithSession<T>(path: string, init: ApiFetchInit = {}): Promise<T> {
  return apiFetch<T>(path, {
    ...init,
    credentials: 'include',
    cache: 'no-store',
  });
}

export function resolveMediaUrl(path?: string | null) {
  if (!path) return null;
  if (/^(data|blob):/i.test(path)) return path;

  const mediaPath = toUploadsPath(path);
  if (!mediaPath) return null;

  return PUBLIC_MEDIA_URL ? `${PUBLIC_MEDIA_URL}${mediaPath}` : mediaPath;
}

export type CatalogCategoryTreeItem = {
  id: string;
  slug: string;
  name: string;
  children: CatalogCategoryTreeItem[];
  productCount?: number;
};

type RawCatalogCategoryTreeItem = {
  id?: string | null;
  slug?: string | null;
  name?: string | null;
  productCount?: number | null;
  children?: RawCatalogCategoryTreeItem[] | null;
};

function normalizeCategoryTree(
  items: RawCatalogCategoryTreeItem[] | null | undefined,
): CatalogCategoryTreeItem[] {
  if (!Array.isArray(items)) return [];

  return items
    .filter((item): item is RawCatalogCategoryTreeItem => Boolean(item?.slug && item?.name))
    .map((item) => ({
      id: item.id ?? item.slug ?? '',
      slug: item.slug ?? '',
      name: item.name ?? '',
      productCount: typeof item.productCount === 'number' ? item.productCount : undefined,
      children: normalizeCategoryTree(item.children),
    }));
}

export type CatalogEntityRef = {
  id?: string;
  slug?: string;
  name?: string;
  [key: string]: any;
} | null;

function normalizeEntityRef(value: unknown): CatalogEntityRef {
  if (!value || typeof value !== 'object') return null;

  const record = value as AnyRecord;

  return {
    ...record,
    id: typeof record.id === 'string' ? record.id : undefined,
    slug: typeof record.slug === 'string' ? record.slug : undefined,
    name: typeof record.name === 'string' ? record.name : undefined,
  };
}

export type HomeProductItem = LocalizedCatalogFields & {
  id: string;
  pricing: ProductPricing;
  title: string;
  slug: string;
  saleType: string;
  isAdult: boolean;
  priceFrom: number;
  currency: string;
  qualityScore: number;
  showOnHome: boolean;
  shortDescription: string | null;
  stockQty: number;
  coverImage: {
    url: string;
    alt: string | null;
  } | null;
  category?: CatalogEntityRef;
  franchise?: CatalogEntityRef;
  brand?: CatalogEntityRef;
  character?: CatalogEntityRef;
  defaultVariant?: {
    id: string;
    name: string;
    price: number;
    currency: string;
    sizeLabel: string | null;
    stockQty: number;
    reservedQty: number;
  } | null;
};

export type CatalogProductImage = {
  id: string;
  url: string;
  alt: string | null;
  isCover: boolean;
  storageKey: string | null;
  [key: string]: any;
};

function normalizeImage(value: unknown): CatalogProductImage | null {
  if (!value || typeof value !== 'object') return null;

  const image = value as AnyRecord;
  const id = typeof image.id === 'string' ? image.id : '';
  const storageKey = normalizeStorageKey(
    typeof image.storageKey === 'string' ? image.storageKey : '',
  );

  let url = typeof image.url === 'string' ? image.url.trim() : '';

  if (storageKey) {
    url = `/uploads/${storageKey.replace(/^\/+/, '')}`;
  } else if (url) {
    url = toUploadsPath(url);
  }

  if (!id && !url) return null;

  return {
    id,
    url,
    alt: typeof image.alt === 'string' ? image.alt : image.alt ?? null,
    isCover: Boolean(image.isCover),
    storageKey: storageKey || null,
  };
}

export type CatalogProductPreviewImage = {
  url: string;
  alt: string | null;
};

function normalizeCoverImage(value: unknown): CatalogProductPreviewImage | null {
  const image = normalizeImage(value);
  if (!image) return null;

  return {
    url: image.url,
    alt: image.alt,
  };
}

function normalizeImages(value: unknown): CatalogProductImage[] {
  if (!Array.isArray(value)) return [];
  return value.map(normalizeImage).filter((item): item is CatalogProductImage => Boolean(item));
}

/**
 * Сводка по ценам товара, посчитанная backend.
 *
 * `priceFrom` — минимальная цена активной вариации: по ней же каталог сортирует
 * price_asc/price_desc. `hasPriceRange` говорит, что у товара несколько активных
 * вариаций с разной ценой, и цену в карточке нужно подписать «від».
 *
 * Витрина ничего не считает сама: своя формула цены рано или поздно разошлась бы
 * с backend.
 */
export type ProductPricing = {
  priceFrom: number;
  priceTo: number;
  activeVariantCount: number;
  hasPriceRange: boolean;
};

/**
 * Снимок каталога, собранный до появления поля `pricing`, всё ещё должен
 * открываться: тогда диапазон сводится к одной цене `priceFrom`.
 */
export function normalizeProductPricing(value: unknown, priceFrom: number): ProductPricing {
  const pricing = value && typeof value === 'object' ? (value as AnyRecord) : null;

  const toNumber = (raw: unknown, fallback: number) => {
    const value = typeof raw === 'number' || (typeof raw === 'string' && raw.trim())
      ? Number(raw) : NaN;
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  const from = pricing ? toNumber(pricing.priceFrom, priceFrom) : priceFrom;
  const to = pricing ? toNumber(pricing.priceTo, from) : from;
  const count = pricing ? toNumber(pricing.activeVariantCount, 0) : 0;
  return {
    priceFrom: from,
    priceTo: to,
    activeVariantCount: count,
    // A partial/legacy DTO cannot establish a range. Never infer one from variants.
    hasPriceRange: pricing?.hasPriceRange === true && from === priceFrom &&
      to > from && Number.isInteger(count) && count > 1,
  };
}

export type CatalogProductListItem = LocalizedCatalogFields & {
  id: string;
  pricing: ProductPricing;
  title: string;
  slug: string;
  sku: string;
  status: string;
  isAdult: boolean;
  saleType: string;
  priceFrom: number;
  currency: string;
  stockQty: number;
  series?: string | null;
  productType?: string;
  coverImage: {
    url: string;
    alt: string | null;
  } | null;
  category?: CatalogEntityRef;
  franchise?: CatalogEntityRef;
  brand?: CatalogEntityRef;
  character?: CatalogEntityRef;
  [key: string]: any;
};

function normalizeCatalogProductListItem(value: unknown): CatalogProductListItem | null {
  if (!value || typeof value !== 'object') return null;

  const item = value as AnyRecord;

  return {
    translations: item.translations,
    localization: item.localization,
    id: typeof item.id === 'string' ? item.id : '',
    title: typeof item.title === 'string' ? item.title : '',
    slug: typeof item.slug === 'string' ? item.slug : '',
    sku: typeof item.sku === 'string' ? item.sku : '',
    status: typeof item.status === 'string' ? item.status : '',
    isAdult: Boolean(item.isAdult),
    saleType: typeof item.saleType === 'string' ? item.saleType : '',
    priceFrom:
      typeof item.priceFrom === 'number'
        ? item.priceFrom
        : Number(item.priceFrom ?? 0) || 0,
    pricing: normalizeProductPricing(
      item.pricing,
      typeof item.priceFrom === 'number'
        ? item.priceFrom
        : Number(item.priceFrom ?? 0) || 0,
    ),
    currency: typeof item.currency === 'string' ? item.currency : '',
    stockQty:
      typeof item.stockQty === 'number'
        ? item.stockQty
        : Number(item.stockQty ?? 0) || 0,
    series: typeof item.series === 'string' ? item.series : item.series ?? null,
    productType:
      typeof item.productType === 'string' ? item.productType : item.productType ?? undefined,
    coverImage: normalizeCoverImage(item.coverImage),
    category: normalizeEntityRef(item.category),
    franchise: normalizeEntityRef(item.franchise),
    brand: normalizeEntityRef(item.brand),
    character: normalizeEntityRef(item.character),
  };
}

export type CatalogProductsResponse = {
  items: CatalogProductListItem[];
  meta: {
    page: number;
    limit: number;
    total: number;
    pageCount: number;
  };
};

type CatalogCategoriesResponse = {
  items?: RawCatalogCategoryTreeItem[];
};

function normalizeHomeProductItem(value: unknown): HomeProductItem | null {
  if (!value || typeof value !== 'object') return null;

  const item = value as AnyRecord;

  const defaultVariant =
    item.defaultVariant && typeof item.defaultVariant === 'object'
      ? {
          id: typeof item.defaultVariant.id === 'string' ? item.defaultVariant.id : '',
          name: typeof item.defaultVariant.name === 'string' ? item.defaultVariant.name : '',
          price:
            typeof item.defaultVariant.price === 'number'
              ? item.defaultVariant.price
              : Number(item.defaultVariant.price ?? 0) || 0,
          currency:
            typeof item.defaultVariant.currency === 'string' ? item.defaultVariant.currency : '',
          sizeLabel:
            typeof item.defaultVariant.sizeLabel === 'string'
              ? item.defaultVariant.sizeLabel
              : item.defaultVariant.sizeLabel ?? null,
          stockQty:
            typeof item.defaultVariant.stockQty === 'number'
              ? item.defaultVariant.stockQty
              : Number(item.defaultVariant.stockQty ?? 0) || 0,
          reservedQty:
            typeof item.defaultVariant.reservedQty === 'number'
              ? item.defaultVariant.reservedQty
              : Number(item.defaultVariant.reservedQty ?? 0) || 0,
        }
      : null;

  return {
    translations: item.translations,
    localization: item.localization,
    id: typeof item.id === 'string' ? item.id : '',
    title: typeof item.title === 'string' ? item.title : '',
    slug: typeof item.slug === 'string' ? item.slug : '',
    saleType: typeof item.saleType === 'string' ? item.saleType : '',
    isAdult: Boolean(item.isAdult),
    priceFrom:
      typeof item.priceFrom === 'number'
        ? item.priceFrom
        : Number(item.priceFrom ?? 0) || 0,
    pricing: normalizeProductPricing(
      item.pricing,
      typeof item.priceFrom === 'number'
        ? item.priceFrom
        : Number(item.priceFrom ?? 0) || 0,
    ),
    currency: typeof item.currency === 'string' ? item.currency : '',
    qualityScore:
      typeof item.qualityScore === 'number'
        ? item.qualityScore
        : Number(item.qualityScore ?? 0) || 0,
    showOnHome: Boolean(item.showOnHome),
    shortDescription:
      typeof item.shortDescription === 'string'
        ? item.shortDescription
        : item.shortDescription ?? null,
    stockQty:
      typeof item.stockQty === 'number'
        ? item.stockQty
        : Number(item.stockQty ?? 0) || 0,
    coverImage: normalizeCoverImage(item.coverImage),
    category: normalizeEntityRef(item.category),
    franchise: normalizeEntityRef(item.franchise),
    brand: normalizeEntityRef(item.brand),
    character: normalizeEntityRef(item.character),
    defaultVariant,
  };
}

// Browser catalog requests have one bounded attempt. The visitor controls retries;
// server/build callers retain their existing caching and retry budgets.
function catalogFetchInit(init: ApiFetchInit): ApiFetchInit {
  return {
    cache: 'force-cache',
    ...(typeof window !== 'undefined' ? { cache: 'no-store' as const, retry: false, timeoutMs: 10_000 } : {}),
    ...init,
  };
}

function assertCatalogItems(response: unknown): asserts response is AnyRecord & { items: unknown[] } {
  if (!response || !Array.isArray((response as AnyRecord).items)) {
    throw new Error('Invalid catalog response');
  }
}

export async function getCatalogCategories(init: ApiFetchInit = {}): Promise<CatalogCategoryTreeItem[]> {
  const response = await apiFetch<CatalogCategoriesResponse>('/api/catalog/categories', catalogFetchInit(init));
  assertCatalogItems(response);
  return normalizeCategoryTree(response.items);
}

export async function getCatalogProducts(
  params: Record<string, string | number | boolean | undefined> = {},
  init: ApiFetchInit = {},
): Promise<CatalogProductsResponse> {
  const search = new URLSearchParams();

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }

  const suffix = search.toString() ? `?${search.toString()}` : '';
  const response = await apiFetch<AnyRecord>(`/api/catalog/products${suffix}`, catalogFetchInit(init));
  assertCatalogItems(response);

  return {
    items: Array.isArray(response.items)
      ? response.items
          .map(normalizeCatalogProductListItem)
          .filter((item): item is CatalogProductListItem => Boolean(item))
      : [],
    meta: {
      page: Number(response.meta?.page ?? 1) || 1,
      limit: Number(response.meta?.limit ?? 1) || 1,
      total: Number(response.meta?.total ?? 0) || 0,
      pageCount: Number(response.meta?.pageCount ?? 0) || 0,
    },
  };
}

export async function getHomeProducts(locale?: 'uk' | 'en', init: ApiFetchInit = {}): Promise<{ items: HomeProductItem[] }> {
  const response = await apiFetch<AnyRecord>(`/api/catalog/products/home${locale ? `?locale=${locale}` : ''}`, catalogFetchInit(init));
  assertCatalogItems(response);

  return {
    items: Array.isArray(response.items)
      ? response.items
          .map(normalizeHomeProductItem)
          .filter((item): item is HomeProductItem => Boolean(item))
      : [],
  };
}

export type CatalogProductVariant = {
  id: string;
  name: string;
  sku: string;
  sizeLabel: string | null;
  outfitLabel: string | null;
  faceLabel: string | null;
  leadTimeDays?: number | null;
  price: number;
  currency: string;
  stockQty: number;
  reservedQty: number;
  isDefault: boolean;
  isActive: boolean;
  images: CatalogProductImage[];
  [key: string]: any;
};

function normalizeVariant(value: unknown): CatalogProductVariant | null {
  if (!value || typeof value !== 'object') return null;

  const variant = value as AnyRecord;

  return {
    id: typeof variant.id === 'string' ? variant.id : '',
    name: typeof variant.name === 'string' ? variant.name : '',
    sku: typeof variant.sku === 'string' ? variant.sku : '',
    sizeLabel:
      typeof variant.sizeLabel === 'string' ? variant.sizeLabel : variant.sizeLabel ?? null,
    outfitLabel:
      typeof variant.outfitLabel === 'string' ? variant.outfitLabel : variant.outfitLabel ?? null,
    faceLabel:
      typeof variant.faceLabel === 'string' ? variant.faceLabel : variant.faceLabel ?? null,
    leadTimeDays: typeof variant.leadTimeDays === 'number' && Number.isInteger(variant.leadTimeDays) && variant.leadTimeDays >= 0 ? variant.leadTimeDays : null,
    availabilityDate: typeof variant.availabilityDate === 'string' ? variant.availabilityDate : undefined,
    price: typeof variant.price === 'number' ? variant.price : Number(variant.price ?? 0) || 0,
    currency: typeof variant.currency === 'string' ? variant.currency : '',
    stockQty:
      typeof variant.stockQty === 'number' ? variant.stockQty : Number(variant.stockQty ?? 0) || 0,
    reservedQty:
      typeof variant.reservedQty === 'number'
        ? variant.reservedQty
        : Number(variant.reservedQty ?? 0) || 0,
    isDefault: Boolean(variant.isDefault),
    isActive: variant.isActive !== false,
    images: normalizeImages(variant.images),
  };
}

function normalizeVariants(value: unknown): CatalogProductVariant[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(normalizeVariant)
    .filter((item): item is CatalogProductVariant => Boolean(item));
}

export type CatalogProductDetail = LocalizedCatalogFields & {
  heightMm?: number | null;
  material?: string | null;
  id: string;
  pricing: ProductPricing;
  title: string;
  slug: string;
  sku: string;
  status: string;
  description: string | null;
  shortDescription: string | null;
  isAdult: boolean;
  saleType: string;
  ageRating: string;
  priceFrom: number;
  currency: string;
  series?: string | null;
  productType?: string;
  metaTitle?: string | null;
  metaDescription?: string | null;
  coverImage?: CatalogProductPreviewImage | null;
  ogImage?: CatalogProductPreviewImage | null;
  images: CatalogProductImage[];
  variants: CatalogProductVariant[];
  attributes: Record<string, any> | null;
  category?: CatalogEntityRef;
  franchise?: CatalogEntityRef;
  brand?: CatalogEntityRef;
  character?: CatalogEntityRef;
  [key: string]: any;
};

export async function getCatalogProductBySlug(slug: string, init: ApiFetchInit = {}): Promise<CatalogProductDetail> {
  const response = await apiFetch<AnyRecord>(`/api/catalog/products/${encodeURIComponent(slug)}`, {
    cache: 'force-cache',
    ...init,
  });

  return normalizeCatalogProductDetail(response);
}

export function normalizeCatalogProductDetail(response: AnyRecord): CatalogProductDetail {
  return {
    translations: response.translations,
    localization: response.localization,
    releaseDate: response.releaseDate,
    heightMm: response.heightMm,
    material: response.material,
    countryOfOrigin: response.countryOfOrigin,
    manufacturerCode: response.manufacturerCode,
    availabilityDate: response.availabilityDate,
    stockQty: response.stockQty,
    id: typeof response.id === 'string' ? response.id : '',
    title: typeof response.title === 'string' ? response.title : '',
    slug: typeof response.slug === 'string' ? response.slug : '',
    sku: typeof response.sku === 'string' ? response.sku : '',
    status: typeof response.status === 'string' ? response.status : '',
    description:
      typeof response.description === 'string' ? response.description : response.description ?? null,
    shortDescription:
      typeof response.shortDescription === 'string'
        ? response.shortDescription
        : response.shortDescription ?? null,
    isAdult: Boolean(response.isAdult),
    saleType: typeof response.saleType === 'string' ? response.saleType : '',
    ageRating: typeof response.ageRating === 'string' ? response.ageRating : '',
    priceFrom:
      typeof response.priceFrom === 'number'
        ? response.priceFrom
        : Number(response.priceFrom ?? 0) || 0,
    pricing: normalizeProductPricing(
      response.pricing,
      typeof response.priceFrom === 'number'
        ? response.priceFrom
        : Number(response.priceFrom ?? 0) || 0,
    ),
    currency: typeof response.currency === 'string' ? response.currency : '',
    series: typeof response.series === 'string' ? response.series : response.series ?? null,
    productType: typeof response.productType === 'string' ? response.productType : '',
    metaTitle: typeof response.metaTitle === 'string' ? response.metaTitle : null,
    metaDescription:
      typeof response.metaDescription === 'string' ? response.metaDescription : null,
    coverImage: normalizeCoverImage(response.coverImage),
    ogImage: normalizeCoverImage(response.ogImage),
    images: normalizeImages(response.images),
    variants: normalizeVariants(response.variants),
    attributes: publicCatalogAttributes(response.attributes),
    category: normalizeEntityRef(response.category),
    franchise: normalizeEntityRef(response.franchise),
    brand: normalizeEntityRef(response.brand),
    character: normalizeEntityRef(response.character),
  };
}

export type CatalogResinColor = {
  id: string;
  name: string;
  slug: string;
  hexColor: string;
  priceDelta: number;
  isInStock: boolean;
  sortOrder: number;
};

function normalizeResinColor(value: unknown): CatalogResinColor | null {
  if (!value || typeof value !== 'object') return null;

  const color = value as AnyRecord;
  const slug = typeof color.slug === 'string' ? color.slug.trim() : '';

  if (!slug) return null;

  return {
    id: typeof color.id === 'string' ? color.id : slug,
    name: typeof color.name === 'string' ? color.name : slug,
    slug,
    hexColor: typeof color.hexColor === 'string' ? color.hexColor : '#FFFFFF',
    priceDelta:
      typeof color.priceDelta === 'number'
        ? color.priceDelta
        : Number(color.priceDelta ?? 0) || 0,
    isInStock: color.isInStock !== false,
    sortOrder:
      typeof color.sortOrder === 'number'
        ? color.sortOrder
        : Number(color.sortOrder ?? 0) || 0,
  };
}

/**
 * Откуда идёт запрос за складом смолы. Режим кеша задаёт вызывающий код, а не
 * догадка про `typeof window`: перепутать их — значит либо уронить сборку,
 * либо навсегда заморозить остатки в уже задеплоенном магазине.
 *
 * - 'build'   — статическая сборка страницы товара. Только 'force-cache':
 *               'no-store' на сервере делает маршрут динамическим, что
 *               несовместимо с `output: 'export'`.
 * - 'runtime' — запрос из браузера. Только 'no-store': страница приезжает с
 *               GitHub Pages из кеша, и это единственный шанс показать
 *               переключённое в админке наличие без пересборки витрины.
 */
export type ResinColorsFetchMode = 'build' | 'runtime';

export async function getCatalogResinColors(
  init: { mode: ResinColorsFetchMode; signal?: AbortSignal },
): Promise<CatalogResinColor[]> {
  const response = await apiFetch<AnyRecord>('/api/catalog/resin-colors', {
    cache: init.mode === 'runtime' ? 'no-store' : 'force-cache',
    maxAttempts: 2,
    signal: init.signal,
  });

  return normalizeResinColors(response);
}

export function normalizeResinColors(response: AnyRecord): CatalogResinColor[] {
  return Array.isArray(response.items)
    ? response.items
        .map(normalizeResinColor)
        .filter((item): item is CatalogResinColor => Boolean(item))
        .sort((a, b) => a.sortOrder - b.sortOrder)
    : [];
}

export function buildOAuthStartUrl(
  provider: 'google' | 'facebook',
  options: { returnTo?: string; remember?: boolean } = {},
) {
  const search = new URLSearchParams();

  if (options.returnTo) search.set('returnTo', options.returnTo);
  if (options.remember !== undefined) {
    search.set('remember', options.remember ? '1' : '0');
  }

  const suffix = search.toString() ? `?${search.toString()}` : '';
  return buildApiUrl(`/api/auth/oauth/${provider}/start${suffix}`);
}

export type AccountFavoriteItem = LocalizedCatalogFields & {
  id: string;
  /** Приходит с backend; у ответа старой версии API поля может не быть. */
  pricing?: ProductPricing;
  createdAt: string;
  productId: string;
  title: string;
  slug: string;
  series: string | null;
  saleType: string;
  isAdult: boolean;
  priceFrom: number;
  currency: string;
  stockQty: number;
  productType: string | null;
  coverImage: {
    id?: string;
    url: string;
    alt: string | null;
    isCover?: boolean;
    storageKey?: string | null;
  } | null;
  category?: CatalogEntityRef;
  brand?: CatalogEntityRef;
  franchise?: CatalogEntityRef;
  character?: CatalogEntityRef;
  defaultVariant?: {
    id: string;
    name: string;
    price: number;
    currency: string;
    sizeLabel: string | null;
    stockQty: number;
    reservedQty: number;
  } | null;
};

/** Session and favourites checks run on every page: they give up in seconds, not minutes. */
const ACCOUNT_READ: ApiFetchInit = { maxAttempts: 2, timeoutMs: 8_000, totalBudgetMs: 15_000 };
const ACCOUNT_WRITE: ApiFetchInit = { timeoutMs: 10_000 };

export async function getAccountFavorites(init: ApiFetchInit = {}): Promise<{ items: AccountFavoriteItem[] }> {
  return apiFetchWithSession<{ items: AccountFavoriteItem[] }>('/api/account/favorites', { ...ACCOUNT_READ, ...init });
}

export async function addAccountFavorite(productId: string, init: ApiFetchInit = {}) {
  return apiFetchWithSession<{ wished: true; item: AccountFavoriteItem }>(
    `/api/account/favorites/${encodeURIComponent(productId)}`,
    { ...ACCOUNT_WRITE, ...init, method: 'POST' },
  );
}

export async function removeAccountFavorite(productId: string, init: ApiFetchInit = {}) {
  return apiFetchWithSession<{ wished: false; productId: string }>(
    `/api/account/favorites/${encodeURIComponent(productId)}`,
    { ...ACCOUNT_WRITE, ...init, method: 'DELETE' },
  );
}

export type AccountUser = {
  id: string;
  email: string;
  username: string;
  firstName: string;
  lastName: string;
  phone?: string | null;
  role: 'USER' | 'ADMIN';
  createdAt: string;
};

export type UpdateAccountProfileInput = {
  firstName: string;
  lastName: string;
  email: string;
  phone?: string | null;
};

export async function getAccountProfile(init: ApiFetchInit = {}): Promise<AccountUser> {
  const response = await apiFetchWithSession<{ user: AccountUser }>('/api/auth/me', init);
  return response.user;
}

/** Who is signed in, or null for a guest. Throws only when the API gave no answer. */
export async function getSessionUser(init: ApiFetchInit = {}): Promise<AccountUser | null> {
  try {
    return (await getAccountProfile({ ...ACCOUNT_READ, ...init })) ?? null;
  } catch (error) {
    if (isAuthError(error)) return null;
    throw error;
  }
}

export type RegisterInput = {
  firstName: string;
  lastName: string;
  username: string;
  email: string;
  password: string;
  code: string;
  remember?: boolean;
};

export type LoginInput = {
  email: string;
  password: string;
  remember?: boolean;
};

export async function requestRegisterCode(
  email: string,
): Promise<{ ok: true; message?: string }> {
  return apiFetch<{ ok: true; message?: string }>('/api/auth/register/request-code', {
    method: 'POST',
    body: JSON.stringify({ email }),
  });
}

export async function registerAccount(payload: RegisterInput): Promise<{ user: AccountUser }> {
  return apiFetchWithSession<{ user: AccountUser }>('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function loginAccount(payload: LoginInput): Promise<{ user: AccountUser }> {
  return apiFetchWithSession<{ user: AccountUser }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/** The API revokes every session of the account, on all devices. */
export async function logoutAccount(): Promise<{ ok: true }> {
  const result = await apiFetchWithSession<{ ok: true }>('/api/auth/logout', {
    ...ACCOUNT_WRITE,
    method: 'POST',
  });
  clearPrivateOrderData();
  return result;
}

export async function updateAccountProfile(
  payload: UpdateAccountProfileInput,
): Promise<AccountUser> {
  const response = await apiFetchWithSession<{ user: AccountUser }>('/api/account/profile', {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });

  return response.user;
}

export type OrderDeliveryMethod =
  | 'nova-poshta-branch'
  | 'ukrposhta-branch'
  | 'courier'
  | 'pickup';

export type OrderPaymentMethod =
  | 'card'
  | 'cash-on-delivery'
  | 'agreement'
  | 'partial-prepayment'
  | 'full-prepayment';

export type OrderStatus =
  | 'pending'
  | 'confirmed'
  | 'awaiting_payment'
  | 'paid'
  | 'processing'
  | 'shipped'
  | 'delivered'
  | 'cancelled'
  | 'returned';

export type OrderConfigurationSnapshot = {
  version: number;
  finish: 'MONO' | 'PAINTED' | null;
  finishLabel: string | null;
  color: { id: string; slug: string; name: string; hexColor: string; priceDelta: number } | null;
  baseUnitPrice: number;
  finishPriceDelta: number;
  currency: string;
};
export type ShippingPolicy = { currency: string; freeDeliveryThreshold: number; deliveryPrice: number };
export type OrderQuote = {
  quoteToken: string;
  currency: string;
  subtotal: number;
  deliveryPrice: number;
  total: number;
  shippingPolicy: ShippingPolicy;
  items: Array<{
    productId: string; variantId: string; productSlug?: string; title: string; variantName: string; sku: string;
    imageUrl: string | null; currency: string; unitPrice: number; qty: number; totalPrice: number;
    configurationSnapshot: OrderConfigurationSnapshot;
  }>;
};

export async function getShippingPolicy(): Promise<ShippingPolicy> {
  return apiFetch<ShippingPolicy>('/api/shipping/policy', { cache: 'no-store' });
}
export async function quoteOrder(items: CreateOrderInput['items'], deliveryMethod: OrderDeliveryMethod, signal?: AbortSignal) {
  return apiFetch<{ quote: OrderQuote }>('/api/orders/quote', {
    method: 'POST', cache: 'no-store', signal, body: JSON.stringify({ items, deliveryMethod }),
  });
}

export type OrderRecordItem = {
  configurationSnapshot?: OrderConfigurationSnapshot | null;
  id: string;
  productId: string;
  variantId: string;
  slug: string;
  name: string;
  subtitle?: string | null;
  imageUrl?: string | null;
  series?: string | null;
  price: number;
  quantity: number;
  currency: string;
};

export type OrderRecord = {
  id: string;
  number: string;
  createdAt: string;
  status: OrderStatus;
  currency: string;
  subtotal: number;
  deliveryPrice: number;
  total: number;
  carrier?: string | null;
  trackingNumber?: string | null;
  customer: {
    fullName: string;
    email: string;
    phone: string;
    city: string;
    address: string;
    deliveryMethod: OrderDeliveryMethod;
    paymentMethod: OrderPaymentMethod;
    contactMethod?: string | null;
    contactValue?: string | null;
    comment: string;
  };
  items: OrderRecordItem[];
};

export type CreateOrderInput = {
  quoteToken?: string;
  email: string;
  fullName: string;
  phone: string;
  city: string;
  address: string;
  deliveryMethod: OrderDeliveryMethod;
  paymentMethod: OrderPaymentMethod;
  currency: string;
  comment?: string;
  items: Array<{
    variantId: string;
    finish?: 'MONO' | 'PAINTED';
    colorSlug?: string;
    productId?: string;
    qty: number;
  }>;
};

export async function createOrder(payload: CreateOrderInput): Promise<{ order: OrderRecord }> {
  const attempt = beginOrderAttempt();
  try {
    const result = await apiFetchWithSession<{ order: OrderRecord }>('/api/orders', {
      method: 'POST', body: JSON.stringify(payload), headers: { 'Idempotency-Key': attempt.key }, retry: false,
    });
    // Without an order in the answer its fate is unknown, whatever the status says.
    if (!result?.order?.id) throw new Error('The order response contains no order');
    clearOrderAttempt();
    return result;
  } catch (error) {
    attempt.failed(error);
    throw error;
  }
}

export type OrdersPageMeta = {
  page: number;
  limit: number;
  total: number;
  pageCount: number;
};

export async function getAccountOrders(params: {
  page?: number;
  limit?: number;
} = {}): Promise<{ items: OrderRecord[]; meta?: OrdersPageMeta }> {
  const query = new URLSearchParams();

  if (params.page) query.set('page', String(params.page));
  if (params.limit) query.set('limit', String(params.limit));

  const suffix = query.size > 0 ? `?${query.toString()}` : '';

  return apiFetchWithSession<{ items: OrderRecord[]; meta?: OrdersPageMeta }>(
    `/api/orders/my${suffix}`,
  );
}

export async function getAccountOrder(id: string): Promise<{ order: OrderRecord }> {
  return apiFetchWithSession<{ order: OrderRecord }>(
    `/api/orders/my/${encodeURIComponent(id)}`,
  );
}
