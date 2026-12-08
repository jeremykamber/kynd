import { describe, it, expect } from 'vitest'
import { readVpsTextStream } from '../vpsClient'

/**
 * The VPS chat routes send deltas. Callers need the full text after every
 * read, because `createStreamableValue().update` expects a snapshot.
 */
function responseFrom(chunks: string[]): Response {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
        controller.close()
      },
    }),
  )
}

describe('readVpsTextStream', () => {
  it('accumulates delta chunks into snapshots', async () => {
    const snapshots: string[] = []
    for await (const text of readVpsTextStream(
      responseFrom(['Hello', ' world', '!']),
    )) {
      snapshots.push(text)
    }

    expect(snapshots).toEqual(['Hello', 'Hello world', 'Hello world!'])
  })

  it('keeps a reasoning block ahead of the answer instead of duplicating it', async () => {
    let latest = ''
    for await (const text of readVpsTextStream(
      responseFrom([
        '<<REASONING>>weigh the evidence',
        '<</REASONING>>',
        'The cohort split.',
      ]),
    )) {
      latest = text
    }

    expect(latest).toBe(
      '<<REASONING>>weigh the evidence<</REASONING>>The cohort split.',
    )
  })

  it('decodes a multi-byte character split across reads', async () => {
    const bytes = new TextEncoder().encode('café')
    let latest = ''
    for await (const text of readVpsTextStream(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes.slice(0, 4))
            controller.enqueue(bytes.slice(4))
            controller.close()
          },
        }),
      ),
    )) {
      latest = text
    }

    expect(latest).toBe('café')
  })
})
