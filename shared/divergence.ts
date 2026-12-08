/**
 * Trace alignment. Pure functions shared by the server (reports) and the browser ("Show me where they diverged").
 * Two agent runs are aligned action by action; the first action that differs is the divergence point.
 */
import type { TraceToolCall } from './types.ts';

export interface ActionParts {
  tool: string;
  method: string;
  path: string;
  query: string;
  headers: string;
  body: string;
}

const stable = (v: unknown): string => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stable(o[k])}`).join(',')}}`;
};

export function actionParts(c: Pick<TraceToolCall, 'tool' | 'method' | 'url' | 'request'>): ActionParts {
  if (c.tool !== 'http_request') return { tool: c.tool, method: '', path: '', query: stable(c.request), headers: '', body: '' };
  let path = c.url ?? '';
  let query = '';
  try {
    const u = new URL(c.url ?? '');
    path = u.pathname;
    query = [...u.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('&');
  } catch {
    /* keep raw url */
  }
  const req = c.request as { headers?: Record<string, string>; body?: unknown };
  const headers = Object.entries(req.headers ?? {})
    .map(([k, v]) => `${k.toLowerCase()}:${v}`)
    .filter((h) => !h.startsWith('content-length'))
    .sort()
    .join('|');
  return { tool: c.tool, method: c.method ?? '', path, query, headers, body: req.body === undefined ? '' : stable(req.body) };
}

export type DiffField = 'tool' | 'method' | 'path' | 'query' | 'headers' | 'body';

export interface Divergence {
  /** Index of the first differing action in both traces, or null when the sequences are identical. */
  index: number | null;
  /** Number of leading actions that were identical. */
  common: number;
  lengthA: number;
  lengthB: number;
  kind: 'identical' | 'different_action' | 'a_ended' | 'b_ended';
  fields: DiffField[];
}

export function diverge(a: TraceToolCall[], b: TraceToolCall[]): Divergence {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const pa = actionParts(a[i] as TraceToolCall);
    const pb = actionParts(b[i] as TraceToolCall);
    const fields = (Object.keys(pa) as DiffField[]).filter((k) => pa[k] !== pb[k]);
    if (fields.length > 0) return { index: i, common: i, lengthA: a.length, lengthB: b.length, kind: 'different_action', fields };
  }
  if (a.length === b.length) return { index: null, common: n, lengthA: a.length, lengthB: b.length, kind: 'identical', fields: [] };
  return { index: n, common: n, lengthA: a.length, lengthB: b.length, kind: a.length < b.length ? 'a_ended' : 'b_ended', fields: [] };
}

export const describeFields = (f: DiffField[]): string => {
  const names: Record<DiffField, string> = { tool: 'tool', method: 'HTTP method', path: 'URL path', query: 'query parameters', headers: 'headers', body: 'request body' };
  return f.map((x) => names[x]).join(', ');
};

/** Counts only real API requests (not `wait`), which is what "extra requests" means to a reader. */
export const apiRequests = (calls: TraceToolCall[]): number => calls.filter((c) => c.tool === 'http_request').length;

/** API requests that came back with an HTTP error status (400 or above). */
export const failedRequests = (calls: TraceToolCall[]): number => calls.filter((c) => c.tool === 'http_request' && (c.statusCode ?? 0) >= 400).length;
