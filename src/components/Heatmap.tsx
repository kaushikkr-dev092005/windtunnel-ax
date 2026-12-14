import { OUTCOME_STYLE, cx } from './ui';
import { MODEL_LABELS } from '../lib/format';
import type { HeatmapResponse, Outcome } from '../lib/types';

type Cell = HeatmapResponse['cells'][number];

const GLYPH: Record<Outcome, string> = { PASS: '✓', FAIL: '✕', PARTIAL: '◐', NOT_RUN: '·', INFRA_FAILURE: '⚠' };

function CellButton({ cell, onSelect, selected, compact }: { cell: Cell; onSelect?: (c: Cell) => void; selected: boolean; compact?: boolean }) {
  const s = OUTCOME_STYLE[cell.status];
  const clickable = cell.metricIds.length > 0 && !cell.unavailable && onSelect;
  const title = cell.unavailable
    ? 'Model unavailable: not run'
    : `${s.label}${cell.docDefect ? ' · documentation defect implicated' : ''}${cell.friction ? ' · passed after recovering from a documentation problem' : ''}${(cell as { falsePasses?: number }).falsePasses ? ' (FALSE PASS: the original grader passed it, the committed state disproves it)' : ''}${(cell as { unverified?: number }).unverified ? ' (not independently verified)' : ''}${cell.state !== 'DONE' ? ` · ${cell.state.toLowerCase()}` : ''}`;
  return (
    <button
      type="button"
      disabled={!clickable}
      onClick={() => onSelect?.(cell)}
      title={title}
      aria-label={`${cell.modelKey} ${cell.rowId}: ${s.label}${(cell as { falsePasses?: number }).falsePasses ? ' (false pass)' : ''}`}
      className={cx(
        'relative flex w-full items-center justify-center border font-mono transition-all',
        compact ? 'h-9 text-sm' : 'h-12 text-base',
        s.bg,
        s.text,
        // Documentation defects get a distinct bottom rule, infrastructure problems a violet one (never mixed).
        cell.status === 'INFRA_FAILURE' ? 'border-dashed' : s.border,
        cell.unavailable && 'border-dashed opacity-50',
        cell.dimmed && 'opacity-25',
        cell.state === 'RUNNING' && 'wt-sweep',
        selected && 'outline outline-2 outline-offset-1 outline-cyan',
        clickable ? 'cursor-pointer hover:brightness-125' : 'cursor-default',
      )}
    >
      <span>{cell.unavailable ? '—' : GLYPH[cell.status]}</span>
      {cell.attempted > 1 && !compact && (
        <span className="absolute right-1 top-0.5 text-[9px] text-paper-dim">
          {cell.passed}/{cell.attempted}
        </span>
      )}
      {cell.docDefect && <span className="absolute bottom-0 left-0 right-0 h-[3px] bg-amber" aria-hidden />}
      {(cell as { falsePasses?: number }).falsePasses ? <span className="absolute bottom-0.5 right-1 text-[8px] font-bold text-fail" aria-hidden>FP</span> : null}
      {cell.friction && <span className="absolute left-1 top-0.5 text-[9px] text-amber" aria-hidden>●</span>}
    </button>
  );
}

export function Heatmap({ data, onSelect, selectedKey, compact }: { data: HeatmapResponse; onSelect?: (c: Cell) => void; selectedKey?: string | null; compact?: boolean }) {
  const cols = data.columns;
  const byKey = new Map(data.cells.map((c) => [`${c.rowId}|${c.modelKey}`, c]));
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-separate border-spacing-1 text-left" role="grid">
        <thead>
          <tr>
            <th className="min-w-[220px] px-2 pb-1 font-mono text-[10px] font-normal uppercase tracking-[0.14em] text-mute">{data.rowsKind === 'scenario' ? 'Scenario' : data.rowsKind === 'endpoint' ? 'Endpoint' : 'Doc section'}</th>
            {cols.map((c) => (
              <th key={c.key} className="min-w-[84px] px-1 pb-1 text-center align-bottom">
                <div className="text-xs font-semibold text-paper">{MODEL_LABELS[c.key]?.name ?? c.key}</div>
                <div className={cx('font-mono text-[9px] uppercase tracking-wider', c.mode === 'SIMULATED' ? 'text-amber' : c.status === 'UNAVAILABLE' ? 'text-mute' : 'text-cyan')}>{c.status === 'UNAVAILABLE' ? 'unavailable' : c.mode === 'SIMULATED' ? 'simulated' : 'live'}</div>
                <div className="truncate font-mono text-[9px] text-mute" title={c.modelId}>{c.modelId}</div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.rows.map((r) => (
            <tr key={r.id}>
              <th className="px-2 py-0.5 text-sm font-normal text-paper-dim" scope="row">
                <div className="line-clamp-2" title={r.label}>{r.label}</div>
                {r.detail && <div className="font-mono text-[10px] text-mute">{r.detail}</div>}
              </th>
              {cols.map((c) => {
                const cell = byKey.get(`${r.id}|${c.key}`);
                return (
                  <td key={c.key} className="p-0">
                    {cell ? <CellButton cell={cell} onSelect={onSelect} selected={selectedKey === `${r.id}|${c.key}`} compact={compact} /> : <div className="h-9 border border-ink-700" />}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {data.rows.length === 0 && <div className="p-6 text-center font-mono text-xs text-mute">No rows match the current filters.</div>}
    </div>
  );
}

export function HeatmapLegend() {
  const items: { o: Outcome; t: string }[] = [
    { o: 'PASS', t: 'Pass' },
    { o: 'PARTIAL', t: 'Partial' },
    { o: 'FAIL', t: 'Failure' },
    { o: 'INFRA_FAILURE', t: 'Infrastructure failure' },
    { o: 'NOT_RUN', t: 'Not run / unavailable' },
  ];
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[10px] uppercase tracking-wider text-mute">
      {items.map((i) => (
        <span key={i.o} className="inline-flex items-center gap-1.5">
          <span className={cx('inline-flex h-4 w-4 items-center justify-center border text-[10px]', OUTCOME_STYLE[i.o].bg, OUTCOME_STYLE[i.o].text, OUTCOME_STYLE[i.o].border)}>{GLYPH[i.o]}</span>
          {i.t}
        </span>
      ))}
      <span className="inline-flex items-center gap-1.5">
        <span className="inline-block h-[3px] w-4 bg-amber" /> Documentation defect implicated
      </span>
      <span className="inline-flex items-center gap-1.5 text-amber">● Passed after recovering</span>
    </div>
  );
}
