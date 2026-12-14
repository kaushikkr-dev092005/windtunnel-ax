/** Evaluation runs: creation, per-unit execution (model × scenario), persistence, finalization. */
import type { DriftItem, FailureCategory, ModelAvailability, Outcome, RunEvent, RunLabel, RunLimits, RunStatus, Severity } from '../../shared/types.ts';
import { MODEL_KEYS } from '../../shared/types.ts';
import type { Db, Queryable } from '../db/client.ts';
import { runAgent, type AgentRunResult } from '../agent/runner.ts';
import { ScriptedAdapter } from '../agent/scripted.ts';
import { attribute, signalKey, type Attributed } from '../eval/attribution.ts';
import { evaluateScenario, type FindingSignal, type RawFinding } from '../eval/evaluator.ts';
import { estimateTokens, renderSnapshot } from '../ingest/parse.ts';
import { logger } from '../log.ts';
import { createAdapter } from '../models/adapters.ts';
import { DEFAULT_LIMITS, estimateCostUsd, getSpec, isSimulatedKey, listAvailability, simulatedSpec } from '../models/registry.ts';
import type { ModelSpec, ProviderAdapter } from '../models/types.ts';
import { fixtureHashFor, getScenario, SCENARIOS, scenarioHash, scenarioSetHashOf, type ScenarioDef } from '../sandbox/scenarios.ts';
import { HttpError, hashObject, seededShuffle } from '../util.ts';
import { specFor } from '../verify/taskSpec.ts';
import { verifyOutcome } from '../verify/verify.ts';
import { boundJournal } from '../verify/persist.ts';
import { audit, getContractKind, getCustomContract, loadParsed, type Actor } from './docs.ts';

export interface RunRow {
  id: string;
  workspace_id: string;
  version_id: string;
  status: RunStatus;
  label: RunLabel;
  scenario_set_hash: string;
  fixture_hash: string;
  config: RunConfig;
  config_hash: string;
  execution_order: { modelRunId: string; modelKey: string; scenario: string }[];
  idempotency_key: string | null;
  cancel_requested: boolean;
  aggregates: RunAggregates | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

export interface RunConfig {
  limits: RunLimits;
  models: { key: string; family: string; modelId: string; sdk: string; mode: 'LIVE' | 'SIMULATED'; timeoutMs: number }[];
  scenarios: string[];
}

export interface RunAggregates {
  attempted: number;
  passed: number;
  partial: number;
  failed: number;
  infra: number;
  notRun: number;
  successRate: number | null;
  firstTryCleanRate: number | null;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  findings: number;
  /** Independent verification: verified successes, legacy passes proven wrong, and attempts that could not be checked. */
  verifiedPassed?: number;
  falsePasses?: number;
  unverified?: number;
  legacyUnverified?: number;
  perModel: Record<string, { attempted: number; passed: number; successRate: number | null; infra: number; notRun: number; inputTokens: number; outputTokens: number; latencyMs: number; costUsd: number | null }>;
}

export interface CreateRunInput {
  versionId: string;
  models: string[];
  scenarios: string[];
  limits?: Partial<RunLimits>;
  idempotencyKey?: string;
  /** Required before any LIVE (billable) model is launched. */
  confirmLive?: boolean;
  /** Experiment membership. Runs of one experiment differ only in documentation version (ariant) and ttempt. */
  experimentId?: string;
  variant?: 'base' | 'head';
  attempt?: number;
  origin?: 'owner' | 'public_replay';
  /** Refuse to run if a model ID changed since these were recorded (keeps replays comparable). */
  pinModelIds?: Record<string, string>;
}

const ATTEMPTED: Outcome[] = ['PASS', 'PARTIAL', 'FAIL'];

function sanitizeLimits(input: Partial<RunLimits> | undefined): RunLimits {
  const l = { ...DEFAULT_LIMITS };
  const clamp = (v: unknown, lo: number, hi: number, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : d);
  return {
    maxTurns: clamp(input?.maxTurns, 2, 30, l.maxTurns),
    maxRequests: clamp(input?.maxRequests, 1, 30, l.maxRequests),
    maxOutputTokens: clamp(input?.maxOutputTokens, 200, 8000, l.maxOutputTokens),
    maxInputTokens: clamp(input?.maxInputTokens, 2_000, 150_000, l.maxInputTokens),
    timeoutMs: clamp(input?.timeoutMs, 5_000, 300_000, l.timeoutMs),
    maxRetries: clamp(input?.maxRetries, 0, 4, l.maxRetries),
    concurrency: clamp(input?.concurrency, 1, 6, l.concurrency),
    maxScenarios: clamp(input?.maxScenarios, 1, 6, l.maxScenarios),
  };
}

export function estimateRun(models: ModelAvailability[], scenarioCount: number, docTokens: number, limits: RunLimits) {
  const live = models.filter((m) => m.mode === 'LIVE' && m.status !== 'UNAVAILABLE');
  // Upper bound: every turn re-sends the documentation. Real usage is normally lower.
  const maxInputPerUnit = (docTokens + 1200) * limits.maxTurns;
  const maxOutputPerUnit = limits.maxOutputTokens * limits.maxTurns;
  const units = live.length * scenarioCount;
  const cost = live.map((m) => (m.pricing ? ((maxInputPerUnit * m.pricing.inputPerMTok + maxOutputPerUnit * m.pricing.outputPerMTok) / 1e6) * scenarioCount : null));
  return {
    liveModels: live.length,
    units,
    maxInputTokens: maxInputPerUnit * units,
    maxOutputTokens: maxOutputPerUnit * units,
    maxCostUsd: cost.every((c) => c !== null) && cost.length ? (cost as number[]).reduce((a, b) => a + b, 0) : null,
    costNote: cost.some((c) => c === null) ? 'Cost cannot be estimated for every selected model: no pricing is configured (WT_PRICING_JSON). Netlify AI Gateway bills in credits.' : 'Upper bound at the configured limits.',
  };
}

/** Scenarios are resolved per workspace: AcmePay workspaces use the built-in suite, custom workspaces their own task. */
export async function resolveScenarios(q: Queryable, workspaceId: string, slugs: string[]): Promise<ScenarioDef[]> {
  const kind = await getContractKind(q, workspaceId);
  if (kind === 'none') throw new HttpError(409, 'NO_CONTRACT', 'This project has no reference API contract, so there is nothing to execute against. Use "Bring your API" to attach an OpenAPI operation, or ingest the AcmePay demo documentation.');
  if (kind === 'custom') {
    const c = await getCustomContract(q, workspaceId);
    if (!c || slugs.some((s) => s !== c.scenario.slug)) throw new HttpError(400, 'UNKNOWN_SCENARIO', `This project has a single task: ${c?.scenario.slug ?? 'custom-task'}.`);
    return [c.scenario];
  }
  const defs = slugs.map((s) => getScenario(s));
  if (defs.some((s) => !s)) throw new HttpError(400, 'UNKNOWN_SCENARIO', 'Unknown scenario.');
  return defs as ScenarioDef[];
}

export async function createRun(db: Db, input: CreateRunInput, actor: Actor, verified: Record<string, string> = {}): Promise<{ run: RunRow; reused: boolean }> {
  const limits = sanitizeLimits(input.limits);
  const slugs = [...new Set(input.scenarios)];
  if (slugs.length === 0) throw new HttpError(400, 'NO_SCENARIOS', 'Select at least one scenario.');
  if (slugs.length > limits.maxScenarios) throw new HttpError(400, 'TOO_MANY_SCENARIOS', `At most ${limits.maxScenarios} scenarios per run.`);
  const keys = [...new Set(input.models)];
  if (keys.length === 0 || keys.length > 7) throw new HttpError(400, 'INVALID_MODELS', 'Select between 1 and 6 models (plus optionally the scripted agent).');
  const known = new Set<string>([...MODEL_KEYS, 'doc-follower', 'doc-explorer']);
  if (keys.some((k) => !known.has(k))) throw new HttpError(400, 'UNKNOWN_MODEL', 'Unknown model key.');

  const availability = listAvailability(process.env, verified);
  const chosen = keys.map((k) => availability.find((a) => a.key === k) as ModelAvailability);

  return db.tx(async (q) => {
    const { version, doc } = await loadParsed(q, input.versionId);
    const scenarios = await resolveScenarios(q, version.workspace_id, slugs);
    for (const c of chosen) {
      const pinned = input.pinModelIds?.[String(c.key)];
      if (pinned && pinned !== c.modelId) throw new HttpError(409, 'MODEL_ID_CHANGED', `The model ID for  changed from  to  since the recorded results, so new attempts would not be comparable.`);
    }
    const snapshot = renderSnapshot(doc.passages);
    const docTokens = estimateTokens(snapshot);
    if (chosen.some((c) => c.mode === 'LIVE') && docTokens + 2500 > limits.maxInputTokens) {
      throw new HttpError(413, 'DOC_TOO_LARGE', `The documentation snapshot is about ${docTokens} tokens, above the per-run input limit of ${limits.maxInputTokens}.`);
    }
    if (input.idempotencyKey) {
      const prior = await q.query<RunRow>('SELECT * FROM evaluation_runs WHERE workspace_id=$1 AND idempotency_key=$2', [version.workspace_id, input.idempotencyKey]);
      if (prior[0]) return { run: prior[0], reused: true };
    }
    const runnable = chosen.filter((c) => c.status !== 'UNAVAILABLE');
    if (runnable.length === 0) throw new HttpError(409, 'NO_AVAILABLE_MODELS', 'None of the selected models is available.', chosen.map((c) => ({ key: c.key, reason: c.reason })));
    if (runnable.some((c) => c.mode === 'LIVE') && !input.confirmLive) {
      throw new HttpError(412, 'CONFIRMATION_REQUIRED', 'Launching live models makes billable inference calls. Confirm the estimate to proceed.', estimateRun(runnable, slugs.length, docTokens, limits));
    }

    const label: RunLabel = chosen.every((c) => c.mode === 'SIMULATED') ? 'SIMULATED' : chosen.every((c) => c.mode === 'LIVE') ? 'LIVE' : 'MIXED';
    const config: RunConfig = {
      limits,
      scenarios: slugs,
      models: chosen.map((c) => ({ key: String(c.key), family: String(c.family), modelId: c.modelId, sdk: c.sdk, mode: c.mode, timeoutMs: Math.min(c.timeoutMs, limits.timeoutMs) })),
    };
    const configHash = hashObject({ experiment: input.experimentId ?? null, variant: input.variant ?? null, attempt: input.attempt ?? 1, limits: { ...limits, concurrency: 0 }, models: config.models.map((m) => ({ key: m.key, modelId: m.modelId, mode: m.mode })).sort((a, b) => a.key.localeCompare(b.key)) });
    const setHash = scenarioSetHashOf(scenarios);
    const fixtureId = fixtureHashFor(scenarios);

    const dupe = await q.query<{ id: string }>("SELECT id FROM evaluation_runs WHERE version_id=$1 AND scenario_set_hash=$2 AND config_hash=$3 AND status IN ('QUEUED','RUNNING')", [version.id, setHash, configHash]);
    if (dupe[0]) throw new HttpError(409, 'DUPLICATE_RUN', 'An identical evaluation is already queued or running for this documentation version.', { runId: dupe[0].id });

    let run: RunRow;
    try {
      const [r] = await q.query<RunRow>(
        `INSERT INTO evaluation_runs (workspace_id, version_id, status, label, scenario_set_hash, fixture_hash, config, config_hash, execution_order, idempotency_key, created_by, experiment_id, variant, attempt, origin)
         VALUES ($1,$2,'QUEUED',$3,$4,$5,$6,$7,'[]'::jsonb,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [version.workspace_id, version.id, label, setHash, fixtureId, JSON.stringify(config), configHash, input.idempotencyKey ?? null, actor.name, input.experimentId ?? null, input.variant ?? null, input.attempt ?? 1, input.origin ?? 'owner'],
      );
      run = r as RunRow;
    } catch (err) {
      // Race with a concurrent identical request: the partial unique index is the last line of defence.
      if ((err as { code?: string }).code === '23505' || /duplicate key|unique constraint/i.test((err as Error).message)) {
        throw new HttpError(409, 'DUPLICATE_RUN', 'An identical evaluation is already queued or running for this documentation version.');
      }
      throw err;
    }

    // Scenario rows (immutable by definition hash).
    const scenarioIds = new Map<string, string>();
    for (const [i, s] of scenarios.entries()) {
      const hash = scenarioHash(s);
      await q.query(
        `INSERT INTO test_scenarios (workspace_id, slug, definition_hash, title, prompt, definition, fixtures) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (workspace_id, slug, definition_hash) DO NOTHING`,
        [version.workspace_id, s.slug, hash, s.title, s.prompt, JSON.stringify(s), JSON.stringify({ fixtureHash: fixtureId })],
      );
      const [row] = await q.query<{ id: string }>('SELECT id FROM test_scenarios WHERE workspace_id=$1 AND slug=$2 AND definition_hash=$3', [version.workspace_id, s.slug, hash]);
      scenarioIds.set(s.slug, (row as { id: string }).id);
      await q.query('INSERT INTO evaluation_run_scenarios (run_id, scenario_id, position) VALUES ($1,$2,$3)', [run.id, (row as { id: string }).id, i]);
    }

    const modelRunIds = new Map<string, string>();
    for (const c of chosen) {
      const spec = c.mode === 'SIMULATED' ? simulatedSpec(String(c.key)) : (getSpec(String(c.key)) as ModelSpec);
      const unavailable = c.status === 'UNAVAILABLE';
      const [mr] = await q.query<{ id: string }>(
        `INSERT INTO model_runs (run_id, model_key, family, provider, model_id, execution_mode, availability, status, unavailable_reason, config)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [run.id, String(c.key), String(c.family), c.provider, c.modelId, c.mode, c.status, unavailable ? 'UNAVAILABLE' : 'PENDING', unavailable ? (c.reason ?? 'Unavailable') : null, JSON.stringify({ timeoutMs: spec.timeoutMs, maxOutputTokens: spec.maxOutputTokens, retry: spec.retry })],
      );
      modelRunIds.set(String(c.key), (mr as { id: string }).id);
      for (const s of slugs) {
        await q.query(
          `INSERT INTO evaluation_metrics (run_id, model_run_id, scenario_id, status, outcome, error) VALUES ($1,$2,$3,$4,'NOT_RUN',$5)`,
          [run.id, (mr as { id: string }).id, scenarioIds.get(s), unavailable ? 'DONE' : 'PENDING', unavailable ? JSON.stringify({ kind: 'UNAVAILABLE', message: c.reason ?? 'Model unavailable' }) : null],
        );
      }
    }

    // Execution order: models are shuffled per scenario with a seed derived from the run id to reduce ordering bias.
    const order: RunRow['execution_order'] = [];
    for (const s of slugs) for (const k of seededShuffle(runnable.map((r) => String(r.key)), `${run.id}:${s}`)) order.push({ modelRunId: modelRunIds.get(k) as string, modelKey: k, scenario: s });
    const [updated] = await q.query<RunRow>('UPDATE evaluation_runs SET execution_order=$2 WHERE id=$1 RETURNING *', [run.id, JSON.stringify(order)]);
    await audit(q, { workspaceId: version.workspace_id, actor, action: 'evaluation.created', entityType: 'evaluation_run', entityId: run.id, detail: { versionId: version.id, models: keys, scenarios: slugs, label } });
    return { run: updated as RunRow, reused: false };
  });
}

export async function getRun(q: Queryable, runId: string): Promise<RunRow> {
  const [r] = await q.query<RunRow>('SELECT * FROM evaluation_runs WHERE id=$1', [runId]);
  if (!r) throw new HttpError(404, 'RUN_NOT_FOUND', 'Evaluation run not found.');
  return r;
}

async function emitEvent(q: Queryable, runId: string, modelRunId: string | null, event: RunEvent): Promise<void> {
  await q.query('INSERT INTO run_events (run_id, model_run_id, type, payload) VALUES ($1,$2,$3,$4)', [runId, modelRunId, event.type, JSON.stringify(event)]);
}

export interface UnitDeps {
  /** Override adapter creation (tests). */
  adapterFor?: (spec: ModelSpec, mode: 'LIVE' | 'SIMULATED', doc: Awaited<ReturnType<typeof loadParsed>>['doc']) => ProviderAdapter;
  sleep?: (ms: number) => Promise<void>;
}

export type UnitEvent = RunEvent;

export interface ClaimedUnit {
  run: RunRow;
  scenario: ScenarioDef;
  modelRunId: string;
  modelKey: string;
  mode: 'LIVE' | 'SIMULATED';
  modelId: string;
  metricId: string;
  scenarioId: string;
}

/**
 * Validates and atomically claims one (model, scenario) unit. Throws normal HttpErrors, so callers can
 * surface them as HTTP status codes before opening a stream. A claimed unit is executed at most once.
 */
export async function claimUnit(db: Db, runId: string, modelRunId: string, scenarioSlug: string): Promise<ClaimedUnit> {
  const run = await getRun(db, runId);
  const [def] = await db.query<{ definition: ScenarioDef }>('SELECT s.definition FROM test_scenarios s JOIN evaluation_run_scenarios rs ON rs.scenario_id = s.id WHERE rs.run_id=$1 AND s.slug=$2', [runId, scenarioSlug]);
  const scenario = def?.definition;
  if (!scenario || !run.config.scenarios.includes(scenarioSlug)) throw new HttpError(400, 'UNKNOWN_SCENARIO', 'Scenario is not part of this run.');
  if (run.status === 'CANCELLED' || run.cancel_requested) throw new HttpError(409, 'RUN_CANCELLED', 'This run was cancelled.');
  if (['COMPLETED', 'PARTIAL', 'FAILED'].includes(run.status)) throw new HttpError(409, 'RUN_FINISHED', 'This run has already finished.');

  const [mr] = await db.query<{ id: string; model_key: string; execution_mode: 'LIVE' | 'SIMULATED'; model_id: string; availability: string; status: string }>('SELECT * FROM model_runs WHERE id=$1 AND run_id=$2', [modelRunId, runId]);
  if (!mr) throw new HttpError(404, 'MODEL_RUN_NOT_FOUND', 'Model run not found.');
  if (mr.status === 'UNAVAILABLE') throw new HttpError(409, 'MODEL_UNAVAILABLE', 'This model is unavailable in this run.');

  const claimed = await db.query<{ id: string; scenario_id: string }>(
    `UPDATE evaluation_metrics m SET status='RUNNING', started_at=now()
       FROM test_scenarios s WHERE m.scenario_id = s.id AND m.model_run_id=$1 AND s.slug=$2 AND m.status='PENDING' RETURNING m.id, m.scenario_id`,
    [modelRunId, scenarioSlug],
  );
  const metric = claimed[0];
  if (!metric) throw new HttpError(409, 'UNIT_ALREADY_CLAIMED', 'This model/scenario unit is already running or finished.');
  await db.query("UPDATE evaluation_runs SET status='RUNNING', started_at=COALESCE(started_at, now()) WHERE id=$1 AND status='QUEUED'", [runId]);
  await db.query("UPDATE model_runs SET status='RUNNING', started_at=COALESCE(started_at, now()) WHERE id=$1 AND status='PENDING'", [modelRunId]);
  return { run, scenario, modelRunId, modelKey: mr.model_key, mode: mr.execution_mode, modelId: mr.model_id, metricId: metric.id, scenarioId: metric.scenario_id };
}

/** Claims and executes one unit (convenience for tests and non-streaming callers). */
export async function executeUnit(db: Db, runId: string, modelRunId: string, scenarioSlug: string, onEvent: (e: UnitEvent) => void, deps: UnitDeps = {}): Promise<{ outcome: Outcome }> {
  return runClaimedUnit(db, await claimUnit(db, runId, modelRunId, scenarioSlug), onEvent, deps);
}

export async function runClaimedUnit(db: Db, unit: ClaimedUnit, onEvent: (e: UnitEvent) => void, deps: UnitDeps = {}): Promise<{ outcome: Outcome }> {
  const { run, scenario, modelRunId } = unit;
  const runId = run.id;
  const scenarioSlug = scenario.slug;
  const mr = { model_key: unit.modelKey, execution_mode: unit.mode, model_id: unit.modelId };
  const metric = { id: unit.metricId, scenario_id: unit.scenarioId };

  const emit = async (e: UnitEvent) => {
    onEvent(e);
    try {
      await emitEvent(db, runId, modelRunId, e);
    } catch (err) {
      logger.error('run.event_persist_failed', { runId, error: err as Error });
    }
  };
  const started = Date.now();
  await emit({ type: 'unit_started', modelRunId, modelKey: mr.model_key, scenario: scenarioSlug, at: new Date().toISOString() });

  let result: AgentRunResult | null = null;
  let internalError: string | null = null;
  const limits = run.config.limits;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limits.timeoutMs);
  try {
    const { doc } = await loadParsed(db, run.version_id);
    const spec: ModelSpec = mr.execution_mode === 'SIMULATED' ? simulatedSpec(mr.model_key) : { ...(getSpec(mr.model_key) as ModelSpec), modelId: mr.model_id };
    const adapter = deps.adapterFor ? deps.adapterFor(spec, mr.execution_mode, doc) : mr.execution_mode === 'SIMULATED' ? new ScriptedAdapter(spec, doc, scenario) : createAdapter(spec);
    let seq = 0;
    result = await runAgent({
      adapter,
      scenario,
      snapshot: renderSnapshot(doc.passages),
      validPassageIds: new Set(doc.passages.map((p) => p.id)),
      limits,
      signal: controller.signal,
      isCancelled: async () => (await db.query<{ cancel_requested: boolean }>('SELECT cancel_requested FROM evaluation_runs WHERE id=$1', [runId]))[0]?.cancel_requested ?? false,
      modelKey: mr.model_key,
      modelRunId,
      sleep: deps.sleep,
      onEvent: async (e) => {
        if (e.type === 'tool_call') {
          const c = e.call;
          seq = c.seq;
          await db.query(
            `INSERT INTO tool_calls (metric_id, model_run_id, seq, turn, tool_name, method, url, normalized_path, status_code, request, response, violations, evidence_passage_ids, duration_ms)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
            [metric.id, modelRunId, c.seq, c.turn, c.tool, c.method ?? null, c.url ?? null, c.normalizedPath ?? null, c.statusCode ?? null, JSON.stringify(c.request), JSON.stringify(c.response), JSON.stringify(c.violations), c.evidencePassageIds, c.durationMs],
          );
        }
        await emit(e);
      },
    });
    void seq;
  } catch (err) {
    internalError = (err as Error).message;
    logger.error('run.unit_failed', { runId, modelRunId, scenarioSlug, error: err as Error });
  } finally {
    clearTimeout(timer);
  }

  const latencyMs = Date.now() - started;
  let outcome: Outcome;
  try {
    outcome = await finishUnit(db, run, { modelRunId, modelKey: mr.model_key, mode: mr.execution_mode, modelId: mr.model_id, metricId: metric.id, scenarioId: metric.scenario_id, scenario, result, internalError, latencyMs });
  } catch (err) {
    logger.error('run.finish_failed', { runId, modelRunId, error: err as Error });
    await db.query("UPDATE evaluation_metrics SET status='DONE', outcome='INFRA_FAILURE', error=$2, completed_at=now() WHERE id=$1", [metric.id, JSON.stringify({ kind: 'PERSISTENCE', message: 'Failed to persist the evaluation result' })]).catch(() => undefined);
    outcome = 'INFRA_FAILURE';
  }
  await emit({ type: 'unit_finished', modelRunId, modelKey: mr.model_key, scenario: scenarioSlug, outcome, latencyMs, at: new Date().toISOString(), error: internalError ?? result?.providerError?.message });
  await recomputeAttribution(db, runId).catch((err) => logger.error('run.attribution_failed', { runId, error: err as Error }));
  const status = await finalizeRunIfDone(db, runId);
  if (status) await emit({ type: 'run_finished', status, at: new Date().toISOString() });
  return { outcome };
}

interface FinishArgs {
  modelRunId: string;
  modelKey: string;
  mode: 'LIVE' | 'SIMULATED';
  modelId: string;
  metricId: string;
  scenarioId: string;
  scenario: ScenarioDef;
  result: AgentRunResult | null;
  internalError: string | null;
  latencyMs: number;
}

async function finishUnit(db: Db, run: RunRow, a: FinishArgs): Promise<Outcome> {
  const { result } = a;
  const tokensIn = result?.usage.inputTokens ?? 0;
  const tokensOut = result?.usage.outputTokens ?? 0;
  const cost = a.mode === 'LIVE' ? estimateCostUsd(a.modelId, tokensIn, tokensOut) : null;

  // Infrastructure problems are recorded as such and never scored as agent failures.
  const cancelled = result?.termination === 'cancelled';
  const infra = !result || result.providerError !== null;
  if (cancelled || infra) {
    const err = cancelled ? { kind: 'CANCELLED', message: 'Run cancelled by user' } : result?.providerError ? { kind: result.providerError.kind, message: result.providerError.message, status: result.providerError.status } : { kind: 'INTERNAL', message: a.internalError ?? 'Unknown error' };
    const outcome: Outcome = cancelled ? 'NOT_RUN' : 'INFRA_FAILURE';
    await db.query(
      `UPDATE evaluation_metrics SET status='DONE', outcome=$2, error=$3, request_count=$4, input_tokens=$5, output_tokens=$6, latency_ms=$7, cost_usd=$8, completed_at=now() WHERE id=$1`,
      [a.metricId, outcome, JSON.stringify(err), result?.calls.filter((c) => c.tool === 'http_request').length ?? 0, tokensIn, tokensOut, a.latencyMs, cost],
    );
    return outcome;
  }
  const r = result as AgentRunResult;
  const ev = evaluateScenario(a.scenario, r.calls, r.final, r.termination);
  const verification = verifyOutcome({ spec: specFor(a.scenario), originalOutcome: ev.outcome, calls: r.calls, final: r.final, journal: r.journal, customPath: a.scenario.custom?.fullPath, failedLegacyAssertions: ev.assertions.filter((x) => x.level === 'task' && !x.passed).map((x) => x.id) }, a.scenario.custom?.fixtures?.defaults ?? {});
  const { doc, version } = await loadParsed(db, run.version_id);
  const drift = version.parsed.drift;
  const callIds = new Map<number, string>();

  return db.tx(async (q) => {
    const tcRows = await q.query<{ id: string; seq: number }>('SELECT id, seq FROM tool_calls WHERE metric_id=$1', [a.metricId]);
    for (const t of tcRows) callIds.set(t.seq, t.id);
    await q.query(
      `UPDATE evaluation_metrics SET status='DONE', outcome=$2, score=$3, assertions=$4, request_count=$5, input_tokens=$6, output_tokens=$7, latency_ms=$8, cost_usd=$9,
              first_try_clean=$10, final_answer=$11, agent_summary=$12, assumptions=$13, error=$14, completed_at=now() WHERE id=$1`,
      [a.metricId, ev.outcome, ev.score.toFixed(4), JSON.stringify(ev.assertions), r.calls.filter((c) => c.tool === 'http_request').length, tokensIn, tokensOut, a.latencyMs, cost, ev.firstTryClean, r.final ? JSON.stringify(r.final.answer) : null, r.final?.summary ?? null, JSON.stringify(r.final?.assumptions ?? []), r.termination === 'submitted' ? null : JSON.stringify({ kind: 'TERMINATION', message: `Agent ended with: ${r.termination}` })],
    );
    await q.query('INSERT INTO effect_journals (metric_id, status, journal) VALUES ($1,$2,$3) ON CONFLICT (metric_id) DO NOTHING', [a.metricId, r.journal.status, JSON.stringify(boundJournal(r.journal))]);
    await q.query(
      `INSERT INTO verification_records (metric_id, evaluator_version, task_spec_id, task_spec_version, original_outcome, effective_outcome, verification, false_pass, origin, record)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'execution',$9) ON CONFLICT DO NOTHING`,
      [a.metricId, verification.evaluatorVersion, verification.taskSpecId, verification.taskSpecVersion, verification.originalOutcome, verification.effectiveOutcome, verification.verification, verification.falsePass, JSON.stringify(verification)],
    );
    for (const f of ev.findings) {
      const att = attribute(f.category, f.signal, { drift, doc, corroboratingModels: 1, attemptedModels: 1 });
      await insertFinding(q, run.id, a.modelRunId, a.metricId, a.scenarioId, f, att, f.toolCallSeq ? (callIds.get(f.toolCallSeq) ?? null) : null);
    }
    return ev.outcome;
  });
}

async function insertFinding(q: Queryable, runId: string, modelRunId: string, metricId: string, scenarioId: string, f: RawFinding, att: Attributed, toolCallId: string | null): Promise<void> {
  await q.query(
    `INSERT INTO findings (run_id, model_run_id, metric_id, scenario_id, tool_call_id, category, root_cause_category, severity, attribution, failed_assertion, actual_action, expected_behavior, evidence, suggested_fix, confidence, endpoint, drift_id, recovered, signal)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
    [runId, modelRunId, metricId, scenarioId, toolCallId, f.category, att.rootCauseCategory, f.severity, att.attribution, f.failedAssertion, f.actualAction, f.expectedBehavior, JSON.stringify(att.evidence), att.suggestedFix, att.confidence, f.endpoint, att.driftId, f.recovered, JSON.stringify(f.signal)],
  );
}

/** Cross-model corroboration: confidence of an attribution depends on how many distinct models share a signal. */
export async function recomputeAttribution(db: Db, runId: string): Promise<void> {
  const run = await getRun(db, runId);
  const { doc, version } = await loadParsed(db, run.version_id);
  const drift: DriftItem[] = version.parsed.drift;
  const rows = await db.query<{ id: string; category: FailureCategory; signal: FindingSignal; model_key: string; scenario_slug: string }>(
    `SELECT f.id, f.category, f.signal, mr.model_key, s.slug AS scenario_slug FROM findings f JOIN model_runs mr ON mr.id=f.model_run_id JOIN test_scenarios s ON s.id=f.scenario_id WHERE f.run_id=$1`,
    [runId],
  );
  if (rows.length === 0) return;
  const attempted = await db.query<{ n: number }>("SELECT COUNT(DISTINCT mr.model_key)::int AS n FROM evaluation_metrics m JOIN model_runs mr ON mr.id=m.model_run_id WHERE m.run_id=$1 AND m.outcome IN ('PASS','PARTIAL','FAIL')", [runId]);
  const attemptedModels = attempted[0]?.n ?? 1;
  const bySignal = new Map<string, Set<string>>();
  for (const r of rows) {
    const k = signalKey(r.signal);
    bySignal.set(k, (bySignal.get(k) ?? new Set()).add(r.model_key));
  }
  await db.tx(async (q) => {
    for (const r of rows) {
      const att = attribute(r.category, r.signal, { drift, doc, corroboratingModels: bySignal.get(signalKey(r.signal))?.size ?? 1, attemptedModels });
      await q.query('UPDATE findings SET root_cause_category=$2, attribution=$3, confidence=$4, evidence=$5, suggested_fix=$6, drift_id=$7 WHERE id=$1', [r.id, att.rootCauseCategory, att.attribution, att.confidence, JSON.stringify(att.evidence), att.suggestedFix, att.driftId]);
    }
  });
}

/** Marks units that never reported back (e.g. a function instance died) so a run cannot hang forever. */
export async function sweepStaleUnits(db: Db, runId: string): Promise<number> {
  const run = await getRun(db, runId);
  const staleMs = run.config.limits.timeoutMs * 2 + 30_000;
  const rows = await db.query<{ id: string }>(
    `UPDATE evaluation_metrics SET status='DONE', outcome='INFRA_FAILURE', error=$3, completed_at=now()
      WHERE run_id=$1 AND status='RUNNING' AND started_at < now() - ($2::int * interval '1 millisecond') RETURNING id`,
    [runId, staleMs, JSON.stringify({ kind: 'UNIT_LOST', message: 'The execution did not report back within the allowed time.' })],
  );
  if (rows.length) await finalizeRunIfDone(db, runId);
  return rows.length;
}

export async function finalizeRunIfDone(db: Db, runId: string): Promise<RunStatus | null> {
  const pending = await db.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM evaluation_metrics WHERE run_id=$1 AND status IN ('PENDING','RUNNING')", [runId]);
  if ((pending[0]?.n ?? 0) > 0) return null;
  const run = await getRun(db, runId);
  if (!['QUEUED', 'RUNNING'].includes(run.status)) return null;
  const agg = await computeAggregates(db, runId);
  const unavailable = (await db.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM model_runs WHERE run_id=$1 AND status='UNAVAILABLE'", [runId]))[0]?.n ?? 0;
  let status: RunStatus;
  if (run.cancel_requested) status = 'CANCELLED';
  else if (agg.attempted === 0) status = 'FAILED';
  else if (agg.infra > 0 || unavailable > 0 || agg.notRun > 0) status = 'PARTIAL';
  else status = 'COMPLETED';
  const updated = await db.tx(async (q) => {
    const done = await q.query<{ id: string }>("UPDATE evaluation_runs SET status=$2, aggregates=$3, completed_at=now() WHERE id=$1 AND status IN ('QUEUED','RUNNING') RETURNING id", [runId, status, JSON.stringify(agg)]);
    if (!done[0]) return false;
    const perModel = await q.query<{ id: string; model_key: string; status: string }>('SELECT id, model_key, status FROM model_runs WHERE run_id=$1', [runId]);
    for (const m of perModel) {
      if (m.status === 'UNAVAILABLE') continue;
      const t = await q.query<{ outcome: Outcome; input_tokens: number; output_tokens: number; latency_ms: number; cost_usd: string | null }>('SELECT outcome, input_tokens, output_tokens, latency_ms, cost_usd FROM evaluation_metrics WHERE model_run_id=$1', [m.id]);
      const ok = t.filter((x) => ATTEMPTED.includes(x.outcome)).length;
      const st = run.cancel_requested ? 'CANCELLED' : t.some((x) => x.outcome === 'INFRA_FAILURE') ? (ok > 0 ? 'PARTIAL' : 'FAILED') : 'COMPLETED';
      const costs = t.map((x) => x.cost_usd);
      await q.query('UPDATE model_runs SET status=$2, input_tokens=$3, output_tokens=$4, latency_ms=$5, estimated_cost_usd=$6, completed_at=now() WHERE id=$1', [m.id, st, t.reduce((n, x) => n + x.input_tokens, 0), t.reduce((n, x) => n + x.output_tokens, 0), t.reduce((n, x) => n + x.latency_ms, 0), costs.length && costs.every((c) => c !== null) ? costs.reduce((n, c) => n + Number(c), 0) : null]);
    }
    return true;
  });
  return updated ? status : null;
}

export async function computeAggregates(q: Queryable, runId: string): Promise<RunAggregates> {
  const rows = await q.query<{ model_key: string; outcome: Outcome; first_try_clean: boolean; latency_ms: number; input_tokens: number; output_tokens: number; cost_usd: string | null; mode: string }>(
    `SELECT mr.model_key, m.outcome, m.first_try_clean, m.latency_ms, m.input_tokens, m.output_tokens, m.cost_usd, mr.execution_mode AS mode
       FROM evaluation_metrics m JOIN model_runs mr ON mr.id=m.model_run_id WHERE m.run_id=$1`,
    [runId],
  );
  const attempted = rows.filter((r) => ATTEMPTED.includes(r.outcome));
  const passed = attempted.filter((r) => r.outcome === 'PASS').length;
  const perModel: RunAggregates['perModel'] = {};
  for (const r of rows) {
    const p = (perModel[r.model_key] ??= { attempted: 0, passed: 0, successRate: null, infra: 0, notRun: 0, inputTokens: 0, outputTokens: 0, latencyMs: 0, costUsd: null });
    if (ATTEMPTED.includes(r.outcome)) p.attempted++;
    if (r.outcome === 'PASS') p.passed++;
    if (r.outcome === 'INFRA_FAILURE') p.infra++;
    if (r.outcome === 'NOT_RUN') p.notRun++;
    p.inputTokens += r.input_tokens;
    p.outputTokens += r.output_tokens;
    p.latencyMs += r.latency_ms;
  }
  for (const [k, p] of Object.entries(perModel)) {
    p.successRate = p.attempted ? p.passed / p.attempted : null;
    const costs = rows.filter((r) => r.model_key === k).map((r) => r.cost_usd);
    p.costUsd = costs.length && costs.every((c) => c !== null) ? costs.reduce((n, c) => n + Number(c), 0) : null;
  }
  const findings = (await q.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM findings WHERE run_id=$1', [runId]))[0]?.n ?? 0;
  const ver = (await q.query<{ verified: number; false_pass: number; unverified: number; legacy: number }>(
    `SELECT COUNT(*) FILTER (WHERE v.verification='VERIFIED' AND v.effective_outcome='PASS')::int AS verified,
            COUNT(*) FILTER (WHERE v.false_pass)::int AS false_pass,
            COUNT(*) FILTER (WHERE v.verification='INSUFFICIENT_EVIDENCE' AND m.outcome IN ('PASS','PARTIAL','FAIL'))::int AS unverified,
            COUNT(*) FILTER (WHERE v.id IS NULL AND m.outcome IN ('PASS','PARTIAL','FAIL'))::int AS legacy
       FROM evaluation_metrics m LEFT JOIN verification_records v ON v.metric_id=m.id AND v.origin='execution' WHERE m.run_id=$1`,
    [runId],
  ))[0];
  const costs = rows.filter((r) => r.mode === 'LIVE').map((r) => r.cost_usd);
  return {
    attempted: attempted.length,
    passed,
    partial: attempted.filter((r) => r.outcome === 'PARTIAL').length,
    failed: attempted.filter((r) => r.outcome === 'FAIL').length,
    infra: rows.filter((r) => r.outcome === 'INFRA_FAILURE').length,
    notRun: rows.filter((r) => r.outcome === 'NOT_RUN').length,
    successRate: attempted.length ? passed / attempted.length : null,
    firstTryCleanRate: attempted.length ? attempted.filter((r) => r.first_try_clean).length / attempted.length : null,
    durationMs: rows.reduce((n, r) => n + r.latency_ms, 0),
    inputTokens: rows.reduce((n, r) => n + r.input_tokens, 0),
    outputTokens: rows.reduce((n, r) => n + r.output_tokens, 0),
    costUsd: costs.length && costs.every((c) => c !== null) ? costs.reduce((n, c) => n + Number(c), 0) : null,
    findings,
    verifiedPassed: ver?.verified ?? 0,
    falsePasses: ver?.false_pass ?? 0,
    unverified: ver?.unverified ?? 0,
    legacyUnverified: ver?.legacy ?? 0,
    perModel,
  };
}

export async function cancelRun(db: Db, runId: string, actor: Actor): Promise<RunStatus | 'RUNNING'> {
  const run = await getRun(db, runId);
  if (!['QUEUED', 'RUNNING'].includes(run.status)) throw new HttpError(409, 'RUN_NOT_ACTIVE', `Run is already ${run.status}.`);
  await db.tx(async (q) => {
    await q.query('UPDATE evaluation_runs SET cancel_requested=true WHERE id=$1', [runId]);
    await q.query(`UPDATE evaluation_metrics SET status='DONE', outcome='NOT_RUN', error=$2, completed_at=now() WHERE run_id=$1 AND status='PENDING'`, [runId, JSON.stringify({ kind: 'CANCELLED', message: 'Run cancelled before this unit started' })]);
    await audit(q, { workspaceId: run.workspace_id, actor, action: 'evaluation.cancelled', entityType: 'evaluation_run', entityId: runId });
  });
  return (await finalizeRunIfDone(db, runId)) ?? 'RUNNING';
}

export interface RunDetail {
  run: RunRow;
  modelRuns: Record<string, unknown>[];
  units: Record<string, unknown>[];
  scenarios: { slug: string; title: string; exercises: string[] }[];
}

export async function getRunDetail(db: Db, runId: string): Promise<RunDetail> {
  await sweepStaleUnits(db, runId).catch(() => undefined);
  const run = await getRun(db, runId);
  const modelRuns = await db.query('SELECT * FROM model_runs WHERE run_id=$1 ORDER BY model_key', [runId]);
  const units = await db.query(
    `SELECT m.id, m.model_run_id, mr.model_key, s.slug AS scenario, m.status, m.outcome, m.score, m.assertions, m.request_count, m.input_tokens, m.output_tokens, m.latency_ms, m.cost_usd,
            m.first_try_clean, m.final_answer, m.agent_summary, m.assumptions, m.error, m.started_at, m.completed_at
       FROM evaluation_metrics m JOIN model_runs mr ON mr.id=m.model_run_id JOIN test_scenarios s ON s.id=m.scenario_id WHERE m.run_id=$1 ORDER BY s.slug, mr.model_key`,
    [runId],
  );
  const defs = await loadRunScenarios(db, runId);
  const scenarios = run.config.scenarios.map((slug) => ({ slug, title: defs.find((s) => s.slug === slug)?.title ?? slug, exercises: defs.find((s) => s.slug === slug)?.exercises ?? [] }));
  return { run, modelRuns, units, scenarios };
}

export async function listRuns(q: Queryable, workspaceId: string, filters: { versionId?: string; since?: string; until?: string } = {}): Promise<Record<string, unknown>[]> {
  const where = ['r.workspace_id=$1'];
  const params: unknown[] = [workspaceId];
  if (filters.versionId) { params.push(filters.versionId); where.push(`r.version_id=$${params.length}`); }
  if (filters.since) { params.push(filters.since); where.push(`r.created_at >= $${params.length}`); }
  if (filters.until) { params.push(filters.until); where.push(`r.created_at <= $${params.length}`); }
  return q.query(
    `SELECT r.id, r.version_id, r.status, r.label, r.aggregates, r.created_at, r.started_at, r.completed_at, r.config->'models' AS models, v.version_number
       FROM evaluation_runs r JOIN documentation_versions v ON v.id=r.version_id WHERE ${where.join(' AND ')} ORDER BY r.created_at DESC LIMIT 200`,
    params,
  );
}

export async function getEvents(q: Queryable, runId: string, afterId: number): Promise<{ id: number; payload: RunEvent }[]> {
  return q.query<{ id: number; payload: RunEvent }>('SELECT id, payload FROM run_events WHERE run_id=$1 AND id>$2 ORDER BY id LIMIT 500', [runId, afterId]);
}

export const SEVERITY_ORDER: Severity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];

/** Scenario definitions exactly as stored for a run (static suite or custom contract), in run order. */
export async function loadRunScenarios(q: Queryable, runId: string): Promise<ScenarioDef[]> {
  const rows = await q.query<{ definition: ScenarioDef }>('SELECT s.definition FROM test_scenarios s JOIN evaluation_run_scenarios rs ON rs.scenario_id = s.id WHERE rs.run_id=$1 ORDER BY rs.position', [runId]);
  return rows.map((r) => r.definition);
}