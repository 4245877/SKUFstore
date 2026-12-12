import { localizeHref } from '../i18n/paths.ts';

/**
 * The sign-in form that leads back to the page in the address bar. `pathname` comes
 * from usePathname(), without the language: the form adds its own. The query and
 * the fragment are copied as they are written and encoded once, as one value.
 */
export function signInHref(pathname: string): string {
  const { search, hash } = window.location;
  // Browsers keep a backslash there, but no link of the shop may contain one.
  const address = `${pathname}${search}${hash}`.replace(/\\/g, '%5C');
  return `/login?returnTo=${encodeURIComponent(address)}`;
}

/** Only pages of the shop itself. Anything else, however it is written, becomes the profile. */
export function sanitizeReturnTo(value: string | null | undefined): string {
  try {
    // External addresses and files come back without the language, malformed paths are refused.
    if (value && localizeHref('en', value).startsWith('/en/')) return value;
  } catch { /* not a page of the shop */ }
  return '/profile';
}
