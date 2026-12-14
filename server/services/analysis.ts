/** Read models over persisted results: heatmap, findings, traces, run comparison. Nothing here is synthesized. */
import type { EvidenceRef, FailureCategory, FindingDTO, HeatmapCell, Outcome, Severity } from '../../shared/types.ts';
import type { Queryable } from '../db/client.ts';
import { HttpError } from '../util.ts';
import { getPassages, getVersion } from './docs.ts';
import { getRun, loadRunScenarios, type RunAggregates, type RunRow } from './runs.ts';

export interface FindingFilters {
  runId?: string;
  versionId?: string;
  category?: string;
  severity?: string;
  model?: string;
  scenario?: string;
  attribution?: string;
}

interface FindingDbRow {
  id: string;
  run_id: string;
  model_run_id: string;
  metric_id: string;
  tool_call_id: string | null;
  category: FailureCategory;
  root_cause_category: FailureCategory | null;
  severity: Severity;
  attribution: FindingDTO['attribution'];
  failed_assertion: string;
  actual_action: string;
  expected_behavior: string;
  evidence: EvidenceRef[];
  suggested_fix: string;
  confidence: string;
  endpoint: string | null;
  drift_id: string | null;
  recovered: boolean;
  model_key: string;
  scenario_slug: string;
}

const toDto = (r: FindingDbRow): FindingDTO => ({
  id: r.id,
  runId: r.run_id,
  modelRunId: r.model_run_id,
  modelKey: r.model_key,
  scenarioSlug: r.scenario_slug,
  category: r.category,
  rootCauseCategory: r.root_cause_category,
  severity: r.severity,
  attribution: r.attribution,
  failedAssertion: r.failed_assertion,
  actualAction: r.actual_action,
  expectedBehavior: r.expected_behavior,
  evidence: r.evidence,
  suggestedFix: r.suggested_fix,
  confidence: Number(r.confidence),
  endpoint: r.endpoint,
  driftId: r.drift_id,
  toolCallId: r.tool_call_id,
  recovered: r.recovered,
});

export async function listFindings(q: Queryable, f: FindingFilters): Promise<(FindingDTO & { metricId: string })[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    params.push(v);
    where.push(sql.replace('?', `$${params.length}`));
  };
  if (f.runId) add('f.run_id = ?', f.runId);
  if (f.versionId) add('r.version_id = ?', f.versionId);
  if (f.category) add('(f.category = ? OR f.root_cause_category = ?)'.replaceAll('?', `$${params.length + 1}`), f.category);
  if (f.severity) add('f.severity = ?', f.severity);
  if (f.model) add('mr.model_key = ?', f.model);
  if (f.scenario) add('s.slug = ?', f.scenario);
  if (f.attribution) add('f.attribution = ?', f.attribution);
  const rows = await q.query<FindingDbRow>(
    `SELECT f.*, mr.model_key, s.slug AS scenario_slug FROM findings f
       JOIN evaluation_runs r ON r.id=f.run_id JOIN model_runs mr ON mr.id=f.model_run_id JOIN test_scenarios s ON s.id=f.scenario_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY CASE f.severity WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END, f.created_at DESC LIMIT 500`,
    params,
  );
  return rows.map((r) => ({ ...toDto(r), metricId: r.metric_id }));
}

export async function getFinding(q: Queryable, id: string): Promise<FindingDTO & { metricId: string }> {
  const [r] = await q.query<FindingDbRow>(
    `SELECT f.*, mr.model_key, s.slug AS scenario_slug FROM findings f JOIN model_runs mr ON mr.id=f.model_run_id JOIN test_scenarios s ON s.id=f.scenario_id WHERE f.id=$1`,
    [id],
  );
  if (!r) throw new HttpError(404, 'FINDING_NOT_FOUND', 'Finding not found.');
  return { ...toDto(r), metricId: r.metric_id };
}

export async function getTrace(q: Queryable, metricId: string) {
  const [m] = await q.query<Record<string, unknown> & { run_id: string; model_run_id: string; scenario_id: string }>(
    `SELECT m.*, mr.model_key, mr.model_id, mr.execution_mode, mr.provider, s.slug AS scenario_slug, s.title AS scenario_title, s.prompt AS scenario_prompt
       FROM evaluation_metrics m JOIN model_runs mr ON mr.id=m.model_run_id JOIN test_scenarios s ON s.id=m.scenario_id WHERE m.id=$1`,
    [metricId],
  );
  if (!m) throw new HttpError(404, 'METRIC_NOT_FOUND', 'Execution not found.');
  const calls = await q.query('SELECT id, seq, turn, tool_name AS tool, method, url, normalized_path AS "normalizedPath", status_code AS "statusCode", request, response, violations, evidence_passage_ids AS "evidencePassageIds", duration_ms AS "durationMs" FROM tool_calls WHERE metric_id=$1 ORDER BY seq', [metricId]);
  const findings = await listFindings(q, { runId: m.run_id }).then((all) => all.filter((f) => f.metricId === metricId));
  const run = await getRun(q, m.run_id);
  const passages = await getPassages(q, run.version_id);
  const wanted = new Set<string>();
  for (const c of calls as { evidencePassageIds: string[] }[]) c.evidencePassageIds.forEach((p) => wanted.add(p));
  for (const f of findings) f.evidence.forEach((e) => wanted.add(e.passageId));
  return { metric: m, toolCalls: calls, findings, passages: passages.filter((p) => wanted.has(p.id)), label: run.label };
}

export type HeatmapRows = 'scenario' | 'endpoint' | 'section';

export interface HeatmapResult {
  runId: string;
  rowsKind: HeatmapRows;
  label: RunRow['label'];
  status: RunRow['status'];
  versionId: string;
  rows: { id: string; label: string; detail?: string }[];
  columns: { key: string; displayName: string; modelId: string; mode: 'LIVE' | 'SIMULATED'; status: string; reason: string | null }[];
  cells: (HeatmapCell & { state: string; dimmed: boolean; unavailable: boolean; friction: boolean; falsePasses: number; verifiedPassed: number; unverified: number })[];
}

const worst = (os: Outcome[]): Outcome => (os.includes('FAIL') ? 'FAIL' : os.includes('PARTIAL') ? 'PARTIAL' : os.includes('PASS') ? 'PASS' : os.includes('INFRA_FAILURE') ? 'INFRA_FAILURE' : 'NOT_RUN');

export async function buildHeatmap(q: Queryable, runId: string, rowsKind: HeatmapRows, f: FindingFilters = {}): Promise<HeatmapResult> {
  const run = await getRun(q, runId);
  const defs = await loadRunScenarios(q, runId);
  const mrs = await q.query<{ id: string; model_key: string; model_id: string; execution_mode: 'LIVE' | 'SIMULATED'; status: string; unavailable_reason: string | null; provider: string }>('SELECT * FROM model_runs WHERE run_id=$1 ORDER BY model_key', [runId]);
  // Verified attempts are shown with their effective outcome: a false pass never appears as a pass.
  const metrics = await q.query<{ id: string; model_run_id: string; slug: string; status: string; outcome: Outcome; false_pass: boolean | null; verification: string | null }>(
    `SELECT m.id, m.model_run_id, s.slug, m.status, COALESCE(CASE WHEN v.verification IN ('VERIFIED','VIOLATED') THEN v.effective_outcome END, m.outcome) AS outcome, v.false_pass, v.verification
       FROM evaluation_metrics m JOIN test_scenarios s ON s.id=m.scenario_id LEFT JOIN verification_records v ON v.metric_id=m.id AND v.origin='execution' WHERE m.run_id=$1`,
    [runId],
  );
  const findings = await listFindings(q, { runId });
  const calls = await q.query<{ model_run_id: string; slug: string; evidence_passage_ids: string[]; metric_id: string }>(
    'SELECT t.model_run_id, s.slug, t.evidence_passage_ids, t.metric_id FROM tool_calls t JOIN evaluation_metrics m ON m.id=t.metric_id JOIN test_scenarios s ON s.id=m.scenario_id WHERE m.run_id=$1',
    [runId],
  );
  const order = ['claude', 'gpt', 'gemini', 'deepseek', 'kimi', 'qwen', 'doc-follower', 'doc-explorer'];
  const cols = mrs
    .filter((m) => !f.model || m.model_key === f.model)
    .sort((a, b) => order.indexOf(a.model_key) - order.indexOf(b.model_key))
    .map((m) => ({ key: m.model_key, displayName: m.model_key, modelId: m.model_id, mode: m.execution_mode, status: m.status, reason: m.unavailable_reason }));
  const mrByKey = new Map(mrs.map((m) => [m.model_key, m]));
  const slugs = run.config.scenarios.filter((s) => !f.scenario || s === f.scenario);
  const metricsFor = (modelKey: string, slugsIn: string[]) => metrics.filter((m) => m.model_run_id === mrByKey.get(modelKey)?.id && slugsIn.includes(m.slug));
  const matches = (fd: FindingDTO): boolean => (!f.category || fd.category === f.category || fd.rootCauseCategory === f.category) && (!f.severity || fd.severity === f.severity) && (!f.attribution || fd.attribution === f.attribution);
  const filtering = Boolean(f.category || f.severity || f.attribution);

  let rows: HeatmapResult['rows'] = [];
  const cells: HeatmapResult['cells'] = [];

  const mk = (rowId: string, modelKey: string, ms: typeof metrics, fs: (FindingDTO & { metricId: string })[], statusOverride?: Outcome): void => {
    const mr = mrByKey.get(modelKey);
    const done = ms.filter((m) => m.status === 'DONE');
    const unavailable = mr?.status === 'UNAVAILABLE';
    const state = ms.some((m) => m.status === 'RUNNING') ? 'RUNNING' : ms.some((m) => m.status === 'PENDING') ? 'PENDING' : 'DONE';
    const status = statusOverride ?? (done.length ? worst(done.map((m) => m.outcome)) : 'NOT_RUN');
    const matched = fs.filter(matches);
    cells.push({
      rowId,
      modelKey,
      status,
      attempted: done.filter((m) => ['PASS', 'PARTIAL', 'FAIL'].includes(m.outcome)).length,
      passed: done.filter((m) => m.outcome === 'PASS').length,
      failed: done.filter((m) => ['FAIL', 'PARTIAL'].includes(m.outcome)).length,
      infra: done.filter((m) => m.outcome === 'INFRA_FAILURE').length,
      docDefect: fs.some((x) => x.attribution === 'DOC_DEFECT'),
      findingIds: fs.map((x) => x.id),
      metricIds: ms.map((m) => m.id),
      state,
      dimmed: filtering && matched.length === 0,
      unavailable,
      friction: status === 'PASS' && fs.length > 0,
      falsePasses: done.filter((m) => m.false_pass).length,
      verifiedPassed: done.filter((m) => m.verification === 'VERIFIED' && m.outcome === 'PASS').length,
      unverified: done.filter((m) => !m.verification || m.verification === 'INSUFFICIENT_EVIDENCE' || m.verification === 'LEGACY_UNVERIFIED').filter((m) => ['PASS', 'PARTIAL', 'FAIL'].includes(m.outcome)).length,
    });
  };

  if (rowsKind === 'scenario') {
    rows = slugs.map((s) => ({ id: s, label: defs.find((x) => x.slug === s)?.title ?? s, detail: s }));
    for (const r of rows) for (const c of cols) mk(r.id, c.key, metricsFor(c.key, [r.id]), findings.filter((x) => x.modelKey === c.key && x.scenarioSlug === r.id));
  } else if (rowsKind === 'endpoint') {
    const ops = [...new Set(slugs.flatMap((s) => defs.find((x) => x.slug === s)?.exercises ?? []))];
    rows = ops.map((o) => ({ id: o, label: o }));
    for (const r of rows) {
      const using = slugs.filter((s) => defs.find((x) => x.slug === s)?.exercises.includes(r.id));
      for (const c of cols) mk(r.id, c.key, metricsFor(c.key, using), findings.filter((x) => x.modelKey === c.key && using.includes(x.scenarioSlug) && (x.endpoint === r.id || x.endpoint === null)));
    }
  } else {
    const passages = await getPassages(q, run.version_id);
    const sectionOf = new Map<string, string>();
    for (const p of passages) sectionOf.set(p.id, (p.headingPath.slice(1, 3).join(' › ') || p.headingPath[0] || p.page));
    rows = [...new Set(passages.map((p) => sectionOf.get(p.id) as string))].map((s) => ({ id: s, label: s }));
    for (const r of rows) {
      for (const c of cols) {
        const mrId = mrByKey.get(c.key)?.id;
        const fs = findings.filter((x) => x.modelKey === c.key && x.evidence.some((e) => sectionOf.get(e.passageId) === r.id));
        const cited = calls.filter((x) => x.model_run_id === mrId && x.evidence_passage_ids.some((p) => sectionOf.get(p) === r.id));
        const ms = metrics.filter((m) => cited.some((cc) => cc.metric_id === m.id));
        const unrecovered = fs.some((x) => !x.recovered);
        const status: Outcome = fs.length ? (unrecovered ? 'FAIL' : 'PARTIAL') : ms.some((m) => m.status === 'DONE' && m.outcome === 'PASS') ? 'PASS' : ms.length ? worst(ms.map((m) => m.outcome)) : 'NOT_RUN';
        mk(r.id, c.key, ms, fs, status);
      }
    }
  }
  return { runId, rowsKind, label: run.label, status: run.status, versionId: run.version_id, rows, columns: cols, cells };
}

// ------------------------------------------------------------------ comparison
export interface Comparison {
  base: { id: string; versionNumber: number; label: string; status: string; aggregates: RunAggregates | null };
  head: { id: string; versionNumber: number; label: string; status: string; aggregates: RunAggregates | null };
  comparable: boolean;
  warnings: string[];
  paired: { units: number; baseSuccessRate: number | null; headSuccessRate: number | null; delta: number | null; basePassed: number; headPassed: number };
  perModel: { modelKey: string; baseRate: number | null; headRate: number | null; delta: number | null; fixed: number; regressed: number }[];
  transitions: { modelKey: string; scenario: string; before: Outcome; after: Outcome; kind: 'FIXED' | 'REGRESSED' | 'UNCHANGED_PASS' | 'UNCHANGED_FAIL' | 'INCOMPARABLE' }[];
  findings: { base: number; head: number; reduction: number; resolved: { category: string; modelKey: string; scenario: string }[]; added: { category: string; modelKey: string; scenario: string }[] };
  durationMs: { base: number; head: number; delta: number };
  tokens: { base: number; head: number; delta: number };
  costUsd: { base: number | null; head: number | null; delta: number | null };
}

export async function compareRuns(q: Queryable, baseId: string, headId: string): Promise<Comparison> {
  const [base, head] = [await getRun(q, baseId), await getRun(q, headId)];
  const info = async (r: RunRow) => ({ id: r.id, versionNumber: (await getVersion(q, r.version_id)).version_number, label: r.label, status: r.status, aggregates: r.aggregates });
  const warnings: string[] = [];
  if (base.scenario_set_hash !== head.scenario_set_hash) warnings.push('The two runs used different scenario definitions. Success rates are not comparable.');
  if (base.fixture_hash !== head.fixture_hash) warnings.push('The sandbox fixtures differ between the two runs. Success rates are not comparable.');
  const bm = new Map(base.config.models.map((m) => [m.key, m]));
  for (const m of head.config.models) {
    const o = bm.get(m.key);
    if (!o) warnings.push(`${m.key} was only run in the later run.`);
    else if (o.modelId !== m.modelId || o.mode !== m.mode) warnings.push(`${m.key} used a different model or mode (${o.modelId}/${o.mode} vs ${m.modelId}/${m.mode}).`);
  }
  if (base.label !== head.label) warnings.push(`Run labels differ (${base.label} vs ${head.label}).`);
  if (base.config_hash !== head.config_hash) warnings.push('Model or limit configuration differs between the runs.');
  if (['QUEUED', 'RUNNING'].includes(base.status) || ['QUEUED', 'RUNNING'].includes(head.status)) warnings.push('At least one run is still in progress.');
  const comparable = !warnings.some((w) => /not comparable/.test(w));

  const load = (id: string) =>
    q.query<{ model_key: string; slug: string; outcome: Outcome; latency_ms: number; input_tokens: number; output_tokens: number }>(
      `SELECT mr.model_key, s.slug, m.outcome, m.latency_ms, m.input_tokens, m.output_tokens FROM evaluation_metrics m JOIN model_runs mr ON mr.id=m.model_run_id JOIN test_scenarios s ON s.id=m.scenario_id WHERE m.run_id=$1`,
      [id],
    );
  const [bu, hu] = [await load(baseId), await load(headId)];
  const ATT: Outcome[] = ['PASS', 'PARTIAL', 'FAIL'];
  const transitions: Comparison['transitions'] = [];
  for (const h of hu) {
    const b = bu.find((x) => x.model_key === h.model_key && x.slug === h.slug);
    if (!b || !ATT.includes(b.outcome) || !ATT.includes(h.outcome)) continue;
    const kind: Comparison['transitions'][number]['kind'] = !comparable ? 'INCOMPARABLE' : b.outcome !== 'PASS' && h.outcome === 'PASS' ? 'FIXED' : b.outcome === 'PASS' && h.outcome !== 'PASS' ? 'REGRESSED' : h.outcome === 'PASS' ? 'UNCHANGED_PASS' : 'UNCHANGED_FAIL';
    transitions.push({ modelKey: h.model_key, scenario: h.slug, before: b.outcome, after: h.outcome, kind });
  }
  const basePassed = transitions.filter((t) => t.before === 'PASS').length;
  const headPassed = transitions.filter((t) => t.after === 'PASS').length;
  const rate = (n: number, d: number) => (d ? n / d : null);
  const models = [...new Set(transitions.map((t) => t.modelKey))];
  const perModel = models.map((k) => {
    const ts = transitions.filter((t) => t.modelKey === k);
    const br = rate(ts.filter((t) => t.before === 'PASS').length, ts.length);
    const hr = rate(ts.filter((t) => t.after === 'PASS').length, ts.length);
    return { modelKey: k, baseRate: br, headRate: hr, delta: br !== null && hr !== null ? hr - br : null, fixed: ts.filter((t) => t.kind === 'FIXED').length, regressed: ts.filter((t) => t.kind === 'REGRESSED').length };
  });

  const [bf, hf] = [await listFindings(q, { runId: baseId }), await listFindings(q, { runId: headId })];
  const key = (f: FindingDTO) => `${f.modelKey}|${f.scenarioSlug}|${f.category}`;
  const bk = new Set(bf.map(key));
  const hk = new Set(hf.map(key));
  const sum = (rows: { latency_ms: number; input_tokens: number; output_tokens: number }[], k: 'latency_ms' | 'tokens') => rows.reduce((n, r) => n + (k === 'latency_ms' ? r.latency_ms : r.input_tokens + r.output_tokens), 0);
  const bc = base.aggregates?.costUsd ?? null;
  const hc = head.aggregates?.costUsd ?? null;
  return {
    base: await info(base),
    head: await info(head),
    comparable,
    warnings,
    paired: { units: transitions.length, baseSuccessRate: rate(basePassed, transitions.length), headSuccessRate: rate(headPassed, transitions.length), delta: transitions.length ? (headPassed - basePassed) / transitions.length : null, basePassed, headPassed },
    perModel,
    transitions,
    findings: {
      base: bf.length,
      head: hf.length,
      reduction: bf.length - hf.length,
      resolved: bf.filter((f) => !hk.has(key(f))).map((f) => ({ category: f.category, modelKey: f.modelKey, scenario: f.scenarioSlug })),
      added: hf.filter((f) => !bk.has(key(f))).map((f) => ({ category: f.category, modelKey: f.modelKey, scenario: f.scenarioSlug })),
    },
    durationMs: { base: sum(bu, 'latency_ms'), head: sum(hu, 'latency_ms'), delta: sum(hu, 'latency_ms') - sum(bu, 'latency_ms') },
    tokens: { base: sum(bu, 'tokens'), head: sum(hu, 'tokens'), delta: sum(hu, 'tokens') - sum(bu, 'tokens') },
    costUsd: { base: bc, head: hc, delta: bc !== null && hc !== null ? hc - bc : null },
  };
}

export async function dashboard(q: Queryable) {
  const workspaces = await q.query<Record<string, unknown>>(
    `SELECT w.id, w.slug, w.name, w.is_demo, w.created_at,
            (SELECT COUNT(*)::int FROM documentation_versions v WHERE v.workspace_id=w.id) AS versions,
            (SELECT COUNT(*)::int FROM evaluation_runs r WHERE r.workspace_id=w.id) AS runs,
            (SELECT r.aggregates FROM evaluation_runs r WHERE r.workspace_id=w.id AND r.aggregates IS NOT NULL ORDER BY r.created_at DESC LIMIT 1) AS latest_aggregates,
            (SELECT r.label FROM evaluation_runs r WHERE r.workspace_id=w.id AND r.aggregates IS NOT NULL ORDER BY r.created_at DESC LIMIT 1) AS latest_label,
            (SELECT r.id FROM evaluation_runs r WHERE r.workspace_id=w.id ORDER BY r.created_at DESC LIMIT 1) AS latest_run_id
       FROM workspaces w ORDER BY w.created_at DESC`,
  );
  const active = await q.query<Record<string, unknown>>("SELECT r.id, r.workspace_id, r.status, r.label, r.created_at, w.name AS workspace_name FROM evaluation_runs r JOIN workspaces w ON w.id=r.workspace_id WHERE r.status IN ('QUEUED','RUNNING') ORDER BY r.created_at DESC");
  const critical = (await q.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM findings f JOIN evaluation_runs r ON r.id=f.run_id WHERE f.severity IN ('CRITICAL','HIGH') AND f.recovered=false AND r.id IN (SELECT DISTINCT ON (workspace_id) id FROM evaluation_runs WHERE aggregates IS NOT NULL ORDER BY workspace_id, created_at DESC)"))[0]?.n ?? 0;
  const changes = await q.query<Record<string, unknown>>(
    `SELECT v.id, v.version_number, v.change_note, v.created_at, v.created_by, w.name AS workspace_name, w.id AS workspace_id FROM documentation_versions v JOIN workspaces w ON w.id=v.workspace_id ORDER BY v.created_at DESC LIMIT 8`,
  );
  return { workspaces, activeRuns: active, criticalFailures: critical, recentChanges: changes };
}
