import { describe, it, expect, vi, beforeEach } from 'vitest'
import { AnalyzeArtifactUseCase } from '../AnalyzeArtifactUseCase'
import type { AnalysisProgress } from '../AnalyzeArtifactUseCase'
import type { ArtifactIntakePort } from '@/domain/ports/ArtifactIntakePort'
// The failing-browser case wires the real adapter: it asserts the intake error
// surfaces as a user-facing message, which a stub cannot prove.
import { ArtifactIntakeAdapter } from '@/infrastructure/adapters/ArtifactIntakeAdapter'
import type { LlmServicePort } from '@/domain/ports/LlmServicePort'
import type { BrowserServicePort } from '@/domain/ports/BrowserServicePort'
import type { Persona } from '@/domain/entities/Persona'
import type { ArtifactProfile } from '@/domain/entities/ArtifactProfile'
import { silentLogger } from './silentLogger'

const baseProfile: ArtifactProfile = {
  contentKind: 'landing_page',
  facts: [],
  openQuestions: [],
  stageAnchorKind: 'none',
  confidence: 'high',
  degraded: [],
}

function makePersona(name: string, overrides: Partial<Persona> = {}): Persona {
  return {
    id: `p-${name}`,
    name,
    age: 30,
    occupation: 'designer',
    educationLevel: 'BA',
    interests: [],
    goals: ['evaluate tools'],
    conscientiousness: 50,
    neuroticism: 50,
    openness: 50,
    extraversion: 50,
    agreeableness: 50,
    values: [],
    fears: [],
    communicationStyle: 'direct',
    decisionStyle: 'gut-driven',
    ...overrides,
  }
}

function makeLlm(): LlmServicePort {
  return {
    generateSimulationTitle: vi.fn().mockResolvedValue('Test title'),
    generateVisceralMonologue: vi.fn().mockResolvedValue({ text: 'visceral reaction text' }),
    extractArtifactProfile: vi.fn().mockResolvedValue(baseProfile),
    extractPersonaClaims: vi.fn().mockResolvedValue([]),
    auditPersonaReasons: vi.fn().mockResolvedValue([]),
    extractPersonaResponse: vi.fn().mockResolvedValue({
      overview: 'ok',
      customerJourney: [
        { stage: 'interpretation', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
        { stage: 'understanding', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
        { stage: 'belief', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
        { stage: 'motivation', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
        { stage: 'action', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
      ],
      researchQuestionAnswer: 'answer',
      majorFindings: [],
      pointsOfFriction: [],
      unansweredQuestions: [],
    }),
  } as unknown as LlmServicePort
}

const intake = {
  screenshotBase64: 'img64',
  url: 'https://example.com',
  summary: 'A B2B pricing page.',
  pageHtml: '<html></html>',
}

function makeUseCase(llm: LlmServicePort) {
  return new AnalyzeArtifactUseCase({ intake: vi.fn().mockResolvedValue(intake) } as unknown as ArtifactIntakePort, llm, silentLogger)
}

describe('AnalyzeArtifactUseCase Observer-Actor pipeline', () => {
  let llm: LlmServicePort

  beforeEach(() => {
    llm = makeLlm()
  })

  it('runs visceral monologue then extraction per persona and stores the monologue verbatim as rawAnalysis', async () => {
    const useCase = makeUseCase(llm)
    const { responses } = await useCase.execute(
      { type: 'url', url: 'https://example.com' },
      [makePersona('Ada'), makePersona('Ben')],
      'Increase conversions',
      'Why do founders hesitate?',
    )

    expect(responses).toHaveLength(2)
    expect(llm.generateVisceralMonologue).toHaveBeenCalledTimes(2)
    for (const persona of [makePersona('Ada'), makePersona('Ben')]) {
      expect(llm.generateVisceralMonologue).toHaveBeenCalledWith(
        expect.objectContaining({ name: persona.name }),
        intake,
        'Why do founders hesitate?',
        expect.objectContaining({ runId: 'unknown' }),
      )
    }
    expect(llm.extractPersonaResponse).toHaveBeenCalledTimes(2)
    // Extraction receives the EXACT monologue produced by stage 1, not a wrapped object.
    expect(llm.extractPersonaResponse).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Ada' }),
      'visceral reaction text',
      'Why do founders hesitate?',
      expect.objectContaining({ runId: 'unknown' }),
    )
    expect(responses[0].rawAnalysis).toBe('visceral reaction text')
    expect(responses[0].customerJourney).toHaveLength(5)
    expect(responses[0].overview).toBe('ok')
  })

  it('attaches code-id claims from the parallel claim pass', async () => {
    vi.mocked(llm.extractPersonaClaims).mockResolvedValue([
      {
        topic: 'price',
        observation: 'The price is unclear.',
        stance: 'opposes',
        quote: 'visceral reaction text',
      },
    ])
    const useCase = makeUseCase(llm)
    const { responses } = await useCase.execute(
      { type: 'url', url: 'https://example.com' },
      [makePersona('Ada')],
      'goal',
      'rq',
    )

    expect(llm.extractPersonaClaims).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Ada' }),
      'visceral reaction text',
      expect.objectContaining({ runId: 'unknown' }),
    )
    expect(responses[0].claims).toEqual([
      expect.objectContaining({ id: `${makePersona('Ada').id}:0`, personaId: makePersona('Ada').id }),
    ])
  })

  it('keeps the persona response when the claim pass fails', async () => {
    vi.mocked(llm.extractPersonaClaims).mockRejectedValue(new Error('claim model down'))
    const useCase = makeUseCase(llm)
    const { responses } = await useCase.execute(
      { type: 'url', url: 'https://example.com' },
      [makePersona('Ada')],
      'goal',
      'rq',
    )

    expect(responses).toHaveLength(1)
    expect(responses[0].overview).toBe('ok')
    expect(responses[0].claims).toBeUndefined()
  })

  it('extracts the profile once, before the first persona, and returns it', async () => {
    const order: string[] = []
    vi.mocked(llm.extractArtifactProfile).mockImplementation(async () => {
      order.push('profile')
      return { ...baseProfile, contentKind: 'feature_brief' }
    })
    vi.mocked(llm.generateVisceralMonologue).mockImplementation(async () => {
      order.push('monologue')
      return { text: 'visceral reaction text' }
    })

    const run = await makeUseCase(llm).execute(
      { type: 'url', url: 'https://example.com' },
      [makePersona('Ada')],
      'goal',
      'rq',
    )

    expect(order[0]).toBe('profile')
    expect(llm.extractArtifactProfile).toHaveBeenCalledTimes(1)
    expect(run.profile.contentKind).toBe('feature_brief')
    expect(run.frames[0].decisionQuestion).toBe('Would you adopt this product in your work?')
  })

  it('falls back to a marked profile when the profile call fails', async () => {
    vi.mocked(llm.extractArtifactProfile).mockRejectedValue(new Error('profile model down'))

    const run = await makeUseCase(llm).execute(
      { type: 'url', url: 'https://example.com' },
      [makePersona('Ada')],
      'goal',
      'rq',
    )

    expect(run.profile.contentKind).toBe('landing_page')
    expect(run.profile.confidence).toBe('low')
    expect(run.profile.degraded.join(' ')).toContain('could not be extracted')
    expect(run.frames[0].decisionQuestion).toBe('Would you take the next step this page asks for?')
  })

  it('drops a profile fact whose quote is not in the artifact', async () => {
    vi.mocked(llm.extractArtifactProfile).mockResolvedValue({
      ...baseProfile,
      facts: [
        { kind: 'price', label: 'Price', value: '$49', sourceQuote: '$49', source: 'text' },
      ],
    })

    const textIntake = { ...intake, screenshotBase64: undefined, text: 'First analysis free. Then $99 per run.' }
    const useCase = new AnalyzeArtifactUseCase(
      { intake: vi.fn().mockResolvedValue(textIntake) } as unknown as ArtifactIntakeAdapter,
      llm,
      silentLogger,
    )
    const run = await useCase.execute(
      { type: 'text', text: 'First analysis free. Then $99 per run.' },
      [makePersona('Ada')],
      'goal',
      'rq',
    )

    expect(run.profile.facts).toEqual([])
    expect(run.profile.degraded.join(' ')).toContain('its quote is not in the artifact')
  })

  it('passes a code-built frame and the artifact text to both calls and attaches the frame', async () => {
    const persona = makePersona('Ada', {
      decisionRole: 'blocker',
      currentAlternative: 'a shared spreadsheet',
      switchingTrigger: 'a security review',
    })
    const useCase = makeUseCase(llm)
    const { responses } = await useCase.execute(
      { type: 'url', url: 'https://example.com' },
      [persona],
      'goal',
      'rq',
    )

    const frame = responses[0].decisionFrame
    expect(frame).toMatchObject({
      personaId: persona.id,
      decisionRole: 'blocker',
      decisionRoleSource: 'persona',
      currentAlternative: 'a shared spreadsheet',
      decisionQuestion: 'Would you take the next step this page asks for?',
    })
    expect(llm.generateVisceralMonologue).toHaveBeenCalledWith(
      expect.objectContaining({ id: persona.id }),
      intake,
      'rq',
      expect.objectContaining({ frame }),
    )
    expect(llm.extractPersonaResponse).toHaveBeenCalledWith(
      expect.objectContaining({ id: persona.id }),
      'visceral reaction text',
      'rq',
      expect.objectContaining({ frame }),
    )
  })

  it('replaces a reason with the audited transcript-grounded reason', async () => {
    vi.mocked(llm.auditPersonaReasons).mockResolvedValue([
      { personaId: 'p-Ada', decisiveReason: 'Ada stayed undecided because the page never names a price.' },
    ])
    const useCase = makeUseCase(llm)
    const { responses } = await useCase.execute(
      { type: 'url', url: 'https://example.com' },
      [makePersona('Ada')],
      'goal',
      'rq',
    )
    expect(responses[0].decisiveReason).toBe('Ada stayed undecided because the page never names a price.')
    expect(llm.auditPersonaReasons).toHaveBeenCalledTimes(1)
  })

  it('falls back to the verbatim quote when the audit cannot ground a reason', async () => {
    vi.mocked(llm.extractPersonaResponse).mockResolvedValue({
      overview: 'ok',
      customerJourney: [
        { stage: 'interpretation', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
        { stage: 'understanding', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
        { stage: 'belief', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
        { stage: 'motivation', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
        { stage: 'action', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
      ],
      researchQuestionAnswer: 'answer',
      majorFindings: [],
      pointsOfFriction: [],
      unansweredQuestions: [],
      decisiveReason: 'A reason with an invented detail.',
      decisiveReasonQuote: 'visceral reaction text',
    } as never)
    vi.mocked(llm.auditPersonaReasons).mockResolvedValue([{ personaId: 'p-Ada', decisiveReason: '' }])
    const useCase = makeUseCase(llm)
    const { responses } = await useCase.execute(
      { type: 'url', url: 'https://example.com' },
      [makePersona('Ada')],
      'goal',
      'rq',
    )
    expect(responses[0].decisiveReason).toBe('visceral reaction text')
  })

  it('lets a blocker adopt: the role never implies the verdict', async () => {
    const useCase = makeUseCase(llm)
    vi.mocked(llm.extractPersonaResponse).mockResolvedValue({
      overview: 'ok',
      customerJourney: [
        { stage: 'interpretation', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
        { stage: 'understanding', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
        { stage: 'belief', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
        { stage: 'motivation', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
        { stage: 'action', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
      ],
      researchQuestionAnswer: 'answer',
      majorFindings: [],
      pointsOfFriction: [],
      unansweredQuestions: [],
      verdict: 'adopt',
      decisiveReason: 'The security review satisfied the concern.',
      decisiveReasonQuote: 'visceral reaction text',
    } as never)

    const { responses } = await useCase.execute(
      { type: 'url', url: 'https://example.com' },
      [makePersona('Ada', { decisionRole: 'blocker' })],
      'goal',
      'rq',
    )

    expect(responses[0].decisionFrame?.decisionRole).toBe('blocker')
    expect(responses[0].verdict).toBe('adopt')
    expect(responses[0].decisiveReasonQuote).toBe('visceral reaction text')
  })

  it('normalizes an invalid verdict and drops a non-verbatim decisive quote', async () => {
    const useCase = makeUseCase(llm)
    vi.mocked(llm.extractPersonaResponse).mockResolvedValue({
      overview: 'ok',
      customerJourney: [
        { stage: 'interpretation', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
        { stage: 'understanding', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
        { stage: 'belief', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
        { stage: 'motivation', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
        { stage: 'action', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
      ],
      researchQuestionAnswer: 'answer',
      majorFindings: [],
      pointsOfFriction: [],
      unansweredQuestions: [],
      verdict: 'maybe',
      decisiveReason: 'A reason.',
      decisiveReasonQuote: 'A sentence the persona never said.',
    } as never)

    const { responses } = await useCase.execute(
      { type: 'url', url: 'https://example.com' },
      [makePersona('Ada')],
      'goal',
      'rq',
    )

    expect(responses[0].verdict).toBe('undecided')
    expect(responses[0].decisiveReasonQuote).toBeUndefined()
  })

  it('stores only the stages the persona reached', async () => {
    vi.mocked(llm.extractPersonaResponse).mockResolvedValue({
      id: 'resp-ada',
      rawAnalysis: 'raw',
      overview: 'ok',
      customerJourney: [
        { stage: 'interpretation', description: 'd', sentiment: 'neutral', outcome: 'succeeded' },
        { stage: 'understanding', description: 'd', sentiment: 'negative', outcome: 'blocked' },
        { stage: 'belief', description: 'd', sentiment: 'neutral', outcome: 'stopped' },
        { stage: 'motivation', description: 'd', sentiment: 'neutral', outcome: 'stopped' },
        { stage: 'action', description: 'd', sentiment: 'neutral', outcome: 'stopped' },
      ],
      researchQuestionAnswer: 'answer',
      majorFindings: [],
      pointsOfFriction: [],
      unansweredQuestions: [],
    } as never)

    const { responses } = await makeUseCase(llm).execute(
      { type: 'url', url: 'https://example.com' },
      [makePersona('Ada')],
      'goal',
      'rq',
    )

    expect(responses[0].customerJourney.map((stage) => stage.stage)).toEqual([
      'interpretation',
      'understanding',
    ])
  })

  it('falls back to a shape-valid response when the monologue call fails', async () => {
    vi.mocked(llm.generateVisceralMonologue).mockRejectedValue(new Error('vlm down'))
    const useCase = makeUseCase(llm)
    const { responses } = await useCase.execute(
      { type: 'url', url: 'https://x.com' },
      [makePersona('Ada')],
      'goal',
      'rq',
    )

    expect(responses).toHaveLength(1)
    const failed = responses[0]
    expect(failed.rawAnalysis).toBe('Analysis failed: vlm down')
    expect(failed.customerJourney).toHaveLength(1)
    expect(failed.pointsOfFriction).toContain('vlm down')
  })

  it('falls back to a shape-valid response when extraction fails after the monologue succeeded', async () => {
    vi.mocked(llm.extractPersonaResponse).mockRejectedValue(new Error('formatter down'))
    const useCase = makeUseCase(llm)
    const { responses } = await useCase.execute(
      { type: 'url', url: 'https://x.com' },
      [makePersona('Ada')],
      'goal',
      'rq',
    )

    expect(responses).toHaveLength(1)
    expect(responses[0].rawAnalysis).toBe('Analysis failed: formatter down')
  })

  it('reports a settled-persona count that reaches the total, failures included', async () => {
    vi.mocked(llm.generateVisceralMonologue)
      .mockResolvedValueOnce({ text: 'visceral reaction text' })
      .mockRejectedValueOnce(new Error('vlm down'))
    const useCase = makeUseCase(llm)
    const events: AnalysisProgress[] = []

    await useCase.execute(
      { type: 'url', url: 'https://example.com' },
      [makePersona('Ada'), makePersona('Ben')],
      'goal',
      'rq',
      (progress) => events.push(progress),
    )

    const counted = events.filter(
      (event): event is AnalysisProgress & { completedCount: number } =>
        event.completedCount !== undefined,
    )

    // A caller's progress bar is driven by this counter, so it has to climb to
    // the total even when one persona only produced a degraded failure response.
    expect(counted.every((event) => event.totalCount === 2)).toBe(true)
    expect(counted.at(-1)?.completedCount).toBe(2)
    expect(Math.max(...counted.map((event) => event.completedCount))).toBe(2)
  })

  it('surfaces a capture failure instead of synthesizing findings from an unloadable artifact', async () => {
    const failingBrowser = {
      navigateTo: vi
        .fn()
        .mockRejectedValue(
          new Error('Could not load https://nonexistent.example — the page did not respond'),
        ),
      captureViewport: vi.fn(),
      getCleanedHtml: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as BrowserServicePort
    const intakeAdapter = new ArtifactIntakeAdapter(
      () => failingBrowser,
      { summarizeHtml: vi.fn() } as unknown as LlmServicePort,
    )
    const useCase = new AnalyzeArtifactUseCase(intakeAdapter, llm, silentLogger)

    await expect(
      useCase.execute(
        { type: 'url', url: 'https://nonexistent.example' },
        [makePersona('Ada')],
        'goal',
        'rq',
      ),
    ).rejects.toThrow(/Failed to capture artifact: Could not load/)

    // No persona ever runs against the blank capture, so no verdict is fabricated.
    expect(llm.generateVisceralMonologue).not.toHaveBeenCalled()
    expect(llm.extractPersonaResponse).not.toHaveBeenCalled()
  })
})
