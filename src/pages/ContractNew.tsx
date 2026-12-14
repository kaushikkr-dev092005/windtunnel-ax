import { useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, ErrorBox, Field, Panel, Tag, cx, inputCls } from '../components/ui';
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
  operations: Operation[];
  examplePaths: string[];
  name: string;
  spec: string;
  docs: string;
  docsName: string;
  exampleResponse: string;
  task: string;
  answerFields: { key: string; path: string }[];
  simInputs: Record<string, string>;
  intent?: Record<string, unknown>;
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
  const [intent, setIntent] = useState('');
  const [fixtures, setFixtures] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<ApiError | Error | null>(null);
  const [created, setCreated] = useState<Created | null>(null);

  const upload = useRef<HTMLInputElement>(null);
  const loadDemo = async () => {
    setBusy('demo');
    setError(null);
    try {
      const d = await api<Demo>('/api/public/demo/weather', { anonymous: true });
      setName(d.name);
      setSpec(d.spec);
      setDocs(d.docs);
      setExample(d.exampleResponse);
      setTask(d.task);
      setFields(d.answerFields);
      setSim(JSON.stringify(d.simInputs));
      setIntent(d.intent ? JSON.stringify(d.intent) : '');
      setCreated(null);
      setOps(d.operations);
      setPaths(d.examplePaths);
      setOperation(d.operation);
      setOverviewOpen(true);
      if (upload.current) upload.current.value = '';
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(null);
    }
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
      const parseOpt = (s: string, what: string): unknown => {
        if (!s.trim()) return undefined;
        try {
          return JSON.parse(s);
        } catch {
          throw new Error(`The ${what} must be valid JSON.`);
        }
      };
      setCreated(await api<Created>('/api/contracts', { method: 'POST', body: { name: name || undefined, spec, operation, docs, exampleResponse: example, task, answerFields: fields.filter((f) => f.key && f.path), simInputs, intent: parseOpt(intent, 'task intent'), fixtures: parseOpt(fixtures, 'fixture table') } }));
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(null);
    }
  };

  const op = ops?.find((o) => o.key === operation);
  const validJson = useMemo(() => {
    try { JSON.parse(example); return true; } catch { return false; }
  }, [example]);
  const mapped = fields.filter(f => f.key.trim() && f.path.trim());
  const missing = !spec.trim() ? 'Paste or upload an OpenAPI contract.' : !op ? 'Find and select a GET operation.' :
    docs.trim().length < 10 ? 'Add at least 10 characters of documentation.' : !validJson ? 'Enter a valid JSON sandbox response.' :
    task.trim().length < 10 ? 'Describe the task in at least 10 characters.' : !mapped.length ? 'Add an answer name and its response path.' : '';
  const [overviewOpen, setOverviewOpen] = useState(false);

  return (
    <>
      <header className="contract-hero">
        <div>
          <h1>Stress-test your <em>API docs.</em></h1>
          <p>Give agents your documentation, then check their requests and answers against your API contract.</p>
          <Button className="contract-example" disabled={busy !== null} onClick={loadDemo}>{busy === 'demo' ? 'Loading example…' : 'Load weather example'} <span aria-hidden>↗</span></Button>
        </div>
        <svg className="contract-art" aria-hidden="true" viewBox="0 0 270 170">
          <defs><linearGradient id="tile" x2="1" y2="1" gradientUnits="objectBoundingBox"><stop stopColor="#ffc876"/><stop offset="1" stopColor="#e9902c"/></linearGradient></defs>
          {[2,3,4,5,6,5,4,3,2].map((height, col) => Array.from({length: height}, (_, row) => (
            <rect key={col+'-'+row} x={10+col*27} y={159-(row+1)*25} width="26.5" height="24.5" rx="1.8"
              fill={col >= 3 && row < col-2 ? 'url(#tile)' : 'none'} stroke={col >= 3 && row < col-2 ? '#c88c43' : '#ad9d87'} strokeWidth=".7" />
          )))}
        </svg>
      </header>
      {error && <div className="mb-4"><ErrorBox error={error} /></div>}

      <div className="contract-layout">
        <aside className="test-overview" aria-label="Test overview">
          <h2>Test overview</h2>
          <button type="button" className="overview-toggle" aria-expanded={overviewOpen} aria-controls="overview-body" onClick={() => setOverviewOpen(!overviewOpen)}>Test overview <span aria-hidden>{overviewOpen ? '−' : '+'}</span></button>
          <div id="overview-body" data-open={overviewOpen}>
            <h3>Agent sees</h3>
            <dl>
              <dt>Documentation</dt><dd>{docs.trim() ? `${docs.trim().length} characters${docs.trim().length < 10 ? ' · minimum 10' : ''}` : 'No passage yet'}</dd>
              <dt>Task</dt><dd>{task.trim() || 'No task yet'}</dd>
            </dl>
            <h3>Used to check the run</h3>
            <dl>
              <dt>API contract</dt><dd>{!spec.trim() ? 'No contract yet' : op ? name.trim() || 'OpenAPI contract inspected' : 'Awaiting operation selection'}</dd>
              <dt>GET operation</dt><dd><code>{op?.key ?? 'None selected'}</code></dd>
              <dt>Sandbox response</dt><dd>{!example.trim() ? 'No response yet' : validJson ? 'Valid JSON' : 'Invalid JSON'}</dd>
              <dt>Expected answer fields</dt><dd>{mapped.length ? mapped.map((f,i) => <code key={i}>{f.key} → {f.path}</code>) : 'No mappings yet'}</dd>
            </dl>
          </div>
        </aside>
        <fieldset className="contract-form" disabled={busy !== null}>
          <Panel title="API contract">
            <Field label="API name (optional)"><input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} maxLength={200} /></Field>
            <div className="mt-3">
              <Field label="OpenAPI JSON or YAML" hint="Paste JSON or YAML, or upload a file up to 1 MB.">
                <textarea className={cx(inputCls, 'h-56 font-mono text-xs')} value={spec} onChange={(e) => { setSpec(e.target.value); setOps(null); setPaths([]); if (upload.current) upload.current.value = ''; }} spellCheck={false} aria-label="OpenAPI file" />
              </Field>
            </div>
            <input ref={upload} type="file" accept=".json,.yaml,.yml" aria-label="Upload OpenAPI file" className="mt-2 text-xs text-paper-dim" onChange={async (e) => { const f = e.target.files?.[0]; if (!f) return;
              if (f.size > 1_000_000) { setError(new Error('Choose an OpenAPI file of 1 MB or less.')); e.target.value = ''; return; }
              try { setSpec(await f.text()); setOps(null); setPaths([]); setError(null); } catch { setError(new Error('Could not read this file.')); } }} />
            <div className="mt-3"><Button onClick={inspect} disabled={!spec.trim() || busy !== null}>{busy === 'inspect' ? 'Reading…' : 'Find GET operations'}</Button></div>
            {ops && (
              <div className="mt-4">
                <div className="mb-1 font-mono text-[11px] uppercase tracking-[0.12em] text-mute">Select one GET operation</div>
                <ul className="space-y-2" role="radiogroup" aria-label="GET operation">
                  {ops.map((o) => (
                    <li key={o.key}>
                      <label className={cx('flex cursor-pointer items-start gap-3 border p-3', operation === o.key ? 'border-cyan/60 bg-cyan/5' : 'border-ink-700 bg-ink-900')}>
                        <input type="radio" name="op" checked={operation === o.key} onChange={() => setOperation(o.key)} className="mt-1 accent-cyan" />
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
          <Panel title="Documentation agents read">
            <Field label="Markdown or llms.txt text" hint="Agents use this passage to decide which requests to make.">
              <textarea className={cx(inputCls, 'h-56 font-mono text-xs')} value={docs} onChange={(e) => setDocs(e.target.value)} spellCheck={false} aria-label="Documentation snippet" />
            </Field>
          </Panel>

          <Panel title="Sandbox response">
            <Field label="JSON the sandbox returns for a valid request" hint="The sandbox replays this exactly. Answers are checked against values inside it.">
              <textarea className={cx(inputCls, 'h-44 font-mono text-xs')} value={example} onChange={(e) => setExample(e.target.value)} onBlur={() => example.trim() && spec.trim() && void refreshPaths()} spellCheck={false} aria-label="Example response" />
            </Field>
          </Panel>
          <Panel title="Task and expected answer">
            <Field label="Task (given verbatim to every agent)">
              <textarea className={cx(inputCls, 'h-24')} value={task} onChange={(e) => setTask(e.target.value)} aria-label="Task" />
            </Field>
            <div className="mt-4 mb-1 font-mono text-[11px] uppercase tracking-[0.12em] text-mute">Answer fields (value path inside the example response)</div>
            {fields.map((f, i) => (
              <div key={i} className="mb-2 grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] gap-2">
                <input className={inputCls} placeholder="name" aria-label={`Answer field ${i + 1} name`} value={f.key} onChange={(e) => setFields(fields.map((x, k) => (k === i ? { ...x, key: e.target.value } : x)))} />
                <input className={cx(inputCls, "font-mono")} list="paths" placeholder="current.temp" aria-label={`Answer field ${i + 1} path`} value={f.path} onChange={(e) => setFields(fields.map((x, k) => (k === i ? { ...x, path: e.target.value } : x)))} />
                <Button small disabled={fields.length === 1} onClick={() => setFields(fields.filter((_, k) => k !== i))} aria-label={`Remove answer field ${i + 1}`}>×</Button>
              </div>
            ))}
            <datalist id="paths">{paths.map((p) => <option key={p} value={p} />)}</datalist>
            <Button small onClick={() => setFields([...fields, { key: '', path: '' }])} disabled={fields.length >= 8}>Add field</Button>
            <div className="mt-4">
              <Field label="Simulation inputs (optional JSON)" hint="Parameter values the SIMULATED scripted agent should use, for example {&quot;city&quot;:&quot;Lisbon&quot;}. Live models read the task text instead.">
                <input className={cx(inputCls, 'font-mono text-xs')} value={sim} onChange={(e) => setSim(e.target.value)} aria-label="Simulation inputs" />
              </Field>
            </div>
            <div className="mt-4">
              <Field label="Task intent (JSON, recommended)" hint='Which request satisfies the task, kept separate from the simulation hints and never shown to agents. Without it results are labelled unverifiable. Example: {"path":{"city":{"equals":"Lisbon","caseInsensitive":true}},"query":{"units":{"equals":"metric"},"days":{"equals":"3"}}}'>
                <textarea className={cx(inputCls, 'font-mono text-xs')} rows={3} value={intent} onChange={(e) => setIntent(e.target.value)} aria-label="Task intent" />
              </Field>
            </div>
            <div className="mt-4">
              <Field label="Response fixtures (optional JSON)" hint='Deterministic responses keyed by request inputs, e.g. {"keys":["city","units","days"],"entries":[{"match":{"city":"Paris","units":"metric","days":"3"},"response":{...}}]}. Without fixtures every valid request receives the example response, and that limit is labelled.'>
                <textarea className={cx(inputCls, 'font-mono text-xs')} rows={3} value={fixtures} onChange={(e) => setFixtures(e.target.value)} aria-label="Response fixtures" />
              </Field>
            </div>
          </Panel>
          <p id="create-guidance" className="create-guidance">{missing}</p>
          <Button variant="primary" className="w-full" disabled={!!missing || busy !== null} aria-describedby="create-guidance" onClick={create}>{busy === 'create' ? 'Creating…' : 'Create project with this contract'}</Button>
        </fieldset>
      </div>

      <p className="contract-case"><a href="/case-studies/postal-lookup.html">Read the Zippopotam.us postal lookup case study ↗</a></p>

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
