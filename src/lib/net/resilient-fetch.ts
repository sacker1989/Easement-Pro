/**
 * A `fetch`-compatible wrapper carrying the retry, backoff, caching and load
 * control that county GIS services actually require.
 *
 * WHY THIS SHAPE. All three assessor providers already accept an injectable
 * `fetchImpl?: typeof fetch`. Matching the `fetch` signature means this drops
 * into LA, Orange and San Diego without touching a line of their parsing
 * logic, which is tested and correct. A bespoke client would have meant
 * rewriting three working modules to gain the same behavior.
 *
 * WHY IT IS NEEDED, CONCRETELY. `county-database.ts` records the finding
 * against Orange County verbatim: "The whole ocgis.com server returned HTTP
 * 503 under modest query load, so production use needs caching, backoff and a
 * degraded path." That is a measurement from this project, not a general
 * precaution — a single page render can fan out into several queries, and the
 * naive path takes the county down for the user.
 *
 * WHAT IT DELIBERATELY DOES NOT DO. It does not interpret Esri payloads. Esri
 * returns HTTP 200 with an `{error:{code,message}}` body on failure, and all
 * three providers already detect that. Retrying it here would be wrong anyway:
 * an Esri error body usually means a malformed query, which will fail
 * identically forever.
 *
 * SERVER ONLY. County services do not send CORS headers, so a browser request
 * fails regardless. The guard throws rather than letting a client component
 * fail confusingly at runtime — Next.js server components already run
 * Node-side, which is where every caller lives.
 */

export class ResilientFetchError extends Error {
  constructor(
    message: string,
    readonly attempts: number,
    readonly lastStatus: number | null,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'ResilientFetchError';
  }
}

/**
 * Statuses worth a second attempt.
 *
 * 4xx is absent on purpose apart from 429: a malformed query, a bad layer id
 * or an unauthorised service will fail the same way every time, and retrying
 * turns one useless request into several.
 */
export const RETRYABLE_STATUSES: readonly number[] = [429, 500, 502, 503, 504];

export interface ResilientFetchOptions {
  /** Attempts in total, not retries after the first. */
  readonly maxAttempts?: number;
  /** Per-attempt timeout. */
  readonly timeoutMs?: number;
  /**
   * Ceiling across ALL attempts including backoff. A per-attempt timeout alone
   * lets three 10s attempts plus backoff block a page render for half a
   * minute; a request nobody is waiting for any more should stop.
   */
  readonly totalBudgetMs?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  /** Successful GET responses are reused for this long. 0 disables. */
  readonly cacheTtlMs?: number;
  /** Simultaneous in-flight requests per host. */
  readonly maxConcurrentPerHost?: number;
  readonly fetchImpl?: typeof fetch;
  /** Injectable for tests; defaults to real elapsed time. */
  readonly now?: () => number;
  /** Injectable for tests; defaults to a real timer. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Injectable for tests. Defaults to Math.random, used for jitter. */
  readonly random?: () => number;
}

interface CacheEntry {
  readonly expiresAt: number;
  readonly body: string;
  readonly status: number;
  readonly headers: [string, string][];
}

/*
 * THE BUDGET IS SIZED TO THE PLATFORM, NOT TO THE SERVICES — 2026-12-07.
 *
 * /report declares `maxDuration = 30` and the numbers here used to be chosen
 * against that. Vercel's Hobby plan does not honour it: the function is killed
 * at 10 seconds regardless. So a 25-second budget was never a budget on the
 * plan this actually deploys on — it was a promise the platform cancelled, and
 * what the user got at 10s was a Vercel error page rather than this product's
 * own graceful degradation.
 *
 * THAT DISTINCTION IS THE WHOLE ARGUMENT. Every upstream path here degrades
 * politely: a county lookup that fails falls back to national benchmarks and
 * says so, FEMA dropping out loses the flood panel and nothing else. All of
 * that is worth having and NONE of it runs if the function is killed first.
 * An 8-second ceiling means the app always gets to finish the page and tell
 * the reader what is missing; a 25-second one means the slowest requests die
 * outside the app's control with no report at all.
 *
 * WHY 8 AND NOT 10. The upstreams run concurrently, so the worst case is the
 * largest budget plus render, not the sum. Two seconds of headroom under the
 * 10s kill covers the render and the cold start that often precedes it.
 *
 * WHAT THIS COSTS, STATED PLAINLY: San Diego's 22-second tail is now
 * unreachable. See HOST_OVERRIDES. It was unreachable on Hobby before this
 * change too — the difference is that the failure is now ours and explained
 * rather than the platform's and silent. Upgrading to Pro is what buys it
 * back, and these numbers are the first thing to revisit if that happens.
 */
/**
 * The hard ceiling the hosting plan imposes, regardless of `maxDuration`.
 *
 * Named so the invariant that every budget fits under it is assertable in one
 * place, and so an upgrade to Pro is a single edit here rather than a hunt
 * through a comment. /report declares `maxDuration = 30`; on Hobby that is
 * ignored and this is the number that applies.
 */
export const PLAN_FUNCTION_LIMIT_MS = 10_000;

export const DEFAULTS = {
  maxAttempts: 3,
  timeoutMs: 10_000,
  totalBudgetMs: 8_000,
  baseDelayMs: 300,
  maxDelayMs: 4_000,
  cacheTtlMs: 60_000,
  maxConcurrentPerHost: 4,
};

/**
 * Hosts that need different numbers, and the measurement behind each.
 *
 * RETRYING A SLOW SERVICE IS WORSE THAN WAITING FOR IT, and that is the whole
 * reason this table exists. The defaults assume a failure is transient: abort
 * at 10s, back off, try again. That is right for a service that is DOWN and
 * exactly wrong for one that is merely slow — you abandon a response that was
 * about to arrive, pay the 10s anyway, and then do it twice more until the
 * 25s budget is gone. The result is a guaranteed failure from a service that
 * would have answered.
 *
 * San Diego was doing precisely this in production. Three consecutive timings
 * of the same parcel query on 2026-10-11: 0.6s, 22.4s, 1.3s. The 22-second
 * one is not an outage, it is the service's spread — and every request that
 * landed on it returned `service-error`, so San Diego reports showed no parcel
 * section and no valuation at all while LA, Orange and Cook were fine.
 *
 * So the fix is fewer attempts with more patience, not more attempts. One
 * retry covers a genuine blip; a 28s ceiling covers the observed tail with
 * room to spare.
 */
export const HOST_OVERRIDES: Readonly<
  Record<string, Partial<Pick<typeof DEFAULTS, 'maxAttempts' | 'timeoutMs' | 'totalBudgetMs'>>>
> = {
  /*
   * SAN DIEGO, CUT BACK TO FIT THE PLATFORM — 2026-12-07. This is a reduction
   * in capability rather than an improvement, and is recorded as one.
   *
   * The measurement that produced the old numbers still stands: three
   * consecutive timings of the same parcel query on 2026-10-11 were 0.6s,
   * 22.4s and 1.3s, and under a 10s timeout every request landing on the
   * 22-second one returned service-error. A 28s timeout fixed that, against
   * the 30s ceiling /report declares.
   *
   * VERCEL HOBBY DOES NOT GRANT THAT CEILING. It kills the function at 10s,
   * so the 28s patience was never actually available where this runs — the
   * request died at 10s as a platform timeout, which is strictly worse than
   * this product's own degradation because the reader loses the entire report
   * instead of one section.
   *
   * So 7.5s inside an 8s budget: as much patience as the plan permits. San
   * Diego's slow tail will now return service-error and the report will say
   * the county record was not retrieved — honestly, and with the rest of the
   * page intact. UPGRADING TO PRO IS WHAT BUYS THE TAIL BACK: restore 28_000
   * and 29_000 here and raise DEFAULTS.totalBudgetMs if that happens.
   *
   * STILL TWO ATTEMPTS, and dropping it to one was a mistake this file's own
   * suite caught. The argument for one was that a retry cannot fit after a
   * 7.5s wait — true, and irrelevant to the case a retry is FOR. A slow
   * attempt exhausts the budget and the retry never happens, which is what the
   * budget check already guarantees; a FAST failure, a 503 from a service
   * having a moment, costs 200ms and leaves the budget nearly whole. Those are
   * the blips the second attempt exists to cover, and cutting it would have
   * made every transient 503 a permanent lookup failure.
   *
   * The budget is the constraint, not the attempt count. `Math.min(timeoutMs,
   * remaining)` means a second attempt is automatically impossible when the
   * first was slow and automatically available when it was not, so 2 costs
   * nothing in the slow case and saves the lookup in the fast one.
   *
   * The San Diego finding — that retrying a SLOW service is worse than waiting
   * for it — is unchanged, and is enforced by the budget rather than by the
   * count.
   */
  'gis-public.sandiegocounty.gov': {
    timeoutMs: 7_500,
    maxAttempts: 2,
    totalBudgetMs: 8_000,
  },
  /*
   * THE OPPOSITE OF SAN DIEGO, AND FOR THE OPPOSITE REASON.
   *
   * San Diego gets more patience because its answers are slow but correct,
   * and the parcel figures are load-bearing: throwing away a slow success
   * meant losing the county's own land value.
   *
   * Overpass gets less, because the infrastructure scan is an ADDITION. The
   * restrictions, the maintenance duties, the hazard panels and the county's
   * figures are all already decided by the time it runs, and a reader who
   * loses the scan loses a section that tells them to go and check their deed
   * anyway. Measured on the first wired build: the public endpoint was down,
   * and the default budget held the whole report for 25 seconds before saying
   * so. Nobody waits 25 seconds.
   *
   * ONE ATTEMPT. The San Diego work established that retrying a slow service
   * is worse than waiting for it, and here there is nothing worth waiting
   * for — the endpoint fails fast with a dispatcher error or not at all.
   */
  'overpass-api.de': {
    timeoutMs: 3_000,
    maxAttempts: 1,
    totalBudgetMs: 3_500,
  },
};

/*
 * HONEST LIMIT ON THE NUMBER ABOVE: healthy Overpass latency has not been
 * measured, because the endpoint and both mirrors were failing throughout the
 * work that added it. 3 seconds is chosen from the page's side of the trade
 * rather than the service's — it is what a reader will tolerate for a section
 * they did not ask for — and it may be cutting off slow successes once the
 * service recovers.
 *
 * The outcome log answers this without guesswork. A persistent `failed` rate
 * on osm-infrastructure after Overpass recovers means the budget is too tight;
 * a healthy `ok` rate means it is not. That is a measurement to take, not a
 * number to argue about, and it is the same instrument that settled San Diego.
 */

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'unknown-host';
  }
}

/**
 * Parses Retry-After, which the spec allows as either seconds or an HTTP date.
 * An agency under load is the case this exists for, and honouring its stated
 * wait is both better behaved and more likely to succeed than guessing.
 */
export function parseRetryAfter(header: string | null, nowMs: number): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const asDate = Date.parse(trimmed);
  if (Number.isNaN(asDate)) return null;
  return Math.max(0, asDate - nowMs);
}

/**
 * Full jitter: a random point in [0, exponential], rather than the
 * exponential itself. Several parcels resolving at once would otherwise retry
 * in lockstep and reproduce the burst that caused the 503.
 */
export function backoffDelay(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number,
): number {
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
  return Math.floor(random() * exponential);
}

/**
 * Per-host gate. Module-scoped so every provider shares one budget per host.
 *
 * WITHIN ONE PROCESS, WHICH IS THE LIMIT OF WHAT THIS CAN PROMISE. On a single
 * server that is a real global cap. On a serverless host each instance has its
 * own module scope, so the cap is per instance: twenty warm Vercel instances
 * means up to twenty times `maxConcurrentPerHost` at the county, and no amount
 * of tuning this number changes that.
 *
 * REQUEST COALESCING IS THE PART THAT DOES CROSS-CUT IT, which is why that was
 * built rather than a smaller limit. Deduplicating identical in-flight requests
 * cuts origin traffic by whatever share of load is duplicate — and for a free
 * tool whose users cluster on the same hot ZIP codes, that share is most of it.
 * Fewer requests reduces the fan-out even though the per-instance ceiling is
 * unchanged.
 *
 * A TRUE GLOBAL LIMIT NEEDS SHARED STATE and is not pretended at here. The
 * honest options are a shared cache in front of the county calls (Vercel KV,
 * Redis, or Next's own Data Cache) or a distributed semaphore. Both are
 * infrastructure decisions rather than code ones, and docs/deploy-runbook.md
 * records when they start to matter.
 */
const inFlight = new Map<string, number>();
const waiters = new Map<string, (() => void)[]>();

async function acquire(host: string, limit: number): Promise<void> {
  const current = inFlight.get(host) ?? 0;
  if (current < limit) {
    inFlight.set(host, current + 1);
    return;
  }
  await new Promise<void>((resolve) => {
    const queue = waiters.get(host) ?? [];
    queue.push(resolve);
    waiters.set(host, queue);
  });
  inFlight.set(host, (inFlight.get(host) ?? 0) + 1);
}

function release(host: string): void {
  inFlight.set(host, Math.max(0, (inFlight.get(host) ?? 1) - 1));
  const queue = waiters.get(host);
  const next = queue?.shift();
  if (next) next();
}

/** Exposed so tests can start from a known state. */
export function resetResilientFetchState(): void {
  inFlight.clear();
  waiters.clear();
}

export interface ResilientFetch {
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  /** Cache statistics, for a diagnostics panel or a test. */
  readonly stats: () => { hits: number; misses: number; retries: number; coalesced: number };
  readonly clearCache: () => void;
}


/**
 * The tuning values for one host: defaults, then any host override, then any
 * value the caller passed explicitly.
 *
 * PURE AND EXPORTED SO THE DECISION IS TESTABLE. The per-attempt timeout is
 * enforced by a real setTimeout firing an AbortController, which an injected
 * clock cannot trigger — so a test that tries to observe the override through
 * fetch behavior ends up testing its own stub. This is the actual decision,
 * and it can be asserted directly.
 */
export function resolveHostConfig<T extends Partial<typeof DEFAULTS>>(
  host: string,
  base: typeof DEFAULTS,
  explicit: T,
): typeof DEFAULTS {
  return { ...base, ...(HOST_OVERRIDES[host] ?? {}), ...explicit };
}

export function createResilientFetch(options: ResilientFetchOptions = {}): ResilientFetch {
  if (typeof window !== 'undefined') {
    throw new Error(
      'createResilientFetch is server-only. County GIS services send no CORS headers, so a ' +
        'browser request fails regardless of this wrapper. Call it from a server component, a ' +
        'route handler, or a server action.',
    );
  }

  /*
   * Kept separate from `cfg` so a per-host override cannot outrank an
   * explicit caller option. A test that passes timeoutMs means it, and must
   * not be quietly overridden by a table keyed on a hostname it never named.
   */
  const explicitOptions = {
    ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.totalBudgetMs !== undefined ? { totalBudgetMs: options.totalBudgetMs } : {}),
  };
  const cfg = { ...DEFAULTS, ...options };
  const doFetch = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const random = options.random ?? Math.random;

  const cache = new Map<string, CacheEntry>();
  /**
   * URLs with an origin request already running, and the result everyone
   * waiting on it will share.
   *
   * THE DEFECT THIS CLOSES. The cache was checked, then the request was made.
   * Two callers arriving before the first response landed both missed, both
   * passed the concurrency gate, and both hit the county — the cache can only
   * help the request AFTER one completes, and says nothing about the ones
   * already in the air.
   *
   * That is the common case rather than an edge one. A single report render
   * fans out several queries, and the whole point of a free tool is that many
   * people use it at once, frequently for the same hot ZIP codes. The limiter
   * bounded how many ran at a time; it never questioned whether they were the
   * same request.
   */
  const inFlightByUrl = new Map<string, Promise<CacheEntry>>();
  let hits = 0;
  let misses = 0;
  let retries = 0;
  let coalesced = 0;

  const responseFrom = (entry: CacheEntry): Response =>
    new Response(entry.body, { status: entry.status, headers: entry.headers });

  /**
   * One actual trip to the origin, with the concurrency gate and the retries.
   *
   * Split out so exactly one caller per URL runs it — see `wrapped`. It is
   * unchanged from when it was inline apart from taking its inputs as
   * parameters.
   */
  const originRequest = async (
    url: string,
    init: RequestInit | undefined,
    startedAt: number,
    cacheable: boolean,
  ): Promise<Response> => {
    const host = hostOf(url);
    /*
     * PER-HOST OVERRIDES APPLIED HERE, after the host is known and before any
     * timing starts. An explicit option passed to createResilientFetch still
     * wins — a test that sets timeoutMs means it, and must not be silently
     * overridden by a table keyed on a hostname it never mentioned.
     */
    const hostCfg = resolveHostConfig(host, cfg, explicitOptions);
    await acquire(host, hostCfg.maxConcurrentPerHost);

    let lastStatus: number | null = null;
    let lastError: unknown = null;

    try {
      for (let attempt = 1; attempt <= hostCfg.maxAttempts; attempt += 1) {
        const elapsed = now() - startedAt;
        const remaining = hostCfg.totalBudgetMs - elapsed;
        if (remaining <= 0) {
          throw new ResilientFetchError(
            `Request budget of ${hostCfg.totalBudgetMs}ms exhausted after ${attempt - 1} attempt(s): ${url}`,
            attempt - 1,
            lastStatus,
            lastError,
          );
        }

        const controller = new AbortController();
        // The caller's own abort must win, and must NOT be retried — a
        // canceled render is not a transient failure.
        const callerSignal = init?.signal ?? null;
        const onCallerAbort = () => controller.abort(callerSignal?.reason);
        callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
        const timer = setTimeout(() => controller.abort(), Math.min(hostCfg.timeoutMs, remaining));

        try {
          const response = await doFetch(url, { ...init, signal: controller.signal });
          lastStatus = response.status;

          if (response.ok) {
            if (!cacheable) return response;
            // Read the body ONCE and rebuild the Response, rather than
            // `response.clone().text()`.
            //
            // clone() tees the stream in undici, and a tee only drains if both
            // branches are consumed. Reading the clone to completion while the
            // original stays unread stalls once the buffered side exceeds the
            // internal high-water mark — which a multi-record parcel query
            // comfortably does. The stall then hit this wrapper's own timeout
            // and surfaced as an abort, so a healthy service that answered
            // curl in 0.2s looked unreachable. Live San Diego lookups failed
            // exactly this way; the unit suite could not see it because its
            // stub bodies were tiny.
            const body = await response.text();
            cache.set(url, {
              expiresAt: now() + cfg.cacheTtlMs,
              body,
              status: response.status,
              headers: [...response.headers.entries()],
            });
            return new Response(body, {
              status: response.status,
              headers: [...response.headers.entries()],
            });
          }

          if (!RETRYABLE_STATUSES.includes(response.status) || attempt === hostCfg.maxAttempts) {
            return response;
          }

          const retryAfter = parseRetryAfter(response.headers.get('retry-after'), now());
          const delay = retryAfter ?? backoffDelay(attempt, hostCfg.baseDelayMs, hostCfg.maxDelayMs, random);
          retries += 1;
          await sleep(Math.min(delay, Math.max(0, hostCfg.totalBudgetMs - (now() - startedAt))));
        } catch (err) {
          lastError = err;
          if (callerSignal?.aborted) {
            throw new ResilientFetchError('Request aborted by caller', attempt, lastStatus, err);
          }
          if (attempt === hostCfg.maxAttempts) {
            throw new ResilientFetchError(
              `Request failed after ${attempt} attempt(s): ${url}`,
              attempt,
              lastStatus,
              err,
            );
          }
          retries += 1;
          await sleep(backoffDelay(attempt, hostCfg.baseDelayMs, hostCfg.maxDelayMs, random));
        } finally {
          clearTimeout(timer);
          callerSignal?.removeEventListener('abort', onCallerAbort);
        }
      }

      throw new ResilientFetchError(
        `Request failed after ${hostCfg.maxAttempts} attempt(s): ${url}`,
        hostCfg.maxAttempts,
        lastStatus,
        lastError,
      );
    } finally {
      release(host);
    }
  };

  const wrapped = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const cacheable = cfg.cacheTtlMs > 0 && method === 'GET';
    const startedAt = now();

    if (!cacheable) return originRequest(url, init, startedAt, false);

    const entry = cache.get(url);
    if (entry !== undefined && entry.expiresAt > startedAt) {
      hits += 1;
      return responseFrom(entry);
    }
    if (entry !== undefined) cache.delete(url);
    misses += 1;

    const pending = inFlightByUrl.get(url);
    if (pending !== undefined) {
      coalesced += 1;
      /*
       * A FAILURE PROPAGATES TO EVERY WAITER, deliberately.
       *
       * The alternative is for each waiter to fall through and try the origin
       * itself, which turns one failed request into N against a service that
       * has just demonstrated it is struggling — the stampede this exists to
       * prevent, triggered by exactly the condition where it does most harm.
       * These callers asked for the same thing at the same moment; the honest
       * answer is the one answer that came back.
       */
      return responseFrom(await pending);
    }

    /*
     * MATERIALISED BEFORE IT IS SHARED. A Response body is a stream and can be
     * read once, so waiters cannot be handed the leader's Response — they get
     * their own, built from the bytes. This is also why the leader reads
     * `text()` rather than handing out `clone()`: see the undici tee note in
     * the success path above, which cost a round of live San Diego failures.
     */
    const leader = (async (): Promise<CacheEntry> => {
      const response = await originRequest(url, init, startedAt, true);
      const cached = cache.get(url);
      // The success path has already cached and rebuilt; reuse that entry
      // rather than reading the rebuilt Response a second time.
      if (cached !== undefined) return cached;
      return {
        /*
         * NOT CACHED, AND NOT BECAUSE OF THIS FIELD.
         *
         * Reaching here means the success path did not cache, so the status
         * was not ok. What keeps a 503 from being served to the next caller a
         * minute later is that nothing below writes this entry to `cache` —
         * it is handed to the callers waiting right now and then dropped.
         * `expiresAt` is required by the type and is read by nobody on this
         * path; a value was chosen that would also be harmless if someone
         * later did cache it, rather than one that merely looks deliberate.
         */
        expiresAt: 0,
        body: await response.text(),
        status: response.status,
        headers: [...response.headers.entries()],
      };
    })();

    inFlightByUrl.set(url, leader);
    // Attached immediately so a rejection with no waiters yet is never an
    // unhandled rejection. The real handling is the await below.
    leader.catch(() => undefined);

    try {
      return responseFrom(await leader);
    } finally {
      inFlightByUrl.delete(url);
    }
  };

  return Object.assign(wrapped, {
    stats: () => ({ hits, misses, retries, coalesced }),
    clearCache: () => {
      cache.clear();
      inFlightByUrl.clear();
    },
  }) as ResilientFetch;
}
