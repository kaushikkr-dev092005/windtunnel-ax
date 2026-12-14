/**
 * One study cell = one fresh, isolated execution with every dimension pinned in its identity.
 *
 * Cells run only in the in-process sandbox, with SIMULATED scripted policies or CONTROLLED fixed request sequences.
 * No provider is ever called and no request leaves the process. Repeating a deterministic cell reproduces the same
 * behaviour: it is one observation, however many times it runs.
 */
import type { DocPage, Outcome, TraceToolCall } from '../../shared/types.ts';
import { EVALUATOR_VERSION, type StateJournal, type VerificationRecord } from '../../shared/verification.ts';
import { buildSystemPrompt, runAgent, TOOLS } from '../agent/runner.ts';
import { POLICY_VERSION, ScriptedAdapter, type ScriptedPolicy } from '../agent/scripted.ts';
import { evaluateScenario, type SubmittedResult } from '../eval/evaluator.ts';
import { documentFromPassages, estimateTokens, parseDocumentation, renderSnapshot } from '../ingest/parse.ts';
import { simulatedSpec } from '../models/registry.ts';
import { contractHashFor, FIXTURE_VERSION, seededWorld, WORLD_GENERATOR_VERSION, type ApiVersionId, type FaultSpec } from '../sandbox/acmepay.ts';
import { WEATHER_GENERATOR_VERSION } from '../sandbox/custom.ts';
import { createSandbox, type ErrorPolicy } from '../sandbox/index.ts';
import { getScenario, type ScenarioDef } from '../sandbox/scenarios.ts';
import { hashObject } from '../util.ts';
import { runControlledCase, DIRECT_CASES, variantCases, weatherScenario } from '../verify/controlled.ts';
import { acmepaySpecFor, specFor, type TaskSpec } from '../verify/taskSpec.ts';
import { verifyOutcome } from '../verify/verify.ts';
import { selectContext, type ContextPolicy, type ContextSelection } from './context.ts';
import { ANSWERABILITY_SCENARIOS, answerabilityWorld } from './fixtures.ts';

export type PolicyRef = { kind: 'scripted'; key: 'doc-follower' | 'doc-explorer'; options?: ScriptedPolicy } | { kind: 'controlled'; caseId: string };

export interface CellIdentity {
  scenario: string;
  taskSpec: { id: string; version: number } | null;
  policy: PolicyRef;
  policyVersion: string;
  variant: string;
  docDigest: string;
  context: ContextPolicy;
  errorPolicy: ErrorPolicy;
  faults: FaultSpec[];
  world: { kind: 'acme' | 'weather'; seed: string; generatorVersion: string; reorder?: boolean };
  apiVersion: ApiVersionId;
  alias: boolean;
  attempt: number;
  limits: { maxTurns: number; maxRequests: number };
  evaluatorVersion: string;
  promptVersion: string;
  fixtureVersion: string;
  /** Free-form tags used by reports (phase, factor labels). Part of the identity, so they must be deterministic. */
  tags?: Record<string, string>;
}

export interface CellEvidence {
  label: 'SIMULATED' | 'CONTROLLED';
  calls: TraceToolCall[];
  final: SubmittedResult | null;
  termination: string;
  journal: StateJournal | null;
  verification: VerificationRecord;
  originalOutcome: Outcome;
  effectiveOutcome: Outcome;
  requestCount: number;
  failedRequests: number;
  /** Status codes in order, the observable request path. */
  statuses: number[];
  context: Omit<ContextSelection, 'selected'> & { selectedIds: string[] };
  renderedDigest: string;
  initialStateHash: string | null;
  contractVersion: string | null;
  assertions: { id: string; passed: boolean; level: string }[];
}

export const LIMITS = { maxTurns: 12, maxRequests: 10 };
export const PROMPT_VERSION = hashObject({ system: buildSystemPrompt({ maxRequests: LIMITS.maxRequests }), tools: TOOLS }).slice(0, 12);

export function scenarioFor(slug: string): ScenarioDef {
  if (slug === 'weather') return weatherScenario('verified');
  const s = getScenario(slug) ?? ANSWERABILITY_SCENARIOS.find((x) => x.slug === slug);
  if (!s) throw new Error(`unknown scenario ${slug}`);
  return s;
}

export function specForSlug(slug: string): TaskSpec | null {
  return slug === 'weather' ? specFor(weatherScenario('verified')) : acmepaySpecFor(slug);
}

export const digestPages = (pages: DocPage[]): string => hashObject(pages.map((p) => ({ name: p.name, content: p.content })));

/** Builds a complete identity with defaults. Only the fields a study varies need to be given. */
export function identity(p: Partial<CellIdentity> & Pick<CellIdentity, 'scenario' | 'policy' | 'variant' | 'docDigest'>): CellIdentity {
  const spec = specForSlug(p.scenario);
  const weather = p.scenario === 'weather';
  return {
    taskSpec: spec ? { id: spec.id, version: spec.version } : null,
    policyVersion: p.policy.kind === 'scripted' ? POLICY_VERSION : 'controlled-1',
    context: { kind: 'full' },
    errorPolicy: 'original',
    faults: [],
    world: weather ? { kind: 'weather', seed: 'example', generatorVersion: WEATHER_GENERATOR_VERSION } : { kind: 'acme', seed: 'seed', generatorVersion: WORLD_GENERATOR_VERSION },
    apiVersion: '2026-01',
    alias: false,
    attempt: 1,
    limits: LIMITS,
    evaluatorVersion: EVALUATOR_VERSION,
    promptVersion: PROMPT_VERSION,
    fixtureVersion: FIXTURE_VERSION,
    ...p,
  };
}

export const identityHash = (id: CellIdentity): string => hashObject(id);

const failedCount = (calls: TraceToolCall[]) => calls.filter((c) => c.tool === 'http_request' && (c.statusCode ?? 0) >= 400).length;

/** Executes one cell. `pages` must be the immutable variant whose digest is in the identity. */
export async function executeCell(id: CellIdentity, pages: DocPage[]): Promise<CellEvidence> {
  if (digestPages(pages) !== id.docDigest) throw new Error('documentation variant does not match the cell identity');
  if (id.policy.kind === 'controlled') {
    const caseId = id.policy.caseId;
    const c = [...DIRECT_CASES, ...variantCases()].find((x) => x.id === caseId);
    if (!c) throw new Error(`unknown controlled case ${caseId}`);
    const r = runControlledCase({ ...c, faults: id.faults.length ? id.faults : c.faults });
    return {
      label: 'CONTROLLED', calls: r.calls, final: { answer: r.answer, summary: 'controlled case', assumptions: [], evidence: [] }, termination: 'submitted', journal: r.journal, verification: r.verification,
      originalOutcome: r.originalOutcome, effectiveOutcome: r.effectiveOutcome, requestCount: r.calls.length, failedRequests: failedCount(r.calls), statuses: r.calls.map((x) => x.statusCode ?? 0),
      context: { policy: { kind: 'full' }, method: 'n/a', budget: null, documentTokens: 0, usedTokens: 0, overheadTokens: 0, manifest: [], selectedIds: [], note: 'Controlled case: fixed requests, no documentation is read.' },
      renderedDigest: 'none', initialStateHash: r.journal?.before?.hash ?? null, contractVersion: r.journal?.contractVersion ?? null, assertions: [],
    };
  }
  const scenario = scenarioFor(id.scenario);
  const full = parseDocumentation(pages);
  const overhead = estimateTokens(buildSystemPrompt(id.limits)) + estimateTokens(JSON.stringify(TOOLS)) + estimateTokens(scenario.prompt) + 80;
  const sel = selectContext(full.passages, id.context, scenario.prompt, overhead);
  // The policy's beliefs are rebuilt from exactly the content delivered to it, never from the full manual.
  const doc = id.context.kind === 'full' ? full : documentFromPassages(sel.selected);
  const snapshot = renderSnapshot(doc.passages);
  const world = id.world.kind === 'acme' ? (ANSWERABILITY_SCENARIOS.some((s) => s.slug === id.scenario) ? answerabilityWorld(id.scenario) : seededWorld(id.world.seed, { reorder: id.world.reorder })) : undefined;
  const sandbox = createSandbox(scenario, { world, customWorld: id.world.kind === 'weather' ? { id: `weather-${id.world.seed}`, seed: id.world.seed } : undefined, faults: id.faults, apiVersion: id.apiVersion, compatibilityAlias: id.alias, errorPolicy: id.errorPolicy });
  const spec = simulatedSpec(id.policy.key);
  const adapter = new ScriptedAdapter(spec, doc, scenario, id.policy.options ?? {});
  const result = await runAgent({
    adapter, scenario, snapshot, validPassageIds: new Set(doc.passages.map((p) => p.id)),
    limits: { ...id.limits, maxOutputTokens: 1000, maxInputTokens: 1_000_000, timeoutMs: 20_000, maxRetries: 0, concurrency: 1, maxScenarios: 1 },
    signal: new AbortController().signal, isCancelled: async () => false, onEvent: () => undefined, modelKey: spec.key, modelRunId: 'study', sandbox,
  });
  const legacy = evaluateScenario(scenario, result.calls, result.final, result.termination);
  const verification = verifyOutcome({ spec: specForSlug(id.scenario), originalOutcome: legacy.outcome, calls: result.calls, final: result.final, journal: result.journal, customPath: scenario.custom?.fullPath, failedLegacyAssertions: legacy.assertions.filter((x) => x.level === 'task' && !x.passed).map((x) => x.id) }, scenario.custom?.fixtures?.defaults ?? {});
  const http = result.calls.filter((c) => c.tool === 'http_request');
  const { selected, ...ctx } = sel;
  return {
    label: 'SIMULATED', calls: result.calls, final: result.final, termination: result.termination, journal: result.journal, verification,
    originalOutcome: legacy.outcome, effectiveOutcome: verification.effectiveOutcome, requestCount: http.length, failedRequests: failedCount(result.calls), statuses: http.map((c) => c.statusCode ?? 0),
    context: { ...ctx, selectedIds: selected.map((p) => p.id) }, renderedDigest: hashObject(snapshot).slice(0, 16), initialStateHash: result.journal.before?.hash ?? null,
    contractVersion: id.world.kind === 'acme' ? contractHashFor(id.apiVersion, id.alias) : (result.journal.contractVersion ?? null),
    assertions: legacy.assertions.map((a) => ({ id: a.id, passed: a.passed, level: a.level })),
  };
}

export const isVerifiedPass = (e: Pick<CellEvidence, 'verification' | 'effectiveOutcome'>): boolean => e.verification.verification === 'VERIFIED' && e.effectiveOutcome === 'PASS';
