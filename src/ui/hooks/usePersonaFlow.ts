/**
 * Client-side driver for ICP persona generation from a written description.
 *
 * Owns the form inputs (the customer profile prompt and requested persona
 * count), the live generation progress, the resulting `personas`, and the id
 * of the batch most recently added to the store. It always requests
 * `strategy`-mode personas — rich storytelling rather than the description
 * pipeline — via `generatePersonasAction`.
 *
 * On completion it hands the run's outcome to `persistPersonaBatchForRun`,
 * which writes the batch unless another observer (the background toaster) got
 * there first, and calls `onSuccess(personas)`. When the action returns no
 * stream (remote/VPS) it stores the run id and a `useEffect` polls
 * `getProgressAction` and the generation result every two seconds for up to 300
 * attempts. `isPending` is released as soon as the action returns, since
 * background runs are tracked by the `PersonaProgressToaster` rather than by
 * this hook.
 */

import { useState, useEffect, useRef, useCallback } from 'react'
import { Persona } from '@/domain/entities/Persona'
import { generatePersonasAction } from '@/actions/generatePersonas'
import { getPersonaGenerationResultAction } from '@/actions/getPersonaGenerationResult'
import { getProgressAction } from '@/actions/getProgress'
import { usePersonaStore } from '@/ui/stores/personaStore'
import { readStreamableValue } from '@ai-sdk/rsc'
import { persistPersonaBatchForRun } from '@/lib/personaRunOutcome'
import type { PersonaRunSource } from '@/ui/stores/personaStore'
import { track } from '@/lib/funnel'

export type PersonaProgressStep = 'BRAINSTORMING_PERSONAS' | 'GENERATING_BACKSTORIES' | 'ADDING_BEHAVIORAL_DEPTH' | 'GENERATING_INSIGHTS' | 'DONE' | 'ERROR'

export interface PersonaProgress {
  step: PersonaProgressStep
  streamingText?: string
  personaName?: string
  completedCount?: number
  totalCount?: number
  completedSubSteps?: number
  totalSubSteps?: number
  personas?: Persona[]
  error?: string
}

export function usePersonaFlow(onSuccess?: (personas: Persona[]) => void) {
  const [customerProfile, setCustomerProfile] = useState('')
  const [personaCount, setPersonaCount] = useState(5)
  const [personas, setPersonas] = useState<Persona[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [isPending, setIsPending] = useState(false)
  const [personaProgress, setPersonaProgress] = useState<PersonaProgress | null>(null)
  const [lastCompletedBatchId, setLastCompletedBatchId] = useState<string | null>(null)
  const abortControllerRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)
  // Same-tick double-click latch: React state (`isPending`) is not visible to a
  // second call before the first re-render, so a synchronous guard is needed.
  const runInFlightRef = useRef(false)
  // The source of the run currently being started/polled, so the polling
  // effect (which only sees `runId`) persists and reports the right source.
  const runSourceRef = useRef<PersonaRunSource>('description')

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const handleCancel = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
      abortControllerRef.current = null
    }
    runInFlightRef.current = false
    setPersonaProgress(null)
    setError('Persona generation cancelled')
    setIsPending(false)
  }, [])

  const handleClearProgress = useCallback(() => {
    runInFlightRef.current = false
    setPersonaProgress(null)
    abortControllerRef.current = null
    setIsPending(false)
  }, [])

  const [runId, setRunId] = useState<string | null>(null)

  useEffect(() => {
    if (!runId) return

    const controller = abortControllerRef.current
    let cancelled = false
    let progressInterval: ReturnType<typeof setInterval> | null = null

    const pollProgress = async () => {
      if (controller?.signal.aborted || !mountedRef.current || cancelled) return
      try {
        const p = await getProgressAction(runId)
        if (p.found && p.progress && mountedRef.current) {
          setPersonaProgress({
            step: (p.progress.step as PersonaProgressStep) || 'BRAINSTORMING_PERSONAS',
            streamingText: p.progress.streamingText,
            personaName: p.progress.personaName,
            completedCount: p.progress.completedCount ?? p.progress.completedResponses,
            totalCount: p.progress.totalCount ?? p.progress.totalResponses,
          })
        }
      } catch { /* non-critical */ }
    }
    pollProgress()
    progressInterval = setInterval(pollProgress, 2000)

    ;(async () => {
      for (let attempt = 0; attempt < 300; attempt++) {
        if (controller?.signal.aborted || !mountedRef.current || cancelled) break
        await new Promise((r) => setTimeout(r, 2000))

        try {
          const pollResult = await getPersonaGenerationResultAction(runId)
          if (!pollResult.found) continue

          cancelled = true
          if (progressInterval) clearInterval(progressInterval)

          // Don't removeActiveGeneration here — the background toaster
          // (PersonaProgressToaster) detects completion independently and
          // owns cleanup. The runId stays in activeGenerationRunIds until
          // the toast is dismissed or the user explicitly cancels.

          if (pollResult.error) {
            if (mountedRef.current) {
              setError(pollResult.error)
              setPersonaProgress(null)
              abortControllerRef.current = null
            }
            runInFlightRef.current = false
            return
          }

          if (pollResult.personas && pollResult.personas.length > 0) {
            const batch = await persistPersonaBatchForRun({
              runId,
              personas: pollResult.personas,
              source: runSourceRef.current,
              description: customerProfile,
              fallbackLabel: `"${customerProfile.slice(0, 40)}${customerProfile.length > 40 ? '...' : ''}"`,
            })
            if (mountedRef.current) {
              // Null means another observer already wrote this run's batch, so
              // its id is not ours to remember.
              if (batch) setLastCompletedBatchId(batch.id)
              setPersonas(pollResult.personas)
              setPersonaProgress({ step: 'DONE', personas: pollResult.personas, completedCount: pollResult.personas.length, totalCount: pollResult.personas.length })
              abortControllerRef.current = null
            }
            if (onSuccess) onSuccess(pollResult.personas)
            runInFlightRef.current = false
            return
          }
        } catch { /* retry */ }
      }

      // Only set timeout error if we actually timed out (not cancelled)
      if (!cancelled && !controller?.signal.aborted) {
        if (progressInterval) clearInterval(progressInterval)
        if (mountedRef.current) {
          setError('Persona generation timed out. Please try again.')
          setPersonaProgress(null)
          abortControllerRef.current = null
        }
        runInFlightRef.current = false
      }
    })()

    return () => {
      cancelled = true
      if (progressInterval) clearInterval(progressInterval)
    }
  }, [runId, customerProfile, onSuccess])

  const handleGeneratePersonas = useCallback((promptOverride?: string, source: PersonaRunSource = 'description') => {
    const prompt = promptOverride ?? customerProfile
    if (!prompt.trim()) return
    if (runInFlightRef.current) return
    runInFlightRef.current = true
    runSourceRef.current = source

    setError(null)
    setRunId(null)
    setLastCompletedBatchId(null)
    const controller = new AbortController()
    abortControllerRef.current = controller
    setPersonaProgress({ step: 'BRAINSTORMING_PERSONAS' })
    setIsPending(true)

    ;(async () => {
      try {
        // The ICP flow always generates strategy-mode personas — rich
        // storytelling built on representative assumptions.
        const result: any = await generatePersonasAction(prompt, personaCount, 'strategy')
        const streamData = result.streamData
        const id = result.runId as string | undefined
        // After the action, not before: only a run the server accepted has an
        // id, and that id is what joins this event to its run_completed.
        track({ name: 'run_started', source, runId: id, personaCount })
        setIsPending(false) // core action returned — release loading state

        if (id) {
          usePersonaStore.getState().addActiveGeneration(id, source)
        }

        if (streamData) {
          for await (const update of readStreamableValue<any>(streamData)) {
            if (!update) continue

            if (update.step === 'ERROR') {
              if (mountedRef.current) {
                setError(update.error)
                setPersonaProgress(null)
                abortControllerRef.current = null
              }
              runInFlightRef.current = false
              return
            }

            if (update.step === 'DONE') {
              const label = promptOverride
                ? promptOverride.slice(0, 60)
                : customerProfile.slice(0, 40)
              const fallbackLabel = `"${label}${label.length >= 60 ? '...' : ''}"`
              const batch = await persistPersonaBatchForRun({
                runId: id,
                personas: update.personas!,
                source,
                description: promptOverride || customerProfile,
                fallbackLabel,
              })
              if (mountedRef.current) {
                if (batch) setLastCompletedBatchId(batch.id)
                setPersonas(update.personas)
                setPersonaProgress({ step: 'DONE', personas: update.personas, completedCount: update.personas!.length, totalCount: update.personas!.length })
                abortControllerRef.current = null
              }
              if (onSuccess) onSuccess(update.personas)
              runInFlightRef.current = false
              return
            }

            if (mountedRef.current) {
              setPersonaProgress(update as PersonaProgress)
            }
          }
          // The stream ended without a terminal update: nothing more will settle
          // this run, so release the latch.
          runInFlightRef.current = false
        } else if (id) {
          // Remote run: the polling effect owns settlement and releases the
          // latch when the run completes, fails, or times out.
          setRunId(id)
        } else {
          runInFlightRef.current = false
        }
      } catch (err) {
        setIsPending(false)
        if (mountedRef.current && !controller.signal.aborted) {
          setError((err as Error).message)
          setPersonaProgress(null)
          abortControllerRef.current = null
        }
        runInFlightRef.current = false
      }
    })()
  }, [customerProfile, personaCount, onSuccess])

  return {
    customerProfile,
    setCustomerProfile,
    personaCount,
    setPersonaCount,
    personas,
    setPersonas,
    error,
    setError,
    isPending,
    personaProgress,
    lastCompletedBatchId,
    handleGeneratePersonas,
    handleCancel,
    handleClearProgress,
  }
}
