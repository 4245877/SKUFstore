'use client';

import { useState } from 'react';
import { useI18n } from '../../i18n/client';
import { useRouter } from '../../i18n/navigation';
import { accountSession } from '../../lib/account-session';
import { notices } from '../../lib/notices';
import { useAccountSession } from '../../lib/use-account-session';

/** The API revokes all sessions of the account at once, so the label promises exactly that. */
export default function SignOutButton({ className, tabIndex, onSignedOut }: {
  className?: string;
  tabIndex?: number;
  onSignedOut?: () => void;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const { status } = useAccountSession();
  const [pending, setPending] = useState(false);

  async function handleClick() {
    setPending(true);
    const result = await accountSession.signOut();
    setPending(false);
    if (result !== 'signed-out') {
      notices.show({ tone: 'error', text: [{ key: result === 'failed' ? 'auth.signOutFailed' : 'auth.signOutUnconfirmed' }] });
      return;
    }
    notices.show({ tone: 'success', text: [{ key: 'auth.signedOutEverywhere' }] });
    onSignedOut?.();
    router.push('/');
  }

  if (status !== 'account') return null;
  return (
    <button type="button" className={className} tabIndex={tabIndex} disabled={pending} aria-busy={pending} onClick={() => void handleClick()}>
      {pending ? t('auth.signingOut') : t('auth.signOutEverywhere')}
    </button>
  );
}
