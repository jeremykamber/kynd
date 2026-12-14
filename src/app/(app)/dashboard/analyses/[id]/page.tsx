'use client'

import { use, useEffect, useRef, useState, useCallback, useMemo, type ReactNode } from 'react'
import { useAnalysisStore } from '@/ui/stores/analysisStore'
import { usePersonaStore } from '@/ui/stores/personaStore'
import { useRouter } from 'next/navigation'
import { getAnalysisResultAction } from '@/actions/getAnalysisResult'
import { getProgressAction } from '@/actions/getProgress'
import { StepIndicator } from '@/components/custom/StepIndicator'
import { FeedbackButton } from '@/components/custom/FeedbackButton'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import { ArrowLeftIcon, ClockIcon, CheckCircleIcon, XCircleIcon, AlertTriangleIcon, ChevronDownIcon, ChevronRightIcon, UsersIcon, MessageCircleIcon, DownloadIcon, LinkIcon, Loader2Icon, FileTextIcon, HelpCircleIcon } from 'lucide-react'
import { REPORT_DISCLAIMER } from '@/lib/reportDisclosure'
import { toast } from 'sonner'
import { exportAnalysisAsPdf } from '@/lib/exportPdf'
import { sharePath } from '@/lib/shareReport'
import type { Persona } from '@/domain/entities/Persona'
import type { PersonaResponse } from '@/domain/entities/PersonaResponse'
import type { MajorFinding } from '@/domain/entities/MajorFinding'
import { analysisInputKind, analysisSourceLabel } from '@/domain/entities/ArtifactAnalysis'
import type { ArtifactAnalysis } from '@/domain/entities/ArtifactAnalysis'
import type { PersonaProfile } from '@/domain/entities/PersonaProfile'
import type { ArtifactSynthesis, SynthesizedFinding } from '@/domain/entities/ArtifactSynthesis'
import { completeJourney, journeyTerminalIndex, type StageJourney, type StageOutcome } from '@/domain/entities/StageJourney'
import type { DecisionRole } from '@/domain/entities/DecisionRole'
import type { Verdict } from '@/domain/entities/Verdict'
import type { ArtifactProfile } from '@/domain/entities/ArtifactProfile'
import { CONTENT_KIND_LABEL } from '@/domain/entities/ArtifactProfile'
import { cn } from '@/lib/utils'
import { fallbackSynthesis } from '@/ui/dashboard/utils/fallbackSynthesis'
import { resolveChatPersona } from '@/ui/dashboard/utils/resolveChatPersona'
import { PersonaChat } from '@/ui/dashboard/components/chat/PersonaChat'
import { PanelChat } from '@/ui/dashboard/components/chat/PanelChat'
import { InlineRenamable } from '@/components/custom/InlineRenamable'
import { CitationTooltip, type EvidenceCitation } from '@/components/custom/CitationTooltip'
import { RawThinkAloudSheet } from '@/components/custom/RawThinkAloudSheet'
import { CompletedReport, SourceCard } from '@/ui/dashboard/components/report/CompletedReport'

const ANALYSIS_STEPS = [
  { title: 'Starting', description: 'Initializing analysis' },
  { title: 'Capturing', description: 'Loading the artifact' },
  { title: 'Analyzing', description: 'Simulating persona responses' },
]

function getCurrentStep(step?: string): number {
  if (!step || step === 'STARTING') return 0
  if (step === 'INTAKE') return 1
  if (step === 'ANALYZING') return 2
  return 0
}

/**
 * /dashboard/analyses/[id]: the full report for one analysis, read from the
 * client analysis store. While the analysis is IN_PROGRESS the page polls the
 * server result/progress stores, both to keep the view current and to recover
 * runs whose RSC stream was cut off by a reload or navigation.
 */
export default function AnalysisDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params)
  const router = useRouter()
  const analysis = useAnalysisStore((s) => s.getAnalysis(id))
  const updateAnalysis = useAnalysisStore((s) => s.updateAnalysis)
  const [isHydrated, setIsHydrated] = useState(false)
  const [isExporting, setIsExporting] = useState(false)
  const [isSharing, setIsSharing] = useState(false)

  const handleExportPdf = async () => {
    if (isExporting || !analysis) return
    setIsExporting(true)
    try {
      await exportAnalysisAsPdf(analysis)
      toast.success('PDF report downloaded')
    } catch (err) {
      console.error('Failed to export PDF:', err)
      toast.error('Failed to generate PDF report. Please try again.')
    } finally {
      setIsExporting(false)
    }
  }
  /**
   * Copy a link that carries the whole report in its fragment. Built on click
   * rather than on render: gzip is async, and encoding a report the user may
   * never share is work done for nothing.
   */
  const handleCopyShareLink = async () => {
    if (isSharing || !analysis) return
    setIsSharing(true)
    try {
      const path = await sharePath(analysis)
      await navigator.clipboard.writeText(window.location.origin + path)
      toast.success('Share link copied — anyone with it can open this report')
    } catch (err) {
      console.error('Failed to copy share link:', err)
      toast.error('Could not copy the link. Check the clipboard permission and try again.')
    } finally {
      setIsSharing(false)
    }
  }

  // During SSR there's no localStorage → store is always empty → getAnalysis
  // returns undefined. Without hydration tracking, the server renders the
  // "not found" fallback while the client (after rehydration) renders the
  // full content, causing Next.js hydration mismatch.
  useEffect(() => {
    setIsHydrated(true)
  }, [])

  // Reconnection: when the page loads and the analysis is IN_PROGRESS,
  // the server-side IIFE is still running (from the original server action).
  // Poll the server-side result store to catch results that were computed
  // after the client disconnected (reload/navigate away).
  useEffect(() => {
    if (!isHydrated || !analysis || analysis.status !== 'IN_PROGRESS') return
    console.log(`[DETAIL_POLL] Starting result poll for ${analysis.id}`)

    let active = true
    let attempts = 0
    const MAX_ATTEMPTS = 600 // 10 minutes at 1s intervals (6-persona analysis takes ~15 min)

    const poll = async () => {
      while (active && attempts < MAX_ATTEMPTS) {
        attempts++
        try {
          const result = await getAnalysisResultAction(analysis.id)
          if (!active) return

          if (result.found) {
            console.log(`[DETAIL_POLL] ${analysis.id}: RESULT FOUND on attempt ${attempts}`)
            if (result.error) {
              useAnalysisStore.getState().markError(analysis.id, result.error)
            } else if (result.analyses && result.analyses.length > 0) {
              useAnalysisStore.getState().markComplete(analysis.id, result.analyses, result.synthesis, result.artifactProfile)
            }
            return
          }
        } catch {
          // Poller error — retry on next interval
        }
        await new Promise((r) => setTimeout(r, 1000))
      }
      console.log(`[DETAIL_POLL] ${analysis.id}: Exhausted ${MAX_ATTEMPTS} attempts without finding result`)
    }

    poll()
    return () => { active = false }
  }, [isHydrated, analysis?.id, analysis?.status])

  // Progress polling: when the analysis is IN_PROGRESS and the RSC stream
  // may have disconnected (navigation), poll the server-side progress store
  // for intermediate updates (currentStep, completedResponses) and detection
  // of completion. This complements the result polling above.
  useEffect(() => {
    if (!isHydrated || !analysis || analysis.status !== 'IN_PROGRESS') return
    console.log(`[DETAIL_POLL] Starting progress poll for ${analysis.id}`)

    const interval = setInterval(async () => {
      try {
        const result = await getProgressAction(analysis.id);
        if (!result.found || !result.progress) return;

        const p = result.progress;
        const updates: Partial<ArtifactAnalysis> = {};

        if (p.step) updates.currentStep = p.step as any;
        if (p.completedResponses !== undefined) updates.completedResponses = p.completedResponses;
        if (p.totalResponses !== undefined) updates.totalResponses = p.totalResponses;

        if (Object.keys(updates).length > 0) {
          useAnalysisStore.getState().updateAnalysis(analysis.id, updates);
        }

        if (p.hasCompleted) {
          clearInterval(interval);
          const result2 = await getAnalysisResultAction(analysis.id);
          if (result2.found && result2.analyses && result2.analyses.length > 0) {
            useAnalysisStore.getState().markComplete(analysis.id, result2.analyses, result2.synthesis, result2.artifactProfile);
          }
        }

        if (p.error) {
          clearInterval(interval);
          useAnalysisStore.getState().markError(analysis.id, p.error);
        }
      } catch {
        // Poller error — retry on next interval
      }
    }, 3000);

    return () => clearInterval(interval);
  }, [isHydrated, analysis?.id, analysis?.status])

  if (!isHydrated) {
    return (
      <div className="flex flex-col gap-8 w-full h-full animate-in fade-in duration-500">
        <div className="flex items-center gap-4">
          <span className="text-sm text-muted-foreground">← Analyses</span>
        </div>
        <div className="flex items-center justify-center py-32">
          <p className="text-base text-muted-foreground">Loading analysis...</p>
        </div>
      </div>
    )
  }

  if (!analysis) {
    return (
      <div className="flex flex-col items-center justify-center py-32 text-center">
        <XCircleIcon className="h-12 w-12 text-muted-foreground mb-4" />
        <h2 className="text-xl font-semibold tracking-tight mb-2">Analysis not found</h2>
        <p className="text-base text-muted-foreground mb-6">This analysis may have been removed or never existed.</p>
        <button
          onClick={() => router.push('/dashboard/analyses')}
          className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-6 text-sm font-semibold text-primary-foreground hover:bg-primary/90"
        >
          Back to Analyses
        </button>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-10 w-full h-full animate-in fade-in duration-500">
      {/* Header */}
      <div className="flex items-center gap-4">
        <button
          onClick={() => router.push('/dashboard/analyses')}
          className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground transition-colors"
        >
          <ArrowLeftIcon className="h-4 w-4" />
          Analyses
        </button>
      </div>

      {/* Title area */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-border/40 pb-6">
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <InlineRenamable
              value={analysis.name}
              onRename={(name) => updateAnalysis(analysis.id, { name })}
              className="text-3xl font-semibold tracking-tight flex-1"
            />
            <StatusBadge status={analysis.status} />
          </div>
          <p className="text-sm text-muted-foreground">
            {analysisSourceLabel(analysis) ?? analysis.url} · {analysis.personaCount} personas
            {analysis.batchName && ` · Batch: ${analysis.batchName}`}
            {analysis.createdAt && (
              <>
                {' · Started '}
                <span className="font-mono tabular-nums">{new Date(analysis.createdAt).toLocaleString()}</span>
              </>
            )}
          </p>
          {analysis.error && (
            <p className="text-sm text-destructive font-medium bg-destructive/10 p-3 rounded-md mt-2">{analysis.error}</p>
          )}
        </div>

        {analysis.status === 'COMPLETED' && (
          <div className="flex items-center gap-3 self-start lg:self-auto">
            <button
              onClick={handleExportPdf}
              disabled={isExporting}
              className="inline-flex h-9 items-center justify-center gap-2 rounded-md bg-secondary px-4 text-sm font-medium text-secondary-foreground transition-colors hover:bg-secondary/80 disabled:opacity-50 disabled:cursor-not-allowed border border-border/60 shadow-xs"
            >
              {isExporting ? (
                <Loader2Icon className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <DownloadIcon className="h-3.5 w-3.5" />
              )}
              {isExporting ? 'Generating PDF...' : 'Download PDF Report'}
            </button>
            <button
              onClick={handleCopyShareLink}
              disabled={isSharing}
              className="inline-flex h-9 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed shadow-xs"
            >
              {isSharing ? (
                <Loader2Icon className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <LinkIcon className="h-3.5 w-3.5" />
              )}
              {isSharing ? 'Building link...' : 'Copy share link'}
            </button>
          </div>
        )}
      </div>

      {/* Content */}
      {analysis.status === 'IN_PROGRESS' ? (
        <InProgressView analysis={analysis} />
      ) : analysis.status === 'COMPLETED' ? (
        <CompletedReport analysis={analysis} />
      ) : (
        <div className="flex flex-col items-center justify-center py-16 text-center">
          <p className="text-muted-foreground">Analysis was {analysis.status.toLowerCase()}.</p>
          <button
            onClick={() => router.push('/dashboard')}
            className="mt-4 inline-flex h-10 items-center justify-center rounded-md bg-primary px-6 text-sm font-semibold text-primary-foreground hover:bg-primary/90"
          >
            Run New Analysis
          </button>
          {analysis.status === 'ERROR' && (
            <FeedbackButton
              label="Report this error"
              defaultMessage={analysis.error ?? ''}
              context={{ error: analysis.error, runId: analysis.id }}
              variant="outline"
              className="mt-3"
            />
          )}
        </div>
      )}
    </div>
  )
}


function StatusBadge({ status }: { status: string }) {
  const config: Record<string, { label: string; class: string; icon: typeof ClockIcon }> = {
    IN_PROGRESS: { label: 'In Progress', class: 'text-blue-500 bg-blue-500/10 border-blue-500/20', icon: ClockIcon },
    COMPLETED: { label: 'Completed', class: 'text-green-500 bg-green-500/10 border-green-500/20', icon: CheckCircleIcon },
    ERROR: { label: 'Error', class: 'text-destructive bg-destructive/10 border-destructive/20', icon: XCircleIcon },
    CANCELLED: { label: 'Cancelled', class: 'text-muted-foreground bg-muted/30 border-muted/40', icon: XCircleIcon },
  }
  const c = config[status] || config.CANCELLED
  const Icon = c.icon
  return (
    <span className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium border ${c.class}`}>
      <Icon className="h-3.5 w-3.5" />
      {c.label}
      {status === 'IN_PROGRESS' && <span className="h-1.5 w-1.5 rounded-full bg-current animate-pulse" />}
    </span>
  )
}

function InProgressView({ analysis }: { analysis: ArtifactAnalysis }) {
  const currentStep = getCurrentStep(analysis.currentStep)
  const total = analysis.totalResponses ?? analysis.personaCount
  const completed = analysis.completedResponses ?? 0
  const percent = total > 0 ? Math.round((completed / total) * 100) : 0

  const statusText =
    analysis.currentStep === 'INTAKE'
      ? 'Loading the artifact'
      : analysis.currentStep === 'ANALYZING'
        ? 'Simulating persona responses'
        : 'Initializing'
  const isTextRun = analysisInputKind(analysis) === 'text'

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
      <Card>
        <CardHeader>
          <CardTitle>Run progress</CardTitle>
          <CardDescription>{statusText}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-6">
          <StepIndicator steps={ANALYSIS_STEPS} currentStep={currentStep} />
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="micro-label text-muted-foreground">
                Responses
              </span>
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {completed}/{total}
              </span>
            </div>
            <Progress value={percent} className="h-1.5" />
          </div>
        </CardContent>
      </Card>

      {isTextRun ? (
        <SourceCard analysis={analysis} />
      ) : (
      <Card className="overflow-hidden">
        <CardHeader className="border-b">
          <CardTitle>Agent view</CardTitle>
          <CardDescription>What the simulated user sees right now</CardDescription>
        </CardHeader>
        <CardContent>
          {analysis.screenshot ? (
            <div className="overflow-hidden rounded-md bg-muted/30">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={`data:image/jpeg;base64,${analysis.screenshot}`}
                alt="Live agent view"
                className="aspect-video w-full object-cover object-top"
              />
            </div>
          ) : (
            <div className="flex aspect-video w-full items-center justify-center rounded-md bg-muted/20">
              <span className="text-base text-muted-foreground">Waiting for the first capture…</span>
            </div>
          )}
        </CardContent>
      </Card>
      )}
    </div>
  )
}

function parseStructuredThoughts(thoughts: string): {
  good: string | null;
  bad: string | null;
  dealbreaker: string | null;
  remaining: string;
} {
  const parts = {
    good: null as string | null,
    bad: null as string | null,
    dealbreaker: null as string | null,
    remaining: thoughts,
  };

  const goodMatch = thoughts.match(/\[The Good\]([\s\S]*?)(?=\[The Bad\]|\[The Dealbreaker\]|$)/);
  const badMatch = thoughts.match(/\[The Bad\]([\s\S]*?)(?=\[The Good\]|\[The Dealbreaker\]|$)/);
  const dealbreakerMatch = thoughts.match(/\[The Dealbreaker\]([\s\S]*?)(?=\[The Good\]|\[The Bad\]|$)/);

  if (goodMatch) {
    parts.good = goodMatch[1].trim();
    parts.remaining = parts.remaining.replace(goodMatch[0], '').trim();
  }
  if (badMatch) {
    parts.bad = badMatch[1].trim();
    parts.remaining = parts.remaining.replace(badMatch[0], '').trim();
  }
  if (dealbreakerMatch) {
    parts.dealbreaker = dealbreakerMatch[1].trim();
    parts.remaining = parts.remaining.replace(dealbreakerMatch[0], '').trim();
  }

  parts.remaining = parts.remaining.replace(/\[The Good\]|\[The Bad\]|\[The Dealbreaker\]/g, '').trim();

  return parts;
}
