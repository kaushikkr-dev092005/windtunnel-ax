/**
 * Context budget policies (F07). Deterministic: the same passages, policy and task text always select the same
 * content. Retrieval reads only the task prompt and the documentation; it never sees expected answers.
 *
 * Token counts are ESTIMATES: characters / 3.6 (the estimator used everywhere in WindTunnel), not a model tokenizer.
 */
import type { Passage } from '../../shared/types.ts';
import { estimateTokens, renderSnapshot } from '../ingest/parse.ts';

export type ContextPolicy = { kind: 'full' } | { kind: 'prefix' | 'ranked' | 'heading'; budget: number };
export const CONTEXT_PRESETS = [512, 1024, 2048, 4096];
export const TOKEN_METHOD = 'estimate: ceil(characters / 3.6)';

export interface ContextEntry {
  id: string;
  heading: string;
  tokens: number;
  status: 'selected' | 'omitted' | 'truncated';
  score?: number;
  reason?: string;
}

export interface ContextSelection {
  policy: ContextPolicy;
  method: string;
  budget: number | null;
  documentTokens: number;
  usedTokens: number;
  /** System, task and tool overhead, reserved separately from the documentation budget. */
  overheadTokens: number;
  selected: Passage[];
  manifest: ContextEntry[];
  note?: string;
}

const tok = (p: Passage): number => estimateTokens(renderSnapshot([p]));
const words = (s: string): string[] => (s.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []).filter((w) => !STOP.has(w));
const STOP = new Set(['the', 'and', 'for', 'you', 'your', 'with', 'that', 'this', 'are', 'from', 'use', 'using', 'must', 'come', 'everything', 'need', 'task', 'report', 'documentation', 'provided', 'api', 'key', 'sandbox', 'host', 'integrating']);

/** Ranked passage retrieval: term overlap with the task prompt (heading terms count double), normalised by length. */
function score(p: Passage, query: Set<string>): number {
  const body = words(p.content);
  const head = words(p.headingPath.join(' '));
  let s = 0;
  for (const w of body) if (query.has(w)) s += 1;
  for (const w of head) if (query.has(w)) s += 2;
  return Math.round((s / Math.sqrt(body.length + 4)) * 1000) / 1000;
}

/** Keeps leading paragraphs of a prose passage that fit; never cuts inside a code block. */
function truncate(p: Passage, room: number): Passage | null {
  if (/```|~~~/.test(p.content)) return null;
  const paras = p.content.split(/\n\n+/);
  const kept: string[] = [];
  for (const para of paras) {
    const next = { ...p, content: [...kept, para].join('\n\n') };
    if (tok(next) > room) break;
    kept.push(para);
  }
  return kept.length && kept.length < paras.length ? { ...p, content: kept.join('\n\n') } : null;
}

export function selectContext(passages: Passage[], policy: ContextPolicy, taskPrompt: string, overheadTokens: number, providerLimit = 1_000_000): ContextSelection {
  const documentTokens = passages.reduce((n, p) => n + tok(p), 0);
  const head = (p: Passage) => p.headingPath.join(' › ') || p.page;
  if (policy.kind === 'full') {
    const over = documentTokens + overheadTokens > providerLimit;
    return { policy, method: TOKEN_METHOD, budget: null, documentTokens, usedTokens: documentTokens, overheadTokens, selected: over ? [] : passages, manifest: passages.map((p) => ({ id: p.id, heading: head(p), tokens: tok(p), status: over ? 'omitted' : 'selected', reason: over ? 'the full document exceeds the provider limit' : undefined })), note: over ? 'Full document exceeds the provider input limit.' : undefined };
  }
  const budget = Math.max(0, Math.floor(policy.budget));
  if (budget + overheadTokens > providerLimit) throw new Error(`budget ${budget} + overhead ${overheadTokens} exceeds the provider limit ${providerLimit}`);
  const manifest = new Map<string, ContextEntry>(passages.map((p) => [p.id, { id: p.id, heading: head(p), tokens: tok(p), status: 'omitted' as const }]));
  const chosen = new Map<string, Passage>();
  let used = 0;
  const take = (p: Passage, reason?: string) => {
    chosen.set(p.id, p);
    used += tok(p);
    const e = manifest.get(p.id) as ContextEntry;
    e.status = p.content === passages.find((x) => x.id === p.id)?.content ? 'selected' : 'truncated';
    e.tokens = tok(p);
    if (reason) e.reason = reason;
  };
  const query = new Set(words(taskPrompt));
  const scored = passages.map((p, i) => ({ p, i, s: score(p, query) }));
  for (const x of scored) (manifest.get(x.p.id) as ContextEntry).score = x.s;

  if (budget === 0) {
    for (const e of manifest.values()) e.reason = 'no documentation space in the budget';
  } else if (policy.kind === 'prefix') {
    let stopped = false;
    for (const p of passages) {
      const e = manifest.get(p.id) as ContextEntry;
      if (stopped) {
        e.reason = 'after the prefix cut-off';
        continue;
      }
      if (used + tok(p) <= budget) take(p);
      else {
        const t = truncate(p, budget - used);
        if (t) take(t, 'truncated at a paragraph boundary');
        else e.reason = tok(p) > budget ? 'larger than the whole budget (code blocks are never split)' : 'does not fit in the remaining budget';
        stopped = true;
      }
    }
  } else {
    // Ranked: best-scoring passages first. Heading-aware: passages under a matching heading, with their ancestors, first.
    const order = [...scored].sort((a, b) => b.s - a.s || a.i - b.i);
    if (policy.kind === 'heading') {
      const hits = new Set(passages.filter((p) => words(p.headingPath.join(' ')).some((w) => query.has(w))).map((p) => p.id));
      const withAncestors = new Set(hits);
      for (const p of passages) if (hits.has(p.id)) for (const q of passages) if (q.headingPath.length < p.headingPath.length && q.headingPath.every((h, k) => p.headingPath[k] === h)) withAncestors.add(q.id);
      order.sort((a, b) => Number(withAncestors.has(b.p.id)) - Number(withAncestors.has(a.p.id)) || b.s - a.s || a.i - b.i);
    }
    for (const x of order) {
      const e = manifest.get(x.p.id) as ContextEntry;
      if (x.s <= 0 && policy.kind === 'ranked') {
        e.reason = 'no overlap with the task';
        continue;
      }
      if (used + tok(x.p) <= budget) take(x.p);
      else e.reason = tok(x.p) > budget ? 'larger than the whole budget (code blocks are never split)' : 'lower ranked; budget exhausted';
    }
  }
  const selected = passages.filter((p) => chosen.has(p.id)).map((p) => chosen.get(p.id) as Passage);
  const note = documentTokens <= budget ? `The document (${documentTokens} tokens) fits in the ${budget}-token budget: nothing was omitted.` : undefined;
  return { policy, method: TOKEN_METHOD, budget, documentTokens, usedTokens: used, overheadTokens, selected, manifest: passages.map((p) => manifest.get(p.id) as ContextEntry), note };
}
