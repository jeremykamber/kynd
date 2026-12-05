/**
 * Verify Kynd's real output pipelines (persona generation, artifact analysis)
 * and save the raw output to disk for AI judging.
 *
 * This is a harness, not a judge: it runs the real LLM pipeline and checks
 * structure (fields present, counts, stage order). Semantic judging — "does
 * the output satisfy the requirements" — is done by the agent applying the
 * verify-kynd skill rubric to the saved JSON.
 *
 * Usage (requires .env with OPENROUTER_API_KEY; PLAYWRIGHT_WS_ENDPOINT only
 * for URL-based artifact runs):
 *
 *   bun scripts/verify-output.ts persona --description "B2B SaaS founders" --count 3
 *   bun scripts/verify-output.ts artifact --url https://example.com --description "..." --count 3
 *   bun scripts/verify-output.ts artifact --url https://example.com --personas-file ./personas.json
 *   bun scripts/verify-output.ts artifact --image ./screenshot.png --description "..." --count 3
 *   bun scripts/verify-output.ts artifact --text ./brief.md --personas-file ./personas.json
 *   bun scripts/verify-output.ts artifact --file ./deck.pdf --file ./brief.docx --personas-file ./personas.json
 *
 * `--file` extracts through the same module the form uses, so the harness
 * exercises the real DOCX/PPTX/PDF/text path rather than a copy of it.
 *
 * Persona mode defaults to `strategy` (single LLM call, fast). Use
 * `--mode legacy` to run the app's default multi-call pipeline, or
 * `--mode research` for research-mode personas.
 */

/* eslint-disable @typescript-eslint/no-explicit-any --
 * Personas/responses come from the live LLM and are validated at runtime;
 * the structural checks here intentionally probe for missing fields, so
 * loose typing is the point. */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import type { ArtifactInput } from '@/domain/entities/ArtifactInput';
import { isCompletedPersonaResponse, withoutQuotedSpans } from '@/domain/entities/PersonaResponse';
import { MONOLOGUE_BANNED_TERMS } from '@/infrastructure/adapters/VisionAnalysisAdapter';
import { BuildClaimLedgerUseCase } from '@/application/usecases/BuildClaimLedgerUseCase';
import { buildSynthesisPlan, findingFloor } from '@/application/synthesis/plan';
import { markedFieldCount } from '@/application/synthesis/validateSynthesis';
import { AnalysisLogger } from '@/infrastructure/AnalysisLogger';

const OUT_DIR = path.resolve(process.cwd(), '.sisyphus', 'verify');

const REQUIRED_PERSONA_FIELDS = [
  'id', 'name', 'age', 'occupation', 'educationLevel', 'interests', 'goals',
  'conscientiousness', 'neuroticism', 'openness', 'extraversion', 'agreeableness',
  'values', 'fears', 'communicationStyle', 'decisionStyle', 'backstory',
];

const BIG_FIVE = ['conscientiousness', 'neuroticism', 'openness', 'extraversion', 'agreeableness'] as const;

const COGNITIVE_STAGES = ['interpretation', 'understanding', 'belief', 'motivation', 'action'];

// ── CLI parsing ─────────────────────────────────────────────────────────────

function parseArgs(argv: string[]): Record<string, unknown> {
  const args: Record<string, unknown> = { _: [] as string[] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      const value = next && !next.startsWith('--') ? next : true;
      if (value !== true) i++;
      // Repeated flags collect (`--file a.pdf --file b.docx`); a single use
      // stays a scalar so existing call sites read unchanged.
      const existing = args[key];
      if (existing === undefined) args[key] = value;
      else if (Array.isArray(existing)) existing.push(value);
      else args[key] = [existing, value];
    } else {
      (args._ as string[]).push(a);
    }
  }
  return args;
}

function fail(msg: string): never {
  console.error(`[verify-output] ${msg}`);
  process.exit(1);
}

// ── Structural checks ───────────────────────────────────────────────────────

function checkPersonas(personas: any[]): { pass: string[]; fail: string[] } {
  const pass: string[] = [];
  const fail: string[] = [];

  pass.push(`count: ${personas.length}`);
  if (personas.length === 0) {
    fail.push('no personas returned');
    return { pass, fail };
  }

  const names = personas.map((p) => p?.name).filter(Boolean);
  pass.push(`names: ${names.join(', ')}`);

  const missingByPersona = personas.map((p, i) => {
    const missing = REQUIRED_PERSONA_FIELDS.filter((f) => {
      const v = p?.[f];
      return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
    });
    return { index: i, name: p?.name ?? `#${i}`, missing };
  });

  const allMissing = missingByPersona.flatMap((m) => m.missing);
  if (allMissing.length === 0) {
    pass.push('required fields: all present');
  } else {
    for (const m of missingByPersona) {
      if (m.missing.length > 0) {
        fail.push(`${m.name}: missing ${m.missing.join(', ')}`);
      }
    }
  }

  const outOfRange = personas.flatMap((p, i) =>
    BIG_FIVE.filter((trait) => {
      const v = p?.[trait];
      return typeof v !== 'number' || v < 0 || v > 100;
    }).map((trait) => `persona #${i + 1} ${trait}=${p?.[trait]}`)
  );
  if (outOfRange.length === 0) {
    pass.push('big five: all in 0-100 range');
  } else {
    fail.push(`big five out of range: ${outOfRange.join('; ')}`);
  }

  const duplicateNames = names.filter((n, i) => names.indexOf(n) !== i);
  if (duplicateNames.length === 0) {
    pass.push('names: all distinct');
  } else {
    fail.push(`duplicate names: ${duplicateNames.join(', ')}`);
  }

  return { pass, fail };
}

/** Fields whose contract is "present as an array", empty allowed. */
const ARRAY_RESPONSE_FIELDS = new Set(['majorFindings', 'pointsOfFriction', 'unansweredQuestions']);

function checkResponses(responses: any[], inputType: string): { pass: string[]; fail: string[] } {
  const pass: string[] = [];
  const fail: string[] = [];

  pass.push(`responses: ${responses.length}`);
  if (responses.length === 0) {
    fail.push('no responses returned');
    return { pass, fail };
  }

  const completed = responses.filter((r) => r?.overview && r?.customerJourney?.length > 0).length;
  const failed = responses.length - completed;
  pass.push(`completed: ${completed} / failed: ${failed}`);

  for (const [i, r] of responses.entries()) {
    type HarnessStage = {
      stage?: unknown;
      description?: unknown;
      sentiment?: unknown;
      outcome?: unknown;
    };
    const journey = (r?.customerJourney ?? []) as HarnessStage[];
    const stages = journey.map((s) => s.stage);
    const ordered =
      journey.length >= 1 &&
      journey.length <= COGNITIVE_STAGES.length &&
      stages.every((stage, idx) => stage === COGNITIVE_STAGES[idx]);
    const terminal = journey.findIndex(
      (s) => s.outcome === "blocked" || s.outcome === "stopped"
    );
    const endsAtStop =
      journey.length === COGNITIVE_STAGES.length || terminal === journey.length - 1;
    const hasAllFields = journey.every(
      (s) => Boolean(s.description && s.sentiment && s.outcome)
    );
    const personaName = r?.personaProfile?.name ?? `#${i + 1}`;
    if (ordered && endsAtStop && hasAllFields) {
      pass.push(`${personaName}: ${journey.length}/5 stages reached, in order, all fields present`);
    } else {
      fail.push(
        `${personaName}: stages=${journey.length} ordered=${ordered} endsAtStop=${endsAtStop} completeFields=${hasAllFields}`
      );
    }

    // screenshotBase64 is deliberately absent for text artifacts only; visual
    // runs must still carry the screenshot they were analyzed from.
    // Arrays must be arrays, not non-empty: the extraction prompt explicitly
    // allows an empty unansweredQuestions list, and demanding content would
    // make a correct run fail (or push the model to invent findings).
    const requiredResponseFields = [
      'overview', 'researchQuestionAnswer', 'majorFindings', 'pointsOfFriction',
      'unansweredQuestions', 'rawAnalysis',
      ...(inputType === 'text' ? [] : ['screenshotBase64']),
    ];
    const missing = requiredResponseFields.filter((field) => {
      const value = r?.[field];
      if (ARRAY_RESPONSE_FIELDS.has(field)) return !Array.isArray(value);
      return typeof value !== 'string' || value.trim() === '';
    });
    if (missing.length === 0) {
      pass.push(`${personaName}: all response fields present`);
    } else {
      fail.push(`${personaName}: missing ${missing.join(', ')}`);
    }
  }

  return { pass, fail };
}

function checkSynthesis(synthesis: any, totalPersonaCount: number): { pass: string[]; fail: string[] } {
  const pass: string[] = [];
  const fail: string[] = [];

  if (!synthesis) {
    fail.push('synthesis missing');
    return { pass, fail };
  }
  pass.push(`completedCount: ${synthesis.completedCount}/${totalPersonaCount}`);

  if (synthesis.researchQuestionAnswer) pass.push('researchQuestionAnswer present');
  else fail.push('researchQuestionAnswer missing');

  if (Array.isArray(synthesis.topFindings) && synthesis.topFindings.length > 0)
    pass.push(`topFindings: ${synthesis.topFindings.length}`);
  else fail.push('topFindings missing/empty');

  if (Array.isArray(synthesis.disagreements) && synthesis.disagreements.length > 0)
    pass.push(`disagreements: ${synthesis.disagreements.length}`);
  else fail.push('disagreements missing/empty');

  if (Array.isArray(synthesis.biggestFrictions) && synthesis.biggestFrictions.length > 0)
    pass.push(`biggestFrictions: ${synthesis.biggestFrictions.length}`);
  else fail.push('biggestFrictions missing/empty');

  return { pass, fail };
}

function report(label: string, checks: { pass: string[]; fail: string[] }): void {
  console.log(`\n[${label}]`);
  for (const line of checks.pass) console.log(`  PASS  ${line}`);
  for (const line of checks.fail) {
    console.log(`  FAIL  ${line}`);
    failedChecks += 1;
  }
}

/** A run that fails any check must not look like a green run to a caller. */
let failedChecks = 0;

// Banned UX-consultant jargon — the Visceral Actor must never produce these.
// The list is owned by the adapter (which also re-prompts on a hit); the
// harness only reports it.
const BANNED_JARGON = MONOLOGUE_BANNED_TERMS;

function checkMonologues(responses: any[]): { pass: string[]; fail: string[] } {
  const pass: string[] = [];
  const fail: string[] = [];
  for (const [i, r] of responses.entries()) {
    const personaName = r?.personaProfile?.name ?? `#${i + 1}`;
    const raw: string = r?.rawAnalysis ?? '';
    if (raw.length < 200) {
      fail.push(`${personaName}: monologue suspiciously short (${raw.length} chars)`);
      continue;
    }
    pass.push(`${personaName}: monologue ${raw.length} chars`);
    const lower = raw.toLowerCase();
    const hits = BANNED_JARGON.filter((j) => lower.includes(j));
    if (hits.length === 0) pass.push(`${personaName}: no UX jargon`);
    else fail.push(`${personaName}: jargon found: ${hits.join(', ')}`);
    // Third-person extraction: the structured report must not speak as the
    // persona. Quoted artifact copy ("show me one") is quotation, not voice.
    const structured = withoutQuotedSpans([r?.overview ?? '', r?.researchQuestionAnswer ?? ''].join(' '));
    const firstPerson = /\b(I|I'm|I've|my|me)\b/i.test(structured);
    if (structured && firstPerson) fail.push(`${personaName}: extraction speaks in first person`);
    else if (structured) pass.push(`${personaName}: third person`);
  }
  return { pass, fail };
}

// Evidence accuracy: every citation quote must be a verbatim substring of the
// quoted persona's raw monologue (the immutable source of truth).
function checkCitations(synthesis: any, responses: any[]): { pass: string[]; fail: string[] } {
  const pass: string[] = [];
  const fail: string[] = [];
  const findings = synthesis?.topFindings ?? [];
  const transcriptById: Record<string, string> = {};
  const transcriptByName: Record<string, string> = {};
  for (const r of responses) {
    const id = r?.personaId ?? r?.id;
    if (id) transcriptById[id] = r?.rawAnalysis ?? '';
    const name = r?.personaProfile?.name;
    if (name) transcriptByName[name] = r?.rawAnalysis ?? '';
  }
  let total = 0;
  let exact = 0;
  for (const f of findings) {
    for (const c of f?.citations ?? []) {
      total++;
      const transcript = transcriptById[c.personaId] ?? transcriptByName[c.personaName] ?? '';
      if (c.quote && transcript.includes(c.quote)) {
        exact++;
      } else {
        fail.push(`citation quote NOT a substring of ${c.personaName}'s transcript: "${String(c.quote).slice(0, 60)}…"`);
      }
    }
  }
  if (total === 0) fail.push('no citations present on any finding');
  else pass.push(`citations: ${exact}/${total} are verbatim transcript substrings`);
  return { pass, fail };
}

// Ledger invariants: every citation is verbatim in its persona's monologue,
// every split sums to the completed count, and no finding is below the floor.
function checkLedger(synthesis: any, responses: any[]): { pass: string[]; fail: string[] } {
  const pass: string[] = [];
  const fail: string[] = [];
  if (!synthesis) return { pass, fail: ['ledger: synthesis missing'] };

  const groups = synthesis.claimGroups;
  if (!Array.isArray(groups)) {
    fail.push('claimGroups missing — the report was not built from a ledger');
    return { pass, fail };
  }
  pass.push(`ledger groups: ${groups.length}`);

  const transcriptById: Record<string, string> = {};
  for (const r of responses) {
    const id = r?.personaId ?? r?.id;
    if (id) transcriptById[id] = r?.rawAnalysis ?? '';
  }

  let citations = 0;
  for (const group of groups) {
    for (const citation of group?.citations ?? []) {
      citations++;
      if (!(transcriptById[citation.personaId] ?? '').includes(citation.quote ?? '')) {
        fail.push(`group "${group.topic}": citation is not a verbatim transcript substring`);
      }
    }
  }
  pass.push(`ledger citations checked: ${citations}`);

  const floor = findingFloor(synthesis.completedCount ?? 0);
  for (const finding of synthesis.topFindings ?? []) {
    if ((finding.affectedPersonaCount ?? 0) < floor) {
      fail.push(
        `finding "${String(finding.observation).slice(0, 50)}" has ${finding.affectedPersonaCount} personas; floor is ${floor}`,
      );
    }
  }
  pass.push(`finding floor: ${floor}`);

  for (const disagreement of synthesis.disagreements ?? []) {
    const sum = (disagreement.split ?? []).reduce((total: number, side: any) => total + (side.personaCount ?? 0), 0);
    if (sum !== synthesis.completedCount) {
      fail.push(`split "${disagreement.topic}" sums to ${sum}; ${synthesis.completedCount} completed`);
    }
  }
  pass.push('disagreement splits sum to the completed count');

  const missingClaimSets = Array.isArray(synthesis.missingClaimPersonaIds)
    ? synthesis.missingClaimPersonaIds.length
    : 0;
  const marked = markedFieldCount(synthesis.validationWarnings) + missingClaimSets;
  if (marked > 1) fail.push(`marked fields: ${marked} (QA allows at most 1; ${missingClaimSets} missing claim sets)`);
  else pass.push(`marked fields: ${marked} (${missingClaimSets} missing claim sets)`);

  return { pass, fail };
}

// ── Modes ───────────────────────────────────────────────────────────────────

async function generatePersonas(description: string, count: number, modeArg: string | undefined) {
  const { GeneratePersonasUseCase } = await import('@/application/usecases/GeneratePersonasUseCase');
  const { LlmServiceImpl } = await import('@/infrastructure/adapters/LlmServiceImpl');

  const mode = modeArg === 'research' || modeArg === 'legacy' ? modeArg : 'strategy';
  const llm = LlmServiceImpl.createFromEnv('openrouter');
  const useCase = new GeneratePersonasUseCase(llm);
  return useCase.execute(
    description,
    (p) => {
      if (p.step) console.log(`  [progress] ${p.step}${p.personaName ? ` — ${p.personaName}` : ''}`);
    },
    count,
    undefined,
    mode === 'legacy' ? undefined : (mode as 'research' | 'strategy'),
  );
}

async function runPersonaMode(args: Record<string, unknown>): Promise<void> {
  const description = args.description as string | undefined;
  if (!description) fail('persona mode requires --description "<audience description>"');
  const count = Math.min(20, Math.max(1, parseInt(String(args.count ?? '3'), 10) || 3));

  const personas = await generatePersonas(description, count, args.mode as string | undefined);

  const checks = checkPersonas(personas);
  report('persona', checks);

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = path.resolve(args.out as string ?? path.join(OUT_DIR, `${timestamp}-persona.json`));
  await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
  await fs.promises.writeFile(
    outPath,
    JSON.stringify({ mode: 'persona', createdAt: new Date().toISOString(), description, personas }, null, 2)
  );
  console.log(`\nsaved: ${outPath}`);
}

function asList(value: unknown): string[] {
  if (value === undefined || value === true) return [];
  return Array.isArray(value) ? value.map(String) : [String(value)];
}

async function runArtifactMode(args: Record<string, unknown>): Promise<void> {
  const url = args.url as string | undefined;
  const image = args.image as string | undefined;
  const textPath = typeof args.text === 'string' ? args.text : undefined;
  const filePaths = asList(args.file);
  const sourcesProvided = [Boolean(url), Boolean(image), Boolean(textPath), filePaths.length > 0]
    .filter(Boolean).length;
  if (sourcesProvided === 0) {
    fail('artifact mode requires one of --url <url>, --image <path>, --text <path>, or --file <path> (repeatable)');
  }
  if (sourcesProvided > 1) fail('provide exactly one artifact source');

  const businessGoal = String(args['business-goal'] ?? 'Understand how this artifact persuades its audience.');
  const researchQuestion = String(args['research-question'] ?? 'What prevents visitors from taking the desired action?');

  // Personas: from file, or generated inline from a description.
  let personas: any[];
  if (args['personas-file']) {
    const raw = await fs.promises.readFile(String(args['personas-file']), 'utf-8');
    personas = JSON.parse(raw);
    if (!Array.isArray(personas)) fail('--personas-file must contain a JSON array of personas');
  } else {
    const description = args.description as string | undefined;
    if (!description) fail('artifact mode requires --description or --personas-file');
    const count = Math.min(20, Math.max(1, parseInt(String(args.count ?? '3'), 10) || 3));

    personas = await generatePersonas(description, count, args.mode as string | undefined);

    const personaChecks = checkPersonas(personas);
    report('persona', personaChecks);
  }

  let input: ArtifactInput;
  if (image) {
    input = {
      type: 'screenshot',
      imageBase64: (await fs.promises.readFile(path.resolve(String(image)))).toString('base64'),
      url: path.basename(String(image)),
    };
  } else if (textPath || filePaths.length > 0) {
    const { extractArtifactText } = await import('@/lib/artifactText');
    const files = textPath
      ? [{ name: path.basename(textPath), size: 0, arrayBuffer: async () => (await fs.promises.readFile(path.resolve(textPath))).buffer as ArrayBuffer }]
      : await Promise.all(filePaths.map(async (filePath) => {
          const bytes = await fs.promises.readFile(path.resolve(filePath));
          return {
            name: path.basename(filePath),
            size: bytes.byteLength,
            arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
          };
        }));
    const extracted = await extractArtifactText(files);
    input = { type: 'text', text: extracted.text, label: extracted.label, files: extracted.files.map((f) => f.name) };
  } else {
    input = { type: 'url', url: String(url) };
  }

  const sourceDescription = input.type === 'text' ? `text "${input.label}" (${input.text.length} chars)` : input.type;

  const { AnalyzeArtifactUseCase } = await import('@/application/usecases/AnalyzeArtifactUseCase');
  const { ArtifactIntakeAdapter } = await import('@/infrastructure/adapters/ArtifactIntakeAdapter');
  const { RemotePlaywrightAdapter } = await import('@/infrastructure/adapters/RemotePlaywrightAdapter');
  const { LlmServiceImpl } = await import('@/infrastructure/adapters/LlmServiceImpl');
  const { SynthesizeArtifactResultsUseCase } = await import('@/application/usecases/SynthesizeArtifactResultsUseCase');

  const llm = LlmServiceImpl.createFromEnv('openrouter');
  const intakeAdapter = new ArtifactIntakeAdapter(() => RemotePlaywrightAdapter.createFromEnv(), llm);
  const runId = `verify-${Date.now()}`;
  const useCase = new AnalyzeArtifactUseCase(intakeAdapter, llm, AnalysisLogger.forRun(runId));

  console.log(`\n[artifact] analyzing ${sourceDescription} (${image ? path.basename(String(image)) : url ?? ''}) with ${personas.length} personas...`);

  const { responses, profile, frames } = await useCase.execute(
    input,
    personas,
    businessGoal,
    researchQuestion,
    (p) => {
      if (p.personaName) console.log(`  [progress] ${p.personaName}`);
    },
    undefined,
    { runId },
  );

  const completed = responses.filter(isCompletedPersonaResponse);
  // Persist the raw run BEFORE synthesis: the synthesis call is the longest
  // single LLM request in the run, and losing three monologues to a timeout
  // in it wastes the whole pipeline. Synthesis failures are reported via the
  // checks below, not by discarding everything.
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = path.resolve(args.out as string ?? path.join(OUT_DIR, `${timestamp}-artifact.json`));
  await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
  await fs.promises.writeFile(
    outPath,
    JSON.stringify({
      mode: 'artifact',
      createdAt: new Date().toISOString(),
      runId,
      input,
      businessGoal,
      researchQuestion,
      personas: { count: personas.length, names: personas.map((p) => p.name) },
      artifactProfile: profile,
      frames,
      responses,
      synthesis: null,
    }, null, 2)
  );
  console.log(`\nsaved (pre-synthesis): ${outPath}`);

  const synthesis = completed.length > 0 ? await (async () => {
    const ledger = await new BuildClaimLedgerUseCase(llm).execute(completed, {
      runId,
      failedCount: responses.length - completed.length,
      totalPersonaCount: responses.length,
    });
    const plan = buildSynthesisPlan({
      researchQuestion,
      ledger,
      profile,
      personaNames: completed.map((r: any) => r.personaProfile?.name ?? 'Unnamed persona'),
    });
    return new SynthesizeArtifactResultsUseCase(llm).execute(plan, { runId });
  })().catch((err) => {
    console.error(`[verify-output] synthesis failed (monologues already saved): ${err.message}`);
    return null;
  }) : null;

  console.log(`\n[profile] ${profile.contentKind} · anchor ${profile.stageAnchorKind} · ${profile.facts.length} facts · ${profile.degraded.length} degraded`);
  report('artifact', checkResponses(responses, input.type));
  report('monologues', checkMonologues(responses));
  report('synthesis', checkSynthesis(synthesis, responses.length));
  report('citations', checkCitations(synthesis, responses));
  report('ledger', checkLedger(synthesis, responses));

  await fs.promises.writeFile(
    outPath,
    JSON.stringify({
      mode: 'artifact',
      createdAt: new Date().toISOString(),
      runId,
      input,
      businessGoal,
      researchQuestion,
      personas: { count: personas.length, names: personas.map((p) => p.name) },
      artifactProfile: profile,
      frames,
      responses,
      synthesis,
    }, null, 2)
  );
  console.log(`\nsaved: ${outPath}`);

}

// ── Entry ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const mode = (args._ as string[])[0];

  console.log(`[verify-output] mode=${mode} pid=${process.pid}`);

  switch (mode) {
    case 'persona':
      await runPersonaMode(args);
      break;
    case 'artifact':
      await runArtifactMode(args);
      break;
    default:
      fail('usage: verify-output.ts <persona|artifact> [--description "..."] [--count N] [--url <url> | --image <path>] [--personas-file <path>] [--out <path>]');
  }

  if (failedChecks > 0) {
    console.error(`\n[verify-output] ${failedChecks} check(s) failed`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`[verify-output] error:`, err instanceof Error ? err.message : err);
  process.exit(1);
});
