'use client';

import { useEffect, useSyncExternalStore } from 'react';
import { useI18n } from '../../i18n/client';
import Link, { usePathname } from '../../i18n/navigation';
import type { Translator } from '../../i18n/translate';
import { readStored, writeStored } from '../../lib/browser-page';
import { notices, type Notice, type NoticeText } from '../../lib/notices';
import { useFavorites } from '../../lib/use-favorites';
import styles from './StoreNotices.module.css';

const VISIBLE_MS = { success: 3_500, info: 12_000, error: 10_000 } as const;
const ICONS = { success: '✓', info: '♡', error: '!' } as const;
const RECOVERY_HINT_KEY = 'skufnya:favorites:recovery-hint';

/** Keys and values come together from typed callers; TypeScript cannot follow the pair through the store. */
const translate = (t: Translator, { key, values }: NoticeText) =>
  (t as (key: NoticeText['key'], values?: NoticeText['values']) => string)(key, values);

function NoticeCard({ notice }: { notice: Notice }) {
  const { t } = useI18n();
  const pathname = usePathname();
  useEffect(() => {
    const timer = setTimeout(() => notices.dismiss(notice.id), VISIBLE_MS[notice.tone]);
    return () => clearTimeout(timer);
  }, [notice.id, notice.tone]);

  const { action } = notice;
  // After signing in the customer returns to the page the message appeared on.
  const href = action?.href === '/login'
    ? `/login?returnTo=${encodeURIComponent(`${pathname}${window.location.search}`)}` : action?.href;
  return (
    <div className={styles.notice} role={notice.tone === 'error' ? 'alert' : undefined}>
      <span className={styles.icon} aria-hidden="true">{ICONS[notice.tone]}</span>
      <div className={styles.body}>
        <p>{notice.text.map((sentence) => translate(t, sentence)).join(' ')}</p>
        {action && <Link href={href!} className={styles.action} onClick={() => notices.dismiss(notice.id)}>{t(action.label as 'auth.signIn')}</Link>}
      </div>
      <button type="button" className={styles.close} aria-label={t('notices.close')} onClick={() => notices.dismiss(notice.id)}>×</button>
    </div>
  );
}

/**
 * Earlier releases saved favourites of signed-in customers only on the device.
 * The favourites page offers to recover them; elsewhere one hint per visit leads there.
 */
function useRecoveryHint() {
  const pathname = usePathname();
  const { recovery } = useFavorites();
  const count = recovery && !recovery.declined ? recovery.count : 0;
  useEffect(() => {
    if (!count || pathname?.startsWith('/favorites') || readStored('sessionStorage', RECOVERY_HINT_KEY)) return;
    writeStored('sessionStorage', RECOVERY_HINT_KEY, '1');
    notices.show({
      tone: 'info', text: [{ key: 'favorites.recoveryHint', values: { count } }],
      action: { label: 'favorites.recoveryOpen', href: '/favorites' },
    });
  }, [count, pathname]);
}

export default function StoreNotices() {
  useRecoveryHint();
  const visible = useSyncExternalStore(notices.subscribe, notices.getSnapshot, notices.getServerSnapshot);
  return (
    <div className={styles.stack} aria-live="polite">
      {visible.map((notice) => <NoticeCard key={notice.id} notice={notice} />)}
    </div>
  );
}
