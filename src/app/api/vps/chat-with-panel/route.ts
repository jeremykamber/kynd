// VPS-backend endpoint: called by server actions, not the browser.
// Streams a panel chat reply as plain text deltas. The caller accumulates
// them; sending full snapshots made the caller duplicate the reply.

import { NextRequest } from "next/server";
import { LlmServiceImpl } from "@/infrastructure/adapters/LlmServiceImpl";
import { textStreamResponse } from "@/lib/textStreamResponse";

export async function POST(req: NextRequest) {
  const { responses, synthesis, message, history } = await req.json();

  const llmService = LlmServiceImpl.createFromEnv("openrouter");
  const responseStream = llmService.chatWithPanelStream(
    responses ?? [],
    synthesis || null,
    message,
    history ?? [],
  );

  return textStreamResponse(responseStream, (error) =>
    console.error("[chat-with-panel] Stream error:", error),
  );
}
