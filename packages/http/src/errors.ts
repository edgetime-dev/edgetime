const PROBLEM_TYPE = 'application/problem+json; charset=utf-8';

const TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  406: 'Not Acceptable',
  408: 'Request Timeout',
  409: 'Conflict',
  410: 'Gone',
  412: 'Precondition Failed',
  413: 'Content Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Content',
  428: 'Precondition Required',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

export function statusTitle(status: number): string {
  return TITLES[status] ?? (status >= 500 ? 'Server Error' : 'Request Failed');
}

/** An RFC 9457 problem document. Extension members sit beside the standard ones. */
export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail?: string;
  instance?: string;
  [extension: string]: unknown;
}

export interface HttpErrorOptions {
  /** Human-readable explanation for this occurrence. It is sent to the client. */
  detail?: string;
  /** A URI identifying the problem type. Defaults to `about:blank`. */
  type?: string;
  /** Short summary of the problem type. Defaults to the status text. */
  title?: string;
  /** Headers to send with the response, such as `WWW-Authenticate` or `Retry-After`. */
  headers?: Record<string, string>;
  /** Extra members merged into the problem document. */
  extensions?: Record<string, unknown>;
  /** The underlying failure. It is kept for logging and never sent to the client. */
  cause?: unknown;
}

/** An error that knows which HTTP response it should become. */
export class HttpError extends Error {
  readonly status: number;
  readonly title: string;
  readonly type: string;
  readonly detail: string | undefined;
  readonly headers: Record<string, string> | undefined;
  readonly extensions: Record<string, unknown> | undefined;

  constructor(status: number, options: HttpErrorOptions | string = {}) {
    if (!Number.isInteger(status) || status < 400 || status > 599) {
      throw new RangeError(
        `HttpError status must be an integer from 400 to 599, received ${status}`,
      );
    }
    const opts = typeof options === 'string' ? { detail: options } : options;
    const title = opts.title ?? statusTitle(status);
    super(opts.detail ?? title, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'HttpError';
    this.status = status;
    this.title = title;
    this.type = opts.type ?? 'about:blank';
    this.detail = opts.detail;
    this.headers = opts.headers;
    this.extensions = opts.extensions;
  }

  toProblem(): ProblemDetails {
    const problem: ProblemDetails = {
      ...this.extensions,
      type: this.type,
      title: this.title,
      status: this.status,
    };
    if (this.detail !== undefined) problem.detail = this.detail;
    return problem;
  }

  toResponse(): Response {
    return problemResponse(this.toProblem(), this.headers);
  }
}

export function problemResponse(
  problem: ProblemDetails,
  headers?: Record<string, string>,
): Response {
  const merged = new Headers(headers);
  merged.set('content-type', PROBLEM_TYPE);
  return new Response(JSON.stringify(problem), { status: problem.status, headers: merged });
}

export interface ErrorHandlerOptions<C> {
  /**
   * Called for every failure that becomes a 5xx response, which is where unexpected errors land.
   * Log here; the client only ever sees a generic message for these.
   */
  report?: (error: unknown, c: C) => void;
  /** Members added to every problem document, such as a request ID for support. */
  extensions?: (c: C) => Record<string, unknown> | undefined;
  /**
   * Replaces the response body. It receives the problem document and returns the value to send
   * as `application/json`, for services whose clients expect another error shape. The status and
   * headers are unchanged.
   */
  body?: (problem: ProblemDetails, c: C) => unknown;
  /**
   * The status for an error that names none. Defaults to 500; use 503 where an unexpected failure
   * means a dependency was unreachable and the client should retry.
   */
  unexpectedStatus?: 500 | 503;
  /**
   * Translates an application's own error types into an {@link HttpError} before rendering, for
   * instance a validation library's error into a 422. Return `undefined` to leave an error to
   * the default handling. `report` still receives the original error.
   */
  map?: (error: unknown, c: C) => HttpError | undefined;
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

/** `Error`, with the stack-trace limit that V8 and JavaScriptCore expose on it. */
const TracedError = Error as ErrorConstructor & { stackTraceLimit?: number | undefined };

/**
 * Builds an error without recording a stack trace. The error handler wraps every failure it did
 * not create, a 404 included, in an {@link HttpError} that only shapes the response: the trace
 * worth having is the original's, which is kept as the cause, and recording another would make
 * each miss several times dearer.
 */
function untraced<T>(build: () => T): T {
  const { stackTraceLimit } = TracedError;
  if (typeof stackTraceLimit !== 'number') return build();
  try {
    TracedError.stackTraceLimit = 0;
  } catch {
    // A runtime that froze it keeps its traces.
    return build();
  }
  try {
    return build();
  } finally {
    TracedError.stackTraceLimit = stackTraceLimit;
  }
}

const FOREIGN_HEADERS = ['allow', 'retry-after', 'www-authenticate'];

/**
 * The headers worth keeping from an error this package did not create. Client libraries attach
 * the whole upstream response to their errors; passing that on would leak cookies and send a
 * wrong `Content-Length`.
 */
function safeHeaders(headers: unknown): Record<string, string> | undefined {
  if (typeof headers !== 'object' || headers === null) return undefined;
  const get =
    headers instanceof Headers
      ? (name: string) => headers.get(name)
      : (name: string) => {
          for (const [key, value] of Object.entries(headers)) {
            if (key.toLowerCase() === name) return typeof value === 'string' ? value : null;
          }
          return null;
        };
  let kept: Record<string, string> | undefined;
  for (const name of FOREIGN_HEADERS) {
    const value = get(name);
    if (value !== null) {
      kept ??= {};
      kept[name] = value;
    }
  }
  return kept;
}

/**
 * Builds an error handler that answers with problem details. {@link HttpError} keeps its own
 * shape. Any other error carrying a 4xx or 5xx `status` (such as the router's 404 and 405) keeps
 * that status but not its message, and of its `headers` only `Allow`, `Retry-After` and
 * `WWW-Authenticate`, and everything else becomes an opaque 500.
 * Responses are marked `Cache-Control: no-store` unless the error sets its own.
 */
export function errorHandler<C = unknown>(
  options: ErrorHandlerOptions<C> = {},
): (error: unknown, c: C) => Response {
  const unexpected = options.unexpectedStatus ?? 500;
  if (unexpected !== 500 && unexpected !== 503) {
    throw new RangeError('unexpectedStatus must be 500 or 503');
  }
  for (const name of ['report', 'extensions', 'body', 'map'] as const) {
    if (options[name] !== undefined && typeof options[name] !== 'function') {
      throw new TypeError(`errorHandler ${name} must be a function`);
    }
  }
  return (error, c) => {
    // A failing callback must not cost the response its status and headers. One that returns a
    // promise where a value is expected is ignored the same way.
    const attempt = quiet;
    const members = attempt(() => options.extensions?.(c));
    const extra =
      typeof members === 'object' && members !== null && !Array.isArray(members)
        ? members
        : undefined;
    let http: HttpError;
    const candidate = error instanceof HttpError ? error : attempt(() => options.map?.(error, c));
    const mapped = candidate instanceof HttpError ? candidate : undefined;
    if (mapped) {
      http = mapped;
    } else {
      const shaped = (typeof error === 'object' && error !== null ? error : {}) as {
        status?: unknown;
        message?: unknown;
        headers?: unknown;
      };
      const known =
        typeof shaped.status === 'number' &&
        Number.isInteger(shaped.status) &&
        shaped.status >= 400 &&
        shaped.status <= 599;
      const init: HttpErrorOptions = { cause: error };
      if (known) {
        const headers = safeHeaders(shaped.headers);
        if (headers) init.headers = headers;
      }
      const status = known ? (shaped.status as number) : unexpected;
      http = untraced(() => new HttpError(status, init));
    }
    if (http.status >= 500) attempt(() => options.report?.(error, c));
    const problem = { ...extra, ...http.toProblem() };
    // A header value the platform refuses is dropped with the rest, not allowed to cost the status.
    const headers = attempt(() => new Headers(http.headers)) ?? new Headers();
    if (!headers.has('cache-control')) headers.set('cache-control', 'no-store');
    let custom: string | undefined;
    if (options.body) {
      const render = options.body;
      const rendered = attempt(() => render(problem, c));
      if (rendered !== undefined) custom = attempt(() => JSON.stringify(rendered));
    }
    if (custom === undefined) {
      headers.set('content-type', PROBLEM_TYPE);
      // Extension members that cannot be serialized are left out.
      const text =
        attempt(() => JSON.stringify(problem)) ??
        JSON.stringify({ type: http.type, title: http.title, status: http.status });
      return new Response(text, { status: http.status, headers });
    }
    headers.set('content-type', 'application/json; charset=utf-8');
    return new Response(custom, { status: http.status, headers });
  };
}
