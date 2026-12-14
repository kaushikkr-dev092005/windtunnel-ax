import type { DocFormat, DocPage, ExtractedEndpoint, IngestSummary, IngestWarning, ParsedDocumentation, Passage } from '../../shared/types.ts';
import { extractFromPassages, splitMarkdown } from './markdown.ts';
import { looksLikeOpenApi, OpenApiParseError, parseOpenApi } from './openapi.ts';

export function detectFormat(name: string, content: string): DocFormat {
  const lower = name.toLowerCase();
  if (looksLikeOpenApi(name, content)) return 'openapi';
  if (/(^|\/)llms-full\.txt$/.test(lower)) return 'llms_full_txt';
  if (/(^|\/)llms\.txt$/.test(lower)) return 'llms_txt';
  if (/\.(md|markdown|mdx)$/.test(lower)) return 'markdown';
  if (/^\s*#\s+\S/.test(content) || /\n#{1,4}\s+\S/.test(content)) return 'markdown';
  return 'text';
}

export function overallFormat(pages: DocPage[]): 'markdown' | 'llms_txt' | 'llms_full_txt' | 'openapi' | 'text' | 'mixed' {
  const set = new Set(pages.map((p) => p.format));
  return set.size === 1 ? ([...set][0] as DocFormat) : 'mixed';
}

const AMBIGUITY_RE = /\b(recommended|usually|typically|may be required|sometimes|depending on|generally|in most cases|should normally)\b/i;

function mergeEndpoints(list: ExtractedEndpoint[]): ExtractedEndpoint[] {
  const map = new Map<string, ExtractedEndpoint>();
  for (const e of list) {
    const key = `${e.method} ${e.path}`;
    const ex = map.get(key);
    if (!ex) {
      map.set(key, { ...e, params: [...e.params], evidence: [...e.evidence], responseCodes: [...e.responseCodes] });
      continue;
    }
    ex.evidence.push(...e.evidence);
    ex.authMentioned ||= e.authMentioned;
    for (const c of e.responseCodes) if (!ex.responseCodes.includes(c)) ex.responseCodes.push(c);
    for (const p of e.params) {
      const same = ex.params.find((x) => x.name.toLowerCase() === p.name.toLowerCase() && x.in === p.in);
      if (same) {
        same.evidence.push(...p.evidence);
        if (same.required === 'unspecified') same.required = p.required;
      } else ex.params.push(p);
    }
  }
  return [...map.values()];
}

export function parseDocumentation(pages: DocPage[]): ParsedDocumentation {
  const warnings: IngestWarning[] = [];
  const passages: Passage[] = [];
  const endpoints: ExtractedEndpoint[] = [];
  const facts: ParsedDocumentation['facts'] = [];
  const usedIds = new Set<string>();

  for (const page of pages) {
    if (!page.content.trim()) {
      warnings.push({ code: 'empty_page', message: `${page.name} is empty`, page: page.name });
      continue;
    }
    let pagePassages: Passage[];
    if (page.format === 'openapi') {
      try {
        const r = parseOpenApi(page.name, page.content);
        pagePassages = r.passages;
        endpoints.push(...r.endpoints);
        facts.push(...r.facts);
        warnings.push(...r.warnings);
      } catch (err) {
        if (!(err instanceof OpenApiParseError)) throw err;
        warnings.push({ code: 'openapi_parse_failed', message: err.message, page: page.name });
        pagePassages = splitMarkdown(page.name, page.content);
      }
    } else {
      pagePassages = splitMarkdown(page.name, page.content);
      const ex = extractFromPassages(pagePassages);
      endpoints.push(...ex.endpoints);
      facts.push(...ex.facts);
    }
    for (const p of pagePassages) {
      if (usedIds.has(p.id)) continue; // identical content on two pages
      usedIds.add(p.id);
      passages.push({ ...p, ordinal: passages.length });
    }
  }

  const merged = mergeEndpoints(endpoints);
  const methods = [...new Set(merged.map((e) => e.method))].sort();
  const authFacts = facts.filter((f) => f.kind === 'auth');
  const errorKeys = new Set(facts.filter((f) => f.kind === 'error_code').map((f) => f.key));
  const hasPagination = facts.some((f) => f.kind === 'pagination');
  const hasRate = facts.some((f) => f.kind === 'rate_limit');

  const ambiguousSections = new Set<string>();
  for (const e of merged) for (const p of e.params) if (p.required === 'ambiguous') ambiguousSections.add(`${e.method} ${e.path} › ${p.name}`);
  for (const p of passages) if (AMBIGUITY_RE.test(p.content)) ambiguousSections.add(p.headingPath.join(' › ') || p.page);

  const missing: string[] = [];
  if (merged.length > 0) {
    if (authFacts.length === 0) missing.push('Authentication instructions');
    if (!hasPagination && merged.some((e) => e.method === 'GET' && !/\{[^}]+\}$/.test(e.path))) missing.push('Pagination instructions for list endpoints');
    if (errorKeys.size === 0) missing.push('Error code reference');
    if (!hasRate) missing.push('Rate limit behaviour');
  }
  if (merged.length === 0) warnings.push({ code: 'no_endpoints', message: 'No HTTP endpoints could be extracted. Expected lines such as "POST /v1/things" or an OpenAPI spec.' });
  for (const e of merged) {
    if (!e.authMentioned && authFacts.length === 0) {
      warnings.push({ code: 'endpoint_without_auth', message: `${e.method} ${e.path}: no authentication requirement is documented` });
      break;
    }
  }
  for (const m of missing) warnings.push({ code: 'missing_section', message: `Missing: ${m}` });

  const summary: IngestSummary = {
    pages: pages.length,
    passages: passages.length,
    endpoints: merged.length,
    methods,
    authInstructions: authFacts.length,
    codeExamples: facts.filter((f) => f.kind === 'code_example').length,
    errorCodes: errorKeys.size,
    hasPaginationDocs: hasPagination,
    hasRateLimitDocs: hasRate,
    warnings,
    ambiguousSections: [...ambiguousSections].slice(0, 50),
    missingSections: missing,
  };
  return { passages, endpoints: merged, facts, summary };
}

/** Text given to agents: every passage tagged with its stable ID so they can cite evidence. */
export function renderSnapshot(passages: Passage[]): string {
  return passages
    .map((p) => `[passage:${p.id}] (${p.page}:${p.startLine}-${p.endLine}${p.headingPath.length ? ` · ${p.headingPath.join(' › ')}` : ''})\n${p.content}`)
    .join('\n\n---\n\n');
}

export const estimateTokens = (s: string): number => Math.ceil(s.length / 3.6);

/**
 * Rebuilds a parsed document from a selection of existing passages, keeping their IDs. Used when an agent only sees
 * part of the manual: facts, endpoints and examples come from the selected passages and nothing else.
 */
export function documentFromPassages(passages: Passage[]): ParsedDocumentation {
  const ex = extractFromPassages(passages);
  const merged = mergeEndpoints(ex.endpoints);
  const full = parseDocumentation([]);
  return { passages: passages.map((p, i) => ({ ...p, ordinal: i })), endpoints: merged, facts: ex.facts, summary: { ...full.summary, passages: passages.length, endpoints: merged.length, methods: [...new Set(merged.map((e) => e.method))].sort() } };
}
