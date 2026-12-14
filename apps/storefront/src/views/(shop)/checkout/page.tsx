'use client';
import { presentApiError } from '../../../i18n/api-errors';

import { presentCartItemSubtitle } from '../../../i18n/presentation';
import { useI18n } from '../../../i18n/client';
import type { Translator, TranslationKey } from '../../../i18n/translate';
import Link from '../../../i18n/navigation';

import { IconCart } from "../../../components/icons";

import { useRouter } from '../../../i18n/navigation';

import { type FormEvent, useEffect, useRef, useState } from "react";

import {

  createOrder,

  isAuthError,

  resolveMediaUrl,

  type OrderRecord,

} from "../../../lib/api";

import {

  clearCart,

  formatPrice,

  getCartItemsCount,

  readCart,

  subscribeToCartChange,

  writeLastOrder,

  type CartItem,

  type CheckoutFormValues,

  type DeliveryMethod,

  type PaymentMethod,

  type StoreOrder,

} from "../../../lib/demo-store";

import ApiAssistance from '../../../components/catalog/ApiAssistance';
import { accountSession } from "../../../lib/account-session";
import { clearOrderAttempt, hasUnresolvedOrder, orderFailureKind } from "../../../lib/order-attempt";
import { useCartQuote } from "../../../lib/use-cart-quote";

import { cartOrderItems, orderCartItems } from "../../../lib/cart-lines";
import { readCheckoutDraft, saveCheckoutDraft, clearCheckoutDraft } from "../../../lib/checkout-draft";
import { invalidContactField, refusedContactField, type ContactField } from "../../../lib/checkout-rules";

import CheckoutProblem, { type Problem } from "./CheckoutProblem";
import { NovaPoshtaPicker } from "./NovaPoshtaPicker";

import styles from "./CheckoutPage.module.css";

const INITIAL_FORM: CheckoutFormValues = {

  fullName: "",

  email: "",

  phone: "",

  city: "",

  address: "",

  deliveryMethod: "nova-poshta-branch",

  paymentMethod: "partial-prepayment",

  comment: "",

};

const DELIVERY_OPTIONS = (t: Translator): Array<{

  value: DeliveryMethod;

  label: string;

  hint: string;

}> => ([

  {

    value: "nova-poshta-branch",

    label: t('shop.novaPoshtaBranchOrParcelLocker'),

    hint: t('shop.startTypingACityBranchNumberOr'),

  },

  {

    value: "ukrposhta-branch",

    label: t('shop.ukrposhtaBranch'),

    hint: t('shop.enterThePostcodeOrBranchAddress'),

  },

  {

    value: "courier",

    label: t('shop.courierDelivery'),

    hint: t('shop.enterTheStreetBuildingNumberAndApartment'),

  },

  {

    value: "pickup",

    label: t('shop.pickup'),

    hint: t('shop.weLlAgreeOnThePickupLocation'),

  },

]);

const PAYMENT_OPTIONS = (t: Translator): Array<{

  value: PaymentMethod;

  label: string;

  hint: string;

}> => ([

  {

    value: "partial-prepayment",

    label: t('content.60AdvancePayment'),

    hint: t('shop.weLlSendPaymentDetailsAfterConfirming'),

  },

  {

    value: "full-prepayment",

    label: t('content.fullAdvancePayment'),

    hint: t('shop.paymentIsMadeAfterTheDetailsAre'),

  },

]);

function toStoredOrder(

  order: OrderRecord,

  customer: CheckoutFormValues,

): StoreOrder {

  return {

    id: order.id,

    number: order.number,

    createdAt: order.createdAt,

    status: order.status,

    items: orderCartItems(order),

    customer,

    subtotal: order.subtotal,

    deliveryPrice: order.deliveryPrice,

    total: order.total,

  };

}

const FIELD_MESSAGES = {
  fullName: 'shop.enterYourFirstAndLastName', email: 'shop.checkYourEmailAddress', phone: 'shop.checkYourPhoneNumber',
  city: 'shop.enterYourCityOrTown', address: 'shop.enterAnAddressOrBranch',
} as const satisfies Record<ContactField, TranslationKey>;

function getErrorMessage(t: Translator, error: unknown) {
  const field = refusedContactField(error);
  return field ? t(FIELD_MESSAGES[field]) : presentApiError(t, error);
}

function validateForm(t: Translator, values: CheckoutFormValues, items: CartItem[]) {

  if (items.length === 0) {

    return t('shop.yourCartIsEmpty_885');

  }

  const field = invalidContactField(values);

  if (field) {

    return t(FIELD_MESSAGES[field]);

  }

  const missingVariant = items.some((item) => !item.variantId?.trim() || item.configurationIssue);

  if (missingVariant) {

    return t('shop.anItemInYourCartHasNo');

  }

  return null;

}

export default function CheckoutPage() {
  const { locale, t, path } = useI18n();

  const router = useRouter();

  const [cartItems, setItems] = useState<CartItem[]>([]);

  const [form, setForm] = useState<CheckoutFormValues>(INITIAL_FORM);

  const [isReady, setIsReady] = useState(false);

  const [isSubmitting, setIsSubmitting] = useState(false);

  // A second click can arrive before the disabled button is rendered.

  const isSending = useRef(false);

  const [problem, setProblem] = useState<Problem | null>(null);

  useEffect(() => {

    const draft = readCheckoutDraft();
    if (draft) setForm(draft);

    const sync = () => { setItems(readCart()); setIsReady(true); };

    sync();

    return subscribeToCartChange(sync);

  }, []);

  useEffect(() => {
    if (isReady) saveCheckoutDraft(form);
  }, [form, isReady]);

  const pricing = useCartQuote(cartItems, form.deliveryMethod);

  const { items, quote } = pricing;

  const currency = quote?.currency || items[0]?.currency || "UAH";

  const subtotal = quote?.subtotal;

  const deliveryPrice = quote?.deliveryPrice;

  const total = quote?.total;

  const itemsCount = getCartItemsCount(items);

  const pricedCart = JSON.stringify([cartItems, form.deliveryMethod]);

  const shownProblem = currentProblem();

  function currentProblem(): Problem | null {

    if (!isReady || isSubmitting) return null;

    // The old total is only worth comparing for the same cart and delivery.

    if (problem && (problem.kind !== 'price-changed' || problem.cart === pricedCart)) return problem;

    // An attempt without an answer stays open until the API settles it, also after a reload.

    return hasUnresolvedOrder() ? { kind: 'unknown' } : null;

  }

  const selectedDelivery = DELIVERY_OPTIONS(t).find(

    (option) => option.value === form.deliveryMethod,

  );

  function setField<K extends keyof CheckoutFormValues>(

    field: K,

    value: CheckoutFormValues[K],

  ) {

    setForm((current) => ({

      ...current,

      [field]: value,

    }));

    // Editing the form can fix a refusal, but not change an order that was placed or repriced.

    setProblem((current) => (current?.kind === 'price-changed' || current?.kind === 'already-placed' ? current : null));

  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {

    event.preventDefault();

    if (!quote || isSending.current) return;

    const validationError = validateForm(t, form, items);

    if (validationError) {

      setProblem({ kind: 'invalid', message: validationError });

      return;

    }

    isSending.current = true;

    setIsSubmitting(true);

    setProblem(null);

    const normalizedCustomer: CheckoutFormValues = {

      fullName: form.fullName.trim(),

      email: form.email.trim().toLowerCase(),

      phone: form.phone.trim(),

      city: form.city.trim(),

      address: form.address.trim(),

      deliveryMethod: form.deliveryMethod,

      paymentMethod: form.paymentMethod,

      comment: form.comment.trim(),

    };

    let order: OrderRecord;

    try {

      ({ order } = await createOrder({

        fullName: normalizedCustomer.fullName,

        email: normalizedCustomer.email,

        phone: normalizedCustomer.phone,

        city: normalizedCustomer.city,

        address: normalizedCustomer.address,

        deliveryMethod: normalizedCustomer.deliveryMethod,

        paymentMethod: normalizedCustomer.paymentMethod,

        currency,

        comment: normalizedCustomer.comment || undefined,

        items: cartOrderItems(items),

        quoteToken: quote.quoteToken,

      }));

    } catch (error) {

      const kind = orderFailureKind(error);

      // The whole site has to learn that the session is over.

      if (isAuthError(error)) void accountSession.refresh();

      if (kind === 'price-changed') {

        setProblem({ kind, before: quote.total, cart: pricedCart });

        pricing.refresh();

      } else if (kind === 'already-placed') {

        setProblem({ kind });

      } else if (kind === 'refused' && isAuthError(error)) {

        setProblem({ kind: 'session-ended' });

      } else {

        setProblem({ kind, message: getErrorMessage(t, error) });

      }

      isSending.current = false;

      setIsSubmitting(false);

      return;

    }

    // The order exists: from here on nothing may be reported as a failed checkout.

    const storedOrder = toStoredOrder(

      order,

      normalizedCustomer,

    );

    clearCheckoutDraft();

    writeLastOrder(storedOrder);

    clearCart();

    const search = new URLSearchParams({

      id: order.id,

      order: order.number,

    });

    router.push(`/checkout/success/?${search.toString()}`);

  }

  if (!isReady) {

    return (

      <main className={styles.page}>

        <div className={styles.container}>

          <p className={styles.loading}>{t('shop.loadingCheckout')}</p>

        </div>

      </main>

    );

  }

  if (items.length === 0) {

    return (

      <main className={styles.page}>

        <div className={styles.container}>

          <nav className={styles.breadcrumb} aria-label={t('shop.pageNavigation')}>

            <Link href="/">{t('account.home')}</Link>

            <span>/</span>

            <Link href="/cart">{t('shop.cart')}</Link>

            <span>/</span>

            <span>{t('shop.checkout_897')}</span>

          </nav>

          <section className={styles.emptyCard}>

            <span className={styles.emptyIcon} aria-hidden="true">

              <IconCart size={40} strokeWidth={1.2} />

            </span>

            <h1>{t('shop.yourCartIsEmpty')}</h1>

            <p>{t('shop.addAProductToYourCartTo')}</p>

            <Link href="/catalog" className={styles.primaryLink}>

              {t('shop.browseCatalog_900')} </Link>

          </section>

        </div>

      </main>

    );

  }

  return (

    <main className={styles.page}>

      <div className={styles.container}>

        <nav className={styles.breadcrumb} aria-label={t('shop.pageNavigation')}>

          <Link href="/">{t('account.home')}</Link>

          <span>/</span>

          <Link href="/cart">{t('shop.cart')}</Link>

          <span>/</span>

          <span>{t('shop.checkout_897')}</span>

        </nav>

        <header className={styles.header}>

          <p className={styles.eyebrow}>{t('shop.checkout_905')}</p>

          <h1>{t('shop.contactDetailsAndDelivery')}</h1>

          <p>

            {t('shop.enterYourDetailsAfterYouSubmitYour')} </p>

        </header>

        <form className={styles.layout} onSubmit={handleSubmit}>

          <div className={styles.formColumn}>

            <section className={styles.card}>

              <div className={styles.cardHeader}>

                <span className={styles.step}>1</span>

                <div>

                  <h2>{t('shop.contactDetails')}</h2>

                  <p>{t('shop.weLlOnlyUseTheseToContact')}</p>

                </div>

              </div>

              <div className={styles.fieldsGrid}>

                <label className={styles.fieldFull}>

                  <span>{t('shop.fullName')}</span>

                  <input

                    type="text"

                    value={form.fullName}

                    onChange={(event) =>

                      setField("fullName", event.target.value)

                    }

                    autoComplete="name"

                    required

                    maxLength={120}

                    placeholder={t('shop.forExampleMykhailoPetrenko')}

                  />

                </label>

                <label>

                  <span>{t('shop.phone')}</span>

                  <input

                    type="tel"

                    value={form.phone}

                    onChange={(event) => setField("phone", event.target.value)}

                    autoComplete="tel"

                    inputMode="tel"

                    required

                    maxLength={30}

                    placeholder="+380 00 000 00 00"

                  />

                </label>

                <label>

                  <span>Email *</span>

                  <input

                    type="email"

                    value={form.email}

                    onChange={(event) => setField("email", event.target.value)}

                    autoComplete="email"

                    required

                    maxLength={160}

                    placeholder="name@example.com"

                  />

                </label>

              </div>

            </section>

            <section className={styles.card}>

              <div className={styles.cardHeader}>

                <span className={styles.step}>2</span>

                <div>

                  <h2>{t('shop.deliveryMethod')}</h2>

                  <p>{t('shop.finalDetailsCanBeConfirmedAfterYou')}</p>

                </div>

              </div>

              <div className={styles.optionList}>

                {DELIVERY_OPTIONS(t).map((option) => (

                  <label

                    key={option.value}

                    className={`${styles.optionCard} ${

                      form.deliveryMethod === option.value

                        ? styles.optionCardActive

                        : ""

                    }`}

                  >

                    <input

                      type="radio"

                      name="deliveryMethod"

                      value={option.value}

                      checked={form.deliveryMethod === option.value}

                      onChange={() =>

                        setField("deliveryMethod", option.value)

                      }

                    />

                    <span>

                      <strong>{option.label}</strong>

                      <small>{option.hint}</small>

                    </span>

                  </label>

                ))}

              </div>

              <div className={styles.fieldsGrid}>

                {form.deliveryMethod === "nova-poshta-branch" ? (

                  <NovaPoshtaPicker

                    city={form.city}

                    address={form.address}

                    onCityChange={(value) => setField("city", value)}

                    onAddressChange={(value) => setField("address", value)}

                  />

                ) : (

                  <>

                    <label>

                      <span>{t('shop.cityOrTown')}</span>

                      <input

                        type="text"

                        value={form.city}

                        onChange={(event) =>

                          setField("city", event.target.value)

                        }

                        autoComplete="address-level2"

                        required

                        maxLength={120}

                        placeholder={t('shop.kyiv')}

                      />

                    </label>

                    <label>

                      <span>{t('shop.addressOrBranch')}</span>

                      <input

                        type="text"

                        value={form.address}

                        onChange={(event) =>

                          setField("address", event.target.value)

                        }

                        autoComplete="street-address"

                        required

                        maxLength={240}

                        placeholder={

                          form.deliveryMethod === "pickup"

                            ? t('shop.forExampleArrangeWithTheStore')

                            : t('shop.forExampleBranchNo12')

                        }

                      />

                    </label>

                  </>

                )}

              </div>

              {selectedDelivery ? (

                <p className={styles.fieldHint}>{selectedDelivery.hint}</p>

              ) : null}

            </section>

            <section className={styles.card}>

              <div className={styles.cardHeader}>

                <span className={styles.step}>3</span>

                <div>

                  <h2>{t('shop.paymentMethod')}</h2>

                  <p>{t('shop.theWebsiteDoesNotChargeYouAutomatically')}</p>

                </div>

              </div>

              <div className={styles.optionList}>

                {PAYMENT_OPTIONS(t).map((option) => (

                  <label

                    key={option.value}

                    className={`${styles.optionCard} ${

                      form.paymentMethod === option.value

                        ? styles.optionCardActive

                        : ""

                    }`}

                  >

                    <input

                      type="radio"

                      name="paymentMethod"

                      value={option.value}

                      checked={form.paymentMethod === option.value}

                      onChange={() =>

                        setField("paymentMethod", option.value)

                      }

                    />

                    <span>

                      <strong>{option.label}</strong>

                      <small>{option.hint}</small>

                    </span>

                  </label>

                ))}

              </div>

              <label className={styles.commentField}>

                <span>{t('shop.orderComment')}</span>

                <textarea

                  value={form.comment}

                  onChange={(event) =>

                    setField("comment", event.target.value)

                  }

                  rows={4}

                  maxLength={1000}

                  placeholder={t('shop.deliveryPackagingOrContactPreferences')}

                />

              </label>

            </section>

          </div>

          <aside className={styles.summaryColumn}>

            <div className={styles.summaryCard}>

              <div className={styles.summaryHeader}>

                <div>

                  <h2>{t('shop.yourOrder')}</h2>

                  <p>{itemsCount} {t('shop.productsInYourCart')}</p>

                </div>

                <Link href="/cart">{t('shop.edit')}</Link>

              </div>

              <div className={styles.itemsList}>

                {items.map((item) => {

                  const imageUrl = resolveMediaUrl(item.imageUrl);

                  return (

                    <div key={item.id} className={styles.orderItem}>

                      <div className={styles.itemImage}>

                        {imageUrl ? (

                          <img

                            src={imageUrl}

                            alt={item.imageAlt || item.name}

                            loading="lazy"

                            decoding="async"

                          />

                        ) : (

                          <span>{t('shop.photo')}</span>

                        )}

                      </div>

                      <div className={styles.itemInfo}>

                        <Link href={`/product/${item.slug}`}>

                          {item.name === 'Товар кошика' ? t('shop.product') : item.name}

                        </Link>

                        {item.subtitle ? (

                          <small>{presentCartItemSubtitle(t, item)}</small>

                        ) : null}

                        <span>{t('shop.quantity_928')} {item.quantity}</span>

                      </div>

                      <strong>

                        {formatPrice(

                          item.price * item.quantity,

                          currency,

                        )}

                      </strong>

                    </div>

                  );

                })}

              </div>

              <div className={styles.totals}>

                <div>

                  <span>{t('shop.products_929')}</span>

                  <strong>{subtotal == null ? t('shop.toBeConfirmed') : formatPrice(subtotal, currency)}</strong>

                </div>

                <div>

                  <span>{t('account.delivery')}</span>

                  <strong>

                    {deliveryPrice === 0

                      ? t('shop.free')

                      : deliveryPrice == null ? t('shop.toBeConfirmed') : formatPrice(deliveryPrice, currency)}

                  </strong>

                </div>

                <div className={styles.grandTotal}>

                  <span>{t('shop.total')}</span>

                  <strong>{total == null ? t('shop.toBeConfirmed') : formatPrice(total, currency)}</strong>

                </div>

              </div>

              {pricing.message && !(shownProblem?.kind === 'price-changed' && quote) ? <p className={styles.priceNote} role="status">{pricing.message}</p> : null}

              {pricing.error ? <ApiAssistance context="quote" onRetry={pricing.refresh} /> : null}

              {shownProblem ? (

                <CheckoutProblem

                  problem={shownProblem}

                  quote={quote}

                  onPlaceAnother={() => { clearOrderAttempt(); setProblem(null); }}

                />

              ) : null}

              <button

                type="submit"

                className={styles.submitButton}

                disabled={isSubmitting || !quote || shownProblem?.kind === 'already-placed'}

              >

                {isSubmitting

                  ? t('shop.creatingOrder')

                  : shownProblem?.kind === 'price-changed' && quote

                    ? t('checkout.confirmTotal', { total: formatPrice(quote.total, quote.currency) })

                    : t('shop.confirmOrder')}

              </button>

              <p className={styles.legalNote}>

                {t('shop.byClickingThisButtonYouConfirmThat')} </p>

              {/* Подтверждение до оформления: ст. 13 ч. 2 п. 9 и ч. 3 ЗУ «Про

                  захист прав споживачів» требуют, чтобы порядок расторжения

                  договора был доведён до покупателя и подтверждён. Нажатие

                  кнопки выше и есть это подтверждение, поэтому текст стоит

                  рядом с ней, а не отдельным баннером. */}

              <p className={styles.legalNote}>

                {t('shop.madeToOrderNotice')} {t('shop.returnsNotAvailableShort')}{' '}

                <Link href="/returns">{t('shop.returnTermsLink')}</Link>.

              </p>

              <Link href="/cart" className={styles.backLink}>

                {t('shop.backToCart')} </Link>

            </div>

          </aside>

        </form>

      </div>

    </main>

  );

}
