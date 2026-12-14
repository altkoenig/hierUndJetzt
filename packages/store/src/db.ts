import pg from 'pg';
import type { PGlite } from '@electric-sql/pglite';

/** Minimale SQL-Schnittstelle, damit Repositories unabhängig vom Treiber sind. */
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface Database extends Queryable {
  /** Führt fn in einer Transaktion aus; bei einer Exception wird zurückgerollt. */
  transaction<R>(fn: (tx: Queryable) => Promise<R>): Promise<R>;
  close(): Promise<void>;
  readonly dialect: 'postgres' | 'pglite';
}

/** PostgreSQL über einen Connection-Pool (Produktion, horizontal skalierbar). */
export function createPostgresDatabase(connectionString: string, poolMax = 10): Database {
  const pool = new pg.Pool({ connectionString, max: poolMax });
  return {
    dialect: 'postgres',
    async query<T>(sql: string, params?: unknown[]) {
      const r = await pool.query(sql, params);
      return { rows: r.rows as T[] };
    },
    async transaction<R>(fn: (tx: Queryable) => Promise<R>) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn({
          async query<T>(sql: string, params?: unknown[]) {
            const r = await client.query(sql, params);
            return { rows: r.rows as T[] };
          },
        });
        await client.query('COMMIT');
        return result;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/**
 * Eingebettetes PostgreSQL (PGlite/WASM) für Entwicklung, Tests und Einzelplatzbetrieb.
 * dataDir 'memory' (oder undefined) = flüchtig.
 */
export async function createPgliteDatabase(dataDir?: string): Promise<Database> {
  const { PGlite } = await import('@electric-sql/pglite');
  const db: PGlite = dataDir && dataDir !== 'memory' ? new PGlite(dataDir) : new PGlite();
  await db.waitReady;
  // PGlite ist single-connection: Transaktionen serialisieren, damit sich parallele Aufrufe nicht mischen.
  let chain: Promise<unknown> = Promise.resolve();
  const serialize = <R>(fn: () => Promise<R>): Promise<R> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };
  return {
    dialect: 'pglite',
    query<T>(sql: string, params?: unknown[]) {
      return serialize(async () => {
        const r = await db.query<T>(sql, params);
        return { rows: r.rows };
      });
    },
    transaction<R>(fn: (tx: Queryable) => Promise<R>) {
      return serialize(() =>
        db.transaction(async (tx) =>
          fn({
            async query<T>(sql: string, params?: unknown[]) {
              const r = await tx.query<T>(sql, params);
              return { rows: r.rows };
            },
          }),
        ),
      );
    },
    close: () => db.close(),
  };
}

export interface DatabaseConfig {
  databaseUrl?: string;
  pgliteDir?: string;
  poolMax?: number;
}

/** Wählt den Treiber anhand der Konfiguration: DATABASE_URL -> PostgreSQL, sonst PGlite. */
export async function openDatabase(config: DatabaseConfig = {}): Promise<Database> {
  const url = config.databaseUrl ?? process.env.DATABASE_URL;
  if (url) return createPostgresDatabase(url, config.poolMax ?? Number(process.env.DB_POOL_MAX ?? 10));
  return createPgliteDatabase(config.pgliteDir ?? process.env.PGLITE_DIR ?? './data/pglite');
}
