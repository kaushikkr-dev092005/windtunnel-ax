/** Structured JSON logging. One line per event; never log secrets (see redact()). */
import { redactText } from './security/redact.ts';

type Level = 'debug' | 'info' | 'warn' | 'error';
const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function threshold(): number {
  const l = (process.env.WT_LOG_LEVEL ?? 'info') as Level;
  return order[l] ?? 20;
}

export function log(level: Level, event: string, fields: Record<string, unknown> = {}): void {
  if (process.env.WT_LOG_SILENT === '1' || order[level] < threshold()) return;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields }, (_k, v) =>
    typeof v === 'string' ? redactText(v) : v instanceof Error ? { name: v.name, message: redactText(v.message) } : v,
  );
  (level === 'error' ? console.error : console.log)(line);
}

export const logger = {
  debug: (e: string, f?: Record<string, unknown>) => log('debug', e, f),
  info: (e: string, f?: Record<string, unknown>) => log('info', e, f),
  warn: (e: string, f?: Record<string, unknown>) => log('warn', e, f),
  error: (e: string, f?: Record<string, unknown>) => log('error', e, f),
};
