"use server"

import { LlmServiceImpl } from "@/infrastructure/adapters/LlmServiceImpl";
import type { Persona } from "@/domain/entities/Persona";
import type { ChatAnalysisContext } from "@/domain/ports/LlmServicePort";

import { createStreamableValue } from "@ai-sdk/rsc";

import { shouldRunLocally } from "@/infrastructure/config";

type ChatStreamValue = string | { step: string; error: string };
import { readVpsTextStream, vpsFetchRaw } from "./vpsClient";

async function runLocally(
  persona: Persona,
  analysis: ChatAnalysisContext,
  message: string,
  history: { role: 'user' | 'assistant', content: string }[]
) {
  const stream = createStreamableValue<ChatStreamValue>("");

  (async () => {
    try {
      const llmService = LlmServiceImpl.createFromEnv("openrouter");

      const responseStream = llmService.chatWithPersonaStream(persona, analysis, message, history);

      let fullText = "";
      for await (const chunk of responseStream) {
        fullText += chunk;
        stream.update(fullText);
      }

      stream.done(fullText);
    } catch (error) {
      console.error("Error in chatWithPersonaAction:", error);
      stream.done({ step: "ERROR", error: (error as Error).message });
    }
  })();

  return { streamData: stream.value };
}

async function runRemote(
  persona: Persona,
  analysis: ChatAnalysisContext,
  message: string,
  history: { role: 'user' | 'assistant', content: string }[]
) {
  const stream = createStreamableValue<ChatStreamValue>("");

  (async () => {
    try {
      const res = await vpsFetchRaw("chat-with-persona", { persona, analysis, message, history });

      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        stream.done({ step: "ERROR", error: err.error || `HTTP ${res.status}` });
        return;
      }

      let fullText = "";
      for await (const text of readVpsTextStream(res)) {
        fullText = text;
        stream.update(fullText);
      }

      stream.done(fullText);
    } catch (error) {
      console.error("Error in remote chatWithPersona:", error);
      stream.done({ step: "ERROR", error: (error as Error).message });
    }
  })();

  return { streamData: stream.value };
}

/**
 * Streams one persona's chat reply (grounded in the persona + analysis).
 * `streamData` is a stream of the accumulated text ending as the full reply
 * or `{ step: "ERROR" }`; local runs in-process, remote pipes the VPS.
 */
export async function chatWithPersonaAction(
  persona: Persona,
  analysis: ChatAnalysisContext,
  message: string,
  history: { role: 'user' | 'assistant', content: string }[]
) {
  if (shouldRunLocally()) return runLocally(persona, analysis, message, history);
  return runRemote(persona, analysis, message, history);
}
