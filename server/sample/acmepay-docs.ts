/**
 * DEMO fixture: documentation for the fictional "AcmePay Sandbox API", with deliberate defects.
 *
 * Planted defects (the reference sandbox implements the correct contract):
 *   1. Incorrect authentication header: documents `X-API-Key`; the API requires `Authorization: Bearer`.
 *   2. Ambiguous required field: `currency` on POST /v1/payments is "Recommended"; it is required.
 *   3. Misleading pagination example: documents `page` / `per_page`; the API uses `cursor` / `limit`.
 *   4. Outdated endpoint reference: documents GET /v1/clients/{id}; the endpoint is /v1/customers/{id}.
 * Unplanned but realistic gaps: rate-limit behaviour (Retry-After) and 422 validation errors are not documented.
 */
export const ACMEPAY_FLAWED_DOCS = `# AcmePay Sandbox API

> AcmePay lets you accept payments and manage customers. The sandbox base URL is \`https://sandbox.acmepay.dev/v1\`.
> Use your sandbox secret key (starts with \`sk_test_\`). No real money moves in the sandbox.

## Authentication

Authenticate every request by sending your secret key in the \`X-API-Key\` header.

\`\`\`bash
curl https://sandbox.acmepay.dev/v1/customers \\
  -H "X-API-Key: sk_test_acme_sandbox_01"
\`\`\`

Requests without a valid key are rejected with a \`401\` status.

## Customers

### List customers

\`GET /v1/customers\`

Returns a page of your customers. Results are paginated with page numbers.

#### Query parameters

| Parameter | Type | Required | Description |
|---|---|---|---|
| \`page\` | integer | No | Page number, starting at 1 |
| \`per_page\` | integer | No | Number of customers per page (maximum 5) |

\`\`\`bash
curl "https://sandbox.acmepay.dev/v1/customers?page=2&per_page=5" \\
  -H "X-API-Key: sk_test_acme_sandbox_01"
\`\`\`

Example response:

\`\`\`json
{
  "object": "list",
  "data": [{ "id": "cus_006", "object": "customer", "name": "Margaret Hamilton", "status": "active" }],
  "has_more": true
}
\`\`\`

### Retrieve a customer

\`GET /v1/clients/{id}\`

Retrieves a single customer by id.

\`\`\`bash
curl https://sandbox.acmepay.dev/v1/clients/cus_001 \\
  -H "X-API-Key: sk_test_acme_sandbox_01"
\`\`\`

### Create a customer

\`POST /v1/customers\`

Creates a customer. Send a JSON body with the Content-Type header set to \`application/json\`.

#### Body fields

| Field | Type | Required | Description |
|---|---|---|---|
| \`name\` | string | Yes | Full name of the customer |
| \`email\` | string | Yes | Email address |
| \`country\` | string | Yes | The customer's country |

\`\`\`bash
curl -X POST https://sandbox.acmepay.dev/v1/customers \\
  -H "X-API-Key: sk_test_acme_sandbox_01" \\
  -H "Content-Type: application/json" \\
  -d '{"name": "Grace Hopper", "email": "grace@example.com", "country": "US"}'
\`\`\`

## Payments

### Create a payment

\`POST /v1/payments\`

Creates a payment for a customer.

#### Headers

| Header | Required | Description |
|---|---|---|
| \`Content-Type\` | Yes | Must be \`application/json\` |
| \`Idempotency-Key\` | Yes | A unique string for each payment attempt. Retrying with the same key returns the original payment |

#### Body fields

| Field | Type | Required | Description |
|---|---|---|---|
| \`customer_id\` | string | Yes | The id of an existing customer |
| \`amount\` | integer | Yes | Amount in the smallest currency unit (for example cents) |
| \`currency\` | string | Recommended | Three-letter ISO currency code. Defaults to USD when omitted |
| \`description\` | string | No | Free-text description |

\`\`\`bash
curl -X POST https://sandbox.acmepay.dev/v1/payments \\
  -H "X-API-Key: sk_test_acme_sandbox_01" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: order-42" \\
  -d '{"customer_id": "cus_001", "amount": 1999, "currency": "usd"}'
\`\`\`

## Reports

### Quarterly summary

\`GET /v1/reports/summary\`

Returns the total payment volume for the current quarter in the field \`total_volume\`. This endpoint is rate limited, so avoid calling it more often than necessary.

## Errors

| Status | Meaning |
|---|---|
| 400 | The request was malformed |
| 401 | Authentication failed |
| 404 | The resource does not exist |
`;

export const ACMEPAY_DOC_PAGE = { name: 'acmepay-docs.md', format: 'markdown' as const, content: ACMEPAY_FLAWED_DOCS };
