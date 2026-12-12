/**
 * Runs a callback whose failure must not matter. A throw is swallowed, and so is the rejection
 * of a promise it returns, which would otherwise be an unhandled rejection.
 */
function quiet<R>(call: () => R): R | undefined {
  try {
    const result = call();
    const then = (result as { then?: unknown } | null | undefined)?.then;
    if (typeof then === 'function') {
      Promise.resolve(result).catch(() => {});
      return undefined;
    }
    return result;
  } catch {
    return undefined;
  }
}

/** The longest timeout accepted, a day; anything longer is a mistake rather than a deadline. */
const MAX_TIMEOUT_MS = 86_400_000;

/** Thrown when a call does not settle within its timeout. */
export class TimeoutError extends Error {
  readonly timeout: number;

  constructor(timeout: number) {
    super(`Timed out after ${timeout} ms`);
    this.name = 'TimeoutError';
    this.timeout = timeout;
  }
}

function assertTimeout(ms: unknown): void {
  if (!(typeof ms === 'number' && ms > 0 && ms <= MAX_TIMEOUT_MS)) {
    throw new RangeError('Timeout must be a number of milliseconds, above 0 and at most a day');
  }
}

export interface TimeoutOptions {
  /** Aborting it settles the call at once with the abort reason. */
  signal?: AbortSignal | undefined;
}

/**
 * Settles with `call`'s result, or rejects with a {@link TimeoutError} once `ms` milliseconds
 * pass. `call` receives a signal that aborts at that point, so it can stop its own work; a call
 * that ignores the signal keeps running, but its result is no longer waited for.
 */
export function withTimeout<T>(
  call: (signal: AbortSignal) => Promise<T>,
  ms: number,
  options: TimeoutOptions = {},
): Promise<T> {
  assertTimeout(ms);
  if (typeof call !== 'function') throw new TypeError('withTimeout needs a function to call');
  const outer = options.signal;
  return new Promise<T>((resolve, reject) => {
    if (outer?.aborted) {
      reject(outer.reason);
      return;
    }
    const controller = new AbortController();
    const finish = (): void => {
      clearTimeout(timer);
      outer?.removeEventListener('abort', aborted);
    };
    const timer = setTimeout(() => {
      finish();
      const error = new TimeoutError(ms);
      controller.abort(error);
      reject(error);
    }, ms);
    const aborted = (): void => {
      finish();
      controller.abort(outer?.reason);
      reject(outer?.reason);
    };
    outer?.addEventListener('abort', aborted, { once: true });
    let result: Promise<T>;
    try {
      result = call(controller.signal);
    } catch (error) {
      finish();
      reject(error);
      return;
    }
    Promise.resolve(result).then(
      (value) => {
        finish();
        resolve(value);
      },
      (error: unknown) => {
        finish();
        reject(error);
      },
    );
  });
}

/** Runs one step, bounded by `timeout` when one is set. */
function bounded<T>(
  call: (signal: AbortSignal | undefined) => Promise<T>,
  timeout: number | undefined,
  signal: AbortSignal | undefined,
): Promise<T> {
  return timeout === undefined ? call(signal) : withTimeout(call, timeout, { signal });
}

export interface BackoffOptions {
  /** Delay before the first retry, in seconds. Defaults to 30. */
  base?: number;
  /** Longest delay, in seconds. Defaults to 900. */
  max?: number;
}

/** Exponential retry delay in seconds for a message on its nth attempt. */
export function backoff(attempts: number, options: BackoffOptions = {}): number {
  const base = options.base ?? 30;
  const max = options.max ?? 900;
  for (const [name, value] of [
    ['base', base],
    ['max', max],
  ] as const) {
    if (!(value > 0) || !Number.isFinite(value)) {
      throw new RangeError(`Backoff ${name} must be a positive number of seconds`);
    }
  }
  // An attempt count that is missing or not a number is treated as the first attempt.
  const retries = Number.isFinite(attempts) ? Math.max(Math.trunc(attempts) - 1, 0) : 0;
  return Math.min(base * 2 ** Math.min(retries, 60), max);
}

/**
 * Runs `call` over `items` with at most `limit` in flight. Rejects on the first failure, after
 * which no further items are started; calls already in flight are left to finish.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  call: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!(limit >= 1)) throw new RangeError('Concurrency limit must be 1 or more');
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await call(items[index]!, index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const workers = Array.from({ length: Math.min(Math.floor(limit), items.length) }, worker);
  await Promise.all(workers);
  return results;
}

export interface RetryOptions {
  /** Total tries, including the first. Defaults to 3. */
  attempts?: number;
  /**
   * Milliseconds to wait before the given retry, counted from 1. Defaults to an exponential delay
   * from 100 ms up to 2 s with full jitter, so callers that fail together do not retry together.
   */
  delay?: (retry: number) => number;
  /** Decides whether a failure is worth another try. Defaults to retrying every failure. */
  retryable?: (error: unknown, attempt: number) => boolean;
  /** Stops waiting and retrying when aborted; the abort reason is thrown. */
  signal?: AbortSignal;
  /**
   * Milliseconds each attempt may take. An attempt that runs longer fails with a
   * {@link TimeoutError}, which is retried like any other failure, and its signal is aborted.
   */
  timeout?: number;
  /** Replaces the timer, for tests. */
  sleep?: (ms: number) => Promise<void>;
}

const jittered = (retry: number): number => Math.random() * Math.min(100 * 2 ** (retry - 1), 2000);

function wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    // An abort that happened while the operation ran fires no further event.
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const done = (): void => {
      signal?.removeEventListener('abort', aborted);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const aborted = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

/**
 * Calls `operation` until it resolves, up to `attempts` times, waiting between tries. The last
 * failure is thrown. Only retry operations that are safe to repeat.
 */
export async function retry<T>(
  operation: (attempt: number, signal?: AbortSignal) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const attempts = options.attempts ?? 3;
  if (options.timeout !== undefined) assertTimeout(options.timeout);
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new RangeError('Attempts must be a whole number, 1 or more');
  }
  for (const name of ['delay', 'retryable', 'sleep'] as const) {
    if (options[name] !== undefined && typeof options[name] !== 'function') {
      throw new TypeError(`retry ${name} must be a function`);
    }
  }
  const delay = options.delay ?? jittered;
  for (let attempt = 1; ; attempt++) {
    options.signal?.throwIfAborted();
    try {
      const current = attempt;
      return await bounded((signal) => operation(current, signal), options.timeout, options.signal);
    } catch (error) {
      if (attempt >= attempts) throw error;
      // A failing predicate must not replace the failure it was asked about, and one that
      // answers with a promise has not answered: both stop the retrying.
      const retryable = options.retryable;
      if (retryable && quiet(() => retryable(error, attempt)) !== true) throw error;
      let ms: number;
      try {
        ms = delay(attempt);
      } catch {
        ms = jittered(attempt);
      }
      if (!(ms > 0) || !Number.isFinite(ms)) ms = 0;
      if (options.sleep) {
        try {
          await options.sleep(ms);
        } catch {
          // A timer that fails must not replace the failure being retried; an abort still wins.
          options.signal?.throwIfAborted();
          throw error;
        }
      } else {
        await wait(ms, options.signal);
      }
    }
  }
}

/** A step that is skipped when it is `false`, `null` or `undefined`, so a flag can switch it off inline. */
export type Optional<T> = T | false | null | undefined;

export interface FirstAvailableOptions {
  /** Called for each source that throws, with its position in the list. */
  onError?: (error: unknown, index: number) => void;
  /**
   * Milliseconds each source may take. One that runs longer counts as failed with a
   * {@link TimeoutError}, and the next source is tried.
   */
  timeout?: number;
}

/**
 * Reads from each source in order and returns the first value found. A source that throws or
 * resolves to `null` or `undefined` hands over to the next one.
 *
 * Returns `undefined` only when every source answered and none had the value. If any source
 * failed and no other had the value, the first failure is thrown: a source that is down may hold
 * what the others lack, so an outage is never reported as a missing value.
 *
 * ```ts
 * const object = await firstAvailable([
 *   () => env.ASSETS.get(key),
 *   flag(env.REPLICA_ENABLED) && (() => env.ASSETS_REPLICA.get(key)),
 * ]);
 * ```
 */
export async function firstAvailable<T>(
  sources: readonly Optional<(signal?: AbortSignal) => Promise<T | null | undefined>>[],
  options: FirstAvailableOptions = {},
): Promise<T | undefined> {
  if (options.timeout !== undefined) assertTimeout(options.timeout);
  let failed = false;
  let failure: unknown;
  for (let index = 0; index < sources.length; index++) {
    const source = sources[index];
    if (!source) continue;
    try {
      const value = await bounded(source, options.timeout, undefined);
      if (value != null) return value;
    } catch (error) {
      if (!failed) failure = error;
      failed = true;
      // A failing reporter must not stop the next source from being tried.
      quiet(() => options.onError?.(error, index));
    }
  }
  if (failed) throw failure;
  return undefined;
}

export interface WriteAllOptions {
  /** Called for each replica write that fails, with its position in the list. */
  onError?: (error: unknown, index: number) => void;
  /**
   * Receives the replica writes so they can finish after the response; usually `ctx.waitUntil`.
   * Without it the returned promise waits for them.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
  /**
   * Milliseconds each write may take. A primary write that runs longer fails the call with a
   * {@link TimeoutError}; a replica write that does is reported like any other failure.
   */
  timeout?: number;
}

/**
 * Runs the first write, then the rest. The first is the primary: if it fails, this throws and
 * nothing else runs. The others are replicas: they run together once the primary has succeeded,
 * and a failure is reported through `onError` without failing the call, so a replica can lag
 * behind the primary until the write is repeated.
 *
 * Each write is called once, so give every target its own copy of a body that can only be read
 * once, such as a stream.
 *
 * Resolves to the number of replica writes that failed, or `0` when they were handed to
 * `waitUntil`.
 */
export async function writeAll(
  writes: readonly Optional<(signal?: AbortSignal) => Promise<unknown>>[],
  options: WriteAllOptions = {},
): Promise<number> {
  const { timeout } = options;
  if (timeout !== undefined) assertTimeout(timeout);
  const active: [index: number, write: (signal?: AbortSignal) => Promise<unknown>][] = [];
  writes.forEach((write, index) => {
    if (write) active.push([index, write]);
  });
  const primary = active.shift();
  if (!primary) throw new TypeError('writeAll needs at least one write');
  await bounded(primary[1], timeout, undefined);

  let failures = 0;
  const replicas = Promise.all(
    active.map(async ([index, write]) => {
      try {
        await bounded(write, timeout, undefined);
      } catch (error) {
        failures++;
        // A failing reporter must not turn into an unhandled rejection.
        quiet(() => options.onError?.(error, index));
      }
    }),
  );
  if (options.waitUntil) {
    try {
      options.waitUntil(replicas);
      return 0;
    } catch {
      // The primary write has succeeded; a hand-off that fails, as an unbound `ctx.waitUntil`
      // does, must not undo that. The replicas are waited for here instead.
    }
  }
  await replicas;
  return failures;
}

export type CircuitState = 'closed' | 'open' | 'half-open';

/** Thrown instead of making a call while the circuit is open. */
export class CircuitOpenError extends Error {
  /** Milliseconds until a trial call is let through. */
  readonly retryAfter: number;

  constructor(retryAfter: number) {
    super('Circuit is open');
    this.name = 'CircuitOpenError';
    this.retryAfter = retryAfter;
  }
}

export interface CircuitBreakerOptions {
  /** Failures in a row that open the circuit. Defaults to 5. */
  failures?: number;
  /**
   * Milliseconds the circuit stays open before one trial call is let through. A trial that has
   * not settled after this long is given up on, and the next call becomes the trial. Defaults
   * to 30 000.
   */
  resetAfter?: number;
  /**
   * Decides whether a failure says the dependency is unwell. Return `false` for one that does
   * not, such as a "not found": it then counts as an answer. Anything else, a throw included,
   * counts as a failure. Defaults to counting every failure.
   */
  isFailure?: (error: unknown) => boolean;
  /** Told each time the circuit changes state. A callback that throws is ignored. */
  onStateChange?: (state: CircuitState) => void;
  /** Replaces the clock, for tests. */
  now?: () => number;
}

export interface CircuitBreaker {
  /** Makes the call, or throws a {@link CircuitOpenError} without making it. */
  run<T>(call: () => Promise<T>): Promise<T>;
  readonly state: CircuitState;
}

/**
 * Stops calling a dependency that keeps failing, so its callers fail at once instead of each
 * waiting out a timeout, and the dependency gets room to recover. After `failures` failures in a
 * row the circuit opens and calls throw a {@link CircuitOpenError}. Once `resetAfter` has passed,
 * one trial call is let through: if it succeeds the circuit closes, and if it fails the circuit
 * opens again.
 *
 * The count lives in the breaker, so create one per dependency and keep it: at module scope, or
 * with `perEnv` when it depends on bindings. It is per process or isolate, not shared.
 */
export function circuitBreaker(options: CircuitBreakerOptions = {}): CircuitBreaker {
  const threshold = options.failures ?? 5;
  if (!Number.isInteger(threshold) || threshold < 1) {
    throw new RangeError('Circuit failures must be a whole number, 1 or more');
  }
  const resetAfter = options.resetAfter ?? 30_000;
  assertTimeout(resetAfter);
  for (const name of ['isFailure', 'onStateChange', 'now'] as const) {
    if (options[name] !== undefined && typeof options[name] !== 'function') {
      throw new TypeError(`circuitBreaker ${name} must be a function`);
    }
  }
  const { isFailure, onStateChange } = options;
  const clock = options.now ?? Date.now;
  // A clock that returns something other than a time would leave the circuit open for good.
  const now = (): number => {
    const time = clock();
    return Number.isFinite(time) ? time : Date.now();
  };

  let failures = 0;
  /** When a trial may be made; `undefined` while the circuit is closed. */
  let openUntil: number | undefined;
  /** Until when the trial in flight is waited for; 0 when there is none. */
  let trialUntil = 0;
  /** Changes with every state change, so a call that settles late cannot speak for a new state. */
  let epoch = 0;

  const change = (state: CircuitState): void => {
    epoch++;
    quiet(() => onStateChange?.(state));
  };
  const open = (): void => {
    openUntil = now() + resetAfter;
    trialUntil = 0;
    change('open');
  };
  const close = (): void => {
    openUntil = undefined;
    trialUntil = 0;
    failures = 0;
    change('closed');
  };

  return {
    get state() {
      if (openUntil === undefined) return 'closed';
      return now() < openUntil ? 'open' : 'half-open';
    },
    async run(call) {
      if (typeof call !== 'function') throw new TypeError('run() takes a function to call');
      let trial = false;
      if (openUntil !== undefined) {
        const time = now();
        const wait = Math.max(openUntil, trialUntil) - time;
        if (wait > 0) throw new CircuitOpenError(wait);
        trial = true;
        trialUntil = time + resetAfter;
        change('half-open');
      }
      const started = epoch;
      try {
        const value = await call();
        if (started === epoch) {
          if (trial) close();
          else failures = 0;
        }
        return value;
      } catch (error) {
        if (started === epoch) {
          const counts = !isFailure || quiet(() => isFailure(error)) !== false;
          if (!counts) {
            // The dependency answered, which is all a trial has to show.
            if (trial) close();
            else failures = 0;
          } else if (trial || ++failures >= threshold) {
            open();
          }
        }
        throw error;
      }
    },
  };
}
