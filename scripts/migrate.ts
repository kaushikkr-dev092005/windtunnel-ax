/**
 * Applies SQL migrations to the configured database (local PGlite, WT_DATABASE_URL, or NETLIFY_DB_URL).
 * On Netlify, migrations in netlify/database/migrations are applied automatically by the platform during deploys;
 * this script is for local development and CI.
 */
import { getDb, migrate } from '../server/db/client.ts';

const db = await getDb();
const applied = await migrate(db);
console.log(`[${db.description}] applied ${applied.length} migration(s): ${applied.join(', ') || 'none (up to date)'}`);
await db.close();
