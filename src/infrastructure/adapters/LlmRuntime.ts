import OpenAI from "openai";
import pLimit from "p-limit";
import { createOpenAI, OpenAIProvider } from "@ai-sdk/openai";
import { AnalysisLogger } from "@/infrastructure/AnalysisLogger";

/**
 * The LLM transport: one OpenAI-compatible provider, the model ID behind each
 * call role, the shared concurrency limiter, the retry policy and the
 * request-level reasoning suppression hook.
 *
 * Sub-adapters build prompts and call {@link LlmRuntime} to execute them; they
 * never choose a model ID, a provider or a retry policy. Those decisions live
 * here, so changing the model family or the retry timing affects every caller
 * at once.
 */

/**
 * Which model backs a call. Callers pick a role, never an ID:
 * - `text` — the default analysis model.
 * - `smallText` — cheap structured/unstructured helper calls.
 * - `strategyProfile` — the strategy-mode profile call, pinned to its own
 *   snapshot (see {@link OpenAiLlmRuntime}'s model table).
 * - `vision` — image input.
 * - `scout` — cheap image reconnaissance.
 * - `extraction` — structured extraction from long text.
 * - `reasoning` — the hardest synthesis writes; the pro model on OpenRouter.
 */
export type LlmRole =
    | "text"
    | "smallText"
    | "strategyProfile"
    | "vision"
    | "scout"
    | "extraction"
    | "reasoning";

/** Per-call tuning. Everything is optional; the runtime owns the defaults. */
export interface CompletionOptions {
    /** Which model backs this call. Defaults to `text`. */
    role?: LlmRole;
    temperature?: number;
    max_tokens?: number | null;
    response_format?: { type: "json_object" | "text" };
    purpose?: string;
    runId?: string;
    /**
     * Disable chain-of-thought for this call even when the model's reasoning
     * is normally on (deepseek). Persona generation needs direct answers — CoT
     * burns the output budget and can return empty content on reasoning-heavy
     * calls.
     */
    disableReasoning?: boolean;
    /**
     * Cap the tokens spent on chain-of-thought while keeping it visible. An
     * uncapped reasoning pass can run past the provider's stream limit and
     * close the connection before the answer starts.
     */
    reasoningBudget?: number;
}

/**
 * The runtime surface the LLM sub-adapters use. Two execution methods plus the
 * two AI-SDK model accessors needed for structured output (`streamText` /
 * `streamObject`). Implementations own credentials, model choice and retry.
 */
export interface LlmRuntime {
    /** Runs one chat completion and returns its text content (empty on none). */
    createChatCompletion(
        messages: ChatMessage[],
        options?: CompletionOptions,
    ): Promise<string>;

    /**
     * Runs one streaming completion, yielding content deltas. Reasoning deltas
     * are collected and yielded as a single `<<REASONING>>…<</REASONING>>`
     * block before the first content delta.
     */
    createChatCompletionStream(
        messages: ChatMessage[],
        options?: CompletionOptions,
    ): AsyncIterable<string>;

    /** AI-SDK model for the chat-completions endpoint, by role. */
    chatModel(role: LlmRole): ReturnType<OpenAIProvider["chat"]>;

    /** AI-SDK model for the default `/responses` endpoint, by role. */
    responsesModel(role: LlmRole): ReturnType<OpenAIProvider>;
}

/** Model IDs for each role, as resolved from the environment. */
export interface LlmModelIds {
    text: string;
    smallText: string;
    strategyProfile: string;
    vision: string;
    scout: string;
    extraction: string;
}

/** Environment overrides for individual roles; unset roles keep the default. */
export type LlmModelOverrides = Partial<LlmModelIds>;

/**
 * Request field the OpenAI SDK type does not declare but the provider honours.
 */
type OpenAiRequestExtras = {
    reasoning?: { enabled: boolean; max_tokens?: number };
};

/**
 * A chat message as the transport sees it: a role and an opaque content payload
 * in the chat-completions dialect (text, or content parts such as an image URL).
 */
export interface ChatMessage {
    role: string;
    content?: unknown;
}

/** Reasoning fields the provider adds to a chat message. */
type ReasoningMessage = {
    reasoning?: string;
    reasoning_content?: string;
};

/** Reasoning fields the provider adds to a streamed chunk delta. */
type ReasoningDelta = OpenAI.Chat.ChatCompletionChunk.Choice.Delta &
    ReasoningMessage & {
        reasoning_details?: { text?: string }[];
    };

function shouldDisableThinkingForModel(model: string): boolean {
    return model.toLowerCase().includes("qwen");
}

/**
 * The AI SDK (@ai-sdk/openai) validates provider options against a fixed schema
 * and drops unknown request params, so `reasoning: { enabled: false }` cannot be
 * passed through streamObject. Injecting it at the fetch layer is the only way to
 * disable chain-of-thought on requests the SDK would otherwise build unmodified.
 *
 * This wrapper is also the single hook where OpenRouter-only request params can
 * be injected. The persona profile call (provider.chat → /chat/completions) gets
 * throughput-sorted, structured-output-guaranteed routing: OpenRouter's default
 * price-weighted routing sends deepseek to backends with 6x+ latency spread.
 */
function withReasoningDisabled(
    baseFetch: typeof fetch,
    shouldDisable: (model: string) => boolean,
): typeof fetch {
    return async (input, init) => {
        const url =
            typeof input === "string"
                ? input
                : input instanceof URL
                    ? input.href
                    : input instanceof Request
                        ? input.url
                        : "";
        if (
            init?.method === "POST" &&
            typeof init.body === "string" &&
            url.includes("/chat/completions")
        ) {
            try {
                const body = JSON.parse(init.body);
                const model = String(body?.model ?? "");
                // qwen (analysis) via the global rule; deepseek on chat
                // completions is the persona profile call — its CoT explodes
                // on the demanding schema prompt (8k+ reasoning tokens,
                // 90-400s). Everything else on /responses is untouched.
                if (shouldDisable(model) || model.includes("deepseek")) {
                    body.reasoning = { enabled: false };
                }
                init = { ...init, body: JSON.stringify(body) };
            } catch {
                // Leave non-JSON bodies untouched.
            }
        }
        return baseFetch(input, init);
    };
}

/** The OpenAI-compatible transport every LLM sub-adapter runs through. */
export class OpenAiLlmRuntime implements LlmRuntime {
    private static requestCount = 0;
    /**
     * Global cap on in-flight provider requests. Static on purpose: the limit
     * protects the provider account, not one runtime instance.
     */
    private static readonly limiter = pLimit(20);

    private static readonly OR_TEXT_MODEL = "deepseek/deepseek-v4.1-flash";
    private static readonly OR_SMALL_TEXT_MODEL = "deepseek/deepseek-v4.1-flash";
    /**
     * The strategy-mode profile call stays on the v4 snapshot on purpose. Its
     * verbatim contract requires every evidence quote to be a word-for-word
     * fragment of the ICP description — which is often a single line — and
     * v4.1 answers that by inventing quotes instead of omitting them, burning
     * all three attempts. v4-flash fabricates on attempt 1 too, but takes the
     * omit-rather-than-invent nudge on attempt 2. Verified against
     * `bun scripts/verify-output.ts persona` on a terse and a rich
     * description; revisit when a v4.1 snapshot honours the omission rule.
     */
    private static readonly OR_STRATEGY_PROFILE_MODEL = "deepseek/deepseek-v4-flash-0731";
    private static readonly OR_VISION_MODEL = "qwen/qwen3.7-flash";
    private static readonly OR_SCOUT_MODEL = "qwen/qwen3.7-flash";
    private static readonly OR_EXTRACTION_MODEL = "deepseek/deepseek-v4.1-flash";
    /** Reasoning role on OpenRouter: the pro model for the hardest writes. */
    private static readonly OR_REASONING_MODEL = "deepseek/deepseek-v4-pro";

    private static readonly OLLAMA_DEFAULT_MODEL = "gemma3:1b-it-qat";

    private readonly client: OpenAI;
    private readonly provider: OpenAIProvider;
    private readonly modelIds: Record<LlmRole, string>;

    constructor(client: OpenAI, provider: OpenAIProvider, models: LlmModelIds) {
        this.client = client;
        this.provider = provider;
        const isOpenRouter = client.baseURL?.includes("openrouter") ?? false;
        this.modelIds = {
            text: models.text,
            smallText: models.smallText,
            strategyProfile: models.strategyProfile,
            vision: models.vision,
            scout: models.scout,
            extraction: models.extraction,
            reasoning: isOpenRouter
                ? OpenAiLlmRuntime.OR_REASONING_MODEL
                : models.text,
        };
    }

    /**
     * Builds a runtime from environment variables.
     *
     * `provider` selects both the endpoint and the default model IDs:
     * - "openrouter" reads OPENROUTER_BASE_URL (default
     *   https://openrouter.ai/api/v1) and OPENROUTER_API_KEY (falling back to
     *   OPENAI_API_KEY), defaulting the five roles to the OR_* models
     *   (deepseek for text/small/extraction, qwen for vision/scout).
     * - "ollama" reads OLLAMA_BASE_URL (default http://localhost:11434/v1) and
     *   OLLAMA_API_KEY (default "ollama"), defaulting every role to
     *   gemma3:1b-it-qat.
     *
     * `overrides` replaces individual model IDs for the selected provider; any
     * role left unset keeps that provider's default.
     */
    static createFromEnv(
        provider: "ollama" | "openrouter",
        overrides?: LlmModelOverrides,
    ): OpenAiLlmRuntime {
        const baseURL =
            provider === "ollama"
                ? process.env.OLLAMA_BASE_URL || "http://localhost:11434/v1"
                : process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1";

        const apiKey =
            provider === "openrouter"
                ? process.env.OPENROUTER_API_KEY || process.env.OPENAI_API_KEY
                : process.env.OLLAMA_API_KEY || "ollama";

        const client = new OpenAI({
            baseURL,
            apiKey: apiKey as string,
            dangerouslyAllowBrowser: true,
            maxRetries: 0,
        });
        const providerInstance = createOpenAI({
            baseURL,
            apiKey: apiKey as string,
            fetch: withReasoningDisabled(globalThis.fetch, shouldDisableThinkingForModel),
        });

        const defaults =
            provider === "ollama"
                ? {
                    text: OpenAiLlmRuntime.OLLAMA_DEFAULT_MODEL,
                    smallText: OpenAiLlmRuntime.OLLAMA_DEFAULT_MODEL,
                    strategyProfile: OpenAiLlmRuntime.OLLAMA_DEFAULT_MODEL,
                    vision: OpenAiLlmRuntime.OLLAMA_DEFAULT_MODEL,
                    scout: OpenAiLlmRuntime.OLLAMA_DEFAULT_MODEL,
                    extraction: OpenAiLlmRuntime.OLLAMA_DEFAULT_MODEL,
                }
                : {
                    text: OpenAiLlmRuntime.OR_TEXT_MODEL,
                    smallText: OpenAiLlmRuntime.OR_SMALL_TEXT_MODEL,
                    strategyProfile: OpenAiLlmRuntime.OR_STRATEGY_PROFILE_MODEL,
                    vision: OpenAiLlmRuntime.OR_VISION_MODEL,
                    scout: OpenAiLlmRuntime.OR_SCOUT_MODEL,
                    extraction: OpenAiLlmRuntime.OR_EXTRACTION_MODEL,
                };

        const models = {
            text: overrides?.text || defaults.text,
            smallText: overrides?.smallText || defaults.smallText,
            strategyProfile: overrides?.strategyProfile || defaults.strategyProfile,
            vision: overrides?.vision || defaults.vision,
            scout: overrides?.scout || defaults.scout,
            extraction: overrides?.extraction || defaults.extraction,
        };

        return new OpenAiLlmRuntime(client, providerInstance, models);
    }

    private modelFor(role: LlmRole | undefined): string {
        return this.modelIds[role ?? "text"];
    }

    private sleep(ms: number): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    /** Retries 429/5xx up to `maxRetries` times with exponential backoff. */
    private async withRetry<T>(fn: () => Promise<T>, maxRetries = 5): Promise<T> {
        let lastError: unknown;
        for (let i = 0; i < maxRetries; i++) {
            try {
                return await fn();
            } catch (error: unknown) {
                lastError = error;
                const status = (error as { status?: number }).status;
                const isRetryable =
                    status === 429 || (status !== undefined && status >= 500);
                if (!isRetryable || i === maxRetries - 1) throw error;
                const waitTime = Math.pow(2, i) * 2000 + Math.random() * 1000;
                console.warn(
                    `[LlmService] Retry ${i + 1}/${maxRetries} after ${Math.round(waitTime)}ms (status=${status})`,
                );
                await this.sleep(waitTime);
            }
        }
        throw lastError;
    }

    private shouldDisableThinking(model: string): boolean {
        return shouldDisableThinkingForModel(model);
    }

    async createChatCompletion(
        messages: ChatMessage[],
        options: CompletionOptions = {},
    ): Promise<string> {
        return this.withRetry(async () => {
            const reqId = ++OpenAiLlmRuntime.requestCount;
            const purpose = options.purpose || "General";
            const model = this.modelFor(options.role);
            const log = options.runId ? AnalysisLogger.forRun(options.runId) : null;

            // Log the request with input size estimate
            const messagesTotalChars = messages ? JSON.stringify(messages).length : 0;
            log?.info(
                "LlmServiceImpl",
                `[Req #${reqId}] [${purpose}] Sending request to ${model}...`,
                {
                    messagesLength: messagesTotalChars,
                    temperature: options.temperature ?? 0.7,
                    maxTokens: options.max_tokens ?? null,
                    responseFormat: options.response_format?.type ?? "text",
                },
            );

            console.log(
                `[LlmService] [Req #${reqId}] [${purpose}] Sending request to ${model}... (${messagesTotalChars} chars)`,
            );
            const startTime = Date.now();

            const requestParams: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming &
                OpenAiRequestExtras = {
                model,
                // SAFETY: the transport forwards the caller's content payload
                // unchanged; it is a chat-completions payload by contract.
                messages: messages as OpenAI.Chat.ChatCompletionMessageParam[],
                temperature: options.temperature ?? 0.7,
                max_tokens: options.max_tokens ?? undefined,
                response_format: options.response_format,
            };

            // qwen always; deepseek auto-engages chain-of-thought on
            // structured/hard prompts (60k+ reasoning chars, 60-420s observed
            // on cohort synthesis) — never wanted on this method, whose
            // reasoning-off callers (persona profile, PB&J scaffolds) and
            // synthesis/compaction callers all want direct answers.
            if (this.shouldDisableThinking(model) || options.disableReasoning || model.includes("deepseek")) {
                requestParams.reasoning = { enabled: false };
            }

            const resp = await OpenAiLlmRuntime.limiter(() =>
                this.client.chat.completions.create(requestParams),
            );

            const responseContent = resp?.choices?.[0]?.message?.content || "";
            const durationMs = Date.now() - startTime;

            console.log(
                `[LlmService] [Req #${reqId}] [${purpose}] Completed in ${durationMs}ms. Response: ${responseContent.length} chars.`,
            );

            log?.info("LlmServiceImpl", `[Req #${reqId}] [${purpose}] Completed`, {
                durationMs,
                responseLength: responseContent.length,
                responsePreview: responseContent.slice(0, 300),
            });

            // Capture and log reasoning tokens if present (DeepSeek V4 Flash)
            const reasoningMessage = resp?.choices?.[0]?.message as
                | ReasoningMessage
                | undefined;
            const reasoning =
                reasoningMessage?.reasoning || reasoningMessage?.reasoning_content;
            if (reasoning) {
                console.log(
                    `[LlmService] [Req #${reqId}] [${purpose}] Reasoning (${reasoning.length} chars): ${reasoning.slice(0, 300)}...`,
                );
                log?.info("LlmServiceImpl", `[Req #${reqId}] Reasoning`, {
                    length: reasoning.length,
                    preview: reasoning.slice(0, 500),
                });
            }

            return responseContent;
        });
    }

    async *createChatCompletionStream(
        messages: ChatMessage[],
        options: CompletionOptions = {},
    ): AsyncIterable<string> {
        let reqId = 0;
        const stream = await this.withRetry(async () => {
            reqId = ++OpenAiLlmRuntime.requestCount;
            const purpose = options.purpose || "General";
            const model = this.modelFor(options.role);
            const log = options.runId ? AnalysisLogger.forRun(options.runId) : null;

            console.log(
                `[LlmService] [Req #${reqId}] [${purpose}] Starting stream to ${model}...`,
            );
            log?.info("LlmServiceImpl", `[Req #${reqId}] [${purpose}] Starting stream`, {
                model,
                messagesLength: JSON.stringify(messages).length,
                temperature: options.temperature ?? 0.7,
            });

            const requestParams: OpenAI.Chat.ChatCompletionCreateParamsStreaming &
                OpenAiRequestExtras = {
                model,
                // SAFETY: the transport forwards the caller's content payload
                // unchanged; it is a chat-completions payload by contract.
                messages: messages as OpenAI.Chat.ChatCompletionMessageParam[],
                temperature: options.temperature ?? 0.7,
                max_tokens: options.max_tokens ?? undefined,
                response_format: options.response_format,
                stream: true,
            };

            // Callers that render reasoning (persona chat, debates) keep it on.
            // A call may instead cap the reasoning budget: an uncapped pass on
            // a large cohort prompt has been observed to hit the provider's
            // stream limit, which closes the socket before any content arrives.
            if (this.shouldDisableThinking(model) || options.disableReasoning) {
                requestParams.reasoning = { enabled: false };
            } else if (options.reasoningBudget) {
                requestParams.reasoning = {
                    enabled: true,
                    max_tokens: options.reasoningBudget,
                };
            }

            return await this.client.chat.completions.create(requestParams);
        });

        const chunkStream: AsyncIterable<OpenAI.Chat.ChatCompletionChunk> = stream;
        let debugLogged = false;
        let reasoningAccum = "";
        let contentStarted = false;
        let chunkCount = 0;
        for await (const chunk of chunkStream) {
            chunkCount++;
            const delta = chunk.choices[0]?.delta as ReasoningDelta | undefined;
            if (!debugLogged && delta && chunk.choices[0]?.finish_reason === null) {
                console.log(`[LlmService] [Req #${reqId}] FIRST RAW CHUNK:`, JSON.stringify(chunk).slice(0, 500));
                debugLogged = true;
            }

            const reasoning =
                delta?.reasoning_content ||
                delta?.reasoning ||
                (delta?.reasoning_details?.[0]?.text) ||
                (Array.isArray(delta?.reasoning_details)
                    ? delta.reasoning_details.map((detail) => detail.text || "").join("")
                    : null);
            if (reasoning) {
                reasoningAccum += reasoning;
            }
            const content = delta?.content;
            if (content) {
                if (reasoningAccum && !contentStarted) {
                    yield `<<REASONING>>${reasoningAccum}<</REASONING>>`;
                    reasoningAccum = "";
                    contentStarted = true;
                }
                yield content;
            }
        }
        if (reasoningAccum) {
            yield `<<REASONING>>${reasoningAccum}<</REASONING>>`;
        }

        const log = options.runId ? AnalysisLogger.forRun(options.runId) : null;
        log?.info("LlmServiceImpl", `[Req #${reqId}] Stream completed`, {
            totalChunks: chunkCount,
            reasoningLength: reasoningAccum.length,
        });
    }

    chatModel(role: LlmRole): ReturnType<OpenAIProvider["chat"]> {
        return this.provider.chat(this.modelFor(role));
    }

    responsesModel(role: LlmRole): ReturnType<OpenAIProvider> {
        return this.provider(this.modelFor(role));
    }
}
