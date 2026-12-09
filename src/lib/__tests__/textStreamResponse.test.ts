import { describe, it, expect, vi } from "vitest";
import { textStreamResponse } from "../textStreamResponse";

async function collect(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) return text;
    text += decoder.decode(value, { stream: true });
  }
}

async function* from(pieces: string[]): AsyncGenerator<string> {
  for (const piece of pieces) yield piece;
}

describe("textStreamResponse", () => {
  it("sends every piece in order as plain text", async () => {
    const res = textStreamResponse(from(["Hello", " ", "world"]));

    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    await expect(collect(res.body!)).resolves.toBe("Hello world");
  });

  it("passes a producer error to onError and fails the body", async () => {
    const onError = vi.fn();
    const source = (async function* () {
      yield "partial";
      throw new Error("terminated");
    })();

    const res = textStreamResponse(source, onError);

    await expect(collect(res.body!)).rejects.toThrow("terminated");
    expect(onError).toHaveBeenCalledWith(new Error("terminated"));
  });
});
