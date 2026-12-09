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

## 2026-11-21 — break the LLM adapter import cycle, add an intake port

- **Commit(s):** f46b8ca, d44a276, ef2d974, fa842d6, e4b6710
- **Area:** `src/infrastructure/adapters/`, `src/domain/ports/ArtifactIntakePort.ts`,
  `src/application/usecases/AnalyzeArtifactUseCase.ts`, `src/ui/dashboard/demoPersonaBatch.ts`
- **Smell(s):** dependency cycle (one strongly connected component of seven modules), information
  leakage (the same completion-option shape written twice), a layer violation in both directions
  (`domain` → `ui`, `application` → `infrastructure`), a test that could only stand in for a stub
  by naming a concrete adapter, and a demo fixture living in `domain/entities`.
- **Change:** `LlmRuntime` is a new interface in `infrastructure/adapters` that states what a
  sub-adapter may use: the provider client, the model ids, and the two completion primitives that
  carry retry, rate limiting and logging. `LlmServiceImpl` implements it; `PersonaAdapter`,
  `VisionAnalysisAdapter`, `ChatAdapter`, `HtmlSummarizer`, `InterviewSignalExtractor`,
  `PsychographicRationalizer`, `DebateAdapter`, `InCharacterEvaluator` and `PiconEvaluator` import
  the interface and take a `runtime` field instead of the service. Both completion primitives now
  take one `LlmCompletionOptions` type, which replaced two verbatim copies and an `any` message
  parameter. `ArtifactIntakePort` states the intake contract that `ArtifactIntakeAdapter`
  implements and `AnalyzeArtifactUseCase` depends on. The demo batch moved from
  `domain/entities/MockPersonas.ts` to `src/ui/dashboard/demoPersonaBatch.ts`.
- **Why:** a cycle means a reader cannot understand any module in it alone. Dependency-cruiser
  reported six circular warnings for the same knot; sub-adapters imported the orchestrator only for
  the type of their own constructor parameter, which is the smallest possible reason to depend on
  the largest possible module. Inverting that edge on a declared contract keeps the same behaviour
  and lets each sub-adapter state its reach in one line. The intake port applies the same rule one
  layer up: an application use case should name a capability, not a Playwright-backed class.
- **Design-it-twice:** for the cycle, (A) declare a narrow `LlmRuntime` interface that the service
  implements, versus (B) extract a concrete `LlmRuntime` object holding the provider, models,
  limiter, retry and primitives, and shrink `LlmServiceImpl` to a facade. (B) is the deeper end
  state but moves retry and request plumbing across 768 lines with no test that exercises live
  model calls; (A) removes the cycle, names the contour, and leaves (B) as a later, separately
  verifiable step. For intake, (A) a domain port with `intake(input, onProgress?, runId?)`, versus
  (B) passing a bound `intake` function. (B) needs its own type alias anyway and hides the stage
  callback and run-id contract, so (A) won.
- **Verified:** `bun run test` and `bun run release` both end at 626 passed / 1 failed, which is
  exactly the baseline measured on the untouched tree before any edit (`.refactor/work/`
  `baseline-test.log`): `test/artifact-text-input.spec.ts` › “lists uploaded documents, removes
  one, and updates the totals”, `expected 1 to be +0`. `next build` passes inside `release`.
  `tsc --noEmit` is clean. dependency-cruiser: 15 violations → 5, circular warnings 6 → 0, cycles
  1 → 0, `domain-stays-pure` 1 → 0. Focused suites green: 31 files / 256 tests for
  `src/infrastructure/adapters` + `src/application`, and the intake/use-case files after the port.
- **Doubts / trade-offs:** `LlmRuntime` is a declaration-only interface, so its value is the cycle
  removal and the stated contour, not hidden functionality. If a later run extracts the concrete
  runtime object (option B above), delete the interface in favour of that class rather than keeping
  both. `LlmMessages` accepts two shapes — the OpenAI parameter type and the plain
  `{ role, content }` form the port already declares — because narrowing the port would drag the
  provider SDK into `domain`; unifying them is a separate decision.
- **Noticed, not fixed:** (1) the failing browser spec above is pre-existing and reproducible on the
  base commit; the click-to-remove path leaves the file name in the DOM. (2) `bun run lint` is red
  on the base commit; per-file counts were measured before and after and no file got worse. Known
  debt: `RemotePlaywrightAdapter` (`var`, `any`), `VisionAnalysisAdapter` and `PersonaAdapter` and
  `InterviewSignalExtractor` (`any` around parsed model output), several unused imports. (3) The
  remaining `application` → `infrastructure` edges and the plan: `AnalysisLogger` needs a logging
  port (or a per-run logger object) before `AnalyzeArtifactUseCase` can drop it; `IdRagStore`
  needs its `Chunk` type moved inward and a port declared, which removes the
  `GeneratePersonasFromInterviewsUseCase` and `chunkInterviewSignals` edges together. (4)
  `ARCHITECTURE.md` still records that `infrastructure` imports `application/interviewPipeline`
  (`ngramUtils` at runtime, `ExtractedInterviewSignals` as a type) and that
  `domain/ports/LlmServicePort.ts` imports the same type; that inversion is untouched and belongs
  in a run that is willing to move types into `domain`.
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

## 2026-12-09 — one owner for the chat text stream

- **Commit(s):** e112206, 8a88bf1
- **Area:** `src/lib/textStreamResponse.ts`, `src/actions/chatStream.ts`,
  `src/app/api/chat/route.ts`, `src/app/api/vps/chat-with-{panel,persona}/route.ts`,
  `src/actions/chatWith{Panel,Persona}.ts`
- **Smell(s):** duplicated knowledge (information leakage), change amplification. Three HTTP
  routes repeated the same "encode text pieces into a `text/plain` body, fail the body on a
  producer error" loop. Two server actions repeated the same "create streamable value, forward
  snapshots, map a failure to `{ step: "ERROR" }`" flow twice each (local and remote). The
  previous chat fix (f72d050) had to change the same error-frame handling in two route files,
  which is the evidence that the knowledge had no single home.
- **Change:** `textStreamResponse(source, onError?)` owns the route-side stream mechanic. The
  three routes keep only their own log label and pass their producer. `streamChatReply(produce,
  logLabel)` owns the action-side streamable value: it forwards each snapshot and ends with the
  last reply or an `ERROR` frame. `accumulateText(deltas)` is the one adapter that turns local
  LLM deltas into the snapshots the stream expects; the VPS path already emits snapshots.
  `chatWithPanel` and `chatWithPersona` now state only how to produce the reply.
- **Why:** one design decision (the wire shape of a chat reply and what a failure looks like) now
  lives in one module per boundary. A new chat route or action names a producer and a log label;
  it does not rewrite the encoding or the error frame. Behaviour is unchanged: same response
  headers, same delta bytes, same accumulated snapshots, same error text.
- **Design-it-twice:** (A) a shared helper per side, as done here; (B) make `readVpsTextStream`
  yield deltas and let each caller accumulate, which would put the "snapshot vs delta" decision
  back in every caller and invert the helper's contract. (A) won because the streamable value,
  not the reader, is the thing that requires snapshots. For the route helper, passing an
  `onError` callback won over baking a label in, so route logging text stayed unchanged and
  `/api/chat` could reuse the helper without adding a new log line.
- **Verified:** `bun run release` passed (`next build` + vitest): 110 files / 746 tests.
  `tsc --noEmit` clean. Focused suites green after each commit; new tests cover the helper's
  chunk order, error propagation, snapshot accumulation, and `ERROR` frame.
- **Doubts / trade-offs:** the remote actions now end a non-ok response by throwing inside the
  producer, so it is caught and logged once by `streamChatReply`. Before, that branch ended the
  stream without a log line. The value sent to the client is the same `{ step: "ERROR", error }`
  string; only an extra server log appears. If that log is unwanted, give `streamChatReply` a
  silent-error option rather than reverting the helper.
- **Noticed, not fixed:** `generatePersonas`, `generatePersonasFromInterviews`, and
  `generateSimilarPersonas` repeat a similar local/remote streamable-value pattern, but their
  progress payloads differ enough that one shared shape would be speculative. The analysis detail
  page still holds `parseStructuredThoughts` (CCN 120, no coverage) in a 1,327-line component;
  moving that pure parser and its neighbours to a tested module is the next high-value target.
  The in-flight `refactor/auto-20261205-1117` branch already holds the ID-RAG and analysis-logging
  ports, so this run did not touch those edges.
