'use client';

import { useI18n } from '../../i18n/client';
import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import Link, { usePathname, useRouter } from '../../i18n/navigation';
import { accountSession } from '../../lib/account-session';
import { useAccountSession } from '../../lib/use-account-session';
import styles from './profile/ProfilePage.module.css';

export default function AccountLayout({
  children,
}: {
  children: ReactNode;
}) {
  const { t } = useI18n();

  const router = useRouter();
  const pathname = usePathname();
  const { status, endReason } = useAccountSession();
  const [isRetrying, setIsRetrying] = useState(false);
  const signedOut = status === 'guest' && endReason === 'signed-out';

  // The session may have been ended on another device since the last page.
  useEffect(() => {
    void accountSession.refresh();
  }, [pathname]);

  useEffect(() => {
    if (status !== 'guest' || signedOut) return;
    const suffix = pathname ? `?returnTo=${encodeURIComponent(pathname)}` : '';
    router.replace(`/login${suffix}`);
  }, [status, signedOut, pathname, router]);

  if (status === 'account') {
    return <>{children}</>;
  }

  if (signedOut || status === 'unavailable') {
    return (
      <main className={styles.page}>
        <div className={styles.container}>
          <div className={styles.emptyState} role="status">
            <p className={styles.emptyTitle}>
              {signedOut ? t('auth.signedOutEverywhere') : t('account.weCouldnTCheckYourSignIn')}
            </p>
            {signedOut ? (
              <Link href={`/login?returnTo=${encodeURIComponent(pathname)}`} className={styles.primaryButton}>
                {t('account.signIn')}
              </Link>
            ) : (
              <button
                type="button"
                className={styles.primaryButton}
                disabled={isRetrying}
                onClick={() => {
                  setIsRetrying(true);
                  void accountSession.refresh().finally(() => setIsRetrying(false));
                }}
              >
                {isRetrying ? t('account.checkingSignIn') : t('shop.checkAgain')}
              </button>
            )}
          </div>
        </div>
      </main>
    );
  }

  return (
    <main style={{ padding: '32px 20px' }}>
      <p>{t('account.checkingSignIn')}</p>
    </main>
  );
}
