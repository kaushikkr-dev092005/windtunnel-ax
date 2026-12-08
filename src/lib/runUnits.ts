import { streamSse, ApiError } from './api';

export interface Unit {
  runId: string;
  modelRunId: string;
  modelKey: string;
  scenario: string;
}

export interface RunUnitsOptions {
  /** URL that executes one unit. Owner: /api/runs/:id/execute. Public replay: /api/public/experiments/:token/execute. */
  pathFor: (u: Unit) => string;
  anonymous?: boolean;
  concurrency?: number;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

/** Executes units through the server one request each (each request streams real events). Returns user-readable errors. */
export async function runUnits(units: Unit[], o: RunUnitsOptions): Promise<string[]> {
  const queue = [...units];
  const errors: string[] = [];
  let done = 0;
  const worker = async () => {
    for (let u = queue.shift(); u; u = queue.shift()) {
      try {
        await streamSse(o.pathFor(u), { runId: u.runId, modelRunId: u.modelRunId, scenario: u.scenario }, () => undefined, o.signal, o.anonymous);
      } catch (e) {
        const err = e as ApiError;
        if ((e as Error).name === 'AbortError') return;
        if (err.code !== 'UNIT_ALREADY_CLAIMED') errors.push(`${u.modelKey} · ${u.scenario}: ${err.message}`);
      }
      o.onProgress?.(++done, units.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(o.concurrency ?? 2, units.length) }, worker));
  return errors;
}
