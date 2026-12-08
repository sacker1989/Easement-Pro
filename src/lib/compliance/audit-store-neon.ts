/**
 * The one place a real database driver is named.
 *
 * Everything else in the audit path talks to `SqlExecutor`, so this file is
 * the entire cost of changing providers. It is deliberately four lines of
 * behaviour and a page of reasoning, because the reasoning is the part that
 * was expensive.
 *
 * WHY NEON'S SERVERLESS DRIVER RATHER THAN `pg`. The deployment target is
 * Vercel, and the failure mode that matters there is not query performance but
 * connections: every cold start of every function would open its own pool, and
 * a Postgres instance on a free tier runs out of connection slots long before
 * it runs out of anything else. Neon's driver speaks HTTP, so there is no pool
 * and no session to exhaust — one request, one round trip. `pg` is the better
 * library in a long-lived process and the wrong one here.
 *
 * IT ALSO COVERS BOTH OPTIONS IN THE BRIEF. Vercel Postgres is Neon
 * underneath, so a Vercel Postgres connection string works through this driver
 * unchanged. Picking Neon directly keeps the provider decision reversible
 * without touching code.
 *
 * COST, RECORDED BECAUSE THE BRIEF ASKED. Neon's free tier carries the
 * project at zero revenue: ~0.5 GB of storage and a compute allowance per
 * month, with the compute autosuspending when idle. An audit row is a few
 * hundred bytes and one is written per generated artefact, so storage is not
 * the constraint at any traffic this product will see before it has revenue —
 * the first paid tier is roughly $19/month and nothing here needs it. The
 * autosuspend is worth knowing about: the first query after an idle period
 * pays a cold start of a few hundred milliseconds, which lands on a letter
 * generation rather than on the report, and is the reason the schema call is
 * not on the hot path.
 *
 * THE API SHAPE IS READ, NOT ASSUMED. From the installed driver's own types:
 * `neon(connectionString)` returns a tagged-template function which "also has
 * function properties `query()` and `unsafe()`", where `query()` "takes a
 * query string with embedded `$1`, `$2` (etc.) placeholders, followed by an
 * array of query parameters", and "by default, the query function returns
 * database rows directly". That is exactly `SqlExecutor`, which is why this
 * adapter has no translation in it. The same reading is what caught that the
 * driver runs a single statement per call — see AUDIT_SCHEMA_STATEMENTS.
 *
 * WHAT IS STILL UNVERIFIED, stated plainly. Every line here typechecks
 * against the driver's published types and the store above it is tested
 * against a fake. None of it has executed against a live database, because
 * provisioning one is not something this code can do. The first real
 * connection is the step that proves it, and it belongs to whoever sets the
 * environment variable.
 */

import { neon } from '@neondatabase/serverless';
import type { SqlExecutor } from './audit-store-postgres';

/**
 * Connection string variables, in the order they are preferred.
 *
 * `POSTGRES_URL` first because Vercel Postgres injects it automatically, so a
 * project provisioned through the Vercel dashboard needs nothing configured by
 * hand. `DATABASE_URL` second because that is what Neon's own dashboard hands
 * you, and what every other host calls it.
 */
export const CONNECTION_ENV_VARS = ['POSTGRES_URL', 'DATABASE_URL'] as const;

/**
 * Whether a string is structurally a Postgres connection URL.
 *
 * THIS EXISTS BECAUSE THE DRIVER DOES NOT CHECK. `neon()` was probed against
 * "x", "://", "postgres://" and "http://wrong-scheme/db" and constructed a
 * client for every one of them without complaint — it validates nothing until
 * a query is issued. So a typo in an environment variable would otherwise
 * produce a store that claims `durable: true`, which makes the report render
 * the letter link, which sends a homeowner to a page that fails at submit.
 * That is the exact failure the link gate was added to prevent.
 *
 * WHAT IT CANNOT TELL YOU, stated so nobody reads more into a `true`. Wrong
 * credentials, a deleted database, a firewalled host and an expired password
 * all look identical to a correct string here. Nothing short of connecting
 * distinguishes them, and this is not a connection. It catches the blank, the
 * truncated and the pasted-wrong-thing, which is the whole class of mistake
 * that happens while setting a variable in a dashboard.
 */
export function looksLikePostgresUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  // Both spellings are current: Neon's dashboard hands out `postgresql://`,
  // Vercel injects `postgres://`.
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') return false;
  return url.hostname !== '';
}

export interface ResolvedConnection {
  /** Which variable it came from. Safe to display. */
  readonly envVar: (typeof CONNECTION_ENV_VARS)[number];
  /**
   * False when the variable is set to something that is not a Postgres URL.
   *
   * Distinguished from "nothing is set" because the two need different
   * operator messages: one is an undone step, the other is a done step done
   * wrong, and the second will otherwise look like the first.
   */
  readonly usable: boolean;
  /**
   * The connection string. CONTAINS A PASSWORD.
   *
   * Never put this in a log line, an error message, a readiness detail or any
   * served HTML. `/readiness` already publishes the server's filesystem paths
   * and every open compliance gap; a database password at a guessable URL is a
   * different category of mistake. The field is named so that passing it
   * somewhere is a visible decision.
   */
  readonly connectionString: string;
}

/** The connection string, or null when none is configured. */
export function resolveConnection(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedConnection | null {
  for (const envVar of CONNECTION_ENV_VARS) {
    const value = env[envVar]?.trim();
    if (value !== undefined && value !== '') {
      return { envVar, usable: looksLikePostgresUrl(value), connectionString: value };
    }
  }
  return null;
}

/**
 * Wraps the driver in the port.
 *
 * `sql.query` returns rows directly, so there is nothing to unwrap. The cast
 * narrows the driver's `any[]` row type to the port's row shape; it is the
 * only cast in the audit path and it is here rather than in the store so the
 * store stays driver-agnostic.
 */
export function createNeonExecutor(connectionString: string): SqlExecutor {
  const sql = neon(connectionString);
  return {
    async query(text, params = []) {
      const rows = await sql.query(text, [...params]);
      return rows as readonly Record<string, unknown>[];
    },
  };
}
