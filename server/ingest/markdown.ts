/**
 * Markdown / llms.txt parsing: stable passages with source line ranges, and evidence-backed
 * extraction of endpoints, parameters, headers, auth, pagination, rate limits, errors and examples.
 * Nothing is invented: every extracted item carries the passage and quote it came from.
 */
import type { EvidenceRef, ExtractedEndpoint, ExtractedFact, ExtractedParam, Passage } from '../../shared/types.ts';
import { sha256 } from '../util.ts';

const MAX_PASSAGE_CHARS = 1400;
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

export function passageId(page: string, headingPath: string[], content: string, salt = ''): string {
  return `p_${sha256(`${page}\u0000${headingPath.join('>')}\u0000${content}\u0000${salt}`).slice(0, 8)}`;
}

/** Splits a markdown document into passages along headings and (for long sections) blank lines. */
export function splitMarkdown(page: string, text: string): Passage[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const passages: Passage[] = [];
  const headingStack: { level: number; title: string }[] = [];
  let buf: string[] = [];
  let bufStart = 1;
  let inFence = false;
  let fenceMarker = '';
  const seen = new Map<string, number>();

  const flush = (endLine: number) => {
    const content = buf.join('\n').replace(/^\n+|\n+$/g, '');
    if (content.trim()) {
      const headingPath = headingStack.map((h) => h.title);
      const base = passageId(page, headingPath, content);
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      passages.push({
        id: n === 0 ? base : passageId(page, headingPath, content, String(n)),
        page,
        ordinal: passages.length,
        headingPath,
        content,
        startLine: bufStart,
        endLine: Math.max(bufStart, endLine),
      });
    }
    buf = [];
  };

  lines.forEach((line, idx) => {
    const lineNo = idx + 1;
    const fence = /^\s*(```+|~~~+)/.exec(line);
    if (fence) {
      const marker = fence[1] as string;
      if (!inFence) {
        inFence = true;
        fenceMarker = marker[0] as string;
      } else if (marker[0] === fenceMarker) {
        inFence = false;
      }
    }
    const heading = !inFence ? /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line) : null;
    if (heading) {
      flush(lineNo - 1);
      const level = (heading[1] as string).length;
      while (headingStack.length && (headingStack[headingStack.length - 1] as { level: number }).level >= level) headingStack.pop();
      headingStack.push({ level, title: heading[2] as string });
      buf = [line];
      bufStart = lineNo;
      return;
    }
    if (buf.length === 0) bufStart = lineNo;
    // Split very long sections at blank lines outside code fences.
    if (!inFence && line.trim() === '' && buf.join('\n').length > MAX_PASSAGE_CHARS) {
      flush(lineNo - 1);
      return;
    }
    buf.push(line);
  });
  flush(lines.length);
  return passages;
}

function quoteOf(p: Passage, needle: string | RegExp): EvidenceRef {
  const lines = p.content.split('\n');
  let idx = lines.findIndex((l) => (typeof needle === 'string' ? l.includes(needle) : needle.test(l)));
  if (idx < 0) idx = 0;
  return {
    passageId: p.id,
    page: p.page,
    startLine: p.startLine + idx,
    endLine: p.startLine + idx,
    quote: (lines[idx] ?? '').trim().slice(0, 300),
  };
}

export function classifyRequired(text: string): boolean | 'ambiguous' | 'unspecified' {
  const t = text.toLowerCase().trim();
  if (!t) return 'unspecified';
  if (/\b(recommended|usually|typically|may be required|may|should|if needed|depending|sometimes|generally|encouraged)\b/.test(t)) return 'ambiguous';
  if (/\b(not required|optional|no)\b/.test(t) && !/\brequired\b(?!.*not)/.test(t.replace(/not required/g, ''))) return false;
  if (/\b(required|yes|must|mandatory)\b/.test(t)) return true;
  if (/\bno\b|optional/.test(t)) return false;
  return 'unspecified';
}

function normalizePath(raw: string): string {
  let p = raw.trim().replace(/[`'")\],.;]+$/g, '');
  try {
    if (/^https?:\/\//i.test(p)) p = new URL(p).pathname;
  } catch {
    /* keep raw */
  }
  p = p.split('?')[0] as string;
  p = p.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, '{$1}').replace(/<([A-Za-z_][A-Za-z0-9_]*)>/g, '{$1}');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  // Concrete ids in examples (cus_001, 42, uuids) are the same endpoint as the templated form.
  p = p.split('/').map((seg) => (/^[a-z]{2,6}_[A-Za-z0-9]+$/.test(seg) && /\d/.test(seg) ? '{id}' : /^\d+$/.test(seg) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) ? '{id}' : seg)).join('/');
  return p;
}

const ENDPOINT_RE = /\b(GET|POST|PUT|PATCH|DELETE)\s+(`?)((?:https?:\/\/[^\s`'"<>)]+)|(?:\/[A-Za-z0-9_\-./{}:<>]*))/g;

interface TableRow {
  cells: string[];
  header: string[];
  line: number;
}

function parseTables(p: Passage): TableRow[] {
  const lines = p.content.split('\n');
  const rows: TableRow[] = [];
  let header: string[] | null = null;
  lines.forEach((line, i) => {
    if (!/^\s*\|.*\|\s*$/.test(line)) {
      header = null;
      return;
    }
    const cells = line
      .trim()
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((c) => c.trim());
    if (cells.every((c) => /^:?-{2,}:?$/.test(c))) return;
    if (!header) {
      header = cells.map((c) => c.toLowerCase());
      return;
    }
    rows.push({ cells, header, line: p.startLine + i });
  });
  return rows;
}

function paramLocation(headingPath: string[], name: string, endpointPath: string | null, method: string | null): ExtractedParam['in'] {
  const h = headingPath.join(' ').toLowerCase();
  if (/header/.test(h)) return 'header';
  if (/query/.test(h)) return 'query';
  if (/\bpath\b/.test(h) || (endpointPath && endpointPath.includes(`{${name}}`))) return 'path';
  if (/body|payload|request|field|attribute/.test(h)) return 'body';
  if (/^[A-Z][A-Za-z0-9]*(-[A-Za-z0-9]+)+$/.test(name)) return 'header';
  return method === 'GET' || method === 'DELETE' ? 'query' : 'body';
}

export interface MarkdownExtraction {
  endpoints: ExtractedEndpoint[];
  facts: ExtractedFact[];
}

const PAGINATION_TOKENS: [string, RegExp][] = [
  ['cursor', /\bcursor\b/i],
  ['next_cursor', /next_cursor/i],
  ['has_more', /has_more/i],
  ['limit', /\blimit\b/i],
  ['page', /`page`|[?&]page=|\bpage\s*(number|param)|page_number/i],
  ['offset', /`offset`|[?&]offset=|\boffset\s*param/i],
  ['starting_after', /starting_after/i],
];

const AUTH_HEADERS = ['authorization', 'x-api-key', 'api-key', 'x-auth-token', 'x-acme-key', 'x-api-token'];

export function isAuthHeader(name: string): boolean {
  const n = name.toLowerCase();
  if (/^(idempotency|content|if|cache|accept|user)-/.test(n)) return false;
  // X-Skyline-Key, X-Auth-Token, Api-Key, ...
  return AUTH_HEADERS.includes(n) || /(^|-)(api-?key|token|auth|secret|key)$/i.test(n);
}

export function extractFromPassages(passages: Passage[]): MarkdownExtraction {
  const endpoints = new Map<string, ExtractedEndpoint>();
  const facts: ExtractedFact[] = [];
  const factSeen = new Set<string>();
  const addFact = (f: ExtractedFact) => {
    const k = `${f.kind}|${f.key}|${f.evidence[0]?.passageId}|${f.evidence[0]?.startLine}`;
    if (!factSeen.has(k)) {
      factSeen.add(k);
      facts.push(f);
    }
  };

  const ensureEndpoint = (method: string, path: string, ev: EvidenceRef, summary?: string): ExtractedEndpoint => {
    const key = `${method} ${path}`;
    let e = endpoints.get(key);
    if (!e) {
      e = { method, path, summary, params: [], responseCodes: [], authMentioned: false, evidence: [], source: 'markdown' };
      endpoints.set(key, e);
    }
    if (!e.evidence.some((x) => x.passageId === ev.passageId && x.startLine === ev.startLine)) e.evidence.push(ev);
    return e;
  };
  const addParam = (e: ExtractedEndpoint, param: ExtractedParam) => {
    const existing = e.params.find((p) => p.name.toLowerCase() === param.name.toLowerCase() && p.in === param.in);
    if (existing) {
      existing.evidence.push(...param.evidence);
      // A definitive statement wins over "unspecified", an explicit ambiguity is preserved.
      if (existing.required === 'unspecified') existing.required = param.required;
      existing.description ??= param.description;
      existing.type ??= param.type;
      return;
    }
    e.params.push(param);
  };

  let current: { endpoint: ExtractedEndpoint; sectionKey: string } | null = null;

  for (const p of passages) {
    const sectionKey = p.headingPath.slice(0, 2).join('>');
    const lines = p.content.split('\n');
    let inFence = false;
    let fenceLang = '';
    let fenceStart = 0;
    let fenceLines: string[] = [];

    // Endpoint declarations (prose, headings, code).
    const found: { method: string; path: string; line: number }[] = [];
    let scanFence = false;
    lines.forEach((line, i) => {
      // Endpoints inside fenced code are handled by extractFromCode; prose declarations define the current context.
      if (/^\s*(```+|~~~+)/.test(line)) {
        scanFence = !scanFence;
        return;
      }
      if (scanFence) return;
      for (const m of line.matchAll(ENDPOINT_RE)) {
        const path = normalizePath(m[3] as string);
        if (path.startsWith('/')) found.push({ method: m[1] as string, path, line: p.startLine + i });
      }
    });
    for (const f of found) {
      const ev = quoteOf(p, new RegExp(`${f.method}\\s+\`?[^\\n]*${f.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      const ep = ensureEndpoint(f.method, f.path, ev, p.headingPath[p.headingPath.length - 1]);
      current = { endpoint: ep, sectionKey };
    }
    if (current && current.sectionKey !== sectionKey && found.length === 0) current = null;

    // Fenced code: curl examples, header lines, JSON bodies.
    lines.forEach((line, i) => {
      const fence = /^\s*(```+|~~~+)\s*([A-Za-z0-9_+-]*)/.exec(line);
      if (fence) {
        if (!inFence) {
          inFence = true;
          fenceLang = (fence[2] as string) || 'text';
          fenceStart = p.startLine + i;
          fenceLines = [];
        } else {
          inFence = false;
          const body = fenceLines.join('\n');
          if (body.trim().length > 0) {
            addFact({
              kind: 'code_example',
              key: fenceLang,
              text: body.slice(0, 600),
              evidence: [{ passageId: p.id, page: p.page, startLine: fenceStart, endLine: p.startLine + i, quote: (fenceLines[0] ?? '').slice(0, 200) }],
            });
            extractFromCode(p, fenceStart + 1, body, ensureEndpoint, addParam, addFact);
          }
        }
        return;
      }
      if (inFence) fenceLines.push(line);
    });

    // Tables and list items describing parameters.
    for (const row of parseTables(p)) {
      const nameIdx = row.header.findIndex((h) => /^(parameter|param|name|field|header|attribute|key)s?$/.test(h));
      if (nameIdx < 0) continue;
      const rawName = (row.cells[nameIdx] ?? '').replace(/[`*]/g, '').trim();
      if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(rawName)) continue;
      const reqIdx = row.header.findIndex((h) => /required|req\b|mandatory/.test(h));
      const descIdx = row.header.findIndex((h) => /desc|note|details/.test(h));
      const typeIdx = row.header.findIndex((h) => /^type$/.test(h));
      const reqText = reqIdx >= 0 ? (row.cells[reqIdx] ?? '') : '';
      const desc = descIdx >= 0 ? (row.cells[descIdx] ?? '') : '';
      const required = reqText ? classifyRequired(reqText + ' ' + (/recommended|usually|may /i.test(desc) ? desc : '')) : classifyRequired(desc);
      const ep = current?.endpoint ?? null;
      const loc = paramLocation(p.headingPath, rawName, ep?.path ?? null, ep?.method ?? null);
      const evidence = [quoteOf(p, row.cells[nameIdx] as string)];
      if (loc === 'header') {
        addFact({ kind: 'header', key: rawName, text: `${rawName}: ${desc || reqText}`.slice(0, 300), evidence });
        if (isAuthHeader(rawName)) addFact({ kind: 'auth', key: rawName, text: `${rawName} ${desc}`.slice(0, 300), evidence });
      }
      if (ep) {
        addParam(ep, { name: rawName, in: loc, required, type: typeIdx >= 0 ? row.cells[typeIdx] : undefined, description: desc.slice(0, 300), evidence });
      }
    }
    lines.forEach((line, i) => {
      const li = /^\s*[-*]\s+`([A-Za-z_][A-Za-z0-9_.-]*)`\s*(?:\(([^)]*)\))?\s*[:\u2014-]?\s*(.*)$/.exec(line);
      if (!li || !current) return;
      const [, name, meta, rest] = li as unknown as [string, string, string | undefined, string];
      const loc = paramLocation(p.headingPath, name, current.endpoint.path, current.endpoint.method);
      const required = classifyRequired(`${meta ?? ''} ${rest}`);
      const evidence: EvidenceRef[] = [{ passageId: p.id, page: p.page, startLine: p.startLine + i, endLine: p.startLine + i, quote: line.trim().slice(0, 300) }];
      addParam(current.endpoint, { name, in: loc, required, description: rest.slice(0, 300), type: meta?.split(',')[0]?.trim(), evidence });
    });

    // Prose facts.
    lines.forEach((line, i) => {
      const ev = (): EvidenceRef => ({ passageId: p.id, page: p.page, startLine: p.startLine + i, endLine: p.startLine + i, quote: line.trim().slice(0, 300) });
      if (/\b(bearer|api[- ]?key|authenticat|authoriz)/i.test(line)) {
        const hdr = /\b(Authorization|Api-Key|X-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*-(?:Key|Token))\b/i.exec(line)?.[1];
        addFact({ kind: 'auth', key: hdr ?? (/bearer/i.test(line) ? 'Bearer' : 'prose'), text: line.trim().slice(0, 300), evidence: [ev()] });
        if (current) current.endpoint.authMentioned = true;
      }
      if (/paginat|cursor|next_cursor|has_more|\boffset\b|[?&]page=|\bpage\b\s*(number|param)|starting_after/i.test(line)) {
        for (const [tok, re] of PAGINATION_TOKENS) if (re.test(line)) addFact({ kind: 'pagination', key: tok, text: line.trim().slice(0, 300), evidence: [ev()] });
      }
      if (/rate.?limit|too many requests|retry-after|\b429\b/i.test(line)) {
        addFact({ kind: 'rate_limit', key: /retry-after/i.test(line) ? 'retry-after' : '429', text: line.trim().slice(0, 300), evidence: [ev()] });
      }
      const codes = /\b(400|401|403|404|405|409|415|422|429|500|502|503)\b/.exec(line);
      if (codes && /error|status|code|invalid|unauthor|forbidden|not found|rejected|\|/i.test(line)) {
        addFact({ kind: 'error_code', key: codes[1] as string, text: line.trim().slice(0, 300), evidence: [ev()] });
        if (current) current.endpoint.responseCodes.includes(codes[1] as string) || current.endpoint.responseCodes.push(codes[1] as string);
      }
    });
  }

  return { endpoints: [...endpoints.values()], facts };
}

function extractFromCode(
  p: Passage,
  firstLine: number,
  body: string,
  ensureEndpoint: (m: string, path: string, ev: EvidenceRef, s?: string) => ExtractedEndpoint,
  addParam: (e: ExtractedEndpoint, param: ExtractedParam) => void,
  addFact: (f: ExtractedFact) => void,
): void {
  const lines = body.split('\n');
  const ev = (i: number): EvidenceRef => ({ passageId: p.id, page: p.page, startLine: firstLine + i, endLine: firstLine + i, quote: (lines[i] ?? '').trim().slice(0, 300) });

  // Header lines in curl (-H "Name: value") or raw HTTP (Name: value).
  lines.forEach((line, i) => {
    const h = /(?:-H|--header)\s+["']([A-Za-z][A-Za-z0-9-]*):\s*([^"']*)["']/.exec(line) ?? /^\s*([A-Z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+):\s*(.*)$/.exec(line);
    if (h) {
      const name = h[1] as string;
      addFact({ kind: 'header', key: name, text: `${name}: ${h[2] ?? ''}`.slice(0, 300), evidence: [ev(i)] });
      if (isAuthHeader(name)) addFact({ kind: 'auth', key: name, text: `${name}: ${(h[2] ?? '').replace(/\s+\S{12,}$/, ' …')}`.slice(0, 300), evidence: [ev(i)] });
    }
  });

  // curl examples: gather continued lines (backslash).
  const joined: { text: string; line: number }[] = [];
  let acc = '';
  let accStart = 0;
  lines.forEach((l, i) => {
    if (!acc) accStart = i;
    acc += (acc ? ' ' : '') + l.replace(/\\\s*$/, '');
    if (!/\\\s*$/.test(l)) {
      joined.push({ text: acc, line: accStart });
      acc = '';
    }
  });
  for (const { text, line } of joined) {
    if (!/\bcurl\b/.test(text)) {
      // Raw HTTP request line: `POST /v1/payments HTTP/1.1`
      const raw = /^\s*(GET|POST|PUT|PATCH|DELETE)\s+(\/\S*)\s+HTTP\/\d/.exec(text);
      if (raw) ensureEndpoint(raw[1] as string, normalizePath(raw[2] as string), ev(line));
      continue;
    }
    const urlMatch = /(https?:\/\/[^\s"'\\]+)/.exec(text);
    if (!urlMatch) continue;
    const explicit = /(?:-X|--request)\s+([A-Z]+)/.exec(text)?.[1];
    const hasData = /\s(?:-d|--data|--data-raw|--json)\s/.test(text);
    const method = explicit ?? (hasData ? 'POST' : 'GET');
    if (!(METHODS as readonly string[]).includes(method)) continue;
    const url = urlMatch[1] as string;
    const path = normalizePath(url);
    const e = ensureEndpoint(method, path, ev(line));
    try {
      const u = new URL(url);
      for (const [k] of u.searchParams) addParam(e, { name: k, in: 'query', required: 'unspecified', evidence: [ev(line)] });
    } catch {
      /* ignore malformed example URL */
    }
    if (/-H\s+["']\s*Authorization|-H\s+["']\s*X-API-Key|-u\s/i.test(text)) e.authMentioned = true;
    const data = /(?:-d|--data|--data-raw|--json)\s+(?:'([^']*)'|"((?:[^"\\]|\\.)*)")/.exec(text);
    const rawJson = data?.[1] ?? data?.[2]?.replace(/\\"/g, '"');
    if (rawJson) {
      try {
        const obj = JSON.parse(rawJson) as Record<string, unknown>;
        for (const k of Object.keys(obj)) addParam(e, { name: k, in: 'body', required: 'unspecified', type: typeof obj[k], evidence: [ev(line)] });
      } catch {
        /* non-JSON example body */
      }
    }
  }
}
