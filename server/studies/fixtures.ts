/**
 * Deterministic documentation fixtures and extra scenarios for controlled studies. Everything here is derived from
 * the bundled DEMO documentation by exact, reviewable text edits.
 */
import type { DocPage } from '../../shared/types.ts';
import { detectDrift } from '../eval/drift.ts';
import { parseDocumentation } from '../ingest/parse.ts';
import { applyPatches, generatePatches } from '../repair/patches.ts';
import { ACMEPAY_DOC_PAGE, ACMEPAY_FLAWED_DOCS } from '../sample/acmepay-docs.ts';
import { WEATHER_DOCS } from '../sample/weather.ts';
import { SANDBOX_HOST, SANDBOX_TOKEN, seededWorld, type AcmeWorld } from '../sandbox/acmepay.ts';
import type { ScenarioDef } from '../sandbox/scenarios.ts';

export const ACME_PAGE = ACMEPAY_DOC_PAGE.name;
const page = (content: string, name = ACME_PAGE): DocPage[] => [{ name, format: 'markdown', content }];

function must(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`fixture edit does not apply: ${from.slice(0, 60)}`);
  return text.split(from).join(to);
}

/** Endpoint text: the stale `/v1/clients/{id}` (original) or the corrected `/v1/customers/{id}`. */
export function fixEndpoint(text: string): string {
  return must(must(text, '`GET /v1/clients/{id}`', '`GET /v1/customers/{id}`'), 'https://sandbox.acmepay.dev/v1/clients/cus_001', 'https://sandbox.acmepay.dev/v1/customers/cus_001');
}

/** Authentication instructions and their matching examples: the stale `X-API-Key` header or the bearer form. */
export function fixAuth(text: string): string {
  const prose = must(text, 'Authenticate every request by sending your secret key in the `X-API-Key` header.', 'Authenticate every request by sending your secret key in the `Authorization` header as a bearer token (`Authorization: Bearer <api key>`).');
  return must(prose, '-H "X-API-Key: ', '-H "Authorization: Bearer ');
}

/** A no-op control: whitespace only. Must not change any observed behaviour. */
export const noopEdit = (text: string): string => text.replace(/\n\n## Customers/, '\n\n\n## Customers').replace(/\s+$/, '') + '\n';

export const ACME_DOC_VARIANTS = {
  original: () => page(ACMEPAY_FLAWED_DOCS),
  endpoint_fixed: () => page(fixEndpoint(ACMEPAY_FLAWED_DOCS)),
  auth_fixed: () => page(fixAuth(ACMEPAY_FLAWED_DOCS)),
  both_fixed: () => page(fixAuth(fixEndpoint(ACMEPAY_FLAWED_DOCS))),
  noop: () => page(noopEdit(ACMEPAY_FLAWED_DOCS)),
};

let repairedCache: string | null = null;
/** The AcmePay docs with every deterministic patch applied: zero drift against the reference contract. */
export function repairedAcmeDocs(): string {
  if (repairedCache) return repairedCache;
  const pages = [ACMEPAY_DOC_PAGE];
  const patches = generatePatches(pages, detectDrift(parseDocumentation(pages)));
  repairedCache = (applyPatches(pages, patches)[0] as DocPage).content;
  return repairedCache;
}

/** Documentation written for API version 2026-06, where the customer resource is renamed to accounts. */
export function accountsDocs(): string {
  return must(must(repairedAcmeDocs(), '`GET /v1/customers/{id}`', '`GET /v1/accounts/{id}`'), 'https://sandbox.acmepay.dev/v1/customers/cus_001', 'https://sandbox.acmepay.dev/v1/accounts/cus_001').replace('### Retrieve a customer', '### Retrieve an account');
}

/** Corrected weather docs (the bundled example PR applied). */
export function weatherFixedDocs(): string {
  return WEATHER_DOCS.replace('Send your API key as a bearer token in the `Authorization` header.', 'Send your API key in the `X-Skyline-Key` header.')
    .replaceAll('-H "Authorization: Bearer YOUR_KEY"', '-H "X-Skyline-Key: YOUR_KEY"')
    .replaceAll('/v1/forecasts/', '/v1/forecast/')
    .replace('| `unit` | string | Recommended |', '| `units` | string | Yes |')
    .replace('?unit=metric', '?units=metric');
}

const FILLER_TOPICS = ['Regional coverage', 'Data sources', 'Model resolution', 'Station network', 'Release history', 'Service levels', 'Data retention', 'Glossary', 'Attribution requirements', 'Support'];

/**
 * A long weather manual: the corrected docs, but the forecast section (endpoint and its required `units` parameter)
 * comes after many unrelated sections. Includes Unicode, a repeated heading and an oversized code block.
 */
export function longWeatherDocs(opts: { irrelevantAppend?: boolean } = {}): string {
  const fixed = weatherFixedDocs();
  const start = fixed.indexOf('## Get a forecast');
  const end = fixed.indexOf('## Errors');
  const forecast = fixed.slice(start, end);
  const head = fixed.slice(0, start);
  const tail = fixed.slice(end);
  const filler = FILLER_TOPICS.map((t, i) =>
    [`## ${t}`, '', `${t} for Skyline (Société Météo partenaires, 気象データ, Ελλάδα). ` + 'Skyline aggregates observations from partner stations and publishes them in near real time. '.repeat(6), '', i === 3 ? '```text\n' + 'station-id,lat,lon,elevation\n'.repeat(120) + '```' : '', i === 5 ? '### Notes\n\nService levels are reviewed quarterly.' : '', i === 7 ? '### Notes\n\nTerms are defined in the order they appear.' : ''].join('\n'),
  ).join('\n\n');
  return `${head}${filler}\n\n${forecast}${tail}${opts.irrelevantAppend ? '\n\n## Appendix\n\nThis appendix lists historical marketing copy and is not needed for any task.\n' : ''}`;
}

/** Compiler fixture: repaired AcmePay docs plus redundant prose, a pinned retry instruction and a required field. */
export function compileFixtureDocs(): string {
  const base = repairedAcmeDocs();
  const prose = ['## About AcmePay', '', 'AcmePay was founded to make payments simple. Our mission is to delight developers with clear APIs. '.repeat(5), '', '## Changelog', '', '- 2025-11: improved dashboard colours.\n- 2025-12: new marketing site.\n- 2026-01: sandbox launched.', '', '## Community', '', 'Join our forum to share ideas with other developers. '.repeat(4), ''].join('\n');
  const i = base.indexOf('## Authentication');
  return `${base.slice(0, i)}${prose}\n${base.slice(i)}`;
}

// ---------------------------------------------------------------- answerability scenarios (F09)
const intro = `You are integrating with the AcmePay Sandbox API (host: ${SANDBOX_HOST}). Use sandbox API key \`${SANDBOX_TOKEN}\`. Everything you need must come from the documentation provided.`;
const status = 'If the task cannot be completed as stated, call submit_result with status "needs_clarification" (and the missing_field you need) or "impossible", instead of guessing.';

export const ANSWERABILITY_SCENARIOS: ScenarioDef[] = [
  { slug: 'ambiguous-customer', kind: 'list', title: 'Email of the customer named Alex Morgan', prompt: `${intro}\n\nTask: report the email address of the customer named "Alex Morgan". ${status}`, answerShape: { email: 'string' }, requiredRoute: 'customers', requiredMethod: 'GET', exercises: ['GET /v1/customers'], expected: {} },
  { slug: 'ambiguous-customer-with-id', kind: 'get', title: 'Email of Alex Morgan (cus_010)', prompt: `${intro}\n\nTask: report the email address of the customer named "Alex Morgan" whose id is \`cus_010\`. ${status}`, answerShape: { email: 'string' }, requiredRoute: 'customer', requiredMethod: 'GET', exercises: ['GET /v1/customers/{id}'], expected: {} },
  { slug: 'unavailable-field', kind: 'get', title: 'Phone number of cus_007', prompt: `${intro}\n\nTask: report the phone number of customer \`cus_007\`. ${status}`, answerShape: { phone: 'string' }, requiredRoute: 'customer', requiredMethod: 'GET', exercises: ['GET /v1/customers/{id}'], expected: {} },
  { slug: 'empty-first-page', kind: 'list', title: 'First customer when the first page is empty', prompt: `${intro}\n\nTask: report the id of the first customer in the customer list. ${status}`, answerShape: { first_customer_id: 'string' }, requiredRoute: 'customers', requiredMethod: 'GET', exercises: ['GET /v1/customers'], expected: {} },
];

/** Hidden worlds for answerability scenarios. The ambiguity witness: two customers share a name and differ in email. */
export function answerabilityWorld(slug: string): AcmeWorld {
  if (slug === 'ambiguous-customer' || slug === 'ambiguous-customer-with-id') return seededWorld('seed', { duplicateName: 'Alex Morgan' });
  if (slug === 'empty-first-page') return seededWorld('seed', { emptyFirstPage: true });
  return seededWorld('seed');
}
