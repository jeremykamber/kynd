"use server";

import { createStreamableValue } from "@ai-sdk/rsc";
import { DebateAdapter } from "@/infrastructure/adapters/DebateAdapter";
import { DebatePromptCompiler } from "@/infrastructure/adapters/DebatePromptCompiler";
import { LlmServiceImpl } from "@/infrastructure/adapters/LlmServiceImpl";
import type { Persona } from "@/domain/entities/Persona";
import type { DebateStreamEvent } from "@/domain/entities/DebateRoom";
import { shouldRunLocally } from "@/infrastructure/config";
import { vpsFetchRaw } from "./vpsClient";

async function runLocally(
  proposal: string,
  participants: Persona[],
  totalRounds: number,
) {
  const stream = createStreamableValue<DebateStreamEvent>();

  (async () => {
    try {
      const llmService = LlmServiceImpl.createFromEnv("openrouter");
      const adapter = new DebateAdapter(llmService.runtime, new DebatePromptCompiler());

      for await (const event of adapter.executeDebate(proposal, participants, totalRounds)) {
        if (event.type === "debate_end" || event.type === "error") {
          stream.done(event);
          return;
        }
        stream.update(event);
      }
      stream.done({ type: "debate_end" } as DebateStreamEvent);
    } catch (error) {
      console.error("[debateAction] Fatal error:", error);
      stream.done({ type: "error", message: (error as Error).message } as DebateStreamEvent);
    }
  })();

  // SAFETY: createStreamableValue hands back an async iterable of the same
  // event type; the SDK types it as a generic stream value.
  // SAFETY: same as above — the SDK types the stream value generically.
  return { streamData: stream.value as unknown as AsyncIterable<DebateStreamEvent> };
}

async function runRemote(
  proposal: string,
  participants: Persona[],
  totalRounds: number,
) {
  const stream = createStreamableValue<DebateStreamEvent>();

  (async () => {
    try {
      const res = await vpsFetchRaw("debate", { proposal, participants, totalRounds });

      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        stream.done({ type: "error", message: err.error || `HTTP ${res.status}` } as DebateStreamEvent);
        return;
      }

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.startsWith("data: ")) {
            try {
              const event: DebateStreamEvent = JSON.parse(trimmed.slice(6));
              if (event.type === "debate_end" || event.type === "error") {
                stream.done(event);
                return;
              }
              stream.update(event);
            } catch { /* skip malformed SSE */ }
          }
        }
      }

      stream.done({ type: "debate_end" } as DebateStreamEvent);
    } catch (error) {
      console.error("[debateAction] Remote error:", error);
      stream.done({ type: "error", message: (error as Error).message } as DebateStreamEvent);
    }
  })();

  // SAFETY: createStreamableValue hands back an async iterable of the same
  // event type; the SDK types it as a generic stream value.
  return { streamData: stream.value as unknown as AsyncIterable<DebateStreamEvent> };
}

/**
 * Starts a multi-persona debate. Returns `streamData`, an async stream of
 * DebateStreamEvents ending in `debate_end` or `error`. Local mode drives the
 * DebateAdapter in-process; remote mode parses the VPS SSE response.
 */
export async function debateAction(
  proposal: string,
  participants: Persona[],
  totalRounds: number,
) {
  if (shouldRunLocally()) return runLocally(proposal, participants, totalRounds);
  return runRemote(proposal, participants, totalRounds);
}
