import { accountSession, type AccountSession, type AccountSessionSnapshot } from './account-session.ts';
import {
  addAccountFavorite,
  getAccountFavorites,
  isAuthError,
  removeAccountFavorite,
  type AccountFavoriteItem,
} from './api.ts';
import { isPageVisible, listenToPage, writeStored, type PageEvents } from './browser-page.ts';
import { getCatalogFailureKind, type CatalogFailureKind } from './catalog-errors.ts';
import {
  FAVORITES_KEY,
  favoritesStorage,
  isGuestRecord,
  isLegacyRecord,
  isUnowned,
  type FavoriteSnapshot,
  type FavoritesStorage,
  type LocalFavorite,
} from './favorites-storage.ts';
import { notices, type NoticeInput } from './notices.ts';

/**
 * The only source of favourites. Hearts in the catalogue, on product pages and in
 * suggestions, the header counter and /favorites/ all read this store and change
 * favourites through it.
 *
 * - A guest's list lives in localStorage.
 * - An account's list lives in the API. Of the device's records the account sees
 *   only those on their way to it, and each is deleted after the API confirms it.
 *
 * A click shows at once. Every product has at most one request in flight, the
 * latest click wins, and a failure undoes only its own product. An answer that
 * describes the past never replaces a newer state.
 */
export const REVISION_KEY = 'skufnya:favorites:revision';

const CLEAR_WORKERS = 4;
// The API allows 60 requests a minute from one address, page loads included.
const TRANSFER_BURST = 10;
const TRANSFER_PAUSE_MS = 2_000;
const LIMIT_PAUSE_MS = 60_000;
const MAX_SERVER_FAILURES = 3;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
const UNAVAILABLE_RETRY_MS = 24 * 60 * 60_000;
const REVISION_DELAY_MS = 300;
const STALE_AFTER_MS = 60_000;

/** `account` is the API's record. Without it the product is known only from this device. */
export type FavoriteEntry = LocalFavorite & { account?: AccountFavoriteItem };

export type FavoritesSnapshot = {
  mode: 'guest' | 'account';
  /** `unavailable`: the account's list has not been received even once. */
  status: 'loading' | 'ready' | 'unavailable';
  /** Why the API could not confirm the list. With `ready` the last known list is shown. */
  problem: 'offline' | 'server' | null;
  items: readonly FavoriteEntry[];
  ids: ReadonlySet<string>;
  /** Products of this device that the account does not have yet. */
  waiting: number;
  /** Products of unknown owner, saved here by an earlier release and missing from the account. */
  recovery: { count: number; declined: boolean } | null;
};

/** `unconfirmed`: the request was sent, and nobody could say whether it was carried out. */
type Failure = 'session' | 'missing' | 'refused' | 'limit' | 'offline' | 'unconfirmed' | 'server' | 'storage';

export type FavoritesDeps = {
  session: Pick<AccountSession, 'getSnapshot' | 'subscribe' | 'refresh' | 'signal' | 'sync'>;
  api: {
    list(init: { signal: AbortSignal; maxAttempts?: number }): Promise<{ items: AccountFavoriteItem[] }>;
    add(productId: string, init: { signal: AbortSignal }): Promise<{ item: AccountFavoriteItem }>;
    remove(productId: string, init: { signal: AbortSignal }): Promise<unknown>;
  };
  storage: FavoritesStorage;
  /** Tells the other tabs that the account's list has changed. */
  announce(): void;
  notify(notice: NoticeInput): void;
  listen(events: PageEvents): void;
  isVisible(): boolean;
  now(): number;
  /** Runs once after the delay; the result cancels it. */
  after(ms: number, run: () => void): () => void;
};

type Operation = {
  product: FavoriteSnapshot;
  label: string;
  wanted: boolean;
  /** Background work reports its result as a whole, not product by product. */
  silent: boolean;
  result: Promise<Failure | null>;
};

type Account = ReturnType<typeof createAccount>;

function createAccount(userId: string) {
  return {
    userId,
    confirmed: false,
    saved: [] as FavoriteEntry[],
    loaded: false,
    loadedAt: 0,
    outdated: false,
    failure: null as CatalogFailureKind | null,
    /** Confirmed changes a list requested earlier may not contain. */
    changes: new Map<string, { at: number; entry: FavoriteEntry | null }>(),
    operations: new Map<string, Operation>(),
    loading: null as Promise<void> | null,
    again: false,
    transferring: false,
    postponed: new Set<string>(),
  };
}

const EMPTY: FavoritesSnapshot = {
  mode: 'guest', status: 'loading', problem: null, items: [], ids: new Set(), waiting: 0, recovery: null,
};

const REASONS = {
  missing: 'favorites.productUnavailable', refused: 'errors.generic', limit: 'errors.rateLimit',
  offline: 'errors.network', unconfirmed: 'errors.network', server: 'favorites.serverFailed',
  storage: 'favorites.storageBlocked',
} as const;

const SESSION_ENDED: NoticeInput = {
  tone: 'error', text: [{ key: 'favorites.sessionEnded' }], action: { label: 'auth.signIn', href: '/login' },
};

function describe(failure: Exclude<Failure, 'session'>, title: string, wanted: boolean): NoticeInput {
  if (failure === 'unconfirmed') return { tone: 'error', text: [{ key: 'favorites.unconfirmed', values: { title } }] };
  const outcome = wanted ? 'favorites.notAdded' : 'favorites.notRemoved';
  return { tone: 'error', text: [{ key: outcome, values: { title } }, { key: REASONS[failure] }] };
}

function classify(error: unknown): Failure {
  if (isAuthError(error)) return 'session';
  const status = (error as { status?: number } | null)?.status;
  if (status === 404) return 'missing';
  const kind = getCatalogFailureKind(error);
  if (kind === 'connection') return 'offline';
  if (kind === 'rate-limit') return 'limit';
  // An answer nobody can read is no better than a server error.
  return kind === 'server' || status === undefined ? 'server' : 'refused';
}

const problemOf = (failure: CatalogFailureKind | null) =>
  failure === null ? null : failure === 'connection' ? 'offline' : 'server';

function fromAccount(item: AccountFavoriteItem): FavoriteEntry {
  return {
    productId: item.productId, slug: item.slug, title: item.title, series: item.series,
    priceFrom: item.priceFrom, hasPriceRange: item.pricing?.hasPriceRange === true, currency: item.currency,
    isAdult: item.isAdult, coverImage: item.coverImage ? { url: item.coverImage.url, alt: item.coverImage.alt } : null,
    addedAt: item.createdAt, account: item,
  };
}

/** Only presentation data goes to the device, whatever the caller passes. */
function toSnapshot(product: FavoriteSnapshot): FavoriteSnapshot {
  return {
    productId: product.productId, slug: product.slug, title: product.title, series: product.series ?? null,
    priceFrom: product.priceFrom, hasPriceRange: product.hasPriceRange === true, currency: product.currency,
    isAdult: product.isAdult === true,
    coverImage: product.coverImage ? { url: product.coverImage.url, alt: product.coverImage.alt ?? null } : null,
  };
}

const withChange = (items: FavoriteEntry[], productId: string, entry: FavoriteEntry | null) => {
  const others = items.filter((item) => item.productId !== productId);
  return entry ? [entry, ...others] : others;
};

export function createFavorites(deps: FavoritesDeps) {
  let account: Account | null = null;
  let snapshot = EMPTY;
  let started = false;
  /** Orders answers against changes: a list is as old as its request, not as its arrival. */
  let clock = 0;
  let retryDelay = RETRY_MIN_MS;
  let cancelRetry: (() => void) | null = null;
  let cancelRevision: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const isSaved = (state: Account, productId: string) => state.saved.some((item) => item.productId === productId);
  const timestamp = () => new Date(deps.now()).toISOString();
  const recentlyUnavailable = (item: LocalFavorite) =>
    Boolean(item.unavailableSince) && deps.now() - Date.parse(item.unavailableSince!) < UNAVAILABLE_RETRY_MS;

  function compute(): FavoritesSnapshot {
    const records = deps.storage.all();
    const session = deps.session.getSnapshot();
    const sessionProblem = session.status === 'unavailable' ? problemOf(session.failure) : null;
    if (!account) {
      const items = records.filter(isUnowned);
      return {
        mode: 'guest', status: session.status === 'checking' && !items.length ? 'loading' : 'ready',
        problem: sessionProblem, items, ids: new Set(items.map((item) => item.productId)), waiting: 0, recovery: null,
      };
    }

    const { userId, saved, operations, loaded } = account;
    const problem = problemOf(account.failure) ?? sessionProblem;
    const own = records.filter((item) => item.owner === userId);
    const clicked = [...operations.values()].filter((operation) => operation.wanted)
      .map((operation): FavoriteEntry => ({ ...operation.product, addedAt: timestamp() })).reverse();
    const known = new Set(saved.map((item) => item.productId));
    const unsaved = [...own, ...clicked].filter((item) => !known.has(item.productId) && known.add(item.productId));
    const items = [...unsaved, ...saved].filter((item) => operations.get(item.productId)?.wanted !== false);
    const ids = new Set(items.map((item) => item.productId));
    const legacy = loaded ? records.filter((item) => isLegacyRecord(item) && !ids.has(item.productId)) : [];
    return {
      mode: 'account', status: loaded ? 'ready' : problem ? 'unavailable' : 'loading', problem, items, ids,
      waiting: own.filter((item) => !recentlyUnavailable(item)).length,
      recovery: legacy.length
        ? { count: legacy.length, declined: legacy.every((item) => item.declinedBy?.includes(userId)) } : null,
    };
  }

  function publish() {
    snapshot = compute();
    for (const listener of [...listeners]) listener();
  }

  function dropWaiting(userId: string, productId: string) {
    return deps.storage.update((items) => items.filter((item) => item.owner !== userId || item.productId !== productId));
  }

  function markUnavailable(userId: string, productId: string) {
    return deps.storage.update((items) => items.map((item) => (item.owner === userId && item.productId === productId
      ? { ...item, unavailableSince: timestamp() } : item)));
  }

  /** What guests saved here belongs to whoever signs in next; from now on only to them. */
  function claim(userId: string) {
    deps.storage.update((items) => items.map((item) => (isGuestRecord(item) ? { ...item, owner: userId } : item)));
  }

  function load(state: Account, maxAttempts?: number): Promise<void> {
    if (state.loading) { state.again = true; return state.loading; }
    state.loading = (async () => {
      try {
        do {
          state.again = false;
          state.outdated = false;
          clock += 1;
          const startedAt = clock;
          try {
            const { items } = await deps.api.list({ signal: deps.session.signal(), ...(maxAttempts ? { maxAttempts } : {}) });
            if (state !== account) return;
            let saved = items.map(fromAccount);
            for (const [productId, change] of state.changes) {
              if (change.at > startedAt) saved = withChange(saved, productId, change.entry);
              else state.changes.delete(productId);
            }
            Object.assign(state, { saved, loaded: true, loadedAt: deps.now(), failure: null });
          } catch (error) {
            if (state === account && isAuthError(error)) await deps.session.refresh();
            if (state !== account) return;
            state.failure = getCatalogFailureKind(error);
          }
          publish();
        } while (state.again);
      } finally {
        state.loading = null;
      }
    })();
    return state.loading;
  }

  /** Returns null when the account matches the wish, otherwise the reason why it does not. */
  async function send(state: Account, productId: string, wanted: boolean): Promise<Failure | null> {
    let session = deps.session.getSnapshot();
    if (session.status !== 'account') session = await deps.session.refresh();
    if (state !== account) return 'session';
    if (session.status !== 'account') return problemOf(session.failure) ?? 'server';
    if (state.loaded && !state.failure && isSaved(state, productId) === wanted) return null;
    const init = { signal: deps.session.signal() };
    try {
      const entry = wanted ? fromAccount((await deps.api.add(productId, init)).item) : null;
      if (!wanted) await deps.api.remove(productId, init);
      clock += 1;
      state.changes.set(productId, { at: clock, entry });
      state.saved = withChange(state.saved, productId, entry);
      if (entry) dropWaiting(state.userId, productId);
      deps.announce();
      return null;
    } catch (error) {
      if (state !== account) return 'session';
      const failure = classify(error);
      if (failure === 'session') await deps.session.refresh();
      else if (failure !== 'offline' && failure !== 'server') return failure;
      // The change may have been saved although its answer was lost: ask what is true now.
      else await load(state, 1);
      if (state !== account) return 'session';
      if (state.failure) return 'unconfirmed';
      return isSaved(state, productId) === wanted ? null : 'server';
    }
  }

  async function carryOut(state: Account, operation: Operation): Promise<Failure | null> {
    const { productId } = operation.product;
    for (;;) {
      const { wanted } = operation;
      const failure = await send(state, productId, wanted);
      if (state !== account) return 'session';
      // A newer click has replaced the wish this answer is about.
      if (operation.wanted !== wanted) continue;
      state.operations.delete(productId);
      if (failure && failure !== 'session' && !operation.silent) deps.notify(describe(failure, operation.label, wanted));
      publish();
      if (failure === 'unconfirmed') retryLater();
      return failure;
    }
  }

  function change(state: Account, product: FavoriteSnapshot, wanted: boolean, label: string, silent: boolean) {
    const { productId } = product;
    // A copy still waiting on the device is part of what is being removed.
    if (!wanted) dropWaiting(state.userId, productId);
    const running = state.operations.get(productId);
    const operation = running ?? { product: toSnapshot(product), label, wanted, silent, result: Promise.resolve(null) };
    operation.wanted = wanted;
    operation.silent &&= silent;
    if (!running) {
      state.operations.set(productId, operation);
      operation.result = carryOut(state, operation);
    }
    publish();
    return operation.result;
  }

  /** The oldest first, so that the account keeps the order in which they were saved. */
  function nextWaiting(state: Account) {
    const waiting = deps.storage.all().filter((item) => item.owner === state.userId &&
      !state.postponed.has(item.productId) && !state.operations.has(item.productId) && !recentlyUnavailable(item));
    return waiting[waiting.length - 1];
  }

  /**
   * Moves this device's records into the account one by one. Interrupted at any
   * point, it continues from what is still stored: a record leaves the device only
   * when the API has the product, and adding a product twice changes nothing.
   */
  async function transfer(state: Account) {
    if (state.transferring) return;
    state.transferring = true;
    state.postponed.clear();
    let sent = 0;
    let moved = 0;
    let serverFailures = 0;
    let stopped: Failure | null = null;
    while (!stopped) {
      if (sent >= TRANSFER_BURST && nextWaiting(state)) await new Promise<void>((resume) => { deps.after(TRANSFER_PAUSE_MS, resume); });
      // Hidden tabs wait: the one in front of the customer does the work.
      if (state !== account || !deps.isVisible()) break;
      const record = nextWaiting(state);
      if (!record) break;
      const { productId } = record;
      if (isSaved(state, productId)) {
        if (!dropWaiting(state.userId, productId)) state.postponed.add(productId);
        continue;
      }
      sent += 1;
      const failure = await change(state, record, true, record.title, true);
      if (state !== account) break;
      if (!failure) {
        serverFailures = 0;
        // The customer may have removed the product while it was being added.
        if (isSaved(state, productId)) moved += 1;
        continue;
      }
      const gone = failure === 'missing' || failure === 'refused';
      if (gone && markUnavailable(state.userId, productId)) continue;
      state.postponed.add(productId);
      if (failure === 'server') serverFailures += 1;
      if (!gone && (failure !== 'server' || serverFailures >= MAX_SERVER_FAILURES)) stopped = failure;
    }
    state.transferring = false;
    if (moved) deps.notify({ tone: 'success', text: [{ key: 'favorites.transferred', values: { count: moved } }] });
    if (state !== account) return;
    publish();
    if (stopped || state.postponed.size) retryLater(stopped === 'limit' ? LIMIT_PAUSE_MS : 0);
  }

  function retryLater(atLeast = 0) {
    if (cancelRetry && !atLeast) return;
    cancelRetry?.();
    cancelRetry = deps.after(Math.max(retryDelay, atLeast), () => {
      cancelRetry = null;
      // A hidden tab resumes when it is shown again.
      if (deps.isVisible()) void resume();
    });
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
  }

  /** Finishes whatever a lost connection, a hidden tab or a closed page left undone. */
  async function resume() {
    cancelRetry?.();
    cancelRetry = null;
    let session = deps.session.getSnapshot();
    if (session.status === 'unavailable') session = await deps.session.refresh();
    if (session.status === 'unavailable') { retryLater(); return; }
    const state = account;
    if (!state || session.status !== 'account') return;
    if (state.loading && !state.outdated) await state.loading;
    else if (!state.loaded || state.failure || state.outdated) await load(state);
    if (state !== account) return;
    if (state.failure) { retryLater(); return; }
    await transfer(state);
    if (!cancelRetry) retryDelay = RETRY_MIN_MS;
  }

  function leave(reason: AccountSessionSnapshot['endReason']) {
    const interrupted = [...account!.operations.values()].some((operation) => !operation.silent);
    account = null;
    cancelRetry?.();
    cancelRetry = null;
    retryDelay = RETRY_MIN_MS;
    if (interrupted && reason === 'expired') deps.notify(SESSION_ENDED);
  }

  function onSession() {
    const session = deps.session.getSnapshot();
    if (account && account.userId !== session.expectedUserId) leave(session.endReason);
    if (session.expectedUserId && !account) account = createAccount(session.expectedUserId);
    if (account && session.status === 'account' && !account.confirmed) {
      account.confirmed = true;
      claim(account.userId);
      publish();
      void resume();
      return;
    }
    publish();
    if (session.status === 'unavailable') retryLater();
  }

  function start() {
    started = true;
    deps.listen({
      storage(key) {
        if (key === REVISION_KEY && account) {
          account.outdated = true;
          // Many changes in a row, such as a transfer, need one refresh after the last of them.
          cancelRevision?.();
          cancelRevision = deps.after(REVISION_DELAY_MS, () => { if (deps.isVisible()) void resume(); });
        }
        if (key !== FAVORITES_KEY && key !== null) return;
        // A tab that has not heard of the sign-in yet may still save as a guest.
        if (account?.confirmed && deps.storage.all().some(isGuestRecord)) { claim(account.userId); void resume(); }
        publish();
      },
      visible() {
        if (account?.loaded && deps.now() - account.loadedAt > STALE_AFTER_MS) account.outdated = true;
        void resume();
      },
      restored() { publish(); void resume(); },
      online() { retryDelay = RETRY_MIN_MS; void resume(); },
    });
    deps.session.subscribe(onSession);
    onSession();
  }

  /** Another tab may have signed out a moment ago; a click on the old page is not meant for the new account. */
  function isSameIdentity() {
    const before = account;
    deps.session.sync();
    return !before || before === account;
  }

  async function set(product: FavoriteSnapshot, wanted: boolean, label = product.title): Promise<boolean> {
    if (!isSameIdentity()) return false;
    const { productId } = product;
    if (account) {
      const failure = await change(account, product, wanted, label, false);
      return failure === null && snapshot.ids.has(productId) === wanted;
    }
    const done = deps.storage.update((items) => {
      if (!wanted) return items.filter((item) => !isUnowned(item) || item.productId !== productId);
      if (items.some((item) => isUnowned(item) && item.productId === productId)) return items;
      return [{ ...toSnapshot(product), addedAt: timestamp(), origin: 'guest' }, ...items];
    });
    publish();
    if (!done) deps.notify(describe('storage', label, wanted));
    return done;
  }

  return {
    getSnapshot: () => snapshot,
    getServerSnapshot: () => EMPTY,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (!started) start();
      return () => { listeners.delete(listener); };
    },

    /**
     * Saves or removes a product. The change shows immediately; the result says
     * whether it was carried out. A failure is reported here, with `label` as the
     * product's name in the customer's language.
     */
    set,

    /** A heart: reverses what the store holds now, not what the last render showed. */
    toggle: (product: FavoriteSnapshot, label?: string) => set(product, !snapshot.ids.has(product.productId), label),

    /** Removes everything the list shows. What could not be removed stays visible. */
    async clear(): Promise<boolean> {
      if (!isSameIdentity()) return false;
      const targets = snapshot.items;
      const state = account;
      let failure: Failure | null = null;
      if (!state) {
        if (!deps.storage.update((items) => items.filter((item) => !isUnowned(item)))) failure = 'storage';
        publish();
      } else {
        const queue = [...targets];
        await Promise.all(Array.from({ length: Math.min(CLEAR_WORKERS, queue.length) }, async () => {
          for (let entry = queue.shift(); entry && state === account; entry = queue.shift()) {
            const result = await change(state, entry, false, entry.title, true);
            if (!result) continue;
            failure = result;
            // Without a connection, a session or a request quota the rest would fail as well.
            if (['session', 'offline', 'unconfirmed', 'limit'].includes(result)) queue.length = 0;
          }
        }));
        if (state !== account) failure = 'session';
      }
      if (failure === 'session') {
        deps.notify(SESSION_ENDED);
      } else if (failure) {
        const left = targets.filter((item) => snapshot.ids.has(item.productId)).length;
        deps.notify({ tone: 'error', text: [
          { key: 'favorites.partlyCleared', values: { removed: targets.length - left, total: targets.length } },
          { key: REASONS[failure as Exclude<Failure, 'session'>] },
        ] });
      } else {
        deps.notify({ tone: 'success', text: [{ key: 'shop.yourFavoritesHaveBeenCleared' }] });
      }
      return failure === null;
    },

    /** The customer confirmed that the products of unknown owner are theirs. */
    recover() {
      if (!isSameIdentity() || !account) return;
      const { userId } = account;
      const done = deps.storage.update((items) => items.map((item) => {
        if (!isLegacyRecord(item)) return item;
        const { declinedBy: _declined, ...record } = item;
        return { ...record, owner: userId };
      }));
      if (!done) deps.notify({ tone: 'error', text: [{ key: 'favorites.storageBlocked' }] });
      publish();
      void resume();
    },

    /** They stay on the device, for guests and for other accounts. */
    keepOnDevice() {
      if (!isSameIdentity() || !account) return;
      const { userId } = account;
      deps.storage.update((items) => items.map((item) => (isLegacyRecord(item) && !item.declinedBy?.includes(userId)
        ? { ...item, declinedBy: [...(item.declinedBy ?? []), userId] } : item)));
      publish();
    },

    /** The customer asked to try again. */
    async reload() {
      retryDelay = RETRY_MIN_MS;
      if (account) account.outdated = true;
      await resume();
    },
  };
}

let revision = 0;

export const favorites = createFavorites({
  session: accountSession,
  api: { list: getAccountFavorites, add: addAccountFavorite, remove: removeAccountFavorite },
  storage: favoritesStorage,
  announce: () => { revision += 1; writeStored('localStorage', REVISION_KEY, `${Date.now()}.${revision}`); },
  notify: notices.show,
  listen: listenToPage,
  isVisible: isPageVisible,
  now: () => Date.now(),
  after(ms, run) { const timer = setTimeout(run, ms); return () => clearTimeout(timer); },
});
