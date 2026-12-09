import { createStreamableValue } from "@ai-sdk/rsc";

/** A chat reply stream: accumulated text, or one terminal error frame. */
export type ChatStreamValue = string | { step: string; error: string };

/**
 * Turns a stream of reply deltas into a stream of accumulated snapshots.
 * `createStreamableValue().update` expects the full reply after each read, not
 * the newest delta.
 */
export async function* accumulateText(
  deltas: AsyncIterable<string>,
): AsyncGenerator<string> {
  let full = "";
  for await (const delta of deltas) {
    full += delta;
    yield full;
  }
}

/**
 * Runs a chat producer and gives its reply a `streamableValue`.
 *
 * `produce` yields the full reply so far after each read; the helper forwards
 * each snapshot and ends the stream with the last one. A producer error ends
 * the stream as `{ step: "ERROR" }` with the error message, so both the local
 * and remote paths report failure the same way.
 */
export function streamChatReply(
  produce: () => AsyncIterable<string>,
  logLabel: string,
) {
  const stream = createStreamableValue<ChatStreamValue>("");

  (async () => {
    try {
      let latest = "";
      for await (const text of produce()) {
        latest = text;
        stream.update(text);
      }
      stream.done(latest);
    } catch (error) {
      console.error(`Error in ${logLabel}:`, error);
      stream.done({ step: "ERROR", error: (error as Error).message });
    }
  })();

  return { streamData: stream.value };
}
