# Go-live build notes — 2026-12-07

Against the Nov 25 handoff (`safehomevalue-go-live-claude-code-handoff-2026-11-25.md`)
and its companion testing checklist. HEAD was `5bd7cf4` and had not moved in
twelve days, so every item was still open on arrival.

Suite: **1,807 tests / 105 files**, up from 1,757 / 103. `typecheck` and
`build` clean.

---

## Done

### Item 1 — CI
`.github/workflows/ci.yml`: `npm ci`, `typecheck`, `test`, `build` on push to
master and on every pull request. Node 20, npm cache, concurrency group that
cancels superseded runs.

**It reports a break, it does not prevent one.** Vercel builds from the push
independently of the workflow, so a red run tells you after the fact. Making it
a true gate needs **branch protection on master** requiring the `check` job —
a GitHub settings change, not a file in the repo. That is the one remaining
step on this item and it is yours.

No `SITE_URL` is set in CI deliberately. The variable is `SITE_URL`, **not**
`NEXT_PUBLIC_SITE_URL`; `.env.example` records that the prefix was removed
because it inlines at build time, so changing it on a live project did nothing
until a redeploy, silently. My first draft used the prefixed name and would
have reintroduced exactly that trap.

### Item 2 — Database-backed audit store
Three new modules and the resolver wiring:

| File | Role |
|---|---|
| `audit-store-postgres.ts` | the store, written against a one-method `SqlExecutor` port |
| `audit-store-neon.ts` | the only file that names a driver |
| `audit-store-config.ts` | prefers a database over a file path, degrades safely |

**Provider: Neon serverless driver (`@neondatabase/serverless` 1.2.2).**
Chosen over `pg` because the failure mode on Vercel is connections, not
queries — every cold start of every function would open its own pool and a free
tier runs out of slots long before anything else. Neon speaks HTTP: no pool, no
session. It also covers both options in the brief, since Vercel Postgres is
Neon underneath, so the provider decision stays reversible without code change.

**Cost: $0 at current scale.** Neon's free tier is roughly 0.5 GB storage plus
a monthly compute allowance, compute autosuspending when idle. An audit row is
a few hundred bytes and one is written per generated artefact, so storage is
not the constraint before there is revenue. First paid tier is around
$19/month; nothing here needs it. The autosuspend means the first query after
an idle period pays a few hundred milliseconds — it lands on a letter, not on a
report, which is why the schema call is off the hot path.

**Env vars: `POSTGRES_URL` (preferred) or `DATABASE_URL`.** Vercel injects the
first automatically when you attach a database, so a dashboard-provisioned
database needs nothing typed. Documented at the top of `.env.example`.
**Changing it on Vercel needs a redeploy** — Vercel binds env vars to a
deployment at creation, so a running function reads its own snapshot.

No migration step: the schema is `CREATE TABLE IF NOT EXISTS`, applied once per
process on first use, and two functions racing on a cold start both succeed.

**Two things reading the driver's own types caught**, both of which would have
failed in production rather than locally:

1. Neon's HTTP query runs **one statement per call**, and the schema was two.
   Split into `AUDIT_SCHEMA_STATEMENTS`. This would have failed on the first
   cold start.
2. **`neon()` validates nothing.** Probed against `"x"`, `"://"`,
   `"postgres://"` and `"http://wrong-scheme/db"` — it constructed a client for
   every one. Unchecked, a typo yields a store claiming `durable: true`, which
   makes the report render the letter link, which sends a homeowner to a page
   that fails at submit: the exact failure the link gate was added to prevent.
   `looksLikePostgresUrl` closes it, and says plainly that it **cannot** tell
   whether the credentials are right.

**New: the operator can now see why a letter was withheld.** `recordGeneration`
caught a failed write, returned a reason, and every surface rendered the
generic blocked message — so no database, an unreachable host, a wrong password
and a missing schema produced one identical sentence and logged nothing.
`recordAuditFailure` buckets the driver error into six closed values
(`no-durable-store`, `auth-rejected`, `host-unreachable`, `schema-missing`,
`write-rejected`, `unclassified`). Closed because the rule in `outcome-log.ts`
is sharper here than upstream: an upstream error leaks an address, a Postgres
error leaks a **password**.

**Verified, and the boundary is exact.** Production build with `POSTGRES_URL`
set: the report renders the letter link and the fallback text disappears, so the
gate reopens on configuration alone. Submitting logged

```
{"evt":"audit-store","reason":"auth-rejected","storeKind":"postgres"}
```

with zero occurrences of the password or host in the log or the served HTML.
That line is real — the driver reached a live Neon endpoint over HTTPS and was
refused for credentials — so **transport, executor port and error
classification are proven end to end**.

**Not proven: the SQL against a real schema.** Nothing got past authentication,
and there is no Postgres or Docker on this machine. The first real connection
is the step that proves it.

> **Your step:** provision the database, set `POSTGRES_URL` in Vercel,
> redeploy, then `npm run smoke`. The letter line flips from `WITHHELD` to
> `PRODUCED`. If it does not, the `audit-store` log line names which of the
> four failures it is.

### Item 5 — Fetch budget
`DEFAULTS.totalBudgetMs` 25s → **8s**. San Diego 29s → 8s with a 7.5s
per-attempt. `PLAN_FUNCTION_LIMIT_MS = 10_000` added so the invariant is
assertable in one place.

The old numbers were sized against `maxDuration = 30`, which **Hobby ignores** —
it kills the function at 10s. So a 25s budget was a promise the platform
cancelled, and what a user got at 10s was a Vercel error page instead of this
product's own degradation. Every upstream path here degrades politely and
**none of it runs if the function is killed first**.

**What it costs, recorded rather than glossed:** San Diego's measured 22.4s
tail is now unreachable; those lookups return `service-error` and the report
says the county record was not retrieved. It was already unreachable on Hobby —
the difference is the failure is now ours and explained rather than the
platform's and silent. A test asserts the timeout stays under 22s, so raising
it back without raising the plan limit fails. **Upgrading to Pro is what buys
the tail back**, and these are the first numbers to revisit if you do.

Cutting San Diego to one attempt was a mistake the suite caught: a slow attempt
exhausts the budget and the retry never happens anyway, but a **fast** failure
(a 503) costs 200ms and leaves the budget whole — those are the blips the
second attempt is for. Kept at 2.

### Item 8 (part) — Smoke script
`npm run smoke [origin]`, exit 0/1. Checks what the unit suite structurally
cannot see. Run against live production: **12 passed, 0 failed**, one
informational line reading `WITHHELD`. Runbook section 4 rewritten around it.

The letter check reports rather than judges, because `WITHHELD` is correct
today and a smoke test that fails on correct behaviour gets ignored.

---

## Item 6 — CLOSED, and not by restoring anything

**The engine is already in master, under a different name.** `engine-estimate.ts`
is superseded by `build-valuation-estimate.ts` — 295 lines, headed *"The IRWA
valuation engine, assembled for a homeowner"*, wired into `/report` and
rendering the section **"The same question, by the IRWA method"** on the live
site today.

I restored the branch's two files, typechecked, ran their 10 tests green — and
then compared the two implementations. Master's is better on every axis I can
check:

| | branch `engine-estimate` | master `build-valuation-estimate` |
|---|---|---|
| tier mapping | own `ENGINE_TIER_BY_TYPE` | `IMPACT_TIER_BY_TYPE`, `satisfies Record<EasementType,…>` |
| refusals | 3, re-decided here | 4, **quoting screening-estimate's own text** |
| §4.6.5 note | inline prose | cited constant `YELLOW_BOOK_4_6_5` |
| whole-parcel types | absent | `WHOLE_PARCEL_TYPES` |
| wired | no | yes, and rendering |

Restoring it would have added a **second, divergent tier mapping** (3 refusals
against 4) and a second implementation of one method — precisely the two-sources-
of-truth problem master's version was written to solve. **So I deleted the
restored files rather than committing them.**

### What the investigation found instead: a live bug

Rendering the section for a real parcel showed

```
$21,206 – $21,206        50 – 50 %
```

The Balanced tier is `lowPercent: 50, highPercent: 50` — the IRWA matrix really
does define that level as an even split. The data was right; the presentation
was wrong. And **sewer and water-line both map to Balanced**, so most reports
showed it.

It is more than ugly. This module's whole posture rests on not presenting a
percentage-of-fee figure as defensible, and the mechanism was *always a range,
never a point estimate*. `$21,206 – $21,206` is a point estimate with extra
punctuation — the most precise-looking output the section can emit, about the
one tier where no band exists.

Fixed via `tierHasFixedPercent` + `FIXED_PERCENT_TIER_NOTE`. Not by inventing
bounds: widening 50/50 to 45–55 would fabricate a band the source does not
contain, which is worse. One percentage is shown, the note says the tier
defines it as one, and it relocates the uncertainty truthfully — to the area and
the county's land value, both already qualified in surrounding copy.

Verified in rendered production HTML, both cases:

- water-line (fixed): `$21,206`, `50%`, note present
- utility-overhead (banded): `$38,170 – $42,412`, `90–100%`, no note

> The checklist's *"Value at risk: Not available remains the outcome whenever
> parcel data is missing"* is true and is **not** an engine problem. No parcel
> match means no land value, and no valuation method can invent one. That is
> item 3.

---

## The original item 6 analysis — why the merge instruction was dangerous

**Do not merge that branch.** The handoff says:

> Branch `muse/missing-features` (based on `74eb5a9`) wires the IRWA valuation
> engine … It was never merged.

Three things are wrong with that:

1. **`muse/missing-features` does not exist.** The only remote branch is
   `origin/muse/release-candidate`.
2. **It is already merged.** Its tip `a3548be` is an *ancestor* of master —
   `git merge-base --is-ancestor` confirms it, and `git rev-list --count
   master..origin/muse/release-candidate` returns **0**. The branch has nothing
   master lacks.
3. **Merging it would delete 14,610 lines.** `git diff --stat master
   origin/muse/release-candidate` is **1,294 insertions, 14,610 deletions**
   across 162 files. Among the casualties: `provider-timeout.ts` (the P1 fix
   where every provider aborted at the first attempt),
   `easement-area-provenance.ts` (the strip-model geometry fix),
   `build-valuation-estimate.ts`, and large parts of `source-text.ts`.

The branch is **stale and behind**, not ahead. It is 74 commits older than
master.

**What is actually true:** `engine-estimate.ts` exists at that branch tip and
not at master HEAD. It was added in `3fc30b1` ("Wire IRWA valuation engine +
CAL FIRE wildfire section into report") and is absent from `4f06661` onward —
whose parent is `74eb5a9`, the very commit the handoff names as the branch
base. So the engine was lost in a history rewrite around that commit, not
deliberately removed: the commit that drops it is about parking a Cook County
provider and never mentions the engine. `fire-severity.ts`, the branch's other
feature, **is** in master already.

**The targeted restore I tried, before finding it was superseded:**

```powershell
git checkout origin/muse/release-candidate -- src/lib/valuation/engine-estimate.ts src/lib/valuation/engine-estimate.test.ts
```

then reconcile against master's current valuation modules (`screening-estimate`,
`reconcile-paths`, `valuation-matrix`, `encumbrance-factors` have all moved
since) and re-export from `src/lib/valuation/index.ts`. **I have not done
this** — it is a real integration against four changed modules, and doing it
badly is how the strip-model fix got lost the first time. It is the largest
remaining piece of work.

Worth noting against the Dec 11 date: this engine is the better value estimate,
and your own Nov 18 plan sequenced it **last**, deliberately — *"the most
expensive mistake available right now is building the IRWA engine for a product
nobody has yet shown they'll pay for."* The screening range still renders.

---

## Blocked on you

### Item 3 — LA County retest
Needs **one verified real Pasadena address + APN**. The handoff says "do not
guess one" and that is right: a previous sweep nearly filed a product defect
against 2250 Marengo Ave, which does not exist. The Nov 12 sample (1234 N Lake
Ave) may well be the same problem rather than a retrieval bug.

Live production renders a report for 3375 Marengo Ave (Altadena, LA County) in
3.3 seconds with county sections present — so LA retrieval is **not** globally
broken. That narrows item 3 to "is the Pasadena sample real", which one address
settles.

### Item 4 — Homepage incorporation block
The handoff says "implement it exactly as written" and points at
`safehomevalue-homepage-incorporation-2026-11-24.md`. **That file is not on
disk** — the SafeHomeValue folder contains only the two go-live documents. Four
referenced companions are missing (the incorporation spec, the Response Phase 1
handoff, the Nov 18 bake-off plan, the attorney brief).

`public/learn/` holds six photos, none of which is the culvert or the Arkansas
tree-on-home shot the handoff names. I will not improvise copy and photo
choices for a block specified as exact. Send the file.

---

### Item 7 — Lot diagram

Rendered it and looked at it, which is what the item asked for. The "near-empty
grey box" was literally true, and the cause was **a bug, not styling**: the only
label was an SVG `<text>` with no `fill`, so it inherited SVG's default of BLACK
— rgb(0,0,0) on a rgb(20,21,15) dark theme. Invisible. Confirmed by reading the
computed style in the browser rather than by squinting. The band beside it
showed up only because it used `fill="currentColor"`, which does follow the
theme; the text never did.

Rebuilt as a `LotDiagram` component: theme tokens for every fill and stroke,
responsive instead of a fixed 220px square, a hatched and outlined band, a
leader line to a label naming the easement's area and depth, lot dimensions on
both axes, and the percentage stated beneath.

**The band is NOT wider, and the brief asked for wider.** Its height *is* the
proportion — 890 sq ft of 7,926 is 11.2% of the area and 11.2% of the box — so
fattening it would overstate the encumbrance in a product whose whole posture is
refusing to overstate. Legibility comes from the outline, hatch and label
instead, and below ~6% the caption says outright that the hairline is the
correct scale rather than a drawing fault. A test asserts no floor or clamp is
applied to the height.

Verified by eye in dark, light, and at 375px (335px wide, no horizontal
overflow), plus a 180 sq ft case to exercise the thin-band path. A mutation that
removes one `fill` fails the suite.

---

### Item 8 (rest) — the three untested paths

All three already had module tests: `audience-mode.test.ts` has eleven,
`remedy-plan.test.ts` exercises `acquisitionPending`, `referral-package.test.ts`
covers the package. **What nothing checked was the wiring** — whether the page
reads the parameter, threads it to the thing that acts on it, and renders the
result.

That is the gap worth closing, because the failure it guards against happened
twice in this codebase in one session: `/advocacy` was built, tested, deployed
and linked from nowhere; `positionAssertingLetters` was declared, configured and
read by nothing. Both times every module test passed and the feature did not
exist for a user.

`untested-paths.test.ts` — 14 source assertions. Mutation-tested: changing the
`acquisitionPending` pass-through to a literal `false` fails the suite. Also,
`tsc` caught an incomplete `RemedyPlanInputs` fixture that vitest accepted,
which is the usual division of labour between the two.

`scripts/smoke.mjs` now loads all three paths against a real deployment, which
is the stronger half — source assertions prove the wiring exists but cannot
prove an async server component reaching four county services renders without
throwing. **17 passed, 0 failed** against production, including that the buyer
report genuinely differs from the owner report and that ticking "a utility has
contacted me" changes the plan.

The handoff kept the live walkthrough as a human step; it is now `npm run
smoke`.

---

## Nothing left that is not blocked

Every item in the handoff that this session could act on is done. What remains
is items 3 and 4 above, both waiting on you, plus:

## Also outstanding, from the checklist

- **Branch protection on master** (item 10's real fix) — GitHub settings.
- **Address in the URL** — still a product decision, untouched as instructed.
