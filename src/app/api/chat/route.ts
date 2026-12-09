import { LlmServiceImpl } from "@/infrastructure/adapters/LlmServiceImpl";
import { textStreamResponse } from "@/lib/textStreamResponse";

// POST /api/chat — streams a persona chat reply as incremental plain-text
// chunks (text/plain, not JSON). The last entry of `messages` is the prompt;
// earlier entries are history.
export async function POST(req: Request) {
    try {
      const { messages, personaContext } = await req.json();
      const persona = typeof personaContext === 'string' ? JSON.parse(personaContext) : personaContext;

      const lastMessage = messages[messages.length - 1];
      const history = messages.slice(0, messages.length - 1);

      const llmService = LlmServiceImpl.createFromEnv("openrouter");
      const stream = llmService.chatWithPersonaStream(persona, null, lastMessage.content, history);

      return textStreamResponse(stream);
    } catch (error) {
      console.error("Chat API Error:", error);
      return new Response(JSON.stringify({ error: (error as Error).message }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }
}
