import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Link, type LinkProps } from 'react-router-dom';
import type { Outcome, RunLabel } from '../lib/types';
import type { ApiError } from '../lib/api';

const cx = (...a: (string | false | null | undefined)[]): string => a.filter(Boolean).join(' ');

export function Panel({ title, aside, children, className, pad = true }: { title?: ReactNode; aside?: ReactNode; children: ReactNode; className?: string; pad?: boolean }) {
  return (
    <section className={cx('border border-ink-700 bg-ink-850/80', className)}>
      {(title || aside) && (
        <header className="flex items-center justify-between gap-3 border-b border-ink-700 px-4 py-2.5">
          <h2 className="font-mono text-[11px] font-medium uppercase tracking-[0.14em] text-mute">{title}</h2>
          <div className="flex items-center gap-2">{aside}</div>
        </header>
      )}
      <div className={pad ? 'p-4' : ''}>{children}</div>
    </section>
  );
}

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'ghost' | 'danger' | 'amber'; small?: boolean };
export function Button({ variant = 'ghost', small, className, ...p }: BtnProps) {
  const base = 'inline-flex items-center justify-center gap-2 border font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40';
  const size = small ? 'px-2.5 py-1 text-xs' : 'px-4 py-2 text-sm';
  const v = {
    primary: 'border-[#263429] bg-[#263429] text-[#fffdf7] hover:bg-[#1a241c]',
    amber: 'border-amber bg-amber text-[#fffdf7] hover:bg-amber-dim',
    ghost: 'border-ink-600 bg-transparent text-paper hover:border-paper-dim hover:bg-ink-800',
    danger: 'border-fail/60 bg-transparent text-fail hover:bg-fail/10',
  }[variant];
  return <button className={cx(base, size, v, className)} {...p} />;
}

export function LinkButton({ variant = 'ghost', small, className, ...p }: LinkProps & { variant?: 'primary' | 'ghost' | 'amber'; small?: boolean }) {
  const size = small ? 'px-2.5 py-1 text-xs' : 'px-4 py-2 text-sm';
  const v = { primary: 'border-[#263429] bg-[#263429] text-[#fffdf7] hover:bg-[#1a241c]', amber: 'border-amber bg-amber text-[#fffdf7] hover:bg-amber-dim', ghost: 'border-ink-600 text-paper hover:border-paper-dim hover:bg-ink-800' }[variant];
  return <Link className={cx('inline-flex items-center justify-center gap-2 border font-medium transition-colors', size, v, className)} {...p} />;
}

/** LIVE / SIMULATED / DEMO provenance labels. These must never be omitted next to results. */
export function ModeBadge({ label, className }: { label: RunLabel | 'DEMO'; className?: string }) {
  const style = {
    LIVE: 'border-cyan/60 text-cyan bg-cyan/10',
    SIMULATED: 'border-amber/60 text-amber bg-amber/10',
    MIXED: 'border-amber/60 text-amber bg-amber/10',
    DEMO: 'border-infra/60 text-infra bg-infra/10',
  }[label];
  const hint = { LIVE: 'Real model inference through Netlify AI Gateway', SIMULATED: 'Scripted agent. Not model inference.', MIXED: 'Contains both live model runs and simulated runs', DEMO: 'Sample fixture project (fictional AcmePay API)' }[label];
  return (
    <span title={hint} className={cx('inline-flex items-center gap-1.5 border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.12em]', style, className)}>
      <span className={cx('h-1.5 w-1.5 rounded-full', label === 'LIVE' ? 'bg-cyan' : label === 'DEMO' ? 'bg-infra' : 'bg-amber')} />
      {label}
    </span>
  );
}

export const OUTCOME_STYLE: Record<Outcome, { label: string; bg: string; text: string; border: string }> = {
  PASS: { label: 'Pass', bg: 'bg-pass/15', text: 'text-pass', border: 'border-pass/40' },
  FAIL: { label: 'Fail', bg: 'bg-fail/15', text: 'text-fail', border: 'border-fail/50' },
  PARTIAL: { label: 'Partial', bg: 'bg-partial/15', text: 'text-partial', border: 'border-partial/50' },
  NOT_RUN: { label: 'Not run', bg: 'bg-ink-800', text: 'text-mute', border: 'border-ink-600' },
  INFRA_FAILURE: { label: 'Infra', bg: 'bg-infra/15', text: 'text-infra', border: 'border-infra/50' },
};

export function OutcomeTag({ outcome }: { outcome: Outcome }) {
  const s = OUTCOME_STYLE[outcome];
  return <span className={cx('inline-flex items-center border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider', s.bg, s.text, s.border)}>{s.label}</span>;
}

export function Tag({ children, tone = 'neutral', title }: { children: ReactNode; tone?: 'neutral' | 'cyan' | 'amber' | 'fail' | 'pass' | 'infra'; title?: string }) {
  const t = { neutral: 'border-ink-600 text-paper-dim', cyan: 'border-cyan/50 text-cyan', amber: 'border-amber/50 text-amber', fail: 'border-fail/50 text-fail', pass: 'border-pass/50 text-pass', infra: 'border-infra/50 text-infra' }[tone];
  return (
    <span title={title} className={cx('inline-flex items-center border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider', t)}>
      {children}
    </span>
  );
}

export const SEVERITY_TONE = { CRITICAL: 'fail', HIGH: 'fail', MEDIUM: 'amber', LOW: 'neutral' } as const;

export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: 'cyan' | 'amber' | 'fail' | 'pass' }) {
  const c = tone ? { cyan: 'text-cyan', amber: 'text-amber', fail: 'text-fail', pass: 'text-pass' }[tone] : 'text-paper';
  return (
    <div className="border-l border-ink-600 pl-3">
      <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-mute">{label}</div>
      <div className={cx('mt-0.5 font-mono text-2xl font-medium tabular-nums', c)}>{value}</div>
      {sub && <div className="mt-0.5 text-xs text-mute">{sub}</div>}
    </div>
  );
}

export function Spinner({ label = 'Loading' }: { label?: string }) {
  return (
    <div role="status" className="flex items-center gap-3 p-6 font-mono text-xs text-mute">
      <div className="wt-sweep h-px w-16 bg-ink-600" />
      {label}…
    </div>
  );
}

export function ErrorBox({ error, onRetry }: { error: ApiError | Error | string; onRetry?: () => void }) {
  const msg = typeof error === 'string' ? error : error.message;
  const code = typeof error === 'string' ? null : (error as ApiError).code;
  return (
    <div role="alert" className="border border-fail/50 bg-fail/5 p-4 text-sm">
      <div className="font-mono text-[11px] uppercase tracking-wider text-fail">{code ?? 'Error'}</div>
      <p className="mt-1 text-paper">{msg}</p>
      {onRetry && (
        <Button small className="mt-3" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="border border-dashed border-ink-600 p-8 text-center">
      <div className="font-mono text-xs uppercase tracking-[0.14em] text-mute">{title}</div>
      {children && <p className="mx-auto mt-2 max-w-md text-sm text-paper-dim">{children}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function PageHeader({ eyebrow, title, children }: { eyebrow?: ReactNode; title: ReactNode; children?: ReactNode }) {
  return (
    <div className="mb-8 flex flex-wrap items-end justify-between gap-4 border-b border-ink-600 pb-6 pt-4 md:pt-8">
      <div>
        {eyebrow && <div className="mb-1 flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.16em] text-mute">{eyebrow}</div>}
        <h1 className="page-title">{title}</h1>
      </div>
      <div className="flex items-center gap-2">{children}</div>
    </div>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block font-mono text-[11px] uppercase tracking-[0.12em] text-mute">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-mute">{hint}</span>}
    </label>
  );
}

export const inputCls = 'w-full border border-ink-600 bg-ink-900 px-3 py-2 text-sm text-paper placeholder:text-ink-500 focus:border-cyan focus:outline-none';

export function Code({ children, className }: { children: ReactNode; className?: string }) {
  return <pre className={cx('overflow-x-auto border border-ink-700 bg-ink-900 p-3 font-mono text-xs leading-relaxed text-paper-dim', className)}>{children}</pre>;
}

export { cx };
