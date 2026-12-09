/**
 * Wraps an async iterable of text pieces in a `text/plain` HTTP response.
 *
 * Each piece is encoded and sent as it arrives, so the caller decides whether
 * the pieces are deltas or accumulated snapshots. If the producer throws, the
 * response body fails with that error instead of writing an error payload
 * into the text: a chat bubble would otherwise render the raw error frame as
 * if the model had said it.
 *
 * @param source text pieces in order
 * @param onError called once with the producer's error before the body fails
 */
export function textStreamResponse(
  source: AsyncIterable<string>,
  onError?: (error: unknown) => void,
): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const piece of source) {
          controller.enqueue(encoder.encode(piece));
        }
        controller.close();
      } catch (error) {
        onError?.(error);
        controller.error(error);
      }
    },
  });

  return new Response(body, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}
