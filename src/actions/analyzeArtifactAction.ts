"use server";
import { createStreamableValue, type StreamableValue } from "@ai-sdk/rsc";
import { AnalyzeArtifactUseCase } from "@/application/usecases/AnalyzeArtifactUseCase";
import { ArtifactIntakeAdapter } from "@/infrastructure/adapters/ArtifactIntakeAdapter";
import type { ArtifactInput } from "@/domain/entities/ArtifactInput";
import { validateTextArtifact } from "@/domain/entities/ArtifactIntakeLimits";
import { RemotePlaywrightAdapter } from "@/infrastructure/adapters/RemotePlaywrightAdapter";
import { Persona } from "@/domain/entities/Persona";
import { isCompletedPersonaResponse } from "@/domain/entities/PersonaResponse";
import type { ArtifactSynthesis } from "@/domain/entities/ArtifactSynthesis";
import { LlmServiceImpl } from "@/infrastructure/adapters/LlmServiceImpl";
import { cancellationManager } from "@/infrastructure/RequestCancellationManager";
import { AnalysisLogger } from "@/infrastructure/AnalysisLogger";
import { analysisResultStore } from "@/infrastructure/AnalysisResultStore";
import { storeProgress, storeCompleted } from "./getProgress";
import { shouldRunLocally } from "@/infrastructure/config";
import { vpsFetchRaw } from "./vpsClient";
import { SynthesizeArtifactResultsUseCase } from "@/application/usecases/SynthesizeArtifactResultsUseCase";
import { BuildClaimLedgerUseCase, ClaimSupportUnavailableError } from "@/application/usecases/BuildClaimLedgerUseCase";
import { buildSynthesisPlan } from "@/application/synthesis/plan";
import { createRateLimiter, checkRateLimit } from "./rateLimiter";

type AnalysisStreamValue = {
    step: string;
    requestId?: string;
    error?: string;
    [key: string]: unknown;
};

const auditRateLimiter = createRateLimiter('audit');

const rawPersonaTokenLimit = parseInt(process.env.PERSONA_TOKEN_LIMIT || '2000', 10);
const PERSONA_TOKEN_LIMIT = Number.isFinite(rawPersonaTokenLimit) && rawPersonaTokenLimit > 0
    ? rawPersonaTokenLimit
    : 2000;

/**
 * Runs a full artifact analysis. Resolves the run id without waiting: local
 * mode streams progress to DONE via `streamData`; remote mode returns
 * `streamData` undefined (poll getProgressAction/getAnalysisResultAction).
 */
export async function analyzeArtifactAction(
    input: ArtifactInput,
    personas: Persona[],
    businessGoal: string,
    researchQuestion: string,
    requestId?: string,
) {
    // The form validates first; this rejects a hand-crafted call before any
    // run state is created, on both the local and the VPS path. The rejection
    // travels through the action's own ERROR channel rather than as a thrown
    // error: Next redacts thrown action errors in production, which would
    // replace the trim instruction with an opaque digest.
    if (input.type === "text") {
        const textProblem = validateTextArtifact(input);
        if (textProblem) {
            const id = requestId || `analysis-${Date.now()}`;
            const stream = createStreamableValue<AnalysisStreamValue>({ step: "STARTING", requestId: id });
            stream.done({ step: "ERROR", error: textProblem, requestId: id });
            return { streamData: stream.value, requestId: id };
        }
    }

    if (shouldRunLocally()) {
        return runLocally(input, personas, businessGoal, researchQuestion, requestId);
    }
    return runRemote(input, personas, businessGoal, researchQuestion, requestId);
}

async function runLocally(
    input: ArtifactInput,
    personas: Persona[],
    businessGoal: string,
    researchQuestion: string,
    requestId?: string,
) {
    const id = requestId || `analysis-${Date.now()}`;
    const actionStartTime = Date.now();

    const log = AnalysisLogger.forRun(id);
    await log.init();
    log.info("analyzeArtifactAction", "=== ACTION START ===", {
        inputType: input.type,
        personaCount: personas.length,
        personaNames: personas.map((p) => p.name),
        businessGoal,
        researchQuestion,
        requestId: id,
    });

    const abortController = cancellationManager.createRequest(id);
    const abortSignal = abortController.signal;
    const stream = createStreamableValue<AnalysisStreamValue>({ step: "STARTING", requestId: id });

    personas.forEach((p, i) => {
        log.info("analyzeArtifactAction", `Persona[${i}]`, {
            id: p.id, name: p.name, occupation: p.occupation,
        });
    });

    const rateLimit = await checkRateLimit(auditRateLimiter);
    if (!rateLimit.allowed) {
        log.warn("analyzeArtifactAction", "Rate limit exceeded", { retryAfter: rateLimit.retryAfterSeconds });
        stream.done({ step: "ERROR", error: `Rate limit exceeded. Try again in ${rateLimit.retryAfterSeconds} seconds.`, requestId: id });
        await log.close();
        AnalysisLogger.removeRun(id);
        return { streamData: stream.value, requestId: id };
    }

    (async () => {
        try {
            if (abortSignal.aborted) {
                stream.done({ step: "CANCELLED", requestId: id });
                return;
            }

            log.info("analyzeArtifactAction", "Instantiating dependencies...");
                const llmService = LlmServiceImpl.createFromEnv("openrouter");
            const intakeAdapter = new ArtifactIntakeAdapter(() => RemotePlaywrightAdapter.createFromEnv(), llmService);
            const useCase = new AnalyzeArtifactUseCase(intakeAdapter, llmService);

            log.info("analyzeArtifactAction", "Calling useCase.execute()...");

            const { responses, profile } = await useCase.execute(
                input,
                personas,
                businessGoal,
                researchQuestion,
                (progress) => {
                    if (!abortSignal.aborted) {
                        if (progress.step || progress.completedCount !== undefined) {
                            storeProgress(id, {
                                step: progress.step,
                                completedResponses: progress.completedCount,
                                totalResponses: personas.length,
                                title: progress.title,
                            });
                        }
                        try { stream.update({ ...progress, requestId: id }); } catch { /* stream may already be closed */ }
                        log.trace("analyzeArtifactAction", "Progress update", {
                            step: progress.step,
                            personaName: progress.personaName,
                            completedCount: progress.completedCount,
                        });
                    }
                },
                abortSignal,
                { tokenLimit: PERSONA_TOKEN_LIMIT, runId: id },
            );

            log.info("analyzeArtifactAction", `useCase.execute() completed with ${responses.length} responses`);

            if (!abortSignal.aborted) {
                // Generate cross-persona synthesis
                let synthesis: ArtifactSynthesis | null = null;
                const completedResponses = responses.filter(isCompletedPersonaResponse);
                const failedCount = responses.length - completedResponses.length;

                try {
                    if (completedResponses.length === 0) {
                        log.warn("analyzeArtifactAction", "No completed responses — skipping synthesis");
                    } else {
                        const ledger = await new BuildClaimLedgerUseCase(llmService).execute(
                            completedResponses,
                            { runId: id, failedCount, totalPersonaCount: responses.length },
                        );
                        const plan = buildSynthesisPlan({
                            researchQuestion,
                            ledger,
                            profile,
                            personaNames: completedResponses.map((r) => r.personaProfile?.name ?? "Unnamed persona"),
                        });
                        synthesis = await new SynthesizeArtifactResultsUseCase(llmService).execute(plan, { runId: id });
                    }
                } catch (synthErr) {
                    if ((synthErr as Error)?.name === ClaimSupportUnavailableError.name) {
                        const errMsg = (synthErr as Error).message;
                        log.error("analyzeArtifactAction", "Claim support gate unavailable — failing the run", { error: errMsg });
                        analysisResultStore.saveError(id, errMsg);
                        storeProgress(id, { error: errMsg });
                        stream.done({ step: "ERROR", error: errMsg, requestId: id });
                        return;
                    }
                    log.warn("analyzeArtifactAction", "Synthesis generation failed, proceeding without", {
                        error: String(synthErr),
                    });
                }

                analysisResultStore.save(id, responses, synthesis ?? undefined, profile);
                storeCompleted(id);
                stream.done({
                    step: "DONE",
                    analyses: responses,
                    synthesis,
                    artifactProfile: profile,
                    requestId: id,
                });
            } else {
                analysisResultStore.saveError(id, 'Request was cancelled');
                stream.done({ step: "CANCELLED", requestId: id });
            }
        } catch (error) {
            if (abortSignal.aborted) {
                analysisResultStore.saveError(id, 'Request was cancelled');
                try { stream.done({ step: "CANCELLED", requestId: id }); } catch { /* stream may already be closed */ }
            } else {
                const errMsg = (error as Error).message;
                log.error("analyzeArtifactAction", "Error analyzing artifact", { error: errMsg });
                analysisResultStore.saveError(id, errMsg);
                storeProgress(id, { error: errMsg });
                try { stream.done({ step: "ERROR", error: errMsg, requestId: id }); } catch { /* stream may already be closed */ }
            }
        } finally {
            log.info("analyzeArtifactAction", `=== ACTION END (${Date.now() - actionStartTime}ms) ===`);
            cancellationManager.clearRequest(id);
            await log.close();
            AnalysisLogger.removeRun(id);
        }
    })();

    return { streamData: stream.value, requestId: id };
}

async function runRemote(
    input: ArtifactInput,
    personas: Persona[],
    businessGoal: string,
    researchQuestion: string,
    requestId?: string,
) {
    const id = requestId || `analysis-${Date.now()}`;
    try {
        const res = await vpsFetchRaw(
            "analyze",
            {
                input,
                personas,
                businessGoal,
                researchQuestion,
                runId: id,
            },
            { timeoutMs: 15000 },
        );
        if (!res.ok) {
            const errBody = await res.text().catch(() => res.statusText);
            throw new Error(`Analysis service failed (${res.status}): ${errBody}`);
        }
        const data = await res.json();
        // NOTE: the VPS stores the run under ITS OWN runId when the request
        // omits one — we pass ours through so the client's polling key matches.
        // SAFETY: remote mode has no stream; callers detect remote mode by the falsy streamData.
        return { streamData: undefined as unknown as StreamableValue, requestId: data.runId };
    } catch (error) {
        // Return the failure on the action's ERROR channel. Throwing here makes
        // Next replace the message with "An unexpected response was received
        // from the server." when the server action call itself fails.
        const message = (error as Error).message || "Failed to start the analysis.";
        console.error("[analyzeArtifactAction] Remote start failed:", error);
        const stream = createStreamableValue<AnalysisStreamValue>({
            step: "ERROR",
            error: message,
            requestId: id,
        });
        stream.done({ step: "ERROR", error: message, requestId: id });
        return { streamData: stream.value, requestId: id };
    }
}
