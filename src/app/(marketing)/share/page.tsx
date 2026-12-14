'use client'

import { useEffect, useState } from 'react'
import { ReportShareShell } from './ReportShareShell'

/**
 * /share#<payload> — a report someone sent, opened by a reader with no account.
 *
 * This has to be a client component and reads the payload only after mount:
 * the payload is in the URL fragment, and a fragment is never sent to the
 * server, so there is nothing to decode during SSR. That is the property the
 * whole feature rests on — no server ever sees the report.
 *
 * It lives under the (marketing) route group so a shared report gets the
 * public chrome and no app shell and no auth.
 */
export default function SharePage() {
  const [fragment, setFragment] = useState<string | null>(null)

  useEffect(() => {
    const read = () => setFragment(window.location.hash.replace(/^#/, ''))
    read()
    // A pasted link can change only the fragment while the page is already
    // open; without this the reader keeps looking at the previous report.
    window.addEventListener('hashchange', read)
    return () => window.removeEventListener('hashchange', read)
  }, [])

  // null until the effect has run: the fragment does not exist on the server,
  // so anything rendered before this is a guess.
  if (fragment === null) return <ReportShareShell state="decoding" />
  return <ReportShareShell state="ready" fragment={fragment} />
}
