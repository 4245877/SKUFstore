import { useI18n } from '../i18n/client';
import { presentApiError } from '../i18n/api-errors';
import { presentCartIssue } from '../i18n/presentation';
import { useEffect, useState } from 'react';
import { quoteOrder, type OrderDeliveryMethod, type OrderQuote } from './api';
import { applyCartQuote, cartLineIssue, cartOrderItems, type CartItem } from './cart-lines';

export function useCartQuote(items: CartItem[], deliveryMethod: OrderDeliveryMethod) {
  const { t } = useI18n();
  const [revision, setRevision] = useState(0);
  const key = JSON.stringify([items, deliveryMethod, revision]);
  const [result, setResult] = useState<{ key: string; quote?: OrderQuote; items?: CartItem[]; error?: string }>({ key: '' });
  // Only the buyer can correct such a line, so there is nothing to ask the API about yet.
  const issue = items.map(cartLineIssue).find(Boolean);
  useEffect(() => {
    if (!items.length || issue) return;
    const controller = new AbortController();
    async function update() {
      try {
        const { quote } = await quoteOrder(cartOrderItems(items), deliveryMethod, controller.signal);
        const pricedItems = applyCartQuote(items, quote);
        if (!controller.signal.aborted) setResult({ key, quote, items: pricedItems });
      } catch (error) {
        if (!controller.signal.aborted) setResult({ key, error: presentApiError(t, error) });
      }
    }
    void update();
    return () => controller.abort();
    // key captures the complete cart and delivery choice, including cross-tab changes.
  }, [key]);
  const current = result.key === key ? result : null;
  const quote = current?.quote ?? null;
  return {
    quote, items: current?.items ?? items,
    message: issue ? presentCartIssue(t, issue) : current?.error ?? (!quote && items.length ? t('shop.checkingPricesAndDelivery') :
      quote && items.some((item, index) => item.price !== quote.items[index].unitPrice || item.currency !== quote.items[index].currency)
        ? t('shop.pricesHaveChangedReviewTheTotalBefore') : null),
    error: current?.error,
    refresh: () => setRevision((value) => value + 1),
  };
}
