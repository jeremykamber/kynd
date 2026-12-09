"use server"

import { LlmServiceImpl } from "@/infrastructure/adapters/LlmServiceImpl";
import type { Persona } from "@/domain/entities/Persona";
import type { ChatAnalysisContext } from "@/domain/ports/LlmServicePort";

import { shouldRunLocally } from "@/infrastructure/config";
import { accumulateText, streamChatReply } from "./chatStream";
import { readVpsTextStream, vpsFetchRaw } from "./vpsClient";

function runLocally(
  persona: Persona,
  analysis: ChatAnalysisContext,
  message: string,
  history: { role: 'user' | 'assistant', content: string }[]
) {
  return streamChatReply(async function* () {
    const llmService = LlmServiceImpl.createFromEnv("openrouter");
    yield* accumulateText(
      llmService.chatWithPersonaStream(persona, analysis, message, history),
    );
  }, "chatWithPersonaAction");
}

function runRemote(
  persona: Persona,
  analysis: ChatAnalysisContext,
  message: string,
  history: { role: 'user' | 'assistant', content: string }[]
) {
  return streamChatReply(async function* () {
    const res = await vpsFetchRaw("chat-with-persona", { persona, analysis, message, history });

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }

    yield* readVpsTextStream(res);
  }, "remote chatWithPersona");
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
