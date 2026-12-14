import { describe, it, expect } from 'vitest'
import type { ArtifactAnalysis } from '@/domain/entities/ArtifactAnalysis'
import type { PersonaResponse } from '@/domain/entities/PersonaResponse'
import {
  SHARE_PAYLOAD_VERSION,
  decodeShare,
  encodeShare,
  isRenderable,
  sharePath,
  toSharePayload,
} from '@/lib/shareReport'

// The contracts that break a shared link silently: a round trip that loses a
// field, an input that bloats the URL past what chat clients accept, and a
// corrupt or foreign link that renders as a crash instead of a message.

function response(overrides: Partial<PersonaResponse> = {}): PersonaResponse {
  return {
    id: 'r1',
    rawAnalysis: 'They scan the headline first.',
    overview: 'Cautious but curious.',
    customerJourney: [],
    researchQuestionAnswer: 'Would they continue?',
    majorFindings: [],
    pointsOfFriction: [],
    unansweredQuestions: [],
    ...overrides,
  } as PersonaResponse
}

function analysis(overrides: Partial<ArtifactAnalysis> = {}): ArtifactAnalysis {
  return {
    id: 'a1',
    name: 'dreamwriter.ai',
    url: 'https://dreamwriter.ai',
    status: 'COMPLETED',
    personaCount: 1,
    createdAt: '2026-12-13T00:00:00.000Z',
    responses: [response()],
    ...overrides,
  } as ArtifactAnalysis
}

describe('toSharePayload', () => {
  it('drops the artifact screenshot and the extracted text', () => {
    const payload = toSharePayload(
      analysis({ screenshot: 'data:image/png;base64,AAAA', text: 'extracted copy' })
    )
    expect(payload.analysis).not.toHaveProperty('screenshot')
    expect(payload.analysis).not.toHaveProperty('text')
  })

  it("drops each response's copy of the screenshot, which is stored per persona", () => {
    const payload = toSharePayload(
      analysis({ responses: [response({ screenshotBase64: 'data:image/png;base64,BBBB' })] })
    )
    expect(payload.analysis.responses?.[0]).not.toHaveProperty('screenshotBase64')
  })

  it('keeps what the report actually reads', () => {
    const payload = toSharePayload(analysis())
    const kept = payload.analysis.responses?.[0]
    expect(kept?.rawAnalysis).toBe('They scan the headline first.')
    expect(kept?.overview).toBe('Cautious but curious.')
    expect(payload.analysis.name).toBe('dreamwriter.ai')
  })
})

describe('encodeShare and decodeShare', () => {
  it('round trips a report without losing a field', async () => {
    const original = analysis()
    const decoded = await decodeShare(await encodeShare(original))
    expect(decoded?.analysis.name).toBe('dreamwriter.ai')
    expect(decoded?.analysis.responses?.[0].rawAnalysis).toBe(original.responses?.[0].rawAnalysis)
  })

  it('produces a URL-safe fragment with no padding or plus signs', async () => {
    const fragment = await encodeShare(analysis())
    expect(fragment).toMatch(/^[A-Za-z0-9_-]+$/)
  })

  it('fits a report in a link, well inside what chat clients accept', async () => {
    // A realistic three-persona report with a long think-aloud transcript each.
    const big = analysis({
      personaCount: 3,
      responses: [0, 1, 2].map((i) =>
        response({ id: `r${i}`, rawAnalysis: 'x'.repeat(4000), overview: 'y'.repeat(300) })
      ),
      screenshot: 'data:image/png;base64,' + 'A'.repeat(200_000),
    })
    const fragment = await encodeShare(big)
    expect(fragment.length).toBeLessThan(60_000)
  })

  it('returns null for a bare /share with no fragment', async () => {
    expect(await decodeShare('')).toBeNull()
  })

  it('returns null rather than throwing for a corrupt or truncated fragment', async () => {
    const fragment = await encodeShare(analysis())
    expect(await decodeShare(fragment.slice(0, Math.floor(fragment.length / 2)))).toBeNull()
    expect(await decodeShare('not-a-payload')).toBeNull()
  })

  it('returns null for a payload from an incompatible version', async () => {
    const fragment = await encodeShare(analysis())
    const decoded = await decodeShare(fragment)
    expect(decoded?.v).toBe(SHARE_PAYLOAD_VERSION)
    // A v2 payload must be refused by this build, not rendered as garbage.
    const foreign = btoa(JSON.stringify({ v: 99, analysis: {} }))
    expect(await decodeShare(foreign.replace(/\+/g, '-').replace(/\//g, '_'))).toBeNull()
  })
})

describe('sharePath', () => {
  it('puts the payload in the fragment, never the query string', async () => {
    const path = await sharePath(analysis())
    expect(path.startsWith('/share#')).toBe(true)
    expect(path).not.toContain('?')
  })
})

describe('isRenderable', () => {
  it('accepts a payload with responses', () => {
    expect(isRenderable(toSharePayload(analysis()))).toBe(true)
  })

  it('rejects a payload with neither responses nor synthesis', () => {
    expect(isRenderable(toSharePayload(analysis({ responses: [] })))).toBe(false)
  })

  it('rejects null', () => {
    expect(isRenderable(null)).toBe(false)
  })
})
