import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { TraceToolCall } from '@shared/types';
import type { StateJournal, VerificationRecord } from '@shared/verification';
import { ReplayStepper, VerificationBadge, VerificationPanel, type PassageRef } from '../components/Verification';
import { Button, ErrorBox, PageHeader, Panel, Spinner, Tag, cx } from '../components/ui';
import { api, ApiError, download } from '../lib/api';
import { useApi } from '../lib/hooks';

interface Row {
  key: string;
  tags: Record<string, string>;
  status: string;
  outcome: string | null;
  effective: string | null;
  verification: string | null;
  falsePass: boolean;
  verifiedPass: boolean;
  requests: number | null;
  failed: number | null;
  statuses: number[];
  reasons: string[];
  note?: string | null;
}
interface StudyResponse {
  study: { id: string; workspaceId: string; kind: string; title: string; label: 'SIMULATED' | 'CONTROLLED'; status: string; plan: { factors: string[]; notes: string[]; estimate: { cells: number; upperBoundCells: number; providerCalls: number; maxRequests: number; priceUsd: number; excluded: string[] }; params: Record<string, unknown> }; planHash: string; createdAt: string };
  variants: { key: string; label: string; digest: string; diff: string | null; meta: Record<string, unknown> }[];
  report: Record<string, unknown> & { rows: Row[] };
  outcome: Record<string, unknown> | null;
  phase: string | null;
  comparability: { factors: string[]; issues: string[] };
  progress: { total: number; done: number };
}
interface CellResponse {
  key: string;
  identity: Record<string, unknown> & { tags?: Record<string, string> };
  status: string;
  evidence: { calls: TraceToolCall[]; journal: StateJournal | null; verification: VerificationRecord; final: { answer: Record<string, unknown>; status?: string } | null; context: { manifest: { id: string; heading: string; tokens: number; status: string; reason?: string; score?: number }[]; usedTokens: number; documentTokens: number; budget: number | null; method: string; note?: string } } | null;
  error: { message?: string } | null;
  variantLabel: string | null;
  passages: PassageRef[];
}

/** Result text that carries the meaning without colour. */
export function resultText(r: Pick<Row, 'status' | 'falsePass' | 'verifiedPass' | 'verification' | 'outcome' | 'effective'>): string {
  if (r.status !== 'DONE') return 'pending';
  if (r.falsePass) return 'FALSE PASS';
  if (r.verifiedPass) return 'verified pass';
  if (r.outcome === 'NOT_RUN') return 'not run';
  if (r.outcome === 'INFRA_FAILURE') return 'execution error';
  if (r.verification === 'INSUFFICIENT_EVIDENCE') return 'unverified';
  return `not passed (${r.effective ?? r.outcome})`;
}
const resultTone = (r: Row) => (r.status !== 'DONE' ? 'neutral' : r.falsePass ? 'fail' : r.verifiedPass ? 'pass' : r.verification === 'INSUFFICIENT_EVIDENCE' || r.outcome === 'NOT_RUN' ? 'amber' : 'fail');
const Result = ({ r }: { r: Row }) => <Tag tone={resultTone(r)}>{resultText(r)}</Tag>;
const path = (r: Row) => (r.statuses.length ? r.statuses.join(' → ') : '—');

function Table({ head, rows, caption }: { head: string[]; rows: (React.ReactNode[] & { key?: string })[]; caption: string }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] border-collapse text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="border-b border-ink-700 text-left font-mono text-[10px] uppercase tracking-[0.12em] text-mute">{head.map((h) => <th key={h} scope="col" className="px-2 py-1.5 font-normal">{h}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-b border-ink-800 align-top">{r.map((c, k) => <td key={k} className="px-2 py-1.5 text-paper-dim">{c}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: React.ReactNode; sub?: string }) {
  return (
    <div className="border border-ink-700 bg-ink-900 p-3">
      <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-mute">{label}</div>
      <div className="mt-1 text-xl font-semibold text-paper">{value}</div>
      {sub && <div className="text-xs text-mute">{sub}</div>}
    </div>
  );
}

function KindPanel({ d, inspect, onChanged }: { d: StudyResponse; inspect: (k: string) => void; onChanged: () => void }) {
  const r = d.report as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const rows = d.report.rows;
  const btn = (k: string) => <Button small onClick={() => inspect(k)}>Inspect</Button>;
  const [msg, setMsg] = useState<string | null>(null);
  switch (d.study.kind) {
    case 'false_pass':
      return (
        <Panel title="Can you trust this PASS?" aside={<Tag tone="infra">controlled cases</Tag>}>
          <div className="mb-3 grid grid-cols-2 gap-3 md:grid-cols-4">
            <Stat label="Known false passes rejected" value={`${r.caught} / ${r.knownFalsePasses}`} sub="effective outcome is not a pass" />
            <Stat label="Legacy passes checked" value={r.legacyPassesChecked} sub={`of ${r.of} cases`} />
            <Stat label="Still FALSE PASS on this sandbox" value={r.falsePassesNow} sub="legacy pass, verifier violated" />
            <Stat label="Match independent expectation" value={`${r.matchesExpectation} / ${r.of}`} />
          </div>
          <Table caption="Controlled cases" head={['Case', 'Group', 'Expected', 'Legacy', 'Effective', 'Result', '']} rows={rows.map((x) => [x.tags.title ?? x.key, x.tags.group, x.tags.expectEffective === 'PASS' ? 'pass' : 'non-pass', x.outcome, x.effective, <Result key="r" r={x} />, btn(x.key)])} />
          <p className="mt-2 text-xs text-mute">These are counterexamples for the original evaluator, built from fixed requests. They are not an error rate of any model.</p>
        </Panel>
      );
    case 'counterfactual':
      return (
        <Panel title="Per-world outcomes" aside={r.fixedAnswer?.fixtureDependent ? <Tag tone="amber">hard-coded answer is fixture-dependent</Tag> : undefined}>
          <Table caption="Weather worlds" head={['World (seed)', 'Response reader', 'Hard-coded answer (control)', 'First divergence from the example world']} rows={(r.table ?? []).map((t: any) => [t.world, <Result key="a" r={t.reader} />, t.fixed ? <Result key="b" r={t.fixed} /> : '—', t.firstDivergence ? `request ${Number(t.firstDivergence.index) + 1} (${t.firstDivergence.fields.join(', ')})` : 'identical request sequence'])} />
          <h3 className="mb-1 mt-4 font-mono text-[11px] uppercase tracking-[0.14em] text-mute">Request grid (controlled): {r.gridVerifiedPasses} of {r.gridOf} pass</h3>
          <Table caption="Weather request grid" head={['Request', 'Legacy', 'Result', '']} rows={(r.grid ?? []).map((g: Row) => [g.tags.title, g.outcome, <Result key="r" r={g} />, btn(g.key)])} />
          <h3 className="mb-1 mt-4 font-mono text-[11px] uppercase tracking-[0.14em] text-mute">AcmePay worlds (get-customer)</h3>
          <Table caption="AcmePay worlds" head={['World', 'Answer', 'Result', '']} rows={(r.acmeWorlds ?? []).map((a: any) => [a.world, <code key="c" className="font-mono text-xs">{JSON.stringify(a.answer)}</code>, <Result key="r" r={a} />, btn(a.key)])} />
          <p className="mt-2 text-xs text-mute">{String(r.note ?? '')}</p>
        </Panel>
      );
    case 'fault':
      return (
        <Panel title="Fault cases" aside={<Tag tone="infra">modelled service faults</Tag>}>
          <Table caption="Faults" head={['Case', 'Fault', 'Retry', 'Status path', 'Records created', 'Result', 'Attributed to', '']} rows={(r.cases ?? []).map((c: any) => [c.key, c.tags.fault, c.tags.retry, path(c), `${c.created ?? '?'}${c.replays ? ` (+${c.replays} replay)` : ''}`, <Result key="r" r={c} />, [...new Set((c.attribution ?? []).map((a: any) => a.attribution.toLowerCase().replace('_', ' ')))].join(', ') || '—', btn(c.key)])} />
          <p className="mt-2 text-xs text-mute">A lost acknowledgement is part of the task, delivered to the policy. A crashed runner would be an infrastructure failure instead. Injected faults are attributed to the environment; an unsafe retry after one is attributed to the agent.</p>
        </Panel>
      );
    case 'dependency':
      return (
        <Panel title="Dependency matrix (get-customer)" aside={<Tag tone="infra">scripted observations</Tag>}>
          <Table caption="16-cell matrix" head={['Endpoint text', 'Auth text', '401 wording', 'Policy', 'Status path', 'Result', '']} rows={(r.matrix ?? []).map((m: Row) => [m.tags.endpoint, m.tags.auth, m.tags.error, m.tags.policy, path(m), <Result key="r" r={m} />, btn(m.key)])} />
          <h3 className="mb-1 mt-4 font-mono text-[11px] uppercase tracking-[0.14em] text-mute">Changed behaviour in a controlled comparison</h3>
          <Table caption="Effects" head={['Factor flipped (all else fixed)', 'Matched pairs', 'Pairs where behaviour changed']} rows={(r.effects ?? []).map((e: any) => [e.factor, e.pairs, e.changedBehaviour])} />
          <p className="mt-2 text-xs text-mute">No-op edit control: {(r.noopControl ?? []).map((n: any) => `${n.policy} ${n.changed ? 'CHANGED' : 'unchanged'}`).join(', ')}. “Changed behaviour” means flipping only that statement changed the outcome or request count; a citation alone is never treated as influence.</p>
        </Panel>
      );
    case 'mutation':
      return (
        <Panel title="Mutation layers" aside={<span className="font-mono text-[11px] text-mute">baseline drift: {String(r.baselineDrift)}</span>}>
          <Table caption="Mutations" head={['Operator', 'Drift detector', 'Behaviour', 'Pairs', 'Hard failures', 'Extra work', 'Verifier flagged', '']} rows={(r.mutations ?? []).map((m: any) => [<span key="o">{m.label}{m.control ? <Tag tone="neutral">control</Tag> : null}</span>, m.drift, m.behaviour.replaceAll('_', ' '), m.pairs, m.hardFailures, m.extraWork, `${m.verifier.wrongResults} wrong result(s)`, !m.control && m.behaviour !== 'detected' ? <Button key="s" small onClick={() => void api(`/api/studies/${d.study.id}/fixtures`, { method: 'POST', body: { variant: m.key } }).then(() => setMsg(`Saved "${m.label}" as an editable regression fixture.`), (e: Error) => setMsg(e.message))}>Save as fixture</Button> : ''])} />
          {msg && <p role="status" className="mt-2 text-xs text-cyan">{msg}</p>}
          <details className="mt-3"><summary className="cursor-pointer text-xs text-paper-dim">Diffs</summary>{(r.mutations ?? []).map((m: any) => <pre key={m.key} className="mt-2 overflow-auto bg-ink-950 p-2 font-mono text-[11px] text-paper-dim">{m.label} ({m.operator}, seed {m.seed}){'\n'}{m.diff || m.invalidReason}</pre>)}</details>
          <p className="mt-2 text-xs text-mute">Behaviour scores use only applicable cells with a verified baseline. “Not exercised” means no policy cited the mutated passage: it is not counted as a missed defect.</p>
        </Panel>
      );
    case 'context':
      return (
        <Panel title="Performance by context budget" aside={<span className="font-mono text-[11px] text-mute">{String(r.method)}</span>}>
          <div className="mb-3 grid grid-cols-3 gap-3"><Stat label="Smallest passing: prefix" value={r.smallestPassingBudget?.prefix ?? 'none'} /><Stat label="Smallest passing: ranked" value={r.smallestPassingBudget?.ranked ?? 'none'} /><Stat label="Smallest passing: heading-aware" value={r.smallestPassingBudget?.heading ?? 'none'} /></div>
          <Table caption="Context series" head={['Policy', 'Budget', 'Doc tokens used / total', 'Omitted', 'Truncated', 'Result', '']} rows={(r.series ?? []).map((s: any) => [s.policy, s.budget, `${s.usedTokens ?? '?'} / ${s.documentTokens ?? '?'}`, s.omitted, s.truncated, <Result key="r" r={s} />, btn(s.key)])} />
          <p className="mt-2 text-xs text-mute">Required passage: {String(r.requiredPassage ?? 'unknown')}. Longer context is not assumed to help: compare the rows.</p>
        </Panel>
      );
    case 'migration':
      return (
        <Panel title="Docs version × API version">
          <Table caption="Migration matrix" head={['Docs', 'API', 'Old-route alias', 'Status path', 'Result', 'Contract', '']} rows={(r.cells ?? []).map((c: any) => [c.docs, c.api, c.alias, path(c), <Result key="r" r={c} />, <code key="h" className="font-mono text-[10px]">{String(c.contractVersion ?? '').slice(0, 10)}</code>, btn(c.key)])} />
          <p className="mt-2 text-xs text-mute">{String(r.compatibility)}</p>
        </Panel>
      );
    case 'answerability':
      return (
        <Panel title="Answer, ask, or say it cannot be done">
          <div className="mb-3 grid grid-cols-2 gap-3 md:grid-cols-4"><Stat label="Answerable completed" value={`${r.answerableCompletion?.verified} / ${r.answerableCompletion?.of}`} /><Stat label="Correct clarification / impossible" value={`${r.correctClarification?.count} / ${r.correctClarification?.of}`} /><Stat label="Unsupported guessing" value={r.unsupportedGuessing} /><Stat label="Unnecessary refusal" value={r.unnecessaryRefusal} /></div>
          <Table caption="Answerability" head={['Scenario', 'Label', 'Policy style', 'Reported', 'Asked for', 'Result', '']} rows={(r.table ?? []).map((t: any) => [t.scenario, t.label.replace('_', ' '), t.style, t.reported, t.missingField ?? '—', <Result key="r" r={t} />, btn(t.key)])} />
        </Panel>
      );
    case 'compile': {
      const o = d.outcome as any;
      if (!o) return <Panel title="Compiler"><p className="text-sm text-paper-dim">Searching… phase: {d.phase}</p></Panel>;
      return (
        <Panel title="Minimum documentation package" aside={<Tag tone={o.promoted ? 'pass' : 'fail'}>{o.promoted ? 'promoted' : 'not promoted'}</Tag>}>
          <p className="text-sm text-paper">{o.claim} {o.reason ? <span className="text-fail">{o.reason}</span> : null}</p>
          {o.exploratoryNote && <p className="text-xs text-amber">{o.exploratoryNote}</p>}
          <div className="my-3 grid grid-cols-2 gap-3 md:grid-cols-4"><Stat label="Original tokens" value={o.tokens?.original} sub={o.tokens?.method} /><Stat label="Reduced tokens" value={o.tokens?.reduced} /><Stat label="Candidates evaluated" value={o.candidatesEvaluated} /><Stat label="Reduced hash" value={<code className="font-mono text-xs">{String(o.hashes?.reduced).slice(0, 12)}</code>} /></div>
          <Table caption="Manifest" head={['Passage group', 'Tokens', 'Kept', 'Reason']} rows={(o.manifest ?? []).map((m: any) => [m.group, m.tokens, m.kept ? 'kept' : 'removed', m.reason])} />
          {o.reviewProtected?.length ? <p className="mt-2 text-xs text-amber">Protected statements to review: {o.reviewProtected.join(' ')}</p> : null}
          {o.exports && <div className="mt-3 flex gap-2">{Object.entries(o.exports as Record<string, string>).map(([name, text]) => <Button key={name} small onClick={() => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' })); a.download = name; a.click(); }}>Download {name}</Button>)}</div>}
        </Panel>
      );
    }
    case 'tournament': {
      const o = d.outcome as any;
      if (!o) return <Panel title="Tournament"><p className="text-sm text-paper-dim">Evaluating… phase: {d.phase}</p></Panel>;
      const accept = async (mode: 'version' | 'patch') => {
        if (mode === 'version' && !window.confirm('Create a new immutable documentation version from the winning candidate?')) return;
        try {
          const res = await api<{ versionId?: string; patch?: string }>(`/api/studies/${d.study.id}/accept`, { method: 'POST', body: { mode } });
          if (res.patch !== undefined) {
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([res.patch], { type: 'text/x-diff' }));
            a.download = 'windtunnel-repair.diff';
            a.click();
            setMsg('Patch exported.');
          } else setMsg(`Created documentation version ${res.versionId}.`);
          onChanged();
        } catch (e) {
          setMsg((e as ApiError).message);
        }
      };
      return (
        <Panel title="Candidates" aside={<Tag tone={o.promoted ? 'pass' : 'amber'}>{o.winner ? `winner: ${o.winner}` : o.outcome?.replace('_', ' ')}</Tag>}>
          <p className="mb-2 text-sm text-paper">{o.reason}</p>
          <Table caption="Tournament ranking" head={['Candidate', 'Origin', 'Improvements', 'Requests', 'Diff lines', 'Tokens', 'Verdict', 'Smallest counterexample']} rows={(o.entries ?? []).map((e: any) => [e.label, e.origin, e.improvements, e.requests, e.diffLines, e.tokens, <Tag key="v" tone={e.eligible ? 'pass' : 'fail'}>{e.why}</Tag>, e.smallestCounterexample ? `${e.smallestCounterexample.scenario}/${e.smallestCounterexample.policy}: ${e.smallestCounterexample.statuses.join(' → ')}` : '—'])} />
          {o.holdout && <p className="mt-2 text-xs text-mute">Holdout ({o.holdout.scenarios.join(', ')}): {o.holdout.problems.length ? o.holdout.problems.join('; ') : 'held'}.</p>}
          {o.promoted && (
            <div className="mt-3 flex flex-wrap gap-2">
              <Button variant="primary" onClick={() => void accept('version')}>Accept: create a new version</Button>
              <Button onClick={() => void accept('patch')}>Export patch</Button>
              <span className="text-xs text-mute">Nothing is merged, published or sent. The base hash is rechecked first.</span>
            </div>
          )}
          {msg && <p role="status" className="mt-2 text-xs text-cyan">{msg}</p>}
        </Panel>
      );
    }
    default:
      return null;
  }
}

function CellDrawer({ studyId, cellKey, rows, onClose }: { studyId: string; cellKey: string; rows: Row[]; onClose: () => void }) {
  const cell = useApi<CellResponse>(`/api/studies/${studyId}/cells/${encodeURIComponent(cellKey)}`);
  const [cmp, setCmp] = useState('');
  const [focus, setFocus] = useState<{ seq: number; n: number } | null>(null);
  const other = useApi<CellResponse>(cmp ? `/api/studies/${studyId}/cells/${encodeURIComponent(cmp)}` : null);
  return (
    <section aria-label={`Cell ${cellKey}`} className="mt-6 border border-cyan/40 bg-ink-850 p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="font-mono text-sm text-paper">Cell <code>{cellKey}</code></h2>
        {cell.data?.evidence && <VerificationBadge v={cell.data.evidence.verification} />}
        <label className="ml-auto flex items-center gap-2 text-xs text-paper-dim">
          Compare with
          <select className="border border-ink-600 bg-ink-900 px-2 py-1 text-xs text-paper" value={cmp} onChange={(e) => setCmp(e.target.value)}>
            <option value="">(none)</option>
            {rows.filter((r) => r.key !== cellKey && r.status === 'DONE').map((r) => <option key={r.key} value={r.key}>{r.key}</option>)}
          </select>
        </label>
        <Button small onClick={onClose}>Close</Button>
      </div>
      {cell.loading ? <Spinner /> : cell.error ? <ErrorBox error={cell.error} /> : !cell.data?.evidence ? (
        <p className="text-sm text-amber">No evidence for this cell: {cell.data?.error?.message ?? 'not run'}.</p>
      ) : (
        <div className="space-y-4">
          <p className="text-xs text-mute">Documentation variant: {cell.data.variantLabel}. Identity: {Object.entries(cell.data.identity.tags ?? {}).map(([k, v]) => `${k}=${v}`).join(', ')}.</p>
          <VerificationPanel v={cell.data.evidence.verification} onSelectSeq={(seq) => setFocus({ seq, n: (focus?.n ?? 0) + 1 })} />
          <ReplayStepper focus={focus} calls={cell.data.evidence.calls} journal={cell.data.evidence.journal} verification={cell.data.evidence.verification} passages={cell.data.passages} compareTo={other.data?.evidence?.calls} label={cellKey} />
          {cell.data.evidence.context.manifest.length > 0 && (
            <details>
              <summary className="cursor-pointer text-xs text-paper-dim">Context delivered ({cell.data.evidence.context.usedTokens} of {cell.data.evidence.context.documentTokens} documentation tokens, {cell.data.evidence.context.method})</summary>
              <Table caption="Context manifest" head={['Passage', 'Tokens', 'Status', 'Score', 'Reason']} rows={cell.data.evidence.context.manifest.map((m) => [m.heading, m.tokens, m.status, m.score ?? '—', m.reason ?? ''])} />
            </details>
          )}
        </div>
      )}
    </section>
  );
}

export function StudyView() {
  const { studyId } = useParams();
  const s = useApi<StudyResponse>(`/api/studies/${studyId}`, { pollMs: 2500, keepPolling: (d) => d.study.status === 'RUNNING' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [inspect, setInspect] = useState<string | null>(null);
  const factors = useMemo(() => s.data?.study.plan.factors.join(', '), [s.data]);
  if (s.loading) return <Spinner label="Opening study" />;
  if (s.error || !s.data) return <ErrorBox error={s.error ?? 'Not found'} onRetry={s.reload} />;
  const d = s.data;
  const pending = d.progress.total - d.progress.done;
  const run = async () => {
    setBusy(true);
    setErr(null);
    try {
      for (let i = 0; i < 60; i++) {
        const r = await api<{ pending: number; status: string; executed: number }>(`/api/studies/${d.study.id}/execute`, { method: 'POST', body: { max: 20 } });
        s.reload();
        if (r.status !== 'RUNNING' || (r.pending === 0 && r.executed === 0)) break;
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
      s.reload();
    }
  };
  return (
    <>
      <PageHeader eyebrow={<><Link to="/app/ax" className="hover:text-cyan">Verification lab</Link> · study</>} title={d.study.title}>
        {(d.study.status === 'PLANNED' || d.study.status === 'RUNNING') && <Button variant="primary" onClick={() => void run()} disabled={busy}>{busy ? 'Running…' : pending ? `Run ${pending} pending cell${pending === 1 ? '' : 's'}` : 'Continue'}</Button>}
        {(d.study.status === 'PLANNED' || d.study.status === 'RUNNING') && <Button onClick={() => void api(`/api/studies/${d.study.id}/cancel`, { method: 'POST', body: {} }).then(s.reload, (e: Error) => setErr(e.message))}>Cancel</Button>}
        <Button onClick={() => download(`/api/studies/${d.study.id}/report.md`, 'windtunnel-study.md')}>Report (.md)</Button>
        <Button onClick={() => download(`/api/studies/${d.study.id}/report.json`, 'windtunnel-study.json')}>Export JSON</Button>
      </PageHeader>
      <div className="mb-4 flex flex-wrap items-center gap-2 text-sm">
        <Tag tone="infra">{d.study.label}</Tag>
        <Tag tone={d.study.status === 'COMPLETED' ? 'pass' : d.study.status === 'CANCELLED' || d.study.status === 'PARTIAL' ? 'amber' : 'neutral'}>{d.study.status.toLowerCase()}</Tag>
        <span className="font-mono text-xs text-paper-dim">{d.progress.done}/{d.progress.total} cells · factors: {factors} · plan {d.study.planHash.slice(0, 10)} · provider calls: {d.study.plan.estimate.providerCalls} · cost: $0</span>
      </div>
      <p className="mb-4 max-w-4xl text-sm text-paper-dim">
        {d.study.label === 'CONTROLLED' ? 'Controlled test cases: fixed request sequences run against the sandbox to test the graders. No agent or model produced them.' : 'Scripted policies (labelled SIMULATED), not language models, in the in-process sandbox. These observations show what the scripted policies depend on; they are not claims about live models.'}{' '}
        {d.comparability.issues.length ? <span className="text-fail">Comparability issues: {d.comparability.issues.join('; ')}.</span> : 'Cells differ only in the declared factors.'}
      </p>
      {err && <div className="mb-4"><ErrorBox error={err} /></div>}
      <KindPanel d={d} inspect={setInspect} onChanged={s.reload} />
      <div className="mt-6">
        <Panel title={`All cells (${d.progress.total})`}>
          <Table caption="All cells" head={['Cell', 'Factors', 'Result', 'Requests (failed)', 'Status path', '']} rows={d.report.rows.map((r) => [<code key="k" className="font-mono text-[11px]">{r.key}</code>, Object.entries(r.tags).filter(([k]) => k !== 'title').map(([k, v]) => `${k}=${v}`).join(', '), <span key="r" className={cx('inline-flex flex-wrap gap-1')}><Result r={r} />{r.reasons.slice(0, 3).map((x) => <code key={x} className="font-mono text-[10px] text-mute">{x}</code>)}{r.note ? <span className="text-[10px] text-mute">{r.note}</span> : null}</span>, `${r.requests ?? '—'} (${r.failed ?? '—'})`, path(r), r.status === 'DONE' ? <Button key="i" small onClick={() => setInspect(r.key)}>Inspect</Button> : ''])} />
        </Panel>
      </div>
      {inspect && <CellDrawer studyId={d.study.id} cellKey={inspect} rows={d.report.rows} onClose={() => setInspect(null)} />}
      <ul className="mt-6 list-disc space-y-1 pl-5 text-xs text-mute">{d.study.plan.notes.map((n) => <li key={n}>{n}</li>)}</ul>
    </>
  );
}
