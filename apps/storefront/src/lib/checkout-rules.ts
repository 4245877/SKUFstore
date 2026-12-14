import type { CheckoutFormValues } from './demo-store.ts';

/** What people put between the digits, and the invisible marks of a number copied from contacts. */
const SEPARATORS = /[\s\p{Cf}\p{Pd}()./]/gu;

/**
 * The rule of the API, which stores the number in this form: apps/api/src/lib/phone.ts in
 * SKUFnya. Change them together; the tests of both repositories use the same examples.
 */
export function normalizePhone(value: string): string | null {
  const number = value
    .replace(SEPARATORS, '')
    .replace(/^00/, '+')
    .replace(/^\+?(?:380?|8)?(?=0\d{9}$)/, '+38');

  if (/^\+?380/.test(number)) return /^\+380[1-9]\d{8}$/.test(number) ? number : null;

  return /^\+?[1-9]\d{9,14}$/.test(number) && !/^\+?(\d)\1+$/.test(number) ? number : null;
}

const CONTACT_RULES = {
  fullName: (value) => value.length >= 2 && /\p{L}/u.test(value),
  email: (value) => /^\S+@\S+\.\S+$/.test(value),
  phone: (value) => normalizePhone(value) !== null,
  city: (value) => value.length >= 2,
  address: (value) => value.length >= 3,
} satisfies Partial<Record<keyof CheckoutFormValues, (value: string) => boolean>>;

export type ContactField = keyof typeof CONTACT_RULES;

const CONTACT_FIELDS = Object.keys(CONTACT_RULES) as ContactField[];

/** The first field, in the order of the form, that the API would refuse. */
export function invalidContactField(form: CheckoutFormValues): ContactField | null {
  return CONTACT_FIELDS.find((field) => !CONTACT_RULES[field](form[field].replace(/\s+/g, ' ').trim())) ?? null;
}

/** The first field that the API did refuse: its rules can be newer or, for an email, stricter. */
export function refusedContactField(error: unknown): ContactField | null {
  const details = (error as { payload?: { details?: { fieldErrors?: Record<string, unknown> } | null } | null } | null)?.payload?.details;
  return CONTACT_FIELDS.find((field) => details?.fieldErrors?.[field]) ?? null;
}
