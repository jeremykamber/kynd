'use client'

import Link from 'next/link'
import type { ComponentProps } from 'react'
import type { LandingCta } from '@/domain/ports/AnalyticsPort'
import { track } from '@/lib/funnel'

/**
 * A landing-page link into the product that records which call to action was
 * used. The marketing page is a server component, so the click handler lives
 * here in a client leaf rather than turning the page into a client component.
 *
 * It renders Next's `Link` unchanged: the event is a side note on the
 * navigation, never a condition of it.
 */
export function LandingCtaLink({
  cta,
  children,
  ...props
}: ComponentProps<typeof Link> & { cta: LandingCta }) {
  return (
    <Link {...props} onClick={() => track({ name: 'landing_cta_clicked', cta })}>
      {children}
    </Link>
  )
}
