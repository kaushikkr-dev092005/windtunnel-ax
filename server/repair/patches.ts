/**
 * Deterministic documentation patch generation and application.
 *
 * Patches are derived from drift items (documentation vs reference contract), so each patch has a
 * concrete reason and evidence. Patches never touch the stored version: applying them creates a new
 * immutable version.
 */
import type { DocPage, DriftItem, EvidenceRef } from '../../shared/types.ts';
import { REFERENCE_CONTRACT } from '../sandbox/acmepay.ts';

export interface PatchDraft {
  pageName: string;
  passageId: string | null;
  kind: 'replace' | 'insert_after';
  /** 1-based line the patch is anchored to. */
  startLine: number;
  /** Exact current text of the anchor line (verified when applying). */
  original: string;
  /** Replacement line text (may be empty to delete) or text to insert after the anchor. */
  proposed: string;
  reason: string;
  driftId: string;
}

export class PatchConflictError extends Error {}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const CANONICAL = {
  auth: 'Authenticate every request with your secret key as a bearer token: send the header `Authorization: Bearer <api key>`. Requests without a valid key are rejected with a `401` status.',
  pagination:
    'List endpoints use cursor-based pagination. Pass `limit` (1 to 5, default 5) to set the page size. Each response contains `has_more` and `next_cursor`; while `has_more` is `true`, request the next page by passing the previous response\'s `next_cursor` as the `cursor` query parameter.',
  rateLimit:
    'Rate-limited endpoints (for example `GET /v1/reports/summary`) respond with `429 Too Many Requests` and a `Retry-After` header giving the number of seconds to wait. Wait at least that long, then retry the request.',
  validation: 'Invalid request bodies are rejected with `422`. The response has `error.code` set to `validation_failed` and `error.message` names each invalid field and the expected format.',
};

function lines(page: DocPage): string[] {
  return page.content.split('\n');
}

function tableHeader(ls: string[], idx: number): string[] | null {
  let top = idx;
  while (top > 0 && /^\s*\|/.test(ls[top - 1] ?? '')) top--;
  const h = ls[top];
  return h && /^\s*\|/.test(h) && /^\s*\|[\s:|-]+\|\s*$/.test(ls[top + 1] ?? '') ? splitRow(h).map((c) => c.toLowerCase()) : null;
}

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());
}

const joinRow = (cells: string[]): string => `| ${cells.join(' | ')} |`;

export function generatePatches(pages: DocPage[], drift: DriftItem[]): PatchDraft[] {
  const byName = new Map(pages.map((p) => [p.name, p]));
  const out: PatchDraft[] = [];
  const claimed = new Set<string>();

  const push = (d: DriftItem, ev: EvidenceRef, kind: PatchDraft['kind'], proposed: string, reason: string) => {
    const page = byName.get(ev.page);
    if (!page) return;
    const original = lines(page)[ev.startLine - 1];
    if (original === undefined) return;
    const key = kind === 'replace' ? `${ev.page}:${ev.startLine}:replace` : `${ev.page}:${ev.startLine}:insert:${d.id}`;
    if (claimed.has(key)) return;
    if (kind === 'replace' && proposed === original) return;
    claimed.add(key);
    out.push({ pageName: ev.page, passageId: ev.passageId, kind, startLine: ev.startLine, original, proposed, reason, driftId: d.id });
  };
  const lineOf = (ev: EvidenceRef): string => lines(byName.get(ev.page) as DocPage)[ev.startLine - 1] ?? '';
  const lastLineEvidence = (): EvidenceRef | null => {
    const p = pages[pages.length - 1];
    if (!p) return null;
    const ls = lines(p);
    let n = ls.length;
    while (n > 0 && (ls[n - 1] ?? '').trim() === '') n--;
    return { passageId: '', page: p.name, startLine: n, endLine: n, quote: '' };
  };

  for (const d of drift) {
    const reason = `${d.message} ${d.suggestion}`.trim();
    switch (d.area) {
      case 'auth': {
        if (d.kind === 'MISSING') {
          const p = pages[0];
          if (p) push(d, { passageId: '', page: p.name, startLine: Math.min(lines(p).length, 1), endLine: 1, quote: '' }, 'insert_after', `\n## Authentication\n\n${CANONICAL.auth}\n`, reason);
          break;
        }
        const names = (d.documented ?? '').split(/[,\s]+/).filter(Boolean);
        for (const ev of d.evidence) {
          let line = lineOf(ev);
          for (const h of names) {
            line = line
              .replace(new RegExp(`(["'])${esc(h)}:\\s*`, 'g'), '$1Authorization: Bearer ')
              .replace(new RegExp(`\`${esc(h)}\`\\s+header`, 'g'), '`Authorization` header as a bearer token (`Authorization: Bearer <api key>`)')
              .replace(new RegExp(`^(\\s*)${esc(h)}:\\s*`), '$1Authorization: Bearer ')
              .replace(new RegExp(esc(h), 'g'), 'Authorization: Bearer');
          }
          push(d, ev, 'replace', line, reason);
        }
        break;
      }
      case 'endpoint': {
        if (d.kind === 'STALE' && d.documented && d.actual !== 'no such operation') {
          const [dm, dp] = d.documented.split(' ') as [string, string];
          const [am, ap] = d.actual.split(' ') as [string, string];
          const ds = dp.split('/').filter(Boolean);
          const as = ap.split('/').filter(Boolean);
          for (const ev of d.evidence) {
            let line = lineOf(ev);
            if (dm !== am) line = line.replace(new RegExp(`\\b${dm}\\b(?=\\s+\`?(?:https?://\\S+)?/)`, 'g'), am).replace(new RegExp(`-X\\s+${dm}\\b`), `-X ${am}`);
            ds.forEach((seg, i) => {
              const target = as[i];
              if (target && seg !== target && !seg.startsWith('{')) line = line.replace(new RegExp(`/${esc(seg)}(?=[/\\s\`"'?)]|$)`, 'g'), `/${target}`);
            });
            push(d, ev, 'replace', line, reason);
          }
        } else if (d.kind === 'STALE') {
          for (const ev of d.evidence.slice(0, 1)) push(d, ev, 'replace', `~~${lineOf(ev).trim()}~~ (not supported by the API)`, reason);
        } else if (d.kind === 'MISSING') {
          const anchor = lastLineEvidence();
          if (anchor) push(d, anchor, 'insert_after', endpointSnippet(d.subject), reason);
        }
        break;
      }
      case 'param':
      case 'pagination': {
        if (d.area === 'pagination' && d.subject === 'pagination') {
          // Replace prose that describes page/offset paging; otherwise add the canonical description.
          const proseEv = d.evidence.filter((ev) => !/^\s*\||curl|\?/.test(lineOf(ev)));
          if (proseEv.length) for (const ev of proseEv) push(d, ev, 'replace', `${/^(\s*[-*]\s+)/.exec(lineOf(ev))?.[1] ?? ''}${CANONICAL.pagination}`, reason);
          else {
            const anchor = drift.find((x) => x.area === 'endpoint' || x.area === 'param')?.evidence[0];
            const listEv = anchor ?? lastLineEvidence();
            if (listEv) push(d, listEv, 'insert_after', `\n${CANONICAL.pagination}\n`, reason);
          }
          break;
        }
        for (const ev of d.evidence) patchParamEvidence(d, ev, lineOf, byName, push, reason);        if (d.kind === 'MISSING' && d.area === 'param' && d.evidence[0]) {
          const [, field] = d.subject.split('#') as [string, string];
          push(d, d.evidence[0], 'insert_after', `\n- \`${field}\` (required): ${d.suggestion}\n`, reason);
        }
        break;
      }
      case 'header':
      case 'content_type': {
        const ev = d.evidence[0];
        if (ev) push(d, ev, 'insert_after', `\n- Required header \`${d.subject}\`: ${d.suggestion}\n`, reason);
        break;
      }
      case 'error_handling': {
        const text = d.subject === 'Retry-After' ? CANONICAL.rateLimit : CANONICAL.validation;
        const ev = d.evidence[0];
        if (ev && d.subject === 'Retry-After') {
          const l = lineOf(ev);
          // Keep the original sentence, then add the missing behaviour right after it.
          push(d, ev, 'replace', `${l.replace(/,?\s*so avoid calling it more often than necessary\.?/i, '.')}\n\n${text}`, reason);
        } else {
          const anchor = lastLineEvidence();
          if (anchor) push(d, anchor, 'insert_after', `\n${text}\n`, reason);
        }
        break;
      }
    }
  }
  return out;
}

type PushFn = (d: DriftItem, ev: EvidenceRef, kind: PatchDraft['kind'], proposed: string, reason: string) => void;

function patchParamEvidence(d: DriftItem, ev: EvidenceRef, lineOf: (ev: EvidenceRef) => string, byName: Map<string, DocPage>, push: PushFn, reason: string): void {
  const line = lineOf(ev);
  const field = d.subject.split('#')[1] ?? '';
  const ls = lines(byName.get(ev.page) as DocPage);
  if (!/^\s*\|/.test(line)) {
    if (d.area === 'pagination') {
      // curl example or prose that uses an unsupported paging parameter.
      const l = line
        .replace(/([?&])(?:page|offset|skip|page_number)=\d+/g, '$1cursor=cur_5')
        .replace(/([?&])(?:per_page|page_size|size|count)=\d+/g, '$1limit=5');
      push(d, ev, 'replace', l, reason);
    }
    return;
  }
  const hdr = tableHeader(ls, ev.startLine - 1);
  if (!hdr) return;
  const cells = splitRow(line);
  const nameIdx = hdr.findIndex((h) => /^(parameter|param|name|field|header|attribute|key)/.test(h));
  const reqIdx = hdr.findIndex((h) => /required/.test(h));
  const descIdx = hdr.findIndex((h) => /desc/.test(h));
  const typeIdx = hdr.findIndex((h) => /^type$/.test(h));
  const name = (cells[nameIdx] ?? '').replace(/`/g, '');
  if (nameIdx < 0 || name !== field) return;

  const requiredFix = /is required$/.test(d.actual);
  const unsupported = d.kind === 'STALE' && !requiredFix;
  if (unsupported && d.area === 'pagination') {
    if (/^(page|offset|skip|page_number)$/i.test(name)) {
      cells[nameIdx] = '`cursor`';
      if (typeIdx >= 0) cells[typeIdx] = 'string';
      if (descIdx >= 0) cells[descIdx] = 'Cursor for the next page: pass the `next_cursor` value from the previous response. Omit for the first page';
      push(d, ev, 'replace', joinRow(cells), reason);
    } else if (/^(per_page|page_size|size|count)$/i.test(name)) {
      cells[nameIdx] = '`limit`';
      if (descIdx >= 0) cells[descIdx] = 'Number of customers to return (1 to 5, default 5)';
      push(d, ev, 'replace', joinRow(cells), reason);
    } else push(d, ev, 'replace', '', reason);
    return;
  }
  if (unsupported) {
    push(d, ev, 'replace', '', reason);
    return;
  }
  if (requiredFix) {
    if (reqIdx >= 0) cells[reqIdx] = 'Yes';
    if (descIdx >= 0) {
      const hint = FORMAT_FOR[`${d.subject}`];
      cells[descIdx] = hint ?? (cells[descIdx] ?? '').replace(/\s*Defaults? to [^.|]*\.?/i, '').trim();
    }
    push(d, ev, 'replace', joinRow(cells), reason);
    return;
  }
  if (d.kind === 'AMBIGUOUS' && descIdx >= 0) {
    cells[descIdx] = FORMAT_FOR[d.subject] ?? d.actual;
    push(d, ev, 'replace', joinRow(cells), reason);
  }
}

const FORMAT_FOR: Record<string, string> = {
  'POST /v1/payments#currency': 'Three-letter ISO 4217 currency code in lowercase (for example `usd`)',
  'POST /v1/payments#amount': 'Amount as an integer in minor currency units (for example `2500` for 25.00)',
  'POST /v1/customers#country': 'Two-letter uppercase ISO 3166-1 alpha-2 country code (for example `GB`)',
};
export interface PatchLike {
  pageName: string;
  kind: 'replace' | 'insert_after';
  startLine: number;
  original: string;
  proposed: string;
}

/** Applies approved patches to a copy of the pages. Throws PatchConflictError if a patch no longer matches. */
export function applyPatches(pages: DocPage[], patches: PatchLike[]): DocPage[] {
  const result = pages.map((p) => ({ ...p }));
  const grouped = new Map<string, PatchLike[]>();
  for (const p of patches) grouped.set(p.pageName, [...(grouped.get(p.pageName) ?? []), p]);
  for (const [name, list] of grouped) {
    const page = result.find((p) => p.name === name);
    if (!page) throw new PatchConflictError(`Page "${name}" not found`);
    const ls = page.content.split('\n');
    // Apply from the bottom up so earlier line numbers stay valid; for equal lines, later patches first.
    const ordered = list.map((p, i) => ({ p, i })).sort((a, b) => b.p.startLine - a.p.startLine || b.i - a.i);
    const seenReplace = new Set<number>();
    for (const { p } of ordered) {
      const current = ls[p.startLine - 1];
      if (current === undefined || current !== p.original) throw new PatchConflictError(`Patch for ${name}:${p.startLine} no longer matches the document (expected "${p.original.slice(0, 80)}")`);
      if (p.kind === 'replace') {
        if (seenReplace.has(p.startLine)) throw new PatchConflictError(`Two patches replace ${name}:${p.startLine}`);
        seenReplace.add(p.startLine);
        if (p.proposed === '') ls.splice(p.startLine - 1, 1);
        else ls.splice(p.startLine - 1, 1, ...p.proposed.split('\n'));
      } else {
        ls.splice(p.startLine, 0, ...p.proposed.split('\n'));
      }
    }
    page.content = ls.join('\n');
  }
  return result;
}

function endpointSnippet(subject: string): string {
  const op = REFERENCE_CONTRACT.operations.find((o) => `${o.method} ${o.path}` === subject);
  if (!op) return `\n### ${subject}\n\n\`${subject}\`\n`;
  const rows = (items: { name: string; required: boolean; type: string; note?: string }[], first: string) =>
    items.length === 0 ? '' : `\n| ${first} | Type | Required | Description |\n|---|---|---|---|\n${items.map((p) => `| \`${p.name}\` | ${p.type} | ${p.required ? 'Yes' : 'No'} | ${p.note ?? ''} |`).join('\n')}\n`;
  return `\n### ${op.summary}\n\n\`${op.method} ${op.path}\`\n\nRequires \`Authorization: Bearer <api key>\`.\n${rows(op.query, 'Query parameter')}${rows(op.body, 'Field')}`;
}
/**
 * Contract-agnostic patches: drift items that carry mechanical `fixes` (token replacements) are applied to the exact
 * evidence lines. Fixes landing on the same line are merged into one patch so patches never conflict.
 */
export function generateFixPatches(pages: DocPage[], drift: DriftItem[]): PatchDraft[] {
  const byName = new Map(pages.map((p) => [p.name, p]));
  const byLine = new Map<string, { ev: EvidenceRef; fixes: { from: string; to: string }[]; drift: DriftItem[] }>();
  for (const d of drift) {
    if (!d.fixes?.length) continue;
    for (const ev of d.evidence) {
      const key = `${ev.page}:${ev.startLine}`;
      const slot = byLine.get(key) ?? { ev, fixes: [], drift: [] };
      slot.fixes.push(...d.fixes);
      if (!slot.drift.includes(d)) slot.drift.push(d);
      byLine.set(key, slot);
    }
  }
  const out: PatchDraft[] = [];
  for (const { ev, fixes, drift: ds } of byLine.values()) {
    const original = byName.get(ev.page)?.content.split('\n')[ev.startLine - 1];
    if (original === undefined) continue;
    let line = original;
    for (const f of fixes) {
      // Word boundaries only where the token itself starts/ends with a word character (so `/forecasts` still matches after `v1`).
      const isWord = (ch: string | undefined): boolean => !!ch && /[A-Za-z0-9_]/.test(ch);
      const re = new RegExp(`${isWord(f.from[0]) ? '(?<![A-Za-z0-9_])' : ''}${esc(f.from)}${isWord(f.from[f.from.length - 1]) ? '(?![A-Za-z0-9_])' : ''}`, 'g');
      line = line.replace(re, f.to);
    }
    if (line === original) continue;
    out.push({ pageName: ev.page, passageId: ev.passageId, kind: 'replace', startLine: ev.startLine, original, proposed: line, reason: ds.map((d) => `${d.message} ${d.suggestion}`).join(' '), driftId: (ds[0] as DriftItem).id });
  }
  return out.sort((a, b) => a.pageName.localeCompare(b.pageName) || a.startLine - b.startLine);
}
