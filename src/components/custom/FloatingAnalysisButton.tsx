'use client'

import { PlayIcon } from 'lucide-react'
import { usePathname, useRouter } from 'next/navigation'
import { usePersonaStore } from '@/ui/stores/personaStore'

/**
 * Floating "Run Analysis" CTA. Mounted in the root layout, but it belongs to
 * the dashboard: on public routes it floated over body copy and advertised a
 * control the visitor has no data for, so it renders only under `/dashboard`.
 * It also renders only once a persona batch exists: with nothing to run it was
 * an inert button that floated over the setup form and covered its fields.
 * It clears the mobile bottom tab bar, which owns the bottom edge below `lg`.
 * Navigating with `?new=1` tells /dashboard/analyses to open its
 * "Run New Analysis" form, so the click has a visible effect from any
 * dashboard route.
 *
 * It is not rendered on /dashboard/analyses: that page already owns "Run New
 * Analysis" at the top, and a second control with the same label floated over
 * the form's own fields and its submit button on both viewports.
 */
export function FloatingAnalysisButton() {
  const router = useRouter()
  const pathname = usePathname()
  const hasBatches = usePersonaStore((s) => s.batches.length > 0)

  if (!(pathname?.startsWith('/dashboard') ?? false)) return null
  if (pathname === '/dashboard/analyses') return null
  if (!hasBatches) return null

  return (
    <button
      onClick={() => router.push('/dashboard/analyses?new=1')}
      className="fixed bottom-24 right-6 z-40 inline-flex h-10 items-center gap-2 rounded-md border border-border/60 bg-card px-5 text-sm font-medium text-foreground transition-colors hover:bg-muted/30 cursor-pointer lg:bottom-6"
    >
      <PlayIcon className="size-4" />
      Run Analysis
    </button>
  )
}
