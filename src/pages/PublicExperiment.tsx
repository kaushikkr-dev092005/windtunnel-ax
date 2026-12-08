import { Link, useParams } from 'react-router-dom';
import { experimentIntro, type ExperimentResponse } from '@shared/experiment';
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
              <div className="mb-2 font-mono text-[11px] uppercase tracking-[0.2em] text-cyan">Recorded experiment</div>
              <h1 className="max-w-4xl text-3xl font-semibold leading-tight tracking-tight">{exp.data.experiment.title}</h1>
              <p className="mt-2 max-w-3xl text-sm text-paper-dim">
                {experimentIntro(exp.data.experiment)} The sandbox recorded each request and checked it against the API contract.
              </p>
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <Link to="/try" className="inline-block border border-cyan bg-cyan/10 px-4 py-2 font-mono text-xs uppercase tracking-wider text-cyan hover:bg-cyan/20">Try your own edit with the scripted agents</Link>
                <span className="text-xs text-mute">Simulated: scripted agents, not language models. A private copy for you, no sign-in, no cost.</span>
              </div>
            </div>
            <ExperimentView data={exp.data} mode="public" token={token} onChanged={exp.reload} />
          </>
        ) : null}
      </main>
    </div>
  );
}
