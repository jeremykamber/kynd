import type { ArtifactAnalysis } from '@/domain/entities/ArtifactAnalysis'
import type { PersonaResponse } from '@/domain/entities/PersonaResponse'

/**
 * Shareable reports: a self-contained payload that carries a finished analysis
 * in a URL fragment, so a report can be sent to somebody who does not have an
 * account, with no server, no database and no stored copy.
 *
 * Why the fragment (`/share#<payload>`) rather than a query string: a fragment
 * is never sent to a server, so a shared report cannot land in an access log
 * or in Cloudflare's request logs. It is also why this needs no infrastructure
 * to ship.
 *
 * Why not a downloaded file: a file only shares a report with somebody who
 * already has Kynd and will re-upload it. The point is to send one to a
 * prospect. A link is a link; an attachment is a request for a signup.
 *
 * Size is the real constraint, and inputs are what make runs big: a measured
 * run was 656 KB, of which 594 KB was one 148 KB screenshot stored four times
 * (once as input, once per persona response). `toSharePayload` drops all of
 * it, because the report renders from the analysis, never from the input.
 *
 * `v` is the payload version. It exists so an old link can be diagnosed rather
 * than rendering as a blank page, and it may only change when the shape it
 * describes changes incompatibly.
 */
export const SHARE_PAYLOAD_VERSION = 1

/**
 * A report as it travels in a link: an `ArtifactAnalysis` with everything the
 * report does not render removed.
 */
export interface SharePayload {
  v: typeof SHARE_PAYLOAD_VERSION
  analysis: ArtifactAnalysis
}

/**
 * Groups of bytes too big to belong in a URL and too useless to a reader:
 * the artifact screenshot, the extracted artifact text, and each persona
 * response's own copy of the screenshot. `rawAnalysis` stays — the report
 * shows it in the think-aloud drawer, and it is the depth a reader came for.
 */
export function toSharePayload(analysis: ArtifactAnalysis): SharePayload {
  const responses = analysis.responses?.map((response) => {
    const { screenshotBase64: _screenshot, ...rest } = response
    return rest as PersonaResponse
  })

  const {
    screenshot: _artifactShot,
    text: _artifactText,
    streamingTexts: _streaming,
    error: _error,
    ...rest
  } = analysis

  return {
    v: SHARE_PAYLOAD_VERSION,
    analysis: { ...rest, responses },
  }
}

/** A payload is only renderable if it has responses or a synthesis to show. */
export function isRenderable(payload: SharePayload | null): payload is SharePayload {
  if (!payload) return false
  const { analysis } = payload
  // An empty `responses` array is not content: a run that produced none and no
  // synthesis has nothing to render, and sharing it would show a blank page.
  return !!analysis.responses?.length || !!analysis.synthesis
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/')
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

// `CompressionStream` is driven directly rather than through `Blob.stream`:
// Blob is the one browser global a non-browser test environment replaces with
// an implementation that lacks `.stream()`, and this must work in both.
async function pipe(
  transform: CompressionStream | DecompressionStream,
  bytes: Uint8Array
): Promise<Uint8Array> {
  // Start reading before writing, so the readable always has a consumer.
  const read = new Response(transform.readable).arrayBuffer()
  // Mark the read as handled for the case where writing throws below and the
  // read is never awaited: an unhandled rejection here would crash a caller
  // that is correctly treating a bad payload as `null`.
  read.catch(() => {})
  const writer = transform.writable.getWriter()
  try {
    // The DOM types want an ArrayBuffer-backed view; `Uint8Array` defaults to
    // `ArrayBufferLike`, which only differs in typing, never in the bytes.
    await writer.write(bytes as Uint8Array<ArrayBuffer>)
    await writer.close()
  } catch {
    // The transform rejected the input (a truncated gzip stream does). The
    // read below carries that same failure to the caller.
  }
  return new Uint8Array(await read)
}

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  return pipe(new CompressionStream('gzip'), bytes)
}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  return pipe(new DecompressionStream('gzip'), bytes)
}

/** Encodes a finished analysis into the fragment value of a share link. */
export async function encodeShare(analysis: ArtifactAnalysis): Promise<string> {
  const json = JSON.stringify(toSharePayload(analysis))
  const packed = await gzip(new TextEncoder().encode(json))
  return toBase64Url(packed)
}

/**
 * Decodes a fragment value back into a payload, or `null` for anything that is
 * not a readable report: a truncated link, a corrupt one, a version this build
 * cannot render, or the empty string when someone opens `/share` bare.
 */
export async function decodeShare(fragment: string): Promise<SharePayload | null> {
  if (!fragment) return null
  try {
    const json = new TextDecoder().decode(await gunzip(fromBase64Url(fragment)))
    const parsed: unknown = JSON.parse(json)
    if (!parsed || typeof parsed !== 'object') return null
    const candidate = parsed as Partial<SharePayload>
    if (candidate.v !== SHARE_PAYLOAD_VERSION) return null
    if (!candidate.analysis || typeof candidate.analysis !== 'object') return null
    return candidate as SharePayload
  } catch {
    return null
  }
}

/** The link a reader can paste. Relative, so it works on any host. */
export async function sharePath(analysis: ArtifactAnalysis): Promise<string> {
  return `/share#${await encodeShare(analysis)}`
}
