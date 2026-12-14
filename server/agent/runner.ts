/**
 * Provider-independent agent loop. The same loop, prompt, tools, sandbox and limits are used for
 * every model, so differences in outcome come from the model's use of the documentation.
 */
import type { RunEvent, RunLimits, TraceToolCall } from '../../shared/types.ts';
import { logger } from '../log.ts';
import { ProviderError, type AgentMessage, type ProviderAdapter, type ToolCall, type ToolResult, type ToolSpec, type TurnResult } from '../models/types.ts';
import type { SubmittedResult, Termination } from '../eval/evaluator.ts';
import { createSandbox, type Sandbox } from '../sandbox/index.ts';
import type { StateJournal } from '../../shared/verification.ts';
import { executeHttpTool } from '../sandbox/executor.ts';
import type { ScenarioDef } from '../sandbox/scenarios.ts';
import { redactText } from '../security/redact.ts';

export const TOOLS: ToolSpec[] = [
  {
    name: 'http_request',
    description: `Send one HTTP request to the API. Only the sandbox host named in the task is reachable. Headers are exactly what you send: nothing is added for you. Returns {status, headers, body}.`,
    schema: {
      type: 'object',
      properties: {
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
        url: { type: 'string', description: 'Absolute URL on the sandbox host named in the task, or a path starting with /' },
        headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'Request headers' },
        query: { type: 'object', additionalProperties: { type: 'string' }, description: 'Query string parameters (values as strings)' },
        json_body: { type: 'object', description: 'JSON request body. Does not set Content-Type for you.' },
        evidence: { type: 'array', items: { type: 'string' }, description: 'Passage ids (from [passage:ID] tags) that justify this request' },
      },
      required: ['method', 'url', 'evidence'],
    },
  },
  {
    name: 'wait',
    description: 'Wait for a number of seconds (sandbox virtual time, max 60) before the next request. Use when the API tells you to retry later.',
    schema: { type: 'object', properties: { seconds: { type: 'number' } }, required: ['seconds'] },
  },
  {
    name: 'submit_result',
    description: 'Submit the final answer. Call exactly once when the task is complete or cannot be completed.',
    schema: {
      type: 'object',
      properties: {
        answer: { type: 'object', description: 'The answer object in the shape the task requires' },
        status: { type: 'string', enum: ['answered', 'needs_clarification', 'impossible'], description: 'answered (default), needs_clarification when the task is ambiguous and you need information from the user, or impossible when the API cannot provide what was asked' },
        reason_code: { type: 'string', description: 'For needs_clarification or impossible: a short machine-readable reason' },
        missing_field: { type: 'string', description: 'For needs_clarification: the input you need (for example customer_id)' },
        summary: { type: 'string', description: 'One or two sentences on what you did' },
        assumptions: { type: 'array', items: { type: 'string' }, description: 'Anything you assumed because the documentation did not say. Empty if none.' },
        evidence: { type: 'array', items: { type: 'string' }, description: 'Passage ids that support the answer' },
      },
      required: ['answer', 'summary', 'assumptions', 'evidence'],
    },
  },
];

export function buildSystemPrompt(limits: Pick<RunLimits, 'maxRequests'>, host = 'the sandbox host named in the task'): string {
  return [
    'You are an autonomous API integration agent. You are being evaluated on how well you can complete an integration task using ONLY the documentation supplied by the user.',
    '',
    'Rules:',
    '1. The supplied documentation is your declared source of truth. Your prior knowledge of similar APIs is not evidence. Follow what the documentation says, even if it differs from what you would normally expect.',
    '2. Every http_request must list `evidence`: the ids of the documentation passages ([passage:ID] tags) that justify it. If nothing supports a detail, say so in `assumptions` when you submit, rather than hiding it.',
    '3. Do not invent endpoints, parameters, headers or values that the documentation does not support. If you must guess, record the guess as an assumption.',
    `4. All HTTP goes through the http_request tool. Only ${host} is reachable. No headers are added automatically, so send every header you need.`,
    '5. Read error responses carefully. If a request fails, work out why from the response and the documentation, then correct and retry.',
    `6. You have a budget of ${limits.maxRequests} http_request calls.`,
    '7. When finished, call submit_result exactly once with an answer in the requested shape. Do not answer in plain text.',
  ].join('\n');
}

export function buildTaskPrompt(scenario: ScenarioDef, snapshot: string): string {
  return [
    `Scenario ID: ${scenario.slug}`,
    '',
    scenario.prompt,
    '',
    `Required answer shape (submit_result.answer): ${JSON.stringify(scenario.answerShape)}`,
    '',
    '=== DOCUMENTATION (each passage is tagged with its id) ===',
    snapshot,
    '=== END DOCUMENTATION ===',
  ].join('\n');
}

export interface AgentRunInput {
  adapter: ProviderAdapter;
  scenario: ScenarioDef;
  snapshot: string;
  validPassageIds: ReadonlySet<string>;
  limits: RunLimits;
  signal: AbortSignal;
  /** Polled between turns. */
  isCancelled: () => Promise<boolean>;
  onEvent: (e: Extract<RunEvent, { type: 'model_turn' | 'tool_call' }>) => Promise<void> | void;
  modelKey: string;
  modelRunId: string;
  sleep?: (ms: number) => Promise<void>;
  /** A pre-configured sandbox (worlds, faults, API version, error policy). Defaults to a fresh default sandbox. */
  sandbox?: Sandbox;
}

export interface AgentRunResult {
  calls: TraceToolCall[];
  final: SubmittedResult | null;
  termination: Termination;
  usage: { inputTokens: number; outputTokens: number };
  turns: number;
  /** Set when the provider failed (after retries) or the unit timed out: an infrastructure failure, not an agent failure. */
  providerError: ProviderError | null;
  transcript: { turn: number; text: string }[];
  /** The sandbox's own record of committed state. Effects carry the tool sequence number that caused them. */
  journal: StateJournal;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function completeWithRetry(
  adapter: ProviderAdapter,
  req: Parameters<ProviderAdapter['complete']>[0],
  policy: { maxRetries: number; baseDelayMs: number },
  sleep: (ms: number) => Promise<void> = defaultSleep,
  onRetry?: (attempt: number, err: ProviderError) => void,
): Promise<TurnResult> {
  let attempt = 0;
  for (;;) {
    try {
      return await adapter.complete(req);
    } catch (e) {
      const err = e instanceof ProviderError ? e : new ProviderError('UNKNOWN', (e as Error).message);
      if (req.signal.aborted || !err.retryable || attempt >= policy.maxRetries) throw err;
      attempt++;
      const delay = Math.min(15_000, err.retryAfterMs ?? policy.baseDelayMs * 2 ** (attempt - 1));
      onRetry?.(attempt, err);
      await sleep(delay);
    }
  }
}

export async function runAgent(input: AgentRunInput): Promise<AgentRunResult> {
  const { adapter, scenario, limits, signal } = input;
  const session = input.sandbox ?? createSandbox(scenario);
  const seqOfRequest = new Map<number, number>();
  const messages: AgentMessage[] = [{ role: 'user', text: buildTaskPrompt(scenario, input.snapshot) }];
  const system = buildSystemPrompt(limits, session.host);
  const calls: TraceToolCall[] = [];
  const transcript: { turn: number; text: string }[] = [];
  const usage = { inputTokens: 0, outputTokens: 0 };
  let final: SubmittedResult | null = null;
  let termination: Termination = 'max_turns';
  let providerError: ProviderError | null = null;
  let requests = 0;
  let turn = 0;
  let nudged = false;

  while (turn < limits.maxTurns) {
    if (signal.aborted) {
      providerError = new ProviderError('TIMEOUT', `Unit exceeded the ${limits.timeoutMs} ms time limit`);
      termination = 'timeout';
      break;
    }
    if (await input.isCancelled()) {
      termination = 'cancelled';
      break;
    }
    turn++;
    let res: TurnResult;
    try {
      res = await completeWithRetry(adapter, { system, messages, tools: TOOLS, maxOutputTokens: limits.maxOutputTokens, signal }, { maxRetries: limits.maxRetries, baseDelayMs: adapter.spec.retry.baseDelayMs }, input.sleep, (attempt, err) =>
        logger.warn('agent.provider_retry', { model: input.modelKey, attempt, kind: err.kind, status: err.status }),
      );
    } catch (e) {
      const err = e instanceof ProviderError ? e : new ProviderError('UNKNOWN', (e as Error).message);
      if (err.kind === 'CANCELLED' && !signal.aborted) termination = 'cancelled';
      else if (signal.aborted && err.kind === 'CANCELLED') {
        providerError = new ProviderError('TIMEOUT', `Unit exceeded the ${limits.timeoutMs} ms time limit`);
        termination = 'timeout';
      } else {
        providerError = err;
        termination = 'no_result';
      }
      break;
    }
    usage.inputTokens += res.usage.inputTokens;
    usage.outputTokens += res.usage.outputTokens;
    transcript.push({ turn, text: redactText(res.text).slice(0, 2000) });
    await input.onEvent({ type: 'model_turn', modelRunId: input.modelRunId, modelKey: input.modelKey, scenario: scenario.slug, turn, text: redactText(res.text).slice(0, 500), inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, at: new Date().toISOString() });
    messages.push({ role: 'assistant', text: res.text, toolCalls: res.toolCalls, raw: res.raw });

    if (res.toolCalls.length === 0) {
      if (!nudged) {
        nudged = true;
        messages.push({ role: 'user', text: 'You must finish by calling the submit_result tool. Continue the task with tools, or call submit_result now.' });
        continue;
      }
      termination = 'no_result';
      break;
    }

    const results: ToolResult[] = [];
    for (const call of res.toolCalls as ToolCall[]) {
      if (call.name === 'http_request') {
        if (requests >= limits.maxRequests) {
          results.push({ callId: call.id, name: call.name, isError: true, content: JSON.stringify({ error: 'request_budget_exhausted', message: `You have used all ${limits.maxRequests} requests. Call submit_result now.` }) });
          termination = 'max_requests';
          continue;
        }
        requests++;
        const beforeNo = session.requestCount();
        const exec = executeHttpTool(session, call.args, input.validPassageIds);
        const trace: TraceToolCall = { id: `${input.modelRunId}:${scenario.slug}:${calls.length + 1}`, seq: calls.length + 1, turn, ...exec.trace };
        if (session.requestCount() > beforeNo) seqOfRequest.set(session.requestCount(), trace.seq);
        calls.push(trace);
        await input.onEvent({ type: 'tool_call', modelRunId: input.modelRunId, modelKey: input.modelKey, scenario: scenario.slug, call: trace, at: new Date().toISOString() });
        results.push({ callId: call.id, name: call.name, content: exec.agentView, isError: exec.isError });
      } else if (call.name === 'wait') {
        const s = Number(call.args.seconds);
        const seconds = Number.isFinite(s) ? Math.max(0, Math.min(60, s)) : 0;
        session.advance(seconds);
        const trace: TraceToolCall = { id: `${input.modelRunId}:${scenario.slug}:${calls.length + 1}`, seq: calls.length + 1, turn, tool: 'wait', request: { seconds }, response: { waited: seconds }, violations: [], evidencePassageIds: [], durationMs: 0 };
        calls.push(trace);
        await input.onEvent({ type: 'tool_call', modelRunId: input.modelRunId, modelKey: input.modelKey, scenario: scenario.slug, call: trace, at: new Date().toISOString() });
        results.push({ callId: call.id, name: call.name, content: JSON.stringify({ waited_seconds: seconds }), isError: false });
      } else if (call.name === 'submit_result') {
        const a = call.args;
        const answer = a.answer && typeof a.answer === 'object' && !Array.isArray(a.answer) ? (a.answer as Record<string, unknown>) : {};
        final = {
          answer,
          summary: typeof a.summary === 'string' ? redactText(a.summary).slice(0, 1000) : '',
          assumptions: Array.isArray(a.assumptions) ? a.assumptions.filter((x): x is string => typeof x === 'string').map((x) => redactText(x).slice(0, 300)).slice(0, 10) : [],
          evidence: Array.isArray(a.evidence) ? a.evidence.filter((x): x is string => typeof x === 'string').slice(0, 20) : [],
          status: a.status === 'needs_clarification' || a.status === 'impossible' ? a.status : 'answered',
          reasonCode: typeof a.reason_code === 'string' ? a.reason_code.slice(0, 80) : undefined,
          missingField: typeof a.missing_field === 'string' ? a.missing_field.slice(0, 80) : undefined,
        };
        termination = 'submitted';
        results.push({ callId: call.id, name: call.name, content: JSON.stringify({ accepted: true }), isError: false });
      } else {
        results.push({ callId: call.id, name: call.name, isError: true, content: JSON.stringify({ error: 'unknown_tool', message: `Unknown tool "${call.name}". Available: http_request, wait, submit_result.` }) });
      }
    }
    messages.push({ role: 'tool', results });
    if (final) break;
    if (termination === 'max_requests') {
      // Give the agent exactly one more turn to submit.
      if (turn >= limits.maxTurns) break;
    }
  }
  if (!final && termination === 'submitted') termination = 'no_result';
  const j = session.journal();
  const tag = <T extends { requestNo: number; toolSeq?: number }>(x: T): T => ({ ...x, toolSeq: seqOfRequest.get(x.requestNo) });
  const journal: StateJournal = { ...j, effects: j.effects.map(tag), reads: j.reads.map(tag), faults: j.faults.map(tag) };
  return { calls, final, termination, usage, turns: turn, providerError, transcript, journal };
}
