/**
 * DEMO fixture for "Bring your own API contract": a second, fictional API (Skyline Weather).
 * The OpenAPI file is the ground truth. The documentation snippet is what agents read, and it is deliberately
 * wrong in three ways: auth scheme, endpoint name and a parameter name (plus an ambiguous "Recommended").
 */
export const WEATHER_SPEC = JSON.stringify(
  {
    openapi: '3.0.3',
    info: { title: 'Skyline Weather API', version: '1.0.0' },
    servers: [{ url: 'https://api.skyline-weather.test/v1' }],
    components: { securitySchemes: { SkylineKey: { type: 'apiKey', in: 'header', name: 'X-Skyline-Key' } } },
    security: [{ SkylineKey: [] }],
    paths: {
      '/forecast/{city}': {
        get: {
          operationId: 'getForecast',
          summary: 'Get current conditions and a daily forecast for a city',
          parameters: [
            { name: 'city', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'units', in: 'query', required: true, schema: { type: 'string', enum: ['metric', 'imperial'] } },
            { name: 'days', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 5 } },
          ],
          responses: { '200': { description: 'Forecast' }, '401': { description: 'Missing or invalid key' } },
        },
      },
    },
  },
  null,
  2,
);

export const WEATHER_DOCS = `# Skyline Weather API

> Skyline serves current conditions and daily forecasts for cities worldwide.
> Base URL: \`https://api.skyline-weather.test/v1\`

## Authentication

Send your API key as a bearer token in the \`Authorization\` header.

\`\`\`bash
curl https://api.skyline-weather.test/v1/forecasts/Lisbon \\
  -H "Authorization: Bearer YOUR_KEY"
\`\`\`

## Get a forecast

\`GET /v1/forecasts/{city}\`

Returns current conditions and a daily forecast for a city.

#### Query parameters

| Parameter | Type | Required | Description |
|---|---|---|---|
| \`unit\` | string | Recommended | Temperature unit: \`metric\` or \`imperial\` |
| \`days\` | integer | No | Number of forecast days (1 to 5) |

\`\`\`bash
curl "https://api.skyline-weather.test/v1/forecasts/Lisbon?unit=metric&days=3" \\
  -H "Authorization: Bearer YOUR_KEY"
\`\`\`

## Errors

| Status | Meaning |
|---|---|
| 400 | The request was malformed |
| 401 | Authentication failed |
| 404 | The city was not found |
`;

export const WEATHER_EXAMPLE_RESPONSE = {
  city: 'Lisbon',
  units: 'metric',
  current: { temp: 18.5, condition: 'cloudy' },
  forecast: [
    { day: '2026-03-01', high: 21, low: 14 },
    { day: '2026-03-02', high: 19, low: 13 },
    { day: '2026-03-03', high: 22, low: 15 },
  ],
};

export const WEATHER_TASK = 'Get the 3-day forecast for Lisbon in metric units. Report the current temperature and the high temperature of the first forecast day.';

export const WEATHER_ANSWER_FIELDS = [
  { key: 'current_temp', path: 'current.temp' },
  { key: 'first_day_high', path: 'forecast.0.high' },
];

export const WEATHER_SIM_INPUTS = { city: 'Lisbon', units: 'metric', days: '3' };
