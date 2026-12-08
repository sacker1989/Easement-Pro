/**
 * Which audit store this deployment uses, and whether anyone chose it.
 *
 * THE DISTINCTION THAT MATTERS HERE IS CONFIGURED VERSUS DURABLE, and they are
 * not the same thing. A file store is durable in the sense the guard cares
 * about — a written record survives a process restart — but on a serverless
 * host the filesystem itself is ephemeral, so the same adapter that is correct
 * on a VM silently loses everything on Vercel or Lambda. No code can tell which
 * it is running on reliably, and guessing would produce exactly the false
 * confidence this record exists to prevent.
 *
 * So the resolver reports BOTH facts and refuses to conflate them. An explicit
 * `AUDIT_LOG_PATH` means someone made a decision about where records live. A
 * defaulted path means the app works locally and nobody has decided yet, which
 * is fine in development and is not fine in production — and the difference is
 * surfaced rather than inferred.
 */

import { join } from 'node:path';
import { createFileAuditStore, createInMemoryAuditStore, type AuditStore } from './audit-store';
import { createPostgresAuditStore, ensureSchemaOnFirstUse } from './audit-store-postgres';
import { createNeonExecutor, resolveConnection } from './audit-store-neon';

export const AUDIT_PATH_ENV = 'AUDIT_LOG_PATH';

/** Local fallback. Deliberately inside the project, not a system temp dir. */
const DEFAULT_RELATIVE_PATH = join('.audit', 'sends.jsonl');

export interface AuditStoreConfig {
  readonly store: AuditStore;
  /** True when AUDIT_LOG_PATH was set explicitly. */
  readonly configured: boolean;
  readonly path: string;
  /**
   * Shown to an operator, not to a homeowner. Null when explicitly configured.
   *
   * A temp directory is called out separately because it is the one default
   * that looks like it works and is routinely cleared underneath you.
   */
  readonly warning: string | null;
}

/** Takes only what it reads, so a test need not fabricate a whole ProcessEnv. */
export function resolveAuditStore(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AuditStoreConfig {
  /*
   * A DATABASE WINS OVER A PATH, AND IS CHECKED FIRST.
   *
   * This is the branch that makes the artefact surfaces stop refusing. On a
   * serverless host it is the only one that can: the header above explains
   * that a file store is durable in the sense the guard cares about and still
   * loses everything on Vercel, which is why an unconfigured production
   * deployment is marked non-durable rather than trusted.
   *
   * BEFORE THE PATH, not after, so that a deployment carrying both — a
   * leftover AUDIT_LOG_PATH and a new database — uses the database. The
   * reverse order would let a stale variable quietly keep the old broken
   * behaviour on the host where it is broken.
   *
   * NO CONNECTION IS OPENED HERE. `neon()` returns a query function and speaks
   * HTTP per query, so constructing this is cheap and connectionless — which
   * matters because `surfaceReadiness` calls this resolver on /report purely
   * to ask whether the letter link should render.
   */
  const connection = resolveConnection(env);
  if (connection !== null && connection.usable) {
    return {
      store: createPostgresAuditStore(
        ensureSchemaOnFirstUse(createNeonExecutor(connection.connectionString)),
      ),
      configured: true,
      // THE VARIABLE NAME, NEVER ITS VALUE. See ResolvedConnection.
      path: `postgres, from ${connection.envVar}`,
      warning: null,
    };
  }

  if (connection !== null) {
    /*
     * A VARIABLE SET TO SOMETHING THAT IS NOT A CONNECTION STRING.
     *
     * Checked rather than trusted because the driver does not check: `neon()`
     * was probed against "x" and "://" and built a client for both. Left
     * unchecked, a typo produces a store claiming `durable: true`, which makes
     * the report render the letter link, which sends a homeowner to a page
     * that fails at submit — the exact failure the link gate was added to
     * prevent, reintroduced through the back door.
     *
     * In-memory, so it is non-durable and the artefact surfaces refuse, which
     * is the same safe state as an unconfigured production deployment. The
     * analysis pages depend on no audit module and are untouched.
     *
     * THE VALUE IS NOT QUOTED IN THE WARNING. Whatever was pasted into that
     * variable, it was pasted there as a credential.
     */
    return {
      store: createInMemoryAuditStore(),
      configured: false,
      path: `postgres, from ${connection.envVar} — not a usable connection string`,
      warning:
        `${connection.envVar} is set but is not a Postgres connection URL, so there is no durable ` +
        'audit store and the letter surfaces will refuse to produce a document. It should begin ' +
        'postgres:// or postgresql:// and name a host — compare it with the value the database ' +
        'dashboard shows. Note that this check cannot tell whether the credentials are right, ' +
        'only whether the variable holds a URL. The analysis pages are unaffected.',
    };
  }

  const explicit = env[AUDIT_PATH_ENV]?.trim();

  if (explicit !== undefined && explicit !== '') {
    return {
      store: createFileAuditStore(explicit),
      configured: true,
      path: explicit,
      warning: null,
    };
  }

  const path = join(process.cwd(), DEFAULT_RELATIVE_PATH);
  const fileStore = createFileAuditStore(path);

  // IN PRODUCTION, UNCONFIGURED IS A REFUSAL RATHER THAN A WARNING.
  //
  // A warning is operator-facing and gets shipped past; that is what warnings
  // are for and it is why this cannot rely on one. Marking the store
  // non-durable reuses the guard that already exists — `recordSend` refuses it,
  // `recordGeneration` returns not-ok, and every send flow already withholds
  // its artefact and shows the blocked message. No new error path, and the
  // asymmetry is the right way round: development works, production stops.
  //
  // The file store itself is unchanged and still writes. What is being refused
  // is the CLAIM that an unconfigured production deployment has somewhere
  // durable to put these, which on a serverless host it does not.
  const productionUnconfigured = env.NODE_ENV === 'production';

  return {
    store: productionUnconfigured ? { ...fileStore, durable: false } : fileStore,
    configured: false,
    path,
    warning:
      `${AUDIT_PATH_ENV} is not set, so audit records are being written to ${path}. That works in ` +
      'development. It is NOT a production configuration: on a serverless host the filesystem is ' +
      'ephemeral and every record written there is lost at the next cold start, silently and ' +
      'without error. Set ' +
      `${AUDIT_PATH_ENV} to durable storage, or replace the adapter with a database-backed one, ` +
      'before sending anything real.',
  };
}
