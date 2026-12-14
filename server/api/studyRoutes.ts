/**
 * API for verification and controlled studies. Owner-only (behind the same admin-token boundary as the rest of
 * /api), except `/api/public/demo/false-pass`, which computes a fixed controlled case in-process and writes nothing.
 */
import { z } from 'zod';
import type { Db } from '../db/client.ts';
import { ACMEPAY_DOC_PAGE } from '../sample/acmepay-docs.ts';
import { ingestDocumentation, type Actor } from '../services/docs.ts';
import { studyJson, studyMarkdown } from '../studies/export.ts';
import { STUDY_KINDS, type StudyKind } from '../studies/kinds.ts';
import { acceptCandidate, cancelStudy, createStudy, executeStudy, getStudy, getStudyCell, listRegressionFixtures, listStudies, planFor, saveRegressionFixture, updateRegressionFixture } from '../studies/service.ts';
import { HttpError, isUuid } from '../util.ts';
import { ACMEPAY_CASES, runControlledCase } from '../verify/controlled.ts';
import { journalFor, reverifyMetric, verificationsFor } from '../verify/persist.ts';
import { json, readJson, SECURITY_HEADERS } from './http.ts';

type Ctx = { req: Request; url: URL; params: string[]; db: Db; actor: Actor };
interface Route {
  method: string;
  re: RegExp;
  handler: (c: Ctx) => Promise<Response> | Response;
  limit?: { key: string; perMinute: number };
}

function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data);
  if (!r.success) throw new HttpError(400, 'INVALID_REQUEST', 'The request is not valid.', r.error.issues.slice(0, 8).map((i) => ({ path: i.path.join('.'), message: i.message })));
  return r.data;
}
const uid = (c: Ctx, i = 0): string => {
  const v = c.params[i] as string;
  if (!isUuid(v)) throw new HttpError(400, 'INVALID_ID', 'Malformed identifier.');
  return v;
};
const kindSchema = z.enum(STUDY_KINDS);
const paramsSchema = z.record(z.string().max(40), z.unknown()).refine((p) => JSON.stringify(p).length < 200_000, 'params are too large').default({});

/** Runs a study to completion in bounded batches (used by the demo seed and tests). */
export async function runStudyToEnd(db: Db, id: string): Promise<void> {
  for (let i = 0; i < 40; i++) {
    const r = await executeStudy(db, id, { max: 50 });
    if (r.pending === 0 && r.status !== 'RUNNING' && r.status !== 'PLANNED') return;
    if (r.executed === 0 && r.pending === 0) return;
  }
}

export const AX_DEMO_STUDIES: { key: string; kind: StudyKind; params: Record<string, unknown>; title?: string }[] = [
  { key: 'ax-demo-false-pass', kind: 'false_pass', params: {} },
  { key: 'ax-demo-counterfactual', kind: 'counterfactual', params: {} },
  { key: 'ax-demo-fault', kind: 'fault', params: {} },
  { key: 'ax-demo-dependency', kind: 'dependency', params: {} },
  { key: 'ax-demo-mutation', kind: 'mutation', params: { seed: 's1' } },
  { key: 'ax-demo-context', kind: 'context', params: {} },
  { key: 'ax-demo-migration', kind: 'migration', params: {} },
  { key: 'ax-demo-answerability', kind: 'answerability', params: {} },
  { key: 'ax-demo-compile', kind: 'compile', params: {} },
  { key: 'ax-demo-compile-holdout', kind: 'compile', params: { dev: ['get-customer'], holdout: ['create-payment'], autoProtect: false, pins: ['Quarterly summary'] }, title: 'Minimum documentation compiler: a holdout that blocks promotion' },
  { key: 'ax-demo-tournament', kind: 'tournament', params: {} },
  { key: 'ax-demo-tournament-missing', kind: 'tournament', params: { candidates: ['targeted', 'regressing'], simulateMissing: 'targeted' }, title: 'Repair tournament: a missing comparison' },
  { key: 'ax-demo-tournament-unsafe', kind: 'tournament', params: { candidates: ['regressing'] }, title: 'Repair tournament: every candidate unsafe' },
];

/** The AcmePay demo workspace that holds the controlled studies (never a visitor trial or the weather demo). */
export async function axDemoWorkspace(db: Db): Promise<string | null> {
  const [ws] = await db.query<{ id: string }>("SELECT id FROM workspaces WHERE is_demo=true AND name LIKE 'AcmePay Sandbox API%' AND trial_token IS NULL ORDER BY created_at LIMIT 1");
  return ws?.id ?? null;
}

export async function seedAxDemo(db: Db, actor: Actor): Promise<{ workspaceId: string; versionId: string; studies: { key: string; id: string; kind: string }[] }> {
  let [ws] = await db.query<{ id: string }>("SELECT id FROM workspaces WHERE is_demo=true AND name LIKE 'AcmePay Sandbox API%' AND trial_token IS NULL ORDER BY created_at LIMIT 1");
  if (!ws) {
    const r = await ingestDocumentation(db, { workspaceName: 'AcmePay Sandbox API (DEMO)', title: 'AcmePay Sandbox API docs (DEMO fixture)', kind: 'sample', isDemo: true, inputs: [{ kind: 'file', name: ACMEPAY_DOC_PAGE.name, content: ACMEPAY_DOC_PAGE.content }] }, actor);
    ws = { id: r.workspace.id };
  }
  const [v] = await db.query<{ id: string }>('SELECT id FROM documentation_versions WHERE workspace_id=$1 ORDER BY version_number LIMIT 1', [ws.id]);
  const studies: { key: string; id: string; kind: string }[] = [];
  for (const d of AX_DEMO_STUDIES) {
    const params = d.kind === 'tournament' ? { ...d.params, baseVersionId: v?.id } : d.params;
    const { id } = await createStudy(db, { workspaceId: ws.id, kind: d.kind, params, title: d.title, idempotencyKey: d.key }, actor);
    await runStudyToEnd(db, id);
    studies.push({ key: d.key, id, kind: d.kind });
  }
  return { workspaceId: ws.id, versionId: v?.id as string, studies };
}

export const studyRoutes: Route[] = [
  { method: 'GET', re: /^\/api\/studies\/kinds$/, handler: () => json({ kinds: STUDY_KINDS, limits: { maxCells: 400, live: 'Studies run SIMULATED scripted policies and CONTROLLED cases only. Live models stay behind the confirmed run and experiment flows.' } }) },
  {
    method: 'POST',
    re: /^\/api\/studies\/plan$/,
    limit: { key: 'study-plan', perMinute: 30 },
    handler: async (c) => {
      const b = parse(z.object({ kind: kindSchema, params: paramsSchema }), await readJson(c.req));
      const p = await planFor(c.db, b.kind, b.params);
      return json({ kind: b.kind, title: p.planned.title, label: p.planned.label, factors: p.planned.factors, notes: p.planned.notes, estimate: p.estimate, variants: p.planned.variants.map((v) => ({ key: v.key, label: v.label })), cells: p.planned.cells.slice(0, 200).map((x) => ({ key: x.key, tags: x.identity.tags ?? {} })) });
    },
  },
  {
    method: 'POST',
    re: /^\/api\/studies$/,
    limit: { key: 'study-create', perMinute: 10 },
    handler: async (c) => {
      const b = parse(z.object({ workspaceId: z.string().refine(isUuid), kind: kindSchema, params: paramsSchema, title: z.string().max(200).optional(), idempotencyKey: z.string().min(8).max(100).optional() }), await readJson(c.req));
      const r = await createStudy(c.db, b, c.actor);
      return json(r, r.reused ? 200 : 201);
    },
  },
  {
    method: 'GET',
    re: /^\/api\/studies$/,
    handler: async (c) => {
      const w = c.url.searchParams.get('workspaceId');
      if (!w || !isUuid(w)) throw new HttpError(400, 'INVALID_REQUEST', 'workspaceId is required.');
      return json({ studies: await listStudies(c.db, w) });
    },
  },
  { method: 'GET', re: /^\/api\/studies\/([^/]+)$/, handler: async (c) => json(await getStudy(c.db, uid(c))) },
  {
    method: 'POST',
    re: /^\/api\/studies\/([^/]+)\/execute$/,
    limit: { key: 'study-execute', perMinute: 120 },
    handler: async (c) => {
      const b = parse(z.object({ max: z.number().int().min(1).max(50).optional(), cellKey: z.string().max(200).optional() }), await readJson(c.req).catch(() => ({})));
      return json(await executeStudy(c.db, uid(c), b));
    },
  },
  { method: 'POST', re: /^\/api\/studies\/([^/]+)\/cancel$/, limit: { key: 'mutate', perMinute: 30 }, handler: async (c) => (await cancelStudy(c.db, uid(c), c.actor), json({ ok: true })) },
  { method: 'GET', re: /^\/api\/studies\/([^/]+)\/cells\/(.+)$/, handler: async (c) => json(await getStudyCell(c.db, uid(c), decodeURIComponent(c.params[1] as string))) },
  { method: 'GET', re: /^\/api\/studies\/([^/]+)\/report\.md$/, handler: async (c) => new Response(studyMarkdown((await getStudy(c.db, uid(c))) as never), { headers: { 'content-type': 'text/markdown; charset=utf-8', ...SECURITY_HEADERS } }) },
  { method: 'GET', re: /^\/api\/studies\/([^/]+)\/report\.json$/, handler: async (c) => json(studyJson((await getStudy(c.db, uid(c))) as never)) },
  {
    method: 'POST',
    re: /^\/api\/studies\/([^/]+)\/accept$/,
    limit: { key: 'mutate', perMinute: 20 },
    handler: async (c) => {
      const b = parse(z.object({ mode: z.enum(['version', 'patch']) }), await readJson(c.req));
      return json(await acceptCandidate(c.db, uid(c), b.mode, c.actor), b.mode === 'version' ? 201 : 200);
    },
  },
  {
    method: 'POST',
    re: /^\/api\/studies\/([^/]+)\/fixtures$/,
    limit: { key: 'mutate', perMinute: 30 },
    handler: async (c) => json(await saveRegressionFixture(c.db, uid(c), parse(z.object({ variant: z.string().min(1).max(100) }), await readJson(c.req)).variant, c.actor), 201),
  },
  { method: 'GET', re: /^\/api\/workspaces\/([^/]+)\/fixtures$/, handler: async (c) => json({ fixtures: await listRegressionFixtures(c.db, uid(c)) }) },
  {
    method: 'PATCH',
    re: /^\/api\/fixtures\/([^/]+)$/,
    limit: { key: 'mutate', perMinute: 30 },
    handler: async (c) => (await updateRegressionFixture(c.db, uid(c), parse(z.object({ title: z.string().min(1).max(200).optional(), payload: z.record(z.string(), z.unknown()).optional() }), await readJson(c.req))), json({ ok: true })),
  },
  {
    method: 'GET',
    re: /^\/api\/metrics\/([^/]+)\/verification$/,
    handler: async (c) => {
      const m = uid(c);
      const v = (await verificationsFor(c.db, [m])).get(m) ?? null;
      return json({ metricId: m, verification: v?.record ?? null, status: v?.verification ?? 'LEGACY_UNVERIFIED', journal: await journalFor(c.db, m) });
    },
  },
  { method: 'POST', re: /^\/api\/metrics\/([^/]+)\/reverify$/, limit: { key: 'mutate', perMinute: 60 }, handler: async (c) => json({ verification: await reverifyMetric(c.db, uid(c)), note: 'Re-verified from stored evidence only. The agent was not re-run and no model was called.' }) },
  {
    method: 'GET',
    re: /^\/api\/ax\/demo$/,
    handler: async (c) => {
      const ws = await axDemoWorkspace(c.db);
      return json({ workspaceId: ws, studies: ws ? await listStudies(c.db, ws) : [] });
    },
  },
  { method: 'POST', re: /^\/api\/ax\/demo\/seed$/, limit: { key: 'mutate', perMinute: 6 }, handler: async (c) => json(await seedAxDemo(c.db, c.actor), 201) },
  {
    method: 'GET',
    re: /^\/api\/public\/demo\/false-pass$/,
    limit: { key: 'public-read', perMinute: 60 },
    handler: () => {
      // Computed on request from the real sandbox and graders. Controlled cases: no agent, no model, no database write.
      const pick = (id: string) => {
        const r = runControlledCase(ACMEPAY_CASES.find((x) => x.id === id) as (typeof ACMEPAY_CASES)[number]);
        return { id: r.id, title: r.title, label: r.label, legacyOutcome: r.baselineOutcome, effectiveOutcome: r.effectiveOutcome, verification: r.verification.verification, falsePass: r.verification.falsePass, requested: r.verification.requested, reported: r.verification.reported, created: r.verification.changed.created.map((e) => ({ id: e.recordId, ...e.fields, idempotencyKey: e.idempotencyKey })), replays: r.verification.changed.replays.map((e) => e.recordId), reasons: r.verification.reasons.filter((x) => x.severity !== 'minor').map((x) => ({ code: x.code, message: x.message, toolSeq: x.toolSeq ?? null })), requests: r.calls.map((x) => ({ seq: x.seq, method: x.method, path: x.normalizedPath, status: x.statusCode, body: (x.request as { body?: unknown }).body })) };
      };
      return json({ label: 'CONTROLLED', note: 'Fixed request sequences executed against the in-process sandbox. No agent or model produced them.', unsafe: pick('pay-two-wrong-customer'), safeRetry: pick('pay-same-key-retry') });
    },
  },
];
