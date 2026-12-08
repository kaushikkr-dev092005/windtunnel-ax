import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Code, ModeBadge, OutcomeTag, SEVERITY_TONE, Tag, cx } from './ui';
import { MODEL_LABELS, ms, num, titleCase } from '../lib/format';
import type { FindingDTO, TraceResponse } from '../lib/types';

const statusTone = (s: number | undefined): string => (!s ? 'text-mute' : s < 300 ? 'text-pass' : s < 500 ? 'text-fail' : 'text-amber');

const ATTRIBUTION: Record<string, { label: string; tone: 'amber' | 'neutral' | 'infra' | 'cyan' }> = {
  DOC_DEFECT: { label: 'Documentation defect', tone: 'amber' },
  MODEL_BEHAVIOR: { label: 'Model-specific behaviour', tone: 'neutral' },
  SANDBOX_DEFECT: { label: 'Sandbox/API defect', tone: 'infra' },
  INFRASTRUCTURE: { label: 'Infrastructure failure', tone: 'infra' },
  EVALUATION_UNCERTAINTY: { label: 'Evaluation uncertainty', tone: 'cyan' },
};

export function FindingCard({ f, passages, versionId }: { f: FindingDTO; passages: TraceResponse['passages']; versionId?: string }) {
  const a = ATTRIBUTION[f.attribution] ?? { label: f.attribution, tone: 'neutral' as const };
  return (
    <article className="border border-ink-700 bg-ink-900 p-4">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <Tag tone={SEVERITY_TONE[f.severity]}>{f.severity}</Tag>
        <span className="font-mono text-xs font-semibold text-paper">{f.category}</span>
        {f.rootCauseCategory && <Tag tone="amber" title="Root cause attributed to the documentation">root cause: {f.rootCauseCategory}</Tag>}
        <Tag tone={a.tone}>{a.label}</Tag>
        <Tag title="Confidence that the attribution is right, from the deterministic checks">{Math.round(f.confidence * 100)}% confidence</Tag>
        {f.recovered && <Tag tone="pass">agent recovered</Tag>}
      </div>
      <dl className="grid gap-3 text-sm md:grid-cols-2">
        <div>
          <dt className="font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Failed assertion</dt>
          <dd className="mt-0.5 text-paper">{f.failedAssertion}</dd>
        </div>
        <div>
          <dt className="font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Expected behaviour</dt>
          <dd className="mt-0.5 text-paper">{f.expectedBehavior}</dd>
        </div>
        <div className="md:col-span-2">
          <dt className="font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Actual model action</dt>
          <dd className="mt-0.5 break-words font-mono text-xs text-paper-dim">{f.actualAction}</dd>
        </div>
      </dl>
      {f.evidence.length > 0 ? (
        <div className="mt-3">
          <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Documentation evidence</div>
          {f.evidence.slice(0, 4).map((e, i) => (
            <blockquote key={`${e.passageId}-${e.startLine}-${i}`} className="mt-1.5 border-l-2 border-amber pl-3">
              <div className="font-mono text-xs text-paper">{e.quote}</div>
              <div className="mt-0.5 font-mono text-[10px] text-mute">
                {e.page}:{e.startLine} · {e.passageId}
                {passages.find((p) => p.id === e.passageId)?.headingPath.length ? ` · ${passages.find((p) => p.id === e.passageId)?.headingPath.join(' › ')}` : ''}
              </div>
            </blockquote>
          ))}
        </div>
      ) : (
        <p className="mt-3 text-xs text-mute">No documentation passage is implicated by the deterministic checks.</p>
      )}
      <div className="mt-3 border-t border-ink-700 pt-3 text-sm">
        <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Suggested improvement</div>
        <p className="mt-0.5 text-paper">{f.suggestedFix}</p>
        {versionId && f.attribution === 'DOC_DEFECT' && (
          <Link to={`/app/versions/${versionId}/repair?drift=${f.driftId ?? ''}`} className="mt-2 inline-block font-mono text-xs text-cyan hover:underline">
            Open in Repair Studio →
          </Link>
        )}
      </div>
    </article>
  );
}

function CallRow({ c, i }: { c: TraceResponse['toolCalls'][number]; i: number }) {
  const [open, setOpen] = useState(c.violations.length > 0 || i === 0);
  const req = c.request as { headers?: Record<string, string>; body?: unknown; seconds?: number };
  return (
    <li className="border border-ink-700 bg-ink-900">
      <button type="button" className="flex w-full items-center gap-3 px-3 py-2 text-left" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="font-mono text-[10px] text-mute">#{c.seq}</span>
        {c.tool === 'http_request' ? (
          <>
            <span className="font-mono text-xs font-semibold text-paper">{c.method}</span>
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-paper-dim">{c.url?.replace('https://sandbox.acmepay.dev', '')}</span>
            <span className={cx('font-mono text-xs font-semibold', statusTone(c.statusCode))}>{c.statusCode || 'blocked'}</span>
            <span className="font-mono text-[10px] text-mute">{c.durationMs} ms</span>
          </>
        ) : (
          <span className="flex-1 font-mono text-xs text-paper-dim">
            {c.tool}({req.seconds}s) <span className="text-mute">virtual-time wait</span>
          </span>
        )}
        {c.violations.length > 0 && <Tag tone="fail">{c.violations.length} violation{c.violations.length > 1 ? 's' : ''}</Tag>}
      </button>
      {open && c.tool === 'http_request' && (
        <div className="grid gap-3 border-t border-ink-700 p-3 lg:grid-cols-2">
          <div>
            <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Generated request</div>
            <Code>{`${c.method} ${c.url}\n${Object.entries(req.headers ?? {}).map(([k, v]) => `${k}: ${v}`).join('\n')}${req.body !== undefined ? `\n\n${JSON.stringify(req.body, null, 2)}` : ''}`}</Code>
            {c.evidencePassageIds.length > 0 && <div className="mt-1 font-mono text-[10px] text-mute">cited: {c.evidencePassageIds.join(', ')}</div>}
          </div>
          <div>
            <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Actual API response</div>
            <Code>{JSON.stringify((c.response as { body?: unknown }).body ?? c.response, null, 2)}</Code>
          </div>
          {c.violations.length > 0 && (
            <ul className="lg:col-span-2">
              {c.violations.map((v, k) => (
                <li key={k} className="font-mono text-xs text-fail">
                  ✕ {v.code}
                  {v.field ? ` (${v.field})` : ''}: {v.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}

export function TraceView({ data, versionId, runId }: { data: TraceResponse; versionId?: string; runId?: string }) {
  const m = data.metric;
  const assertions = m.assertions ?? [];
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-lg font-semibold">{MODEL_LABELS[m.model_key]?.name ?? m.model_key}</span>
        <ModeBadge label={m.execution_mode} />
        <OutcomeTag outcome={m.outcome} />
        <span className="font-mono text-xs text-mute">{m.model_id}</span>
        <span className="font-mono text-xs text-mute">· {m.scenario_slug}</span>
        <span className="font-mono text-xs text-mute">· {ms(m.latency_ms)}</span>
        <span className="font-mono text-xs text-mute">· {num(m.input_tokens)} in / {num(m.output_tokens)} out tokens</span>
        {runId && (
          <Link to={`/app/runs/${runId}/investigate/${m.id}`} className="ml-auto font-mono text-xs text-cyan hover:underline">
            Full investigation →
          </Link>
        )}
      </div>
      {m.execution_mode === 'SIMULATED' && <p className="border border-amber/40 bg-amber/5 p-3 text-xs text-amber">SIMULATED: this is the scripted documentation-follower, not a language model. The API requests and responses below are real sandbox executions.</p>}
      {m.error && <p className="border border-infra/40 bg-infra/5 p-3 text-xs text-infra">{titleCase(m.error.kind)}: {m.error.message}</p>}

      <section>
        <h3 className="mb-2 font-mono text-[11px] uppercase tracking-[0.14em] text-mute">Task</h3>
        <p className="whitespace-pre-wrap border border-ink-700 bg-ink-900 p-3 text-sm text-paper-dim">{m.scenario_prompt}</p>
      </section>

      <section>
        <h3 className="mb-2 font-mono text-[11px] uppercase tracking-[0.14em] text-mute">Contract assertions (deterministic)</h3>
        <ul className="space-y-1">
          {assertions.map((a) => (
            <li key={a.id} className="grid grid-cols-[18px_1fr] gap-2 border border-ink-700 bg-ink-900 px-3 py-2 text-sm">
              <span className={a.passed ? 'text-pass' : a.level === 'task' ? 'text-fail' : 'text-amber'}>{a.passed ? '✓' : '✕'}</span>
              <div>
                <div className="text-paper">
                  {a.description} <span className="font-mono text-[10px] uppercase text-mute">{a.level}</span>
                </div>
                {!a.passed && (
                  <div className="mt-0.5 font-mono text-xs text-mute">
                    expected: {a.expected} · actual: {a.actual}
                  </div>
                )}
              </div>
            </li>
          ))}
        </ul>
        {m.final_answer !== null && m.final_answer !== undefined && (
          <div className="mt-2">
            <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Agent's submitted answer</div>
            <Code>{JSON.stringify(m.final_answer, null, 2)}</Code>
          </div>
        )}
        {m.assumptions?.length > 0 && (
          <div className="mt-2 border border-ink-700 p-3 text-xs text-paper-dim">
            <span className="font-mono uppercase tracking-wider text-mute">Declared assumptions: </span>
            {m.assumptions.join(' · ')}
          </div>
        )}
      </section>

      <section>
        <h3 className="mb-2 font-mono text-[11px] uppercase tracking-[0.14em] text-mute">Execution trace ({data.toolCalls.length} calls)</h3>
        {data.toolCalls.length === 0 ? <p className="text-sm text-mute">No tool calls were made.</p> : <ol className="space-y-1.5">{data.toolCalls.map((c, i) => <CallRow key={c.id} c={c} i={i} />)}</ol>}
      </section>

      <section>
        <h3 className="mb-2 font-mono text-[11px] uppercase tracking-[0.14em] text-mute">Findings ({data.findings.length})</h3>
        {data.findings.length === 0 ? <p className="text-sm text-mute">No findings: every request satisfied the contract.</p> : <div className="space-y-3">{data.findings.map((f) => <FindingCard key={f.id} f={f} passages={data.passages} versionId={versionId} />)}</div>}
      </section>

      {data.passages.length > 0 && (
        <section>
          <h3 className="mb-2 font-mono text-[11px] uppercase tracking-[0.14em] text-mute">Source documentation passages involved</h3>
          <div className="space-y-2">
            {data.passages.map((p) => (
              <details key={p.id} className="border border-ink-700 bg-ink-900">
                <summary className="cursor-pointer px-3 py-2 font-mono text-xs text-paper-dim">
                  {p.id} · {p.page}:{p.startLine}-{p.endLine} {p.headingPath.length ? `· ${p.headingPath.join(' › ')}` : ''}
                </summary>
                <Code className="border-0">{p.content}</Code>
              </details>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
