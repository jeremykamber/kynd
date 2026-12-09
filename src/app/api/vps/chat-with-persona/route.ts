// VPS-backend endpoint: called by server actions, not the browser.
// Streams a persona chat reply as plain text deltas. The caller accumulates
// them; sending full snapshots made the caller duplicate the reply.

import { NextRequest } from "next/server";
import { LlmServiceImpl } from "@/infrastructure/adapters/LlmServiceImpl";
import { textStreamResponse } from "@/lib/textStreamResponse";

export async function POST(req: NextRequest) {
  const { persona, analysis, message, history } = await req.json();

  const llmService = LlmServiceImpl.createFromEnv("openrouter");
  const responseStream = llmService.chatWithPersonaStream(
    persona,
    analysis || null,
    message,
    history,
  );

  return textStreamResponse(responseStream, (error) =>
    console.error("[chat-with-persona] Stream error:", error),
  );
}
