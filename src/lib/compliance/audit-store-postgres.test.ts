import { describe, expect, it } from 'vitest';
import {
  AUDIT_SCHEMA_SQL,
  AUDIT_SCHEMA_STATEMENTS,
  AUDIT_TABLE,
  createPostgresAuditStore,
  ensureAuditSchema,
  ensureSchemaOnFirstUse,
  type SqlExecutor,
} from './audit-store-postgres';
import { recordSend } from './audit-store';
import type { SendAuditRecord } from './audit-record';
import { codeOf } from '@/lib/test-support/source-text';

/**
 * The store treats the record as an opaque document — it reads `state` and
 * serialises the rest — so a test record is cast rather than fabricated in
 * full. Building all sixteen fields would assert nothing this module does.
 */
function rec(state: string, extra: Record<string, unknown> = {}): SendAuditRecord {
  return { state, letterType: 'maintenance-request', ...extra } as unknown as SendAuditRecord;
}

interface Call {
  readonly text: string;
  readonly params?: readonly unknown[];
}

/** Matches a fragment of the statement to canned rows. Four lines, as intended. */
function fakeExec(responses: Record<string, readonly Record<string, unknown>[]> = {}) {
  const calls: Call[] = [];
  const exec: SqlExecutor & { calls: Call[] } = {
    calls,
    async query(text, params) {
      calls.push({ text, params });
      for (const [fragment, rows] of Object.entries(responses)) {
        if (text.includes(fragment)) return rows;
      }
      return [];
    },
  };
  return exec;
}

describe('it is a durable store, which is the only claim that matters', () => {
  it('reports postgres and durable', () => {
    const store = createPostgresAuditStore(fakeExec());
    expect(store.kind).toBe('postgres');
    expect(store.durable).toBe(true);
  });

  it('passes the guard that refuses to lose a record', async () => {
    /*
     * THE POINT OF THE WHOLE MODULE. recordSend throws on a non-durable store,
     * which is why /advocacy refuses in production today. This is the
     * assertion that the refusal stops.
     */
    const exec = fakeExec();
    await expect(recordSend(createPostgresAuditStore(exec), rec('CA'))).resolves.toBeUndefined();
    expect(exec.calls).toHaveLength(1);
    expect(exec.calls[0]!.text).toContain('INSERT INTO');
  });
});

describe('writes are parameterised, never interpolated', () => {
  it('sends the state and the document as parameters', async () => {
    const exec = fakeExec();
    await createPostgresAuditStore(exec).append(rec('CA', { complianceBasis: 'accepted-risk' }));

    const call = exec.calls[0]!;
    expect(call.text).toMatch(/\$1/);
    expect(call.text).toMatch(/\$2/);
    expect(call.params?.[0]).toBe('CA');
    expect(typeof call.params?.[1]).toBe('string');
    expect(JSON.parse(String(call.params?.[1])).complianceBasis).toBe('accepted-risk');
  });

  it('puts no record value into the statement text', async () => {
    // The statement must be identical whatever the record says. A value that
    // reaches the SQL text is the bug this test exists for.
    const exec = fakeExec();
    const store = createPostgresAuditStore(exec);
    await store.append(rec('CA'));
    await store.append(rec("Nevada'; DROP TABLE send_audit; --"));
    expect(exec.calls[0]!.text).toBe(exec.calls[1]!.text);
    expect(exec.calls[1]!.text).not.toMatch(/DROP/i);
    expect(exec.calls[1]!.params?.[0]).toBe("Nevada'; DROP TABLE send_audit; --");
  });

  it('parameterises the state lookup too', async () => {
    const exec = fakeExec();
    await createPostgresAuditStore(exec).findByState('ca');
    expect(exec.calls[0]!.text).toMatch(/\$1/);
    expect(exec.calls[0]!.text).not.toMatch(/'ca'/);
    expect(exec.calls[0]!.params?.[0]).toBe('ca');
  });
});

describe('reads survive what a database actually hands back', () => {
  it('accepts JSONB the driver already parsed', async () => {
    const exec = fakeExec({ 'SELECT record': [{ record: { state: 'CA' } }] });
    const all = await createPostgresAuditStore(exec).all();
    expect(all).toHaveLength(1);
    expect(all[0]!.state).toBe('CA');
  });

  it('accepts JSONB the driver handed back as text', async () => {
    /*
     * Drivers disagree about this and the failure mode of assuming is silent:
     * every record reads back as a string, nothing throws, and the audit trail
     * looks populated while being unusable.
     */
    const exec = fakeExec({ 'SELECT record': [{ record: '{"state":"CA"}' }] });
    const all = await createPostgresAuditStore(exec).all();
    expect(all).toHaveLength(1);
    expect(all[0]!.state).toBe('CA');
  });

  it('skips one unreadable row and keeps the rest', async () => {
    /*
     * PARITY WITH THE FILE STORE, which skips a malformed JSONL line for the
     * same reason: one corrupt entry must not make the other ten thousand
     * unreadable. That would turn a small loss into the total loss this store
     * exists to prevent.
     */
    const exec = fakeExec({
      'SELECT record': [
        { record: { state: 'CA' } },
        { record: 'not json at all' },
        { record: null },
        { record: 42 },
        { record: { state: 'NV' } },
      ],
    });
    const all = await createPostgresAuditStore(exec).all();
    expect(all.map((r) => r.state)).toEqual(['CA', 'NV']);
  });

  it('orders by append order rather than by clock', async () => {
    // Two rows can share a timestamp, and append order is what a reader of an
    // audit trail is reconstructing.
    const exec = fakeExec();
    await createPostgresAuditStore(exec).all();
    expect(exec.calls[0]!.text).toMatch(/ORDER BY id ASC/);
    expect(exec.calls[0]!.text).not.toMatch(/ORDER BY recorded_at/);
  });

  it('matches state case-insensitively, as the file store does', async () => {
    const exec = fakeExec();
    await createPostgresAuditStore(exec).findByState('  ca  ');
    expect(exec.calls[0]!.text).toMatch(/upper\(state\) = upper\(\$1\)/);
    expect(exec.calls[0]!.params?.[0]).toBe('ca');
  });

  it('counts, whether the driver returns a number or a string', async () => {
    const asNumber = fakeExec({ 'count(*)': [{ n: 3 }] });
    expect(await createPostgresAuditStore(asNumber).count()).toBe(3);

    // Postgres count() is bigint, which several drivers return as a string to
    // avoid losing precision. ::int in the SQL asks for a number, and this
    // covers the driver that gives a string anyway.
    const asString = fakeExec({ 'count(*)': [{ n: '7' }] });
    expect(await createPostgresAuditStore(asString).count()).toBe(7);

    const empty = fakeExec({ 'count(*)': [] });
    expect(await createPostgresAuditStore(empty).count()).toBe(0);
  });
});

describe('append-only is enforced, not just documented', () => {
  it('has no UPDATE and no DELETE in its SQL', () => {
    /*
     * READ WITH codeOf, WHICH STRIPS COMMENTS — and this file is the reason
     * why. Its own header says "nobody can quietly add an UPDATE", in capitals,
     * explaining the rule. A guard matching the raw source would fire on the
     * sentence describing the guard, which is the mistake this codebase has
     * made eleven times.
     */
    const code = codeOf(new URL('./audit-store-postgres.ts', import.meta.url));
    expect(code).not.toMatch(/\bUPDATE\b/i);
    expect(code).not.toMatch(/\bDELETE\b/i);
    expect(code).not.toMatch(/\bTRUNCATE\b/i);
    expect(code).not.toMatch(/\bDROP\b/i);
    // It must still actually write.
    expect(code).toMatch(/INSERT INTO/);
  });

  it('exposes no mutating method beyond append', () => {
    const store = createPostgresAuditStore(fakeExec());
    expect(Object.keys(store).sort()).toEqual([
      'all',
      'append',
      'count',
      'durable',
      'findByState',
      'kind',
    ]);
  });
});

describe('the schema can run on every cold start', () => {
  it('is idempotent', () => {
    // No migration tool is being introduced, so the schema has to tolerate
    // being applied repeatedly and concurrently by several warm functions.
    expect(AUDIT_SCHEMA_SQL).toMatch(/CREATE TABLE IF NOT EXISTS/);
    expect(AUDIT_SCHEMA_SQL).toMatch(/CREATE INDEX IF NOT EXISTS/);
  });

  it('indexes what findByState actually compares', () => {
    // An index on `state` would not be used by a query that upper-cases it,
    // which is the kind of thing that looks indexed and is not.
    expect(AUDIT_SCHEMA_SQL).toMatch(/ON \w+ \(upper\(state\)\)/);
  });

  it('stores the document as JSONB so adding a field needs no migration', () => {
    expect(AUDIT_SCHEMA_SQL).toMatch(/record JSONB NOT NULL/);
    expect(AUDIT_SCHEMA_SQL).toMatch(/state TEXT NOT NULL/);
  });

  it('keeps the database clock separately from the application one', () => {
    // `generatedAt` is what the application believed; `recorded_at` is when the
    // row landed. A discrepancy between them is itself worth being able to see.
    expect(AUDIT_SCHEMA_SQL).toMatch(/recorded_at TIMESTAMPTZ NOT NULL DEFAULT now\(\)/);
  });

  it('sends one statement per call, because the HTTP driver takes one', async () => {
    /*
     * Neon's HTTP driver runs "a single SQL query (no session or
     * transactions)" per call — read off the installed driver's own types. A
     * two-statement string fails there, and it would have failed on the first
     * cold start in production rather than here.
     */
    const exec = fakeExec();
    await ensureAuditSchema(exec);
    expect(exec.calls).toHaveLength(AUDIT_SCHEMA_STATEMENTS.length);
    for (const call of exec.calls) {
      expect(call.text).toContain(AUDIT_TABLE);
      expect(call.text.replace(/;$/, '')).not.toContain(';');
    }
  });

  it('keeps every statement individually idempotent, for two racing cold starts', () => {
    for (const statement of AUDIT_SCHEMA_STATEMENTS) {
      expect(statement, statement).toMatch(/IF NOT EXISTS/);
    }
  });
});

describe('the schema runs once per process, not once per letter', () => {
  it('applies on first use and then stays out of the way', async () => {
    const exec = fakeExec();
    const store = createPostgresAuditStore(ensureSchemaOnFirstUse(exec));

    await store.append(rec('CA'));
    const afterFirst = exec.calls.length;
    expect(afterFirst).toBe(AUDIT_SCHEMA_STATEMENTS.length + 1);

    await store.append(rec('NV'));
    // One more call, not three. The hot path of a letter is one INSERT.
    expect(exec.calls.length).toBe(afterFirst + 1);
    expect(exec.calls[exec.calls.length - 1]!.text).toContain('INSERT INTO');
  });

  it('shares one attempt between concurrent first writes', async () => {
    const exec = fakeExec();
    const store = createPostgresAuditStore(ensureSchemaOnFirstUse(exec));
    await Promise.all([store.append(rec('CA')), store.append(rec('NV')), store.count()]);

    const schemaCalls = exec.calls.filter((c) => c.text.includes('IF NOT EXISTS'));
    expect(schemaCalls).toHaveLength(AUDIT_SCHEMA_STATEMENTS.length);
  });

  it('retries after a failed attempt instead of caching the rejection', async () => {
    /*
     * The quiet failure in the obvious implementation. Memoising the promise
     * caches a rejection, so one transient error makes every later write in
     * that process fail with a stale error until a cold start clears it.
     */
    let failNext = true;
    const exec: SqlExecutor & { inserts: number } = {
      inserts: 0,
      async query(text) {
        if (text.includes('IF NOT EXISTS')) {
          if (failNext) {
            failNext = false;
            throw new Error('transient network error');
          }
          return [];
        }
        this.inserts += 1;
        return [];
      },
    };

    const store = createPostgresAuditStore(ensureSchemaOnFirstUse(exec));
    await expect(store.append(rec('CA'))).rejects.toThrow(/transient/);
    // The next attempt must get through rather than replaying the rejection.
    await expect(store.append(rec('CA'))).resolves.toBeUndefined();
    expect(exec.inserts).toBe(1);
  });
});
