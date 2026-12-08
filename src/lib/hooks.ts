import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';

export interface Async<T> {
  data: T | null;
  error: ApiError | null;
  loading: boolean;
  reload: () => void;
  setData: (d: T | null) => void;
}

/** Loads `path` and optionally polls while `pollMs` is set and `keepPolling(data)` returns true. */
export function useApi<T>(path: string | null, opts: { pollMs?: number; keepPolling?: (d: T) => boolean; anonymous?: boolean } = {}): Async<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(Boolean(path));
  const [tick, setTick] = useState(0);
  const keep = useRef(opts.keepPolling);
  keep.current = opts.keepPolling;

  useEffect(() => {
    if (!path) {
      setData(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ctl = new AbortController();
    const load = async (first: boolean) => {
      if (first) setLoading(true);
      try {
        const d = await api<T>(path, { signal: ctl.signal, anonymous: opts.anonymous });
        if (cancelled) return;
        setData(d);
        setError(null);
        if (opts.pollMs && (!keep.current || keep.current(d))) timer = setTimeout(() => void load(false), opts.pollMs);
      } catch (e) {
        if (cancelled || (e as Error).name === 'AbortError') return;
        setError(e instanceof ApiError ? e : new ApiError(0, 'NETWORK', (e as Error).message));
        if (opts.pollMs) timer = setTimeout(() => void load(false), opts.pollMs * 2);
      } finally {
        if (!cancelled && first) setLoading(false);
      }
    };
    void load(true);
    return () => {
      cancelled = true;
      ctl.abort();
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, tick, opts.pollMs]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading, reload, setData };
}

export function useNow(intervalMs = 1000, active = true): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs, active]);
  return now;
}
