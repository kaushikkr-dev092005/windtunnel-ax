import { Link, useSearchParams } from 'react-router-dom';
import { ErrorBox, Empty, ModeBadge, OutcomeTag, PageHeader, Panel, Spinner, Stat, Tag, cx } from '../components/ui';
import { MODEL_LABELS, ms, num, pct, signedPct, usd } from '../lib/format';
import { useApi } from '../lib/hooks';
import type { ComparisonResponse } from '../lib/types';

function Side({ title, c, rate, passed, units }: { title: string; c: ComparisonResponse['base']; rate: number | null; passed: number; units: number }) {
  return (
    <div className="border border-ink-700 bg-ink-900 p-5">
      <div className="mb-3 flex items-center gap-2">
        <span className="font-mono text-xs uppercase tracking-[0.16em] text-mute">{title}</span>
        <Tag tone="cyan">docs v{c.versionNumber}</Tag>
        <ModeBadge label={c.label as 'LIVE' | 'SIMULATED' | 'MIXED'} />
      </div>
      <div className="font-mono text-5xl tabular-nums text-paper">{pct(rate)}</div>
      <div className="mt-2 font-mono text-sm text-paper-dim">{units} attempted tasks · {passed} successful</div>
      <Link className="mt-3 inline-block font-mono text-xs text-cyan hover:underline" to={`/app/runs/${c.id}`}>Open heatmap →</Link>
    </div>
  );
}

export function Compare() {
  const [sp, setSp] = useSearchParams();
  const base = sp.get('base');
  const head = sp.get('head');
  const cmp = useApi<ComparisonResponse>(base && head ? `/api/compare?base=${base}&head=${head}` : null);
  if (!base || !head) {
    return (
      <>
        <PageHeader eyebrow="Before and after" title="Run comparison" />
        <Empty title="Select two runs">Open a project, tick two runs of the same scenarios, and choose “Compare selected”. Comparisons require identical scenario definitions and sandbox fixtures.</Empty>
      </>
    );
  }
  if (cmp.loading) return <Spinner />;
  if (cmp.error) return <ErrorBox error={cmp.error} onRetry={cmp.reload} />;
  const c = cmp.data!;
  const swap = () => setSp({ base: head, head: base });
  const regress = c.transitions.filter((t) => t.kind === 'REGRESSED');
  const fixed = c.transitions.filter((t) => t.kind === 'FIXED');

  return (
    <>
      <PageHeader eyebrow="Before and after" title={`Docs v${c.base.versionNumber} → v${c.head.versionNumber}`}>
        <button className="border border-ink-600 px-3 py-1.5 font-mono text-xs text-paper-dim hover:border-paper-dim" onClick={swap}>Swap</button>
      </PageHeader>

      {c.warnings.length > 0 && (
        <div role="alert" className={cx('mb-5 border p-4 text-sm', c.comparable ? 'border-amber/50 bg-amber/5 text-amber' : 'border-fail/50 bg-fail/5 text-fail')}>
          <div className="mb-1 font-mono text-[11px] uppercase tracking-wider">{c.comparable ? 'Comparison caveats' : 'These runs are not comparable'}</div>
          <ul className="list-disc pl-5">{c.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-[1fr_auto_1fr] md:items-center">
        <Side title="Before" c={c.base} rate={c.paired.baseSuccessRate} passed={c.paired.basePassed} units={c.paired.units} />
        <div className="text-center">
          <div className={cx('font-mono text-3xl tabular-nums', (c.paired.delta ?? 0) > 0 ? 'text-pass' : (c.paired.delta ?? 0) < 0 ? 'text-fail' : 'text-paper')}>{signedPct(c.paired.delta)}</div>
          <div className="font-mono text-[10px] uppercase tracking-wider text-mute">task success</div>
        </div>
        <Side title="After" c={c.head} rate={c.paired.headSuccessRate} passed={c.paired.headPassed} units={c.paired.units} />
      </div>
      <p className="mt-2 text-xs text-mute">Paired comparison: only (model, scenario) units attempted in both runs count. Infrastructure failures and unavailable models are excluded, never counted as success.</p>

      <div className="mt-6 grid grid-cols-2 gap-6 md:grid-cols-5">
        <Stat label="Fixed" value={fixed.length} tone="pass" sub="failed before, passes now" />
        <Stat label="Regressions" value={regress.length} tone={regress.length ? 'fail' : undefined} sub="passed before, fails now" />
        <Stat label="Findings" value={`${c.findings.base} → ${c.findings.head}`} sub={`${c.findings.reduction >= 0 ? '−' : '+'}${Math.abs(c.findings.reduction)} failure findings`} tone="amber" />
        <Stat label="Agent time" value={ms(c.durationMs.head)} sub={`${c.durationMs.delta >= 0 ? '+' : '−'}${ms(Math.abs(c.durationMs.delta))} vs before`} />
        <Stat label="Tokens / cost" value={c.head.label === 'SIMULATED' ? 'n/a' : num(c.tokens.head)} sub={`${usd(c.costUsd.base)} → ${usd(c.costUsd.head)}`} />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Panel title="Per model" pad={false}>
          <table className="w-full text-sm">
            <thead><tr className="border-b border-ink-700 text-left font-mono text-[10px] uppercase tracking-[0.14em] text-mute"><th className="px-4 py-2 font-normal">Model</th><th className="px-2 py-2 font-normal">Before</th><th className="px-2 py-2 font-normal">After</th><th className="px-2 py-2 font-normal">Δ</th><th className="px-2 py-2 font-normal">Fixed</th><th className="px-2 py-2 font-normal">Regr.</th></tr></thead>
            <tbody>
              {c.perModel.map((m) => (
                <tr key={m.modelKey} className="border-b border-ink-800">
                  <td className="px-4 py-2">{MODEL_LABELS[m.modelKey]?.name ?? m.modelKey}</td>
                  <td className="px-2 py-2 font-mono">{pct(m.baseRate)}</td>
                  <td className="px-2 py-2 font-mono">{pct(m.headRate)}</td>
                  <td className={cx('px-2 py-2 font-mono', (m.delta ?? 0) > 0 ? 'text-pass' : (m.delta ?? 0) < 0 ? 'text-fail' : '')}>{signedPct(m.delta)}</td>
                  <td className="px-2 py-2 font-mono text-pass">{m.fixed}</td>
                  <td className={cx('px-2 py-2 font-mono', m.regressed ? 'text-fail' : 'text-mute')}>{m.regressed}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>

        <Panel title="Scenario transitions" pad={false}>
          <ul className="max-h-[420px] overflow-y-auto">
            {c.transitions.map((t) => (
              <li key={`${t.modelKey}-${t.scenario}`} className="flex items-center gap-2 border-b border-ink-800 px-4 py-2 text-sm">
                <span className="w-24 shrink-0">{MODEL_LABELS[t.modelKey]?.name ?? t.modelKey}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-paper-dim">{t.scenario}</span>
                <OutcomeTag outcome={t.before} /> <span className="text-mute">→</span> <OutcomeTag outcome={t.after} />
                {t.kind === 'REGRESSED' && <Tag tone="fail">regression</Tag>}
                {t.kind === 'FIXED' && <Tag tone="pass">fixed</Tag>}
              </li>
            ))}
          </ul>
        </Panel>
      </div>

      {c.findings.added.length > 0 && (
        <Panel title="New failure findings in the later run" className="mt-6">
          <ul className="space-y-1 font-mono text-xs text-fail">{c.findings.added.map((a, i) => <li key={i}>{MODEL_LABELS[a.modelKey]?.name ?? a.modelKey} · {a.scenario} · {a.category}</li>)}</ul>
        </Panel>
      )}
      {c.findings.resolved.length > 0 && (
        <Panel title="Failure findings resolved by the change" className="mt-6">
          <ul className="space-y-1 font-mono text-xs text-pass">{c.findings.resolved.slice(0, 40).map((a, i) => <li key={i}>{MODEL_LABELS[a.modelKey]?.name ?? a.modelKey} · {a.scenario} · {a.category}</li>)}</ul>
        </Panel>
      )}
    </>
  );
}
