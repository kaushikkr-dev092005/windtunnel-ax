import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { Button, ErrorBox, LinkButton, ModeBadge, OutcomeTag, PageHeader, Panel, Spinner, Tag, cx } from '../components/ui';
import { api, streamSse, ApiError } from '../lib/api';
import { MODEL_LABELS, MODEL_ORDER, ms, num, pct } from '../lib/format';
import { useApi, useNow } from '../lib/hooks';
import type { ModelRunRow, Outcome, RunDetail, RunEvent, UnitRow } from '../lib/types';

type StreamEvent = RunEvent | { type: 'error'; code: string; message: string } | { type: 'done' };

interface Live {
  scenario: string | null;
  startedAt: number | null;
  requests: number;
  inTok: number;
  outTok: number;
  last: string;
  lastOutcome: { scenario: string; outcome: Outcome } | null;
}
interface LogLine {
  at: string;
  model: string;
  text: string;
  tone: 'neutral' | 'pass' | 'fail' | 'amber' | 'infra';
}

const ACTIVE = (s: string) => s === 'QUEUED' || s === 'RUNNING';

export function ControlRoom() {
  const { runId } = useParams();
  const [sp] = useSearchParams();
  const detail = useApi<RunDetail>(`/api/runs/${runId}`, { pollMs: 1500, keepPolling: (d) => ACTIVE(d.run.status) });
  const [live, setLive] = useState<Record<string, Live>>({});
  const [log, setLog] = useState<LogLine[]>([]);
  const [running, setRunning] = useState(false);
  const [err, setErr] = useState<ApiError | Error | null>(null);
  const aborts = useRef<AbortController[]>([]);
  const started = useRef(false);
  const now = useNow(500, running || Boolean(detail.data && ACTIVE(detail.data.run.status)));

  const push = useCallback((l: LogLine) => setLog((cur) => [...cur.slice(-299), l]), []);

  const onEvent = useCallback(
    (e: StreamEvent) => {
      const t = new Date().toLocaleTimeString([], { hour12: false });
      if (e.type === 'unit_started') {
        setLive((c) => ({ ...c, [e.modelKey]: { scenario: e.scenario, startedAt: Date.now(), requests: 0, inTok: 0, outTok: 0, last: 'started', lastOutcome: c[e.modelKey]?.lastOutcome ?? null } }));
        push({ at: t, model: e.modelKey, text: `started ${e.scenario}`, tone: 'neutral' });
      } else if (e.type === 'model_turn') {
        setLive((c) => {
          const cur = c[e.modelKey];
          return cur ? { ...c, [e.modelKey]: { ...cur, inTok: cur.inTok + e.inputTokens, outTok: cur.outTok + e.outputTokens } } : c;
        });
      } else if (e.type === 'tool_call') {
        const k = e.call;
        const line = k.tool === 'http_request' ? `${k.method} ${k.url?.replace('https://sandbox.acmepay.dev', '')} → ${k.statusCode || 'blocked'}${k.violations.length ? ` (${k.violations.map((v) => v.code).join(', ')})` : ''}` : `${k.tool}`;
        setLive((c) => {
          const cur = c[e.modelKey];
          return cur ? { ...c, [e.modelKey]: { ...cur, requests: cur.requests + (k.tool === 'http_request' ? 1 : 0), last: line } } : c;
        });
        push({ at: t, model: e.modelKey, text: `${e.scenario} · ${line}`, tone: k.violations.length ? 'fail' : (k.statusCode ?? 0) >= 400 ? 'amber' : 'neutral' });
      } else if (e.type === 'unit_finished') {
        setLive((c) => {
          const cur = c[e.modelKey];
          return cur ? { ...c, [e.modelKey]: { ...cur, scenario: null, startedAt: null, lastOutcome: { scenario: e.scenario, outcome: e.outcome } } } : c;
        });
        push({ at: t, model: e.modelKey, text: `${e.scenario} → ${e.outcome}${e.error ? ` · ${e.error}` : ''} (${ms(e.latencyMs)})`, tone: e.outcome === 'PASS' ? 'pass' : e.outcome === 'INFRA_FAILURE' ? 'infra' : e.outcome === 'FAIL' ? 'fail' : 'amber' });
        detail.reload();
      } else if (e.type === 'run_finished') {
        push({ at: t, model: 'run', text: `run ${e.status}`, tone: 'pass' });
        detail.reload();
      } else if (e.type === 'error') {
        push({ at: t, model: 'server', text: `${e.code}: ${e.message}`, tone: 'fail' });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [push],
  );

  const start = useCallback(async () => {
    const d = detail.data;
    if (!d || running) return;
    const pendingKeys = new Set(d.units.filter((u) => u.status === 'PENDING').map((u) => `${u.model_run_id}|${u.scenario}`));
    const queue = d.run.execution_order.filter((u) => pendingKeys.has(`${u.modelRunId}|${u.scenario}`));
    if (queue.length === 0) return;
    setRunning(true);
    setErr(null);
    const workers = Math.max(1, d.run.config.limits.concurrency);
    const next = () => queue.shift();
    const worker = async () => {
      for (let u = next(); u; u = next()) {
        const ctl = new AbortController();
        aborts.current.push(ctl);
        try {
          await streamSse<StreamEvent>(`/api/runs/${d.run.id}/execute`, { modelRunId: u.modelRunId, scenario: u.scenario }, onEvent, ctl.signal);
        } catch (e) {
          if ((e as Error).name === 'AbortError') return;
          const ae = e as ApiError;
          if (ae.code === 'RUN_CANCELLED' || ae.code === 'RUN_FINISHED') return;
          if (ae.code !== 'UNIT_ALREADY_CLAIMED') push({ at: new Date().toLocaleTimeString(), model: u.modelKey, text: `${u.scenario}: ${ae.message}`, tone: 'fail' });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(workers, queue.length) }, worker));
    setRunning(false);
    detail.reload();
  }, [detail, onEvent, push, running]);

  // Start automatically only when the user just created the run (explicit action on the previous screen).
  useEffect(() => {
    if (sp.get('autostart') === '1' && detail.data && !started.current && ACTIVE(detail.data.run.status) && detail.data.units.some((u) => u.status === 'PENDING')) {
      started.current = true;
      void start();
    }
  }, [sp, detail.data, start]);

  const cancel = async () => {
    try {
      await api(`/api/runs/${runId}/cancel`, { method: 'POST', body: {} });
      aborts.current.forEach((a) => a.abort());
      push({ at: new Date().toLocaleTimeString(), model: 'run', text: 'cancellation requested', tone: 'amber' });
      detail.reload();
    } catch (e) {
      setErr(e as Error);
    }
  };

  useEffect(() => () => aborts.current.forEach((a) => a.abort()), []);

  const d = detail.data;
  const lanes = useMemo(() => {
    if (!d) return [];
    return [...d.modelRuns].sort((a, b) => MODEL_ORDER.indexOf(a.model_key) - MODEL_ORDER.indexOf(b.model_key));
  }, [d]);

  if (detail.loading) return <Spinner label="Opening control room" />;
  if (detail.error && !d) return <ErrorBox error={detail.error} onRetry={detail.reload} />;
  if (!d) return null;

  const total = d.units.length;
  const done = d.units.filter((u) => u.status === 'DONE').length;
  const pending = d.units.filter((u) => u.status === 'PENDING').length;
  const active = ACTIVE(d.run.status);

  return (
    <>
      <PageHeader eyebrow={<>Wind tunnel control room <ModeBadge label={d.run.label} /></>} title={`Run ${d.run.id.slice(0, 8)} · ${d.run.status.toLowerCase()}`}>
        {active && pending > 0 && !running && <Button variant="primary" onClick={() => void start()}>{done > 0 ? 'Resume execution' : 'Start execution'}</Button>}
        {active && <Button variant="danger" onClick={cancel}>Cancel run</Button>}
        {!active && <LinkButton to={`/app/runs/${d.run.id}`} variant="primary">Open results</LinkButton>}
      </PageHeader>

      {d.run.label !== 'LIVE' && (
        <p className="mb-4 border border-amber/40 bg-amber/5 p-3 text-sm text-amber">
          {d.run.label === 'SIMULATED' ? 'SIMULATED run: no language model is involved. A scripted documentation-follower makes real requests to the sandbox.' : 'MIXED run: some lanes are live models, some are simulated or unavailable. Each lane is labelled.'}
        </p>
      )}
      {err && <div className="mb-4"><ErrorBox error={err} /></div>}

      <div className="mb-5 flex items-center gap-4">
        <div className="h-1.5 flex-1 bg-ink-700" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}>
          <div className={cx('h-full bg-cyan transition-all', active && running && 'wt-sweep')} style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
        </div>
        <span className="font-mono text-xs text-paper-dim">{done}/{total} units · {d.run.aggregates ? `${pct(d.run.aggregates.successRate)} task success` : 'in progress'}</span>
      </div>

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {lanes.map((m) => (
          <Lane key={m.id} model={m} units={d.units.filter((u) => u.model_run_id === m.id)} live={live[m.model_key]} now={now} runId={d.run.id} running={running} />
        ))}
      </div>

      <div className="mt-6">
        <Panel title="Event stream (persisted run events only)" pad={false}>
          <div className="max-h-72 overflow-y-auto p-3 font-mono text-xs leading-relaxed" aria-live="polite">
            {log.length === 0 ? (
              <div className="text-mute">No events in this session yet. Events appear here as the server executes units. {detail.data && d.units.some((u) => u.status === 'DONE') && <Link className="text-cyan" to={`/app/runs/${d.run.id}`}>Open results</Link>}</div>
            ) : (
              log.map((l, i) => (
                <div key={i} className={cx(l.tone === 'pass' && 'text-pass', l.tone === 'fail' && 'text-fail', l.tone === 'amber' && 'text-amber', l.tone === 'infra' && 'text-infra', l.tone === 'neutral' && 'text-paper-dim')}>
                  <span className="text-mute">{l.at}</span> <span className="text-paper">{l.model.padEnd(12)}</span> {l.text}
                </div>
              ))
            )}
          </div>
        </Panel>
      </div>
    </>
  );
}

function Lane({ model: m, units, live, now, runId, running }: { model: ModelRunRow; units: UnitRow[]; live?: Live; now: number; runId: string; running: boolean }) {
  const unavailable = m.status === 'UNAVAILABLE';
  const done = units.filter((u) => u.status === 'DONE');
  const current = units.find((u) => u.status === 'RUNNING');
  const lastDone = [...done].sort((a, b) => +new Date(b.completed_at ?? 0) - +new Date(a.completed_at ?? 0))[0];
  const requests = done.reduce((n, u) => n + u.request_count, 0) + (live?.scenario ? live.requests : 0);
  const inTok = done.reduce((n, u) => n + u.input_tokens, 0) + (live?.scenario ? live.inTok : 0);
  const outTok = done.reduce((n, u) => n + u.output_tokens, 0) + (live?.scenario ? live.outTok : 0);
  const runtime = done.reduce((n, u) => n + u.latency_ms, 0) + (live?.startedAt ? now - live.startedAt : 0);
  const passed = done.filter((u) => u.outcome === 'PASS').length;
  const state = unavailable ? 'UNAVAILABLE' : current || live?.scenario ? 'RUNNING' : done.length === units.length ? 'DONE' : running ? 'QUEUED' : 'WAITING';
  const label = MODEL_LABELS[m.model_key];
  const result: UnitRow | undefined = lastDone;

  return (
    <article className={cx('border bg-ink-850', state === 'RUNNING' ? 'border-cyan/60' : 'border-ink-700', unavailable && 'opacity-70')}>
      <header className="flex items-start justify-between gap-2 border-b border-ink-700 px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="text-base font-semibold">{label?.name ?? m.model_key}</h3>
            <ModeBadge label={m.execution_mode} />
          </div>
          <div className="truncate font-mono text-[11px] text-mute">{m.provider}</div>
          <div className="truncate font-mono text-[11px] text-paper-dim" title={m.model_id}>{m.model_id}</div>
        </div>
        <Tag tone={state === 'RUNNING' ? 'cyan' : state === 'DONE' ? 'pass' : state === 'UNAVAILABLE' ? 'infra' : 'neutral'}>
          {state === 'RUNNING' && <span className="wt-live-dot mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-cyan" />}
          {state.toLowerCase()}
        </Tag>
      </header>
      {unavailable ? (
        <div className="p-4 text-sm text-mute">
          <p className="font-medium text-infra">Not run: model unavailable</p>
          <p className="mt-1 text-xs">{m.unavailable_reason}</p>
        </div>
      ) : (
        <div className="space-y-3 p-4">
          <div className="h-1 bg-ink-700">
            <div className="h-full bg-cyan" style={{ width: `${units.length ? (done.length / units.length) * 100 : 0}%` }} />
          </div>
          <dl className="grid grid-cols-3 gap-2 font-mono text-xs">
            <div><dt className="text-[10px] uppercase tracking-wider text-mute">Scenario</dt><dd className="truncate text-paper">{live?.scenario ?? current?.scenario ?? '—'}</dd></div>
            <div><dt className="text-[10px] uppercase tracking-wider text-mute">Requests</dt><dd className="text-paper">{requests}</dd></div>
            <div><dt className="text-[10px] uppercase tracking-wider text-mute">Runtime</dt><dd className="text-paper">{ms(runtime)}</dd></div>
            <div><dt className="text-[10px] uppercase tracking-wider text-mute">Tokens in</dt><dd className="text-paper">{m.execution_mode === 'SIMULATED' ? 'n/a' : num(inTok)}</dd></div>
            <div><dt className="text-[10px] uppercase tracking-wider text-mute">Tokens out</dt><dd className="text-paper">{m.execution_mode === 'SIMULATED' ? 'n/a' : num(outTok)}</dd></div>
            <div><dt className="text-[10px] uppercase tracking-wider text-mute">Passed</dt><dd className="text-paper">{passed}/{units.length}</dd></div>
          </dl>
          <div className="min-h-[2.5rem] border-t border-ink-700 pt-2">
            <div className="font-mono text-[10px] uppercase tracking-wider text-mute">{live?.scenario ? 'Latest call' : 'Current result'}</div>
            {live?.scenario ? (
              <div className="truncate font-mono text-xs text-paper-dim" title={live.last}>{live.last}</div>
            ) : result ? (
              <div className="flex items-center gap-2">
                <OutcomeTag outcome={result.outcome} />
                <span className="truncate font-mono text-xs text-paper-dim">{result.scenario}</span>
                <Link className="ml-auto font-mono text-xs text-cyan hover:underline" to={`/app/runs/${runId}/investigate/${result.id}`}>trace</Link>
              </div>
            ) : (
              <div className="font-mono text-xs text-mute">{running ? 'queued' : 'waiting to start'}</div>
            )}
          </div>
        </div>
      )}
    </article>
  );
}
