'use client';

import ApiAssistance from '../../../components/catalog/ApiAssistance';
import { useI18n } from '../../../i18n/client';
import Link from '../../../i18n/navigation';
import type { OrderQuote } from '../../../lib/api';
import { formatPrice } from '../../../lib/demo-store';
import { useAccountSession } from '../../../lib/use-account-session';
import styles from './CheckoutPage.module.css';

/** Why there is no confirmed order. Only `unknown` may say that one could exist. */
export type Problem =
  | { kind: 'invalid'; message: string }
  | { kind: 'refused'; message: string }
  | { kind: 'session-ended' }
  /** `cart` identifies the cart and delivery that `before` was the total of. */
  | { kind: 'price-changed'; before: number; cart: string }
  | { kind: 'already-placed' }
  | { kind: 'unknown'; message?: string };

export default function CheckoutProblem({ problem, quote, onPlaceAnother }: {
  problem: Problem;
  quote: OrderQuote | null;
  onPlaceAnother: () => void;
}) {
  const { t } = useI18n();
  const { status } = useAccountSession();

  function content() {
    switch (problem.kind) {
      case 'invalid':
        return problem.message;
      case 'refused':
        return <>{t('checkout.notPlaced')} {problem.message}<ApiAssistance /></>;
      case 'session-ended':
        return (
          <>{t('checkout.sessionEnded')}
            <ApiAssistance><Link href="/login?returnTo=%2Fcheckout%2F">{t('auth.signIn')}</Link></ApiAssistance></>
        );
      case 'price-changed': {
        // The current total is still on its way.
        if (!quote) return t('checkout.notPlaced');
        const after = formatPrice(quote.total, quote.currency);
        // The API compares the whole order: a new title or photo counts as a change too.
        if (quote.total === problem.before) return t('checkout.detailsChanged', { total: after });
        return <>{t('errors.quoteChanged')} {t('checkout.priceChanged', { before: formatPrice(problem.before, quote.currency), after })}</>;
      }
      case 'already-placed':
        return (
          <>{t('checkout.alreadyPlaced')}
            <ApiAssistance>
              {status === 'account' && <Link href="/profile/orders">{t('shop.goToMyOrders')}</Link>}
              <button type="button" onClick={onPlaceAnother}>{t('checkout.placeAnother')}</button>
            </ApiAssistance></>
        );
      case 'unknown':
        return <>{problem.message}<ApiAssistance context="submit" /></>;
    }
  }

  return <div className={styles.errorBox} role="alert">{content()}</div>;
}
