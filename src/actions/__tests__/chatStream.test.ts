import { describe, it, expect, vi, beforeEach } from "vitest";

const rsc = vi.hoisted(() => ({
  update: vi.fn(),
  done: vi.fn(),
  value: { stream: true },
}));

vi.mock("@ai-sdk/rsc", () => ({
  createStreamableValue: vi.fn(() => ({
    value: rsc.value,
    update: rsc.update,
    done: rsc.done,
  })),
}));

import { accumulateText, streamChatReply } from "../chatStream";

function pieces(items: string[]): AsyncGenerator<string> {
  return (async function* () {
    for (const item of items) yield item;
  })();
}

describe("accumulateText", () => {
  it("yields the full reply after each delta", async () => {
    const snapshots: string[] = [];
    for await (const text of accumulateText(pieces(["Hello", " world"]))) {
      snapshots.push(text);
    }
    expect(snapshots).toEqual(["Hello", "Hello world"]);
  });
});

describe("streamChatReply", () => {
  beforeEach(() => vi.clearAllMocks());

  it("forwards each snapshot and ends with the last reply", async () => {
    const result = streamChatReply(
      () => pieces(["A", "AB"]),
      "chatAction",
    );

    expect(result.streamData).toBe(rsc.value);
    await vi.waitFor(() => expect(rsc.done).toHaveBeenCalled());
    expect(rsc.update).toHaveBeenNthCalledWith(1, "A");
    expect(rsc.update).toHaveBeenNthCalledWith(2, "AB");
    expect(rsc.done).toHaveBeenCalledWith("AB");
  });

  it("ends the stream with an ERROR frame when the producer throws", async () => {
    streamChatReply(
      () =>
        (async function* () {
          yield "partial";
          throw new Error("terminated");
        })(),
      "chatAction",
    );

    await vi.waitFor(() => expect(rsc.done).toHaveBeenCalled());
    expect(rsc.done).toHaveBeenCalledWith({
      step: "ERROR",
      error: "terminated",
    });
  });
});
