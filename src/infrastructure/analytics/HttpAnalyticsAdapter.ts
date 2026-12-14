import type { AnalyticsPort, FunnelEvent } from '@/domain/ports/AnalyticsPort'
import { distinctId } from '@/lib/analyticsIdentity'

/**
 * The one analytics provider adapter Kynd ships: POST the event as JSON to an
 * endpoint that `NEXT_PUBLIC_FUNNEL_ENDPOINT` names.
 *
 * Deliberately provider-agnostic. No vendor is chosen yet (see
 * `.env.example`, `NEXT_PUBLIC_FUNNEL_ENDPOINT`), and the repo holds no key,
 * so this adapter speaks the smallest possible wire format — `{ event, ...,
 * sentAt }` — that any collector, proxy or vendor ingest endpoint accepts.
 * Choosing a vendor later means pointing that variable at its endpoint, or
 * replacing this file with an adapter for the vendor's own SDK; nothing
 * outside this file knows how events leave the browser.
 *
 * Delivery uses `navigator.sendBeacon` when it exists, because the landing
 * CTA click is followed immediately by a navigation that would cancel a
 * normal request. `fetch(..., { keepalive: true })` is the fallback for the
 * run events, which are not racing a navigation.
 *
 * `distinct_id` is the same browser-scoped id the PostHog adapter sends
 * (`@/lib/analyticsIdentity`), so a collector sees one visitor across events
 * rather than one person per event. Without it the generic path could not
 * answer the one question a funnel asks — did the same visitor finish?
 *
 * Failures are swallowed on purpose: analytics must never surface to a user
 * or fail a run.
 */
export function createAnalyticsProvider(): AnalyticsPort | null {
  const endpoint = process.env.NEXT_PUBLIC_FUNNEL_ENDPOINT?.trim()
  if (!endpoint) return null

  return {
    track(event: FunnelEvent) {
      const body = JSON.stringify({
        ...event,
        distinct_id: distinctId(),
        sentAt: new Date().toISOString(),
      })
      try {
        if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
          const queued = navigator.sendBeacon(endpoint, new Blob([body], { type: 'application/json' }))
          if (queued) return
        }
        void fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          keepalive: true,
        }).catch(() => {})
      } catch {
        // A blocked or failing collector is not the caller's problem.
      }
    },
  }
}
