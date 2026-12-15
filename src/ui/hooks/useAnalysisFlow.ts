/**
 * Client-side driver for a single artifact analysis run.
 *
 * Owns the pending artifact source (URL, screenshot, or extracted text), the
 * business goal and research question, the live progress of the in-flight run,
 * and the settled
 * `analyses`/`synthesis` returned to the caller. Each run is also written
 * through to `useAnalysisStore`, which is the durable record surfaced by the
 * dashboard and toasts; the hook's own copies are the caller's convenience.
 *
 * Triggers `analyzeArtifactAction` (server action) and prefers its stream via
 * `readStreamableValue`. When the action returns no stream — the remote/VPS
 * deployment — it falls back to polling `getProgressAction` and
 * `getAnalysisResultAction` once per second for up to 600 attempts.
 *
 * The caller observes completion through `onSuccess(analyses, synthesis)` and
 * through `useAnalysisStore` status transitions (`COMPLETED`/`ERROR`/
 * `CANCELLED`). `analysisProgress` is non-null only while a run is active;
 * `error` carries cancellation and timeout messages as well as failures.
 */

import { useState, useEffect, useRef } from 'react'
import { Persona } from '@/domain/entities/Persona'
import type { PersonaResponse } from '@/domain/entities/PersonaResponse'
import type { ArtifactSynthesis } from '@/domain/entities/ArtifactSynthesis'
import type { ArtifactProfile } from '@/domain/entities/ArtifactProfile'
import { analyzeArtifactAction } from '@/actions/analyzeArtifactAction'
import type { ArtifactInput } from '@/domain/entities/ArtifactInput'
import { PASTED_TEXT_LABEL, SCREENSHOT_LABEL } from '@/domain/entities/ArtifactIntakeLimits'
import { getAnalysisResultAction } from '@/actions/getAnalysisResult'
import { getProgressAction } from '@/actions/getProgress'
import { getScreenshotAction } from '@/actions/getScreenshot'
import { readStreamableValue } from '@ai-sdk/rsc'
import { track } from '@/lib/funnel'
import type { AnalysisProgressStep } from '@/domain/entities/ArtifactAnalysis'
import { useAnalysisStore } from '@/ui/stores/analysisStore'
import { generateAnalysisName } from '@/domain/entities/ArtifactAnalysis'

export interface AnalysisProgress {
  step: AnalysisProgressStep | 'DONE' | 'ERROR' | 'CANCELLED'
  screenshot?: string
  personaName?: string
  completedCount?: number
  totalCount?: number
  error?: string
  analyses?: PersonaResponse[]
  synthesis?: ArtifactSynthesis
  artifactProfile?: ArtifactProfile
}

export function useAnalysisFlow(onSuccess?: (analyses: PersonaResponse[], synthesis?: ArtifactSynthesis | null) => void) {
  const [artifactSource, setArtifactSource] = useState<ArtifactInput | null>(null)
  const [businessGoal, setBusinessGoal] = useState('')
  const [researchQuestion, setResearchQuestion] = useState('')
  const [analyses, setAnalyses] = useState<PersonaResponse[] | null>(null)
  const [synthesis, setSynthesis] = useState<ArtifactSynthesis | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [isPending, setIsPending] = useState(false)
  const [analysisProgress, setAnalysisProgress] = useState<AnalysisProgress | null>(null)

  const [currentRequestId, setCurrentRequestId] = useState<string | null>(null)
  const abortControllerRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const handleCancel = async () => {
    const { cancelRequestAction } = await import('@/actions/cancelRequest')
    if (currentRequestId) {
      await cancelRequestAction(currentRequestId)
    }
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
    }
    setIsPending(false)
    setCurrentRequestId(null)
    setAnalysisProgress(null)
    setError('Analysis cancelled by user')
  }

  const handleAnalyzeArtifact = (
    personas: Persona[],
    overrideInput?: ArtifactInput,
    overrideBusinessGoal?: string,
    overrideResearchQuestion?: string,
    batchId?: string,
  ) => {
    const resolvedInput = overrideInput ?? artifactSource
    if (!resolvedInput || !personas || personas.length === 0) return

    const activeGoal = (overrideBusinessGoal || businessGoal).trim()
    const activeQuestion = (overrideResearchQuestion || researchQuestion).trim()

    setError(null)
    const controller = new AbortController()
    abortControllerRef.current = controller
    setAnalysisProgress({ step: 'STARTING' })

    const analysisId = `analysis-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    // One derivation of the record's source fields, used for the name as well.
    const source = resolvedInput.type === 'text'
      ? { kind: 'text' as const, label: resolvedInput.label?.trim() || PASTED_TEXT_LABEL }
      : resolvedInput.type === 'screenshot'
        ? { kind: 'screenshot' as const, label: SCREENSHOT_LABEL }
        : { kind: 'url' as const, url: resolvedInput.url }

    useAnalysisStore.getState().addAnalysis({
      id: analysisId,
      name: generateAnalysisName(source),
      url: resolvedInput.type === 'url' ? resolvedInput.url : '',
      inputKind: source.kind,
      label: source.label,
      text: resolvedInput.type === 'text' ? resolvedInput.text : undefined,
      sourceFiles: resolvedInput.type === 'text' ? resolvedInput.files : undefined,
      status: 'IN_PROGRESS',
      personaCount: personas.length,
      personaNames: personas.map((p) => p.name),
      createdAt: new Date().toISOString(),
      currentStep: 'STARTING',
      completedResponses: 0,
      totalResponses: personas.length,
      batchId,
    })

    setIsPending(true)
    track({ name: 'run_started', source: 'analysis', runId: analysisId, personaCount: personas.length })
    ;(async () => {
      let screenshotPollInterval: ReturnType<typeof setInterval> | null = null
      const clearScreenshotPoll = () => {
        if (screenshotPollInterval) {
          clearInterval(screenshotPollInterval)
          screenshotPollInterval = null
        }
      }

      try {
        const { streamData, requestId } = await analyzeArtifactAction(
          resolvedInput,
          personas,
          activeGoal,
          activeQuestion,
          analysisId,
        )
        setCurrentRequestId(requestId)

        // A text run has no capture to wait for; polling it every 2s for ten
        // minutes would be pure noise.
        if (requestId && resolvedInput.type !== 'text') {
          screenshotPollInterval = setInterval(async () => {
            try {
              const result = await getScreenshotAction(requestId)
              if (result.found && result.base64) {
                useAnalysisStore.getState().updateAnalysis(analysisId, {
                  screenshot: result.base64,
                })
              }
            } catch { /* non-critical */ }
          }, 2000)
        }

        if (streamData) {
          for await (const update of readStreamableValue(streamData)) {
            if (controller.signal.aborted) {
              clearScreenshotPoll()
              return
            }
            if (!update) continue

            if (update.step === 'CANCELLED') {
              clearScreenshotPoll()
              useAnalysisStore.getState().markCancelled(analysisId)
              if (mountedRef.current) {
                setAnalysisProgress(null)
                setCurrentRequestId(null)
                setError('Analysis was cancelled')
              }
              return
            }

            if (update.step === 'ERROR') {
              clearScreenshotPoll()
              useAnalysisStore.getState().markError(analysisId, update.error ?? 'Analysis failed')
              if (mountedRef.current) {
                setError(update.error)
                setAnalysisProgress(null)
                setCurrentRequestId(null)
              }
              return
            }

            if (update.step === 'DONE') {
              clearScreenshotPoll()
              const results = update.analyses as PersonaResponse[] | undefined
              const synth = (update as any).synthesis as ArtifactSynthesis | undefined
              const profile = update.artifactProfile ?? null
              useAnalysisStore.getState().markComplete(analysisId, results ?? [], synth, profile)
              if (mountedRef.current) {
                setAnalyses(results ?? null)
                setSynthesis(synth ?? null)
                setAnalysisProgress(null)
                setCurrentRequestId(null)
              }
              if (results && onSuccess) onSuccess(results)
              return
            }

            useAnalysisStore.getState().updateAnalysis(analysisId, {
              currentStep: update.step as any,
              completedResponses: update.completedCount,
              ...(update.screenshot ? { screenshot: update.screenshot } : {}),
              ...(update.title ? { name: update.title } : {}),
            })

            if (mountedRef.current) {
              setAnalysisProgress(update as AnalysisProgress)
            }
          }
          clearScreenshotPoll()
        }

        // Fallback polling for VPS / stream-disconnected
        for (let attempt = 0; attempt < 600; attempt++) {
          if (!mountedRef.current || controller.signal.aborted) break
          await new Promise((r) => setTimeout(r, 1000))

          if (attempt % 3 === 0) {
            try {
              const progressResult = await getProgressAction(analysisId)
              if (progressResult.found && progressResult.progress) {
                const p = progressResult.progress
                useAnalysisStore.getState().updateAnalysis(analysisId, {
                  currentStep: (p.step as any) ?? undefined,
                  completedResponses: p.completedCount ?? p.completedResponses,
                  ...(p.title ? { name: p.title } : {}),
                })
              }
            } catch { /* non-critical */ }
          }

          try {
            const result = await getAnalysisResultAction(analysisId)
            if (!result.found) continue
            clearScreenshotPoll()

            if (result.error) {
              useAnalysisStore.getState().markError(analysisId, result.error)
              if (mountedRef.current) {
                setError(result.error)
                setAnalysisProgress(null)
                setCurrentRequestId(null)
              }
              return
            }

            const responses = result.analyses ?? []
            useAnalysisStore.getState().markComplete(analysisId, responses, result.synthesis, result.artifactProfile)
            if (mountedRef.current) {
              setAnalyses(responses)
              setAnalysisProgress(null)
              setCurrentRequestId(null)
            }
            if (responses.length > 0 && onSuccess) onSuccess(responses, result.synthesis)
            return
          } catch { /* retry */ }
        }

        clearScreenshotPoll()
        if (mountedRef.current && !controller.signal.aborted) {
          setError('Analysis timed out. Please try again.')
          useAnalysisStore.getState().markError(analysisId, 'Timed out after 600 polling attempts')
          setAnalysisProgress(null)
          setCurrentRequestId(null)
        }
      } catch (err) {
        clearScreenshotPoll()
        useAnalysisStore.getState().markError(analysisId, (err as Error).message)
        if (mountedRef.current) {
          if (!controller.signal.aborted) {
            setError((err as Error).message)
          }
          setAnalysisProgress(null)
          setCurrentRequestId(null)
        }
      } finally {
        setIsPending(false)
      }
    })()
  }

  return {
    artifactSource,
    setArtifactSource,
    businessGoal,
    setBusinessGoal,
    researchQuestion,
    setResearchQuestion,
    analyses,
    setAnalyses,
    synthesis,
    setSynthesis,
    error,
    setError,
    isPending,
    analysisProgress,
    handleAnalyzeArtifact,
    handleCancel,
  }
}
