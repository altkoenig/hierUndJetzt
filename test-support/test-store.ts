import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { openStore, type Store } from '../packages/store/src/index.js';

/**
 * Store für Tests. Ist DATABASE_URL gesetzt, läuft der Test gegen PostgreSQL in einem eigenen,
 * temporären Schema (isoliert und parallel lauffähig); sonst gegen flüchtiges PGlite.
 */
export async function openTestStore(): Promise<Store> {
  const url = process.env.DATABASE_URL;
  if (!url) return openStore({ pgliteDir: 'memory' });

  const schema = `test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();

  const scoped = new URL(url);
  scoped.searchParams.set('options', `-c search_path=${schema}`);
  const store = await openStore({ databaseUrl: scoped.toString(), poolMax: 5 });
  return {
    ...store,
    async close() {
      await store.close();
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      await c.query(`DROP SCHEMA ${schema} CASCADE`);
      await c.end();
    },
  };
}
