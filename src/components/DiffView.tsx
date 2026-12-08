import { useMemo } from 'react';
import { diffLines } from 'diff';
import { cx } from './ui';

export interface DiffRow {
  kind: 'add' | 'del' | 'same';
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

export function computeDiff(a: string, b: string): DiffRow[] {
  const out: DiffRow[] = [];
  let o = 1;
  let n = 1;
  for (const part of diffLines(a, b)) {
    const lines = part.value.replace(/\n$/, '').split('\n');
    for (const l of lines) {
      if (part.added) out.push({ kind: 'add', text: l, oldNo: null, newNo: n++ });
      else if (part.removed) out.push({ kind: 'del', text: l, oldNo: o++, newNo: null });
      else out.push({ kind: 'same', text: l, oldNo: o++, newNo: n++ });
    }
  }
  return out;
}

export function DiffView({ before, after, context = 3, maxHeight = 'max-h-[60vh]' }: { before: string; after: string; context?: number; maxHeight?: string }) {
  const rows = useMemo(() => computeDiff(before, after), [before, after]);
  const visible = useMemo(() => {
    const keep = new Array<boolean>(rows.length).fill(false);
    rows.forEach((r, i) => {
      if (r.kind !== 'same') for (let k = Math.max(0, i - context); k <= Math.min(rows.length - 1, i + context); k++) keep[k] = true;
    });
    const out: (DiffRow | { gap: number })[] = [];
    let gap = 0;
    rows.forEach((r, i) => {
      if (keep[i]) {
        if (gap) out.push({ gap });
        gap = 0;
        out.push(r);
      } else gap++;
    });
    if (gap && out.length) out.push({ gap });
    return out;
  }, [rows, context]);
  const changed = rows.filter((r) => r.kind !== 'same').length;
  if (changed === 0) return <div className="border border-ink-700 p-4 font-mono text-xs text-mute">No differences from the original.</div>;
  return (
    <div className={cx('overflow-auto border border-ink-700 bg-ink-900 font-mono text-xs leading-5', maxHeight)} role="table" aria-label="Diff">
      {visible.map((r, i) =>
        'gap' in r ? (
          <div key={i} className="bg-ink-800 px-3 py-0.5 text-center text-[10px] uppercase tracking-wider text-mute">⋯ {r.gap} unchanged line{r.gap > 1 ? 's' : ''}</div>
        ) : (
          <div key={i} role="row" className={cx('grid grid-cols-[3rem_3rem_1.25rem_1fr]', r.kind === 'add' && 'bg-pass/10', r.kind === 'del' && 'bg-fail/10')}>
            <span className="select-none px-2 text-right text-mute">{r.oldNo ?? ''}</span>
            <span className="select-none px-2 text-right text-mute">{r.newNo ?? ''}</span>
            <span className={cx('select-none', r.kind === 'add' ? 'text-pass' : r.kind === 'del' ? 'text-fail' : 'text-mute')}>{r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : ' '}</span>
            <span className={cx('whitespace-pre-wrap break-words pr-3', r.kind === 'add' ? 'text-paper' : r.kind === 'del' ? 'text-paper-dim line-through decoration-fail/50' : 'text-paper-dim')}>{r.text || ' '}</span>
          </div>
        ),
      )}
    </div>
  );
}
