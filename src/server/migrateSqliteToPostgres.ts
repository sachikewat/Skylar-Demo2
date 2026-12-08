import 'dotenv/config';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { validateProductionSecrets } from './crypto.ts';

const sourcePath = process.argv[2];
if (!sourcePath || !fs.statSync(sourcePath, { throwIfNoEntry: false })?.isFile()) {
  throw new Error('Pass the path of an existing, consistent SQLite backup.');
}
if (!process.env.DATABASE_URL?.trim()) throw new Error('Set DATABASE_URL to the destination PostgreSQL database.');
process.env.NODE_ENV = 'production';
validateProductionSecrets();

const { db, runMigrations } = await import('./db.ts');
const source = new Database(sourcePath, { readonly: true, fileMustExist: true });

function identifier(name: string) {
  if (!/^[a-z_][a-z_0-9]*$/i.test(name)) throw new Error('Unsupported database identifier.');
  return '"' + name + '"';
}

// Only app tables present in both schemas are copied. System tables and SQLite
// indexes are recreated by the normal application migrations.
try {
  const integrity = source.pragma('quick_check', { simple: true });
  if (integrity !== 'ok') throw new Error('The source backup did not pass the SQLite integrity check.');
  const sourceTables = source.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY rowid",
  ).all() as { name: string }[];

  source.exec('BEGIN');
  const counts = db.transaction(() => {
    db.exec("SELECT pg_advisory_xact_lock(735031182)");
    runMigrations();
    const destination = new Set((db.prepare(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()",
    ).all() as { name: string }[]).map(row => row.name));
    for (const table of destination) {
      if (db.prepare('SELECT 1 FROM ' + identifier(table) + ' LIMIT 1').get()) {
        throw new Error('The destination already contains data. Import requires an empty application database.');
      }
    }

    const copied: Record<string, number> = {};
    for (const { name } of sourceTables) {
      const table = identifier(name);
      if (!destination.has(name)) {
        if (source.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get()) {
          throw new Error('The backup contains a populated table missing from this app version: ' + name);
        }
        continue;
      }
      const columns = new Set((db.prepare('PRAGMA table_info(' + name + ')').all() as { name: string }[]).map(c => c.name));
      const sourceColumns = (source.pragma('table_info(' + table + ')') as { name: string }[])
        .map(c => c.name).filter(c => columns.has(c));
      if (!sourceColumns.length) continue;
      const selected = sourceColumns.map(identifier).join(', ');
      const oneRow = '(' + sourceColumns.map(() => '?').join(', ') + ')';
      let batch: unknown[][] = [];
      let inserted = 0;
      const flush = () => {
        if (!batch.length) return;
        const result = db.prepare('INSERT INTO ' + table + ' (' + selected + ') VALUES ' +
          batch.map(() => oneRow).join(', ')).run(...batch.flat());
        inserted += result.changes;
        batch = [];
      };
      for (const row of source.prepare('SELECT ' + selected + ' FROM ' + table).raw().iterate() as Iterable<unknown[]>) {
        batch.push(row);
        if (batch.length === 200) flush();
      }
      flush();
      const count = (db.prepare('SELECT COUNT(*) AS count FROM ' + table).get() as { count: number }).count;
      if (count !== inserted) throw new Error('Row count verification failed for ' + name);
      copied[name] = count;
      if (columns.has('id')) {
        const sequence = (db.prepare("SELECT pg_get_serial_sequence(?, 'id') AS name").get(name) as { name: string | null }).name;
        if (sequence) {
          db.prepare('SELECT setval(?::regclass, COALESCE(MAX(id), 1), COUNT(*) > 0) FROM ' + table).get(sequence);
        }
      }
    }
    return copied;
  })();
  console.log('Verified imported row counts:', JSON.stringify(counts));
} finally {
  try {
    source.close();
  } finally {
    db.close();
  }
}
