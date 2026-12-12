import { DEFAULT_BODY_LIMIT, HttpError, readBytes } from '@edgetime/http';
import type { AppTypes, Context, Middleware } from '@edgetime/router';

/** A response as it is kept for replay. */
export interface StoredResponse {
  status: number;
  headers: [name: string, value: string][];
  /** The body, base64-encoded. */
  body: string;
}

/** What is kept under an idempotency key. */
export interface IdempotencyRecord {
  /** A digest of the request the key was first used for. */
  fingerprint: string;
  /** Whether that request has been answered. */
  done: boolean;
  /** Its response, unless that was too large to keep. */
  response?: StoredResponse;
}

/**
 * Where idempotency records are kept. `begin` has to be atomic, so of two requests that arrive
 * together with one key only one is told the key was free: a store without a conditional write
 * cannot provide that.
 */
export interface IdempotencyStore {
  /**
   * Records `record` under `key` for `ttlSeconds`, unless the key is already held. Resolves to
   * `undefined` when it was recorded, and otherwise to the record already there.
   */
  begin(
    key: string,
    record: IdempotencyRecord,
    ttlSeconds: number,
  ): Promise<IdempotencyRecord | undefined>;
  /** Replaces the record under `key` and keeps it for `ttlSeconds`. */
  complete(key: string, record: IdempotencyRecord, ttlSeconds: number): Promise<void>;
  /** Removes the record under `key`, so the request can be made again. */
  release(key: string): Promise<void>;
}

export interface IdempotencyOptions<T extends AppTypes> {
  /** Resolves the store for a request, usually a binding or client on `c.env`. */
  store: (c: Context<T>) => IdempotencyStore | undefined;
  /**
   * Who a key belongs to, such as the authenticated subject. There is no default: keys are
   * chosen by callers, and without a scope one caller could be handed another's response.
   */
  scope: (c: Context<T>) => string | undefined;
  /** The header that carries the key. Defaults to `idempotency-key`. */
  header?: string;
  /**
   * Answers 400 when the header is missing. Defaults to `false`, which lets a request without a
   * key through unprotected.
   */
  required?: boolean;
  /** The methods covered. Defaults to `POST` and `PATCH`. */
  methods?: readonly string[];
  /** Seconds a finished request's response is kept and replayed. Defaults to 86 400, a day. */
  ttl?: number;
  /**
   * Seconds an unfinished request holds its key. A request that dies without an answer frees
   * the key after this long, so set it above the slowest handler. Defaults to 60.
   */
  lock?: number;
  /** The largest request body read to tell requests apart, in bytes. Defaults to 1 MiB. */
  maxRequestBytes?: number;
  /**
   * The largest response body kept for replay, in bytes. Defaults to 64 KiB. A larger response
   * is sent as it is, and a repeat of its request is answered 409 without running again.
   */
  maxResponseBytes?: number;
  /** Told when a finished request could not be recorded. A callback that throws is ignored. */
  onError?: (error: unknown, c: Context<T>) => void;
}

/** A key as a header carries it: printable ASCII without spaces, of a bounded length. */
const KEY = /^[\x21-\x7e]{1,255}$/;
const METHOD = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/** A day more than a year: longer than any store should be asked to remember a request. */
const MAX_SECONDS = 367 * 24 * 60 * 60;
/** Headers that describe one delivery of a response, or would put credentials in the store. */
const NOT_KEPT = new Set([
  'connection',
  'content-length',
  'keep-alive',
  'set-cookie',
  'transfer-encoding',
]);
const encoder = new TextEncoder();

async function digest(text: string, bytes?: Uint8Array): Promise<string> {
  const head = encoder.encode(text);
  const data = new Uint8Array(head.byteLength + (bytes?.byteLength ?? 0));
  data.set(head);
  if (bytes) data.set(bytes, head.byteLength);
  let hex = '';
  for (const byte of new Uint8Array(await crypto.subtle.digest('SHA-256', data))) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

function seconds(name: string, value: number | undefined, preset: number): number {
  if (value === undefined) return preset;
  if (!Number.isInteger(value) || value < 1 || value > MAX_SECONDS) {
    throw new RangeError(`idempotency ${name} must be a whole number of seconds, from 1 to a year`);
  }
  return value;
}

function bytes(name: string, value: number | undefined, preset: number): number {
  if (value === undefined) return preset;
  if (typeof value !== 'number' || !(value >= 0)) {
    throw new RangeError(`idempotency ${name} must be a non-negative number of bytes`);
  }
  return value;
}

/** A failure that leaves it unknown whether the request ran before: the request is refused. */
function failClosed(cause: unknown): HttpError {
  return cause instanceof HttpError ? cause : new HttpError(503, { cause });
}

/** A record as a store should return it; anything else is not trusted to decide a replay. */
function isRecord(value: unknown): value is IdempotencyRecord {
  if (typeof value !== 'object' || value === null) return false;
  const { fingerprint, done, response } = value as Partial<IdempotencyRecord>;
  if (typeof fingerprint !== 'string' || typeof done !== 'boolean') return false;
  if (response === undefined) return true;
  return (
    typeof response === 'object' &&
    response !== null &&
    Number.isInteger(response.status) &&
    typeof response.body === 'string' &&
    Array.isArray(response.headers)
  );
}

function replay(stored: StoredResponse): Response {
  const headers = new Headers(stored.headers);
  headers.set('idempotent-replayed', 'true');
  const binary = atob(stored.body);
  const body = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) body[i] = binary.charCodeAt(i);
  // A status such as 204 takes no body at all, not even an empty one.
  return new Response(body.byteLength === 0 ? null : body, { status: stored.status, headers });
}

/**
 * Reads up to `limit` bytes of a response body. Resolves to the bytes when that was all of it,
 * and otherwise to a stream of the whole body, what was read included, to send on.
 */
async function buffer(
  source: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>> {
  const reader = source.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size > limit) {
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          const held = chunks.shift();
          if (held) return controller.enqueue(held);
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        cancel: (reason) => reader.cancel(reason),
      });
    }
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return all;
}

/**
 * Makes a request safe to send twice. A caller puts a key of its own choosing in the
 * `Idempotency-Key` header; the first request with that key runs and its response is kept, and a
 * repeat gets that response again, marked `Idempotent-Replayed: true`, without the handler
 * running. A repeat that arrives while the first is still running is answered 409, and a key
 * reused for a different request 422.
 *
 * Only responses below 500 are kept: after a 5xx the key is freed, so the caller can try again.
 * `Set-Cookie` is not kept, so that credentials never rest in the store. Everything that cannot
 * be decided, such as a store that fails, refuses the request rather than risk running it twice.
 * Put it after authentication, which `scope` usually reads from.
 */
export function idempotency<T extends AppTypes = AppTypes>(
  options: IdempotencyOptions<T>,
): Middleware<T> {
  if (typeof options?.store !== 'function' || typeof options.scope !== 'function') {
    throw new TypeError('idempotency needs store and scope functions');
  }
  const header = options.header ?? 'idempotency-key';
  new Headers().set(header, 'x');
  const required = options.required ?? false;
  if (typeof required !== 'boolean') throw new TypeError('idempotency required must be a boolean');
  const listed = options.methods ?? ['POST', 'PATCH'];
  if (!Array.isArray(listed) || !listed.every((m) => typeof m === 'string' && METHOD.test(m))) {
    throw new TypeError('idempotency methods must be a list of HTTP methods');
  }
  const methods = new Set(listed.map((method) => method.toUpperCase()));
  const ttl = seconds('ttl', options.ttl, 86_400);
  const lock = seconds('lock', options.lock, 60);
  const maxRequest = bytes('maxRequestBytes', options.maxRequestBytes, DEFAULT_BODY_LIMIT);
  const maxResponse = bytes('maxResponseBytes', options.maxResponseBytes, 64 * 1024);
  const { onError } = options;
  if (onError !== undefined && typeof onError !== 'function') {
    throw new TypeError('idempotency onError must be a function');
  }
  const report = (error: unknown, c: Context<T>): void => {
    try {
      const result: unknown = onError?.(error, c);
      if (typeof (result as { then?: unknown } | undefined)?.then === 'function') {
        Promise.resolve(result).catch(() => {});
      }
    } catch {
      // Reporting must not decide the request.
    }
  };

  return async (c, next) => {
    if (!methods.has(c.req.method)) return next();
    const key = c.header(header);
    if (key === null) {
      if (required) throw new HttpError(400, { detail: `The ${header} header is required` });
      return next();
    }
    if (!KEY.test(key)) throw new HttpError(400, { detail: `The ${header} header is not valid` });

    let store: IdempotencyStore | undefined;
    let scope: string | undefined;
    try {
      store = options.store(c);
      scope = options.scope(c);
    } catch (error) {
      throw failClosed(error);
    }
    if (!store || typeof scope !== 'string' || scope === '') {
      throw new HttpError(503, { cause: new Error('The idempotency store or scope is missing') });
    }

    // Read from a copy, so the handler still has its body.
    const body = await readBytes(c.req.clone(), { limit: maxRequest });
    const id = await digest(JSON.stringify([scope, key]));
    const fingerprint = await digest(JSON.stringify([c.req.method, c.path, c.url.search]), body);

    let existing: unknown;
    try {
      existing = await store.begin(id, { fingerprint, done: false }, lock);
    } catch (error) {
      throw failClosed(error);
    }
    if (existing !== undefined) {
      if (!isRecord(existing)) {
        throw new HttpError(503, { cause: new Error('The idempotency store returned no record') });
      }
      if (existing.fingerprint !== fingerprint) {
        throw new HttpError(422, { detail: `The ${header} was used for a different request` });
      }
      if (!existing.done) {
        throw new HttpError(409, {
          detail: 'A request with this key is still in progress',
          headers: { 'retry-after': '1' },
        });
      }
      if (!existing.response) {
        throw new HttpError(409, {
          detail: 'This request was already handled, and its response was not kept',
        });
      }
      return replay(existing.response);
    }

    const free = async (): Promise<void> => {
      try {
        await store.release(id);
      } catch (error) {
        // The key frees itself once its lock runs out.
        report(error, c);
      }
    };
    let response: Response;
    try {
      response = await next();
    } catch (error) {
      await free();
      throw error;
    }
    if (response.status >= 500) {
      await free();
      return response;
    }

    const record: IdempotencyRecord = { fingerprint, done: true };
    let out = response;
    try {
      const kept =
        response.body === null ? new Uint8Array(0) : await buffer(response.body, maxResponse);
      if (kept instanceof Uint8Array) {
        let binary = '';
        for (const byte of kept) binary += String.fromCharCode(byte);
        record.response = {
          status: response.status,
          headers: [...response.headers].filter(([name]) => !NOT_KEPT.has(name)),
          body: btoa(binary),
        };
        out = new Response(kept.byteLength === 0 ? null : kept, response);
      } else {
        out = new Response(kept, response);
      }
      await store.complete(id, record, ttl);
    } catch (error) {
      // The handler has run. Its response still goes out; the key stays held until its lock
      // runs out, after which a repeat would run again.
      report(error, c);
    }
    return out;
  };
}

export interface MemoryIdempotencyStoreOptions {
  /** The most keys held at once. Defaults to 10 000; past it, `begin` fails for new keys. */
  maxKeys?: number;
  now?: () => number;
}

/**
 * An idempotency store held in process memory, for single-process servers and tests. Records are
 * per instance and vanish on restart, so a service that runs as many instances needs a shared
 * store.
 */
export function memoryIdempotencyStore(
  options: MemoryIdempotencyStoreOptions = {},
): IdempotencyStore {
  const maxKeys = options.maxKeys ?? 10_000;
  if (!(maxKeys > 0) || !Number.isFinite(maxKeys)) {
    throw new RangeError('Idempotency maxKeys must be a positive number');
  }
  const clock = options.now ?? Date.now;
  const now = (): number => {
    const time = clock();
    return Number.isFinite(time) ? time : Date.now();
  };
  const records = new Map<string, { record: IdempotencyRecord; until: number }>();
  let swept = now();
  return {
    async begin(key, record, ttlSeconds) {
      const time = now();
      const held = records.get(key);
      if (held && time < held.until) return structuredClone(held.record);
      if (!held && records.size >= maxKeys) {
        // Looked through at most once a second, so a full store costs a new key one look.
        if (time - swept >= 1000) {
          for (const [k, entry] of records) if (time >= entry.until) records.delete(k);
          swept = time;
        }
        if (records.size >= maxKeys) throw new Error('The idempotency store is full');
      }
      records.set(key, { record: structuredClone(record), until: time + ttlSeconds * 1000 });
      return undefined;
    },
    async complete(key, record, ttlSeconds) {
      records.set(key, { record: structuredClone(record), until: now() + ttlSeconds * 1000 });
    },
    async release(key) {
      records.delete(key);
    },
  };
}
