import { describe, expect, it } from 'vitest';
import { codeOf, readSource } from '@/lib/test-support/source-text';
import { audienceCopy, BUYER_DECISION_WARNING } from '@/lib/audience/audience-mode';
import { buildRemedyPlan } from '@/lib/advocacy/remedy-plan';

/**
 * The three paths the Nov 12 review listed as untested, closed at the level
 * that was actually missing.
 *
 * WHAT WAS AND WAS NOT COVERED. All three have module tests already:
 * audience-mode.test.ts has eleven, remedy-plan.test.ts exercises
 * acquisitionPending, referral-package.test.ts covers the package itself.
 * What nothing checked was the WIRING — whether the page reads the parameter,
 * threads it to the thing that acts on it, and renders the result.
 *
 * THAT IS THE GAP THAT MATTERS HERE, because the failure it guards against has
 * now happened twice in this codebase within one session. `/advocacy` was
 * built, tested, deployed and linked from nowhere. `positionAssertingLetters`
 * was declared, configured and read by nothing. In both cases every module
 * test passed and the feature did not exist for a user. A parameter that is
 * parsed and then dropped fails exactly the same way, and silently.
 *
 * SOURCE-TEXT, FOR THE REASON page-ordering.test.ts ALREADY GIVES: these are
 * async server components that reach live county services, so rendering them
 * in CI is not available. It is the weaker technique and it is the one that
 * runs. scripts/smoke.mjs exercises the same three paths against a real
 * server, which is the stronger half and needs a deployment to run against.
 */

const PAGE_SOURCE = readSource(new URL('./page.tsx', import.meta.url));
const PAGE_CODE = codeOf(new URL('./page.tsx', import.meta.url));

/** Everything from the component's opening to its return. */
const BODY = PAGE_CODE.slice(0, PAGE_CODE.indexOf('return ('));
/** Everything rendered. */
const JSX = PAGE_CODE.slice(PAGE_CODE.indexOf('return ('));

describe('the buyer path reaches the page, not just the module', () => {
  it('reads the audience parameter and derives its copy', () => {
    expect(BODY).toMatch(/resolveAudience\(param\(searchParams\.audience\)\)/);
    expect(BODY).toMatch(/audienceCopy\(audience\)/);
  });

  it('actually branches on it where the reader can see', () => {
    /*
     * A parameter that is parsed, assigned and never branched on produces a
     * report identical to the owner's — which is worse than refusing the
     * parameter, because the URL says "buyer" and the page says otherwise.
     */
    const branches = JSX.match(/audience === 'buyer'|audience === 'owner'/g) ?? [];
    expect(branches.length, 'the audience is parsed but barely used').toBeGreaterThanOrEqual(3);
  });

  it('shows the buyer the warning written for them', () => {
    // Declared, imported, and reachable only behind the buyer branch.
    expect(PAGE_CODE).toMatch(/BUYER_DECISION_WARNING/);
    const warningAt = JSX.indexOf('BUYER_DECISION_WARNING');
    expect(warningAt, 'the buyer warning is imported but never rendered').toBeGreaterThan(-1);
    const guard = JSX.slice(Math.max(0, warningAt - 400), warningAt);
    expect(guard, 'the buyer warning is shown to owners too').toMatch(/audience === 'buyer'/);
  });

  it('uses the audience copy rather than re-deciding the wording inline', () => {
    // One source of truth: the module decides what a buyer is told, the page
    // renders it. Re-deciding here is how the two drift.
    expect((JSX.match(/copy\.\w+/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });

  it('gives the two audiences genuinely different copy', () => {
    // Behavioural backstop for the wiring above: if these were identical the
    // branching would be decoration.
    const owner = audienceCopy('owner');
    const buyer = audienceCopy('buyer');
    const differing = (Object.keys(owner) as Array<keyof typeof owner>).filter(
      (k) => owner[k] !== buyer[k],
    );
    expect(differing.length, 'owner and buyer copy barely differ').toBeGreaterThanOrEqual(3);
    expect(BUYER_DECISION_WARNING.length).toBeGreaterThan(80);
  });
});

describe('the "a utility or agency has contacted me" path', () => {
  it('is offered in the form and read from the query', () => {
    expect(BODY).toMatch(/searchParams\.acquisitionPending === '1'/);
    expect(JSX).toMatch(/name="acquisitionPending"/);
    // The checkbox must round-trip, or ticking it and reloading loses it.
    expect(JSX).toMatch(/defaultChecked=\{acquisitionPending\}/);
  });

  it('reaches the remedy plan, which is the thing that acts on it', () => {
    /*
     * The parameter's whole purpose. Parsed and not passed, the checkbox is a
     * control that does nothing — and it is the control a homeowner ticks at
     * the moment they are under the most time pressure.
     */
    const planCall = BODY.slice(BODY.indexOf('buildRemedyPlan({'));
    expect(planCall.slice(0, 900)).toMatch(/acquisitionPending,/);
  });

  it('renders the urgency it produces', () => {
    expect(JSX).toMatch(/remedy\.urgencyNote/);
  });

  it('changes the plan rather than only the wording', () => {
    // Behavioural: the module must do something with it beyond a note, or the
    // wiring above is carrying a flag to no effect.
    const base = {
      easementType: 'utility-overhead' as const,
      areaEstablished: true,
      hasScreeningRange: true,
      acquisitionPending: false,
      instrumentInHand: false,
      easementConfirmed: false,
    };
    const calm = buildRemedyPlan(base);
    const urgent = buildRemedyPlan({ ...base, acquisitionPending: true });

    expect(calm.urgencyNote).toBeNull();
    expect(urgent.urgencyNote).not.toBeNull();
    expect(JSON.stringify(urgent)).not.toBe(JSON.stringify(calm));
  });
});

describe('the referral package reaches the page it is built for', () => {
  it('is built and rendered, not built and dropped', () => {
    /*
     * The package is the most expensive thing this report assembles — parcel
     * record, geometry, every source queried and its date. Building it and
     * not rendering it would cost the lookups and deliver nothing, and
     * nothing else on the page would look wrong.
     */
    expect(BODY).toMatch(/buildReferralPackage\(/);
    expect(JSX).toMatch(/referralText/);
    expect(JSX).toMatch(/<summary>Read the full referral package<\/summary>/);
  });

  it('is collapsed behind a summary rather than dumped into the report', () => {
    // It is written for an appraiser or attorney, not for the homeowner, so it
    // sits inside <details>. Expanded by default it would bury the page.
    const at = JSX.indexOf('Read the full referral package');
    const before = JSX.slice(Math.max(0, at - 200), at);
    expect(before).toMatch(/<details>/);
    expect(before).not.toMatch(/<details open/);
  });

  it('comes after the limits, like every other figure on this page', () => {
    // page-ordering.test.ts owns this rule in general; this pins the referral
    // block specifically, because it carries the most numbers.
    const limits = PAGE_SOURCE.indexOf('What this report does not tell you');
    const referral = PAGE_SOURCE.indexOf('Read the full referral package');
    expect(limits).toBeGreaterThan(-1);
    expect(referral).toBeGreaterThan(-1);
    expect(limits).toBeLessThan(referral);
  });

  it('says who it is written for', () => {
    // A homeowner opening it should know immediately that it is not for them.
    expect(JSX).toMatch(/written for an appraiser or attorney/);
  });
});

describe('all three are exercised live as well as in source', () => {
  it('is covered by the smoke script, which is the stronger half', () => {
    /*
     * Source assertions prove the wiring exists. They cannot prove the page
     * renders without throwing, which for an async server component reaching
     * four county services is the failure that actually happens. The smoke
     * script loads each path against a real deployment.
     */
    const smoke = readSource(new URL('../../../scripts/smoke.mjs', import.meta.url));
    expect(smoke).toMatch(/audience=buyer/);
    expect(smoke).toMatch(/acquisitionPending=1/);
    expect(smoke).toMatch(/Read the full referral package/);
  });
});
