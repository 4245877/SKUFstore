import { useSyncExternalStore } from 'react';
import { accountSession } from './account-session';

/** The first render matches the static page; the real state follows right after hydration. */
export function useAccountSession() {
  return useSyncExternalStore(accountSession.subscribe, accountSession.getSnapshot, accountSession.getServerSnapshot);
}
