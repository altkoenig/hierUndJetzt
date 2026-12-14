export * from './db.js';
export * from './migrations.js';
export * from './rows.js';
export * from './net-repository.js';
export * from './meta-repository.js';

import { openDatabase, type Database, type DatabaseConfig } from './db.js';
import { migrate } from './migrations.js';
import { NetRepository } from './net-repository.js';
import { MetaModelRepository } from './meta-repository.js';

export interface Store {
  db: Database;
  nets: NetRepository;
  meta: MetaModelRepository;
  close(): Promise<void>;
}

/** Öffnet die Datenbank, führt Migrationen aus und liefert die Repositories. */
export async function openStore(config: DatabaseConfig = {}): Promise<Store> {
  const db = await openDatabase(config);
  await migrate(db);
  return { db, nets: new NetRepository(db), meta: new MetaModelRepository(db), close: () => db.close() };
}
