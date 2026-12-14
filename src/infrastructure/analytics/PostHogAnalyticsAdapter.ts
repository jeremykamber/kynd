import type { AnalyticsPort, FunnelEvent } from '@/domain/ports/AnalyticsPort'
import { distinctId } from '@/lib/analyticsIdentity'

/**
 * The PostHog adapter: POST one funnel event to PostHog's ingestion endpoint.
 *
 * PostHog rather than `posthog-js` on purpose. The product needs four named
 * events and nothing else: no autocapture, no session replay, no person
 * profiles. The SDK would add a CDN-loaded bundle and a version to keep
 * current in exchange for features nothing here calls. The wire format below
 * is the shape PostHog's `/i/v0/e/` endpoint ingests — see
 * https://posthog.com/docs/api/capture.
 *
 * `NEXT_PUBLIC_POSTHOG_KEY` is the project API key, a public token by design:
 * it identifies a project, it authorises nothing, so it belongs in the
 * browser bundle. A personal key (`phx_...`) never does, and this adapter
 * never reads one.
 *
 * `distinct_id` is one stable random id per browser, kept in `localStorage`
 * so a visitor's events join across a navigation. Without it every event
 * would be its own anonymous person, and the funnel — do they click, start,
 * finish — could not be counted at all. No person profiles are created and no
 * run id is put here, because an id that changes per run would split one
 * visitor into many, and this is counting, not user tracking.
 *
 * Delivery copies `HttpAnalyticsAdapter` for a reason worth keeping: the
 * landing CTA click is followed immediately by a navigation, which cancels an
 * ordinary request. `sendBeacon` survives that; `fetch` with `keepalive` is
 * the fallback. Both are best effort and both swallow failure, including a
 * `localStorage` that throws, because analytics must never surface to a user
 * or fail a run.
 *
 * One trap for later: if a Content-Security-Policy is ever added, its
 * `connect-src` must include the ingestion host, or every event vanishes
 * silently and the integration looks complete. There is no CSP today.
 */
const DEFAULT_HOST = 'https://us.i.posthog.com'

/**
 * One id per browser, stable across events and page loads — the same id the
 * PostHog adapter sends, so a collector sees one identity either way.
 */

/** PostHog's capture payload. Exported so tests can assert the contract. */
export function toPostHogBody(event: FunnelEvent, apiKey: string, id: string) {
  const { name, ...properties } = event
  return {
    api_key: apiKey,
    event: name,
    distinct_id: id,
    properties: { ...properties, $lib: 'kynd' },
    timestamp: new Date().toISOString(),
  }
}

/** The ingestion endpoint for a configured (or default) host. */
export function captureEndpoint(host: string | undefined): string {
  const base = (host?.trim() || DEFAULT_HOST).replace(/\/+$/, '')
  return `${base}/i/v0/e/`
}

export function createPostHogAnalyticsProvider(): AnalyticsPort | null {
  const apiKey = process.env.NEXT_PUBLIC_POSTHOG_KEY?.trim()
  if (!apiKey) return null

  const endpoint = captureEndpoint(process.env.NEXT_PUBLIC_POSTHOG_HOST)

  return {
    track(event: FunnelEvent) {
      try {
        const body = JSON.stringify(toPostHogBody(event, apiKey, distinctId()))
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
        // A blocked browser, a full quota, a failing collector: none of it is
        // the caller's problem.
      }
    },
  }
}
