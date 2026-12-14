/**
 * Experiments: the same scenarios, models, limits and fixtures run against two documentation versions.
 *   - "sentence": one edited span of text (Test this sentence).
 *   - "pr": a unified diff, as in a documentation pull request (PR check).
 * Every result shown is read from persisted executions. Replays add attempts; they never overwrite recorded ones.
 */
import { randomBytes } from 'node:crypto';
import { applyPatch, parsePatch } from 'diff';
import { efficiencyHeadline, thinEvidence, observedScore, buildRows, overallVerdict, tallyTraces, type ExperimentCell, type ExperimentFinding, type ExperimentMeta, type ExperimentResponse, type ExperimentTrace, type ChangedHunk } from '../../shared/experiment.ts';
import { apiRequests } from '../../shared/divergence.ts';
import type { DocPage, ModelAvailability, RunLabel, RunLimits, TraceToolCall } from '../../shared/types.ts';
import type { Db, Queryable } from '../db/client.ts';
import { estimateTokens, renderSnapshot } from '../ingest/parse.ts';
import { DEFAULT_LIMITS, listAvailability } from '../models/registry.ts';
import { HttpError } from '../util.ts';
import { audit, findOrCreateVersion, getPassages, getVersion, type Actor, type VersionRow } from './docs.ts';
import { createRun, estimateRun, loadRunScenarios, resolveScenarios, sweepStaleUnits } from './runs.ts';
import { verificationsFor } from '../verify/persist.ts';

export interface CreateExperimentInput {
  kind: 'sentence' | 'pr';
  versionId: string;
  title?: string;
  models: string[];
  scenarios: string[];
  attempts: number;
  limits?: Partial<RunLimits>;
  replayBudget: number;
  confirmLive?: boolean;
  idempotencyKey?: string;
  sentence?: { page: string; startLine: number; endLine: number; replacement: string };
  diff?: string;
}

interface ExpRow {
  id: string;
  workspace_id: string;
  kind: 'sentence' | 'pr';
  title: string;
  base_version_id: string;
  head_version_id: string;
  scenarios: string[];
  models: { key: string; modelId: string; mode: 'LIVE' | 'SIMULATED' }[];
  attempts: number;
  limits: RunLimits;
  label: RunLabel;
  target: { page: string; startLine: number; endLine: number } | null;
  original_text: string | null;
  replacement_text: string | null;
  diff_text: string | null;
  changed_lines: ChangedHunk[] | null;
  replay_budget: number;
  replays_used: number;
  share_token: string | null;
  published_at: string | null;
  created_at: string;
}

const MAX_SPAN_LINES = 40;
const MAX_DIFF_BYTES = 200_000;

// ---------------------------------------------------------------- building the head version
export function applySentenceEdit(pages: DocPage[], s: NonNullable<CreateExperimentInput['sentence']>): { pages: DocPage[]; original: string } {
  const page = pages.find((p) => p.name === s.page);
  if (!page) throw new HttpError(400, 'UNKNOWN_PAGE', `Page "${s.page}" does not exist in this version.`);
  const lines = page.content.split('\n');
  if (!Number.isInteger(s.startLine) || !Number.isInteger(s.endLine) || s.startLine < 1 || s.endLine < s.startLine || s.endLine > lines.length) throw new HttpError(400, 'INVALID_RANGE', `Lines must satisfy 1 ≤ start ≤ end ≤ ${lines.length}.`);
  if (s.endLine - s.startLine + 1 > MAX_SPAN_LINES) throw new HttpError(400, 'SPAN_TOO_LARGE', `Select at most ${MAX_SPAN_LINES} lines. An experiment should change one thing.`);
  if (s.replacement.length > 6000) throw new HttpError(400, 'REPLACEMENT_TOO_LARGE', 'The replacement is too long (6000 characters).');
  const original = lines.slice(s.startLine - 1, s.endLine).join('\n');
  const replacement = s.replacement.replace(/\r\n?/g, '\n');
  if (replacement === original) throw new HttpError(400, 'NO_CHANGE', 'The replacement is identical to the original text, so there is nothing to compare. Edit the sentence first.');
  const next = [...lines.slice(0, s.startLine - 1), ...replacement.split('\n'), ...lines.slice(s.endLine)];
  return { pages: pages.map((p) => (p.name === s.page ? { ...p, content: next.join('\n') } : p)), original };
}

export function applyUnifiedDiff(pages: DocPage[], diffText: string, versionNumber: number): { pages: DocPage[]; hunks: ChangedHunk[] } {
  const text = diffText.replace(/\r\n?/g, '\n');
  if (Buffer.byteLength(text) > MAX_DIFF_BYTES) throw new HttpError(413, 'DIFF_TOO_LARGE', 'The diff is larger than 200 KB.');
  let patches: ReturnType<typeof parsePatch>;
  try {
    patches = parsePatch(text).filter((p) => p.hunks.length > 0);
  } catch (e) {
    throw new HttpError(400, 'DIFF_INVALID', `The diff could not be parsed: ${(e as Error).message.slice(0, 160)}`);
  }
  if (patches.length === 0) throw new HttpError(400, 'DIFF_EMPTY', 'The diff has no hunks. Provide a unified diff (git diff / diff -u output).');
  const out = pages.map((p) => ({ ...p }));
  const hunks: ChangedHunk[] = [];
  for (const patch of patches) {
    const raw = (patch.newFileName && patch.newFileName !== '/dev/null' ? patch.newFileName : patch.oldFileName) ?? '';
    const clean = raw.replace(/^[ab]\//, '').replace(/\t.*$/, '');
    const page = out.find((p) => p.name === clean) ?? out.find((p) => clean.endsWith(`/${p.name}`) || clean === p.name) ?? (out.length === 1 ? out[0] : undefined);
    if (!page) throw new HttpError(422, 'DIFF_PAGE_NOT_FOUND', `The diff touches "${clean}", which is not a page of this documentation version (${pages.map((p) => p.name).join(', ')}).`);
    const result = applyPatch(page.content, patch);
    if (result === false) throw new HttpError(409, 'DIFF_CONFLICT', `The diff does not apply cleanly to documentation version ${versionNumber} (${page.name}). Rebase the pull request on the version being tested.`);
    page.content = result;
    for (const h of patch.hunks) {
      let o = h.oldStart;
      let n = h.newStart;
      const hunk: ChangedHunk = { page: page.name, oldStart: h.oldStart, newStart: h.newStart, removed: [], added: [] };
      for (const l of h.lines) {
        if (l.startsWith('-')) hunk.removed.push({ line: o++, text: l.slice(1) });
        else if (l.startsWith('+')) hunk.added.push({ line: n++, text: l.slice(1) });
        else if (!l.startsWith('\\')) {
          o++;
          n++;
        }
      }
      hunks.push(hunk);
    }
  }
  return { pages: out, hunks };
}

// ---------------------------------------------------------------- create
const pinOf = (models: ExpRow['models']): Record<string, string> => Object.fromEntries(models.map((m) => [m.key, m.modelId]));

async function createAttemptRuns(db: Db, exp: ExpRow, attempt: number, origin: 'owner' | 'public_replay', actor: Actor, idem?: boolean): Promise<string[]> {
  const ids: string[] = [];
  try {
    for (const variant of ['base', 'head'] as const) {
      const { run } = await createRun(
        db,
        { versionId: variant === 'base' ? exp.base_version_id : exp.head_version_id, models: exp.models.map((m) => m.key), scenarios: exp.scenarios, limits: exp.limits, confirmLive: true, experimentId: exp.id, variant, attempt, origin, pinModelIds: pinOf(exp.models), idempotencyKey: idem ? `${exp.id}-${variant}-${attempt}` : undefined },
        actor,
      );
      ids.push(run.id);
    }
  } catch (e) {
    if (ids.length) await db.query('DELETE FROM evaluation_runs WHERE id = ANY($1::uuid[])', [ids]);
    throw e;
  }
  return ids;
}

export async function createExperiment(db: Db, input: CreateExperimentInput, actor: Actor): Promise<{ id: string; reused: boolean }> {
  if (input.models.length < 1 || input.models.length > 2) throw new HttpError(400, 'INVALID_MODELS', 'An experiment compares two models at most. Select one or two.');
  if (!Number.isInteger(input.attempts) || input.attempts < 1 || input.attempts > 5) throw new HttpError(400, 'INVALID_ATTEMPTS', 'Attempts per model must be between 1 and 5.');
  if (!Number.isInteger(input.replayBudget) || input.replayBudget < 0 || input.replayBudget > 10) throw new HttpError(400, 'INVALID_BUDGET', 'The replay budget must be between 0 and 10.');
  if (input.scenarios.length < 1 || input.scenarios.length > 6) throw new HttpError(400, 'NO_SCENARIOS', 'Select between 1 and 6 scenarios.');
  const base = await getVersion(db, input.versionId);
  if (input.idempotencyKey) {
    const [prior] = await db.query<{ id: string }>('SELECT id FROM experiments WHERE workspace_id=$1 AND idempotency_key=$2', [base.workspace_id, input.idempotencyKey]);
    if (prior) return { id: prior.id, reused: true };
  }
  const scenarioDefs = await resolveScenarios(db, base.workspace_id, [...new Set(input.scenarios)]);

  let headPages: DocPage[];
  let original: string | null = null;
  let replacement: string | null = null;
  let hunks: ChangedHunk[] | null = null;
  let target: ExpRow['target'] = null;
  if (input.kind === 'sentence') {
    if (!input.sentence) throw new HttpError(400, 'INVALID_REQUEST', 'A sentence experiment needs the lines to replace and the replacement text.');
    const r = applySentenceEdit(base.pages, input.sentence);
    headPages = r.pages;
    original = r.original;
    replacement = input.sentence.replacement.replace(/\r\n?/g, '\n');
    target = { page: input.sentence.page, startLine: input.sentence.startLine, endLine: input.sentence.endLine };
  } else {
    if (!input.diff) throw new HttpError(400, 'INVALID_REQUEST', 'A PR check needs a unified diff.');
    const r = applyUnifiedDiff(base.pages, input.diff, base.version_number);
    headPages = r.pages;
    hunks = r.hunks;
  }

  // Resolve models, pre-flight cost confirmation, and pin model IDs.
  const avail = listAvailability(process.env);
  const chosen = [...new Set(input.models)].map((k) => avail.find((a) => a.key === k)).filter((a): a is ModelAvailability => !!a);
  if (chosen.length !== new Set(input.models).size) throw new HttpError(400, 'UNKNOWN_MODEL', 'Unknown model key.');
  const runnable = chosen.filter((c) => c.status !== 'UNAVAILABLE');
  if (runnable.length === 0) throw new HttpError(409, 'NO_AVAILABLE_MODELS', 'None of the selected models is available.', chosen.map((c) => ({ key: c.key, reason: c.reason })));
  const limits = { ...DEFAULT_LIMITS, ...input.limits };
  if (runnable.some((c) => c.mode === 'LIVE') && !input.confirmLive) {
    const tokens = estimateTokens(renderSnapshot(await getPassages(db, base.id)));
    throw new HttpError(412, 'CONFIRMATION_REQUIRED', 'This experiment makes billable inference calls. Confirm the estimate to proceed.', { ...estimateRun(runnable, scenarioDefs.length * 2 * input.attempts, tokens, limits), replaysAllowed: input.replayBudget });
  }
  const label: RunLabel = chosen.every((c) => c.mode === 'SIMULATED') ? 'SIMULATED' : chosen.every((c) => c.mode === 'LIVE') ? 'LIVE' : 'MIXED';

  const head = await db.tx((q) => findOrCreateVersion(q, base, headPages, input.kind === 'sentence' ? 'Experiment: edited sentence' : 'Experiment: documentation PR applied', actor));
  const title = input.title?.trim().slice(0, 200) || (input.kind === 'sentence' ? `Does this sentence matter? ${scenarioDefs[0]?.title ?? ''}`.trim() : `Docs PR check (${hunks?.length ?? 0} hunk${hunks?.length === 1 ? '' : 's'})`);
  const [row] = await db.query<ExpRow>(
    `INSERT INTO experiments (workspace_id, kind, title, base_version_id, head_version_id, scenarios, models, attempts, limits, label, target, original_text, replacement_text, diff_text, changed_lines, replay_budget, idempotency_key, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
    [base.workspace_id, input.kind, title, base.id, head.id, scenarioDefs.map((s) => s.slug), JSON.stringify(chosen.map((c) => ({ key: String(c.key), modelId: c.modelId, mode: c.mode }))), input.attempts, JSON.stringify(limits), label, target ? JSON.stringify(target) : null, original, replacement, input.diff ?? null, hunks ? JSON.stringify(hunks) : null, input.replayBudget, input.idempotencyKey ?? null, actor.name],
  );
  const exp = row as ExpRow;
  try {
    for (let attempt = 1; attempt <= input.attempts; attempt++) await createAttemptRuns(db, exp, attempt, 'owner', actor, true);
  } catch (e) {
    await db.query('DELETE FROM experiments WHERE id=$1', [exp.id]); // cascades to any runs created so far
    throw e;
  }
  await db.tx((q) => audit(q, { workspaceId: base.workspace_id, actor, action: 'experiment.created', entityType: 'experiment', entityId: exp.id, detail: { kind: input.kind, baseVersion: base.version_number, headVersion: head.version_number, models: chosen.map((c) => c.key), scenarios: input.scenarios, attempts: input.attempts, label } }));
  return { id: exp.id, reused: false };
}

// ---------------------------------------------------------------- read model
export async function getExperimentRow(q: Queryable, id: string): Promise<ExpRow> {
  const [r] = await q.query<ExpRow>('SELECT * FROM experiments WHERE id=$1', [id]);
  if (!r) throw new HttpError(404, 'EXPERIMENT_NOT_FOUND', 'Experiment not found.');
  return r;
}

export async function getPublishedRow(q: Queryable, token: string): Promise<ExpRow> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) throw new HttpError(404, 'EXPERIMENT_NOT_FOUND', 'This link does not exist or is no longer shared.');
  const [r] = await q.query<ExpRow>('SELECT * FROM experiments WHERE share_token=$1 AND published_at IS NOT NULL', [token]);
  if (!r) throw new HttpError(404, 'EXPERIMENT_NOT_FOUND', 'This link does not exist or is no longer shared.');
  return r;
}

function dailyCap(): number {
  const n = Number(process.env.WT_PUBLIC_REPLAYS_PER_DAY);
  return Number.isFinite(n) && n >= 0 && process.env.WT_PUBLIC_REPLAYS_PER_DAY !== undefined && process.env.WT_PUBLIC_REPLAYS_PER_DAY !== '' ? n : 20;
}

async function dailyReplaysUsed(q: Queryable): Promise<number> {
  return (await q.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM evaluation_runs WHERE origin='public_replay' AND variant='base' AND created_at > now() - interval '1 day'"))[0]?.n ?? 0;
}

interface UnitRowDb {
  run_id: string;
  variant: 'base' | 'head';
  attempt: number;
  origin: 'owner' | 'public_replay';
  run_status: string;
  metric_id: string;
  model_run_id: string;
  status: 'PENDING' | 'RUNNING' | 'DONE';
  outcome: ExperimentTrace['outcome'];
  request_count: number;
  latency_ms: number;
  input_tokens: number;
  output_tokens: number;
  completed_at: string | null;
  final_answer: unknown;
  assumptions: string[];
  error: ExperimentTrace['error'];
  assertions: ExperimentTrace['assertions'];
  scenario: string;
  model_key: string;
  model_id: string;
  execution_mode: 'LIVE' | 'SIMULATED';
  mr_status: string;
  unavailable_reason: string | null;
}

export async function buildExperimentResponse(q: Queryable, exp: ExpRow, owner: boolean): Promise<ExperimentResponse> {
  const runIds = (await q.query<{ id: string; status: string }>('SELECT id, status FROM evaluation_runs WHERE experiment_id=$1 ORDER BY created_at', [exp.id]));
  for (const r of runIds) if (r.status === 'RUNNING' || r.status === 'QUEUED') await sweepStaleUnits(q as Db, r.id).catch(() => undefined);

  const units = await q.query<UnitRowDb>(
    `SELECT r.id AS run_id, r.variant, r.attempt, r.origin, r.status AS run_status, m.id AS metric_id, m.model_run_id, m.status, m.outcome, m.request_count, m.latency_ms, m.input_tokens, m.output_tokens,
            m.completed_at, m.final_answer, m.assumptions, m.error, m.assertions, s.slug AS scenario, mr.model_key, mr.model_id, mr.execution_mode, mr.status AS mr_status, mr.unavailable_reason
       FROM evaluation_runs r JOIN model_runs mr ON mr.run_id=r.id JOIN evaluation_metrics m ON m.model_run_id=mr.id JOIN test_scenarios s ON s.id=m.scenario_id
      WHERE r.experiment_id=$1 ORDER BY r.attempt, r.variant, mr.model_key, s.slug`,
    [exp.id],
  );
  const metricIds = units.map((u) => u.metric_id);
  const callRows = metricIds.length
    ? await q.query<{ metric_id: string } & Omit<TraceToolCall, 'id' | 'evidencePassageIds'> & { evidence_passage_ids: string[]; id: string; tool_name: string; normalized_path: string | null; status_code: number | null; duration_ms: number }>(
        `SELECT id, metric_id, seq, turn, tool_name, method, url, normalized_path, status_code, request, response, violations, evidence_passage_ids, duration_ms FROM tool_calls WHERE metric_id = ANY($1::uuid[]) ORDER BY metric_id, seq`,
        [metricIds],
      )
    : [];
  const findingRows = metricIds.length
    ? await q.query<{ metric_id: string; category: ExperimentFinding['category']; severity: ExperimentFinding['severity']; attribution: ExperimentFinding['attribution']; failed_assertion: string; actual_action: string; expected_behavior: string; suggested_fix: string; recovered: boolean; confidence: string }>(
        'SELECT metric_id, category, severity, attribution, failed_assertion, actual_action, expected_behavior, suggested_fix, recovered, confidence FROM findings WHERE metric_id = ANY($1::uuid[]) ORDER BY created_at',
        [metricIds],
      )
    : [];
  const vmap = await verificationsFor(q, metricIds);
  const effectCounts = new Map<string, number>();
  if (metricIds.length) {
    for (const r of await q.query<{ metric_id: string; n: number }>(`SELECT metric_id, jsonb_array_length(COALESCE(journal->'effects','[]'::jsonb)) - (SELECT COUNT(*)::int FROM jsonb_array_elements(COALESCE(journal->'effects','[]'::jsonb)) e WHERE e->>'kind'='replay') AS n FROM effect_journals WHERE metric_id = ANY($1::uuid[])`, [metricIds])) effectCounts.set(r.metric_id, Number(r.n));
  }
  const callsBy = new Map<string, TraceToolCall[]>();
  for (const c of callRows) {
    const list = callsBy.get(c.metric_id) ?? [];
    list.push({ id: c.id, seq: c.seq, turn: c.turn, tool: c.tool_name, method: c.method ?? undefined, url: c.url ?? undefined, normalizedPath: c.normalized_path ?? undefined, request: c.request, response: c.response, statusCode: c.status_code ?? undefined, violations: c.violations, evidencePassageIds: c.evidence_passage_ids, durationMs: c.duration_ms });
    callsBy.set(c.metric_id, list);
  }
  const findingsBy = new Map<string, ExperimentFinding[]>();
  for (const f of findingRows) {
    const list = findingsBy.get(f.metric_id) ?? [];
    list.push({ category: f.category, severity: f.severity, attribution: f.attribution, failedAssertion: f.failed_assertion, actualAction: f.actual_action, expectedBehavior: f.expected_behavior, suggestedFix: f.suggested_fix, recovered: f.recovered, confidence: Number(f.confidence) });
    findingsBy.set(f.metric_id, list);
  }

  const cellMap = new Map<string, ExperimentCell>();
  for (const u of units) {
    const k = `${u.variant}|${u.model_key}|${u.scenario}`;
    const cell = cellMap.get(k) ?? { variant: u.variant, modelKey: u.model_key, modelId: u.model_id, mode: u.execution_mode, scenario: u.scenario, traces: [], unavailableReason: u.mr_status === 'UNAVAILABLE' ? u.unavailable_reason : null };
    cell.traces.push({
      metricId: u.metric_id,
      runId: u.run_id,
      attempt: u.attempt,
      origin: u.origin,
      status: u.status,
      outcome: u.outcome,
      requestCount: u.request_count,
      latencyMs: u.latency_ms,
      inputTokens: u.input_tokens,
      outputTokens: u.output_tokens,
      completedAt: u.completed_at,
      finalAnswer: u.final_answer,
      assumptions: u.assumptions ?? [],
      error: u.error,
      assertions: u.assertions ?? [],
      calls: callsBy.get(u.metric_id) ?? [],
      findings: findingsBy.get(u.metric_id) ?? [],
      ...(vmap.get(u.metric_id) ? { verification: vmap.get(u.metric_id)?.verification, effectiveOutcome: vmap.get(u.metric_id)?.effectiveOutcome, falsePass: vmap.get(u.metric_id)?.falsePass } : {}),
      effects: effectCounts.has(u.metric_id) ? (effectCounts.get(u.metric_id) as number) : null,
    });
    cellMap.set(k, cell);
  }
  const cells = [...cellMap.values()];

  const firstRun = runIds[0]?.id;
  const defs = firstRun ? await loadRunScenarios(q, firstRun) : [];
  const titles = Object.fromEntries(defs.map((d) => [d.slug, d.title]));
  const rows = buildRows(cells, titles);

  const [bv, hv] = [await getVersion(q, exp.base_version_id), await getVersion(q, exp.head_version_id)];
  const [fx] = firstRun ? await q.query<{ fixture_hash: string; scenario_set_hash: string }>('SELECT fixture_hash, scenario_set_hash FROM evaluation_runs WHERE id=$1', [firstRun]) : [];
  let context: ExperimentMeta['context'] = null;
  if (exp.kind === 'sentence' && exp.target) {
    const lines = bv.pages.find((p) => p.name === exp.target?.page)?.content.split('\n') ?? [];
    const from = Math.max(0, exp.target.startLine - 1 - 3);
    context = { before: lines.slice(from, exp.target.startLine - 1), after: lines.slice(exp.target.endLine, exp.target.endLine + 3), firstLine: from + 1 };
  }

  // PR checks: which scenarios touch a changed line, via the passages their requests cited.
  const affected: ExperimentResponse['affected'] = {};
  if (exp.kind === 'pr' && exp.changed_lines) {
    const [bp, hp] = [await getPassages(q, exp.base_version_id), await getPassages(q, exp.head_version_id)];
    const baseIds = new Set(bp.map((p) => p.id));
    const headIds = new Set(hp.map((p) => p.id));
    for (const slug of exp.scenarios) {
      const lines = new Set<string>();
      for (const u of units.filter((x) => x.scenario === slug)) {
        const cited = new Set((callsBy.get(u.metric_id) ?? []).flatMap((c) => c.evidencePassageIds));
        const side = u.variant === 'base' ? { passages: bp, other: headIds } : { passages: hp, other: baseIds };
        for (const p of side.passages) {
          if (!cited.has(p.id) || side.other.has(p.id)) continue; // unchanged passages are not "touched"
          for (const h of exp.changed_lines.filter((x) => x.page === p.page)) {
            const list = u.variant === 'base' ? h.removed : h.added;
            for (const l of list) if (l.line >= p.startLine && l.line <= p.endLine) lines.add(`${p.page}:${l.line}`);
          }
        }
      }
      affected[slug] = { touchesChange: lines.size > 0, lines: [...lines].sort() };
    }
  }

  const replayRuns = runIds.length ? await q.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM evaluation_runs WHERE experiment_id=$1 AND origin='public_replay' AND status IN ('QUEUED','RUNNING')", [exp.id]) : [{ n: 0 }];
  const pending = units.filter((u) => u.status === 'PENDING' && u.mr_status !== 'UNAVAILABLE' && (owner || u.origin === 'public_replay'));
  const orderOf = new Map(runIds.map((r, i) => [r.id, i]));
  const pendingUnits = pending.sort((a, b) => (orderOf.get(a.run_id) ?? 0) - (orderOf.get(b.run_id) ?? 0)).map((u) => ({ runId: u.run_id, modelRunId: u.model_run_id, modelKey: u.model_key, scenario: u.scenario }));

  const meta: ExperimentMeta = {
    id: exp.id,
    workspaceId: exp.workspace_id,
    kind: exp.kind,
    title: exp.title,
    label: exp.label,
    attempts: exp.attempts,
    limits: exp.limits,
    baseVersion: { id: bv.id, number: bv.version_number },
    headVersion: { id: hv.id, number: hv.version_number },
    models: exp.models,
    scenarios: exp.scenarios.map((slug) => ({ slug, title: titles[slug] ?? slug })),
    target: exp.target,
    originalText: exp.original_text,
    replacementText: exp.replacement_text,
    context,
    diffText: exp.diff_text,
    changedLines: exp.changed_lines,
    createdAt: exp.created_at,
    publishedAt: exp.published_at,
    fixtureHash: fx?.fixture_hash ?? '',
    scenarioSetHash: fx?.scenario_set_hash ?? '',
  };
  const dailyRemaining = Math.max(0, dailyCap() - (await dailyReplaysUsed(q)));
  return {
    experiment: meta,
    cells,
    rows,
    overall: overallVerdict(rows),
    pendingUnits,
    replay: { budget: exp.replay_budget, used: exp.replays_used, remaining: Math.max(0, exp.replay_budget - exp.replays_used), dailyRemaining, inProgress: (replayRuns[0]?.n ?? 0) > 0 },
    affected,
    ...(owner ? { shareToken: exp.share_token } : {}),
  };
}

export async function listExperiments(q: Queryable, workspaceId: string): Promise<Record<string, unknown>[]> {
  return q.query(
    `SELECT e.id, e.kind, e.title, e.label, e.attempts, e.created_at, e.published_at, e.share_token, bv.version_number AS base_number, hv.version_number AS head_number,
            (SELECT COUNT(*)::int FROM evaluation_runs r WHERE r.experiment_id=e.id AND r.status IN ('QUEUED','RUNNING')) AS active_runs
       FROM experiments e JOIN documentation_versions bv ON bv.id=e.base_version_id JOIN documentation_versions hv ON hv.id=e.head_version_id
      WHERE e.workspace_id=$1 ORDER BY e.created_at DESC LIMIT 100`,
    [workspaceId],
  );
}

// ---------------------------------------------------------------- publishing and replay
export async function publishExperiment(db: Db, id: string, actor: Actor): Promise<{ token: string }> {
  const exp = await getExperimentRow(db, id);
  const [open] = await db.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM evaluation_metrics m JOIN evaluation_runs r ON r.id=m.run_id WHERE r.experiment_id=$1 AND m.status IN ('PENDING','RUNNING')", [id]);
  if ((open?.n ?? 0) > 0) throw new HttpError(409, 'EXPERIMENT_NOT_COMPLETE', 'Finish (or cancel) the experiment before sharing it. A public link should show complete evidence.');
  const token = exp.share_token ?? randomBytes(18).toString('base64url');
  await db.tx(async (q) => {
    await q.query('UPDATE experiments SET share_token=$2, published_at=COALESCE(published_at, now()) WHERE id=$1', [id, token]);
    await audit(q, { workspaceId: exp.workspace_id, actor, action: 'experiment.published', entityType: 'experiment', entityId: id });
  });
  return { token };
}

export async function unpublishExperiment(db: Db, id: string, actor: Actor): Promise<void> {
  const exp = await getExperimentRow(db, id);
  await db.tx(async (q) => {
    await q.query('UPDATE experiments SET share_token=NULL, published_at=NULL WHERE id=$1', [id]);
    await audit(q, { workspaceId: exp.workspace_id, actor, action: 'experiment.unpublished', entityType: 'experiment', entityId: id });
  });
}

/** Adds one new attempt (both variants). Public callers are limited by the experiment's replay budget and a daily cap. */
export async function addAttempt(db: Db, exp: ExpRow, origin: 'owner' | 'public_replay', actor: Actor): Promise<{ attempt: number; resumed: boolean }> {
  if (origin === 'public_replay') {
    const [active] = await db.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM evaluation_runs WHERE experiment_id=$1 AND origin='public_replay' AND status IN ('QUEUED','RUNNING')", [exp.id]);
    if ((active?.n ?? 0) > 0) return { attempt: 0, resumed: true }; // an earlier replay is still pending: continue it instead of spending budget
    if (exp.replays_used >= exp.replay_budget) throw new HttpError(403, 'REPLAY_BUDGET_EXHAUSTED', `This experiment's replay budget (${exp.replay_budget}) is used up. The recorded results remain available.`);
    if ((await dailyReplaysUsed(db)) >= dailyCap()) throw new HttpError(429, 'DAILY_REPLAY_LIMIT', 'The daily limit for public replays has been reached. Try again tomorrow, or read the recorded results.');
    const spent = await db.query<{ id: string }>('UPDATE experiments SET replays_used = replays_used + 1 WHERE id=$1 AND replays_used < replay_budget RETURNING id', [exp.id]);
    if (spent.length === 0) throw new HttpError(403, 'REPLAY_BUDGET_EXHAUSTED', 'The replay budget is used up.');
  }
  const [{ max }] = (await db.query<{ max: number }>('SELECT COALESCE(MAX(attempt),0)::int AS max FROM evaluation_runs WHERE experiment_id=$1', [exp.id])) as [{ max: number }];
  try {
    await createAttemptRuns(db, exp, max + 1, origin, actor);
  } catch (e) {
    if (origin === 'public_replay') await db.query('UPDATE experiments SET replays_used = GREATEST(0, replays_used - 1) WHERE id=$1', [exp.id]);
    throw e;
  }
  await db.tx((q) => audit(q, { workspaceId: exp.workspace_id, actor, action: origin === 'public_replay' ? 'experiment.public_replay' : 'experiment.attempt_added', entityType: 'experiment', entityId: exp.id, detail: { attempt: max + 1 } }));
  return { attempt: max + 1, resumed: false };
}

/** A public caller may only execute units that belong to a replay of the experiment they hold the link for. */
export async function assertPublicRun(q: Queryable, exp: ExpRow, runId: string): Promise<void> {
  const [r] = await q.query<{ id: string }>("SELECT id FROM evaluation_runs WHERE id=$1 AND experiment_id=$2 AND origin='public_replay'", [runId, exp.id]);
  if (!r) throw new HttpError(403, 'FORBIDDEN', 'This run cannot be executed through a public link.');
}

// ---------------------------------------------------------------- markdown report (PR comments, CI logs)
const VERDICT_TEXT: Record<string, string> = { IMPROVED: '✅ improved', REGRESSED: '❌ regressed', NO_DIFFERENCE: '➖ no difference', MIXED: '⚠️ mixed', INCONCLUSIVE: '❔ inconclusive' };

/** Verification summary for one row: false passes, unverified pairs, legacy pairs and added side effects, with denominators. */
function verificationText(row: ExperimentResponse['rows'][number]): string {
  const parts: string[] = [];
  if (row.falsePasses) parts.push(`**${row.falsePasses} FALSE PASS**`);
  if (row.unresolvedPairs) parts.push(`${row.unresolvedPairs} unverified pair${row.unresolvedPairs === 1 ? '' : 's'} excluded`);
  if (row.legacyPairs) parts.push(`${row.legacyPairs}/${row.pairs} recorded before verification`);
  if (row.newSideEffectPairs) parts.push(`${row.newSideEffectPairs} added side effect${row.newSideEffectPairs === 1 ? '' : 's'}`);
  return parts.join('; ') || `verified (${row.pairs} pair${row.pairs === 1 ? '' : 's'})`;
}

export function experimentMarkdown(r: ExperimentResponse, links?: { base?: string }): string {
  const e = r.experiment;
  const out: string[] = [];
  out.push(`## WindTunnel AX: ${e.title}`, '');
  out.push(`**Result: ${r.rows.some(row => thinEvidence(row) || row.excludedPairs || !row.pairs) ? 'Limited evidence' : VERDICT_TEXT[r.overall]}** · docs v${e.baseVersion.number} → v${e.headVersion.number} · ${e.label} · ${e.attempts} attempt${e.attempts === 1 ? '' : 's'} per model · models: ${e.models.map((m) => `${m.key} (\`${m.modelId}\`)`).join(', ')}`, '');
  const effHeadline = r.overall === 'NO_DIFFERENCE' ? efficiencyHeadline(r.rows) : null;
  if (effHeadline) out.push(effHeadline, '');
  if (e.label !== 'LIVE') out.push('> Results labelled SIMULATED come from a scripted agent, not a language model.', '');
  if (e.kind === 'pr' && e.changedLines?.length) {
    out.push('### Changed lines', '');
    for (const h of e.changedLines) {
      for (const l of h.removed) out.push(`- \`${h.page}:${l.line}\` − \`${l.text.trim().slice(0, 120)}\``);
      for (const l of h.added) out.push(`- \`${h.page}:${l.line}\` + \`${l.text.trim().slice(0, 120)}\``);
    }
    out.push('');
  }
  if (e.kind === 'sentence') out.push('### Changed sentence', '', '```diff', ...(e.originalText ?? '').split('\n').map((l) => `- ${l}`), ...(e.replacementText ?? '').split('\n').map((l) => `+ ${l}`), '```', '');
  out.push('### Task outcomes', '', '| Task | Model | Before | After | Verdict | Verification | Touches changed line | Trace |', '|---|---|---|---|---|---|---|---|');
  for (const row of r.rows) {
    const aff = r.affected[row.scenario];
    const cell = (v: 'base' | 'head') => r.cells.find((c) => c.variant === v && c.modelKey === row.modelKey && c.scenario === row.scenario)?.traces.find((t) => t.status === 'DONE');
    const bt = cell('base');
    const ht = cell('head');
    const link = links?.base && bt && ht ? `[before](${links.base}#${bt.metricId}) · [after](${links.base}#${ht.metricId})` : bt && ht ? `\`${bt.metricId.slice(0, 8)}\` → \`${ht.metricId.slice(0, 8)}\`` : '';
    out.push(`| ${row.scenarioTitle} | ${row.modelKey} | ${row.matchedBasePasses}/${row.pairs} | ${row.matchedHeadPasses}/${row.pairs} | ${thinEvidence(row) ? observedScore(row) : VERDICT_TEXT[row.verdict]} (${row.excludedPairs} excluded pairs)${row.extraRequests ? ` (${row.extraRequests > 0 ? '+' : ''}${row.extraRequests.toFixed(1)} requests)` : ''} | ${verificationText(row)} | ${aff ? (aff.touchesChange ? aff.lines.join(', ') || 'yes' : 'no') : '–'} | ${link} |`);
  }
  out.push('', `_Counts are tasks completed / matched attempts. Same scenarios, fixtures (\`${e.fixtureHash.slice(0, 8)}\`), model IDs and limits in both columns._`);
  return out.join('\n');
}

export { tallyTraces, apiRequests };
