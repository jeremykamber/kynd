/**
 * Client-side driver for persona generation from uploaded interview
 * transcripts.
 *
 * Owns the uploaded files (name + text content), the requested persona count,
 * the generation mode (`individual` transcripts vs a `synthesized` group),
 * live pipeline progress, and the resulting `personas`. It submits the files
 * as multipart FormData to `generatePersonasFromInterviewsAction`, which
 * returns either a stream or a run id to poll.
 *
 * On completion it hands the run's outcome to `persistPersonaBatchForRun`
 * (source `interviews`) and calls `onSuccess(personas)`; that call writes the
 * batch unless the background toaster already did. In the remote/VPS case a
 * `useEffect` polls progress and result every two seconds for up to 300
 * attempts. `progress` is non-null only while a run is active.
 */

import { useState, useRef, useEffect, useCallback } from 'react'
import { Persona } from '@/domain/entities/Persona'
import { generatePersonasFromInterviewsAction } from '@/actions/generatePersonasFromInterviews'
import { getPersonaGenerationResultAction } from '@/actions/getPersonaGenerationResult'
import { getProgressAction } from '@/actions/getProgress'
import { usePersonaStore } from '@/ui/stores/personaStore'
import { readStreamableValue } from '@ai-sdk/rsc'
import { persistPersonaBatchForRun } from '@/lib/personaRunOutcome'
import { track } from '@/lib/funnel'

export type InterviewProgressStep = 'UPLOADING' | 'EXTRACTING' | 'POOLING' | 'SAMPLING' | 'GENERATING' | 'INGESTING' | 'DONE' | 'ERROR'

export interface InterviewProgress {
  step: InterviewProgressStep
  current?: number
  total?: number
  message?: string
  personas?: Persona[]
  error?: string
}

export interface InterviewFile {
  id: string
  name: string
  content: string
}

export function useInterviewPipeline(onSuccess?: (personas: Persona[]) => void) {
  const [files, setFiles] = useState<InterviewFile[]>([])
  const [personaCount, setPersonaCount] = useState(3)
  const [personas, setPersonas] = useState<Persona[] | null>(null)
  const [generationMode, setGenerationMode] = useState<'individual' | 'synthesized'>('individual')
  const [error, setError] = useState<string | null>(null)
  const [isPending, setIsPending] = useState(false)
  const [progress, setProgress] = useState<InterviewProgress | null>(null)
  const abortControllerRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)
  // Same-tick double-click latch: React state is not visible to a second call
  // before the first re-render.
  const runInFlightRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const addFile = (name: string, content: string) => {
    const id = `file-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    setFiles(prev => [...prev, { id, name, content }])
  }

  const removeFile = (id: string) => {
    setFiles(prev => prev.filter(f => f.id !== id))
  }

  const clearFiles = () => setFiles([])

  const handleCancel = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
      abortControllerRef.current = null
    }
    runInFlightRef.current = false
    setProgress(null)
    setError('Pipeline cancelled')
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
        if (p.found && p.progress && p.progress.step && mountedRef.current) {
          // ProgressState uses completedCount/totalCount; InterviewProgress uses current/total
          setProgress({
            step: p.progress.step as InterviewProgress['step'],
            current: p.progress.completedCount ?? p.progress.completedResponses,
            total: p.progress.totalCount ?? p.progress.totalResponses,
            message: p.progress.streamingText,
            error: p.progress.error,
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

          if (pollResult.error) {
            if (mountedRef.current) {
              setError(pollResult.error)
              setProgress(null)
              abortControllerRef.current = null
            }
            runInFlightRef.current = false
            return
          }

          if (pollResult.personas && pollResult.personas.length > 0) {
            const fallbackLabel = `${files.length} Interview${files.length !== 1 ? 's' : ''}${files.length > 0 ? ' (' + files[0].name + (files.length > 1 ? ` +${files.length - 1}` : '') + ')' : ''}`
            await persistPersonaBatchForRun({
              runId,
              personas: pollResult.personas,
              source: 'interviews',
              transcriptCount: files.length,
              fallbackLabel,
            })
            if (mountedRef.current) {
              setPersonas(pollResult.personas)
              setProgress(null)
              abortControllerRef.current = null
            }
            if (onSuccess) onSuccess(pollResult.personas)
            runInFlightRef.current = false
            return
          }
        } catch { /* retry */ }
      }

      // Polling budget exhausted (300 attempts × 2 s).
      if (progressInterval) clearInterval(progressInterval)
      if (mountedRef.current) {
        setError('Persona generation timed out. Please try again.')
        setProgress(null)
        abortControllerRef.current = null
      }
      runInFlightRef.current = false
    })()

    return () => {
      cancelled = true
      if (progressInterval) clearInterval(progressInterval)
    }
  }, [runId, files, onSuccess])

  const handleSubmit = useCallback(() => {
    if (files.length === 0) return
    if (runInFlightRef.current) return
    runInFlightRef.current = true

    setError(null)
    setPersonas(null)
    setRunId(null)
    const controller = new AbortController()
    abortControllerRef.current = controller
    setProgress({ step: 'UPLOADING' })
    setIsPending(true)

    ;(async () => {
      try {
        const formData = new FormData()
        for (const file of files) {
          const blob = new Blob([file.content], { type: 'text/plain' })
          formData.append('files', blob, file.name)
        }
        formData.append('count', String(personaCount))
        formData.append('mode', generationMode)

        const result: any = await generatePersonasFromInterviewsAction(formData)
        const streamData = result.streamData
        const id = result.runId as string | undefined
        track({ name: 'run_started', source: 'interviews', runId: id, personaCount })
        setIsPending(false) // core action returned — release loading state

        if (id) {
          usePersonaStore.getState().addActiveGeneration(id)
        }

        if (streamData) {
          for await (const update of readStreamableValue<any>(streamData)) {
            if (controller.signal.aborted || !mountedRef.current) {
              setProgress(null)
              abortControllerRef.current = null
              runInFlightRef.current = false
              return
            }

            if (update) {
              if (update.step === 'ERROR') {
                if (mountedRef.current) {
                  setError(update.error)
                  setProgress(null)
                  abortControllerRef.current = null
                }
                runInFlightRef.current = false
                return
              }

              if (update.step === 'DONE') {
                const fallbackLabel = `${files.length} Interview${files.length !== 1 ? 's' : ''}${files.length > 0 ? ' (' + files[0].name + (files.length > 1 ? ` +${files.length - 1}` : '') + ')' : ''}`
                await persistPersonaBatchForRun({
                  runId: id,
                  personas: update.personas!,
                  source: 'interviews',
                  transcriptCount: files.length,
                  fallbackLabel,
                })
                if (mountedRef.current) {
                  setPersonas(update.personas)
                  setProgress(null)
                  abortControllerRef.current = null
                }
                if (onSuccess) onSuccess(update.personas)
                runInFlightRef.current = false
                return
              }

              if (mountedRef.current) {
                setProgress(update as InterviewProgress)
              }
            }
          }
          // The stream ended without a terminal update: release the latch.
          runInFlightRef.current = false
        } else if (id) {
          // No stream (remote/VPS): the runId effect above polls for the result
          // and releases the latch when the run settles.
          setRunId(id)
        } else {
          runInFlightRef.current = false
        }
      } catch (err) {
        setIsPending(false)
        if (!controller.signal.aborted && mountedRef.current) {
          setError((err as Error).message)
        }
        if (mountedRef.current) {
          setProgress(null)
          abortControllerRef.current = null
        }
        runInFlightRef.current = false
      }
    })()
  }, [files, personaCount, onSuccess])

  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort()
        abortControllerRef.current = null
      }
    }
  }, [])

  return {
    files, addFile, removeFile, clearFiles,
    personaCount, setPersonaCount,
    generationMode, setGenerationMode,
    personas, setPersonas,
    error, setError,
    isPending,
    progress,
    handleSubmit,
    handleCancel,
  }
}
