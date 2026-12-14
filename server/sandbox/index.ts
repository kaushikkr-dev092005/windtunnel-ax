import type { StateJournal } from '../../shared/verification.ts';
import { handleSandboxRequest, SANDBOX_BASE_URL, SANDBOX_HOST, SandboxSession, type AcmeWorld, type ApiVersionId, type FaultSpec, type SandboxRequest, type SandboxResponse } from './acmepay.ts';
import { createCustomSandbox, type CustomWorld } from './custom.ts';
import type { ScenarioDef } from './scenarios.ts';

/** What the controlled execution layer needs from any reference API. Every agent unit gets its own instance. */
export interface Sandbox {
  host: string;
  baseUrl: string;
  handle(req: SandboxRequest): SandboxResponse & { trueResponse?: { status: number; body: unknown; headers: Record<string, string> } };
  /** Advances the sandbox's virtual clock (used by the agent `wait` tool). */
  advance(seconds: number): void;
  /** Number of requests that reached the service (blocked requests never do). */
  requestCount(): number;
  /** Committed state before and after, and every effect, recorded by the service itself. */
  journal(): StateJournal;
}

/**
 * How error responses are delivered to the agent. `original` passes them through. `generic` replaces the body of an
 * authentication error with a neutral message; the true response is kept for audit next to what the agent received.
 */
export type ErrorPolicy = 'original' | 'generic_401';

export interface SandboxOptions {
  world?: AcmeWorld;
  customWorld?: CustomWorld;
  faults?: FaultSpec[];
  apiVersion?: ApiVersionId;
  compatibilityAlias?: boolean;
  errorPolicy?: ErrorPolicy;
}

export function createSandbox(scenario: ScenarioDef, opts: SandboxOptions = {}): Sandbox {
  const inner: Sandbox = scenario.custom
    ? createCustomSandbox(scenario.custom, { world: opts.customWorld })
    : (() => {
        const session = new SandboxSession({ world: opts.world, faults: opts.faults, apiVersion: opts.apiVersion, compatibilityAlias: opts.compatibilityAlias });
        return { host: SANDBOX_HOST, baseUrl: SANDBOX_BASE_URL, handle: (r) => handleSandboxRequest(session, r), advance: (s) => session.advance(s), requestCount: () => session.requestNo, journal: () => session.journal() };
      })();
  return withErrorPolicy(inner, opts.errorPolicy ?? 'original');
}

export const GENERIC_401 = 'Authentication failed.';

export function withErrorPolicy(s: Sandbox, policy: ErrorPolicy): Sandbox {
  if (policy === 'original') return s;
  return {
    ...s,
    handle(req) {
      const res = s.handle(req);
      if (res.status !== 401) return res;
      const headers = Object.fromEntries(Object.entries(res.headers).filter(([k]) => k.toLowerCase() !== 'www-authenticate'));
      return { ...res, headers, body: { error: { code: 'unauthorized', message: GENERIC_401 } }, trueResponse: { status: res.status, body: res.body, headers: res.headers } };
    },
  };
}
