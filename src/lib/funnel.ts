import type { AnalyticsPort, FunnelEvent } from '@/domain/ports/AnalyticsPort'
import { createAnalyticsProvider } from '@/infrastructure/analytics/HttpAnalyticsAdapter'
import { createPostHogAnalyticsProvider } from '@/infrastructure/analytics/PostHogAnalyticsAdapter'

/**
 * The funnel seam: the only thing in the product that speaks to an analytics
 * provider, and the only place that knows whether one is configured at all.
 *
 * Call sites hand over a typed `FunnelEvent` (`@/domain/ports/AnalyticsPort`);
 * nothing else here is their concern. `track` never throws and never blocks:
 * a missing provider, a blocked request or a broken adapter is a silent no-op,
 * because losing an event must never lose a run.
 *
 * The provider is resolved once, lazily, in this order:
 *
 *   1. PostHog, when `NEXT_PUBLIC_POSTHOG_KEY` is set. The chosen vendor as of
 *      2026-12-13. Speaks PostHog's capture format.
 *   2. The provider-agnostic HTTP adapter, when `NEXT_PUBLIC_FUNNEL_ENDPOINT`
 *      is set. A plain `{ ...event, sentAt }` POST for a collector or proxy.
 *   3. Nothing otherwise, which is the state the repo ships in: every event is
 *      dropped after a null check, so they can ship wired up and cost nothing
 *      until someone configures a destination.
 *
 * `setAnalyticsProvider` exists for tests: pass an `AnalyticsPort`, or `null`
 * to go quiet again.
 */

let provider: AnalyticsPort | null | undefined

function resolveProvider(): AnalyticsPort | null {
  if (provider === undefined) provider = createPostHogAnalyticsProvider() ?? createAnalyticsProvider()
  return provider
}

/** Replaces the provider (tests). `null` disables tracking. */
export function setAnalyticsProvider(next: AnalyticsPort | null): void {
  provider = next
}

/**
 * Cross-tab guard for terminal events: one run settles once across all tabs.
 *
 * A run can reach its terminal state in two open tabs at the same time (both
 * poll the same runId). The first tab to claim the run's localStorage key
 * emits; the second sees the claim and stays silent. A blocked or throwing
 * localStorage falls back to emitting, which is the behavior before the guard.
 */
function claimTerminalRun(event: FunnelEvent): boolean {
  if (event.name !== 'run_completed' && event.name !== 'run_failed') return true
  if (!event.runId) return true
  try {
    const key = `kynd.analytics.terminal.${event.runId}`
    if (localStorage.getItem(key)) return false
    localStorage.setItem(key, new Date().toISOString())
    return true
  } catch {
    return true
  }
}

/** Records one funnel event. A no-op when no provider is configured. */
export function track(event: FunnelEvent): void {
  try {
    if (!claimTerminalRun(event)) return
    resolveProvider()?.track(event)
  } catch {
    // A provider that throws is a bug in the provider; the caller keeps going.
  }
}
