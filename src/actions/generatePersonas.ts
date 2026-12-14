"use server";

import { GeneratePersonasUseCase } from "@/application/usecases/GeneratePersonasUseCase";
import { LlmServiceImpl } from "@/infrastructure/adapters/LlmServiceImpl";

import { createStreamableValue, type StreamableValue } from "@ai-sdk/rsc";

import { shouldRunLocally } from "@/infrastructure/config";
import { storeProgress, storeCompleted } from "@/actions/getProgress";
import { personaGenerationStore } from "@/infrastructure/PersonaGenerationStore";
import type { PersonaGenerationMode } from "@/domain/entities/PersonaProvenance";
import { createRateLimiter, checkRateLimit } from "./rateLimiter";
import { vpsPost } from "./vpsClient";

const personasRateLimiter = createRateLimiter('personas');

function generateRunId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

async function runLocally(personaDescription: string, count: number, mode?: PersonaGenerationMode) {
    const runId = generateRunId('persona');
    console.log(`generatePersonasAction called [runId=${runId}] mode=${mode ?? "default"}...`);
    const stream = createStreamableValue<unknown>({ step: "BRAINSTORMING_PERSONAS" });

    const rateLimit = await checkRateLimit(personasRateLimiter);
    if (!rateLimit.allowed) {
        stream.done({ step: "ERROR", error: `Rate limit exceeded. Try again in ${rateLimit.retryAfterSeconds} seconds.` });
        return { streamData: stream.value, runId };
    }

    await storeProgress(runId, { step: "BRAINSTORMING_PERSONAS" });

    (async () => {
        try {
            const llmService = LlmServiceImpl.createFromEnv("openrouter");
            const useCase = new GeneratePersonasUseCase(llmService);

            const personas = await useCase.execute(personaDescription, (progress) => {
                try { stream.update(progress); } catch { /* stream may already be closed */ }
                // Write to progressMap for polling consumers (toast)
                storeProgress(runId, {
                    step: progress.step,
                    streamingText: progress.streamingText,
                    personaName: progress.personaName,
                    completedCount: progress.completedCount,
                    totalCount: progress.totalCount,
                });
            }, count, undefined, mode);

            const finalPersonas = JSON.parse(JSON.stringify(personas));
            stream.done({ step: "DONE", personas: finalPersonas });
            personaGenerationStore.save(runId, finalPersonas);
            await storeCompleted(runId);
        } catch (error) {
            console.error("Error generating personas:", error);
            const msg = (error as Error).message;
            try { stream.done({ step: "ERROR", error: msg }); } catch { /* stream may already be closed */ }
            personaGenerationStore.saveError(runId, msg);
            await storeCompleted(runId, msg);
        }
    })();

    return { streamData: stream.value, runId };
}

async function runRemote(personaDescription: string, count: number, mode?: PersonaGenerationMode) {
    try {
        const data = await vpsPost<{ runId: string }>("generate-personas", { personaDescription, count, mode });
        // SAFETY: remote mode has no stream; callers detect remote mode by the falsy streamData.
        return { streamData: undefined as unknown as StreamableValue, runId: data.runId };
    } catch (error) {
        const message = (error as Error).message || "Failed to start persona generation.";
        console.error("[generatePersonasAction] Remote start failed:", error);
        const stream = createStreamableValue<unknown>({ step: "ERROR", error: message });
        stream.done({ step: "ERROR", error: message });
        // SAFETY: the value is a StreamableValue; the explicit cast narrows the unknown payload type for the caller.
        return { streamData: stream.value as unknown as StreamableValue, runId: undefined as string | undefined };
    }
}

/**
 * Generates personas from a description. Resolves the runId without waiting:
 * local mode streams progress via `streamData`; remote returns `streamData`
 * undefined (poll getPersonaGenerationResultAction).
 */
export async function generatePersonasAction(
    personaDescription: string,
    count: number = 5,
    mode?: PersonaGenerationMode,
) {
    if (shouldRunLocally()) return runLocally(personaDescription, count, mode);
    return runRemote(personaDescription, count, mode);
}
