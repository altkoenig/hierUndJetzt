#!/usr/bin/env node
import { migrate } from './migrations.js';
import { openDatabase } from './db.js';

const db = await openDatabase();
const done = await migrate(db);
console.log(done.length ? `applied migrations: ${done.join(', ')}` : 'schema is up to date');
await db.close();
