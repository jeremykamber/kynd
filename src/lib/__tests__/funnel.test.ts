import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { FunnelEvent } from '@/domain/ports/AnalyticsPort'
import { setAnalyticsProvider, track } from '@/lib/funnel'

// The seam's one job is to be safe, so the tests drive it directly: an
// unconfigured provider, a provider that throws, and the end-to-end funnel
// contracts at the call sites that actually emit.

const generateBatchTitleAction = vi.fn(
  async (_personas: unknown, _context: unknown) => ({ title: null as string | null }),
)

vi.mock('@/actions/generateBatchTitleAction', () => ({
  generateBatchTitleAction: (personas: unknown, context: unknown) =>
    generateBatchTitleAction(personas, context),
}))

const { usePersonaStore } = await import('@/ui/stores/personaStore')
const { useAnalysisStore } = await import('@/ui/stores/analysisStore')
const { persistPersonaBatchForRun, recordFailedPersonaBatch } = await import(
  '@/lib/personaRunOutcome'
)

const persona = (id: string) => ({ id, name: id }) as never

function collect(): FunnelEvent[] {
  const events: FunnelEvent[] = []
  setAnalyticsProvider({ track: (event) => void events.push(event) })
  return events
}

beforeEach(() => {
  generateBatchTitleAction.mockResolvedValue({ title: null })
  usePersonaStore.setState({
    batches: [],
    activeBatchId: null,
    activeGenerationRunIds: [],
    activeGenerationSources: {},
  })
  useAnalysisStore.setState({ analyses: [], dismissedAnalysisIds: [] })
  localStorage.clear()
})

afterEach(() => {
  setAnalyticsProvider(null)
  usePersonaStore.setState({ batches: [] })
  useAnalysisStore.setState({ analyses: [] })
})

describe('track without a provider', () => {
  it('drops the event and returns normally', () => {
    // NEXT_PUBLIC_FUNNEL_ENDPOINT is unset in this repo, which is the state
    // the product ships in: the call must be invisible to the caller.
    setAnalyticsProvider(null)
    expect(() => track({ name: 'run_started', source: 'description' })).not.toThrow()
  })

  it('does not let a broken provider break the caller', () => {
    setAnalyticsProvider({
      track: () => {
        throw new Error('collector exploded')
      },
    })
    expect(() => track({ name: 'run_failed', source: 'analysis', reason: 'x' })).not.toThrow()
  })
})

describe('which provider the seam picks', () => {
  // The seam caches its provider for the process, so each case asks for a
  // fresh module rather than reaching into it: the selection rule is what
  // `NEXT_PUBLIC_*` says at first use, and nothing else.
  const realFetch = globalThis.fetch
  let sent: { url: string; body: string }[]

  beforeEach(() => {
    sent = []
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      sent.push({ url: String(url), body: String(init?.body ?? '') })
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    // jsdom has no beacon; force the fetch path so the request is observable.
    Object.defineProperty(navigator, 'sendBeacon', { value: undefined, configurable: true })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.stubGlobal('fetch', realFetch)
    vi.resetModules()
  })

  async function freshTrack(event: FunnelEvent) {
    vi.resetModules()
    const seam = await import('@/lib/funnel')
    seam.track(event)
  }

  it('uses PostHog when its project token is set', async () => {
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_test')
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_HOST', '')
    vi.stubEnv('NEXT_PUBLIC_FUNNEL_ENDPOINT', '')

    await freshTrack({ name: 'run_started', source: 'description' })

    expect(sent.map((r) => r.url)).toEqual(['https://us.i.posthog.com/i/v0/e/'])
  })

  it('prefers PostHog over the generic collector when both are set', async () => {
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_test')
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_HOST', 'https://eu.i.posthog.com')
    vi.stubEnv('NEXT_PUBLIC_FUNNEL_ENDPOINT', 'https://collector.test/e')

    await freshTrack({ name: 'run_started', source: 'description' })

    expect(sent.map((r) => r.url)).toEqual(['https://eu.i.posthog.com/i/v0/e/'])
  })

  it('falls back to the generic collector when only that is set', async () => {
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', '')
    vi.stubEnv('NEXT_PUBLIC_FUNNEL_ENDPOINT', 'https://collector.test/e')

    await freshTrack({ name: 'run_started', source: 'description' })

    expect(sent.map((r) => r.url)).toEqual(['https://collector.test/e'])
    expect(JSON.parse(sent[0].body)).toMatchObject({ name: 'run_started', source: 'description' })
  })

  it('sends nothing when neither is set', async () => {
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', '')
    vi.stubEnv('NEXT_PUBLIC_FUNNEL_ENDPOINT', '')

    await freshTrack({ name: 'run_started', source: 'description' })

    expect(sent).toEqual([])
  })
})

describe('the PostHog adapter wire format', () => {
  const realFetch = globalThis.fetch
  let bodies: string[]

  beforeEach(() => {
    bodies = []
    localStorage.clear()
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_test')
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_HOST', '')
    vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ''))
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    Object.defineProperty(navigator, 'sendBeacon', { value: undefined, configurable: true })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.stubGlobal('fetch', realFetch)
    vi.resetModules()
  })

  it('builds the payload PostHog ingests, field for field', async () => {
    vi.resetModules()
    const { createPostHogAnalyticsProvider } = await import(
      '@/infrastructure/analytics/PostHogAnalyticsAdapter'
    )
    createPostHogAnalyticsProvider()?.track({
      name: 'landing_cta_clicked',
      cta: 'hero',
    })

    expect(bodies).toHaveLength(1)
    const payload = JSON.parse(bodies[0])
    expect(Object.keys(payload).sort()).toEqual([
      'api_key',
      'distinct_id',
      'event',
      'properties',
      'timestamp',
    ])
    expect(payload.api_key).toBe('phc_test')
    expect(payload.event).toBe('landing_cta_clicked')
    expect(payload.properties).toEqual({ cta: 'hero', $lib: 'kynd' })
    // The whole event, minus its name, becomes properties — nothing invented,
    // nothing dropped.
    expect(typeof payload.distinct_id).toBe('string')
    expect(payload.distinct_id.length).toBeGreaterThan(0)
    expect(new Date(payload.timestamp).toISOString()).toBe(payload.timestamp)
  })

  it('keeps one distinct_id per browser across events and payloads', async () => {
    vi.resetModules()
    const { createPostHogAnalyticsProvider } = await import(
      '@/infrastructure/analytics/PostHogAnalyticsAdapter'
    )
    const provider = createPostHogAnalyticsProvider()
    provider?.track({ name: 'run_started', source: 'analysis', runId: 'a-1' })
    provider?.track({ name: 'run_completed', source: 'analysis', runId: 'a-1', personaCount: 1 })

    const [first, second] = bodies.map((body) => JSON.parse(body))
    expect(first.distinct_id).toBe(second.distinct_id)
    expect(localStorage.getItem('kynd.analytics.distinct_id')).toBe(first.distinct_id)
    expect(second.properties).toEqual({
      source: 'analysis',
      runId: 'a-1',
      personaCount: 1,
      $lib: 'kynd',
    })
  })

  it('queues the landing click through the beacon, which survives navigation', async () => {
    const beacons: { url: string; blob: Blob }[] = []
    Object.defineProperty(navigator, 'sendBeacon', {
      value: (url: string, blob: Blob) => {
        beacons.push({ url, blob })
        return true
      },
      configurable: true,
    })

    vi.resetModules()
    const { createPostHogAnalyticsProvider } = await import(
      '@/infrastructure/analytics/PostHogAnalyticsAdapter'
    )
    createPostHogAnalyticsProvider()?.track({ name: 'landing_cta_clicked', cta: 'footer' })

    expect(beacons.map((b) => b.url)).toEqual(['https://us.i.posthog.com/i/v0/e/'])
    const body = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsText(beacons[0].blob)
    })
    expect(JSON.parse(body)).toMatchObject({
      api_key: 'phc_test',
      event: 'landing_cta_clicked',
      properties: { cta: 'footer' },
    })
    expect(bodies).toEqual([])
  })
})

describe('the PostHog adapter never throws', () => {
  const realFetch = globalThis.fetch

  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_test')
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_HOST', '')
    Object.defineProperty(navigator, 'sendBeacon', { value: undefined, configurable: true })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.stubGlobal('fetch', realFetch)
    vi.resetModules()
  })

  it('swallows a rejected request', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('network down')))
    vi.resetModules()
    const { createPostHogAnalyticsProvider } = await import(
      '@/infrastructure/analytics/PostHogAnalyticsAdapter'
    )
    const provider = createPostHogAnalyticsProvider()
    expect(() => provider?.track({ name: 'run_failed', source: 'analysis', reason: 'x' })).not.toThrow()
    // The rejection is handled inside the adapter, so it cannot surface as an
    // unhandled rejection and cannot fail the caller's step.
    await Promise.resolve()
  })

  it('swallows fetch and localStorage throwing outright', async () => {
    vi.stubGlobal('fetch', () => {
      throw new Error('blocked by the browser')
    })
    const setItem = localStorage.setItem
    localStorage.setItem = () => {
      throw new Error('quota exceeded')
    }
    try {
      vi.resetModules()
      const { createPostHogAnalyticsProvider } = await import(
        '@/infrastructure/analytics/PostHogAnalyticsAdapter'
      )
      const provider = createPostHogAnalyticsProvider()
      expect(() =>
        provider?.track({ name: 'run_completed', source: 'description', runId: 'pt-1', personaCount: 2 }),
      ).not.toThrow()
    } finally {
      localStorage.setItem = setItem
    }
  })

  it('is not constructed at all when the project token is missing', async () => {
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', '')
    vi.resetModules()
    const { createPostHogAnalyticsProvider } = await import(
      '@/infrastructure/analytics/PostHogAnalyticsAdapter'
    )
    expect(createPostHogAnalyticsProvider()).toBeNull()
  })
})

describe('a persona run reports its own outcome once', () => {
  it('emits run_completed once for a run two observers both see', async () => {
    const events = collect()
    const outcome = {
      runId: 'pi-1',
      personas: [persona('p1'), persona('p2')],
      source: 'interviews' as const,
      fallbackLabel: 'fallback',
    }

    await Promise.all([persistPersonaBatchForRun(outcome), persistPersonaBatchForRun(outcome)])

    expect(events).toEqual([
      { name: 'run_completed', source: 'interviews', runId: 'pi-1', personaCount: 2 },
    ])
  })

  it('emits run_failed once, and never run_completed, for a failed run', async () => {
    const events = collect()

    recordFailedPersonaBatch('pt-2', 'the pipeline died')
    recordFailedPersonaBatch('pt-2', 'the pipeline died')

    expect(events).toEqual([
      { name: 'run_failed', source: 'description', runId: 'pt-2', reason: 'the pipeline died' },
    ])
  })

  it('does not report a run that already produced output as failed', async () => {
    const events = collect()
    await persistPersonaBatchForRun({
      runId: 'pi-3',
      personas: [persona('p1')],
      source: 'interviews',
      fallbackLabel: 'fallback',
    })

    recordFailedPersonaBatch('pi-3', 'too late')

    expect(events.map((e) => e.name)).toEqual(['run_completed'])
  })
})

describe('an artifact analysis reports its terminal status once', () => {
  it('emits run_completed on the first terminal transition only', () => {
    const events = collect()
    useAnalysisStore.getState().addAnalysis({
      id: 'analysis-1',
      name: 'Landing page',
      url: '',
      inputKind: 'text',
      status: 'IN_PROGRESS',
      personaCount: 1,
      personaNames: ['p1'],
      createdAt: new Date().toISOString(),
      currentStep: 'STARTING',
      completedResponses: 0,
      totalResponses: 1,
    })

    useAnalysisStore.getState().markComplete('analysis-1', [])
    // A poll that resolves again, or a re-render, must not double-count.
    useAnalysisStore.getState().markComplete('analysis-1', [])

    expect(events).toEqual([
      { name: 'run_completed', source: 'analysis', runId: 'analysis-1', personaCount: 0 },
    ])
  })

  it('emits run_failed, not run_completed, when the run errors', () => {
    const events = collect()
    useAnalysisStore.getState().addAnalysis({
      id: 'analysis-2',
      name: 'Landing page',
      url: '',
      inputKind: 'text',
      status: 'IN_PROGRESS',
      personaCount: 1,
      personaNames: ['p1'],
      createdAt: new Date().toISOString(),
      currentStep: 'STARTING',
      completedResponses: 0,
      totalResponses: 1,
    })

    useAnalysisStore.getState().markError('analysis-2', 'the model refused')

    expect(events).toEqual([
      { name: 'run_failed', source: 'analysis', runId: 'analysis-2', reason: 'the model refused' },
    ])
  })

  it('says nothing when a run is cancelled rather than finished or failed', () => {
    const events = collect()
    useAnalysisStore.getState().addAnalysis({
      id: 'analysis-3',
      name: 'Landing page',
      url: '',
      inputKind: 'text',
      status: 'IN_PROGRESS',
      personaCount: 1,
      personaNames: ['p1'],
      createdAt: new Date().toISOString(),
      currentStep: 'STARTING',
      completedResponses: 0,
      totalResponses: 1,
    })

    useAnalysisStore.getState().markCancelled('analysis-3')

    expect(events).toEqual([])
  })
})

describe('cross-tab terminal claim', () => {
  it('suppresses a second terminal event for the same runId', () => {
    const events = collect()

    track({ name: 'run_completed', source: 'description', runId: 'run-shared', personaCount: 2 })
    track({ name: 'run_completed', source: 'description', runId: 'run-shared', personaCount: 2 })

    expect(events).toEqual([
      { name: 'run_completed', source: 'description', runId: 'run-shared', personaCount: 2 },
    ])
  })

  it('suppresses a run_failed that another tab already reported for the same runId', () => {
    const events = collect()

    track({ name: 'run_failed', source: 'analysis', runId: 'run-fail-shared', reason: 'boom' })
    track({ name: 'run_failed', source: 'analysis', runId: 'run-fail-shared', reason: 'boom' })

    expect(events).toHaveLength(1)
  })

  it('still emits a terminal event for a different runId', () => {
    const events = collect()

    track({ name: 'run_completed', source: 'interviews', runId: 'run-a', personaCount: 1 })
    track({ name: 'run_completed', source: 'interviews', runId: 'run-b', personaCount: 1 })

    expect(events).toEqual([
      { name: 'run_completed', source: 'interviews', runId: 'run-a', personaCount: 1 },
      { name: 'run_completed', source: 'interviews', runId: 'run-b', personaCount: 1 },
    ])
  })

  it('still emits when localStorage throws (blocked storage falls back to emitting)', () => {
    const events = collect()
    const originalGetItem = localStorage.getItem
    const originalSetItem = localStorage.setItem
    localStorage.getItem = () => {
      throw new Error('storage blocked')
    }
    localStorage.setItem = () => {
      throw new Error('storage blocked')
    }

    try {
      track({ name: 'run_completed', source: 'survey', runId: 'run-blocked', personaCount: 1 })
    } finally {
      localStorage.getItem = originalGetItem
      localStorage.setItem = originalSetItem
    }

    expect(events).toEqual([
      { name: 'run_completed', source: 'survey', runId: 'run-blocked', personaCount: 1 },
    ])
  })
})
