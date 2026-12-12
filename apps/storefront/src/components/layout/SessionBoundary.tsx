'use client';

import { Fragment, type ReactNode } from 'react';
import { useAccountSession } from '../../lib/use-account-session';

/**
 * Pages keep what they have loaded, or what was typed into them, in their own
 * state. When an account leaves this browser, in this tab or in another one, a
 * new key drops all of it at once.
 */
export default function SessionBoundary({ children }: { children: ReactNode }) {
  const { generation } = useAccountSession();
  return <Fragment key={generation}>{children}</Fragment>;
}
