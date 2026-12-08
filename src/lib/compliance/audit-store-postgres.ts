/**
 * The durable audit store, for serverless hosts where a file path is not one.
 *
 * WHY THIS EXISTS. `/advocacy` loads its form and then refuses to produce a
 * letter in production, and has done since it was deployed: an artefact
 * surface needs a durable audit store, `AUDIT_LOG_PATH` is unset on Vercel,
 * and setting it would be worse than leaving it — on a serverless host the
 * filesystem is ephemeral, so a file store reports success and loses every
 * record at the next cold start. A silent total loss is the worst available
 * failure for this particular record, which is exactly why
 * `resolveAuditStore` marks an unconfigured production store non-durable and
 * lets the artefact surfaces refuse instead. This module is the thing that
 * makes them stop refusing.
 *
 * A PORT, NOT A DRIVER, and for the reason the file store's header already
 * gives. The store is written against `SqlExecutor` — one method taking
 * parameterised SQL — so:
 *
 *   - it is fully testable with a fake, which matters because CI has no
 *     database and a store that can only be tested against live Postgres is a
 *     store that goes untested;
 *   - the driver is chosen at the edge, in one place, and swapping Neon for
 *     node-postgres or Vercel Postgres touches that place and nothing else;
 *   - the SQL is visible here rather than hidden behind a query builder, which
 *     matters for an append-only table whose whole value is that nobody can
 *     quietly add an UPDATE.
 *
 * PARAMETERISED SQL ONLY. Every value goes through `$n` placeholders. The
 * record contains a homeowner's state and the compliance basis a letter went
 * out under; it is not user-authored free text, but interpolating it would
 * still be the wrong habit to establish in the one module that writes to a
 * database.
 *
 * APPEND-ONLY IS ENFORCED HERE, NOT JUST DOCUMENTED. There is no update and no
 * delete, the same as the `AuditStore` interface, and a test asserts the SQL in
 * this file contains neither. An audit record states what was true at a
 * moment; correcting one means appending a later record.
 *
 * JSONB FOR THE RECORD, ONE COLUMN FOR THE QUERY. `state` is duplicated out of
 * the record into its own column because `findByState` is the only query this
 * interface has, and an index on a column beats a JSON extraction. Everything
 * else stays in the document, so adding a field to `SendAuditRecord` needs no
 * migration — which is the right trade for a table that is written far more
 * often than it is read.
 */

import type { SendAuditRecord } from './audit-record';
import type { AuditStore } from './audit-store';

/**
 * The minimum this store needs from a database.
 *
 * Deliberately not a driver's own type. `pg`, `@vercel/postgres` and
 * `@neondatabase/serverless` each expose a `query(text, params)` form, so one
 * thin wrapper adapts any of them, and a fake implements it in four lines.
 */
export interface SqlExecutor {
  query(
    text: string,
    params?: readonly unknown[],
  ): Promise<readonly Record<string, unknown>[]>;
}

/** The table name, in one place because three statements name it. */
export const AUDIT_TABLE = 'send_audit';

/**
 * The schema, idempotent so it can run on every cold start without a
 * migration tool.
 *
 * `id BIGSERIAL` gives a stable append order independent of the clock.
 * `recorded_at` is the database's own time, which is a different fact from the
 * record's `generatedAt` — the latter is what the application believed, the
 * former is when the row landed, and a discrepancy between them is itself
 * worth being able to see.
 *
 * The index is on `upper(state)` to match how `findByState` compares, since an
 * index on `state` would not be used by a query that upper-cases it.
 */
export const AUDIT_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS ${AUDIT_TABLE} (
  id BIGSERIAL PRIMARY KEY,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  state TEXT NOT NULL,
  record JSONB NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS ${AUDIT_TABLE}_state_idx ON ${AUDIT_TABLE} (upper(state))`,
];

/**
 * The same schema as one script, for pasting into psql or a dashboard.
 *
 * NOT what `ensureAuditSchema` runs, and the distinction is load-bearing
 * rather than tidiness: Neon's HTTP driver — the one this deploys on — runs
 * "a single SQL query (no session or transactions)" per call, so a two
 * statement string fails. Found by reading the installed driver's own types
 * rather than at the first cold start in production, which is where it would
 * otherwise have surfaced.
 */
export const AUDIT_SCHEMA_SQL = `${AUDIT_SCHEMA_STATEMENTS.join(';\n')};`;

/**
 * Applies the schema. Safe to call repeatedly.
 *
 * Separate from the store so a caller decides when it runs. Doing it inside
 * `append` would put three statements on the hot path of every letter.
 *
 * Sequential rather than one call, per AUDIT_SCHEMA_SQL's note. Both
 * statements are IF NOT EXISTS, so two functions racing on a cold start both
 * succeed.
 */
export async function ensureAuditSchema(exec: SqlExecutor): Promise<void> {
  for (const statement of AUDIT_SCHEMA_STATEMENTS) {
    await exec.query(statement);
  }
}

/**
 * Wraps an executor so the schema is applied once, on first use.
 *
 * WHY LAZILY AND NOT AT MODULE LOAD. There is no migration step in this
 * deployment and no process that runs before the first request — a serverless
 * function's first letter IS the first thing that happens. Applying the schema
 * on every append would put two extra statements on the hot path of every
 * letter; applying it at import time would run it on any route that merely
 * touches this module, including the ones that never write.
 *
 * A FAILED ATTEMPT IS RETRIED RATHER THAN CACHED. Memoising the promise is the
 * obvious implementation and it has a quiet failure: a rejected promise is
 * cached, so one transient network error at the wrong moment makes every
 * subsequent write in that process fail with a stale error, until a cold start
 * happens to clear it. The reset below costs one line and turns that into a
 * retry on the next attempt.
 *
 * Concurrent first calls share one attempt, which is why this holds a promise
 * rather than a boolean.
 */
export function ensureSchemaOnFirstUse(exec: SqlExecutor): SqlExecutor {
  let ready: Promise<void> | null = null;
  return {
    async query(text, params) {
      if (ready === null) {
        ready = ensureAuditSchema(exec).catch((err: unknown) => {
          ready = null;
          throw err;
        });
      }
      await ready;
      return exec.query(text, params);
    },
  };
}

/**
 * A row's `record` column, whatever the driver did with the JSONB.
 *
 * Drivers disagree: some parse JSONB into an object, some hand back the text.
 * Both are handled rather than assumed, because the failure mode of assuming
 * is that every record reads back as a string and nothing says so.
 *
 * Anything that is not an object is SKIPPED rather than thrown on, matching
 * the file store: one unreadable row must not make the other ten thousand
 * unreadable, which would turn a small loss into the total loss this store
 * exists to prevent.
 */
function recordOf(row: Record<string, unknown>): SendAuditRecord | null {
  const raw = row.record;
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === 'object' && parsed !== null ? (parsed as SendAuditRecord) : null;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object' && raw !== null) return raw as SendAuditRecord;
  return null;
}

function recordsOf(rows: readonly Record<string, unknown>[]): readonly SendAuditRecord[] {
  const out: SendAuditRecord[] = [];
  for (const row of rows) {
    const record = recordOf(row);
    if (record !== null) out.push(record);
  }
  return out;
}

/**
 * Postgres-backed, durable, append-only.
 *
 * `durable: true` is the claim the whole module exists to be able to make
 * honestly. It is read by exactly one thing — the guard in `recordSend` — and
 * is true here because the rows outlive the process, which on a serverless
 * host is the only property that matters.
 */
export function createPostgresAuditStore(exec: SqlExecutor): AuditStore {
  return {
    kind: 'postgres',
    durable: true,

    async append(record: SendAuditRecord) {
      await exec.query(
        `INSERT INTO ${AUDIT_TABLE} (state, record) VALUES ($1, $2)`,
        [record.state, JSON.stringify(record)],
      );
    },

    async all() {
      // id, not recorded_at: two rows can share a timestamp, and append order
      // is the thing a reader of an audit trail is reconstructing.
      const rows = await exec.query(`SELECT record FROM ${AUDIT_TABLE} ORDER BY id ASC`);
      return recordsOf(rows);
    },

    async findByState(state: string) {
      const rows = await exec.query(
        `SELECT record FROM ${AUDIT_TABLE} WHERE upper(state) = upper($1) ORDER BY id ASC`,
        [state.trim()],
      );
      return recordsOf(rows);
    },

    async count() {
      const rows = await exec.query(`SELECT count(*)::int AS n FROM ${AUDIT_TABLE}`);
      const n = rows[0]?.n;
      return typeof n === 'number' ? n : Number(n ?? 0);
    },
  };
}
