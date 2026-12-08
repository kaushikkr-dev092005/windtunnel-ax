import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import type { ExperimentResponse } from '@shared/experiment';
import { DiffView } from '../components/DiffView';
import { ExperimentView } from '../components/ExperimentView';
import { Logo } from '../components/Shell';
import { Button, ErrorBox, ModeBadge, Panel, Spinner, Tag } from '../components/ui';
import { api, ApiError } from '../lib/api';
import { useApi } from '../lib/hooks';
import { runUnits } from '../lib/runUnits';
import type { DriftItem } from '../lib/types';
import { nextSuspect, suggestReplacement } from '../lib/suggest';

interface Trial {
  token: string;
  expiresAt: string;
  label: 'SIMULATED';
  note: string;
  version: { id: string; pages: { name: string; content: string }[]; parsed: { drift: DriftItem[] } };
  attempts: number;
  models: string[];
  experiments: { id: string; title: string }[];
}

/** `/try`: creates a private, simulated copy for this visitor and moves to `/try/:token`. */
export function TryStart() {
  const nav = useNavigate();
  const [error, setError] = useState<ApiError | null>(null);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    api<{ token: string }>('/api/public/trials', { method: 'POST', body: {}, anonymous: true })
      .then((r) => nav(`/try/${r.token}`, { replace: true }))
      .catch((e: unknown) => setError(e instanceof ApiError ? e : new ApiError(0, 'NETWORK', (e as Error).message)));
  }, [nav]);
  return (
    <TryFrame>
      {error ? (
        <div className="mx-auto max-w-xl pt-10">
          <ErrorBox error={error} />
          <p className="mt-3 text-sm text-mute">You can still read the recorded experiment from the <Link className="text-cyan hover:underline" to="/">home page</Link>.</p>
        </div>
      ) : (
        <Spinner label="Preparing your private copy" />
      )}
    </TryFrame>
  );
}

function TryFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid-bg min-h-full">
      <header className="mx-auto flex max-w-[1200px] items-center justify-between px-6 py-5">
        <Link to="/" aria-label="WindTunnel AX home"><Logo /></Link>
        <span className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.16em] text-mute"><ModeBadge label="SIMULATED" /> Try your own edit</span>
      </header>
      <main className="mx-auto max-w-[1200px] px-6 pb-16">{children}</main>
    </div>
  );
}

/** `/try/:token`: edit one sentence in a private copy and run two scripted agents against both versions. */
export function TryExperiment() {
  const { token } = useParams();
  const [sp, setSp] = useSearchParams();
  const experimentId = sp.get('e');
  const trial = useApi<Trial>(`/api/public/trials/${token}`, { anonymous: true });
  const exp = useApi<ExperimentResponse>(experimentId ? `/api/public/trials/${token}/experiments/${experimentId}` : null, {
    anonymous: true,
    pollMs: 2000,
    keepPolling: (d) => d.pendingUnits.length > 0,
  });
  const [replacement, setReplacement] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const executing = useRef<string | null>(null);

  // The sentence to edit: the first stale endpoint example the parser found, expanded to its whole code block.
  const target = useMemo(() => {
    const v = trial.data?.version;
    if (!v) return null;
    const page = v.pages[0];
    if (!page) return null;
    const lines = page.content.split('\n');
    const s = nextSuspect(v.parsed.drift, page.name, lines);
    const [startLine, endLine] = s ? [s.startLine, s.endLine] : ([1, 1] as [number, number]);
    const original = lines.slice(startLine - 1, endLine).join('\n');
    const suggestion = s ? suggestReplacement(original, s.drift) : original;
    return { page: page.name, startLine, endLine, original, suggestion, lines };
  }, [trial.data]);

  useEffect(() => {
    if (target && replacement === '') setReplacement(target.suggestion);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);
  useEffect(() => {
    if (!target || experimentId) return;
    areaRef.current?.focus({ preventScroll: false });
  }, [target, experimentId]);

  const execute = async (d: ExperimentResponse) => {
    if (d.pendingUnits.length === 0 || executing.current === d.experiment.id) return;
    executing.current = d.experiment.id;
    setBusy(true);
    const errs = await runUnits(d.pendingUnits, {
      pathFor: () => `/api/public/trials/${token}/experiments/${d.experiment.id}/execute`,
      anonymous: true,
      concurrency: 3,
      onProgress: (done, total) => setProgress({ done, total }),
    });
    if (errs.length) setError(errs.join(' | '));
    executing.current = null;
    setBusy(false);
    setProgress(null);
    exp.reload();
  };

  // Resume if the visitor reloads in the middle of a run.
  useEffect(() => {
    if (exp.data && exp.data.pendingUnits.length > 0 && !busy) void execute(exp.data);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exp.data?.experiment.id]);

  const unchanged = target ? replacement === target.original : true;
  const run = async () => {
    if (!target) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ id: string }>(`/api/public/trials/${token}/experiments`, { method: 'POST', anonymous: true, body: { page: target.page, startLine: target.startLine, endLine: target.endLine, replacement } });
      const view = await api<ExperimentResponse>(`/api/public/trials/${token}/experiments/${r.id}`, { anonymous: true });
      setSp({ e: r.id }, { replace: false });
      exp.setData(view);
      setBusy(false);
      await execute(view);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  if (trial.loading) return <TryFrame><Spinner label="Opening your private copy" /></TryFrame>;
  if (trial.error || !trial.data || !target) {
    return (
      <TryFrame>
        <div className="mx-auto max-w-xl pt-10">
          {trial.error && <ErrorBox error={trial.error} />}
          <p className="mt-3 text-sm text-mute">Trials last 24 hours. <Link className="text-cyan hover:underline" to="/try">Start a new one</Link> or <Link className="text-cyan hover:underline" to="/">return to the home page</Link>.</p>
        </div>
      </TryFrame>
    );
  }

  const showResult = Boolean(experimentId && exp.data);
  return (
    <TryFrame>
      <div className="mb-6 border-b border-ink-700 pb-5">
        <div className="mb-2 flex flex-wrap items-center gap-2 font-mono text-[11px] uppercase tracking-[0.2em] text-cyan">
          Try your own edit <Tag tone="infra">Simulated</Tag>
        </div>
        <h1 className="max-w-4xl text-3xl font-semibold leading-tight tracking-tight">Change one sentence, then watch two agents use the old and the new documentation.</h1>
        <p className="mt-2 max-w-3xl text-sm text-paper-dim">
          This is your private copy of the sample documentation. The two agents are <b className="text-paper">scripted</b>, not language models, so nothing here costs money and every run is repeatable.
          The sandbox records each request and checks it against the API contract. Your edits are visible only through this page&apos;s address and are deleted after 24 hours.
        </p>
      </div>

      <section aria-labelledby="try-edit-h" className="mb-8">
        <Panel title={<span id="try-edit-h">1. Edit the sentence</span>} aside={<span className="font-mono text-[11px] text-mute">{target.page}:{target.startLine}{target.endLine !== target.startLine ? `–${target.endLine}` : ''}</span>}>
          <div className="grid gap-4 lg:grid-cols-2">
            <div>
              <div className="mb-1 font-mono text-[11px] uppercase tracking-wider text-mute">Original</div>
              <pre className="max-h-[40vh] overflow-auto border border-ink-700 bg-ink-900 p-3 font-mono text-xs leading-relaxed text-paper-dim">{target.original}</pre>
            </div>
            <div>
              <label htmlFor="try-sentence" className="mb-1 block font-mono text-[11px] uppercase tracking-wider text-mute">Your replacement</label>
              <textarea
                id="try-sentence"
                ref={areaRef}
                value={replacement}
                onChange={(e) => setReplacement(e.target.value)}
                spellCheck={false}
                rows={Math.min(14, Math.max(5, target.original.split('\n').length + 1))}
                className="w-full resize-y border border-ink-600 bg-ink-900 p-3 font-mono text-xs leading-relaxed text-paper focus:border-cyan focus:outline-none"
              />
            </div>
          </div>
          {!unchanged && <div className="mt-3"><DiffView before={target.original} after={replacement} context={2} maxHeight="max-h-[30vh]" /></div>}
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Button variant="primary" onClick={() => void run()} disabled={busy || unchanged || replacement.trim() === ''}>
              {busy ? (progress ? `Running ${progress.done}/${progress.total}…` : 'Starting…') : 'Run both agents on both versions'}
            </Button>
            <Button onClick={() => setReplacement(target.suggestion)} disabled={busy || replacement === target.suggestion}>Use the suggested fix</Button>
            <span className="text-xs text-mute">{trial.data.attempts} attempts × {trial.data.models.length} scripted agents × 2 versions = {trial.data.attempts * trial.data.models.length * 2} runs, all against the local sandbox.</span>
          </div>
          {unchanged && <p className="mt-2 text-xs text-mute">Edit the replacement first. An identical sentence leaves nothing to compare.</p>}
          {error && <div className="mt-3"><ErrorBox error={error} /></div>}
        </Panel>
      </section>

      {showResult && exp.data ? (
        <section aria-labelledby="try-result-h">
          <h2 id="try-result-h" className="mb-3 font-mono text-[11px] uppercase tracking-[0.2em] text-cyan">2. What the agents did</h2>
          <ExperimentView data={exp.data} mode="trial" onChanged={exp.reload} />
        </section>
      ) : experimentId && exp.loading ? (
        <Spinner label="Loading your experiment" />
      ) : null}
    </TryFrame>
  );
}
