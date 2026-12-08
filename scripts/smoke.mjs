#!/usr/bin/env node
/**
 * Post-deploy smoke test, in one command.
 *
 * WHY. The runbook's checks were a list of curl lines to paste by hand, so
 * they were run when someone remembered. The lesson of 2026-11-21 is the one
 * this script exists for: the letter tool was built, tested, deployed and
 * reachable by nobody, and a green suite never reported it. Everything checked
 * here is a thing the unit tests cannot see, because it is about what the
 * deployed host actually serves.
 *
 *   node scripts/smoke.mjs                        # safehomevalue.com
 *   node scripts/smoke.mjs http://localhost:3000  # a local production build
 *
 * Exit code is 0 when every check passed and 1 otherwise, so CI or a deploy
 * hook can gate on it.
 *
 * IT MAKES NO ASSERTION IT CANNOT JUSTIFY. The letter check reports which of
 * three states the artefact path is in — produced, withheld, or unreachable —
 * rather than calling a withheld letter a failure, because withheld is the
 * CORRECT answer until a durable audit store is configured. A smoke test that
 * fails on correct behaviour gets ignored, and an ignored smoke test is worse
 * than none.
 *
 * NO ADDRESSES IN THE OUTPUT BEYOND THE ONE IT SENDS. The sample address is a
 * real county situs address used as test input throughout this repo; it is
 * printed because the operator needs to know what was queried. Nothing read
 * back from the page is echoed.
 */

const DEFAULT_ORIGIN = 'https://safehomevalue.com';
const origin = (process.argv[2] ?? DEFAULT_ORIGIN).replace(/\/$/, '');

/**
 * A verified real parcel, used as report input.
 *
 * Marengo Ave in Altadena, in the 3300s. Chosen because an earlier sweep
 * nearly filed a product defect against an address that does not exist — 2250
 * Marengo, invented — and the sweep now samples county situs addresses as
 * ground truth. A smoke test built on a made-up address reports a product
 * failure every time it runs.
 */
const SAMPLE = {
  street: '3375 Marengo Ave',
  city: 'Altadena',
  state: 'CA',
  zip: '91001',
  easementType: 'water-line',
};

const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  const mark = ok === true ? 'PASS' : ok === null ? 'INFO' : 'FAIL';
  console.log(`${mark.padEnd(4)}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function get(path) {
  const url = `${origin}${path}`;
  const startedAt = Date.now();
  try {
    const response = await fetch(url, {
      redirect: 'manual',
      headers: { 'user-agent': 'safehomevalue-smoke/1' },
    });
    const body = await response.text();
    return { status: response.status, body, ms: Date.now() - startedAt, headers: response.headers };
  } catch (err) {
    return {
      status: 0,
      body: '',
      ms: Date.now() - startedAt,
      headers: new Headers(),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function reportUrl() {
  const params = new URLSearchParams({ submitted: '1', ...SAMPLE });
  return `/report?${params.toString()}`;
}

async function main() {
  console.log(`Smoke test against ${origin}\n`);

  // 1. The homepage answers at all.
  const home = await get('/');
  record('homepage 200', home.status === 200, `status ${home.status}, ${home.ms}ms`);

  // 2. The operator page is shut. A 200 here publishes server paths, every open
  //    compliance gap and every accepted-risk rationale at a guessable URL.
  const readiness = await get('/readiness');
  record(
    'readiness is 404',
    readiness.status === 404,
    readiness.status === 200
      ? 'OPEN — ENABLE_OPERATOR_PAGES is set on a public host, unset it now'
      : `status ${readiness.status}`,
  );

  // 3. The report renders end to end for a real parcel.
  const report = await get(reportUrl());
  record('report 200', report.status === 200, `${report.ms}ms`);

  if (report.status === 200) {
    // Sections, by their rendered headings rather than by markup, so a styling
    // change does not read as a missing section.
    const sections = [
      'The short version',
      'Your parcel, according to the county',
      'What you can and cannot do here',
      'Who is responsible for what',
      'What you can do yourself, today, for nothing',
    ];
    const missing = sections.filter((s) => !report.body.includes(s));
    record('report sections present', missing.length === 0, missing.join(' | ') || `${sections.length} checked`);

    // The disclaimer every artefact-adjacent page must carry.
    record(
      'not-legal-counsel advisory present',
      /NOT LEGAL COUNSEL/i.test(report.body),
      undefined,
    );

    // Address-bearing pages must not be indexable.
    record(
      'report is noindex',
      /noindex/i.test(report.headers.get('x-robots-tag') ?? '') || /noindex/i.test(report.body),
      report.headers.get('x-robots-tag') ?? 'from page metadata',
    );

    /*
     * NO SERVER PATHS IN SERVED HTML. The readiness page is built to publish
     * them deliberately; nothing else may leak one. A Windows drive letter or
     * a /var/task path in the HTML means an operator-facing string reached a
     * homeowner-facing page, which is how the audit warning was found on
     * /advocacy.
     */
    const pathLeaks = [/[A-Z]:\\\\?Users/i, /\/var\/task/, /\/home\/runner/, /node_modules/];
    const leaked = pathLeaks.filter((p) => p.test(report.body));
    record('no server paths in HTML', leaked.length === 0, leaked.length ? String(leaked) : undefined);

    // A credential must never appear in served HTML.
    record(
      'no connection string in HTML',
      !/postgres(ql)?:\/\//i.test(report.body),
      undefined,
    );
  }

  /*
   * 3b. THE THREE PATHS THE NOV 12 REVIEW LEFT UNTESTED.
   *
   * Source assertions in untested-paths.test.ts prove the wiring exists. What
   * they cannot prove is that the page renders without throwing, which for an
   * async server component reaching four county services is the failure that
   * actually happens. Each of these loads the real path and checks the thing
   * that only appears on it.
   */
  const buyer = await get(`${reportUrl()}&audience=buyer`);
  record('buyer-audience report 200', buyer.status === 200, `${buyer.ms}ms`);
  if (buyer.status === 200) {
    record(
      'buyer report differs from the owner report',
      buyer.body.includes('What to do before you commit') && buyer.body !== report.body,
      'buyer-only heading present',
    );
  }

  const contacted = await get(`${reportUrl()}&acquisitionPending=1`);
  record('utility-contacted report 200', contacted.status === 200, `${contacted.ms}ms`);
  if (contacted.status === 200 && report.status === 200) {
    // The urgency note exists only on this path, so the two bodies must differ.
    record(
      'ticking "a utility has contacted me" changes the plan',
      contacted.body !== report.body,
      undefined,
    );
  }

  if (report.status === 200) {
    record(
      'referral package rendered for a professional',
      report.body.includes('Read the full referral package'),
      undefined,
    );
  }

  // 4. Robots and sitemap advertise the real host, not localhost.
  const robots = await get('/robots.txt');
  record(
    'robots advertises this host',
    robots.status === 200 && !/localhost/.test(robots.body),
    /localhost/.test(robots.body) ? 'advertises localhost — SITE_URL is wrong' : `status ${robots.status}`,
  );
  record(
    'robots disallows address-bearing routes',
    ['/report', '/advocacy', '/inquiry'].every((r) => robots.body.includes(r)),
    undefined,
  );

  /*
   * 5. THE LETTER PATH, REPORTED RATHER THAN JUDGED.
   *
   * Three legitimate states, and the operator needs to know which:
   *   produced     a letter came back — the audit store is working
   *   withheld     the page loaded and refused — correct until a durable store
   *                is configured, and what production has done since launch
   *   unreachable  non-200, which is a real failure
   *
   * The report's link to this page is gated on the same condition, so
   * "withheld" also means the homeowner is not being shown a link to it.
   */
  const letterParams = new URLSearchParams({
    submitted: '1',
    ...SAMPLE,
    easementType: 'appurtenant',
    recipientName: 'Example Water Company',
    senderName: 'Smoke Test',
    maintenanceDescription: 'smoke test, not a real request',
    hasPerpetualLanguage: 'on',
  });
  const letter = await get(`/advocacy?${letterParams.toString()}`);

  if (letter.status !== 200) {
    record('letter path reachable', false, `status ${letter.status}`);
  } else {
    const produced = letter.body.includes('<pre>');
    const withheld = letter.body.includes('This letter was not generated');
    record('letter path reachable', true, `status 200, ${letter.ms}ms`);
    record(
      'letter state',
      produced ? true : null,
      produced
        ? 'PRODUCED — the audit store is working'
        : withheld
          ? 'WITHHELD — no durable audit store yet. Set POSTGRES_URL and redeploy. ' +
            'The report hides the letter link in this state, which is correct.'
          : 'UNKNOWN — neither a letter nor the withheld message; look at the page',
    );
    // Whatever state it is in, it must not leak a credential or a path.
    record(
      'no credential on the letter page',
      !/postgres(ql)?:\/\//i.test(letter.body),
      undefined,
    );
  }

  const failed = results.filter((r) => r.ok === false);
  const info = results.filter((r) => r.ok === null);
  console.log(
    `\n${results.length - failed.length - info.length} passed, ${info.length} informational, ${failed.length} failed`,
  );
  if (failed.length > 0) {
    console.log(`\nFailed: ${failed.map((f) => f.name).join(', ')}`);
    process.exitCode = 1;
  }
}

await main();
