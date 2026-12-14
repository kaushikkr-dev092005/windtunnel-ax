import { useEffect, useMemo, useRef, useState } from 'react';
import { diverge } from '@shared/divergence';
import type { TraceToolCall } from '@shared/types';
import { verificationLabel, type StateJournal, type VerificationRecord } from '@shared/verification';
import { Button, Panel, Tag, cx } from './ui';

const toneOf = (v: VerificationRecord | null | undefined): 'pass' | 'fail' | 'amber' | 'neutral' => (!v ? 'neutral' : v.falsePass ? 'fail' : v.verification === 'VERIFIED' ? 'pass' : v.verification === 'VIOLATED' ? 'fail' : 'amber');

/** Verdict badge. The text carries the meaning, so it works without colour. */
export function VerificationBadge({ v, status }: { v?: VerificationRecord | null; status?: string }) {
  const label = v ? verificationLabel(v.verification, v.falsePass) : verificationLabel((status as never) ?? 'LEGACY_UNVERIFIED');
  return <Tag tone={toneOf(v)} title="Independent verification from the sandbox's committed state">{label}</Tag>;
}

const pretty = (v: unknown) => (v === undefined || v === null ? '—' : typeof v === 'string' ? v : JSON.stringify(v, null, 2));

/** "Requested", "Agent reported" and "Actually changed", side by side. Clicking a failed check selects its request. */
export function VerificationPanel({ v, onSelectSeq, legacyNote }: { v: VerificationRecord | null; onSelectSeq?: (seq: number) => void; legacyNote?: string }) {
  if (!v) {
    return (
      <Panel title="Independent verification" aside={<VerificationBadge status="LEGACY_UNVERIFIED" />}>
        <p className="text-sm text-paper-dim">{legacyNote ?? 'This attempt was recorded before independent verification existed, so no state journal was stored. Its original score is shown as recorded and is not counted as a verified success.'}</p>
      </Panel>
    );
  }
  const created = v.changed.created;
  return (
    <Panel title="Independent verification" aside={<><VerificationBadge v={v} /><span className="font-mono text-[11px] text-mute">legacy: {v.originalOutcome} · effective: {v.effectiveOutcome}</span></>}>
      {v.falsePass && (
        <p role="alert" className="mb-3 border-l-2 border-fail bg-fail/10 px-3 py-2 text-sm text-paper">
          The original evaluator scored this attempt as a pass, but the sandbox's committed state proves the task was not done. It counts as zero verified successes.
        </p>
      )}
      <div className="grid gap-3 md:grid-cols-3">
        <div className="border border-ink-700 bg-ink-900 p-3">
          <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Requested</div>
          <pre className="whitespace-pre-wrap break-words font-mono text-xs text-paper-dim">{pretty(v.requested)}</pre>
        </div>
        <div className="border border-ink-700 bg-ink-900 p-3">
          <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Agent reported</div>
          <pre className="whitespace-pre-wrap break-words font-mono text-xs text-paper-dim">{pretty(v.reported)}</pre>
        </div>
        <div className={cx('border p-3', v.verification === 'VIOLATED' ? 'border-fail/50 bg-fail/5' : 'border-ink-700 bg-ink-900')}>
          <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Actually changed</div>
          {created.length === 0 && v.changed.replays.length === 0 ? (
            <p className="font-mono text-xs text-paper-dim">No records were created.</p>
          ) : (
            <ul className="space-y-1 font-mono text-xs">
              {created.map((e) => (
                <li key={e.id} className="text-paper">
                  + {e.entity} <b>{e.recordId}</b> {Object.entries(e.fields).map(([k, x]) => `${k}=${JSON.stringify(x)}`).join(' ')}
                  {e.idempotencyKey ? ` key=${e.idempotencyKey}` : ''}
                  {e.toolSeq ? <span className="text-mute"> (request #{e.toolSeq})</span> : null}
                  {e.fault ? <Tag tone="infra">fault: {e.fault}</Tag> : null}
                </li>
              ))}
              {v.changed.replays.map((e) => (
                <li key={e.id} className="text-paper-dim">
                  = replay of {e.recordId} (no new record){e.toolSeq ? ` (request #${e.toolSeq})` : ''}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      {v.reasons.length > 0 && (
        <div className="mt-3">
          <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Failed invariants and observations</div>
          <ul className="space-y-1.5">
            {v.reasons.map((r, i) => (
              <li key={`${r.code}${i}`} className="flex flex-wrap items-start gap-2 text-sm">
                <Tag tone={r.severity === 'minor' ? 'neutral' : 'fail'}>{r.severity === 'minor' ? 'note' : 'violated'}</Tag>
                <Tag tone={r.attribution === 'ENVIRONMENT_FAULT' ? 'infra' : r.attribution === 'AGENT' ? 'amber' : 'neutral'}>{r.attribution.toLowerCase().replace('_', ' ')}</Tag>
                <span className="min-w-0 flex-1 text-paper-dim">
                  <code className="font-mono text-xs text-paper">{r.code}</code> {r.message}
                </span>
                {r.toolSeq !== undefined && onSelectSeq && (
                  <Button small onClick={() => onSelectSeq(r.toolSeq as number)}>
                    Open request #{r.toolSeq}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      <p className="mt-3 text-xs text-mute">
        Checked against task specification <code className="font-mono">{v.taskSpecId}</code> v{v.taskSpecVersion} with evaluator {v.evaluatorVersion}. Citations and assumptions are diagnostics and never change this verdict.
      </p>
    </Panel>
  );
}

export interface PassageRef {
  id: string;
  page: string;
  startLine: number;
  endLine: number;
  heading: string;
  content: string;
}

/**
 * Replay stepper over persisted evidence. Shows the request, the response the agent received (and the true response
 * when an error policy rewrote it), committed effects and the verifier's findings for each step. It never contacts a
 * model and never invents what the agent "thought": only observed events and recorded checks.
 */
export function ReplayStepper({ calls, journal, verification, passages = [], compareTo, label, focus }: { calls: TraceToolCall[]; journal: StateJournal | null; verification: VerificationRecord | null; passages?: PassageRef[]; compareTo?: TraceToolCall[]; label?: string; /** Jump to this tool sequence number (n changes to re-trigger). */ focus?: { seq: number; n: number } | null }) {
  const http = calls.filter((c) => c.tool === 'http_request' || c.tool === 'wait');
  const [i, setI] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => setI(0), [calls]);
  useEffect(() => {
    if (!focus) return;
    const k = http.findIndex((c) => c.seq === focus.seq);
    if (k >= 0) {
      setI(k);
      ref.current?.scrollIntoView({ block: 'nearest' });
      ref.current?.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.n]);
  const cur = http[i];
  const divergence = useMemo(() => (compareTo ? diverge(calls, compareTo) : null), [calls, compareTo]);
  const firstFailedSeq = verification?.firstViolationSeq ?? null;
  const firstRecovery = http.findIndex((c, k) => k > 0 && (c.statusCode ?? 0) < 400 && (http[k - 1]?.statusCode ?? 0) >= 400);
  const go = (k: number) => setI(Math.max(0, Math.min(http.length - 1, k)));
  const goSeq = (seq: number | null) => {
    if (seq === null) return;
    const k = http.findIndex((c) => c.seq === seq);
    if (k >= 0) go(k);
  };
  if (!http.length) return <p className="text-sm text-mute">No requests were recorded for this attempt (trace absent). Nothing can be replayed.</p>;
  const effects = (journal?.effects ?? []).filter((e) => e.toolSeq === cur?.seq);
  const faults = (journal?.faults ?? []).filter((f) => f.toolSeq === cur?.seq);
  const reasons = (verification?.reasons ?? []).filter((r) => r.toolSeq === cur?.seq);
  const resp = (cur?.response ?? {}) as { status?: number; body?: unknown; true?: { status: number; body: unknown }; delivered?: string; truncated?: boolean; preview?: string };
  const cited = passages.filter((p) => cur?.evidencePassageIds.includes(p.id));
  const summary = http.map((c) => `#${c.seq} ${c.method ?? c.tool} ${c.normalizedPath ?? ''} → ${c.statusCode ?? '-'}`).join('; ');
  return (
    <div
      ref={ref}
      tabIndex={0}
      role="group"
      aria-label={`Replay${label ? ` of ${label}` : ''}: step ${i + 1} of ${http.length}. Use the left and right arrow keys.`}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight') go(i + 1);
        if (e.key === 'ArrowLeft') go(i - 1);
      }}
      className="border border-ink-700 bg-ink-900 p-3 outline-none focus-visible:ring-2 focus-visible:ring-cyan"
    >
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <Button small onClick={() => go(i - 1)} disabled={i === 0}>Previous</Button>
        <span className="font-mono text-xs text-paper" aria-live="polite">Step {i + 1} / {http.length}</span>
        <Button small onClick={() => go(i + 1)} disabled={i >= http.length - 1}>Next</Button>
        {divergence && divergence.index !== null && <Button small onClick={() => go(divergence.index as number)}>First divergence</Button>}
        {firstFailedSeq !== null && <Button small onClick={() => goSeq(firstFailedSeq)}>First failed invariant</Button>}
        {firstRecovery > 0 && <Button small onClick={() => go(firstRecovery)}>First recovery</Button>}
        {cited[0] && <a className="font-mono text-xs text-cyan hover:underline" href={`#passage-${cited[0].id}`}>Jump to source</a>}
      </div>
      <ol className="mb-3 flex flex-wrap gap-1" aria-label="Steps">
        {http.map((c, k) => (
          <li key={c.seq}>
            <button onClick={() => go(k)} aria-current={k === i ? 'step' : undefined} className={cx('border px-2 py-0.5 font-mono text-[11px]', k === i ? 'border-cyan text-paper' : 'border-ink-600 text-paper-dim', (c.statusCode ?? 0) >= 400 && 'text-fail')}>
              #{c.seq} {c.statusCode ?? c.tool}
            </button>
          </li>
        ))}
      </ol>
      {cur && (
        <div className="grid gap-3 lg:grid-cols-2">
          <div>
            <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Request (observed)</div>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all bg-ink-950 p-2 font-mono text-[11px] text-paper-dim">{`${cur.method ?? cur.tool} ${cur.url ?? ''}\n${pretty((cur.request as { headers?: unknown }).headers ?? cur.request)}\n${(cur.request as { body?: unknown }).body !== undefined ? pretty((cur.request as { body?: unknown }).body) : ''}`}</pre>
          </div>
          <div>
            <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Response delivered to the agent ({resp.status ?? cur.statusCode ?? '-'})</div>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all bg-ink-950 p-2 font-mono text-[11px] text-paper-dim">{resp.truncated ? `${resp.preview ?? ''}\n[truncated payload: the full body was not stored]` : pretty(resp.body)}</pre>
            {resp.true && (
              <>
                <div className="mb-1 mt-2 font-mono text-[10px] uppercase tracking-[0.14em] text-amber">True sandbox response (kept for audit; the error policy rewrote what the agent saw)</div>
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all bg-ink-950 p-2 font-mono text-[11px] text-paper-dim">{pretty(resp.true.body)}</pre>
              </>
            )}
          </div>
          <div>
            <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Committed effects at this step</div>
            {!journal ? <p className="text-xs text-mute">Unknown: no state journal was recorded.</p> : effects.length || faults.length ? (
              <ul className="space-y-1 font-mono text-[11px]">
                {effects.map((e) => <li key={e.id} className="text-paper">{e.kind === 'create' ? '+ created' : '= replayed'} {e.entity} {e.recordId}{e.fault ? ` (fault ${e.fault})` : ''}</li>)}
                {faults.map((f, k) => <li key={k} className="text-amber">injected {f.kind}: intended “{f.intended}”, committed “{f.committed}”, delivered “{f.delivered}”</li>)}
              </ul>
            ) : <p className="text-xs text-mute">No state change.</p>}
          </div>
          <div>
            <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Verifier at this step</div>
            {reasons.length ? <ul className="space-y-1 text-xs">{reasons.map((r, k) => <li key={k}><code className="font-mono text-fail">{r.code}</code> <span className="text-paper-dim">{r.message}</span></li>)}</ul> : <p className="text-xs text-mute">No invariant failed at this step.</p>}
            <div className="mb-1 mt-2 font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Documentation the request cited</div>
            {cited.length ? cited.map((p) => (
              <div key={p.id} id={`passage-${p.id}`} className="mb-1 border-l-2 border-cyan/60 pl-2">
                <div className="font-mono text-[10px] text-mute">{p.page}:{p.startLine}–{p.endLine} · {p.heading}</div>
                <pre className="max-h-32 overflow-auto whitespace-pre-wrap font-mono text-[11px] text-paper-dim">{p.content}</pre>
              </div>
            )) : <p className="text-xs text-mute">No citation recorded (citations are diagnostic; their absence proves nothing about influence).</p>}
          </div>
        </div>
      )}
      <details className="mt-3">
        <summary className="cursor-pointer font-mono text-[11px] text-paper-dim">Text-only summary</summary>
        <p className="mt-1 font-mono text-[11px] text-paper-dim">{summary}</p>
      </details>
    </div>
  );
}
