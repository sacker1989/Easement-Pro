import { describe, expect, it } from 'vitest';
import {
  DEFAULTS,
  HOST_OVERRIDES,
  PLAN_FUNCTION_LIMIT_MS,
  resolveHostConfig,
} from './resilient-fetch';

const BASE = {
  maxAttempts: 3,
  timeoutMs: 10_000,
  totalBudgetMs: 8_000,
  baseDelayMs: 300,
  maxDelayMs: 4_000,
  cacheTtlMs: 60_000,
  maxConcurrentPerHost: 4,
};

describe('every budget fits inside the function the platform actually gives us', () => {
  /*
   * THE INVARIANT THAT REPLACED THE OLD ONE — 2026-12-07.
   *
   * This used to assert budgets stayed under 30_000, because /report declares
   * `maxDuration = 30`. Vercel's Hobby plan ignores that and kills the
   * function at 10s, so the old assertion was checking a ceiling the product
   * never had. Anything above the real limit does not degrade — it dies
   * outside the app's control, and the reader loses the whole report instead
   * of one section.
   */
  it('keeps the default budget under the plan limit', () => {
    expect(DEFAULTS.totalBudgetMs).toBeLessThan(PLAN_FUNCTION_LIMIT_MS);
  });

  it('keeps every host override under it too, budget and per-attempt alike', () => {
    for (const [host, override] of Object.entries(HOST_OVERRIDES)) {
      if (override.totalBudgetMs !== undefined) {
        expect(override.totalBudgetMs, host).toBeLessThanOrEqual(DEFAULTS.totalBudgetMs);
      }
      const effective = resolveHostConfig(host, BASE, {});
      expect(effective.totalBudgetMs, host).toBeLessThan(PLAN_FUNCTION_LIMIT_MS);
      expect(effective.timeoutMs, host).toBeLessThan(PLAN_FUNCTION_LIMIT_MS);
    }
  });

  it('leaves headroom for the render, not just the fetch', () => {
    // The upstreams run concurrently, so the worst case is the largest budget
    // plus rendering, not the sum. The gap is what pays for the render and the
    // cold start that often precedes it.
    expect(PLAN_FUNCTION_LIMIT_MS - DEFAULTS.totalBudgetMs).toBeGreaterThanOrEqual(1_500);
  });
});

describe('San Diego: what the measurement bought, and what the plan took back', () => {
  const SD = 'gis-public.sandiegocounty.gov';

  it('still gets as much patience as the budget allows', () => {
    /*
     * THE MEASUREMENT STANDS. Three consecutive timings of the same parcel
     * query on 2026-10-11: 0.6s, 22.4s, 1.3s. The 22-second one is the
     * service's spread, not an outage, and under a 10s timeout every request
     * landing on it returned service-error — so San Diego reports showed no
     * parcel section and no valuation while the other three counties were
     * fine.
     *
     * What changed is the room available to act on it, not the finding.
     */
    const sd = HOST_OVERRIDES[SD];
    expect(sd).toBeDefined();
    // Nearly the whole budget, with just enough left that the budget check
    // reports exhaustion rather than the attempt being cut off mid-flight.
    expect(sd!.timeoutMs!).toBeGreaterThanOrEqual(DEFAULTS.totalBudgetMs - 1_000);
    expect(sd!.timeoutMs!).toBeLessThan(DEFAULTS.totalBudgetMs);
  });

  it('keeps the second attempt, which only a FAST failure can use', () => {
    /*
     * A MISTAKE THIS SUITE CAUGHT. Shrinking the budget, I also cut this to
     * one attempt, reasoning that a retry cannot fit after a 7.5s wait. True,
     * and irrelevant to the case a retry is for: a slow attempt exhausts the
     * budget and the retry never happens anyway, while a fast failure — a 503
     * from a service having a moment — costs 200ms and leaves the budget
     * nearly whole. provider-timeout.test.ts failed immediately, because that
     * is exactly the sequence it exercises.
     *
     * The budget is the constraint, not the count. Two costs nothing in the
     * slow case and saves the lookup in the fast one.
     */
    expect(HOST_OVERRIDES[SD]!.maxAttempts).toBe(2);
  });

  it('records that the 22-second tail is NOT covered any more', () => {
    /*
     * DELIBERATE CAPABILITY LOSS, asserted so it cannot be quietly "fixed".
     *
     * Raising this timeout back to 28s without also raising the plan limit
     * does not recover the slow tail — it converts an honest in-app
     * degradation back into a platform kill, which is what the product was
     * doing before 2026-12-07. Upgrading to Pro is the change that makes a
     * larger number meaningful; this test fails if someone edits one without
     * the other.
     */
    const sd = HOST_OVERRIDES[SD]!;
    expect(sd.timeoutMs!).toBeLessThan(22_000);
    expect(PLAN_FUNCTION_LIMIT_MS).toBeLessThan(22_000);
  });

  it('applies to San Diego and to no other host', () => {
    const sd = resolveHostConfig(SD, BASE, {});
    expect(sd.timeoutMs).toBe(7_500);
    expect(sd.maxAttempts).toBe(2);

    const la = resolveHostConfig('public.gis.lacounty.gov', BASE, {});
    expect(la.timeoutMs).toBe(10_000);
    expect(la.maxAttempts).toBe(3);

    // An unlisted host is untouched in every field.
    expect(resolveHostConfig('example.invalid', BASE, {})).toEqual(BASE);
  });

  it('lets an explicit caller option outrank the host table', () => {
    /*
     * A test that passes timeoutMs means it. Silently overriding it from a
     * table keyed on a hostname the test never mentioned would make every San
     * Diego test in this repo lie about what it was exercising.
     */
    const sd = resolveHostConfig(SD, BASE, { timeoutMs: 5_000, maxAttempts: 1 });
    expect(sd.timeoutMs).toBe(5_000);
    expect(sd.maxAttempts).toBe(1);
    // Fields the caller did not set still come from the host override.
    expect(sd.totalBudgetMs).toBe(8_000);
  });
});

describe('Overpass stays the opposite case', () => {
  it('gets less patience, because the scan is an addition', () => {
    /*
     * San Diego gets patience because its answers are slow but correct and the
     * parcel figures are load-bearing. Overpass gets the opposite: the
     * restrictions, duties, hazard panels and county figures are all decided
     * before it runs, so a reader who loses the scan loses a section telling
     * them to check their deed anyway. Nobody waits for that.
     */
    const overpass = HOST_OVERRIDES['overpass-api.de']!;
    expect(overpass.timeoutMs!).toBeLessThan(HOST_OVERRIDES['gis-public.sandiegocounty.gov']!.timeoutMs!);
    expect(overpass.maxAttempts).toBe(1);
  });
});
