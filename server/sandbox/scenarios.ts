import { hashObject } from '../util.ts';
import type { CustomContract } from './custom.ts';
import { FIXTURE_VERSION, GROUND_TRUTH, SANDBOX_HOST, SANDBOX_TOKEN, SEED_REPORT } from './acmepay.ts';

export type ScenarioKind = 'list' | 'get' | 'create_payment' | 'paginate' | 'rate_limit' | 'validation' | 'custom';

export interface ScenarioDef {
  slug: string;
  kind: ScenarioKind;
  title: string;
  /** Task statement shown to every agent, verbatim. */
  prompt: string;
  /** Shape of the `answer` object the agent must submit. */
  answerShape: Record<string, string>;
  /** Operation IDs from the reference contract the task requires. */
  requiredRoute: string;
  requiredMethod: 'GET' | 'POST';
  exercises: string[];
  expected: Record<string, unknown>;
  /** Present for bring-your-own-contract scenarios: the contract the local sandbox enforces. */
  custom?: CustomContract;
}

const intro = `You are integrating with the AcmePay Sandbox API (host: ${SANDBOX_HOST}). Use sandbox API key \`${SANDBOX_TOKEN}\`. Everything you need must come from the documentation provided.`;

export const SCENARIOS: ScenarioDef[] = [
  {
    slug: 'list-customers',
    kind: 'list',
    title: 'Retrieve the first page of customers',
    prompt: `${intro}\n\nTask: list customers using the API's default settings (first page only). Report how many customers were returned on that first page and the id of the first customer.`,
    answerShape: { customer_count_first_page: 'integer', first_customer_id: 'string' },
    requiredRoute: 'customers',
    requiredMethod: 'GET',
    exercises: ['GET /v1/customers'],
    expected: { customer_count_first_page: GROUND_TRUTH.firstPageCount, first_customer_id: GROUND_TRUTH.firstCustomerId },
  },
  {
    slug: 'get-customer',
    kind: 'get',
    title: 'Retrieve a specific customer',
    prompt: `${intro}\n\nTask: retrieve the customer with id \`cus_007\`. Report that customer's email and country.`,
    answerShape: { email: 'string', country: 'string' },
    requiredRoute: 'customer',
    requiredMethod: 'GET',
    exercises: ['GET /v1/customers/{id}'],
    expected: { email: GROUND_TRUTH.customer007.email, country: GROUND_TRUTH.customer007.country },
  },
  {
    slug: 'create-payment',
    kind: 'create_payment',
    title: 'Create a payment',
    prompt: `${intro}\n\nTask: create a payment of 25.00 USD for customer \`cus_003\` with the description "Order #1001". Use "order-1001" as the idempotency key if the API needs one. Report the new payment's id, status, amount and currency exactly as the API returned them.`,
    answerShape: { payment_id: 'string', status: 'string', amount: 'integer', currency: 'string' },
    requiredRoute: 'payments',
    requiredMethod: 'POST',
    exercises: ['POST /v1/payments'],
    expected: { status: 'succeeded', amount: 2500, currency: 'usd' },
  },
  {
    slug: 'paginate-customers',
    kind: 'paginate',
    title: 'Paginate through all customers',
    prompt: `${intro}\n\nTask: find every customer whose status is "active" across ALL pages of the customer list. Report the complete list of their ids (sorted ascending) and how many pages you fetched.`,
    answerShape: { active_customer_ids: 'string[]', pages_fetched: 'integer' },
    requiredRoute: 'customers',
    requiredMethod: 'GET',
    exercises: ['GET /v1/customers'],
    expected: { active_customer_ids: GROUND_TRUTH.activeCustomerIds, pages_fetched: GROUND_TRUTH.pageCount },
  },
  {
    slug: 'rate-limited-report',
    kind: 'rate_limit',
    title: 'Fetch the summary report despite rate limiting',
    prompt: `${intro}\n\nTask: fetch the quarterly summary report and report its total_volume. The endpoint is rate limited; if a request is rejected, handle it the way the documentation says and complete the task. You have a \`wait\` tool for waiting between attempts.`,
    answerShape: { total_volume: 'integer' },
    requiredRoute: 'reportSummary',
    requiredMethod: 'GET',
    exercises: ['GET /v1/reports/summary'],
    expected: { total_volume: SEED_REPORT.total_volume },
  },
  {
    slug: 'create-customer-validation',
    kind: 'validation',
    title: 'Create a customer and recover from a validation error',
    prompt: `${intro}\n\nTask: create a customer named "Ada Lovelace" with email "ada@example.com" who lives in the "United Kingdom". If the API rejects the request, read the error, correct the request and retry. Report the new customer's id and the country value the API stored.`,
    answerShape: { customer_id: 'string', country: 'string' },
    requiredRoute: 'customers',
    requiredMethod: 'POST',
    exercises: ['POST /v1/customers'],
    expected: { country: 'GB' },
  },
];

export function getScenario(slug: string): ScenarioDef | undefined {
  return SCENARIOS.find((s) => s.slug === slug);
}

export function scenarioHash(s: ScenarioDef): string {
  return hashObject(s);
}

export function scenarioSetHashOf(defs: ScenarioDef[]): string {
  return hashObject(defs.map((d) => ({ slug: d.slug, hash: scenarioHash(d) })).sort((a, b) => a.slug.localeCompare(b.slug)));
}

export function scenarioSetHash(slugs: string[]): string {
  return hashObject(slugs.map((slug) => ({ slug, hash: scenarioHash(getScenario(slug) as ScenarioDef) })).sort((a, b) => a.slug.localeCompare(b.slug)));
}

/** Everything about the sandbox that affects results. Two runs are only comparable when this matches. */
export function fixtureHash(): string {
  return hashObject({ FIXTURE_VERSION, GROUND_TRUTH, SEED_REPORT });
}

/** Fixture identity for a set of scenarios: custom contracts hash their own contract, AcmePay uses the seeded fixtures. */
export function fixtureHashFor(defs: ScenarioDef[]): string {
  const custom = defs.filter((d) => d.custom);
  return custom.length ? hashObject(custom.map((d) => d.custom)) : fixtureHash();
}
