// VPS-backend endpoint: called by server actions, not the browser.
// Streams a persona chat reply as plain text deltas. The caller accumulates
// them; sending full snapshots made the caller duplicate the reply.

import { NextRequest } from "next/server";
import { LlmServiceImpl } from "@/infrastructure/adapters/LlmServiceImpl";

export async function POST(req: NextRequest) {
  const { persona, analysis, message, history } = await req.json();

  const llmService = LlmServiceImpl.createFromEnv("openrouter");
  const responseStream = llmService.chatWithPersonaStream(
    persona,
    analysis || null,
    message,
    history,
  );

  const encoder = new TextEncoder();
  const readableStream = new ReadableStream({
    async start(controller) {
      try {
        for await (const chunk of responseStream) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      } catch (error) {
        console.error("[chat-with-persona] Stream error:", error);
        // Signal a failed stream instead of writing an error object into the
        // text body; the caller would render that JSON as chat text.
        controller.error(error);
      }
    },
  });

  return new Response(readableStream, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}
