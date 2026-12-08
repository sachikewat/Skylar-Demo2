import { workerData, type MessagePort } from 'node:worker_threads';
import { Client, types } from 'pg';

types.setTypeParser(20, Number); // COUNT, and other bigint aggregates
types.setTypeParser(1700, Number); // Numeric aggregates used by the reports

interface Query {
  sql: string;
  values?: unknown[];
  signal: SharedArrayBuffer;
}
const { port, url } = workerData as { port: MessagePort; url: string };
const client = new Client({ connectionString: url, connectionTimeoutMillis: 8000, statement_timeout: 10000, query_timeout: 12000 });
client.on('error', () => {
  // Subsequent requests fail and the app can restart without changing database.
});
const connected = client.connect().then(() => null, error => error as Error);

port.on('message', async ({ sql, values, signal }: Query) => {
  try {
    const connectionError = await connected;
    if (connectionError) throw connectionError;
    if (sql === '') {
      await client.end();
      port.postMessage({ ok: true, rows: [], count: 0 });
      return;
    }
    const result = await client.query(sql, values);
    const last = Array.isArray(result) ? result.at(-1) : result;
    port.postMessage({ ok: true, rows: last?.rows ?? [], count: last?.rowCount ?? 0 });
  } catch (error) {
    const cause = error as Error & { code?: string; constraint?: string };
    port.postMessage({ ok: false, message: cause.message, code: cause.code, constraint: cause.constraint });
  } finally {
    const state = new Int32Array(signal);
    Atomics.store(state, 0, 1);
    Atomics.notify(state, 0);
  }
});
