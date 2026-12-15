import { LlmServicePort, PersonaPhaseCallback, ChatAnalysisContext } from "@/domain/ports/LlmServicePort";
import { PersonaAdapter } from "./PersonaAdapter";
import { VisionAnalysisAdapter } from "./VisionAnalysisAdapter";
import { ClaimLedgerAdapter } from "./ClaimLedgerAdapter";
import { ChatAdapter } from "./ChatAdapter";
import { HtmlSummarizer } from "./HtmlSummarizer";
import { InterviewSignalExtractor } from "./InterviewSignalExtractor";
import { PsychographicRationalizer } from "./PsychographicRationalizer";
import { ChatMessage, CompletionOptions, LlmModelOverrides, LlmRuntime, OpenAiLlmRuntime } from "./LlmRuntime";
import { Persona } from "@/domain/entities/Persona";
import type { PersonaResponse } from "@/domain/entities/PersonaResponse";
import type { ArtifactSynthesis } from "@/domain/entities/ArtifactSynthesis";
import type { ArtifactFraming, ArtifactIntake } from "@/domain/entities/ArtifactIntake";
import type { ArtifactProfile } from "@/domain/entities/ArtifactProfile";
import type { SynthesisDraft, SynthesisPlan } from "@/domain/entities/SynthesisPlan";
import { ExtractedInterviewSignals } from "@/domain/dtos/InterviewSignals";
import type { ResearchPersonaConfig, StrategyPersonaConfig, ClusterPersonaConfig } from "@/domain/dtos/PersonaGenerationConfig";

/**
 * Facade over the LLM transport and the only implementation of LlmServicePort.
 *
 * Provider choice, model IDs, the concurrency limiter, the retry policy and the
 * reasoning-suppression hook live in {@link LlmRuntime}. This class owns the
 * port itself: every port method forwards to the sub-adapter that builds that
 * call's prompts, and the two title helpers below build a prompt and ask the
 * runtime to run it.
 *
 * Prompt text is not owned here. PersonaAdapter, VisionAnalysisAdapter,
 * ClaimLedgerAdapter, HtmlSummarizer, InterviewSignalExtractor,
 * PsychographicRationalizer and InCharacterEvaluator assemble the messages for
 * their own calls — ChatAdapter via ChatPromptCompiler, DebateAdapter via
 * DebatePromptCompiler — and run them on the runtime. A reader looking for
 * prompt wording should follow the sub-adapter named by the port method.
 */
export class LlmServiceImpl implements LlmServicePort {
    private readonly llm: LlmRuntime;

    private personaAdapter: PersonaAdapter;
    private visionAdapter: VisionAnalysisAdapter;
    private claimLedgerAdapter: ClaimLedgerAdapter;
    private chatAdapter: ChatAdapter;
    private htmlSummarizer: HtmlSummarizer;
    private interviewSignalExtractor: InterviewSignalExtractor;

    constructor(llm: LlmRuntime) {
        this.llm = llm;

        this.personaAdapter = new PersonaAdapter(this.llm);
        this.visionAdapter = new VisionAnalysisAdapter(this.llm);
        this.claimLedgerAdapter = new ClaimLedgerAdapter(this.llm);
        this.chatAdapter = new ChatAdapter(this.llm);
        this.htmlSummarizer = new HtmlSummarizer(this.llm);
        this.interviewSignalExtractor = new InterviewSignalExtractor(this.llm);
    }

    /**
     * Builds an instance from environment variables; see
     * {@link OpenAiLlmRuntime.createFromEnv} for the provider, base URL and
     * default model IDs.
     */
    static createFromEnv(
        provider: "ollama" | "openrouter",
        overrides?: LlmModelOverrides,
    ): LlmServiceImpl {
        return new LlmServiceImpl(OpenAiLlmRuntime.createFromEnv(provider, overrides));
    }

    /**
     * The transport behind this facade. Adapters that implement a different
     * port than LlmServicePort — DebateAdapter, InCharacterEvaluator — are
     * built by the caller that owns their policy, so they receive this
     * instead of the facade.
     */
    get runtime(): LlmRuntime {
        return this.llm;
    }

    /**
     * The port's raw-completion entry point. The interview pipeline and the
     * benchmark scripts build their own prompts, so they bypass the domain
     * calls; `role` lets them and the title helpers below choose a model
     * without knowing its ID.
     */
    createChatCompletion(
        messages: ChatMessage[],
        options: CompletionOptions = {},
    ): Promise<string> {
        return this.llm.createChatCompletion(messages, options);
    }

    /**
     * One cheap call that turns the research context + the captured artifact
     * into a short, specific simulation title: the vision model sees a
     * screenshot, the text model reads a document's text. This is a
     * nice-to-have: callers wrap it in try/catch and fall back to the heuristic
     * name when the model is unavailable or the screenshot is too large.
     */
    async generateSimulationTitle(
        context: {
            businessGoal?: string;
            researchQuestion?: string;
            artifactUrl?: string;
            pageSummary?: string;
            screenshotBase64?: string;
            artifactText?: string;
            artifactLabel?: string;
        },
        options: { runId?: string } = {},
    ): Promise<string> {
        const { businessGoal, researchQuestion, artifactUrl, pageSummary, screenshotBase64, artifactText, artifactLabel } = context;

        // Only the opening of a document explains what it is; the title never
        // needs the whole 80k-char artifact.
        const taskText = [
            businessGoal ? `Business goal: ${businessGoal}` : null,
            researchQuestion ? `Research question: ${researchQuestion}` : null,
            artifactUrl ? `Target site: ${artifactUrl}` : null,
            pageSummary ? `What's on the page: ${pageSummary.slice(0, 1200)}` : null,
            artifactText
                ? `Document: ${artifactLabel ?? "untitled"}\nFirst part of the text: ${artifactText.slice(0, 3000)}`
                : null,
        ]
            .filter(Boolean)
            .join("\n");

        const instruction = [
            "Write a research question as the title for this UX simulation.",
            "Base it on the research context and the artifact shown below.",
            "Rules:",
            "- Always a question — end with '?'",
            "- Max 8 words.",
            "- Drop articles when they don't add meaning ('Is pricing overwhelming?' not 'Is the pricing overwhelming?')",
            "- No padding: skip 'Can you tell me', 'Would you say', 'Do you think'.",
            "- Sound like a human researcher labeling their own study.",
            "- Return ONLY the question — no quotes, no prefix, no explanation.",
        ].join("\n");

        const content = [
            { type: "text", text: `${instruction}\n\n${taskText}` },
            ...(screenshotBase64
                ? [
                      {
                          type: "image_url",
                          image_url: {
                              url: `data:image/png;base64,${screenshotBase64}`,
                          },
                      },
                  ]
                : []),
        ];

        const raw = await this.createChatCompletion(
            [
                { role: "system", content: "You are a UX researcher who writes sharp, concise research questions as analysis titles. Sound human, not corporate." },
                { role: "user", content },
            ],
            {
                role: screenshotBase64 ? "vision" : "text",
                temperature: 0.4,
                max_tokens: 40,
                purpose: "simulation-title",
                runId: options.runId,
            },
        );

        const title = raw.replace(/^["'\s]+|["'\s]+$/g, "").slice(0, 80);
        return title || "Untitled simulation";
    }

    /**
     * One cheap text call that names a persona batch from who its personas are
     * (role/segment/goal). Text-only on the small model — no vision needed.
     * Nice-to-have: callers fall back to the default label on failure.
     */
    async generateBatchTitle(
        personas: Persona[],
        context: {
            source?: 'description' | 'interviews' | 'survey';
            description?: string;
            transcriptCount?: number;
        } = {},
        options: { runId?: string } = {},
    ): Promise<string> {
        const summary = personas
            .slice(0, 12)
            .map((p, i) => {
                const backstory = p.backstory ? ` — "${p.backstory.slice(0, 100)}"` : "";
                return `${i + 1}. ${p.name}: ${p.occupation || "unknown role"}${backstory}`;
            })
            .join("\n");

        const sourceLine =
            context.source === "interviews"
                ? `Derived from ${context.transcriptCount ?? personas.length} interview transcript(s).`
                : context.source === "survey"
                    ? context.description
                        ? `Derived from a guided audience survey: ${context.description.slice(0, 300)}`
                        : "Derived from a guided audience survey."
                    : context.description
                        ? `Based on the description: ${context.description.slice(0, 300)}`
                        : "Generated from a persona description.";

        const instruction = [
            "You are naming a batch of AI user-test personas.",
            "Write ONE short, specific label (3-8 words) capturing who these people",
            "are (their shared role, segment, or goal) — not the product or the test.",
            "Return ONLY the label text — no quotes, no prefix, no explanation.",
        ].join("\n");

        const raw = await this.createChatCompletion(
            [
                { role: "system", content: "You write concise, evocative labels for groups of user personas." },
                { role: "user", content: `${instruction}\n\n${sourceLine}\n\nPersonas:\n${summary}` },
            ],
            {
                role: "smallText",
                temperature: 0.5,
                max_tokens: 30,
                purpose: "batch-title",
                runId: options.runId,
            },
        );

        return raw.replace(/^["'\s]+|["'\s]+$/g, "").slice(0, 60);
    }

    async summarizeHtml(html: string, runId?: string): Promise<string> {
        return this.htmlSummarizer.summarizeHtml(html, runId);
    }

    // ─── New artifact-agnostic analysis pipeline ──────────────────

    async generateVisceralMonologue(
        persona: Persona,
        context: ArtifactIntake,
        researchQuestion: string,
        options?: { tokenLimit?: number; runId?: string; artifact?: ArtifactFraming; frame?: import("@/domain/entities/SimulationFrame").SimulationFrame }
    ): Promise<{ text: string }> {
        return this.visionAdapter.generateVisceralMonologue(
            persona,
            context,
            researchQuestion,
            options,
        );
    }

    async extractArtifactProfile(
        context: ArtifactIntake,
        artifact: ArtifactFraming,
        options?: { tokenLimit?: number; runId?: string },
    ): Promise<ArtifactProfile> {
        return this.visionAdapter.extractArtifactProfile(context, artifact, options);
    }

    async extractPersonaResponse(
        persona: Persona,
        monologueText: string,
        researchQuestion: string,
        options?: { tokenLimit?: number; runId?: string; artifact?: ArtifactFraming; frame?: import("@/domain/entities/SimulationFrame").SimulationFrame; profile?: import("@/domain/entities/ArtifactProfile").ArtifactProfile; artifactText?: string }
    ): Promise<PersonaResponse> {
        return this.visionAdapter.extractPersonaResponse(
            persona,
            monologueText,
            researchQuestion,
            options,
        );
    }
    async extractPersonaClaims(
        persona: Persona,
        monologue: string,
        options?: { runId?: string },
    ) {
        return this.claimLedgerAdapter.extractPersonaClaims(persona, monologue, options);
    }

    async verifyClaimSupport(
        claims: Array<{ claimId: string; observation: string; quote: string }>,
        options?: { runId?: string },
    ) {
        return this.claimLedgerAdapter.verifyClaimSupport(claims, options);
    }

    async clusterClaims(
        claims: Array<{ claimId: string; topic: string; observation: string }>,
        options?: { runId?: string },
    ) {
        return this.claimLedgerAdapter.clusterClaims(claims, options);
    }

    async synthesizeFromPlan(
        plan: SynthesisPlan,
        options?: { runId?: string },
    ) {
        return this.claimLedgerAdapter.synthesizeFromPlan(plan, options);
    }

    async repairSynthesis(
        plan: SynthesisPlan,
        draft: SynthesisDraft,
        violations: string[],
        options?: { runId?: string },
    ) {
        return this.claimLedgerAdapter.repairSynthesis(plan, draft, violations, options);
    }

    async summarizeReport(
        plan: SynthesisPlan,
        report: ArtifactSynthesis,
        options?: { runId?: string },
    ) {
        return this.claimLedgerAdapter.summarizeReport(plan, report, options);
    }

    async auditPersonaReasons(
        responses: PersonaResponse[],
        options?: { runId?: string },
    ) {
        return this.claimLedgerAdapter.auditPersonaReasons(responses, options);
    }

    // --- Domain Gateways (Delegating to Adapters) ---

    async generateInitialPersonas(description: string, count?: number) {
        return this.personaAdapter.generateInitialPersonas(description, count);
    }

    async *generateInitialPersonasStream(
        description: string,
        count?: number,
    ): AsyncIterable<Partial<Persona>[]> {
        yield* this.personaAdapter.generateInitialPersonasStream(description, count);
    }

    async generatePersonaBackstory(
        persona: Persona | string,
        onProgress?: (p: number, t: number) => void,
    ): Promise<string> {
        return this.personaAdapter.generatePersonaBackstory(persona, onProgress);
    }

    async *generatePersonaBackstoryStream(
        persona: Persona | string,
    ): AsyncIterable<string> {
        yield* this.personaAdapter.generatePersonaBackstoryStream(persona);
    }

    async generateAbbreviatedBackstory(
        persona: Persona | string,
    ): Promise<string> {
        return this.personaAdapter.generateAbbreviatedBackstory(persona);
    }

    async *generateAbbreviatedBackstoryStream(
        persona: Persona | string,
    ): AsyncIterable<string> {
        yield* this.personaAdapter.generateAbbreviatedBackstoryStream(persona);
    }

    async generateAbbreviatedBackstoriesBatch(personas: Persona[]): Promise<string[]> {
        return this.personaAdapter.generateAbbreviatedBackstoriesBatch(personas);
    }

    async generateVariationPersonas(
        referencePersona: Persona,
        adjustments: { bigFive: { conscientiousness: number; neuroticism: number; openness: number; extraversion: number; agreeableness: number }; variationLevel: number },
        count: number,
    ): Promise<Persona[]> {
        return this.personaAdapter.generateVariationPersonas(referencePersona, adjustments, count);
    }

    async inferTraitsFromBackstory(backstory: string) {
        return this.personaAdapter.inferTraitsFromBackstory(backstory);
    }

    // --- Dual-Mode Persona Generation (2025 Philosophy) ---

    async generateResearchPersonas(config: ResearchPersonaConfig, onPhase?: PersonaPhaseCallback, onRetry?: (attempt: number, attempts: number) => void): Promise<Persona[]> {
        return this.personaAdapter.generateResearchPersonas(config, onPhase, onRetry);
    }

    async generateStrategyPersonas(config: StrategyPersonaConfig, onPhase?: PersonaPhaseCallback, onRetry?: (attempt: number, attempts: number) => void): Promise<Persona[]> {
        return this.personaAdapter.generateStrategyPersonas(config, onPhase, onRetry);
    }

    async generateClusterPersonas(config: ClusterPersonaConfig): Promise<Persona[]> {
        return this.personaAdapter.generateClusterPersonas(config);
    }

    async applyCounterfactualTest(persona: Persona): Promise<{ detail: string; reason: string; attribute?: string }[]> {
        return this.personaAdapter.applyCounterfactualTest(persona);
    }

    async rationalizePersonas(personas: Persona[], contextNotes?: string): Promise<Persona[]> {
        const enhancer = new PsychographicRationalizer(this.llm);
        const enhanced = await Promise.allSettled(
            personas.map(async (persona) => {
                const pbjText = await enhancer.rationalizeBackstory(persona, contextNotes);
                if (pbjText) {
                    persona.backstory = (persona.backstory ?? "") + pbjText;
                }
                return persona;
            }),
        );
        return enhanced.map((r, i) => (r.status === "fulfilled" ? r.value : personas[i]));
    }

    async extractInterviewSignals(transcript: string, interviewId: string): Promise<ExtractedInterviewSignals> {
        return this.interviewSignalExtractor.extract(transcript, interviewId);
    }

    async *chatWithPersonaStream(
        persona: Persona,
        analysis: ChatAnalysisContext,
        message: string,
        history: { role: "user" | "assistant"; content: string }[],
    ): AsyncIterable<string> {
        yield* this.chatAdapter.chatWithPersonaStream(
            persona,
            analysis,
            message,
            history,
        );
    }

    async validatePromptDomain(
        persona: Persona,
        prompt: string,
    ): Promise<{ isValid: boolean; reason?: string }> {
        return this.chatAdapter.validatePromptDomain(persona, prompt);
    }

    async *chatWithPanelStream(
        responses: PersonaResponse[],
        synthesis: ArtifactSynthesis | null,
        message: string,
        history: { role: "user" | "assistant"; content: string }[],
    ): AsyncIterable<string> {
        yield* this.chatAdapter.chatWithPanelStream(responses, synthesis, message, history);
    }

    // --- Legacy / Compatibility ---

    async chatWithPersona(
        persona: Persona,
        analysis: ChatAnalysisContext,
        msg: string,
        history: any,
    ): Promise<string> {
        let full = "";
        for await (const chunk of this.chatWithPersonaStream(
            persona,
            analysis,
            msg,
            history,
        )) {
            full += chunk;
        }
        return full;
    }

    async decideNextStep(): Promise<any> {
        throw new Error("decideNextStep is not implemented in this MVP branch.");
    }
}