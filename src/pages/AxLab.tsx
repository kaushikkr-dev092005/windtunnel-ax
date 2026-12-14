import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button, ErrorBox, Field, PageHeader, Panel, Spinner, Tag, inputCls } from '../components/ui';
import { api, ApiError } from '../lib/api';
import { useApi } from '../lib/hooks';

interface StudyItem {
  id: string;
  kind: string;
  title: string;
  label: string;
  status: string;
  cells: number;
  done: number;
}

const FEATURES: { kind: string; code: string; title: string; question: string }[] = [
  { kind: 'false_pass', code: 'F01', title: 'False Pass Detector', question: 'Did a successful-looking answer conceal an incorrect operation?' },
  { kind: 'counterfactual', code: 'F02', title: 'Counterfactual Sandbox', question: 'Did the agent solve the task or get lucky with one example?' },
  { kind: 'fault', code: 'F03', title: 'Silent Failure Simulator', question: 'What happens when the HTTP status and the committed effect disagree?' },
  { kind: 'dependency', code: 'F04', title: 'Documentation Dependency Map', question: 'Which passage, example or error message changes observed behaviour?' },
  { kind: 'dependency', code: 'F05', title: 'Agent Confusion Replay', question: 'Where did the run first depart from a successful path? (Inspect any cell.)' },
  { kind: 'mutation', code: 'F06', title: 'Documentation Mutation Testing', question: 'Would this suite detect a new documentation mistake before release?' },
  { kind: 'context', code: 'F07', title: 'Context Budget Simulator', question: 'What does the agent lose when it cannot see the whole manual?' },
  { kind: 'migration', code: 'F08', title: 'API Migration Time Machine', question: 'Which docs and API version combinations break during a rollout?' },
  { kind: 'answerability', code: 'F09', title: 'Impossible Task Detection', question: 'Can the agent recognise when it should ask for information?' },
  { kind: 'compile', code: 'F10', title: 'Minimum Documentation Compiler', question: 'What is the smallest tested package that preserves behaviour?' },
  { kind: 'tournament', code: 'F11', title: 'Repair Tournament', question: 'Which proposed edit fixes the defect with the least collateral change?' },
];

export function AxLab() {
  const nav = useNavigate();
  const studies = useApi<{ workspaceId: string | null; studies: StudyItem[] }>('/api/ax/demo');
  const dash = studies;
  const demo = studies.data?.workspaceId ? { id: studies.data.workspaceId } : null;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);
  const [kind, setKind] = useState('dependency');
  const [params, setParams] = useState('{}');
  const [plan, setPlan] = useState<Record<string, any> | null>(null); // eslint-disable-line @typescript-eslint/no-explicit-any
  const seed = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api('/api/ax/demo/seed', { method: 'POST', body: {} });
      studies.reload();
    } catch (e) {
      setErr(e as ApiError);
    } finally {
      setBusy(false);
    }
  };
  const preview = async () => {
    setErr(null);
    try {
      setPlan(await api('/api/studies/plan', { method: 'POST', body: { kind, params: JSON.parse(params || '{}') } }));
    } catch (e) {
      setErr(e instanceof ApiError ? e : new ApiError(400, 'INVALID_JSON', (e as Error).message));
    }
  };
  const launch = async () => {
    if (!demo) return;
    try {
      const r = await api<{ id: string }>('/api/studies', { method: 'POST', body: { workspaceId: demo.id, kind, params: JSON.parse(params || '{}'), idempotencyKey: crypto.randomUUID() } });
      nav(`/app/studies/${r.id}`);
    } catch (e) {
      setErr(e as ApiError);
    }
  };
  const byKind = (k: string) => (studies.data?.studies ?? []).filter((s) => s.kind === k);
  return (
    <>
      <PageHeader eyebrow="Verification lab" title="Can you trust this PASS?">
        <Button variant="primary" onClick={() => void seed()} disabled={busy}>{busy ? 'Running the controlled demo…' : studies.data?.studies.length ? 'Re-open the controlled demo' : 'Run the controlled demo'}</Button>
      </PageHeader>
      <p className="-mt-3 mb-6 max-w-4xl text-sm text-paper-dim">
        Every study here runs <b className="text-paper">scripted policies</b> (labelled SIMULATED) or <b className="text-paper">controlled request sequences</b> (labelled CONTROLLED) in the in-process sandbox. No model is called and no request leaves the server. An independent verifier judges each attempt from the sandbox's committed state, next to the original score.
      </p>
      {err && <div className="mb-4"><ErrorBox error={err} /></div>}
      {dash.loading ? <Spinner /> : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {FEATURES.map((f) => {
            const list = byKind(f.kind);
            return (
              <Panel key={f.code} title={<span><span className="text-cyan">{f.code}</span> {f.title}</span>}>
                <p className="mb-2 text-sm text-paper-dim">{f.question}</p>
                {list.length ? (
                  <ul className="space-y-1">
                    {list.map((s) => (
                      <li key={s.id} className="flex flex-wrap items-center gap-2 text-sm">
                        <Link className="text-cyan hover:underline" to={`/app/studies/${s.id}`}>{s.title}</Link>
                        <Tag tone={s.status === 'COMPLETED' ? 'pass' : 'neutral'}>{s.status.toLowerCase()}</Tag>
                        <span className="font-mono text-[11px] text-mute">{s.done}/{s.cells}</span>
                      </li>
                    ))}
                  </ul>
                ) : <p className="text-xs text-mute">Run the controlled demo to create this study.</p>}
              </Panel>
            );
          })}
        </div>
      )}
      <div className="mt-8 max-w-3xl">
        <Panel title="New study (plan before launch)">
          <div className="grid gap-3 md:grid-cols-[12rem_1fr]">
            <Field label="Kind">
              <select className={inputCls} value={kind} onChange={(e) => { setKind(e.target.value); setPlan(null); }}>
                {['false_pass', 'counterfactual', 'fault', 'dependency', 'mutation', 'context', 'migration', 'answerability', 'compile', 'tournament'].map((k) => <option key={k}>{k}</option>)}
              </select>
            </Field>
            <Field label="Parameters (JSON)" hint='For example {"seed":"s2"} for mutations or {"budgets":[256,512]} for context.'>
              <textarea className={`${inputCls} font-mono text-xs`} rows={3} value={params} onChange={(e) => { setParams(e.target.value); setPlan(null); }} />
            </Field>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button onClick={() => void preview()}>Preview plan</Button>
            <Button variant="primary" onClick={() => void launch()} disabled={!plan || !demo}>Launch study</Button>
          </div>
          {plan && (
            <div className="mt-3 border border-ink-700 bg-ink-900 p-3 text-sm text-paper-dim" role="status">
              <p className="text-paper">{plan.title} <Tag tone="infra">{plan.label}</Tag></p>
              <p>{plan.estimate.cells} cells now (upper bound {plan.estimate.upperBoundCells}) · provider calls: {plan.estimate.providerCalls} · at most {plan.estimate.maxRequests} sandbox requests · storage up to {Math.round(plan.estimate.storageBytesUpperBound / 1024)} KB · price: $0.</p>
              <p>Declared factors: {plan.factors.join(', ')}.{plan.estimate.excluded.length ? ` Excluded: ${plan.estimate.excluded.join('; ')}.` : ''}</p>
              <p className="text-xs text-mute">{plan.estimate.mode}</p>
            </div>
          )}
        </Panel>
      </div>
    </>
  );
}
