/**
 * What the shared stores need from the browser. Site data can be blocked, full
 * or absent: reading then gives null and writing reports false, never an
 * exception. Nothing here touches `window` at import time.
 */
type StorageArea = 'localStorage' | 'sessionStorage';

function area(name: StorageArea): Storage | null {
  if (typeof window === 'undefined') return null;
  try { return window[name] ?? null; } catch { return null; }
}

export function readStored(name: StorageArea, key: string): string | null {
  try { return area(name)?.getItem(key) ?? null; } catch { return null; }
}

export function writeStored(name: StorageArea, key: string, value: string): boolean {
  const storage = area(name);
  if (!storage) return false;
  try { storage.setItem(key, value); return true; } catch { return false; }
}

export function removeStored(name: StorageArea, key: string): void {
  try { area(name)?.removeItem(key); } catch { /* storage optional */ }
}

export type PageEvents = {
  /** Another tab changed localStorage; null means that all of it was cleared. */
  storage?(key: string | null): void;
  /** The back/forward cache returned the page with the state it was left in. */
  restored?(): void;
  visible?(): void;
  online?(): void;
};

export function listenToPage(events: PageEvents): void {
  if (typeof window === 'undefined') return;
  if (events.storage) window.addEventListener('storage', (event) => events.storage!(event.key));
  if (events.restored) window.addEventListener('pageshow', (event) => { if (event.persisted) events.restored!(); });
  if (events.online) window.addEventListener('online', () => events.online!());
  if (events.visible) document.addEventListener('visibilitychange', () => { if (isPageVisible()) events.visible!(); });
}

export function isPageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}
