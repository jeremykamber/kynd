'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Loader2Icon } from 'lucide-react'
import { analysisSourceLabel } from '@/domain/entities/ArtifactAnalysis'
import { decodeShare, isRenderable, type SharePayload } from '@/lib/shareReport'
import { CompletedReport } from '@/ui/dashboard/components/report/CompletedReport'

type Decoded =
  | { status: 'decoding' }
  | { status: 'ok'; payload: SharePayload }
  | { status: 'unreadable' }

/**
 * The three states of a share link, and nothing else: while the payload
 * decodes, the report itself, or one plain sentence for a link that cannot be
 * rendered. A bare `/share`, a truncated link and a link from an older payload
 * version all land on the same sentence on purpose — the reader cannot act on
 * the difference, and telling them "corrupt" invites a support question.
 */
export function ReportShareShell({
  state,
  fragment,
}: {
  state: 'decoding' | 'ready'
  fragment?: string
}) {
  const [decoded, setDecoded] = useState<Decoded>({ status: 'decoding' })

  useEffect(() => {
    if (state !== 'ready' || fragment === undefined) return
    let active = true
    decodeShare(fragment).then((payload) => {
      if (!active) return
      setDecoded(isRenderable(payload) ? { status: 'ok', payload } : { status: 'unreadable' })
    })
    return () => {
      active = false
    }
  }, [state, fragment])

  if (state === 'decoding' || decoded.status === 'decoding') {
    return (
      <main className="mx-auto flex w-full max-w-6xl flex-col items-center justify-center px-6 py-32 text-center md:px-8">
        <Loader2Icon className="mb-4 h-6 w-6 animate-spin text-muted-foreground" aria-hidden />
        <p className="text-base text-muted-foreground">Opening the report…</p>
      </main>
    )
  }

  if (decoded.status === 'unreadable') {
    return (
      <main className="mx-auto flex w-full max-w-6xl flex-col items-center justify-center px-6 py-32 text-center md:px-8">
        <h1 className="text-2xl font-semibold tracking-tight">This link is incomplete</h1>
        <p className="mt-3 max-w-prose text-base text-muted-foreground">
          It may have been cut short by the app it was pasted into, or it may come from an older
          version of Kynd. Ask the sender for a fresh link.
        </p>
        <Link href="/" className="mt-6 text-sm font-medium text-primary hover:underline">
          What is Kynd?
        </Link>
      </main>
    )
  }

  const { analysis } = decoded.payload

  return (
    <main className="mx-auto w-full max-w-6xl px-6 py-12 md:px-8">
      <header className="mb-10 flex flex-col gap-2 border-b border-border/40 pb-6">
        <span className="micro-label text-muted-foreground/70">Shared Kynd report</span>
        <h1 className="text-3xl font-semibold tracking-tight">{analysis.name}</h1>
        <p className="text-sm text-muted-foreground">
          {analysisSourceLabel(analysis) ?? analysis.url} · {analysis.personaCount} personas
          {analysis.createdAt && (
            <>
              {' · '}
              <span className="font-mono tabular-nums">
                {new Date(analysis.createdAt).toLocaleDateString()}
              </span>
            </>
          )}
        </p>
      </header>
      <CompletedReport analysis={analysis} interactive={false} />
    </main>
  )
}
