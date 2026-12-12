// An in-memory browser (several tabs, one storage, one cookie) and account API for
// the session and favourites stores. Answers can be held back, lost or refused.
import { createAccountSession } from '../src/lib/account-session.ts';
import type { AccountFavoriteItem, AccountUser } from '../src/lib/api.ts';
import type { PageEvents } from '../src/lib/browser-page.ts';
import { ApiConnectionError } from '../src/lib/catalog-errors.ts';
import { createFavorites, REVISION_KEY } from '../src/lib/favorites.ts';
import { createFavoritesStorage, FAVORITES_KEY, type FavoriteSnapshot, type LocalFavorite } from '../src/lib/favorites-storage.ts';
import type { NoticeInput } from '../src/lib/notices.ts';

type Operation = 'me' | 'logout' | 'list' | 'add' | 'remove';
type Rule = {
  operation: Operation; productId?: string; times: number;
  /** `offline`: the API never hears of the request; `lost`: it carries the request out, the answer is lost. */
  effect: number | 'offline' | 'lost' | 'hold';
  released: Promise<void>; release(): void;
};

/** Lets everything that does not wait for a timer or a held answer finish. */
export async function settle() {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

export const product = (id: string, extra: Partial<FavoriteSnapshot> = {}): FavoriteSnapshot => ({
  productId: id, slug: `figure-${id}`, title: `Фігурка ${id}`, series: null, priceFrom: 900,
  hasPriceRange: false, currency: 'UAH', isAdult: false, coverImage: null, ...extra,
});
export const legacy = (id: string, extra: Partial<LocalFavorite> = {}): LocalFavorite =>
  ({ ...product(id), addedAt: '2026-11-01T10:00:00.000Z', ...extra });

export function createApi() {
  const users = new Map<string, AccountUser>();
  const cookies = new Map<string, string>();
  const favorites = new Map<string, string[]>();
  const unavailable = new Set<string>();
  const calls: Array<{ operation: Operation; productId?: string; userId: string | null }> = [];
  const rules: Rule[] = [];
  const api = {
    calls, unavailable, offline: false, mostInFlight: new Map<string, number>(),
    /** The answer has already arrived when its request is cancelled. */
    tooLateToCancel: false,
    /** Runs when a request leaves the browser, for example to cut the connection at that moment. */
    sending: undefined as undefined | ((operation: Operation, productId?: string) => void),
    user(id: string): AccountUser {
      const user = { id, email: `${id}@stand.test`, firstName: id, lastName: 'Тест', username: id, phone: null } as unknown as AccountUser;
      users.set(id, user);
      if (!favorites.has(id)) favorites.set(id, []);
      return user;
    },
    saved: (id: string) => favorites.get(id) ?? [],
    save(id: string, ...productIds: string[]) { favorites.set(id, [...productIds]); },
    signIn(id: string) { const cookie = `${id}:${cookies.size}`; cookies.set(cookie, id); return cookie; },
    /** The API ends all sessions of an account at once. */
    revoke(id: string) { for (const [cookie, owner] of cookies) if (owner === id) cookies.delete(cookie); },
    fail(operation: Operation, effect: Rule['effect'], { productId, times = 1 }: { productId?: string; times?: number } = {}) {
      let release = () => {};
      const released = new Promise<void>((resolve) => { release = resolve; });
      const rule: Rule = { operation, productId, times, effect, released, release };
      rules.push(rule);
      return rule;
    },
    count: (operation: Operation, productId?: string) =>
      calls.filter((call) => call.operation === operation && (!productId || call.productId === productId)).length,

    async request(cookie: string | null, operation: Operation, signal?: AbortSignal, productId?: string): Promise<unknown> {
      const userId = cookies.get(cookie ?? '') ?? null;
      calls.push({ operation, productId, userId });
      api.sending?.(operation, productId);
      const key = productId ?? operation;
      const running = (parallel.get(key) ?? 0) + 1;
      parallel.set(key, running);
      api.mostInFlight.set(key, Math.max(api.mostInFlight.get(key) ?? 0, running));
      const aborted = new Promise<never>((_resolve, reject) => {
        const abort = () => reject(new DOMException('Request cancelled', 'AbortError'));
        if (signal?.aborted) abort();
        signal?.addEventListener('abort', abort, { once: true });
      });
      aborted.catch(() => {});
      try {
        await Promise.resolve();
        const rule = rules.find((item) => item.times > 0 && item.operation === operation && (!item.productId || item.productId === productId));
        if (rule) rule.times -= 1;
        if (api.offline || rule?.effect === 'offline') throw new ApiConnectionError('network');
        if (typeof rule?.effect === 'number') throw Object.assign(new Error(`HTTP ${rule.effect}`), { status: rule.effect });
        const answer = carryOut(userId, operation, productId);
        if (rule?.effect === 'lost') throw new ApiConnectionError('timeout');
        if (rule?.effect === 'hold') await (api.tooLateToCancel ? rule.released : Promise.race([rule.released, aborted]));
        if (signal?.aborted && !api.tooLateToCancel) await aborted;
        return answer;
      } finally {
        parallel.set(key, parallel.get(key)! - 1);
      }
    },
  };
  const parallel = new Map<string, number>();

  function carryOut(userId: string | null, operation: Operation, productId?: string): unknown {
    if (operation === 'logout') { if (userId) api.revoke(userId); return { ok: true }; }
    if (operation === 'me') return userId ? users.get(userId)! : null;
    if (!userId) throw Object.assign(new Error('Unauthorized'), { status: 401 });
    const saved = favorites.get(userId)!;
    const visible = (id: string) => ({
      ...product(id), id: `${userId}-${id}`, createdAt: '2026-12-01T10:00:00.000Z',
    }) as unknown as AccountFavoriteItem;
    if (operation === 'list') return { items: saved.filter((id) => !unavailable.has(id)).map(visible) };
    if (operation === 'remove') { favorites.set(userId, saved.filter((id) => id !== productId)); return { wished: false, productId }; }
    if (unavailable.has(productId!)) throw Object.assign(new Error('Product not found'), { status: 404 });
    if (!saved.includes(productId!)) favorites.set(userId, [productId!, ...saved]);
    return { wished: true, item: visible(productId!) };
  }
  return api;
}

export type Api = ReturnType<typeof createApi>;

export function createBrowser(api: Api) {
  const storage = new Map<string, string>();
  const tabs: Array<{ events: PageEvents[]; open: boolean }> = [];
  const browser = {
    storage, cookie: null as string | null, storageBlocked: false,
    /** Reading works, writing does not. */
    storageFull: false,
    time: Date.parse('2026-12-12T10:00:00.000Z'),
    timers: [] as Array<{ at: number; run(): void }>,
    /** What the sign-in form and OAuth do: the API sets a cookie for the whole browser. */
    signIn(user: AccountUser) { browser.cookie = api.signIn(user.id); },
    stored: (): LocalFavorite[] => JSON.parse(storage.get(FAVORITES_KEY) ?? '[]'),
    seed(...items: LocalFavorite[]) { storage.set(FAVORITES_KEY, JSON.stringify(items)); },
    /** A change made by a tab the test does not open. */
    writeElsewhere(key: string, value: string) {
      storage.set(key, value);
      for (const tab of tabs) if (tab.open) for (const events of tab.events) events.storage?.(key);
    },
    async advance(ms: number) {
      const until = browser.time + ms;
      for (;;) {
        await settle();
        const next = browser.timers.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        browser.timers.splice(browser.timers.indexOf(next), 1);
        browser.time = next.at;
        next.run();
      }
      browser.time = until;
      await settle();
    },
    openTab,
  };

  function openTab() {
    const self = { events: [] as PageEvents[], open: true };
    tabs.push(self);
    const write = (key: string, value: string) => {
      if (browser.storageBlocked || browser.storageFull) return false;
      if (storage.get(key) === value) return true;
      storage.set(key, value);
      for (const other of tabs) if (other !== self && other.open) for (const events of other.events) events.storage?.(key);
      return true;
    };
    const read = (key: string) => (browser.storageBlocked ? null : storage.get(key) ?? null);
    const listen = (events: PageEvents) => { self.events.push(events); };
    const notices: NoticeInput[] = [];
    let cleared = 0;
    let revision = 0;
    const session = createAccountSession({
      getUser: ({ signal }) => api.request(browser.cookie, 'me', signal) as Promise<AccountUser | null>,
      logout: () => api.request(browser.cookie, 'logout'),
      readMarker: () => read('skufnya:session'),
      writeMarker: (value) => write('skufnya:session', value),
      clearPrivateData: () => { cleared += 1; },
      listen, now: () => browser.time,
    });
    const favorites = createFavorites({
      session,
      api: {
        list: ({ signal }) => api.request(browser.cookie, 'list', signal) as Promise<{ items: AccountFavoriteItem[] }>,
        add: (id, { signal }) => api.request(browser.cookie, 'add', signal, id) as Promise<{ item: AccountFavoriteItem }>,
        remove: (id, { signal }) => api.request(browser.cookie, 'remove', signal, id),
      },
      storage: createFavoritesStorage({ read: () => read(FAVORITES_KEY), write: (value) => write(FAVORITES_KEY, value) }),
      announce: () => { revision += 1; write(REVISION_KEY, `${tabs.indexOf(self)}.${revision}`); },
      notify: (notice) => { notices.push(notice); },
      listen, isVisible: () => tab.visible, now: () => browser.time,
      after(ms, run) {
        const timer = { at: browser.time + ms, run: () => { if (self.open) run(); } };
        browser.timers.push(timer);
        return () => { browser.timers = browser.timers.filter((item) => item !== timer); };
      },
    });
    const tab = {
      session, favorites, notices, visible: true,
      privateDataCleared: () => cleared,
      ids: () => favorites.getSnapshot().items.map((item) => item.productId),
      noticeKeys: () => notices.flatMap((notice) => notice.text.map((sentence) => sentence.key)),
      emit(event: 'restored' | 'visible' | 'online') { for (const events of self.events) events[event]?.(); },
      show() { tab.visible = true; tab.emit('visible'); },
      /** Closing a tab drops its memory and timers; the storage stays. */
      close() { self.open = false; },
      async start() { favorites.subscribe(() => {}); await settle(); return tab; },
    };
    return tab;
  }
  return browser;
}
