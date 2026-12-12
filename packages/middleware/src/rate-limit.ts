import { HttpError, withHeaders } from '@edgetime/http';
import type { AppTypes, Context, Middleware } from '@edgetime/router';

/** What a limiter reports. Only `success` is required; the rest refine the response headers. */
export interface RateLimitResult {
  success: boolean;
  /** Requests left in the current window. */
  remaining?: number;
  /** When the current window ends, in Unix milliseconds. */
  resetAt?: number;
}

/** Anything that can count a request against a key. */
export interface RateLimiter {
  limit(options: { key: string }): Promise<RateLimitResult>;
}

export interface RateLimitOptions<T extends AppTypes> {
  /**
   * Resolves the limiter for a request, usually a binding on `c.env`. Returning `undefined`
   * skips limiting unless `required` is set.
   */
  limiter: (c: Context<T>) => RateLimiter | undefined;
  /**
   * Answers 503 when no limiter is resolved, instead of letting the request through. Defaults to
   * `false`, which suits local runs where the binding is absent. Set it wherever a missing
   * binding must not leave the route unlimited.
   */
  required?: boolean | ((c: Context<T>) => boolean);
  /**
   * What to count by, such as the caller's identity or {@link clientAddress}. There is no
   * default, because which header carries the client's address depends on the platform.
   * `undefined` means the key is not known for this request; see `onMissingKey`.
   */
  key: (c: Context<T>) => string | undefined;
  /**
   * What to do when `key` returns `undefined`, such as a request that arrived without the
   * header carrying the client's address. `reject` (the default) answers 503, since counting
   * every such request in one shared bucket would let one caller exhaust it for all the others.
   * `skip` lets the request through unlimited, for local runs.
   */
  onMissingKey?: 'reject' | 'skip';
  /**
   * Value for `Retry-After`, in seconds, when the limiter does not report when its window ends.
   * Defaults to 60.
   */
  retryAfter?: number;
  /** Message sent with the 429. Defaults to `Rate limit exceeded`. */
  detail?: string;
  /**
   * Sends a `RateLimit` header (IETF draft `ratelimit-headers`) with the requests left and the
   * seconds until the window ends, on every response the limiter reported them for. Defaults to
   * `false`.
   */
  headers?: boolean;
  /** The policy name in the `RateLimit` header. Defaults to `default`. */
  policy?: string;
  /**
   * Milliseconds the limiter has to answer before the call counts as failed. Defaults to 1000;
   * at most 60 000.
   */
  timeout?: number;
  /**
   * What to do when the limiter throws or does not answer in time. `reject` (the default)
   * answers 503. `allow` lets the request through unlimited, for routes where staying available
   * matters more than the limit. To keep a rough limit during an outage, wrap the limiter with
   * {@link withFallback} instead.
   */
  onLimiterError?: 'reject' | 'allow';
  /**
   * Told about every limiter failure, whichever way the request goes, so an outage is not
   * silent. A callback that throws is ignored.
   */
  onError?: (error: unknown, c: Context<T>) => void;
}

/** What {@link enforceRateLimit} takes besides the limiter and key. */
export interface EnforceRateLimitOptions {
  retryAfter?: number;
  detail?: string;
  headers?: boolean;
  policy?: string;
  timeout?: number;
  onLimiterError?: 'reject' | 'allow';
  onError?: ((error: unknown) => void) | undefined;
}

const DEFAULT_TIMEOUT = 1000;
/**
 * Half of {@link DEFAULT_TIMEOUT}: a route gives the whole limiter its own timeout, so the
 * primary has to be given up on while there is still time left to ask the fallback.
 */
const DEFAULT_FALLBACK_TIMEOUT = 500;
const MAX_TIMEOUT = 60_000;

function timeoutMs(value: number | undefined, preset = DEFAULT_TIMEOUT): number {
  if (value === undefined) return preset;
  if (!(value > 0) || !(value <= MAX_TIMEOUT)) {
    throw new RangeError(`Rate-limit timeout must be more than 0 and at most ${MAX_TIMEOUT} ms`);
  }
  return value;
}

function failureMode(value: string | undefined): 'reject' | 'allow' {
  if (value === undefined) return 'reject';
  if (value !== 'reject' && value !== 'allow') {
    throw new TypeError('onLimiterError must be "reject" or "allow"');
  }
  return value;
}

/** Calls a reporting callback without letting it change the outcome. */
function report(onError: ((error: unknown) => void) | undefined, error: unknown): void {
  if (typeof onError !== 'function') return;
  try {
    onError(error);
  } catch {
    // Reporting must not decide the request.
  }
}

/** The limiter's answer, or a rejection when it throws or takes longer than `ms`. */
async function limitWithin(
  limiter: RateLimiter,
  key: string,
  ms: number,
): Promise<RateLimitResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Rate limiter did not answer within ${ms} ms`)), ms);
  });
  try {
    // Called inside the promise chain, so a limiter that throws synchronously is a rejection.
    return await Promise.race([Promise.resolve().then(() => limiter.limit({ key })), late]);
  } finally {
    clearTimeout(timer);
  }
}

export interface FallbackOptions {
  /**
   * Milliseconds `primary` has to answer before `fallback` is asked. Defaults to 500. Keep it
   * below the `timeout` of the route that uses the limiter, which covers both: at or above it,
   * the route gives up before the fallback is asked.
   */
  timeout?: number;
  /** Told each time `primary` fails. A callback that throws is ignored. */
  onError?: (error: unknown) => void;
}

/**
 * A limiter that asks `primary` and, when it throws or does not answer in time, asks `fallback`
 * instead, usually a {@link memoryRateLimiter} with a similar limit. During an outage of a shared
 * limiter, each instance then enforces its own rough limit rather than none. If `fallback` fails
 * too, the call fails and the route's `onLimiterError` decides.
 */
export function withFallback(
  primary: RateLimiter,
  fallback: RateLimiter,
  options: FallbackOptions = {},
): RateLimiter {
  if (typeof primary?.limit !== 'function' || typeof fallback?.limit !== 'function') {
    throw new TypeError('withFallback needs two rate limiters');
  }
  const ms = timeoutMs(options.timeout, DEFAULT_FALLBACK_TIMEOUT);
  const { onError } = options;
  if (onError !== undefined && typeof onError !== 'function') {
    throw new TypeError('withFallback onError must be a function');
  }
  return {
    async limit({ key }) {
      try {
        return await limitWithin(primary, key, ms);
      } catch (error) {
        report(onError, error);
        return limitWithin(fallback, key, ms);
      }
    },
  };
}

/** A year. A limiter that reports a reset further away is not trusted for `Retry-After`. */
const MAX_RESET_SECONDS = 366 * 24 * 60 * 60;
const POLICY = /^[A-Za-z0-9_.-]{1,64}$/;

/** Seconds until `resetAt`, when the limiter reported a usable one. */
function secondsUntil(resetAt: unknown): number | undefined {
  if (typeof resetAt !== 'number' || !Number.isFinite(resetAt)) return undefined;
  const seconds = Math.ceil((resetAt - Date.now()) / 1000);
  return seconds >= 0 && seconds <= MAX_RESET_SECONDS ? seconds : undefined;
}

/** The `RateLimit` header value, when the limiter reported enough to build one. */
function rateLimitHeader(policy: string, result: RateLimitResult): string | undefined {
  const seconds = secondsUntil(result.resetAt);
  const { remaining } = result;
  if (seconds === undefined || typeof remaining !== 'number' || !(remaining >= 0)) {
    return undefined;
  }
  return `"${policy}";r=${Math.floor(Math.min(remaining, Number.MAX_SAFE_INTEGER))};t=${seconds}`;
}

/**
 * A callback or limiter that fails leaves the request unjudged, and an unjudged request is
 * refused: 503, or the callback's own {@link HttpError} when it chose one.
 */
function failClosed(cause: unknown): HttpError {
  return cause instanceof HttpError ? cause : new HttpError(503, { cause });
}

function retryAfterSeconds(value: number | undefined): string {
  if (value === undefined) return '60';
  if (!(value >= 0) || !Number.isFinite(value)) {
    throw new RangeError('retryAfter must be zero or a positive number of seconds');
  }
  return String(Math.ceil(value));
}

/**
 * Counts one request against `key` and throws a 429 with `Retry-After` when the limiter refuses
 * it. Use it inside a handler when the key depends on input the handler has parsed. An
 * `undefined` limiter allows the request. Only a result of `success: true` lets it through. A
 * limiter that throws or takes longer than `timeout` is answered with 503, or lets the request
 * through with `onLimiterError: 'allow'`. Resolves to what the limiter reported.
 */
export async function enforceRateLimit(
  limiter: RateLimiter | undefined,
  key: string,
  options: EnforceRateLimitOptions = {},
): Promise<RateLimitResult | undefined> {
  const retryAfter = retryAfterSeconds(options.retryAfter);
  const policy = policyName(options.policy);
  const ms = timeoutMs(options.timeout);
  const mode = failureMode(options.onLimiterError);
  if (!limiter) return undefined;
  // A key that is missing would put every caller in one bucket, or none.
  if (typeof key !== 'string' || key === '') {
    throw new TypeError('The rate-limit key must be a non-empty string');
  }
  let result: RateLimitResult;
  try {
    result = await limitWithin(limiter, key, ms);
  } catch (error) {
    report(options.onError, error);
    if (mode === 'allow') return undefined;
    throw failClosed(error);
  }
  if (result?.success === true) return result;
  const headers: Record<string, string> = {
    'retry-after': String(secondsUntil(result?.resetAt) ?? retryAfter),
  };
  const header = options.headers && result ? rateLimitHeader(policy, result) : undefined;
  if (header !== undefined) headers.ratelimit = header;
  throw new HttpError(429, { detail: options.detail ?? 'Rate limit exceeded', headers });
}

function policyName(value: string | undefined): string {
  if (value === undefined) return 'default';
  if (typeof value !== 'string' || !POLICY.test(value)) {
    throw new TypeError('Rate-limit policy must be 1 to 64 letters, digits, ".", "_" or "-"');
  }
  return value;
}

/**
 * The client's address from the header the platform in front of the service sets, or `undefined`
 * when it is absent or empty. Name only a header that platform overwrites on every request; a
 * header the client controls lets callers pick their own rate-limit key.
 */
export function clientAddress(request: Request, header: string): string | undefined {
  return request.headers.get(header) || undefined;
}

/** A dotted IPv4 address as its four octets, or `undefined` when the text is not one. */
function ipv4Octets(text: string): number[] | undefined {
  const parts = text.split('.');
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return undefined;
    octets.push(Number(part));
  }
  return octets;
}

/** The eight 16-bit groups of an IPv6 address, or `undefined` when the text is not one. */
function ipv6Groups(text: string): number[] | undefined {
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const groups = (half: string, last: boolean): number[] | undefined => {
    const out: number[] = [];
    if (half === '') return out;
    const parts = half.split(':');
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      // The last 32 bits may be written as an IPv4 address.
      if (last && i === parts.length - 1 && part.includes('.')) {
        const octets = ipv4Octets(part);
        if (!octets) return undefined;
        out.push(octets[0]! * 256 + octets[1]!, octets[2]! * 256 + octets[3]!);
      } else if (/^[0-9A-Fa-f]{1,4}$/.test(part)) {
        out.push(Number.parseInt(part, 16));
      } else {
        return undefined;
      }
    }
    return out;
  };
  const head = groups(halves[0]!, halves.length === 1);
  if (!head) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const tail = groups(halves[1]!, true);
  // `::` stands for at least one group of zeros.
  if (!tail || head.length + tail.length > 7) return undefined;
  return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

/** The longest an address is as text: an IPv6 address that ends in an IPv4 one. */
const MAX_ADDRESS_LENGTH = 45;

/**
 * The key to count a client's address by. An IPv4 address is its own key. An IPv6 address is cut
 * to its first `ipv6Bits` bits, 64 by default: a single subscriber is usually handed that whole
 * range, and could otherwise use a new address, and so a new count, for every request. An
 * IPv4-mapped IPv6 address (`::ffff:192.0.2.1`) counts as the IPv4 address it carries. Text that
 * is not an address is returned as it is.
 *
 * ```ts
 * key: (c) => {
 *   const address = clientAddress(c.req, 'x-real-ip');
 *   return address && addressKey(address);
 * }
 * ```
 */
export function addressKey(address: string, ipv6Bits = 64): string {
  if (typeof address !== 'string') throw new TypeError('addressKey takes an address as text');
  if (!Number.isInteger(ipv6Bits) || ipv6Bits < 1 || ipv6Bits > 128) {
    throw new RangeError('ipv6Bits must be a whole number from 1 to 128');
  }
  if (address.length > MAX_ADDRESS_LENGTH || !address.includes(':')) return address;
  const groups = ipv6Groups(address);
  if (!groups) return address;
  if (groups[5] === 0xffff && groups.slice(0, 5).every((group) => group === 0)) {
    return `${groups[6]! >> 8}.${groups[6]! & 255}.${groups[7]! >> 8}.${groups[7]! & 255}`;
  }
  const kept: string[] = [];
  for (let bits = ipv6Bits, i = 0; bits > 0; bits -= 16, i++) {
    const mask = bits >= 16 ? 0xffff : (0xffff << (16 - bits)) & 0xffff;
    kept.push((groups[i]! & mask).toString(16));
  }
  return `${kept.join(':')}${kept.length < 8 ? '::' : ''}/${ipv6Bits}`;
}

/** Answers 429 with `Retry-After` once the limiter refuses a key. */
export function rateLimit<T extends AppTypes = AppTypes>(
  options: RateLimitOptions<T>,
): Middleware<T> {
  retryAfterSeconds(options.retryAfter);
  const policy = policyName(options.policy);
  if (options.headers !== undefined && typeof options.headers !== 'boolean') {
    throw new TypeError('rateLimit headers must be a boolean');
  }
  if (typeof options.limiter !== 'function' || typeof options.key !== 'function') {
    throw new TypeError('rateLimit needs limiter and key functions');
  }
  const missing = options.onMissingKey ?? 'reject';
  if (missing !== 'reject' && missing !== 'skip') {
    throw new TypeError('rateLimit onMissingKey must be "reject" or "skip"');
  }
  timeoutMs(options.timeout);
  failureMode(options.onLimiterError);
  const { onError } = options;
  if (onError !== undefined && typeof onError !== 'function') {
    throw new TypeError('rateLimit onError must be a function');
  }
  const { required } = options;
  if (required !== undefined && typeof required !== 'boolean' && typeof required !== 'function') {
    throw new TypeError('rateLimit required must be a boolean or a function');
  }
  return async (c, next) => {
    // Every callback fails closed: one that throws refuses the request rather than skipping the
    // limit.
    let limiter: RateLimiter | undefined;
    let key: string | undefined;
    try {
      limiter = options.limiter(c);
      if (!limiter) {
        if (typeof required === 'function' ? required(c) !== false : required) {
          throw new HttpError(503, { cause: new Error('No rate limiter is bound') });
        }
        return next();
      }
      key = options.key(c);
    } catch (error) {
      throw failClosed(error);
    }
    if (key === undefined) {
      if (missing === 'skip') return next();
      throw new HttpError(503, { cause: new Error('The rate-limit key is missing') });
    }
    const result = await enforceRateLimit(limiter, key, {
      ...options,
      onError: onError && ((error) => onError(error, c)),
    });
    const response = await next();
    const header = options.headers && result ? rateLimitHeader(policy, result) : undefined;
    if (header === undefined) return response;
    return withHeaders(response, (headers) => {
      if (!headers.has('ratelimit')) headers.set('ratelimit', header);
    });
  };
}

export interface MemoryRateLimiterOptions {
  /** Requests allowed per window. */
  limit: number;
  /** Window length in seconds. */
  period: number;
  /**
   * The most keys tracked at once. Defaults to 10 000. Past it, expired windows are dropped, and
   * while every tracked window is live, new keys share one overflow window with the same limit.
   * Memory stays bounded and no live count is ever reset.
   */
  maxKeys?: number;
  now?: () => number;
}

/**
 * A fixed-window limiter held in process memory, for single-process servers and tests. Counts are
 * per instance and vanish on restart, so a service that runs as many instances needs a shared
 * limiter.
 */
export function memoryRateLimiter(options: MemoryRateLimiterOptions): RateLimiter {
  const maxKeys = options.maxKeys ?? 10_000;
  for (const [name, value] of [
    ['limit', options.limit],
    ['period', options.period],
    ['maxKeys', maxKeys],
  ] as const) {
    if (!(value > 0) || !Number.isFinite(value)) {
      throw new RangeError(`Rate limit ${name} must be a positive number`);
    }
  }
  const clock = options.now ?? Date.now;
  // A clock that returns something other than a time would open a window that never ends.
  const now = (): number => {
    const time = clock();
    return Number.isFinite(time) ? time : Date.now();
  };
  const windowMs = options.period * 1000;
  const windows = new Map<string, { start: number; count: number }>();
  let lastSweep = now();
  let overflow: { start: number; count: number } | undefined;
  // Windows are kept in the order they started, so the expired ones come first and the walk
  // ends at the first live one. A full limiter then costs a new key one look, not one per key.
  const sweep = (time: number): void => {
    for (const [k, w] of windows) {
      if (time - w.start < windowMs) break;
      windows.delete(k);
    }
  };
  return {
    limit({ key: name }) {
      // A long key is cut, so the keys held are bounded in size as well as in number.
      const key = name.length > 256 ? name.slice(0, 256) : name;
      const time = now();
      if (time - lastSweep >= windowMs) {
        sweep(time);
        lastSweep = time;
      }
      let window = windows.get(key);
      if (!window || time - window.start >= windowMs) {
        if (!window && windows.size >= maxKeys) sweep(time);
        if (!window && windows.size >= maxKeys) {
          // Evicting a live window would reset its count, so a caller cycling through keys could
          // clear anyone's limit. New keys share one overflow window until room frees up.
          if (!overflow || time - overflow.start >= windowMs) overflow = { start: time, count: 0 };
          window = overflow;
        } else {
          window = { start: time, count: 0 };
          // Re-inserted, so the map stays ordered by when each window started.
          windows.delete(key);
          windows.set(key, window);
        }
      }
      window.count++;
      return Promise.resolve({
        success: window.count <= options.limit,
        remaining: Math.max(options.limit - window.count, 0),
        resetAt: window.start + windowMs,
      });
    },
  };
}
