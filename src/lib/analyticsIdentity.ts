/**
 * One stable random id per browser, shared by every analytics adapter.
 *
 * Without it every event would be its own anonymous visitor, and the funnel —
 * do they click, start, finish — could not be counted at all. A random opaque
 * string: no fingerprint, nothing derived from the user.
 *
 * `localStorage` can throw (private mode, a full quota, a blocked site). Then
 * the id is per page load, which is worse for counting but never breaks a
 * visitor's session.
 */
const DISTINCT_ID_KEY = 'kynd.analytics.distinct_id'

export function distinctId(): string {
  try {
    const existing = localStorage.getItem(DISTINCT_ID_KEY)
    if (existing) return existing
    const created =
      globalThis.crypto?.randomUUID?.() ?? `anon-${Date.now()}-${Math.random().toString(36).slice(2)}`
    localStorage.setItem(DISTINCT_ID_KEY, created)
    return created
  } catch {
    return `anon-${Date.now()}-${Math.random().toString(36).slice(2)}`
  }
}
