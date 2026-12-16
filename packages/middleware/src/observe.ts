import { withHeaders } from '@edgetime/http';
import type { Middleware } from '@edgetime/router';

export interface RequestIdOptions {
  /** Header that carries the ID in both directions. Defaults to `x-request-id`. */
  header?: string;
  /**
   * Reuse a well-formed ID sent by the caller. Leave off unless a trusted proxy sets the header,
   * since callers could otherwise choose the IDs that appear in your logs.
   */
  trustInbound?: boolean;
  generate?: () => string;
}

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

const ID = /^[A-Za-z0-9._:-]{8,128}$/;
/** What a generator may return: anything a header can carry, within a sensible length. */
const GENERATED = /^[\x21-\x7e]{1,128}$/;

/** Assigns each request an ID, exposes it as the `requestId` var and echoes it on the response. */
export function requestId(
  options: RequestIdOptions = {},
): Middleware<{ vars: { requestId: string } }> {
  const header = options.header ?? 'x-request-id';
  new Headers().set(header, 'x');
  const { generate } = options;
  if (generate !== undefined && typeof generate !== 'function') {
    throw new TypeError('requestId generate must be a function');
  }
  return async (c, next) => {
    const inbound = options.trustInbound ? c.header(header) : null;
    let id = inbound !== null && ID.test(inbound) ? inbound : undefined;
    if (id === undefined && generate) {
      // A generator that throws, or returns something a header cannot carry, must not fail the
      // request before or after the handler runs.
      const made = quiet(generate);
      if (typeof made === 'string' && GENERATED.test(made)) id = made;
    }
    id ??= crypto.randomUUID();
    const value = id;
    c.set('requestId', value);
    return withHeaders(await next(), (headers) => headers.set(header, value));
  };
}

/** Where a request sits in a distributed trace (W3C Trace Context). */
export interface TraceContext {
  /** Identifies the whole trace: 32 hex digits. */
  traceId: string;
  /** Identifies this service's part in it: 16 hex digits, new for every request. */
  spanId: string;
  /** The caller's span, when the request carried a trusted `traceparent`. */
  parentId: string | undefined;
  /** Whether the caller said it is recording the trace. */
  sampled: boolean;
  /** The `traceparent` value to send on calls this request makes. */
  traceparent: string;
  /** The caller's `tracestate`, to pass on unchanged. */
  tracestate: string | undefined;
}

const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;
const MAX_TRACE_HEADER = 512;

/**
 * Parses a `traceparent` header. Returns `undefined` for anything the specification calls
 * invalid: a malformed value, version `ff`, an all-zero trace or parent ID, or trailing fields
 * on version `00`.
 */
export function parseTraceparent(
  header: string | null | undefined,
): { traceId: string; parentId: string; sampled: boolean } | undefined {
  if (typeof header !== 'string' || header.length > MAX_TRACE_HEADER) return undefined;
  const match = TRACEPARENT.exec(header.trim());
  if (!match) return undefined;
  const [, version, traceId, parentId, flags, more] = match;
  if (version === 'ff' || (version === '00' && more !== undefined)) return undefined;
  if (/^0+$/.test(traceId!) || /^0+$/.test(parentId!)) return undefined;
  return {
    traceId: traceId!,
    parentId: parentId!,
    sampled: (Number.parseInt(flags!, 16) & 1) === 1,
  };
}

function randomHex(bytes: number): string {
  let hex = '';
  for (const byte of crypto.getRandomValues(new Uint8Array(bytes))) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

export interface TraceContextOptions {
  /**
   * Continue the trace named by the caller's `traceparent`. Leave off unless a trusted proxy or
   * service sets the header: callers could otherwise choose the trace IDs in your logs and join
   * their requests to other traces. Without it every request starts a trace of its own.
   */
  trustInbound?: boolean;
}

/**
 * Gives each request a place in a distributed trace and exposes it as the `trace` var. Send
 * `c.get('trace').traceparent` as the `traceparent` header on the calls the request makes, and
 * the services behind this one log the same trace ID.
 */
export function traceContext(
  options: TraceContextOptions = {},
): Middleware<{ vars: { trace: TraceContext } }> {
  const trust = options.trustInbound ?? false;
  if (typeof trust !== 'boolean')
    throw new TypeError('traceContext trustInbound must be a boolean');
  return (c, next) => {
    const inbound = trust ? parseTraceparent(c.header('traceparent')) : undefined;
    const traceId = inbound?.traceId ?? randomHex(16);
    const spanId = randomHex(8);
    const sampled = inbound?.sampled ?? false;
    // A state is passed on only with the trace it belongs to, and only if a header can carry it.
    const state = inbound ? c.header('tracestate') : null;
    c.set('trace', {
      traceId,
      spanId,
      parentId: inbound?.parentId,
      sampled,
      traceparent: `00-${traceId}-${spanId}-${sampled ? '01' : '00'}`,
      tracestate:
        state !== null && state.length <= MAX_TRACE_HEADER && /^[\x20-\x7e]+$/.test(state)
          ? state
          : undefined,
    });
    return next();
  };
}

/** The subset of a logger the access log needs; `@edgetime/log` satisfies it. */
export interface AccessLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface AccessLogOptions {
  logger: AccessLogger;
  /** Extra fields for each record, read from the request, such as a trace header. */
  fields?: (request: Request) => Record<string, unknown> | undefined;
}

/**
 * Writes one record per request with method, path, status and duration, and the request and
 * trace IDs when `requestId()` and `traceContext()` ran first. The query string is left out
 * because it often carries secrets. 5xx responses log at `error` with the failure attached, 4xx
 * at `warn`.
 */
export function accessLog(
  options: AccessLogOptions,
): Middleware<{ vars: { requestId?: string; trace?: { traceId: string } } }> {
  const { logger } = options;
  for (const method of ['info', 'warn', 'error'] as const) {
    if (typeof logger?.[method] !== 'function') {
      throw new TypeError(`accessLog needs a logger with a ${method} method`);
    }
  }
  if (options.fields !== undefined && typeof options.fields !== 'function') {
    throw new TypeError('accessLog fields must be a function');
  }
  return async (c, next) => {
    const started = Date.now();
    const response = await next();
    let extra: Record<string, unknown> | undefined;
    try {
      const fields = options.fields?.(c.req);
      if (typeof fields === 'object' && fields !== null) {
        // A promise is not a set of fields; its rejection must not go unhandled either.
        if (typeof (fields as { then?: unknown }).then === 'function') {
          Promise.resolve(fields).catch(() => {});
        } else extra = fields;
      }
    } catch (error) {
      extra = { fieldsError: error };
    }
    const record: Record<string, unknown> = {
      ...extra,
      method: c.req.method,
      path: c.path,
      status: response.status,
      durationMs: Date.now() - started,
    };
    const id = c.get('requestId');
    if (id !== undefined) record.requestId = id;
    const trace = c.get('trace');
    if (trace !== undefined) record.traceId = trace.traceId;
    // The handler has already done its work; a failing logger must not replace its response.
    quiet(() => {
      if (response.status >= 500) {
        if (c.error !== undefined) record.error = c.error;
        return logger.error('request failed', record);
      }
      if (response.status >= 400) return logger.warn('request rejected', record);
      return logger.info('request', record);
    });
    return response;
  };
}
