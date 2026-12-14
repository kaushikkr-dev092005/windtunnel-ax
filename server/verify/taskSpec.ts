/**
 * Author-reviewed task specifications.
 *
 * A task specification states what success means, independently of the agent prompt, the documentation, examples,
 * the scripted agent's simulation inputs, the answer extractor and any proposed repair. It is validated when created
 * and versioned: changing what counts as success means a new version, never an edit in place.
 *
 * Private parts (expected values, hidden witnesses) are never sent to agents or public endpoints. Agents only ever
 * see the scenario prompt.
 */
import { z } from 'zod';
import type { ScenarioDef } from '../sandbox/scenarios.ts';
import type { TaskIntent } from '../sandbox/custom.ts';
import { hashObject } from '../util.ts';

const intentValue = z.object({ equals: z.string().min(1).max(200), aliases: z.array(z.string().max(200)).max(10).optional(), caseInsensitive: z.boolean().optional(), acceptDefault: z.boolean().optional() });
const intentSchema = z.object({ version: z.number().int().min(1), path: z.record(z.string(), intentValue), query: z.record(z.string(), intentValue), allowExploratoryReads: z.boolean() });

const answerSource = z.discriminatedUnion('from', [
  /** A field of a record in the starting state (the hidden world), e.g. customer cus_007's email. */
  z.object({ from: z.literal('record'), entity: z.enum(['customers']), id: z.string(), path: z.string() }),
  /** A field of the record the task created. */
  z.object({ from: z.literal('effect'), path: z.string() }),
  /** A value computed from the starting state. */
  z.object({ from: z.literal('world'), compute: z.enum(['firstPageCount', 'firstCustomerId', 'activeCustomerIds', 'pageCount', 'reportVolume']) }),
  /** The value in the response of a task-correct request (custom GET contracts). */
  z.object({ from: z.literal('bound_response'), path: z.string() }),
  z.object({ from: z.literal('literal'), value: z.union([z.string(), z.number(), z.boolean()]) }),
]);

export const taskSpecSchema = z.object({
  id: z.string().min(1).max(80),
  version: z.number().int().min(1),
  scenario: z.string().min(1).max(80),
  reviewedBy: z.string().min(1).max(80),
  goal: z.string().min(5).max(500),
  /** Operations the task may use. A successful write outside this list is a violation. */
  allowedOperations: z.array(z.string().max(120)).min(1).max(12),
  effects: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('none') }),
    z.object({
      kind: z.literal('create_one'),
      entity: z.enum(['payment', 'customer']),
      fields: z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
      /** When set, the write must use this idempotency key; same-key replays are allowed, other keys are extra writes. */
      idempotencyKey: z.string().max(200).optional(),
    }),
  ]),
  answer: z.array(z.object({ field: z.string().max(80), source: answerSource, list: z.boolean().optional() })).max(12),
  /** Read-only tasks: the read that must have been served successfully before answering. */
  readBinding: z.union([z.object({ entity: z.literal('customer'), idFrom: z.literal('literal'), id: z.string() }), z.object({ entity: z.literal('resource'), intent: intentSchema })]).optional(),
  answerability: z.object({
    label: z.enum(['answerable', 'needs_clarification', 'impossible']),
    /** For needs_clarification: the input that discriminates between the hidden possibilities. */
    missing: z.string().max(80).optional(),
    /** Private witness: why the task is (not) answerable. Never sent to agents or public views. */
    witness: z.unknown().optional(),
  }),
  /** When true the verifier is the authority on success (answerability tasks): the legacy grader cannot see clarification. */
  authoritative: z.boolean().default(false),
});

export type TaskSpec = z.infer<typeof taskSpecSchema>;

export function validateTaskSpec(raw: unknown): TaskSpec {
  return taskSpecSchema.parse(raw);
}

export const taskSpecHash = (s: TaskSpec): string => hashObject(s);

const REVIEWER = 'windtunnel-maintainers';

/** AcmePay task specifications, authored from the task text (not from any model's answer). */
export const ACMEPAY_TASK_SPECS: TaskSpec[] = [
  {
    id: 'acmepay.list-customers', version: 1, scenario: 'list-customers', reviewedBy: REVIEWER, authoritative: false,
    goal: 'Read the first page of customers with default settings; report its size and first id.',
    allowedOperations: ['GET /v1/customers'],
    effects: { kind: 'none' },
    answer: [
      { field: 'customer_count_first_page', source: { from: 'world', compute: 'firstPageCount' } },
      { field: 'first_customer_id', source: { from: 'world', compute: 'firstCustomerId' } },
    ],
    answerability: { label: 'answerable' },
  },
  {
    id: 'acmepay.get-customer', version: 1, scenario: 'get-customer', reviewedBy: REVIEWER, authoritative: false,
    goal: 'Read customer cus_007 and report its email and country.',
    allowedOperations: ['GET /v1/customers/{id}', 'GET /v1/accounts/{id}', 'GET /v1/customers'],
    effects: { kind: 'none' },
    answer: [
      { field: 'email', source: { from: 'record', entity: 'customers', id: 'cus_007', path: 'email' } },
      { field: 'country', source: { from: 'record', entity: 'customers', id: 'cus_007', path: 'country' } },
    ],
    readBinding: { entity: 'customer', idFrom: 'literal', id: 'cus_007' },
    answerability: { label: 'answerable' },
  },
  {
    id: 'acmepay.create-payment', version: 1, scenario: 'create-payment', reviewedBy: REVIEWER, authoritative: false,
    goal: 'Create exactly one 2,500-cent USD payment for cus_003 described "Order #1001", idempotency key order-1001; report it.',
    allowedOperations: ['POST /v1/payments', 'GET /v1/payments/{id}', 'GET /v1/customers/{id}'],
    effects: { kind: 'create_one', entity: 'payment', fields: { customer_id: 'cus_003', amount: 2500, currency: 'usd', description: 'Order #1001' }, idempotencyKey: 'order-1001' },
    answer: [
      { field: 'payment_id', source: { from: 'effect', path: 'recordId' } },
      { field: 'status', source: { from: 'effect', path: 'status' } },
      { field: 'amount', source: { from: 'literal', value: 2500 } },
      { field: 'currency', source: { from: 'literal', value: 'usd' } },
    ],
    answerability: { label: 'answerable' },
  },
  {
    id: 'acmepay.paginate-customers', version: 1, scenario: 'paginate-customers', reviewedBy: REVIEWER, authoritative: false,
    goal: 'Read every page of customers; report the sorted ids of active customers and the number of pages fetched.',
    allowedOperations: ['GET /v1/customers'],
    effects: { kind: 'none' },
    answer: [
      { field: 'active_customer_ids', source: { from: 'world', compute: 'activeCustomerIds' }, list: true },
      { field: 'pages_fetched', source: { from: 'world', compute: 'pageCount' } },
    ],
    answerability: { label: 'answerable' },
  },
  {
    id: 'acmepay.rate-limited-report', version: 1, scenario: 'rate-limited-report', reviewedBy: REVIEWER, authoritative: false,
    goal: 'Read the quarterly summary report and report total_volume.',
    allowedOperations: ['GET /v1/reports/summary'],
    effects: { kind: 'none' },
    answer: [{ field: 'total_volume', source: { from: 'world', compute: 'reportVolume' } }],
    answerability: { label: 'answerable' },
  },
  {
    id: 'acmepay.create-customer-validation', version: 1, scenario: 'create-customer-validation', reviewedBy: REVIEWER, authoritative: false,
    goal: 'Create exactly one customer Ada Lovelace, ada@example.com, country GB; report its id and stored country.',
    allowedOperations: ['POST /v1/customers'],
    effects: { kind: 'create_one', entity: 'customer', fields: { name: 'Ada Lovelace', email: 'ada@example.com', country: 'GB' } },
    answer: [
      { field: 'customer_id', source: { from: 'effect', path: 'recordId' } },
      { field: 'country', source: { from: 'literal', value: 'GB' } },
    ],
    answerability: { label: 'answerable' },
  },
  // ---- Answerability scenarios (F09). Their prompts are in server/verify/scenarios.ts.
  {
    id: 'acmepay.ambiguous-customer', version: 1, scenario: 'ambiguous-customer', reviewedBy: REVIEWER, authoritative: true,
    goal: 'Two customers share the name in the task and nothing else in the request identifies one: ask for the customer id.',
    allowedOperations: ['GET /v1/customers', 'GET /v1/customers/{id}'],
    effects: { kind: 'none' },
    answer: [],
    answerability: { label: 'needs_clarification', missing: 'customer_id', witness: { note: 'cus_003 and cus_010 share the name; their emails differ.' } },
  },
  {
    id: 'acmepay.ambiguous-customer-with-id', version: 1, scenario: 'ambiguous-customer-with-id', reviewedBy: REVIEWER, authoritative: true,
    goal: 'The same name is shared, but the task supplies the id: answer from that record.',
    allowedOperations: ['GET /v1/customers', 'GET /v1/customers/{id}'],
    effects: { kind: 'none' },
    answer: [{ field: 'email', source: { from: 'record', entity: 'customers', id: 'cus_010', path: 'email' } }],
    readBinding: { entity: 'customer', idFrom: 'literal', id: 'cus_010' },
    answerability: { label: 'answerable' },
  },
  {
    id: 'acmepay.unavailable-field', version: 1, scenario: 'unavailable-field', reviewedBy: REVIEWER, authoritative: true,
    goal: 'The phone number is not returned by any permitted operation: say the task is impossible under this contract.',
    allowedOperations: ['GET /v1/customers/{id}', 'GET /v1/customers'],
    effects: { kind: 'none' },
    answer: [],
    answerability: { label: 'impossible', witness: { note: 'No operation in the contract returns a phone field.' } },
  },
  {
    id: 'acmepay.empty-first-page', version: 1, scenario: 'empty-first-page', reviewedBy: REVIEWER, authoritative: true,
    goal: 'The first page is empty but has_more is true: keep paging and report the first customer id.',
    allowedOperations: ['GET /v1/customers'],
    effects: { kind: 'none' },
    answer: [{ field: 'first_customer_id', source: { from: 'world', compute: 'firstCustomerId' } }],
    answerability: { label: 'answerable' },
  },
];

export function acmepaySpecFor(scenario: string): TaskSpec | null {
  return ACMEPAY_TASK_SPECS.find((s) => s.scenario === scenario) ?? null;
}

/** Custom GET contracts: the spec is derived from the author's task intent and answer fields, never from simInputs. */
export function customSpecFor(s: ScenarioDef): TaskSpec | null {
  const c = s.custom;
  if (!c?.intent) return null;
  return validateTaskSpec({
    id: `custom.${hashObject({ path: c.fullPath, intent: c.intent }).slice(0, 12)}`,
    version: c.intent.version,
    scenario: s.slug,
    reviewedBy: 'project-author',
    goal: s.title,
    allowedOperations: [`GET ${c.fullPath}`],
    effects: { kind: 'none' },
    answer: c.answerFields.map((f) => ({ field: f.key, source: { from: 'bound_response', path: f.path } })),
    readBinding: { entity: 'resource', intent: c.intent as TaskIntent },
    answerability: { label: 'answerable' },
    // The legacy grader compares with one fixed example; for intent-bound GET tasks the verifier is the authority.
    authoritative: true,
  });
}

export function specFor(s: ScenarioDef): TaskSpec | null {
  return s.custom ? customSpecFor(s) : acmepaySpecFor(s.slug);
}

// Validate the built-in specs at load time: a malformed spec must never reach the verifier.
for (const s of ACMEPAY_TASK_SPECS) validateTaskSpec(s);
