'use client'

import { useEffect, useRef } from 'react'
import { toast } from 'sonner'
import { ClockIcon, CheckCircleIcon, XCircleIcon, XIcon } from 'lucide-react'
import { usePersonaStore } from '@/ui/stores/personaStore'
import { getProgressAction } from '@/actions/getProgress'
import { getPersonaGenerationResultAction } from '@/actions/getPersonaGenerationResult'
import {
  persistPersonaBatchForRun,
  recordFailedPersonaBatch,
  sourceOf,
} from '@/lib/personaRunOutcome'
import { personaRunProgress } from '@/ui/dashboard/utils/personaRunProgress'

const POLL_INTERVAL_MS = 1000

/**
 * Deterministic toast id per run. poll() can overlap itself (async interval,
 * slow server-action round trips), so two executions may both try to create
 * the toast for the same run — sonner dedupes by id, so a stable id derived
 * from the runId guarantees exactly one toast per run, never a duplicate.
 */
const toastIdFor = (runId: string) => `persona-toast-${runId}`

/**
 * Failure reasons (e.g. a rejected verbatim-evidence batch) can be many KB
 * long. The toast shows a preview; the full error lives on the generating
 * page (/dashboard/generating/<runId>).
 */
const ERROR_PREVIEW_CHARS = 200
function truncateError(message: string): string {
  if (message.length <= ERROR_PREVIEW_CHARS) return message
  return `${message.slice(0, ERROR_PREVIEW_CHARS)}…`
}

const removedSet = new Set<string>()
const completedSet = new Set<string>()

/**
 * App-wide toast surface for persona-generation runs, mounted in the root
 * layout. Polls each active runId's progress and result, and renders one sonner
 * toast per run (in-progress, completed, or failed).
 *
 * It observes runs rather than owning them: a run that finishes while the user
 * is on another page still has to reach the batch list, so the outcome is
 * handed to `persistPersonaBatchForRun`, the same call the starting hook makes.
 * Either may arrive first, and only one of them writes the batch.
 */
export function PersonaProgressToaster() {
  const activeRunIds = usePersonaStore((s) => s.activeGenerationRunIds)
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const inFlightRef = useRef(false)

  const persistDismiss = (runId: string) => {
    removedSet.add(runId)
    usePersonaStore.getState().removeActiveGeneration(runId)
  }

  // ── Interval-based polling: runs while runs are active ──
  useEffect(() => {
    if (activeRunIds.length === 0) {
      if (intervalRef.current) {
        clearInterval(intervalRef.current)
        intervalRef.current = null
      }
      return
    }

    const poll = async () => {
      // Slow backend calls must not stack: one poll at a time, not one per tick.
      if (inFlightRef.current) return
      inFlightRef.current = true
      try {
        const runIds = usePersonaStore.getState().activeGenerationRunIds
        if (runIds.length === 0) return

        for (const runId of runIds) {
          if (removedSet.has(runId)) continue

          let result
          try {
            result = await getPersonaGenerationResultAction(runId)
          } catch (error) {
            // A 502/timeout from the server action is transient. Keep the run
            // active and try again on the next tick instead of dropping it.
            console.error('[PersonaProgressToaster] result poll failed:', error)
            continue
          }

          if (result.found) {
            // A concurrent poll may have settled this run while we were awaiting.
            if (completedSet.has(runId) || removedSet.has(runId)) continue

            const personaCount = result.personas?.length ?? 0
            const isError = !!result.error

            // Persist before removing the active run. If the write fails, the
            // run stays active and the next poll retries it.
            try {
              if (isError) recordFailedPersonaBatch(runId, result.error)
              else if (personaCount > 0) {
                const source = sourceOf(runId)
                await persistPersonaBatchForRun({
                  runId,
                  personas: result.personas!,
                  source,
                  fallbackLabel:
                    source === 'interviews'
                      ? `${personaCount} Personas from Interviews`
                      : source === 'survey'
                        ? `${personaCount} Personas from Survey`
                        : `${personaCount} Generated Personas`,
                })
              }
            } catch (error) {
              console.error('[PersonaProgressToaster] Failed to save batch:', error)
              continue
            }

            completedSet.add(runId)
            removedSet.add(runId)
            usePersonaStore.getState().removeActiveGeneration(runId)

            const content = (
              <PersonaToastContent
                title={isError ? 'Generation Failed' : `${personaCount} Personas Ready`}
                subtext={isError ? truncateError(result.error!) : undefined}
                progress={1}
                onView={() => {
                  // The generating page carries the full error; the toast only
                  // shows a preview.
                  window.location.href = isError ? `/dashboard/generating/${runId}` : '/dashboard'
                }}
                onDismiss={() => persistDismiss(runId)}
                variant={isError ? 'error' : 'completed'}
              />
            )

            toast.custom(() => content, {
              id: toastIdFor(runId),
              dismissible: true,
              onDismiss: () => persistDismiss(runId),
              duration: 8000,
            })
            continue
          }

          let p
          try {
            p = await getProgressAction(runId)
          } catch (error) {
            console.error('[PersonaProgressToaster] progress poll failed:', error)
            continue
          }
          if (!p.found) continue

          // The progress store keeps failures forever (the result store entry
          // expires after 30 min), so a poll that misses the result must still
          // settle the run in the error state — otherwise the toast stays
          // "Generating personas" indefinitely.
          const failed = !!p.progress?.error

          if (failed) {
            if (completedSet.has(runId) || removedSet.has(runId)) continue

            completedSet.add(runId)
            removedSet.add(runId)
            usePersonaStore.getState().removeActiveGeneration(runId)

            // The result store expires after 30 minutes, so a run polled only
            // through the progress store must still leave its batch behind.
            recordFailedPersonaBatch(runId, p.progress?.error)

            toast.custom(
              () => (
                <PersonaToastContent
                  title="Generation Failed"
                  subtext={truncateError(p.progress!.error!)}
                  progress={1}
                  onView={() => {
                    window.location.href = `/dashboard/generating/${runId}`
                  }}
                  onDismiss={() => persistDismiss(runId)}
                  variant="error"
                />
              ),
              {
                id: toastIdFor(runId),
                dismissible: true,
                onDismiss: () => persistDismiss(runId),
                duration: 8000,
              },
            )
            continue
          }

          // A concurrent poll may have settled the run (error/completed) while
          // we were awaiting — never overwrite its toast with a stale
          // in-progress render.
          if (removedSet.has(runId)) continue

          const step = p.progress?.step
          // The same counts the progress page renders, through the same helper,
          // so the toast's bar and the page's bar are the same number. The bar
          // used to be step-position only, which is what made it jump to 60%
          // while the page still read "0 of 9".
          const progress = personaRunProgress(
            step,
            p.progress?.completedCount ?? p.progress?.completedResponses,
            p.progress?.totalCount ?? p.progress?.totalResponses,
          )
          // Live streamingText (e.g. a retry status) wins over the step name so
          // the toast surfaces what is actually happening.
          const subtext = p.progress?.streamingText || formatStepName(step)

          const content = (
            <PersonaToastContent
              title="Generating personas"
              subtext={subtext}
              progress={progress}
              onView={() => {
                window.location.href = `/dashboard/generating/${runId}`
              }}
            />
          )

          toast.custom(() => content, {
            id: toastIdFor(runId),
            dismissible: true,
            onDismiss: () => persistDismiss(runId),
            duration: Infinity,
          })
        }
      } finally {
        inFlightRef.current = false
      }
    }

    poll()
    intervalRef.current = setInterval(poll, POLL_INTERVAL_MS)

    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current)
        intervalRef.current = null
      }
    }
  }, [activeRunIds.length])

  return null
}

function PersonaToastContent({
  title,
  subtext,
  progress,
  onView,
  onDismiss,
  variant = 'in-progress',
}: {
  title: string
  subtext?: string
  progress: number
  onView: () => void
  onDismiss?: () => void
  variant?: 'in-progress' | 'completed' | 'error'
}) {
  const Icon =
    variant === 'completed'
      ? CheckCircleIcon
      : variant === 'error'
        ? XCircleIcon
        : ClockIcon

  const iconClass =
    variant === 'completed'
      ? 'text-green-500'
      : variant === 'error'
        ? 'text-destructive'
        : 'text-primary animate-spin'

  const label = variant === 'completed' ? 'View Batch' : 'View'
  const isTerminal = variant === 'completed' || variant === 'error'

  return (
    <div className="relative group rounded-lg border border-border bg-card">
      {variant === 'in-progress' && (
        <div className="pointer-events-none absolute inset-0 z-20 rounded-lg ring-1 ring-primary/20 animate-[analysis-ring-fade_0.6s_ease-out_forwards]" />
      )}
      <div
        className="absolute inset-y-0 left-0 bg-primary/[0.06] transition-all duration-300 ease-out"
        style={{ width: `${progress * 100}%` }}
      />
      <div className="relative z-10 flex items-center gap-4 p-5">
        <Icon className={`h-4 w-4 shrink-0 ${iconClass}`} />
        <div className="min-w-0 flex-1 flex flex-col gap-1">
          <p className="truncate text-base font-semibold text-foreground leading-snug">{title}</p>
          {subtext && (
            <p className="text-sm text-muted-foreground">{subtext}</p>
          )}
        </div>
        {onView && (
          <button
            onClick={onView}
            className="shrink-0 text-sm font-semibold text-primary underline underline-offset-4 transition-colors hover:text-primary/80"
          >
            {label}
          </button>
        )}
        {isTerminal && onDismiss && (
          <button
            onClick={onDismiss}
            className="shrink-0 h-5 w-5 flex items-center justify-center rounded-full text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors"
            aria-label="Dismiss"
          >
            <XIcon className="h-3 w-3" />
          </button>
        )}
      </div>
    </div>
  )
}

const STEP_DISPLAY: Record<string, string> = {
  BRAINSTORMING_PERSONAS: 'Brainstorming personas',
  GENERATING_BACKSTORIES: 'Generating backstories',
  // Same old-name alias as STEP_PROGRESS.
  ENHANCING_WITH_PBJ: 'Adding behavioral depth',
  ADDING_BEHAVIORAL_DEPTH: 'Adding behavioral depth',
  GENERATING_INSIGHTS: 'Generating insights',
  // Long-form keys (ICP pipeline)
  EXTRACTING_SIGNALS: 'Extracting signals from interviews',
  POOLING_SIGNALS: 'Pooling signals across interviews',
  SAMPLING_PERSONAS: 'Sampling persona profiles',
  INGESTING_TO_MEMORY: 'Indexing personas for chat',
  // Short-form keys (interview pipeline — server emits these)
  EXTRACTING: 'Extracting signals from interviews',
  POOLING: 'Pooling signals across interviews',
  SAMPLING: 'Sampling persona profiles',
  GENERATING: 'Generating personas',
  INGESTING: 'Indexing personas for chat',
  DONE: 'Complete',
  ERROR: 'Error',
}

function formatStepName(step?: string): string {
  if (!step) return 'Generating personas...'
  return STEP_DISPLAY[step] ?? step
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/\b\w/g, (l) => l.toUpperCase())
}
