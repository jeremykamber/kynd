/**
 * The funnel's vocabulary, and the port a provider must satisfy to receive it.
 *
 * Four events describe the whole funnel Kynd cares about: someone clicked the
 * landing page's call to action, someone started a run, and how that run
 * ended. Anything that needs a funnel answer ("do visitors reach the product?",
 * "do they finish?") is a count of these, so they are declared once here
 * rather than spelled as strings at each call site.
 *
 * `source` says which pipeline ran: `description` and `interviews` are persona
 * generation, `analysis` is an artifact analysis. `runId` is present whenever
 * the caller has one; it is what makes an event attributable to a single run,
 * and it is what lets a later join against server-side logs happen at all.
 *
 * Pure types, no imports: a port names shapes, it does not know a provider.
 */

/** Which pipeline a run belongs to. */
export type RunSource = 'description' | 'interviews' | 'survey' | 'analysis'

/** Which of the landing page's two calls to action was clicked. */
export type LandingCta = 'hero' | 'footer'

export type FunnelEvent =
  /** A visitor committed to entering the product from the landing page. */
  | { name: 'landing_cta_clicked'; cta: LandingCta }
  /**
   * A run was accepted and began executing. `runId` is absent only where the
   * id is minted by the server action, which the client has not seen yet —
   * the analysis flow mints its id locally, so it always has one.
   */
  | { name: 'run_started'; source: RunSource; runId?: string; personaCount?: number }
  /** A run reached its natural end and produced output. */
  | { name: 'run_completed'; source: RunSource; runId?: string; personaCount: number }
  /** A run ended in an error rather than output. */
  | { name: 'run_failed'; source: RunSource; runId?: string; reason: string }

export type FunnelEventName = FunnelEvent['name']

/**
 * What a provider adapter implements. `track` is called on the caller's
 * thread, so an adapter must not throw: the seam catches, but a provider that
 * throws is a bug worth not relying on the seam to hide.
 */
export interface AnalyticsPort {
  track(event: FunnelEvent): void
}
