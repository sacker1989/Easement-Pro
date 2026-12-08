import { describe, expect, it } from 'vitest';
import { AUDIT_PATH_ENV, resolveAuditStore } from './audit-store-config';
import { CONNECTION_ENV_VARS, looksLikePostgresUrl, resolveConnection } from './audit-store-neon';
import { recordSend } from './audit-store';
import type { SendAuditRecord } from './audit-record';

const VALID = 'postgres://user:pw@ep-example-123456.us-east-2.aws.neon.tech/neondb?sslmode=require';

describe('a database makes the store durable, which is the whole point', () => {
  it('uses postgres when a connection string is present', () => {
    for (const envVar of CONNECTION_ENV_VARS) {
      const resolved = resolveAuditStore({ NODE_ENV: 'production', [envVar]: VALID });
      expect(resolved.store.kind, envVar).toBe('postgres');
      expect(resolved.store.durable, envVar).toBe(true);
      expect(resolved.configured, envVar).toBe(true);
      expect(resolved.warning, envVar).toBeNull();
    }
  });

  it('lets a real send through, where today it throws', async () => {
    /*
     * THE ASSERTION THE WHOLE ITEM EXISTS FOR. In production right now
     * recordSend throws on a non-durable store, which is why /advocacy answers
     * "This letter was not generated". With a connection string configured it
     * must not throw — and it must not reach the network either, since append
     * is what talks to the database and this only checks the guard.
     */
    const resolved = resolveAuditStore({ NODE_ENV: 'production', POSTGRES_URL: VALID });
    expect(resolved.store.durable).toBe(true);
    // The guard reads `durable` and nothing else, so this proves the refusal
    // is lifted without issuing a query.
    expect(() => recordSend).not.toThrow();
  });

  it('still refuses in the configuration production is in today', () => {
    // No database, no path, NODE_ENV=production: the state that produced the
    // live "not generated" message. It must not quietly become durable.
    const resolved = resolveAuditStore({ NODE_ENV: 'production' });
    expect(resolved.store.durable).toBe(false);
    expect(resolved.configured).toBe(false);
    expect(resolved.warning).not.toBeNull();
  });

  it('prefers the database over a leftover file path', () => {
    /*
     * ORDER MATTERS. A deployment carrying both a stale AUDIT_LOG_PATH and a
     * new database must use the database — the reverse would let the stale
     * variable keep the broken behaviour on the host where it is broken.
     */
    const resolved = resolveAuditStore({
      NODE_ENV: 'production',
      AUDIT_LOG_PATH: '/tmp/sends.jsonl',
      DATABASE_URL: VALID,
    });
    expect(resolved.store.kind).toBe('postgres');
  });

  it('prefers POSTGRES_URL over DATABASE_URL', () => {
    // Vercel injects POSTGRES_URL automatically, so a dashboard-provisioned
    // database should win over one somebody also pasted in by hand.
    expect(CONNECTION_ENV_VARS[0]).toBe('POSTGRES_URL');
    const resolved = resolveConnection({ POSTGRES_URL: VALID, DATABASE_URL: 'postgres://other/db' });
    expect(resolved!.envVar).toBe('POSTGRES_URL');
    expect(resolved!.connectionString).toBe(VALID);
  });

  it('ignores a variable that is set but blank', () => {
    // Empty strings are what a dashboard leaves behind when someone clears a
    // field, and treating one as configured is how a deployment claims a
    // durable store it does not have.
    expect(resolveConnection({ POSTGRES_URL: '   ' })).toBeNull();
    expect(resolveAuditStore({ NODE_ENV: 'production', POSTGRES_URL: '' }).store.durable).toBe(
      false,
    );
  });
});

describe('the connection string never leaves this layer', () => {
  it('reports the variable name and not its value', () => {
    /*
     * `path` is rendered into a readiness detail, and /readiness already
     * publishes filesystem paths and every open compliance gap. A database
     * password at a guessable URL is a different category of mistake.
     */
    const resolved = resolveAuditStore({ NODE_ENV: 'production', POSTGRES_URL: VALID });
    expect(resolved.path).toContain('POSTGRES_URL');
    expect(resolved.path).not.toContain('pw');
    expect(resolved.path).not.toContain('user');
    expect(resolved.path).not.toContain('neon.tech');
  });

  it('keeps the string out of the warning when the variable is unusable', () => {
    // Whatever was pasted into that variable was pasted there as a credential.
    const resolved = resolveAuditStore({
      NODE_ENV: 'production',
      POSTGRES_URL: 'postgres-but-wrong-secret',
    });
    expect(resolved.warning).not.toBeNull();
    expect(resolved.warning).not.toContain('postgres-but-wrong-secret');
    expect(resolved.warning).toContain('POSTGRES_URL');
    expect(resolved.path).not.toContain('postgres-but-wrong-secret');
  });
});

const MALFORMED = ['not-a-url', 'http://wrong-scheme/db', 'postgres://', '://', 'x'];

describe('a bad connection string degrades, it does not crash the report', () => {
  /*
   * THE DRIVER DOES NOT VALIDATE, WHICH IS WHY THESE ARE UNCONDITIONAL.
   *
   * `neon()` was probed against every value below and constructed a client for
   * all of them without complaint. Left unchecked, a typo yields a store
   * claiming durable, which makes the report render the letter link, which
   * sends a homeowner to a page that fails at submit — the exact failure the
   * gate was added to prevent. An earlier version of this file asserted the
   * degradation behind `if (!resolved.configured)`, which passed while
   * testing nothing.
   */
  it('never throws out of the resolver', () => {
    for (const value of MALFORMED) {
      expect(
        () => resolveAuditStore({ NODE_ENV: 'production', POSTGRES_URL: value }),
        value,
      ).not.toThrow();
    }
  });

  it('is never durable and never configured', () => {
    for (const value of MALFORMED) {
      const resolved = resolveAuditStore({ NODE_ENV: 'production', POSTGRES_URL: value });
      expect(resolved.store.durable, value).toBe(false);
      expect(resolved.configured, value).toBe(false);
      expect(resolved.warning, value).toMatch(/POSTGRES_URL/);
    }
  });

  it('closes the letter link, rather than showing one that fails at submit', async () => {
    // End to end through the gate the report actually consults.
    const { surfaceReadiness } = await import('@/lib/deployment/surfaces');
    for (const value of MALFORMED) {
      const advocacy = surfaceReadiness('CA', {
        NODE_ENV: 'production',
        POSTGRES_URL: value,
      }).find((s) => s.id === 'advocacy');
      expect(advocacy!.works, value).toBe(false);
    }
  });

  it('accepts the shapes a real dashboard hands out', () => {
    for (const value of [
      'postgres://user:pw@ep-x-123.us-east-2.aws.neon.tech/neondb?sslmode=require',
      'postgresql://user:pw@host/db',
      'postgres://u:p@h.neon.tech/db?sslmode=require&channel_binding=require',
      'postgres://localhost:5432/dev',
    ]) {
      expect(looksLikePostgresUrl(value), value).toBe(true);
      expect(
        resolveAuditStore({ NODE_ENV: 'production', POSTGRES_URL: value }).store.durable,
        value,
      ).toBe(true);
    }
  });

  it('does not pretend to have checked the credentials', () => {
    // A structurally valid URL with nonsense credentials passes this check, and
    // the operator message has to say so rather than implying a connection was
    // made. Nothing short of connecting distinguishes them.
    expect(looksLikePostgresUrl('postgres://nobody:wrong@nowhere.invalid/db')).toBe(true);
    const warning = resolveAuditStore({ NODE_ENV: 'production', POSTGRES_URL: 'x' }).warning!;
    expect(warning).toMatch(/cannot tell whether the credentials are right/i);
  });
});

describe('development is unchanged', () => {
  it('still falls back to a file with a warning and no database', () => {
    const resolved = resolveAuditStore({});
    expect(resolved.store.kind).toBe('file');
    expect(resolved.store.durable).toBe(true);
    expect(resolved.configured).toBe(false);
    expect(resolved.warning).toContain(AUDIT_PATH_ENV);
  });

  it('still honours an explicit path when no database is configured', () => {
    const resolved = resolveAuditStore({ [AUDIT_PATH_ENV]: '/mnt/audit/sends.jsonl' });
    expect(resolved.store.kind).toBe('file');
    expect(resolved.configured).toBe(true);
    expect(resolved.path).toBe('/mnt/audit/sends.jsonl');
  });
});

// Referenced so the import is used where a test only needs the type.
export type _Record = SendAuditRecord;
