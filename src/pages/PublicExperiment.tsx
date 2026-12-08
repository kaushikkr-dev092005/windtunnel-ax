import { Link, useParams } from 'react-router-dom';
import type { ExperimentResponse } from '@shared/experiment';
import { ExperimentView } from '../components/ExperimentView';
import { Logo } from '../components/Shell';
import { ErrorBox, Spinner } from '../components/ui';
import { useApi } from '../lib/hooks';

/** Public, read-only experiment page. Needs no admin token and calls only /api/public/*. */
export function PublicExperiment() {
  const { token } = useParams();
  const exp = useApi<ExperimentResponse>(`/api/public/experiments/${token}`, { anonymous: true, pollMs: 2500, keepPolling: (d) => d.pendingUnits.length > 0 || d.replay.inProgress });
  return (
    <div className="grid-bg min-h-full">
      <header className="mx-auto flex max-w-[1200px] items-center justify-between px-6 py-5">
        <Link to="/" aria-label="WindTunnel AX home"><Logo /></Link>
        <span className="font-mono text-[11px] uppercase tracking-[0.16em] text-mute">Shared experiment · read-only</span>
      </header>
      <main className="mx-auto max-w-[1200px] px-6 pb-16">
        {exp.loading ? (
          <Spinner label="Loading recorded experiment" />
        ) : exp.error && !exp.data ? (
          <div className="mx-auto max-w-xl pt-10">
            <ErrorBox error={exp.error} />
            <p className="mt-3 text-sm text-mute">The link may have been revoked, or it may be mistyped.</p>
          </div>
        ) : exp.data ? (
          <>
            <div className="mb-6 border-b border-ink-700 pb-5">
              <div className="mb-2 font-mono text-[11px] uppercase tracking-[0.2em] text-cyan">Same task · same fixtures · same models · one changed sentence</div>
              <h1 className="max-w-4xl text-3xl font-semibold leading-tight tracking-tight">{exp.data.experiment.title}</h1>
              <p className="mt-2 max-w-3xl text-sm text-paper-dim">
                Two coding agents were given the documentation before and after the change and asked to complete the same API task against a deterministic sandbox. Every request below is a recorded execution, judged by contract checks rather than by another model.
              </p>
            </div>
            <ExperimentView data={exp.data} mode="public" token={token} onChanged={exp.reload} />
          </>
        ) : null}
      </main>
    </div>
  );
}
