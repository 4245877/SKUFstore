import { useSyncExternalStore } from 'react';
import { favorites } from './favorites';

export function useFavorites() {
  return useSyncExternalStore(favorites.subscribe, favorites.getSnapshot, favorites.getServerSnapshot);
}

/** Re-renders a card only when its own heart changes. */
export function useIsFavorite(productId: string) {
  return useSyncExternalStore(favorites.subscribe, () => favorites.getSnapshot().ids.has(productId), () => false);
}
