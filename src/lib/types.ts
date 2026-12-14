import type { EvidenceRef, FindingDTO, HeatmapCell, IngestSummary, ModelAvailability, Outcome, Passage, RunEvent, RunLabel, RunLimits, RunStatus, DocPage, DriftItem, TraceToolCall } from '@shared/types';

export type { EvidenceRef, FindingDTO, HeatmapCell, IngestSummary, ModelAvailability, Outcome, Passage, RunEvent, RunLabel, RunLimits, RunStatus, DocPage, DriftItem, TraceToolCall };

export interface RunAggregates {
  attempted: number;
  passed: number;
  partial: number;
  failed: number;
  infra: number;
  notRun: number;
  successRate: number | null;
  firstTryCleanRate: number | null;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  findings: number;
  perModel: Record<string, { attempted: number; passed: number; successRate: number | null; infra: number; notRun: number; inputTokens: number; outputTokens: number; latencyMs: number; costUsd: number | null }>;
}

export interface RunRow {
  id: string;
  workspace_id: string;
  version_id: string;
  status: RunStatus;
  label: RunLabel;
  config: { limits: RunLimits; scenarios: string[]; models: { key: string; family: string; modelId: string; sdk: string; mode: 'LIVE' | 'SIMULATED'; timeoutMs: number }[] };
  execution_order: { modelRunId: string; modelKey: string; scenario: string }[];
  aggregates: RunAggregates | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  cancel_requested: boolean;
}

export interface ModelRunRow {
  id: string;
  model_key: string;
  family: string;
  provider: string;
  model_id: string;
  execution_mode: 'LIVE' | 'SIMULATED';
  availability: string;
  status: string;
  unavailable_reason: string | null;
  input_tokens: number;
  output_tokens: number;
  latency_ms: number;
}

export interface UnitRow {
  id: string;
  model_run_id: string;
  model_key: string;
  scenario: string;
  status: 'PENDING' | 'RUNNING' | 'DONE';
  outcome: Outcome;
  score: string;
  assertions: { id: string; description: string; passed: boolean; level: string; expected: string; actual: string }[];
  request_count: number;
  input_tokens: number;
  output_tokens: number;
  latency_ms: number;
  cost_usd: string | null;
  first_try_clean: boolean;
  final_answer: unknown;
  agent_summary: string | null;
  assumptions: string[];
  error: { kind: string; message: string } | null;
  started_at: string | null;
  completed_at: string | null;
}

export interface RunDetail {
  run: RunRow;
  modelRuns: ModelRunRow[];
  units: UnitRow[];
  scenarios: { slug: string; title: string; exercises: string[] }[];
}

export interface WorkspaceSummary {
  id: string;
  slug: string;
  name: string;
  is_demo: boolean;
  created_at: string;
  versions: number;
  runs: number;
  latest_aggregates: RunAggregates | null;
  latest_label: RunLabel | null;
  latest_run_id: string | null;
}

export interface VersionSummary {
  id: string;
  version_number: number;
  parent_version_id: string | null;
  change_note: string;
  created_by: string;
  created_at: string;
  run_count: number;
  format: string;
  summary: IngestSummary;
}

export interface VersionFull {
  id: string;
  workspace_id: string;
  source_id: string;
  version_number: number;
  parent_version_id: string | null;
  pages: DocPage[];
  parsed: { summary: IngestSummary; drift: DriftItem[] };
  change_note: string;
  created_at: string;
}

export interface PatchRow {
  id: string;
  base_version_id: string;
  resulting_version_id: string | null;
  page_name: string;
  kind: 'replace' | 'insert_after';
  start_line: number;
  original_text: string;
  proposed_text: string;
  approved_text: string | null;
  reason: string;
  drift_id: string | null;
  finding_ids: string[];
  origin: string;
  status: 'PROPOSED' | 'ACCEPTED' | 'REJECTED' | 'APPLIED';
}

export interface HeatmapResponse {
  runId: string;
  rowsKind: 'scenario' | 'endpoint' | 'section';
  label: RunLabel;
  status: RunStatus;
  versionId: string;
  rows: { id: string; label: string; detail?: string }[];
  columns: { key: string; displayName: string; modelId: string; mode: 'LIVE' | 'SIMULATED'; status: string; reason: string | null }[];
  cells: (HeatmapCell & { state: string; dimmed: boolean; unavailable: boolean; friction: boolean; falsePasses?: number; verifiedPassed?: number; unverified?: number })[];
}

export interface TraceResponse {
  metric: UnitRow & { model_key: string; model_id: string; execution_mode: 'LIVE' | 'SIMULATED'; provider: string; scenario_slug: string; scenario_title: string; scenario_prompt: string };
  toolCalls: (TraceToolCall & { evidencePassageIds: string[] })[];
  findings: (FindingDTO & { metricId: string })[];
  passages: Passage[];
  label: RunLabel;
}

export interface ComparisonResponse {
  base: { id: string; versionNumber: number; label: string; status: string; aggregates: RunAggregates | null };
  head: { id: string; versionNumber: number; label: string; status: string; aggregates: RunAggregates | null };
  comparable: boolean;
  warnings: string[];
  paired: { units: number; baseSuccessRate: number | null; headSuccessRate: number | null; delta: number | null; basePassed: number; headPassed: number };
  perModel: { modelKey: string; baseRate: number | null; headRate: number | null; delta: number | null; fixed: number; regressed: number }[];
  transitions: { modelKey: string; scenario: string; before: Outcome; after: Outcome; kind: string }[];
  findings: { base: number; head: number; reduction: number; resolved: { category: string; modelKey: string; scenario: string }[]; added: { category: string; modelKey: string; scenario: string }[] };
  durationMs: { base: number; head: number; delta: number };
  tokens: { base: number; head: number; delta: number };
  costUsd: { base: number | null; head: number | null; delta: number | null };
}

export interface SettingsResponse {
  models: ModelAvailability[];
  defaults: RunLimits;
  gateway: { netlifyAiGatewayInjected: boolean; providers: Record<string, boolean>; docs: string };
  database: { driver: string; description: string; localOnly: boolean; branching: string };
  sandbox: { host: string; fixtureVersion: string; tools: string[]; publicEndpoint: string; note: string };
  security: { adminTokenRequired: boolean; openApi: boolean; privateFetchAllowed: boolean };
  scenarios: { slug: string; title: string; exercises: string[]; kind: string }[];
}
