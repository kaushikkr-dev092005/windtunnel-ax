import { useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import type { ExperimentResponse } from '@shared/experiment';
import { ExperimentView } from '../components/ExperimentView';
import { Button, ErrorBox, LinkButton, PageHeader, Spinner, Tag } from '../components/ui';
import { api, download } from '../lib/api';
import { useApi } from '../lib/hooks';
import { runUnits } from '../lib/runUnits';

/** Owner view: executes pending units, shows the experiment, and manages the public link. */
export function ExperimentRun() {
  const { experimentId } = useParams();
  const [sp] = useSearchParams();
  const exp = useApi<ExperimentResponse>(`/api/experiments/${experimentId}`, { pollMs: 2000, keepPolling: (d) => d.pendingUnits.length > 0 || d.replay.inProgress });
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [shareErr, setShareErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const started = useRef(false);

  const start = async () => {
    const units = exp.data?.pendingUnits ?? [];
    if (units.length === 0 || running) return;
    setRunning(true);
    setErrors([]);
    const errs = await runUnits(units, { pathFor: (u) => `/api/runs/${u.runId}/execute`, concurrency: exp.data?.experiment.limits.concurrency ?? 2, onProgress: (done, total) => setProgress({ done, total }) });
    setErrors(errs);
    setRunning(false);
    setProgress(null);
    exp.reload();
  };

  useEffect(() => {
    if (sp.get('autostart') === '1' && exp.data && !started.current && exp.data.pendingUnits.length > 0) {
      started.current = true;
      void start();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exp.data]);

  if (exp.loading) return <Spinner label="Opening experiment" />;
  if (exp.error && !exp.data) return <ErrorBox error={exp.error} onRetry={exp.reload} />;
  const d = exp.data as ExperimentResponse;
  const pending = d.pendingUnits.length;
  const link = d.shareToken ? `${window.location.origin}/x/${d.shareToken}` : null;

  const share = async () => {
    setShareErr(null);
    try {
      await api(`/api/experiments/${d.experiment.id}/publish`, { method: 'POST', body: {} });
      exp.reload();
    } catch (e) {
      setShareErr((e as Error).message);
    }
  };
  const unshare = async () => {
    await api(`/api/experiments/${d.experiment.id}/unpublish`, { method: 'POST', body: {} });
    exp.reload();
  };

  return (
    <>
      <PageHeader eyebrow={<>Experiment <Tag>{d.experiment.kind === 'sentence' ? 'test this sentence' : 'PR check'}</Tag></>} title={d.experiment.title}>
        {pending > 0 && !running && <Button variant="primary" onClick={() => void start()}>{`Run ${pending} unit${pending === 1 ? '' : 's'}`}</Button>}
        {running && progress && <span className="font-mono text-sm text-cyan">Running {progress.done}/{progress.total}…</span>}
        {pending === 0 && !running && d.experiment.kind === 'sentence' && <LinkButton to={nextSuspectPath(d)}>Test the next suspect</LinkButton>}
        <Button onClick={() => download(`/api/experiments/${d.experiment.id}/report.md`, 'windtunnel-report.md')}>Report (.md)</Button>
      </PageHeader>

      {errors.length > 0 && <div className="mb-4"><ErrorBox error={errors.join('\n')} /></div>}

      <div className="mb-6 border border-ink-700 bg-ink-850 p-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="font-mono text-[11px] uppercase tracking-[0.14em] text-mute">Public link</div>
          {link ? (
            <>
              <input readOnly aria-label="Public link" value={link} onFocus={(e) => e.currentTarget.select()} className="min-w-[280px] flex-1 border border-ink-600 bg-ink-900 px-3 py-1.5 font-mono text-xs text-paper" />
              <Button small onClick={() => void navigator.clipboard.writeText(link).then(() => setCopied(true))}>{copied ? 'Copied' : 'Copy'}</Button>
              <a className="font-mono text-xs text-cyan hover:underline" href={link} target="_blank" rel="noreferrer">Open as a visitor</a>
              <Button small variant="danger" onClick={() => void unshare()}>Stop sharing</Button>
            </>
          ) : (
            <>
              <span className="text-sm text-paper-dim">{pending > 0 ? 'Finish the run, then create a read-only link anyone can open without signing in.' : 'Create a read-only link anyone can open without signing in. Visitors can replay within a budget of ' + d.replay.budget + ' run(s).'}</span>
              <Button small variant="primary" disabled={pending > 0 || running || d.replay.inProgress} onClick={() => void share()}>Create public link</Button>
            </>
          )}
        </div>
        {shareErr && <p className="mt-2 text-xs text-fail" role="alert">{shareErr}</p>}
      </div>

      <ExperimentView data={d} mode="owner" onChanged={exp.reload} />
      <p className="mt-6 text-xs text-mute"><Link className="text-cyan hover:underline" to="/app">All projects</Link></p>
    </>
  );
}

/**
 * Opens "Test this sentence" on the edited documentation (docs vN+1) with the same models, task and attempts, so a
 * second experiment changes one more thing and stays comparable with the first.
 */
export function nextSuspectPath(d: ExperimentResponse): string {
  const q = new URLSearchParams({ version: d.experiment.headVersion.id, models: d.experiment.models.map((m) => m.key).join(','), scenario: d.experiment.scenarios[0]?.slug ?? '', attempts: String(d.experiment.attempts) });
  return `/app/p/${d.experiment.workspaceId}/experiment/new?${q.toString()}`;
}