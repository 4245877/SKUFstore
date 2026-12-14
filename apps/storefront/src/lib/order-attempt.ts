import { readStored, removeStored, writeStored } from './browser-page.ts';

/**
 * One checkout attempt, one idempotency key. The key is kept until the API
 * confirms an order, whatever the customer edits meanwhile: after a lost answer
 * a new key could create a second order, while the old one either places the
 * order or says that it already exists. Only the random key is stored, never
 * the order, and all tabs share it.
 */
const STORAGE_KEY = 'skufnya:pending-order-key';
const TTL_MS = 24 * 60 * 60 * 1000;

/** The API looks the key up before it prices the cart, so these answers cover every earlier request too. */
const AFTER_KEY_LOOKUP = new Set([
  'IDEMPOTENCY_CONFLICT', 'ORDER_PRICE_CHANGED', 'INVALID_ORDER_ITEMS', 'INVALID_CONFIGURATION',
  'INVALID_RESIN_COLOR', 'MIXED_CURRENCY_ORDER', 'UNSUPPORTED_CONFIGURATION_CURRENCY', 'QUANTITY_LIMIT_EXCEEDED',
]);

/** `unresolved`: some request with this key got no conclusive answer, so its order may exist. */
type Attempt = { key: string; expiresAt: number; unresolved: boolean };

/** Used only while the browser refuses to store the attempt. */
let memory: Attempt | null = null;

function parse(raw: string | null): Attempt | null {
  try {
    const value = JSON.parse(raw ?? 'null');
    if (typeof value?.key !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(value.key)) return null;
    if (!Number.isFinite(value.expiresAt) || value.expiresAt <= Date.now()) return null;
    // Earlier releases did not record how their last request ended.
    return { key: value.key, expiresAt: value.expiresAt, unresolved: value.unresolved !== false };
  } catch { return null; }
}

function current(): Attempt | null {
  if (memory && memory.expiresAt > Date.now()) return memory;
  // Earlier releases kept the key of an unfinished checkout in the tab.
  return parse(readStored('localStorage', STORAGE_KEY)) ?? parse(readStored('sessionStorage', STORAGE_KEY));
}

function save(attempt: Attempt) {
  memory = writeStored('localStorage', STORAGE_KEY, JSON.stringify(attempt)) ? null : attempt;
}

const codeOf = (error: unknown) => (error as { payload?: { error?: string } | null } | null)?.payload?.error ?? '';

/** Call right before sending: a reload during the request must leave its outcome open. */
export function beginOrderAttempt() {
  const attempt = current() ?? { key: crypto.randomUUID(), expiresAt: Date.now() + TTL_MS, unresolved: false };
  save({ ...attempt, unresolved: true });
  return {
    key: attempt.key,
    /**
     * Only an explicit 4xx answer proves that this request placed no order: a lost
     * connection, a timeout or a server failure can follow a committed one.
     */
    failed(error: unknown) {
      const status = (error as { status?: number } | null)?.status ?? 0;
      const refused = status >= 400 && status < 500 && status !== 408;
      const covered = !attempt.unresolved || AFTER_KEY_LOOKUP.has(codeOf(error));
      save({ ...attempt, unresolved: !(refused && covered) });
    },
  };
}

/** Nobody knows yet whether an order was placed. */
export function hasUnresolvedOrder(): boolean {
  return current()?.unresolved === true;
}

/** After a confirmed order, after signing out, or when the customer asks for one more order. */
export function clearOrderAttempt(): void {
  memory = null;
  removeStored('localStorage', STORAGE_KEY);
  removeStored('sessionStorage', STORAGE_KEY);
}

/** What a failed attempt means for the customer. `refused`: there is certainly no order. */
export function orderFailureKind(error: unknown): 'price-changed' | 'already-placed' | 'refused' | 'unknown' {
  const code = codeOf(error);
  if (code === 'ORDER_PRICE_CHANGED') return 'price-changed';
  if (code === 'IDEMPOTENCY_CONFLICT') return 'already-placed';
  return hasUnresolvedOrder() ? 'unknown' : 'refused';
}
