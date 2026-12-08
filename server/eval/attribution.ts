/**
 * Attribution: decides who or what the evidence says is responsible for a failure.
 * A finding is only labelled a documentation defect when a deterministic drift item
 * (documentation vs reference contract) matches it. Otherwise it is model behaviour or
 * flagged as evaluation uncertainty.
 */
import type { Attribution, DriftItem, EvidenceRef, FailureCategory, ParsedDocumentation } from '../../shared/types.ts';
import type { FindingSignal } from './evaluator.ts';

export interface AttributionContext {
  drift: DriftItem[];
  doc: ParsedDocumentation;
  /** Distinct models that produced a finding with the same signal in this run. */
  corroboratingModels: number;
  /** Distinct models that actually attempted this scenario (excludes unavailable/infra). */
  attemptedModels: number;
}

export interface Attributed {
  attribution: Attribution;
  rootCauseCategory: FailureCategory | null;
  confidence: number;
  evidence: EvidenceRef[];
  suggestedFix: string;
  driftId: string | null;
}

export function signalKey(s: FindingSignal): string {
  return `${s.area}|${s.subject.toLowerCase()}`;
}

export function matchDrift(signal: FindingSignal, drift: DriftItem[]): DriftItem | null {
  const subj = signal.subject.toLowerCase();
  const by = (area: DriftItem['area']) => drift.filter((d) => d.area === area);
  switch (signal.area) {
    case 'auth':
      return by('auth')[0] ?? null;
    case 'endpoint':
      return by('endpoint').find((d) => d.subject.toLowerCase() === subj) ?? null;
    case 'param':
    case 'pagination': {
      const exact = drift.find((d) => (d.area === 'param' || d.area === 'pagination') && d.subject.toLowerCase() === subj);
      if (exact) return exact;
      if (signal.area === 'pagination') return by('pagination')[0] ?? null;
      return null;
    }
    case 'header':
      return by('header').find((d) => d.subject.toLowerCase() === subj) ?? null;
    case 'content_type':
      return by('content_type')[0] ?? null;
    case 'error_handling':
      return by('error_handling').find((d) => d.subject.toLowerCase() === subj) ?? by('error_handling')[0] ?? null;
    default:
      return null;
  }
}

function passagesMentioning(doc: ParsedDocumentation, needles: string[], limit = 2): EvidenceRef[] {
  const out: EvidenceRef[] = [];
  for (const p of doc.passages) {
    const hit = needles.find((n) => n && p.content.toLowerCase().includes(n.toLowerCase()));
    if (!hit) continue;
    const lines = p.content.split('\n');
    const idx = Math.max(0, lines.findIndex((l) => l.toLowerCase().includes(hit.toLowerCase())));
    out.push({ passageId: p.id, page: p.page, startLine: p.startLine + idx, endLine: p.startLine + idx, quote: (lines[idx] ?? '').trim().slice(0, 300) });
    if (out.length >= limit) break;
  }
  return out;
}

const GENERIC_FIX: Partial<Record<FailureCategory, string>> = {
  RESPONSE_INTERPRETATION_FAILURE: 'The documentation matches the API; consider adding a worked example showing how to read the response fields used in this task.',
  TASK_INCOMPLETE: 'Consider adding an end-to-end walkthrough for this task so agents know which calls to make and when they are done.',
  UNSUPPORTED_ASSUMPTION: 'Document the facts the agent had to assume so they are available as citable evidence.',
};

export function attribute(category: FailureCategory, signal: FindingSignal, ctx: AttributionContext): Attributed {
  const drift = matchDrift(signal, ctx.drift);
  const extra = Math.min(0.1, 0.04 * Math.max(0, ctx.corroboratingModels - 1));
  if (drift) {
    const used = (signal.used ?? '').toLowerCase();
    const documented = (drift.documented ?? '').toLowerCase();
    const followedDocs = documented.length > 0 && (used.includes(documented) || documented.split(/[\s,]+/).some((tok) => tok.length > 2 && used.includes(tok)));
    const base = drift.kind === 'STALE' ? (followedDocs ? 0.93 : 0.8) : drift.kind === 'MISSING' ? 0.78 : 0.7;
    return {
      attribution: 'DOC_DEFECT',
      rootCauseCategory: drift.kind === 'STALE' ? 'STALE_DOCUMENTATION' : 'DOCUMENTATION_AMBIGUITY',
      confidence: Math.min(0.98, Number((base + extra).toFixed(3))),
      evidence: drift.evidence.length ? drift.evidence : passagesMentioning(ctx.doc, [signal.subject.split('#')[0]?.split(' ').pop() ?? '']),
      suggestedFix: drift.suggestion,
      driftId: drift.id,
    };
  }
  if (signal.area === 'grounding' || category === 'UNSUPPORTED_ASSUMPTION') {
    return { attribution: 'EVALUATION_UNCERTAINTY', rootCauseCategory: null, confidence: 0.5, evidence: [], suggestedFix: GENERIC_FIX.UNSUPPORTED_ASSUMPTION as string, driftId: null };
  }
  const widespread = ctx.attemptedModels >= 3 && ctx.corroboratingModels / ctx.attemptedModels >= 0.5;
  const needles = [signal.subject.split('#').pop() ?? '', signal.subject.split(' ').pop() ?? ''];
  const evidence = passagesMentioning(ctx.doc, needles);
  if (widespread) {
    return {
      attribution: 'EVALUATION_UNCERTAINTY',
      rootCauseCategory: null,
      confidence: 0.5,
      evidence,
      suggestedFix: 'No deterministic mismatch between the documentation and the API contract was found, but most models fail here. Review the cited passage for clarity.',
      driftId: null,
    };
  }
  return {
    attribution: 'MODEL_BEHAVIOR',
    rootCauseCategory: null,
    confidence: 0.7,
    evidence,
    suggestedFix: GENERIC_FIX[category] ?? 'The documentation agrees with the API contract here. This looks model-specific; no documentation change is recommended unless more models show the same failure.',
    driftId: null,
  };
}
