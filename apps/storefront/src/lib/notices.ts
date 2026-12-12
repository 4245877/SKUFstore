import type { TranslationKey } from '../i18n/translate.ts';

/** One sentence. Stores know what happened; only the visible component knows the language. */
export type NoticeText = { key: TranslationKey; values?: Record<string, string | number> };

export type NoticeInput = {
  tone: 'success' | 'info' | 'error';
  text: NoticeText[];
  action?: { label: TranslationKey; href: string };
};

export type Notice = NoticeInput & { id: number };

const MAX_VISIBLE = 3;
const NONE: readonly Notice[] = [];

/** Short messages about actions that can finish after the customer has left the page they started on. */
export function createNotices() {
  let visible = NONE;
  let lastId = 0;
  const listeners = new Set<() => void>();

  function publish(next: readonly Notice[]) {
    visible = next;
    for (const listener of [...listeners]) listener();
  }

  return {
    getSnapshot: () => visible,
    getServerSnapshot: () => NONE,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    show(notice: NoticeInput) {
      // The same message again replaces its earlier copy instead of piling up.
      const text = JSON.stringify(notice.text);
      const others = visible.filter((entry) => JSON.stringify(entry.text) !== text);
      lastId += 1;
      publish([...others, { ...notice, id: lastId }].slice(-MAX_VISIBLE));
    },
    dismiss(id: number) {
      if (visible.some((entry) => entry.id === id)) publish(visible.filter((entry) => entry.id !== id));
    },
  };
}

export const notices = createNotices();
