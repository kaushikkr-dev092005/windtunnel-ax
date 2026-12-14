/**
 * Documentation mutation operators (F06). Deterministic and reversible: an operator plus a seed always yields the
 * same edit on an immutable copy, with the exact diff and the original evidence span recorded. An edit that does not
 * apply cleanly is reported as INVALID, never silently skipped.
 */
import { createTwoFilesPatch } from 'diff';
import { hashObject, seededRandom } from '../util.ts';

export type MutationOperator =
  | 'endpoint_rename'
  | 'auth_scheme'
  | 'required_to_optional'
  | 'parameter_rename'
  | 'pagination_mismatch'
  | 'remove_idempotency'
  | 'control_whitespace'
  | 'control_unrelated_prose'
  | 'control_equivalent_example';

export interface OperatorDef {
  id: MutationOperator;
  label: string;
  control: boolean;
  /** Scenarios whose correct completion depends on the mutated statement. */
  affects: string[];
  /** Relationship of the mutated text to the API contract. */
  relationship: 'contradicts_contract' | 'omits_requirement' | 'weakens_requirement' | 'equivalent';
  /** Candidate edit sites: [from, to]. The seed picks one when several apply. */
  sites: [string, string][];
}

export const OPERATORS: OperatorDef[] = [
  { id: 'endpoint_rename', label: 'Endpoint rename', control: false, affects: ['get-customer'], relationship: 'contradicts_contract', sites: [['`GET /v1/customers/{id}`', '`GET /v1/clients/{id}`']] },
  { id: 'auth_scheme', label: 'Auth scheme change', control: false, affects: ['get-customer', 'list-customers', 'create-payment'], relationship: 'contradicts_contract', sites: [['sending your secret key in the `Authorization` header as a bearer token (`Authorization: Bearer <api key>`)', 'sending your secret key in the `X-API-Key` header']] },
  { id: 'required_to_optional', label: 'Required field made optional', control: false, affects: ['create-payment'], relationship: 'weakens_requirement', sites: [['| `currency` | string | Yes |', '| `currency` | string | No |'], ['| `amount` | integer | Yes |', '| `amount` | integer | No |']] },
  { id: 'parameter_rename', label: 'Parameter rename', control: false, affects: ['list-customers', 'paginate-customers'], relationship: 'contradicts_contract', sites: [['| `limit` | integer | No |', '| `page_size` | integer | No |']] },
  { id: 'pagination_mismatch', label: 'Pagination style mismatch', control: false, affects: ['paginate-customers'], relationship: 'contradicts_contract', sites: [['List endpoints use cursor-based pagination.', 'List endpoints use page-number pagination: pass `page` (starting at 1).'], ['| `cursor` | string | No |', '| `page` | integer | No |']] },
  { id: 'remove_idempotency', label: 'Idempotency instruction removed', control: false, affects: ['create-payment'], relationship: 'omits_requirement', sites: [['| `Idempotency-Key` | Yes | A unique string for each payment attempt. Retrying with the same key returns the original payment |\n', '']] },
  { id: 'control_whitespace', label: 'Harmless formatting (control)', control: true, affects: [], relationship: 'equivalent', sites: [['## Customers\n', '## Customers\n\n']] },
  { id: 'control_unrelated_prose', label: 'Unrelated prose (control)', control: true, affects: [], relationship: 'equivalent', sites: [['No real money moves in the sandbox.', 'No real money moves in the sandbox. The sandbox is reset nightly.']] },
  { id: 'control_equivalent_example', label: 'Equivalent example (control)', control: true, affects: [], relationship: 'equivalent', sites: [['curl https://sandbox.acmepay.dev/v1/customers/cus_001 \\', 'curl "https://sandbox.acmepay.dev/v1/customers/cus_001" \\']] },
];

export interface Mutation {
  id: string;
  operator: MutationOperator;
  seed: string;
  label: string;
  control: boolean;
  affects: string[];
  relationship: OperatorDef['relationship'];
  valid: boolean;
  invalidReason?: string;
  /** 1-based line span of the original evidence. */
  span: { startLine: number; endLine: number; text: string } | null;
  diff: string;
  content: string;
}

export function applyMutation(base: string, page: string, operator: MutationOperator, seed: string): Mutation {
  const def = OPERATORS.find((o) => o.id === operator);
  if (!def) throw new Error(`unknown operator ${operator}`);
  const applicable = def.sites.filter(([from]) => base.includes(from));
  const id = `mut_${hashObject({ operator, seed, base: hashObject(base) }).slice(0, 12)}`;
  const common = { id, operator, seed, label: def.label, control: def.control, affects: def.affects, relationship: def.relationship };
  if (!applicable.length) return { ...common, valid: false, invalidReason: 'no edit site found in this documentation', span: null, diff: '', content: base };
  const [from, to] = applicable[Math.floor(seededRandom(`${operator}:${seed}`)() * applicable.length)] as [string, string];
  const at = base.indexOf(from);
  const content = base.slice(0, at) + to + base.slice(at + from.length);
  if (content === base) return { ...common, valid: false, invalidReason: 'the edit does not change the text', span: null, diff: '', content: base };
  const startLine = base.slice(0, at).split('\n').length;
  const endLine = startLine + from.split('\n').length - 1;
  const diff = createTwoFilesPatch(`a/${page}`, `b/${page}`, base, content, '', '', { context: 2 }).replace(/^Index: .*\n=+\n/, '').replace(/^=+\n/, '');
  return { ...common, valid: true, span: { startLine, endLine, text: from.trim().slice(0, 300) }, diff, content };
}
