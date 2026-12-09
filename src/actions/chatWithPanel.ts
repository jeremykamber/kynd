"use server"

import { LlmServiceImpl } from "@/infrastructure/adapters/LlmServiceImpl";
import type { PersonaResponse } from "@/domain/entities/PersonaResponse";
import type { ArtifactSynthesis } from "@/domain/entities/ArtifactSynthesis";

import { shouldRunLocally } from "@/infrastructure/config";
import { accumulateText, streamChatReply } from "./chatStream";
import { readVpsTextStream, vpsFetchRaw } from "./vpsClient";

interface ChatHistoryEntry {
  role: 'user' | 'assistant'
  content: string
}

function runLocally(
  responses: PersonaResponse[],
  synthesis: ArtifactSynthesis | null,
  message: string,
  history: ChatHistoryEntry[],
) {
  return streamChatReply(async function* () {
    const llmService = LlmServiceImpl.createFromEnv("openrouter");
    yield* accumulateText(
      llmService.chatWithPanelStream(responses, synthesis, message, history),
    );
  }, "chatWithPanelAction");
}

function runRemote(
  responses: PersonaResponse[],
  synthesis: ArtifactSynthesis | null,
  message: string,
  history: ChatHistoryEntry[],
) {
  return streamChatReply(async function* () {
    const res = await vpsFetchRaw("chat-with-panel", { responses, synthesis, message, history });

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }

    yield* readVpsTextStream(res);
  }, "remote chatWithPanel");
}

/**
 * Streams a panel answer grounded in every persona's response + the
 * synthesis. `streamData` streams the accumulated text ending as the full
 * reply or `{ step: "ERROR" }`; local runs in-process, remote pipes the VPS.
 */
export async function chatWithPanelAction(
  responses: PersonaResponse[],
  synthesis: ArtifactSynthesis | null,
  message: string,
  history: ChatHistoryEntry[],
) {
  if (shouldRunLocally()) return runLocally(responses, synthesis, message, history);
  return runRemote(responses, synthesis, message, history);
}
