import { useEffect, useMemo, useState } from 'react';
import { attemptsText, observedScore, isLimitedEvidence, thinEvidence, verdictTitle, type ExperimentResponse, type ExperimentRow, type Verdict } from '@shared/experiment';
import { prEvidence } from '@shared/prEvidence';
import { DiffView } from './DiffView';
import { DivergencePanel } from './DivergencePanel';
import { Button, ModeBadge, Panel, Tag, cx } from './ui';
import { api, ApiError } from '../lib/api';
import { MODEL_LABELS, when } from '../lib/format';
import { runUnits, type Unit } from '../lib/runUnits';

const VERDICT: Record<Verdict, { text: string; tone: 'pass' | 'fail' | 'amber' | 'neutral' | 'infra' }> = {
  IMPROVED: { text: 'Improved', tone: 'pass' },
  REGRESSED: { text: 'Regressed', tone: 'fail' },
  NO_DIFFERENCE: { text: 'No difference', tone: 'neutral' },
  MIXED: { text: 'Mixed', tone: 'amber' },
  INCONCLUSIVE: { text: 'Inconclusive', tone: 'infra' },
};

function headline(d: ExperimentResponse): string {
  const lines = d.rows.map((r) => {
    const name = MODEL_LABELS[r.modelKey]?.name ?? r.modelKey;
    const who = d.experiment.kind === 'pr' ? `${name} on “${r.scenarioTitle}”` : name;
    const score = r.pairs ? observedScore(r) : 'No matched, completed attempts';
    return `${who}: ${score} · ${r.excludedPairs} excluded attempt pair${r.excludedPairs === 1 ? '' : 's'}`;
  });
  return lines.join(' · ');
}

function Summary({ d }: { d: ExperimentResponse }) {
  const limited = isLimitedEvidence(d.rows);
  const v = limited ? { text: 'Limited evidence', tone: 'neutral' as const } : VERDICT[d.overall];
  const pairs = d.rows.reduce((n, r) => n + r.pairs, 0);
  const identical = d.rows.reduce((n, r) => n + r.identicalPairs, 0);
  return (
    <div className={cx('border p-4', d.overall === 'IMPROVED' ? 'border-pass/50 bg-pass/5' : d.overall === 'REGRESSED' ? 'border-fail/50 bg-fail/5' : d.overall === 'MIXED' ? 'border-amber/50 bg-amber/5' : 'border-ink-600 bg-ink-850')} role="status">
      <div className="flex flex-wrap items-center gap-2">
        <Tag tone={v.tone}>{v.text}</Tag>
        <span className="text-base font-semibold text-paper">
          {verdictTitle(d.rows, d.overall, limited)}
        </span>
      </div>
      <p className="mt-1 text-sm text-paper-dim">{headline(d)}</p>
      {d.overall === 'NO_DIFFERENCE' && pairs > 0 && (
        <p className="mt-1 text-sm text-paper-dim">
          Task completion counts were equal, and the request sequence was identical in {identical} of {pairs} attempt pair{pairs === 1 ? '' : 's'}.
          {identical < pairs ? ' The sequences that differ show the agents took a different route to the same result.' : ''}
        </p>
      )}
      <p className="mt-2 text-xs text-mute">Each pair compares the same attempt number. Both versions must return a task verdict. A pending, unavailable or infrastructure-failed attempt excludes its pair.</p>
    </div>
  );
}

function Dots({ r, d, variant }: { r: ExperimentRow; d: ExperimentResponse; variant: 'base' | 'head' }) {
  const cell = d.cells.find((c) => c.variant === variant && c.modelKey === r.modelKey && c.scenario === r.scenario);
  return (
    <span className="inline-flex items-center gap-1" aria-hidden>
      {(cell?.traces ?? []).map((t) => (
        <span
          key={t.metricId}
          title={`attempt ${t.attempt}${t.origin === 'public_replay' ? ' (added by a replay)' : ''}: ${t.status === 'DONE' ? t.outcome.toLowerCase().replace('_', ' ') : 'pending'}`}
          className={cx('inline-block h-2.5 w-2.5 border', t.status !== 'DONE' ? 'border-ink-500' : t.outcome === 'PASS' ? 'border-pass bg-pass/70' : t.outcome === 'FAIL' || t.outcome === 'PARTIAL' ? 'border-fail bg-fail/70' : 'border-infra bg-infra/50', t.origin === 'public_replay' && 'rotate-45')}
        />
      ))}
    </span>
  );
}

export function ExperimentView({
  data,
  mode,
  token,
  onChanged,
  actions,
}: {
  data: ExperimentResponse;
  mode: 'owner' | 'public' | 'trial';
  token?: string;
  onChanged: () => void;
  actions?: React.ReactNode;
}) {
  const e = data.experiment;
  const publicToken = mode === 'public' ? token : mode === 'owner' ? data.shareToken : null;
  const [copyStatus, setCopyStatus] = useState('');
  const [manualCopy, setManualCopy] = useState('');
  const copyEvidence = async () => {
    const markdown = prEvidence(data, new URL(`/x/${publicToken}`, window.location.origin).href);
    try {
      await navigator.clipboard.writeText(markdown);
      setCopyStatus('Evidence copied.');
      setManualCopy('');
    } catch {
      setManualCopy(markdown);
      setCopyStatus('Select and copy the Markdown below.');
    }
  };
  // Open on the most informative row: an outcome that changed, else a request sequence that changed, else the first row.
  const firstDiff = useMemo(() => data.rows.find((r) => r.identicalPairs < r.pairs) ?? data.rows[0], [data.rows]);
  const [sel, setSel] = useState<string | null>(firstDiff ? `${firstDiff.modelKey}|${firstDiff.scenario}` : null);
  useEffect(() => {
    if (sel === null && firstDiff) setSel(`${firstDiff.modelKey}|${firstDiff.scenario}`);
  }, [firstDiff, sel]);
  const selected = data.rows.find((r) => `${r.modelKey}|${r.scenario}` === sel);

  const ownerTraces = data.cells.flatMap((c) => c.traces).filter((t) => t.origin === 'owner' && t.status === 'DONE');
  const replayTraces = data.cells.flatMap((c) => c.traces).filter((t) => t.origin === 'public_replay' && t.status === 'DONE');
  const recorded = ownerTraces.map((t) => t.completedAt).filter(Boolean).sort().at(-1) ?? null;
  const replayed = replayTraces.map((t) => t.completedAt).filter(Boolean).sort().at(-1) ?? null;
  const sentenceBefore = e.context ? [...e.context.before, e.originalText ?? '', ...e.context.after].join('\n') : '';
  const sentenceAfter = e.context ? [...e.context.before, e.replacementText ?? '', ...e.context.after].join('\n') : '';

  // ---- Run again
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const pendingOwn = data.pendingUnits;
  const runAgain = async () => {
    setBusy(true);
    setErr(null);
    try {
      let units: Unit[];
      if (mode === 'public') {
        const r = await api<{ pendingUnits: Unit[] }>(`/api/public/experiments/${token}/replay`, { method: 'POST', body: {}, anonymous: true });
        units = r.pendingUnits;
      } else {
        await api(`/api/experiments/${e.id}/attempt`, { method: 'POST', body: {} });
        units = (await api<ExperimentResponse>(`/api/experiments/${e.id}`)).pendingUnits;
      }
      const errors = await runUnits(units, { pathFor: mode === 'public' ? () => `/api/public/experiments/${token}/execute` : (u) => `/api/runs/${u.runId}/execute`, anonymous: mode === 'public', concurrency: 2, onProgress: (done, total) => setProgress({ done, total }) });
      if (errors.length) setErr(errors.join(' | '));
    } catch (x) {
      setErr((x as ApiError).message);
    } finally {
      setBusy(false);
      setProgress(null);
      onChanged();
    }
  };
  const baseLabel = `docs v${e.baseVersion.number}`;
  const headLabel = `docs v${e.headVersion.number}`;
  const attemptsTotal = Math.max(0, ...data.cells.map((c) => c.traces.length));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-2">
        <ModeBadge label={e.label} />
        <Tag tone="cyan">{baseLabel} → {headLabel}</Tag>
        <Tag>{e.kind === 'sentence' ? 'single-sentence experiment' : 'documentation PR check'}</Tag>
        {mode === 'public' && <Tag tone="infra">read-only public link</Tag>}
        {mode === 'trial' && <Tag tone="infra">your private copy</Tag>}
        <div className="ml-auto flex flex-wrap gap-2">{publicToken && <Button onClick={copyEvidence}>Copy evidence for a docs PR</Button>}{actions}</div>
      </div>

      {copyStatus && <p role="status">{copyStatus}</p>}
      {manualCopy && <textarea className="w-full font-mono" aria-label="PR evidence Markdown" readOnly value={manualCopy} onFocus={e => e.target.select()} />}

      {/* The change under test */}
      {e.kind === 'sentence' ? (
        <Panel title="The changed sentence" aside={<span className="font-mono text-[11px] text-mute">{e.target?.page}:{e.target?.startLine}{e.target && e.target.endLine !== e.target.startLine ? `–${e.target.endLine}` : ''}</span>}>
          <DiffView before={sentenceBefore} after={sentenceAfter} context={4} maxHeight="max-h-[40vh]" />
          <p className="mt-2 text-xs text-mute">Everything else is held fixed: the task, sandbox fixtures ({e.fixtureHash.slice(0, 8)}), model IDs, execution limits and documentation text outside these lines.</p>
        </Panel>
      ) : (
        <Panel title={`Changed lines (${e.changedLines?.length ?? 0} hunk${e.changedLines?.length === 1 ? '' : 's'})`}>
          <ul className="space-y-1 font-mono text-xs">
            {e.changedLines?.flatMap((h) => [
              ...h.removed.map((l) => (
                <li key={`r${h.page}${l.line}`} className="grid grid-cols-[10rem_1fr] gap-2 bg-fail/10 px-2 py-0.5">
                  <span className="text-mute">{h.page}:{l.line}</span>
                  <span className="break-all text-paper-dim line-through decoration-fail/50">− {l.text}</span>
                </li>
              )),
              ...h.added.map((l) => (
                <li key={`a${h.page}${l.line}`} className="grid grid-cols-[10rem_1fr] gap-2 bg-pass/10 px-2 py-0.5">
                  <span className="text-mute">{h.page}:{l.line}</span>
                  <span className="break-all text-paper">+ {l.text}</span>
                </li>
              )),
            ])}
          </ul>
        </Panel>
      )}

      <Summary d={data} />

      {/* Recorded evidence, labelled */}
      <Panel
        title="Recorded results"
        aside={
          <span className="font-mono text-[11px] text-mute">
            {e.models.map((m) => m.modelId).join(' · ')} · {e.attempts} recorded attempt{e.attempts === 1 ? '' : 's'}{recorded ? ` · ${when(recorded)}` : ''}
          </span>
        }
        pad={false}
      >
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-ink-700 text-left font-mono text-[10px] uppercase tracking-[0.14em] text-mute">
                <th className="px-4 py-2 font-normal">Model</th>
                {e.kind === 'pr' && <th className="px-2 py-2 font-normal">Task</th>}
                <th className="px-2 py-2 font-normal">Original ({baseLabel})</th>
                <th className="px-2 py-2 font-normal">Replacement ({headLabel})</th>
                <th className="px-2 py-2 font-normal">Verdict</th>
                {e.kind === 'pr' && <th className="px-2 py-2 font-normal">Touches changed line</th>}
                <th className="px-2 py-2 font-normal" />
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => {
                const key = `${r.modelKey}|${r.scenario}`;
                const v = thinEvidence(r) ? { text: observedScore(r), tone: 'neutral' as const } : VERDICT[r.verdict];
                const aff = data.affected[r.scenario];
                const cell = data.cells.find((c) => c.variant === 'base' && c.modelKey === r.modelKey && c.scenario === r.scenario);
                return (
                  <tr key={key} className={cx('border-b border-ink-800 align-top', sel === key && 'bg-ink-800/70')}>
                    <td className="px-4 py-3">
                      <div className="font-medium">{MODEL_LABELS[r.modelKey]?.name ?? r.modelKey}</div>
                      <div className="flex items-center gap-1.5 font-mono text-[10px] text-mute">
                        {r.modelId}
                        <ModeBadge label={r.mode} />
                      </div>
                      {cell?.unavailableReason && <div className="mt-1 text-xs text-infra">unavailable: {cell.unavailableReason}</div>}
                    </td>
                    {e.kind === 'pr' && <td className="max-w-[220px] px-2 py-3 text-xs text-paper-dim">{r.scenarioTitle}</td>}
                    <td className="px-2 py-3">
                      <div className="font-mono text-sm text-paper">{attemptsText(r.base)}</div>
                      <Dots r={r} d={data} variant="base" />
                    </td>
                    <td className="px-2 py-3">
                      <div className="font-mono text-sm text-paper">{attemptsText(r.head)}</div>
                      <Dots r={r} d={data} variant="head" />
                    </td>
                    <td className="px-2 py-3">
                      <Tag tone={v.tone}>{v.text}</Tag>
                      {r.extraRequests !== null && r.extraRequests !== 0 && (
                        <div className="mt-1 font-mono text-[11px] text-mute">
                          {r.extraRequests < 0 ? `${Math.abs(r.extraRequests).toFixed(1)} fewer` : `${r.extraRequests.toFixed(1)} more`} request{Math.abs(r.extraRequests) === 1 ? '' : 's'}/attempt
                        </div>
                      )}
                      {r.pairs > 0 && <div className="font-mono text-[11px] text-mute">identical traces: {r.identicalPairs}/{r.pairs}</div>}
                      {r.falsePasses > 0 && <div className="mt-1"><Tag tone="fail">{r.falsePasses} false pass{r.falsePasses === 1 ? '' : 'es'}</Tag></div>}
                      {r.unresolvedPairs > 0 && <div className="font-mono text-[11px] text-amber">{r.unresolvedPairs} unverified pair{r.unresolvedPairs === 1 ? '' : 's'} excluded</div>}
                      {r.legacyPairs > 0 && <div className="font-mono text-[11px] text-mute">{r.legacyPairs}/{r.pairs} pairs recorded before verification</div>}
                      {r.newSideEffectPairs > 0 && <div className="font-mono text-[11px] text-fail">{r.newSideEffectPairs} added side effect{r.newSideEffectPairs === 1 ? '' : 's'}</div>}
                    </td>
                    {e.kind === 'pr' && (
                      <td className="px-2 py-3 font-mono text-[11px] text-paper-dim">{aff?.touchesChange ? aff.lines.join(', ') || 'yes' : 'no'}</td>
                    )}
                    <td className="px-2 py-3 text-right">
                      <Button small variant={sel === key ? 'primary' : 'ghost'} onClick={() => setSel(sel === key ? null : key)} aria-expanded={sel === key}>
                        Show me where they diverged
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="border-t border-ink-700 p-3 text-xs text-mute">
          Each square is one attempt (a diamond is an attempt added later by “Run again”). Green completed the task, red did not, violet is an infrastructure problem that is not counted either way.
        </p>
      </Panel>

      {selected && <DivergencePanel key={sel} cells={data.cells} modelKey={selected.modelKey} scenario={selected.scenario} scenarioTitle={selected.scenarioTitle} baseLabel={baseLabel} headLabel={headLabel} />}

      {/* Run again */}
      {mode !== 'trial' && (
      <Panel title="Run again" aside={<Tag tone="infra">separately budgeted</Tag>}>
        <div className="grid gap-4 md:grid-cols-[1.3fr_1fr]">
          <div className="space-y-2 text-sm text-paper-dim">
            <p>
              The results above were <b className="text-paper">recorded</b>{recorded ? ` on ${when(recorded)}` : ''} with {e.models.map((m) => m.modelId).join(' and ')}. They do not change when you run again.
              {replayTraces.length > 0 && <> {replayTraces.length / 2 > 0 ? `${Math.round(replayTraces.length / (e.models.length * e.scenarios.length * 2 || 1))} replayed attempt${Math.round(replayTraces.length / (e.models.length * e.scenarios.length * 2 || 1)) === 1 ? '' : 's'} added${replayed ? `, latest ${when(replayed)}` : ''}.` : ''}</>}
            </p>
            <p>
              “Run again” adds one fresh attempt per model for <i>both</i> versions, with the same task, fixtures, model IDs and limits. It never replaces the recorded attempts, so counts grow (for example {Math.max(1, attemptsTotal)} → {attemptsTotal + 1} attempts).
              {e.label !== 'SIMULATED' ? ' Live replays make real model calls and are limited by the budget on the right.' : ' This experiment uses SIMULATED scripted agents, so replays are free and deterministic.'}
            </p>
          </div>
          <div className="space-y-2">
            {mode === 'public' ? (
              <dl className="grid grid-cols-3 gap-2 font-mono text-xs">
                <div><dt className="text-[10px] uppercase tracking-wider text-mute">Replays left</dt><dd className="text-lg text-paper">{data.replay.remaining}<span className="text-mute"> / {data.replay.budget}</span></dd></div>
                <div><dt className="text-[10px] uppercase tracking-wider text-mute">Used</dt><dd className="text-lg text-paper">{data.replay.used}</dd></div>
                <div><dt className="text-[10px] uppercase tracking-wider text-mute">Site-wide today</dt><dd className="text-lg text-paper">{data.replay.dailyRemaining} left</dd></div>
              </dl>
            ) : (
              <p className="font-mono text-xs text-mute">Owner replays do not use the public budget ({data.replay.used} of {data.replay.budget} public replays used).</p>
            )}
            <Button
              variant="primary"
              className="w-full"
              onClick={() => void runAgain()}
              disabled={busy || (mode === 'public' && !data.replay.inProgress && (data.replay.remaining <= 0 || data.replay.dailyRemaining <= 0)) || (mode === 'owner' && pendingOwn.length > 0)}
            >
              {busy ? (progress ? `Running ${progress.done}/${progress.total}…` : 'Starting…') : data.replay.inProgress ? 'Resume replay' : mode === 'public' && data.replay.remaining <= 0 ? 'Replay budget used up' : 'Run again'}
            </Button>
            {err && <p role="alert" className="text-xs text-fail">{err}</p>}
          </div>
        </div>
      </Panel>
      )}

      <p className="text-xs text-mute">
        Scenario set <span className="font-mono">{e.scenarioSetHash.slice(0, 8)}</span> · fixtures <span className="font-mono">{e.fixtureHash.slice(0, 8)}</span> · created {when(e.createdAt)}{e.publishedAt ? ` · shared ${when(e.publishedAt)}` : ''}.
      </p>
    </div>
  );
}
