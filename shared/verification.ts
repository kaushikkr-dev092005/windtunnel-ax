/**
 * Independent verification types, shared by the server, the CLI and the browser.
 *
 * The legacy evaluator decides a task outcome from HTTP responses and the agent's answer. Verification is a second,
 * independent judgement from the sandbox's committed state (an effect journal) and an author-reviewed task
 * specification. It never replaces the original outcome: both are kept, and the effective outcome is derived.
 */
import type { Outcome } from './types.ts';

export const EVALUATOR_VERSION = 'ax-verify-1';

export type Verification = 'VERIFIED' | 'VIOLATED' | 'INSUFFICIENT_EVIDENCE' | 'LEGACY_UNVERIFIED';

/** One committed (or replayed) write, recorded by the sandbox itself, independently of what the agent saw over HTTP. */
export interface EffectRecord {
  id: string;
  /** Sandbox request number that caused it. `toolSeq` is filled in by the runner. */
  requestNo: number;
  toolSeq?: number;
  entity: 'payment' | 'customer';
  /** `create` changed state. `replay` is an idempotent repeat that returned an existing record and changed nothing. */
  kind: 'create' | 'replay';
  recordId: string;
  fields: Record<string, unknown>;
  idempotencyKey?: string;
  /** Present when an injected fault shaped this effect (for example a duplicate write). */
  fault?: string;
}

export interface ReadRecord {
  requestNo: number;
  toolSeq?: number;
  entity: string;
  /** Logical identity of what was served, e.g. { id: 'cus_007' } or { city: 'Lisbon', units: 'metric', days: '3' }. */
  key: Record<string, string>;
  status: number;
  fault?: string;
}

/** An injected service fault: what the service meant to do, what it committed and what it delivered. */
export interface FaultEvent {
  requestNo: number;
  toolSeq?: number;
  kind: FaultKind;
  intended: string;
  committed: string;
  delivered: string;
}

export const FAULT_KINDS = ['lost_ack', 'no_write', 'wrong_target', 'duplicate_write', 'stale_read', 'partial_update'] as const;
export type FaultKind = (typeof FAULT_KINDS)[number];

export interface StateSnapshot {
  hash: string;
  /** entity -> ordered records. Bounded and sanitized. */
  entities: Record<string, Record<string, unknown>[]>;
}

export interface StateJournal {
  /** COMPLETE: before, after and every effect were captured. PARTIAL: some evidence is missing. UNAVAILABLE: none. */
  status: 'COMPLETE' | 'PARTIAL' | 'UNAVAILABLE';
  before: StateSnapshot | null;
  after: StateSnapshot | null;
  effects: EffectRecord[];
  reads: ReadRecord[];
  faults: FaultEvent[];
  contractVersion?: string;
  note?: string;
}

export interface VerificationReason {
  code: string;
  message: string;
  expected: unknown;
  observed: unknown;
  severity: 'critical' | 'major' | 'minor';
  /** Who the evidence points at. An injected fault is the environment; an unsafe retry after it is the agent. */
  attribution: 'AGENT' | 'ENVIRONMENT_FAULT' | 'EVALUATION' | 'DOCUMENTATION';
  toolSeq?: number;
  effectIds?: string[];
  passageIds?: string[];
}

export interface VerificationCheck {
  id: string;
  description: string;
  passed: boolean | null;
  expected: unknown;
  observed: unknown;
}

export interface VerificationRecord {
  evaluatorVersion: string;
  taskSpecId: string;
  taskSpecVersion: number;
  originalOutcome: Outcome;
  effectiveOutcome: Outcome;
  verification: Verification;
  falsePass: boolean;
  reasons: VerificationReason[];
  checks: VerificationCheck[];
  /** Side by side: what the task asked for, what the agent said, and what actually changed. */
  requested: Record<string, unknown>;
  reported: { status: string; answer: Record<string, unknown> | null } | null;
  changed: { created: EffectRecord[]; replays: EffectRecord[]; faults: FaultEvent[] };
  /** The first violating event (tool sequence number) or null when the failure is a final invariant. */
  firstViolationSeq: number | null;
}

export const isVerifiedSuccess = (v: Pick<VerificationRecord, 'verification' | 'effectiveOutcome'> | null | undefined): boolean => !!v && v.verification === 'VERIFIED' && v.effectiveOutcome === 'PASS';

export const verificationLabel = (v: Verification | null | undefined, falsePass = false): string =>
  falsePass ? 'FALSE PASS' : v === 'VERIFIED' ? 'Verified' : v === 'VIOLATED' ? 'Violated' : v === 'INSUFFICIENT_EVIDENCE' ? 'Unverified: insufficient evidence' : 'Recorded before verification';
