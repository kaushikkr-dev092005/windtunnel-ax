/** Workspaces, documentation versions (immutable), ingestion, and the patch workflow. */
import type { DocPage, DriftItem, IngestWarning, ParsedDocumentation, Passage } from '../../shared/types.ts';
import type { Db, Queryable } from '../db/client.ts';
import { detectCustomDrift } from '../eval/customDrift.ts';
import { detectDrift } from '../eval/drift.ts';
import type { CustomContract } from '../sandbox/custom.ts';
import type { ScenarioDef } from '../sandbox/scenarios.ts';
import { INGEST_LIMITS, resolveInputs, type FetchDeps, type IngestInput, IngestError } from '../ingest/input.ts';
import { overallFormat, parseDocumentation } from '../ingest/parse.ts';
import { logger } from '../log.ts';
import { applyPatches, generateFixPatches, generatePatches, PatchConflictError } from '../repair/patches.ts';
import { HttpError, hashObject, slugify } from '../util.ts';

export interface Actor {
  name: string;
}
export const LOCAL_ACTOR: Actor = { name: 'local' };

export async function audit(q: Queryable, a: { workspaceId: string | null; actor: Actor; action: string; entityType: string; entityId?: string | null; detail?: Record<string, unknown> }): Promise<void> {
  await q.query('INSERT INTO audit_log (workspace_id, actor, action, entity_type, entity_id, detail) VALUES ($1,$2,$3,$4,$5,$6)', [a.workspaceId, a.actor.name, a.action, a.entityType, a.entityId ?? null, JSON.stringify(a.detail ?? {})]);
}

export interface WorkspaceRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  is_demo: boolean;
  created_at: string;
}

export async function createWorkspace(db: Db, input: { name: string; description?: string; isDemo?: boolean }, actor: Actor): Promise<WorkspaceRow> {
  const name = input.name.trim();
  if (!name || name.length > 200) throw new HttpError(400, 'INVALID_NAME', 'Workspace name must be 1 to 200 characters.');
  return db.tx(async (q) => {
    const base = slugify(name);
    let slug = base;
    for (let i = 2; (await q.query('SELECT 1 FROM workspaces WHERE slug=$1', [slug])).length > 0; i++) slug = `${base}-${i}`;
    const [row] = await q.query<WorkspaceRow>('INSERT INTO workspaces (slug, name, description, is_demo) VALUES ($1,$2,$3,$4) RETURNING *', [slug, name, input.description ?? '', input.isDemo ?? false]);
    await audit(q, { workspaceId: (row as WorkspaceRow).id, actor, action: 'workspace.created', entityType: 'workspace', entityId: (row as WorkspaceRow).id, detail: { name } });
    return row as WorkspaceRow;
  });
}

export interface VersionRow {
  id: string;
  workspace_id: string;
  source_id: string;
  version_number: number;
  parent_version_id: string | null;
  content_hash: string;
  format: string;
  pages: DocPage[];
  parsed: ParsedVersionMeta;
  change_note: string;
  created_by: string;
  created_at: string;
}

export interface ParsedVersionMeta {
  summary: ParsedDocumentation['summary'];
  endpoints: ParsedDocumentation['endpoints'];
  facts: ParsedDocumentation['facts'];
  drift: DriftItem[];
}

export const hashPages = (pages: DocPage[]): string => hashObject([...pages].sort((a, b) => a.name.localeCompare(b.name)).map((p) => ({ name: p.name, content: p.content })));


export type ContractKind = 'acmepay' | 'custom' | 'none';

export async function getContractKind(q: Queryable, workspaceId: string): Promise<ContractKind> {
  const [w] = await q.query<{ contract_kind: ContractKind }>('SELECT contract_kind FROM workspaces WHERE id=$1', [workspaceId]);
  return w?.contract_kind ?? 'none';
}

export async function getCustomContract(q: Queryable, workspaceId: string): Promise<{ contract: CustomContract; scenario: ScenarioDef; spec: string; operation: string; api_name: string } | null> {
  const [r] = await q.query<{ contract: CustomContract; scenario: ScenarioDef; spec: string; operation: string; api_name: string }>('SELECT contract, scenario, spec, operation, api_name FROM custom_contracts WHERE workspace_id=$1', [workspaceId]);
  return r ?? null;
}

/** Drift is always computed against the workspace's own reference contract. Without one there is nothing to compare with. */
async function driftFor(q: Queryable, workspaceId: string, parsed: ParsedDocumentation): Promise<DriftItem[]> {
  const kind = await getContractKind(q, workspaceId);
  if (kind === 'acmepay') return detectDrift(parsed);
  if (kind === 'custom') {
    const c = await getCustomContract(q, workspaceId);
    return c ? detectCustomDrift(parsed, c.contract) : [];
  }
  return [];
}
/** Inserts an immutable version plus its passages and contract facts. Must be called inside a transaction. */
export async function insertVersion(q: Queryable, p: { workspaceId: string; sourceId: string; pages: DocPage[]; parentVersionId: string | null; note: string; actor: Actor }): Promise<{ version: VersionRow; parsed: ParsedDocumentation }> {
  const parsed = parseDocumentation(p.pages);
  const drift = await driftFor(q, p.workspaceId, parsed);
  const contentHash = hashPages(p.pages);
  const dup = await q.query<{ id: string; version_number: number }>('SELECT id, version_number FROM documentation_versions WHERE source_id=$1 AND content_hash=$2', [p.sourceId, contentHash]);
  if (dup[0]) throw new HttpError(409, 'NO_CHANGES', `These contents are identical to version ${dup[0].version_number}. Nothing was saved.`, { existingVersionId: dup[0].id });
  const [{ n }] = (await q.query<{ n: number }>('SELECT COALESCE(MAX(version_number),0)::int + 1 AS n FROM documentation_versions WHERE source_id=$1', [p.sourceId])) as [{ n: number }];
  const meta: ParsedVersionMeta = { summary: parsed.summary, endpoints: parsed.endpoints, facts: parsed.facts, drift };
  const [row] = await q.query<VersionRow>(
    `INSERT INTO documentation_versions (workspace_id, source_id, version_number, parent_version_id, content_hash, format, pages, parsed, change_note, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [p.workspaceId, p.sourceId, n, p.parentVersionId, contentHash, overallFormat(p.pages), JSON.stringify(p.pages), JSON.stringify(meta), p.note, p.actor.name],
  );
  const version = row as VersionRow;
  for (const ps of parsed.passages) {
    await q.query('INSERT INTO document_passages (version_id, passage_key, page_name, ordinal, heading_path, content, start_line, end_line) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [version.id, ps.id, ps.page, ps.ordinal, ps.headingPath, ps.content, ps.startLine, ps.endLine]);
  }
  for (const e of parsed.endpoints) {
    await q.query('INSERT INTO api_contracts (version_id, kind, method, path, key, data, evidence) VALUES ($1,$2,$3,$4,$5,$6,$7)', [version.id, 'endpoint', e.method, e.path, `${e.method} ${e.path}`, JSON.stringify(e), JSON.stringify(e.evidence)]);
  }
  for (const f of parsed.facts) {
    await q.query('INSERT INTO api_contracts (version_id, kind, key, data, evidence) VALUES ($1,$2,$3,$4,$5)', [version.id, f.kind, f.key, JSON.stringify({ text: f.text }), JSON.stringify(f.evidence)]);
  }
  await audit(q, { workspaceId: p.workspaceId, actor: p.actor, action: p.parentVersionId ? 'version.created' : 'version.imported', entityType: 'documentation_version', entityId: version.id, detail: { versionNumber: n, note: p.note, contentHash } });
  return { version, parsed };
}

export interface IngestRequest {
  workspaceId?: string;
  workspaceName?: string;
  title?: string;
  kind: 'url' | 'upload' | 'paste' | 'sample';
  inputs: IngestInput[];
  sourceUrl?: string;
  isDemo?: boolean;
}

export async function ingestDocumentation(db: Db, req: IngestRequest, actor: Actor, deps?: FetchDeps): Promise<{ workspace: WorkspaceRow; version: VersionRow }> {
  const { pages, warnings } = await resolveInputs(req.inputs, deps).catch((e: unknown) => {
    if (e instanceof IngestError) throw new HttpError(e.code.startsWith('URL_') ? 422 : 400, e.code, e.message);
    throw e;
  });
  if (pages.length === 0) throw new HttpError(400, 'NO_INPUT', 'No documentation pages were provided.');
  const result = await db.tx(q => importPages(q, req, pages, warnings, actor));
  logger.info('docs.ingested', { workspaceId: result.workspace.id, versionId: result.version.id, pages: pages.length });
  return result;
}

export async function importPages(q: Queryable, req: Omit<IngestRequest, 'inputs'>, pages: DocPage[], warnings: IngestWarning[], actor: Actor) {
  let ws: WorkspaceRow | undefined;
  if (req.workspaceId) {
    ws = (await q.query<WorkspaceRow>('SELECT * FROM workspaces WHERE id=$1', [req.workspaceId]))[0];
    if (!ws) throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
  } else {
    const name = (req.workspaceName ?? req.title ?? pages[0]?.name ?? 'Untitled project').trim().slice(0, 200) || 'Untitled project';
    const base = slugify(name);
    let slug = base;
    for (let i = 2; (await q.query('SELECT 1 FROM workspaces WHERE slug=$1', [slug])).length > 0; i++) slug = `${base}-${i}`;
    const kind: ContractKind = /acmepay/i.test(pages.map((p) => p.content).join('\n')) ? 'acmepay' : 'none';
    ws = (await q.query<WorkspaceRow>('INSERT INTO workspaces (slug, name, is_demo, contract_kind) VALUES ($1,$2,$3,$4) RETURNING *', [slug, name, req.isDemo ?? false, kind]))[0] as WorkspaceRow;
    await audit(q, { workspaceId: ws.id, actor, action: 'workspace.created', entityType: 'workspace', entityId: ws.id, detail: { name } });
  }
  const title = (req.title ?? pages[0]?.name ?? 'Documentation').slice(0, 200);
  const [src] = await q.query<{ id: string }>('INSERT INTO documentation_sources (workspace_id, kind, title, source_url, owner) VALUES ($1,$2,$3,$4,$5) RETURNING id', [ws.id, req.kind, title, req.sourceUrl ?? null, actor.name]);
  const { version, parsed } = await insertVersion(q, { workspaceId: ws.id, sourceId: (src as { id: string }).id, pages, parentVersionId: null, note: 'Initial import', actor });
  parsed.summary.warnings.push(...warnings);
  return { workspace: ws, version };
}

export async function getVersion(q: Queryable, id: string): Promise<VersionRow> {
  const [row] = await q.query<VersionRow>('SELECT * FROM documentation_versions WHERE id=$1', [id]);
  if (!row) throw new HttpError(404, 'VERSION_NOT_FOUND', 'Documentation version not found.');
  return row;
}

export async function getPassages(q: Queryable, versionId: string): Promise<Passage[]> {
  const rows = await q.query<{ passage_key: string; page_name: string; ordinal: number; heading_path: string[]; content: string; start_line: number; end_line: number }>('SELECT * FROM document_passages WHERE version_id=$1 ORDER BY ordinal', [versionId]);
  return rows.map((r) => ({ id: r.passage_key, page: r.page_name, ordinal: r.ordinal, headingPath: r.heading_path, content: r.content, startLine: r.start_line, endLine: r.end_line }));
}

export async function loadParsed(q: Queryable, versionId: string): Promise<{ version: VersionRow; doc: ParsedDocumentation }> {
  const version = await getVersion(q, versionId);
  const passages = await getPassages(q, versionId);
  return { version, doc: { passages, endpoints: version.parsed.endpoints, facts: version.parsed.facts, summary: version.parsed.summary } };
}

export async function listVersions(q: Queryable, workspaceId: string): Promise<Omit<VersionRow, 'pages' | 'parsed'>[] & { summary?: unknown }[]> {
  const rows = await q.query<VersionRow & { run_count: number }>(
    `SELECT v.id, v.workspace_id, v.source_id, v.version_number, v.parent_version_id, v.content_hash, v.format, v.change_note, v.created_by, v.created_at,
            v.parsed->'summary' AS summary, (SELECT COUNT(*)::int FROM evaluation_runs r WHERE r.version_id = v.id) AS run_count
       FROM documentation_versions v WHERE v.workspace_id=$1 ORDER BY v.created_at DESC, v.version_number DESC`,
    [workspaceId],
  );
  return rows as never;
}

/** Saves manually edited pages as a new immutable version. The original is never modified. */
export async function saveEditedVersion(db: Db, baseVersionId: string, pages: DocPage[], note: string, actor: Actor): Promise<VersionRow> {
  if (pages.length === 0 || pages.length > INGEST_LIMITS.maxFiles) throw new HttpError(400, 'INVALID_PAGES', 'A version needs between 1 and 25 pages.');
  const total = pages.reduce((n, p) => n + Buffer.byteLength(p.content), 0);
  if (total > INGEST_LIMITS.maxTotalBytes) throw new HttpError(413, 'TOTAL_TOO_LARGE', 'Documentation is too large.');
  return db.tx(async (q) => {
    const base = await getVersion(q, baseVersionId);
    const known = new Set(base.pages.map((p) => p.name));
    const clean = pages.map((p) => {
      if (!known.has(p.name)) throw new HttpError(400, 'UNKNOWN_PAGE', `Page "${p.name}" does not exist in the base version.`);
      const orig = base.pages.find((x) => x.name === p.name) as DocPage;
      return { ...orig, content: p.content.replace(/\r\n?/g, '\n') };
    });
    const merged = base.pages.map((p) => clean.find((c) => c.name === p.name) ?? p);
    const { version } = await insertVersion(q, { workspaceId: base.workspace_id, sourceId: base.source_id, pages: merged, parentVersionId: base.id, note: note.slice(0, 500) || 'Manual edit', actor });
    return version;
  });
}

export interface PatchRow {
  id: string;
  workspace_id: string;
  base_version_id: string;
  resulting_version_id: string | null;
  page_name: string;
  passage_id: string | null;
  kind: 'replace' | 'insert_after';
  start_line: number;
  original_text: string;
  proposed_text: string;
  approved_text: string | null;
  reason: string;
  drift_id: string | null;
  finding_ids: string[];
  origin: string;
  status: 'PROPOSED' | 'ACCEPTED' | 'REJECTED' | 'APPLIED';
  created_at: string;
  decided_at: string | null;
}

/** Generates (idempotently) deterministic patches for a version, linked to the findings that motivated them. */
export async function suggestPatches(db: Db, versionId: string, actor: Actor): Promise<PatchRow[]> {
  return db.tx(async (q) => {
    const version = await getVersion(q, versionId);
    const kind = await getContractKind(q, version.workspace_id);
    const drafts = kind === 'acmepay' ? generatePatches(version.pages, version.parsed.drift) : generateFixPatches(version.pages, version.parsed.drift);
    const existing = await q.query<PatchRow>('SELECT * FROM documentation_patches WHERE base_version_id=$1', [versionId]);
    const findingRows = await q.query<{ id: string; drift_id: string }>(
      `SELECT f.id, f.drift_id FROM findings f JOIN evaluation_runs r ON r.id = f.run_id WHERE r.version_id = $1 AND f.drift_id IS NOT NULL`,
      [versionId],
    );
    let created = 0;
    for (const d of drafts) {
      if (existing.some((e) => e.page_name === d.pageName && e.start_line === d.startLine && e.kind === d.kind && e.original_text === d.original && e.proposed_text === d.proposed && e.drift_id === d.driftId)) continue;
      const ids = [...new Set(findingRows.filter((f) => f.drift_id === d.driftId).map((f) => f.id))];
      await q.query(
        `INSERT INTO documentation_patches (workspace_id, base_version_id, page_name, passage_id, kind, start_line, original_text, proposed_text, reason, drift_id, finding_ids, origin)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'deterministic')`,
        [version.workspace_id, versionId, d.pageName, d.passageId, d.kind, d.startLine, d.original, d.proposed, d.reason, d.driftId, ids],
      );
      created++;
    }
    if (created) await audit(q, { workspaceId: version.workspace_id, actor, action: 'patches.suggested', entityType: 'documentation_version', entityId: versionId, detail: { created } });
    return q.query<PatchRow>('SELECT * FROM documentation_patches WHERE base_version_id=$1 ORDER BY page_name, start_line, created_at', [versionId]);
  });
}

export async function listPatches(q: Queryable, versionId: string): Promise<PatchRow[]> {
  return q.query<PatchRow>('SELECT * FROM documentation_patches WHERE base_version_id=$1 ORDER BY page_name, start_line, created_at', [versionId]);
}

export async function decidePatch(db: Db, patchId: string, decision: 'ACCEPTED' | 'REJECTED' | 'PROPOSED', approvedText: string | undefined, actor: Actor): Promise<PatchRow> {
  return db.tx(async (q) => {
    const [p] = await q.query<PatchRow>('SELECT * FROM documentation_patches WHERE id=$1', [patchId]);
    if (!p) throw new HttpError(404, 'PATCH_NOT_FOUND', 'Patch not found.');
    if (p.status === 'APPLIED') throw new HttpError(409, 'PATCH_APPLIED', 'This patch was already applied to a new version.');
    if (approvedText !== undefined && approvedText.length > 10_000) throw new HttpError(400, 'TOO_LARGE', 'Approved text is too long.');
    const [row] = await q.query<PatchRow>('UPDATE documentation_patches SET status=$2, approved_text=$3, decided_at=now() WHERE id=$1 RETURNING *', [patchId, decision, decision === 'ACCEPTED' ? (approvedText ?? null) : null]);
    await audit(q, { workspaceId: p.workspace_id, actor, action: `patch.${decision.toLowerCase()}`, entityType: 'documentation_patch', entityId: patchId, detail: { driftId: p.drift_id, edited: approvedText !== undefined } });
    return row as PatchRow;
  });
}

/** Applies the same decision to every undecided/changed patch of a version in one transaction. */
export async function decideAllPatches(db: Db, versionId: string, decision: 'ACCEPTED' | 'REJECTED', actor: Actor): Promise<PatchRow[]> {
  return db.tx(async (q) => {
    const base = await getVersion(q, versionId);
    const rows = await q.query<PatchRow>("UPDATE documentation_patches SET status=$2, approved_text=CASE WHEN $2='ACCEPTED' THEN approved_text ELSE NULL END, decided_at=now() WHERE base_version_id=$1 AND status IN ('PROPOSED','ACCEPTED','REJECTED') AND status <> $2 RETURNING *", [versionId, decision]);
    await audit(q, { workspaceId: base.workspace_id, actor, action: `patches.${decision.toLowerCase()}_all`, entityType: 'documentation_version', entityId: versionId, detail: { count: rows.length } });
    return q.query<PatchRow>('SELECT * FROM documentation_patches WHERE base_version_id=$1 ORDER BY page_name, start_line, created_at', [versionId]);
  });
}

/** Applies all ACCEPTED patches of a base version and stores the result as a new immutable version. */
export async function applyAcceptedPatches(db: Db, baseVersionId: string, note: string, actor: Actor): Promise<VersionRow> {
  return db.tx(async (q) => {
    const base = await getVersion(q, baseVersionId);
    const patches = (await q.query<PatchRow>("SELECT * FROM documentation_patches WHERE base_version_id=$1 AND status='ACCEPTED' ORDER BY page_name, start_line", [baseVersionId]));
    if (patches.length === 0) throw new HttpError(400, 'NO_ACCEPTED_PATCHES', 'Accept at least one patch first.');
    let pages: DocPage[];
    try {
      pages = applyPatches(base.pages, patches.map((p) => ({ pageName: p.page_name, kind: p.kind, startLine: p.start_line, original: p.original_text, proposed: p.approved_text ?? p.proposed_text })));
    } catch (e) {
      if (e instanceof PatchConflictError) throw new HttpError(409, 'PATCH_CONFLICT', e.message);
      throw e;
    }
    const { version } = await insertVersion(q, { workspaceId: base.workspace_id, sourceId: base.source_id, pages, parentVersionId: base.id, note: note.slice(0, 500) || `Applied ${patches.length} reviewed patch(es)`, actor });
    await q.query("UPDATE documentation_patches SET status='APPLIED', resulting_version_id=$2 WHERE id = ANY($1::uuid[])", [patches.map((p) => p.id), version.id]);
    await audit(q, { workspaceId: base.workspace_id, actor, action: 'patches.applied', entityType: 'documentation_version', entityId: version.id, detail: { baseVersionId, patchIds: patches.map((p) => p.id) } });
    return version;
  });
}

/** The text a user would get if all currently ACCEPTED patches were applied (for live diff preview). */
export async function previewAccepted(q: Queryable, baseVersionId: string): Promise<DocPage[]> {
  const base = await getVersion(q, baseVersionId);
  const patches = await q.query<PatchRow>("SELECT * FROM documentation_patches WHERE base_version_id=$1 AND status='ACCEPTED' ORDER BY page_name, start_line", [baseVersionId]);
  if (patches.length === 0) return base.pages;
  return applyPatches(base.pages, patches.map((p) => ({ pageName: p.page_name, kind: p.kind, startLine: p.start_line, original: p.original_text, proposed: p.approved_text ?? p.proposed_text })));
}

export function exportVersion(version: VersionRow, format: 'markdown' | 'llms.txt' | 'llms-full.txt' | 'openapi'): { filename: string; contentType: string; body: string } {
  const md = version.pages.filter((p) => p.format !== 'openapi');
  const specs = version.pages.filter((p) => p.format === 'openapi');
  const title = (version.pages[0]?.name ?? 'docs').replace(/\.[^.]+$/, '');
  switch (format) {
    case 'markdown':
      if (md.length === 0) throw new HttpError(422, 'NOTHING_TO_EXPORT', 'This version has no Markdown pages.');
      return { filename: `${title}-v${version.version_number}.md`, contentType: 'text/markdown; charset=utf-8', body: md.map((p) => (md.length > 1 ? `<!-- page: ${p.name} -->\n${p.content}` : p.content)).join('\n\n') };
    case 'llms-full.txt':
      return { filename: `llms-full.txt`, contentType: 'text/plain; charset=utf-8', body: md.map((p) => p.content).join('\n\n---\n\n') };
    case 'llms.txt': {
      const heading = (version.pages[0]?.content.split('\n').find((l) => /^#\s+/.test(l)) ?? `# ${title}`).trim();
      const links = version.pages.map((p) => `- [${p.name}](${p.origin ?? p.name}): version ${version.version_number}`).join('\n');
      return { filename: 'llms.txt', contentType: 'text/plain; charset=utf-8', body: `${heading}\n\n> Exported from WindTunnel AX, documentation version ${version.version_number}.\n\n## Docs\n\n${links}\n` };
    }
    case 'openapi': {
      const spec = specs[0];
      if (!spec) throw new HttpError(422, 'NOTHING_TO_EXPORT', 'This version has no OpenAPI document.');
      return { filename: spec.name, contentType: /json$/i.test(spec.name) ? 'application/json' : 'application/yaml', body: spec.content };
    }
  }
}

export interface CustomProjectInput {
  name: string;
  docs: { name: string; content: string }[];
  contract: CustomContract;
  scenario: ScenarioDef;
  spec: string;
  operation: string;
  isDemo?: boolean;
}

/** Creates a workspace that is evaluated against the user's own OpenAPI operation instead of the AcmePay contract. */
export async function createCustomProject(db: Db, input: CustomProjectInput, actor: Actor, deps?: FetchDeps): Promise<{ workspace: WorkspaceRow; version: VersionRow }> {
  const { pages } = await resolveInputs(input.docs.map((d) => ({ kind: 'file' as const, name: d.name, content: d.content })), deps).catch((e: unknown) => {
    if (e instanceof IngestError) throw new HttpError(400, e.code, e.message);
    throw e;
  });
  if (pages.length === 0) throw new HttpError(400, 'NO_INPUT', 'Provide a documentation snippet.');
  return db.tx(async (q) => {
    const name = input.name.trim().slice(0, 200) || input.contract.name;
    const base = slugify(name);
    let slug = base;
    for (let i = 2; (await q.query('SELECT 1 FROM workspaces WHERE slug=$1', [slug])).length > 0; i++) slug = `${base}-${i}`;
    const ws = (await q.query<WorkspaceRow>("INSERT INTO workspaces (slug, name, is_demo, contract_kind) VALUES ($1,$2,$3,'custom') RETURNING *", [slug, name, input.isDemo ?? false]))[0] as WorkspaceRow;
    await q.query('INSERT INTO custom_contracts (workspace_id, api_name, spec, operation, contract, scenario) VALUES ($1,$2,$3,$4,$5,$6)', [ws.id, input.contract.name, input.spec, input.operation, JSON.stringify(input.contract), JSON.stringify(input.scenario)]);
    const [src] = await q.query<{ id: string }>("INSERT INTO documentation_sources (workspace_id, kind, title, owner) VALUES ($1,'paste',$2,$3) RETURNING id", [ws.id, `${input.contract.name} documentation snippet`, actor.name]);
    await audit(q, { workspaceId: ws.id, actor, action: 'contract.created', entityType: 'workspace', entityId: ws.id, detail: { operation: input.operation, api: input.contract.name } });
    const { version } = await insertVersion(q, { workspaceId: ws.id, sourceId: (src as { id: string }).id, pages, parentVersionId: null, note: 'Initial import', actor });
    return { workspace: ws, version };
  });
}

/** Returns the version holding exactly `pages` if the source already has it; otherwise stores it as a new immutable version. */
export async function findOrCreateVersion(q: Queryable, base: VersionRow, pages: DocPage[], note: string, actor: Actor): Promise<VersionRow> {
  const hash = hashPages(pages);
  const [existing] = await q.query<VersionRow>('SELECT * FROM documentation_versions WHERE source_id=$1 AND content_hash=$2', [base.source_id, hash]);
  if (existing) return existing;
  return (await insertVersion(q, { workspaceId: base.workspace_id, sourceId: base.source_id, pages, parentVersionId: base.id, note, actor })).version;
}
