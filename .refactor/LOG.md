# Refactor log

This file is the memory of the automated refactor steward. Every run appends one entry.
Entries are never rewritten; a later run that reverses an earlier decision adds a new entry
and says why.

Why this file exists:

- **No loops.** A run reads this before choosing work, so it does not redo a refactor that
  already landed.
- **Reasons survive.** A diff says what changed; this says why, and which alternative lost.
- **Doubts stay visible.** A trade-off recorded here is a question for a later run that has
  more evidence. If the codebase moved on, that run should answer it explicitly.

How to read it: newest entries at the bottom. Each entry names the smell, the change, the
principle behind it, what was verified, and what remains uncertain.

<!-- Entries below this line are appended by the steward. -->

## 2026-12-01 — give the LLM sub-adapters a transport, and move pipeline shapes inward

- **Commit(s):** a0b5712, 19040e1
- **Area:** `src/infrastructure/adapters/**`, `src/domain/dtos/`, `src/lib/`, `ARCHITECTURE.md`
- **Smell(s):** one eight-module dependency cycle (information leakage at a layer boundary);
  pass-through of transport decisions into sub-adapters; a port contract naming a type from
  `application`, so `domain` and `infrastructure` both imported `application` at runtime.
- **Change:** `LlmRuntime` is now the transport. It owns the OpenAI client, the provider, one model
  ID per call role, the shared limiter, the retry policy and the reasoning-suppression fetch hook.
  Ten sub-adapters take `LlmRuntime` and ask for a role (`text`, `smallText`, `strategyProfile`,
  `vision`, `scout`, `extraction`, `reasoning`) instead of reading `textModel` and friends.
  `LlmServiceImpl` keeps the port: it wires sub-adapters to the runtime, forwards `createFromEnv`,
  and keeps the two title helpers. It went from 826 to 437 lines. Separately,
  `application/interviewPipeline/types.ts` became `domain/dtos/InterviewSignals.ts` and
  `application/interviewPipeline/ngramUtils.ts` became `lib/ngramUtils.ts`.
- **Why:** dependency and obscurity are the two causes of complexity. The cycle forced anyone
  editing `LlmServiceImpl` to consider every adapter at once. `ClaimLedgerAdapter` probed
  `client.baseURL` to choose the pro model, so model policy had two homes. Pull complexity
  downward: callers now name a role, and the model table has one owner. The type move follows the
  same rule one layer down — a port may only name domain types.
- **Design-it-twice:** (1) A narrow interface mirroring the old public fields would have broken the
  cycle with less churn, but it would have kept six model strings and a raw provider in the
  interface, so the interface stays nearly as wide as the class. (2) Extracting the completion
  primitive into a role-based transport module also shrinks the façade and hides the policy, so it
  won. For the shapes: keeping `types.ts` in `application` and re-exporting it from `domain` would
  have hidden the inversion instead of fixing it; moving the file fixes the direction.
- **Verified:** `bun run test` 105 files / 713 tests passed, plus a new
  `LlmRuntime.test.ts` (4 tests) that pins the role -> model table the old adapter tests used to
  assert; `bun run release` passed (next build +
  vitest). `tsc --noEmit` clean. `depcruise src` went from 16 warnings to 9, and the circular
  warnings are gone.
- **Doubts / trade-offs:** `HtmlSummarizer` used to log the resolved model ID with its request; it
  now logs `role: "extraction"`. The request bytes are unchanged, and the runtime still logs the
  resolved model per request, but the shape of that one diagnostic field changed. `LlmServiceImpl`
  exposes `get runtime()` so callers can build adapters that implement other ports
  (`DebateAdapter`); this is an escape hatch, and the alternative was a cycle or a wider façade.
  The `reasoning` role resolves to the pro model only when the client base URL contains
  "openrouter", which preserves the old check exactly; if that heuristic is ever wrong, model
  choice silently follows it.
- **Noticed, not fixed:** `LlmMemoryAdapter` builds its own OpenAI client and reads
  `OPENROUTER_MODEL`, duplicating `createFromEnv` and skipping retries and reasoning suppression.
  Converting it to the runtime would drop that env var, so it is a behaviour change for the owner
  to approve. `domain/entities/MockPersonas.ts` imports `ui/stores/personaStore` for the
  `PersonaBatch` type. `AnalyzeArtifactUseCase` imports `ArtifactIntakeAdapter` and
  `AnalysisLogger` directly; both want a port. `ClaimLedgerAdapter.parseJson` returns `unknown`,
  which a JSON parser must. `GeneratePersonasFromInterviewsUseCase` had a dead
  `unsuccessfulExtractions` variable; deleted in 19040e1.
