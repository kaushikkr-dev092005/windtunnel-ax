import { useMemo, useState } from 'react';
import { apiRequests, describeFields, diverge } from '@shared/divergence';
import type { ExperimentCell, ExperimentTrace } from '@shared/experiment';
import type { TraceToolCall } from '@shared/types';
import { Code, OutcomeTag, Tag, cx } from './ui';
import { MODEL_LABELS, ms } from '../lib/format';

const statusTone = (s: number | undefined): string => (!s ? 'text-mute' : s < 300 ? 'text-pass' : s < 500 ? 'text-fail' : 'text-amber');

function pathOf(c: TraceToolCall): string {
  if (c.tool !== 'http_request') return `${c.tool}(${(c.request as { seconds?: number }).seconds ?? ''}s)`;
  try {
    const u = new URL(c.url ?? '');
    return `${u.pathname}${u.search}`;
  } catch {
    return c.url ?? '';
  }
}

function StepDetail({ c }: { c: TraceToolCall }) {
  if (c.tool !== 'http_request') return <p className="font-mono text-xs text-mute">Virtual-time wait (sandbox clock only).</p>;
  const req = c.request as { headers?: Record<string, string>; body?: unknown };
  return (
    <div className="grid gap-2">
      <div>
        <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Request</div>
        <Code>{`${c.method} ${c.url}\n${Object.entries(req.headers ?? {}).map(([k, v]) => `${k}: ${v}`).join('\n') || '(no headers sent)'}${req.body !== undefined ? `\n\n${JSON.stringify(req.body, null, 2)}` : ''}`}</Code>
      </div>
      <div>
        <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Response · HTTP {c.statusCode}</div>
        <Code>{JSON.stringify((c.response as { body?: unknown }).body ?? c.response, null, 2)}</Code>
      </div>
      {c.violations.length > 0 && (
        <ul>
          {c.violations.map((v, k) => (
            <li key={k} className="font-mono text-xs text-fail">
              ✕ {v.code}
              {v.field ? ` (${v.field})` : ''}: {v.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Step({ c, n, tone, open: initial = false, label }: { c: TraceToolCall; n: number; tone: 'same' | 'first' | 'after'; open?: boolean; label?: string }) {
  const [open, setOpen] = useState(initial);
  return (
    <div className={cx('min-w-0 overflow-hidden border bg-ink-900', tone === 'first' ? 'border-amber' : 'border-ink-700')}>
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex w-full items-center gap-2 px-3 py-2 text-left">
        <span className="font-mono text-[10px] text-mute">#{n}</span>
        <span className="font-mono text-xs font-semibold text-paper">{c.method ?? c.tool}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-paper-dim" title={pathOf(c)}>{pathOf(c)}</span>
        <span className={cx('font-mono text-xs font-semibold', statusTone(c.statusCode))}>{c.tool === 'http_request' ? c.statusCode : '·'}</span>
        {label && <Tag tone="amber">{label}</Tag>}
      </button>
      {open && (
        <div className="border-t border-ink-700 p-3">
          <StepDetail c={c} />
        </div>
      )}
    </div>
  );
}

function Outcome({ t, title, docsLabel }: { t: ExperimentTrace | undefined; title: string; docsLabel: string }) {
  if (!t) return <div className="border border-ink-700 p-3 text-sm text-mute">No attempt recorded for this side.</div>;
  const done = t.outcome === 'PASS';
  const failed = t.assertions.filter((a) => !a.passed && a.level === 'task');
  return (
    <div className={cx('border p-3', done ? 'border-pass/40 bg-pass/5' : t.outcome === 'INFRA_FAILURE' || t.outcome === 'NOT_RUN' ? 'border-infra/40 bg-infra/5' : 'border-fail/40 bg-fail/5')}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-mute">{title} · {docsLabel}</span>
        <OutcomeTag outcome={t.outcome} />
      </div>
      <p className="mt-1 text-sm font-medium text-paper">{done ? 'The agent completed the task.' : t.outcome === 'INFRA_FAILURE' ? 'Infrastructure failure: this attempt says nothing about the documentation.' : t.outcome === 'NOT_RUN' ? 'Not run.' : 'The agent did not complete the task.'}</p>
      <p className="font-mono text-xs text-paper-dim">
        {apiRequests(t.calls)} API request{apiRequests(t.calls) === 1 ? '' : 's'} · {ms(t.latencyMs)}
        {t.inputTokens + t.outputTokens > 0 ? ` · ${t.inputTokens + t.outputTokens} tokens` : ''}
      </p>
      {t.error && t.outcome !== 'PASS' && <p className="mt-1 text-xs text-infra">{t.error.kind}: {t.error.message}</p>}
      {failed.map((a) => (
        <p key={a.id} className="mt-1 font-mono text-xs text-fail">✕ {a.description} · expected {a.expected} · actual {a.actual}</p>
      ))}
      {t.finalAnswer !== null && t.finalAnswer !== undefined && <p className="mt-1 break-words font-mono text-[11px] text-paper-dim">answer: {JSON.stringify(t.finalAnswer)}</p>}
      {t.assumptions.length > 0 && <p className="mt-1 text-xs text-amber">Declared assumptions: {t.assumptions.join(' · ')}</p>}
      {t.findings.slice(0, 2).map((f, i) => (
        <p key={i} className="mt-1 text-xs text-paper-dim">
          <span className="font-mono text-paper">{f.category}</span> ({f.attribution.replace(/_/g, ' ').toLowerCase()}
          {f.recovered ? ', agent recovered' : ''}): {f.suggestedFix}
        </p>
      ))}
    </div>
  );
}

export function DivergencePanel({ cells, modelKey, scenario, scenarioTitle, baseLabel, headLabel }: { cells: ExperimentCell[]; modelKey: string; scenario: string; scenarioTitle: string; baseLabel: string; headLabel: string }) {
  const base = cells.find((c) => c.variant === 'base' && c.modelKey === modelKey && c.scenario === scenario);
  const head = cells.find((c) => c.variant === 'head' && c.modelKey === modelKey && c.scenario === scenario);
  const attempts = useMemo(() => {
    const done = (c?: ExperimentCell) => new Set((c?.traces ?? []).filter((t) => t.status === 'DONE' && t.outcome !== 'INFRA_FAILURE' && t.outcome !== 'NOT_RUN').map((t) => t.attempt));
    const b = done(base);
    return [...done(head)].filter((a) => b.has(a)).sort((x, y) => x - y);
  }, [base, head]);
  const [chosen, setAttempt] = useState<number | null>(null);
  const differing = attempts.find(n => {
    const a = base?.traces.find(t => t.attempt === n);
    const b = head?.traces.find(t => t.attempt === n);
    return a && b && diverge(a.calls, b.calls).kind !== 'identical';
  });
  const attempt = chosen !== null && attempts.includes(chosen) ? chosen : differing ?? attempts[0];
  const a = base?.traces.find((t) => t.attempt === attempt);
  const b = head?.traces.find((t) => t.attempt === attempt);
  const d = useMemo(() => (a && b ? diverge(a.calls, b.calls) : null), [a, b]);
  const name = MODEL_LABELS[modelKey]?.name ?? modelKey;

  if (attempts.length === 0 || !a || !b || !d) {
    return <div className="border border-ink-700 p-4 text-sm text-mute">No finished attempt exists on both sides for {name}, so there is nothing to align yet.</div>;
  }
  const idx = d.index;
  const shared = a.calls.slice(0, d.common);
  const max = Math.max(a.calls.length, b.calls.length);
  const extra = apiRequests(a.calls) - apiRequests(b.calls);

  return (
    <section aria-label="Where the agents diverged" className="border border-amber/40 bg-ink-850 p-4">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <h3 className="text-base font-semibold">{name} · {scenarioTitle}</h3>
        {attempts.length > 1 && (
          <div className="flex items-center gap-1" role="group" aria-label="Attempt">
            <span className="font-mono text-[10px] uppercase tracking-wider text-mute">attempt</span>
            {attempts.map((n) => (
              <button key={n} type="button" onClick={() => setAttempt(n)} aria-pressed={n === attempt} className={cx('border px-2 py-0.5 font-mono text-xs', n === attempt ? 'border-cyan text-cyan' : 'border-ink-600 text-paper-dim hover:text-paper')}>
                {n}
              </button>
            ))}
          </div>
        )}
      </div>

      <p className={cx('mb-3 border-l-2 pl-3 text-sm', d.kind === 'identical' ? 'border-ink-500 text-paper-dim' : 'border-amber text-paper')} role="status">
        {d.kind === 'identical'
          ? `No divergence: both versions produced the same ${d.lengthA} action${d.lengthA === 1 ? '' : 's'}, step for step.${a.outcome !== b.outcome ? ' The outcomes still differ, so the cause is in how the API answered.' : ''}`
          : d.kind === 'different_action'
            ? d.common === 0
              ? `The very first action already differs (${describeFields(d.fields)}).`
              : `The first ${d.common} action${d.common === 1 ? ' was' : 's were'} identical. Action #${(idx ?? 0) + 1} is the first difference: ${describeFields(d.fields)}.`
            : `The first ${d.common} action${d.common === 1 ? ' was' : 's were'} identical. Then the ${d.kind === 'a_ended' ? 'original' : 'replacement'} run stopped while the other continued.`}
        {extra !== 0 && a.outcome === 'PASS' && b.outcome === 'PASS' ? ` Both completed, but the original needed ${Math.abs(extra)} ${extra > 0 ? 'more' : 'fewer'} API request${Math.abs(extra) === 1 ? '' : 's'}.` : ''}
      </p>

      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-1.5">
          <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-mute">{baseLabel}</div>
          <Outcome t={a} title="Original" docsLabel={baseLabel} />
        </div>
        <div className="space-y-1.5">
          <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-mute">{headLabel}</div>
          <Outcome t={b} title="Replacement" docsLabel={headLabel} />
        </div>
      </div>

      {shared.length > 0 && (
        <details className="mt-4 border border-ink-700">
          <summary className="cursor-pointer px-3 py-2 font-mono text-xs text-paper-dim">{shared.length} identical leading action{shared.length === 1 ? '' : 's'} (same request in both)</summary>
          <ul className="space-y-1 p-2">
            {shared.map((c, i) => (
              <li key={i} className="flex items-center gap-2 font-mono text-xs text-paper-dim">
                <span className="text-mute">#{i + 1}</span> {c.method} {pathOf(c)}
                <span className={statusTone(c.statusCode)}>{c.statusCode}</span> <span className="text-mute">/</span> <span className={statusTone(b.calls[i]?.statusCode)}>{b.calls[i]?.statusCode}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {d.kind !== 'identical' && (
        <div className="mt-4 grid gap-1.5">
          {Array.from({ length: max - d.common }, (_, k) => {
            const i = d.common + k;
            const ca = a.calls[i];
            const cb = b.calls[i];
            const first = k === 0;
            return (
              <div key={i} className="grid gap-1.5 md:grid-cols-2 [&>*]:min-w-0">
                {ca ? <Step c={ca} n={i + 1} tone={first ? 'first' : 'after'} open={first} label={first ? 'first differing request' : undefined} /> : <div className="border border-dashed border-ink-600 p-3 font-mono text-xs text-mute">Original run ended here.</div>}
                {cb ? <Step c={cb} n={i + 1} tone={first ? 'first' : 'after'} open={first} label={first ? 'first differing request' : undefined} /> : <div className="border border-dashed border-ink-600 p-3 font-mono text-xs text-mute">Replacement run ended here.</div>}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
