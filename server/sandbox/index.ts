import { handleSandboxRequest, SANDBOX_BASE_URL, SANDBOX_HOST, SandboxSession, type SandboxRequest, type SandboxResponse } from './acmepay.ts';
import { createCustomSandbox } from './custom.ts';
import type { ScenarioDef } from './scenarios.ts';

/** What the controlled execution layer needs from any reference API. Every agent unit gets its own instance. */
export interface Sandbox {
  host: string;
  baseUrl: string;
  handle(req: SandboxRequest): SandboxResponse;
  /** Advances the sandbox's virtual clock (used by the agent `wait` tool). */
  advance(seconds: number): void;
}

export function createSandbox(scenario: ScenarioDef): Sandbox {
  if (scenario.custom) return createCustomSandbox(scenario.custom);
  const session = new SandboxSession();
  return { host: SANDBOX_HOST, baseUrl: SANDBOX_BASE_URL, handle: (r) => handleSandboxRequest(session, r), advance: (s) => session.advance(s) };
}
