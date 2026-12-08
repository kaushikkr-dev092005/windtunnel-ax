import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, ErrorBox, Field, PageHeader, Panel, Tag, cx, inputCls } from '../components/ui';
import { api, ApiError } from '../lib/api';
import type { DriftItem, IngestSummary } from '../lib/types';

interface Operation {
  key: string;
  summary?: string;
  operationId?: string;
  parameters: { name: string; in: string; required: boolean; enum?: string[] }[];
  auth: { kind: string; header?: string; name?: string };
}
interface Created {
  workspaceId: string;
  versionId: string;
  summary: IngestSummary;
  drift: DriftItem[];
  scenario: { title: string; expected: Record<string, unknown> };
}
interface Demo {
  name: string;
  spec: string;
  docs: string;
  docsName: string;
  exampleResponse: string;
  task: string;
  answerFields: { key: string; path: string }[];
  simInputs: Record<string, string>;
  operation: string;
}

const authText = (a: Operation['auth']): string => (a.kind === 'apiKeyHeader' ? `API key in the ${a.header} header` : a.kind === 'apiKeyQuery' ? `API key in the ${a.name} query parameter` : a.kind === 'bearer' ? 'Bearer token' : 'none');

export function ContractNew() {
  const nav = useNavigate();
  const [name, setName] = useState('');
  const [spec, setSpec] = useState('');
  const [ops, setOps] = useState<Operation[] | null>(null);
  const [operation, setOperation] = useState('');
  const [docs, setDocs] = useState('');
  const [example, setExample] = useState('');
  const [paths, setPaths] = useState<string[]>([]);
  const [task, setTask] = useState('');
  const [fields, setFields] = useState<{ key: string; path: string }[]>([{ key: '', path: '' }]);
  const [sim, setSim] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<ApiError | Error | null>(null);
  const [created, setCreated] = useState<Created | null>(null);

  const loadDemo = async () => {
    const d = await api<Demo>('/api/demo/weather');
    setName(d.name);
    setSpec(d.spec);
    setDocs(d.docs);
    setExample(d.exampleResponse);
    setTask(d.task);
    setFields(d.answerFields);
    setSim(JSON.stringify(d.simInputs));
    setCreated(null);
    setOps(null);
    setOperation(d.operation);
  };

  const inspect = async () => {
    setBusy('inspect');
    setError(null);
    try {
      const r = await api<{ operations: Operation[]; examplePaths?: string[] }>('/api/contracts/inspect', { method: 'POST', body: { spec, exampleResponse: example || undefined } });
      setOps(r.operations);
      setPaths(r.examplePaths ?? []);
      if (!r.operations.some((o) => o.key === operation)) setOperation(r.operations[0]?.key ?? '');
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(null);
    }
  };

  const refreshPaths = async () => {
    try {
      const r = await api<{ examplePaths?: string[] }>('/api/contracts/inspect', { method: 'POST', body: { spec, exampleResponse: example } });
      setPaths(r.examplePaths ?? []);
    } catch (e) {
      setError(e as Error);
    }
  };

  const create = async () => {
    setBusy('create');
    setError(null);
    try {
      let simInputs: Record<string, string> | undefined;
      if (sim.trim()) {
        try {
          simInputs = JSON.parse(sim) as Record<string, string>;
        } catch {
          throw new Error('Simulation inputs must be a JSON object such as {"city":"Lisbon"}.');
        }
      }
      setCreated(await api<Created>('/api/contracts', { method: 'POST', body: { name: name || undefined, spec, operation, docs, exampleResponse: example, task, answerFields: fields.filter((f) => f.key && f.path), simInputs } }));
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(null);
    }
  };

  const op = ops?.find((o) => o.key === operation);
  const ready = ops && op && docs.trim().length >= 10 && example.trim() && task.trim().length >= 10 && fields.some((f) => f.key && f.path);

  return (
    <>
      <PageHeader eyebrow="Bring your own API contract" title="Test documentation for your API">
        <Button onClick={() => void loadDemo()}>Load the weather example</Button>
      </PageHeader>
      <p className="-mt-3 mb-6 max-w-3xl text-sm text-paper-dim">
        Provide a small OpenAPI file and a documentation snippet. Pick one GET operation, give an example response, and define the task. Agents then run against a local sandbox that checks their path, parameters and headers against <i>your</i> contract. The OpenAPI file is the ground truth and is never shown to agents.
      </p>
      {error && <div className="mb-4"><ErrorBox error={error} /></div>}

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-6">
          <Panel title="1 · OpenAPI file (the contract)">
            <Field label="API name (optional)"><input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} maxLength={200} /></Field>
            <div className="mt-3">
              <Field label="OpenAPI JSON or YAML" hint="Up to 1 MB. One GET operation is selected next.">
                <textarea className={cx(inputCls, 'h-56 font-mono text-xs')} value={spec} onChange={(e) => { setSpec(e.target.value); setOps(null); }} spellCheck={false} aria-label="OpenAPI file" />
              </Field>
            </div>
            <input type="file" accept=".json,.yaml,.yml" aria-label="Upload OpenAPI file" className="mt-2 text-xs text-paper-dim" onChange={async (e) => { const f = e.target.files?.[0]; if (f) { setSpec(await f.text()); setOps(null); } }} />
            <div className="mt-3"><Button onClick={inspect} disabled={!spec.trim() || busy !== null}>{busy === 'inspect' ? 'Reading…' : 'Find GET operations'}</Button></div>
            {ops && (
              <div className="mt-4">
                <div className="mb-1 font-mono text-[11px] uppercase tracking-[0.12em] text-mute">Select one GET operation</div>
                <ul className="space-y-2" role="radiogroup" aria-label="GET operation">
                  {ops.map((o) => (
                    <li key={o.key}>
                      <label className={cx('flex cursor-pointer items-start gap-3 border p-3', operation === o.key ? 'border-cyan/60 bg-cyan/5' : 'border-ink-700 bg-ink-900')}>
                        <input type="radio" name="op" checked={operation === o.key} onChange={() => setOperation(o.key)} className="mt-1 accent-[#35e0d0]" />
                        <div>
                          <div className="font-mono text-sm">{o.key}</div>
                          {o.summary && <div className="text-xs text-paper-dim">{o.summary}</div>}
                          <div className="mt-1 flex flex-wrap gap-1.5">
                            <Tag>{authText(o.auth)}</Tag>
                            {o.parameters.map((p) => <Tag key={`${p.in}${p.name}`} tone={p.required ? 'amber' : 'neutral'}>{p.in} {p.name}{p.required ? ' *' : ''}</Tag>)}
                          </div>
                        </div>
                      </label>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </Panel>
          <Panel title="2 · Documentation snippet (what agents read)">
            <Field label="Markdown or llms.txt text" hint="This is the evidence source. It may be wrong; finding out is the point.">
              <textarea className={cx(inputCls, 'h-56 font-mono text-xs')} value={docs} onChange={(e) => setDocs(e.target.value)} spellCheck={false} aria-label="Documentation snippet" />
            </Field>
          </Panel>
        </div>

        <div className="space-y-6">
          <Panel title="3 · Example response">
            <Field label="JSON the sandbox returns for a valid request" hint="The sandbox replays this exactly. Answers are checked against values inside it.">
              <textarea className={cx(inputCls, 'h-44 font-mono text-xs')} value={example} onChange={(e) => setExample(e.target.value)} onBlur={() => example.trim() && spec.trim() && void refreshPaths()} spellCheck={false} aria-label="Example response" />
            </Field>
          </Panel>
          <Panel title="4 · Task and expected answer">
            <Field label="Task (given verbatim to every agent)">
              <textarea className={cx(inputCls, 'h-24')} value={task} onChange={(e) => setTask(e.target.value)} aria-label="Task" />
            </Field>
            <div className="mt-4 mb-1 font-mono text-[11px] uppercase tracking-[0.12em] text-mute">Answer fields (value path inside the example response)</div>
            {fields.map((f, i) => (
              <div key={i} className="mb-2 grid grid-cols-[1fr_1.4fr_auto] gap-2">
                <input className={inputCls} placeholder="name" aria-label={`Answer field ${i + 1} name`} value={f.key} onChange={(e) => setFields(fields.map((x, k) => (k === i ? { ...x, key: e.target.value } : x)))} />
                <input className={inputCls} list="paths" placeholder="current.temp" aria-label={`Answer field ${i + 1} path`} value={f.path} onChange={(e) => setFields(fields.map((x, k) => (k === i ? { ...x, path: e.target.value } : x)))} />
                <Button small onClick={() => setFields(fields.length > 1 ? fields.filter((_, k) => k !== i) : fields)} aria-label={`Remove answer field ${i + 1}`}>×</Button>
              </div>
            ))}
            <datalist id="paths">{paths.map((p) => <option key={p} value={p} />)}</datalist>
            <Button small onClick={() => setFields([...fields, { key: '', path: '' }])} disabled={fields.length >= 8}>Add field</Button>
            <div className="mt-4">
              <Field label="Simulation inputs (optional JSON)" hint="Parameter values the SIMULATED scripted agent should use, for example {&quot;city&quot;:&quot;Lisbon&quot;}. Live models read the task text instead.">
                <input className={cx(inputCls, 'font-mono text-xs')} value={sim} onChange={(e) => setSim(e.target.value)} aria-label="Simulation inputs" />
              </Field>
            </div>
          </Panel>
          <Button variant="primary" className="w-full" disabled={!ready || busy !== null} onClick={create}>{busy === 'create' ? 'Creating…' : 'Create project with this contract'}</Button>
        </div>
      </div>

      {created && (
        <div className="mt-8" role="status">
          <Panel title="Project created · findings are computed against your contract" aside={<Tag tone="pass">{created.drift.length} documentation finding{created.drift.length === 1 ? '' : 's'}</Tag>}>
            <p className="mb-3 text-sm text-paper-dim">Expected answer for “{created.scenario.title}”: <code className="font-mono text-paper">{JSON.stringify(created.scenario.expected)}</code></p>
            {created.drift.length === 0 ? (
              <p className="text-sm text-pass">The documentation agrees with your contract. Run an evaluation to check that agents can use it.</p>
            ) : (
              <ul className="space-y-2">
                {created.drift.map((d) => (
                  <li key={d.id} className="border border-ink-700 bg-ink-900 p-3 text-sm">
                    <div className="flex items-center gap-2"><Tag tone={d.kind === 'STALE' ? 'fail' : d.kind === 'AMBIGUOUS' ? 'amber' : 'infra'}>{d.kind}</Tag><span className="font-mono text-xs">{d.area} · {d.subject}</span></div>
                    <p className="mt-1 text-paper-dim">{d.message}</p>
                    {d.evidence[0] && <p className="mt-1 border-l-2 border-amber pl-2 font-mono text-[11px] text-mute">{d.evidence[0].page}:{d.evidence[0].startLine} · {d.evidence[0].quote}</p>}
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-4 flex flex-wrap gap-2">
              <Button variant="primary" onClick={() => nav(`/app/p/${created.workspaceId}/launch?version=${created.versionId}`)}>Run an evaluation</Button>
              <Button onClick={() => nav(`/app/p/${created.workspaceId}/experiment/new?version=${created.versionId}`)}>Test a sentence</Button>
              <Button onClick={() => nav(`/app/versions/${created.versionId}/repair`)}>Open Repair Studio</Button>
            </div>
          </Panel>
        </div>
      )}
    </>
  );
}
