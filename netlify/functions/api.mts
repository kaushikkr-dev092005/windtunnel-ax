import type { Config } from '@netlify/functions';
import { handleApi } from '../../server/api/router.ts';

/**
 * Single API function. All routes live in server/api/router.ts so they can be tested without
 * the Netlify runtime. Streaming (SSE) responses are returned as ReadableStreams.
 */
export default async (req: Request): Promise<Response> => handleApi(req);

export const config: Config = {
  path: '/api/*',
};
