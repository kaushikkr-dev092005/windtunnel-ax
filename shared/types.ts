/**
 * Types shared between the browser app and the server. No runtime dependencies.
 */

export const MODEL_KEYS = ['claude', 'gpt', 'gemini', 'deepseek', 'kimi', 'qwen'] as const;
export type ModelKey = (typeof MODEL_KEYS)[number];

/** `LIVE` = real provider inference. `SIMULATED` = deterministic scripted agent (never a model). */
export type ExecutionMode = 'LIVE' | 'SIMULATED';
export type RunLabel = ExecutionMode | 'MIXED';

export type Outcome = 'PASS' | 'FAIL' | 'PARTIAL' | 'NOT_RUN' | 'INFRA_FAILURE';

export const FAILURE_CATEGORIES = [
  'INVENTED_ENDPOINT',
  'WRONG_HTTP_METHOD',
  'HALLUCINATED_PARAMETER',
  'MISSING_REQUIRED_PARAMETER',
  'INCORRECT_AUTHENTICATION',
  'MISSING_HEADER',
  'INVALID_REQUEST_BODY',
  'WRONG_CONTENT_TYPE',
  'PAGINATION_FAILURE',
  'RESPONSE_INTERPRETATION_FAILURE',
  'ERROR_HANDLING_FAILURE',
  'UNSUPPORTED_ASSUMPTION',
  'TASK_INCOMPLETE',
  'DOCUMENTATION_AMBIGUITY',
  'STALE_DOCUMENTATION',
] as const;
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

export type Severity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';

/** Who or what the evidence says is responsible. */
export type Attribution =
  | 'DOC_DEFECT'
  | 'MODEL_BEHAVIOR'
  | 'SANDBOX_DEFECT'
  | 'INFRASTRUCTURE'
  | 'EVALUATION_UNCERTAINTY';

export type DocFormat = 'markdown' | 'llms_txt' | 'llms_full_txt' | 'openapi' | 'text';

export interface DocPage {
  name: string;
  format: DocFormat;
  content: string;
  /** Where the page came from (URL or filename). */
  origin?: string;
}

export interface EvidenceRef {
  passageId: string;
  page: string;
  startLine: number;
  endLine: number;
  quote: string;
}

export interface Passage {
  id: string;
  page: string;
  ordinal: number;
  headingPath: string[];
  content: string;
  startLine: number;
  endLine: number;
}

export interface ExtractedParam {
  name: string;
  in: 'query' | 'path' | 'header' | 'body';
  /** `ambiguous` = the docs use non-committal language (recommended, usually, may). */
  required: boolean | 'ambiguous' | 'unspecified';
  type?: string;
  description?: string;
  evidence: EvidenceRef[];
}

export interface ExtractedEndpoint {
  method: string;
  path: string;
  summary?: string;
  params: ExtractedParam[];
  bodySchema?: unknown;
  responseCodes: string[];
  authMentioned: boolean;
  evidence: EvidenceRef[];
  source: 'openapi' | 'markdown';
}

export interface ExtractedFact {
  kind: 'auth' | 'header' | 'pagination' | 'rate_limit' | 'error_code' | 'code_example';
  /** Machine-friendly key, e.g. header name, error status, pagination param. */
  key: string;
  text: string;
  evidence: EvidenceRef[];
}

export interface IngestWarning {
  code: string;
  message: string;
  page?: string;
}

export interface IngestSummary {
  pages: number;
  passages: number;
  endpoints: number;
  methods: string[];
  authInstructions: number;
  codeExamples: number;
  errorCodes: number;
  hasPaginationDocs: boolean;
  hasRateLimitDocs: boolean;
  warnings: IngestWarning[];
  ambiguousSections: string[];
  missingSections: string[];
}

export type DriftKind = 'STALE' | 'AMBIGUOUS' | 'MISSING';
export type DriftArea = 'auth' | 'endpoint' | 'param' | 'pagination' | 'header' | 'error_handling' | 'content_type';

/** A deterministic disagreement between the documentation and the reference API contract. */
export interface DriftItem {
  id: string;
  kind: DriftKind;
  area: DriftArea;
  /** What the drift is about, e.g. `Authorization`, `GET /v1/customers/{id}`, `POST /v1/payments#currency`. */
  subject: string;
  documented: string | null;
  actual: string;
  message: string;
  evidence: EvidenceRef[];
  suggestion: string;
  /** Mechanical token replacements that repair the documentation on the evidence lines (used for contract-agnostic patches). */
  fixes?: { from: string; to: string }[];
}

export interface ParsedDocumentation {
  passages: Passage[];
  endpoints: ExtractedEndpoint[];
  facts: ExtractedFact[];
  summary: IngestSummary;
}

export interface ModelAvailability {
  key: ModelKey | string;
  family: ModelKey | 'reference';
  displayName: string;
  provider: string;
  sdk: string;
  modelId: string;
  status: 'AVAILABLE' | 'CONFIGURED' | 'UNAVAILABLE';
  reason?: string;
  catalogue: 'listed' | 'not_listed' | 'unknown';
  timeoutMs: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  retry: { maxRetries: number; baseDelayMs: number };
  pricing: { inputPerMTok: number; outputPerMTok: number } | null;
  mode: ExecutionMode;
  verifiedLiveAt?: string;
}

export interface RunLimits {
  maxTurns: number;
  maxRequests: number;
  maxOutputTokens: number;
  maxInputTokens: number;
  timeoutMs: number;
  maxRetries: number;
  concurrency: number;
  maxScenarios: number;
}

export interface AssertionResult {
  id: string;
  description: string;
  passed: boolean;
  /** Task-level assertions decide the outcome; diagnostic ones only produce findings. */
  level: 'task' | 'diagnostic';
  expected: string;
  actual: string;
  category?: FailureCategory;
}

export interface TraceToolCall {
  id: string;
  seq: number;
  turn: number;
  tool: string;
  method?: string;
  url?: string;
  normalizedPath?: string;
  request: Record<string, unknown>;
  response: Record<string, unknown>;
  statusCode?: number;
  violations: Violation[];
  evidencePassageIds: string[];
  durationMs: number;
}

export interface Violation {
  code: string;
  where: 'route' | 'method' | 'auth' | 'header' | 'query' | 'body' | 'content_type' | 'rate_limit' | 'server';
  field?: string;
  message: string;
}

export interface FindingDTO {
  id: string;
  runId: string;
  modelRunId: string;
  modelKey: string;
  scenarioSlug: string;
  category: FailureCategory;
  rootCauseCategory: FailureCategory | null;
  severity: Severity;
  attribution: Attribution;
  failedAssertion: string;
  actualAction: string;
  expectedBehavior: string;
  evidence: EvidenceRef[];
  suggestedFix: string;
  confidence: number;
  endpoint: string | null;
  driftId: string | null;
  toolCallId: string | null;
  recovered: boolean;
}

export interface HeatmapCell {
  rowId: string;
  modelKey: string;
  status: Outcome;
  attempted: number;
  passed: number;
  failed: number;
  infra: number;
  docDefect: boolean;
  findingIds: string[];
  metricIds: string[];
}

export interface ApiError {
  error: { code: string; message: string; details?: unknown };
}

export type RunStatus = 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'PARTIAL' | 'CANCELLED' | 'FAILED';

export type RunEvent =
  | { type: 'unit_started'; modelRunId: string; modelKey: string; scenario: string; at: string }
  | { type: 'model_turn'; modelRunId: string; modelKey: string; scenario: string; turn: number; text: string; inputTokens: number; outputTokens: number; at: string }
  | { type: 'tool_call'; modelRunId: string; modelKey: string; scenario: string; call: TraceToolCall; at: string }
  | { type: 'unit_finished'; modelRunId: string; modelKey: string; scenario: string; outcome: Outcome; latencyMs: number; at: string; error?: string }
  | { type: 'run_finished'; status: RunStatus; at: string };
