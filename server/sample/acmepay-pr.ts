/**
 * DEMO fixture: an example documentation pull request against the AcmePay docs.
 * It does two things a reviewer would call tidy-ups: fixes the stale customer endpoint (a recovery), and
 * "normalises" the payments endpoint to singular (a regression). The diff is generated from the real flawed docs,
 * so it applies cleanly to the seeded documentation version.
 */
import { createPatch } from 'diff';
import { ACMEPAY_FLAWED_DOCS } from './acmepay-docs.ts';

function tidied(): string {
  return ACMEPAY_FLAWED_DOCS.replace('`GET /v1/clients/{id}`', '`GET /v1/customers/{id}`')
    .replace('curl https://sandbox.acmepay.dev/v1/clients/cus_001', 'curl https://sandbox.acmepay.dev/v1/customers/cus_001')
    .replace('`POST /v1/payments`', '`POST /v1/payment`')
    .replace('curl -X POST https://sandbox.acmepay.dev/v1/payments', 'curl -X POST https://sandbox.acmepay.dev/v1/payment');
}

export const ACMEPAY_EXAMPLE_PR = {
  number: 128,
  title: 'docs: tidy customer and payment endpoint references',
  description: 'Replaces the old /clients URL with /customers, and uses a singular /payment path to match the naming of the other single-resource endpoints.',
  diff: createPatch('acmepay-docs.md', ACMEPAY_FLAWED_DOCS, tidied(), 'a/acmepay-docs.md', 'b/acmepay-docs.md', { context: 2 }),
};
