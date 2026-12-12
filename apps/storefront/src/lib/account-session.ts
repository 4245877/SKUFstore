import { getSessionUser, isAuthError, logoutAccount, type AccountUser } from './api.ts';
import { listenToPage, readStored, writeStored, type PageEvents } from './browser-page.ts';
import { getCatalogFailureKind, type CatalogFailureKind } from './catalog-errors.ts';
import { clearPrivateOrderData } from './private-session.ts';

/**
 * Who is signed in, once for the whole site: the header, the account pages and
 * favourites share this answer instead of asking the API separately.
 *
 * The session itself is an HttpOnly cookie, so only the API can confirm it. The
 * marker in localStorage holds nothing but an account id: it tells the next page
 * and the other tabs which account to expect. A failed connection proves nothing
 * and never turns a known account into a guest.
 */
export const SESSION_KEY = 'skufnya:session';
const RECHECK_AFTER_MS = 60_000;

export type AccountSessionSnapshot = {
  status: 'checking' | 'guest' | 'account' | 'unavailable';
  user: AccountUser | null;
  /** The account this browser was last signed in to, confirmed or not. */
  expectedUserId: string | null;
  /** Why the API could not say who is signed in. */
  failure: CatalogFailureKind | null;
  /** How the last account left this browser: signed out in any tab, or the session ended. */
  endReason: 'signed-out' | 'expired' | null;
  /** Grows when pages must drop what they hold for the account that has left. */
  generation: number;
};

export type SignOutResult = 'signed-out' | 'failed' | 'unknown';

export type AccountSessionDeps = {
  getUser(init: { signal: AbortSignal }): Promise<AccountUser | null>;
  logout(): Promise<unknown>;
  readMarker(): string | null;
  writeMarker(value: string): boolean;
  clearPrivateData(): void;
  listen(events: PageEvents): void;
  now(): number;
};

const INITIAL: AccountSessionSnapshot = {
  status: 'checking', user: null, expectedUserId: null, failure: null, endReason: null, generation: 0,
};

/** `previous` names the account whose session ended by itself, until someone signs in or out. */
type Marker = { user: string | null; previous?: string };

function parseMarker(raw: string | null): Marker | null {
  try {
    const value = JSON.parse(raw ?? 'null');
    if (!value || typeof value !== 'object') return null;
    const id = (candidate: unknown) => (typeof candidate === 'string' && candidate ? candidate : null);
    const previous = id(value.previous);
    return { user: id(value.user), ...(previous ? { previous } : {}) };
  } catch { return null; }
}

export function createAccountSession(deps: AccountSessionDeps) {
  let snapshot = INITIAL;
  // Requests of one account share a signal; it is aborted when that account leaves.
  let identity = new AbortController();
  let check: Promise<void> | null = null;
  let signingOut: Promise<SignOutResult> | null = null;
  let signOutRequested = false;
  let checkedAt = 0;
  let started = false;
  // Without storage the other tabs are out of reach, and there is no marker to follow.
  let shared = true;
  const listeners = new Set<() => void>();

  const marker = () => parseMarker(deps.readMarker());
  const mark = (value: Marker) => { shared = deps.writeMarker(JSON.stringify(value)); };

  function publish(change: Partial<AccountSessionSnapshot>) {
    snapshot = { ...snapshot, ...change };
    for (const listener of [...listeners]) listener();
  }

  function changeIdentity() {
    identity.abort();
    identity = new AbortController();
    check = null;
  }

  function establish(user: AccountUser) {
    const stored = marker();
    const known = snapshot.expectedUserId ?? stored?.user ?? stored?.previous ?? null;
    const replaced = known !== null && known !== user.id;
    if (replaced) deps.clearPrivateData();
    if (snapshot.user && replaced) changeIdentity();
    signOutRequested = false;
    mark({ user: user.id });
    publish({
      status: 'account', user, expectedUserId: user.id, failure: null, endReason: null,
      generation: snapshot.generation + (replaced ? 1 : 0),
    });
  }

  function end(reason: 'signed-out' | 'expired') {
    const stored = marker();
    const left = snapshot.expectedUserId ?? stored?.user ?? null;
    if (reason === 'signed-out') deps.clearPrivateData();
    changeIdentity();
    signOutRequested = false;
    // An ordinary guest leaves no trace in the browser.
    if (left || stored) {
      const previous = reason === 'expired' ? left ?? stored?.previous : undefined;
      mark({ user: null, ...(previous ? { previous } : {}) });
    }
    publish({
      status: 'guest', user: null, expectedUserId: null, failure: null, endReason: left ? reason : snapshot.endReason,
      // After an expiry the checkout form still belongs to the person in front of the screen.
      generation: snapshot.generation + (reason === 'signed-out' ? 1 : 0),
    });
  }

  /**
   * `refused`: the API has just denied this account a request. A check already on its
   * way may have been answered before that, so it no longer counts, and without an
   * answer to the new one the account is not known to be signed in any more.
   */
  function refresh(refused = false): Promise<AccountSessionSnapshot> {
    if (refused) check = null;
    if (!check) {
      const asked = identity;
      const request: Promise<void> = (async () => {
        try {
          const user = await deps.getUser({ signal: asked.signal });
          // Somebody signed in or out meanwhile: this answer is about the past.
          if (asked !== identity) return;
          // The API has refused the account since: the check made after that decides.
          if (check !== request) { await check; return; }
          checkedAt = deps.now();
          if (user) establish(user);
          else if (snapshot.expectedUserId) end(signOutRequested ? 'signed-out' : 'expired');
          else publish({ status: 'guest', failure: null });
        } catch (error) {
          if (asked !== identity) return;
          if (check !== request) { await check; return; }
          if (snapshot.user && !refused) return;
          publish({ status: 'unavailable', user: null, failure: getCatalogFailureKind(error) });
        } finally {
          if (check === request) check = null;
        }
      })();
      check = request;
    }
    return check.then(() => snapshot);
  }

  /** Follow what another tab has already learned, without waiting for the API. */
  function sync() {
    if (!started || !shared) return;
    const stored = marker();
    const expected = stored?.user ?? null;
    if (expected === snapshot.expectedUserId) return;
    if (!stored) { void refresh(); return; }
    if (!expected) { end(stored.previous ? 'expired' : 'signed-out'); return; }
    const replaced = snapshot.expectedUserId !== null;
    if (replaced) deps.clearPrivateData();
    changeIdentity();
    publish({
      status: 'checking', user: null, expectedUserId: expected, failure: null, endReason: null,
      generation: snapshot.generation + (replaced ? 1 : 0),
    });
    void refresh();
  }

  function start() {
    started = true;
    const stored = marker();
    publish({ expectedUserId: stored?.user ?? null, endReason: !stored?.user && stored?.previous ? 'expired' : null });
    deps.listen({
      storage: (key) => { if (key === SESSION_KEY || key === null) sync(); },
      restored: () => { sync(); void refresh(); },
      online: () => { void refresh(); },
      visible: () => {
        sync();
        const worthAsking = snapshot.expectedUserId !== null || snapshot.status === 'unavailable';
        if (worthAsking && deps.now() - checkedAt > RECHECK_AFTER_MS) void refresh();
      },
    });
    void refresh();
  }

  return {
    getSnapshot: () => snapshot,
    getServerSnapshot: () => INITIAL,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (!started) start();
      return () => { listeners.delete(listener); };
    },
    /** Aborted as soon as the account changes; pass it to every request made for the account. */
    signal: () => identity.signal,
    refresh: () => refresh(),
    /**
     * A page of the account reports a failed request here. True means that the account
     * cannot be shown any more. The page then leaves the rest to the layout around it,
     * which follows this store: it alone decides where the customer goes.
     */
    async endedBy(error: unknown): Promise<boolean> {
      return isAuthError(error) && (await refresh(true)).status !== 'account';
    },
    sync,
    /** After a successful sign-in form or registration. */
    signedIn(user: AccountUser) {
      changeIdentity();
      checkedAt = deps.now();
      establish(user);
    },
    /** The API revokes every session of the account, on all devices. */
    signOut(): Promise<SignOutResult> {
      signingOut ??= (async (): Promise<SignOutResult> => {
        const leaving = identity;
        signOutRequested = true;
        try {
          await deps.logout();
        } catch {
          // The session may be revoked although the answer was lost: ask who is signed in now.
          let user: AccountUser | null;
          try {
            user = await deps.getUser({ signal: leaving.signal });
          } catch {
            return leaving === identity ? 'unknown' : 'signed-out';
          }
          if (user) { signOutRequested = false; return 'failed'; }
        }
        if (leaving === identity) end('signed-out');
        // Somebody has signed in meanwhile, and this answer has removed their cookie as well.
        else void refresh();
        return 'signed-out';
      })().finally(() => { signingOut = null; });
      return signingOut;
    },
  };
}

export type AccountSession = ReturnType<typeof createAccountSession>;

export const accountSession = createAccountSession({
  getUser: getSessionUser,
  logout: logoutAccount,
  readMarker: () => readStored('localStorage', SESSION_KEY),
  writeMarker: (value) => writeStored('localStorage', SESSION_KEY, value),
  clearPrivateData: () => clearPrivateOrderData(),
  listen: listenToPage,
  now: () => Date.now(),
});
