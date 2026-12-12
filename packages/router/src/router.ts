import { Context } from './context.ts';
import type {
  AppTypes,
  CtxOf,
  EnvOf,
  ErrorHandler,
  ExecutionContextLike,
  Middleware,
  PathParams,
  VarsOf,
} from './types.ts';

/** `Error`, with the stack-trace limit that V8 and JavaScriptCore expose on it. */
const TracedError = Error as ErrorConstructor & { stackTraceLimit?: number | undefined };

/**
 * Raised by the router itself for unmatched paths (404) and unmatched methods (405). It carries
 * no stack trace: it always comes from the router's own matching, and recording a trace would
 * make every miss several times dearer than a hit.
 */
export class RouteError extends Error {
  readonly status: 404 | 405;
  readonly headers: Record<string, string> | undefined;

  constructor(status: 404 | 405, headers?: Record<string, string>) {
    const { stackTraceLimit } = TracedError;
    let limited = false;
    if (typeof stackTraceLimit === 'number') {
      try {
        // Restored before anything else runs. A runtime that froze it keeps its traces.
        TracedError.stackTraceLimit = 0;
        limited = true;
      } catch {
        // Nothing to restore.
      }
    }
    try {
      super(status === 404 ? 'Not Found' : 'Method Not Allowed');
    } finally {
      if (limited) TracedError.stackTraceLimit = stackTraceLimit;
    }
    this.name = 'RouteError';
    this.status = status;
    this.headers = headers;
  }
}

interface Route {
  readonly handlers: Middleware<never, never>[];
  /** Parameter names in the order their segments appear in the pattern. */
  readonly names: string[];
}

/** Method to route; `*` holds a route registered with `all()`. */
type Endpoint = Map<string, Route>;

interface Node {
  /** Children keyed by literal segment. */
  literal: Map<string, Node> | undefined;
  /** The child reached by a `:param` segment. */
  param: Node | undefined;
  /** Routes ending in `*` at this depth. */
  wildcard: Endpoint | undefined;
  /** Routes ending exactly here. */
  endpoint: Endpoint | undefined;
}

interface Scoped {
  readonly prefix: string;
  readonly fn: Middleware<never, never>;
}

interface Registered {
  readonly method: string;
  readonly path: string;
  readonly handlers: Middleware<never, never>[];
}

const SLASH = 47;
const DOT = 46;
const QUERY = 63;
const HASH = 35;

/** An HTTP method name: a token, in the grammar's sense. */
const METHOD = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Refuses anything that is not a function where a handler belongs, such as a `flag && step`. */
export function assertHandlers(what: string, handlers: readonly unknown[]): void {
  for (const handler of handlers) {
    if (typeof handler !== 'function') {
      throw new TypeError(
        `${what} must be a function, received ${handler === null ? 'null' : typeof handler}`,
      );
    }
  }
}

const NOOP_CTX: ExecutionContextLike = {
  waitUntil(promise) {
    promise.catch(() => {});
  },
};

function newNode(): Node {
  return { literal: undefined, param: undefined, wildcard: undefined, endpoint: undefined };
}

/**
 * Where the authority of an absolute URL starts, or -1 when the string has no scheme. A `://`
 * that appears after the path, query or fragment has begun is not a scheme separator.
 */
export function authorityStart(url: string): number {
  const scheme = url.indexOf('://');
  if (scheme <= 0) return -1;
  for (let i = 0; i < scheme; i++) {
    const code = url.charCodeAt(i);
    if (code === SLASH || code === QUERY || code === HASH) return -1;
  }
  return scheme + 3;
}

/**
 * Extracts the path from a URL without allocating a `URL`. It is meant for `request.url`; it does
 * not validate or normalise arbitrary input. Most runtimes have resolved `.` and `..` segments by
 * then, but not all do, so the router refuses a path that still has one.
 */
export function pathOf(url: string): string {
  const authority = authorityStart(url);
  const start = url.indexOf('/', authority === -1 ? 0 : authority);
  if (start === -1) return '/';
  let end = start;
  for (; end < url.length; end++) {
    const code = url.charCodeAt(end);
    if (code === QUERY || code === HASH) break;
  }
  return url.slice(start, end);
}

/**
 * Memoizes a value built from the environment, once per environment object. Use it for clients
 * and verifiers whose settings come from bindings: the runtime hands every request in an isolate
 * the same `env`, so the value is built once and reused without any module-level request state.
 */
export function perEnv<E, V>(build: (env: E) => V): (env: E) => V {
  const built = new WeakMap<object, V>();
  // A runtime that passes no environment object gets a single slot instead.
  let bare: { env: E; value: V } | undefined;
  return (env) => {
    if (typeof env !== 'object' || env === null) {
      if (!bare || bare.env !== env) bare = { env, value: build(env) };
      return bare.value;
    }
    let value = built.get(env);
    if (value === undefined) {
      value = build(env);
      built.set(env, value);
    }
    return value;
  };
}

/**
 * Spells a registered path the way the URL parser spells a request path, so `/café` matches a
 * request that arrives as `/caf%C3%A9`.
 */
function canonical(path: string, original: string): string {
  if (/[?#\\]/.test(path)) {
    throw new TypeError(`Path must not contain "?", "#" or a backslash: ${original}`);
  }
  // Only characters the URL parser would escape need the parser; the common case skips it.
  const spelled = /^[A-Za-z0-9\-._~!$&'()*+,;=:@/%]*$/.test(path)
    ? path
    : new URL(path, 'http://x').pathname;
  return normalizePath(spelled);
}

function normalizePattern(path: string): string {
  if (path === '' || path === '/') return '/';
  if (path.charCodeAt(0) !== SLASH) throw new TypeError(`Route path must start with "/": ${path}`);
  const spelled = canonical(path, path);
  return spelled.charCodeAt(spelled.length - 1) === SLASH ? spelled.slice(0, -1) : spelled;
}

function normalizePrefix(prefix: string): string {
  let p = prefix;
  if (p.endsWith('/*')) p = p.slice(0, -2);
  else if (p === '*') p = '';
  if (p.endsWith('/')) p = p.slice(0, -1);
  if (p !== '' && p.charCodeAt(0) !== SLASH) {
    throw new TypeError(`Middleware prefix must start with "/": ${prefix}`);
  }
  if (p.includes(':') || p.includes('*')) {
    throw new TypeError(`Middleware prefix must be a literal path: ${prefix}`);
  }
  return p === '' ? p : canonical(p, prefix);
}

function underPrefix(path: string, prefix: string): boolean {
  if (prefix === '') return true;
  if (!path.startsWith(prefix)) return false;
  return path.length === prefix.length || path.charCodeAt(prefix.length) === SLASH;
}

const HEX = '0123456789ABCDEF';

function hexValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  const lower = code | 32;
  return lower >= 97 && lower <= 102 ? lower - 87 : -1;
}

/**
 * Gives equivalent paths one spelling, so routes and prefix middleware cannot be sidestepped by
 * percent-encoding a character that needs no encoding: `/%61dmin` becomes `/admin`. Escapes of
 * unreserved characters are decoded and the rest are upper-cased. An encoded `/` stays encoded,
 * so it never creates a segment. A `%` that does not start an escape becomes `%25`, which keeps
 * the result stable: a decoded character can never join a stray `%` to form a new escape.
 */
export function normalizePath(path: string): string {
  if (!path.includes('%')) return path;
  let out = '';
  let from = 0;
  for (let i = path.indexOf('%'); i !== -1; i = path.indexOf('%', i + 1)) {
    const high = hexValue(path.charCodeAt(i + 1));
    const low = hexValue(path.charCodeAt(i + 2));
    if (high === -1 || low === -1) {
      out += `${path.slice(from, i)}%25`;
      from = i + 1;
      continue;
    }
    const code = high * 16 + low;
    const unreserved =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 45 ||
      code === 46 ||
      code === 95 ||
      code === 126;
    out += path.slice(from, i);
    out += unreserved ? String.fromCharCode(code) : `%${HEX[high]}${HEX[low]}`;
    from = i + 3;
  }
  return out + path.slice(from);
}

/**
 * Whether a path still has a `.` or `..` segment. A URL parser resolves them, so a path that
 * reaches the router with one came from a runtime that passes the request target through as
 * sent. Matching it segment by segment would let `/public/../admin` pass for a path under
 * `/public`, so it matches nothing.
 */
function hasDotSegment(path: string): boolean {
  for (let i = path.indexOf('/.'); i !== -1; i = path.indexOf('/.', i + 1)) {
    let end = i + 2;
    if (path.charCodeAt(end) === DOT) end++;
    if (end === path.length || path.charCodeAt(end) === SLASH) return true;
  }
  return false;
}

function decode(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Whether a parameter could step outside the place it names when used as a file or storage key:
 * a backslash or a NUL, and, in a value that decoding changed, an encoded `/` in a `:name` or a
 * `.` or `..` segment. A value that needed no decoding cannot hold the last two: a `/` ends a
 * segment, and a path with a dot segment matches no route.
 */
function unsafeParam(value: string, wildcard: boolean, decoded: boolean): boolean {
  if (value.includes('\\') || value.includes('\0')) return true;
  if (!decoded) return false;
  if (!wildcard) return value.includes('/') || value === '.' || value === '..';
  for (const segment of value.split('/')) {
    if (segment === '.' || segment === '..') return true;
  }
  return false;
}

function pick(endpoint: Endpoint, method: string): Route | undefined {
  return (
    endpoint.get(method) ??
    (method === 'HEAD' ? endpoint.get('GET') : undefined) ??
    endpoint.get('*')
  );
}

/**
 * A unit of routes, middleware and providers that installs itself on a router: the way to package
 * a feature so an application adds it in one line. It gets the same public methods an
 * application has and nothing more.
 */
export type Extension<T extends AppTypes = AppTypes> = (router: Router<T>) => void;

export interface RouterOptions {
  /**
   * Refuses, with 404, a request whose decoded parameter holds an encoded `/` (in a `:name`), a
   * `.` or `..` segment, a backslash or a NUL, so a parameter used as a key cannot name a path
   * outside its place. Defaults to `true`. Set `false` for routes whose parameters legitimately
   * carry encoded slashes, and validate them yourself. The setting of the router that serves the
   * request applies, including to routes it mounted.
   */
  strictParams?: boolean;
}

/**
 * `unknown` when an application of type `T` has the `env` and `vars` an extension written for `X`
 * asks for, and `never` otherwise, which makes the extension unassignable.
 */
type Fits<T extends AppTypes, X extends AppTypes> = [EnvOf<T>] extends [EnvOf<X>]
  ? [VarsOf<T>] extends [VarsOf<X>]
    ? unknown
    : never
  : never;

/**
 * A request router with a middleware pipeline. It depends only on the Fetch API, so the same
 * instance serves any runtime that has one.
 *
 * Literal routes resolve with one map lookup. Parameterised routes walk a segment trie, preferring
 * literal segments over `:param` over a trailing `*`, and backtrack when a branch has no route for
 * the method.
 */
export class Router<T extends AppTypes = AppTypes> {
  #root: Node = newNode();
  #literals: Map<string, Endpoint> = new Map();
  #middleware: Scoped[] = [];
  #routes: Registered[] = [];
  #onError: ErrorHandler<T> | undefined;
  /** Async extensions that were refused and have not finished yet. */
  #closed = 0;
  readonly #strictParams: boolean;

  constructor(options: RouterOptions = {}) {
    const strict = options.strictParams ?? true;
    if (typeof strict !== 'boolean') throw new TypeError('strictParams must be a boolean');
    this.#strictParams = strict;
  }

  /**
   * Handles a request. It is bound, so `export default { fetch: router.fetch }` and
   * `export default router` both work. It never rejects: failures become responses.
   */
  readonly fetch = async (request: Request, env?: EnvOf<T>, ctx?: CtxOf<T>): Promise<Response> => {
    const c = new Context<T>(
      request,
      env as EnvOf<T>,
      (ctx ?? NOOP_CTX) as CtxOf<T>,
      normalizePath(pathOf(request.url)),
    );
    const response = await this.#dispatch(c);
    if (request.method !== 'HEAD' || response.body === null) return response;
    // Release whatever was producing the body, such as an upstream response.
    response.body.cancel().catch(() => {});
    return new Response(null, response);
  };

  /** Lists registered routes in order, including routes copied by mount(). */
  *routes(): IterableIterator<{ method: string; path: string }> {
    for (const { method, path } of this.#routes) yield { method, path };
  }

  get<P extends string>(path: P, ...handlers: Middleware<T, PathParams<P>>[]): this {
    return this.on('GET', path, ...handlers);
  }

  post<P extends string>(path: P, ...handlers: Middleware<T, PathParams<P>>[]): this {
    return this.on('POST', path, ...handlers);
  }

  put<P extends string>(path: P, ...handlers: Middleware<T, PathParams<P>>[]): this {
    return this.on('PUT', path, ...handlers);
  }

  patch<P extends string>(path: P, ...handlers: Middleware<T, PathParams<P>>[]): this {
    return this.on('PATCH', path, ...handlers);
  }

  delete<P extends string>(path: P, ...handlers: Middleware<T, PathParams<P>>[]): this {
    return this.on('DELETE', path, ...handlers);
  }

  /** Registers handlers for every method. A method-specific route on the same path wins. */
  all<P extends string>(path: P, ...handlers: Middleware<T, PathParams<P>>[]): this {
    return this.on('*', path, ...handlers);
  }

  on<P extends string>(method: string, path: P, ...handlers: Middleware<T, PathParams<P>>[]): this {
    this.#assertOpen();
    if (handlers.length === 0) throw new TypeError(`Route ${method} ${path} has no handler`);
    if (typeof method !== 'string' || !METHOD.test(method)) {
      throw new TypeError(`Invalid HTTP method: ${String(method)}`);
    }
    assertHandlers(`A handler for ${method} ${path}`, handlers);
    this.#add(method.toUpperCase(), path, handlers as Middleware<never, never>[]);
    return this;
  }

  /**
   * Adds middleware for every request, or for requests under a literal path prefix. Middleware
   * runs in registration order and also wraps 404 and 405 responses, whichever routes were
   * registered first.
   */
  use(...middleware: Middleware<T>[]): this;
  use(prefix: string, ...middleware: Middleware<T>[]): this;
  use(first: string | Middleware<T>, ...rest: Middleware<T>[]): this {
    const prefix = typeof first === 'string' ? normalizePrefix(first) : '';
    this.#assertOpen();
    const fns = typeof first === 'string' ? rest : [first, ...rest];
    assertHandlers('Middleware', fns);
    for (const fn of fns) this.#middleware.push({ prefix, fn: fn as Middleware<never, never> });
    return this;
  }

  /**
   * Copies another router's routes and middleware under a prefix. The child's middleware stays
   * scoped to the prefix; its error handler is not carried over.
   */
  mount<C extends AppTypes>(prefix: string, child: Router<C>): this {
    this.#assertOpen();
    if (!(child instanceof Router)) throw new TypeError('mount() takes a Router');
    if ((child as unknown) === this) throw new TypeError('A router cannot be mounted on itself');
    const base = normalizePrefix(prefix);
    this.#atomic(() => {
      for (const { prefix: scope, fn } of child.#middleware) {
        this.#middleware.push({ prefix: base + scope, fn });
      }
      for (const { method, path, handlers } of child.#routes) {
        this.#add(method, path === '/' ? base || '/' : base + path, handlers);
      }
    });
    return this;
  }

  /**
   * Installs extensions in order. An extension registers synchronously; one that returns a
   * promise is refused, because routes added after the first request would be a race.
   */
  extend<X extends AppTypes = T>(...extensions: (Extension<X> & Fits<T, X>)[]): this {
    this.#assertOpen();
    assertHandlers('An extension', extensions);
    for (const extension of extensions) {
      this.#atomic(() => {
        const result: unknown = (extension as unknown as Extension<T>)(this);
        // Returning the router, as `(router) => router.get(...)` does, is as good as nothing.
        if (result !== undefined && result !== this) {
          if (typeof (result as { then?: unknown } | null)?.then === 'function') {
            // The extension is still running. Until it finishes, registration is refused, so
            // what it does after its first `await` cannot add routes behind the rollback. Its
            // own failure, including that refusal, must not become an unhandled rejection.
            this.#closed++;
            const reopen = (): void => {
              this.#closed--;
            };
            Promise.resolve(result).then(reopen, reopen);
          }
          throw new TypeError('An extension must register synchronously and return nothing');
        }
      });
    }
    return this;
  }

  #assertOpen(): void {
    if (this.#closed > 0) {
      throw new TypeError('Registration is refused while a rejected async extension is running');
    }
  }

  /**
   * Runs a change that registers several things, and undoes all of it if it throws, so a failed
   * extension or mount never leaves the router half-configured.
   */
  #atomic(change: () => void): void {
    const middleware = this.#middleware.length;
    const routes = this.#routes.length;
    const onError = this.#onError;
    try {
      change();
    } catch (error) {
      this.#middleware.length = middleware;
      this.#onError = onError;
      if (this.#routes.length > routes) {
        const kept = this.#routes.slice(0, routes);
        this.#root = newNode();
        this.#literals = new Map();
        this.#routes = [];
        for (const route of kept) this.#add(route.method, route.path, route.handlers);
      }
      throw error;
    }
  }

  /**
   * Turns anything thrown, including the router's own {@link RouteError}, into a response. The
   * response still passes through the middleware outside the point of failure.
   */
  onError(handler: ErrorHandler<T>): this {
    this.#assertOpen();
    if (typeof handler !== 'function') throw new TypeError('The error handler must be a function');
    this.#onError = handler;
    return this;
  }

  #add(method: string, rawPath: string, handlers: Middleware<never, never>[]): void {
    const path = normalizePattern(rawPath);
    const names: string[] = [];
    const route: Route = { handlers, names };
    const segments = path === '/' ? [] : path.slice(1).split('/');
    let node = this.#root;
    let endpoint: Endpoint | undefined;

    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i]!;
      if (segment === '*') {
        if (i !== segments.length - 1) throw new TypeError(`"*" must end the path: ${rawPath}`);
        names.push('*');
        node.wildcard ??= new Map();
        endpoint = node.wildcard;
        break;
      }
      if (segment.charCodeAt(0) === 58) {
        const name = segment.slice(1);
        if (name === '' || names.includes(name)) {
          throw new TypeError(`Invalid or repeated parameter in path: ${rawPath}`);
        }
        names.push(name);
        node.param ??= newNode();
        node = node.param;
        continue;
      }
      node.literal ??= new Map();
      let child = node.literal.get(segment);
      if (!child) {
        child = newNode();
        node.literal.set(segment, child);
      }
      node = child;
    }

    if (!endpoint) {
      node.endpoint ??= new Map();
      endpoint = node.endpoint;
      if (names.length === 0) this.#literals.set(path, endpoint);
    }
    if (endpoint.has(method)) throw new TypeError(`Duplicate route: ${method} ${path}`);
    endpoint.set(method, route);
    this.#routes.push({ method, path, handlers });
  }

  #dispatch(c: Context<T>): Promise<Response> {
    const method = c.req.method;
    let path = c.path;
    if (path.length > 1 && path.charCodeAt(path.length - 1) === SLASH) path = path.slice(0, -1);

    const stack: Middleware<never, never>[] = [];
    for (const scoped of this.#middleware) {
      if (underPrefix(path, scoped.prefix)) stack.push(scoped.fn);
    }

    // A literal route is one lookup; only a miss there pays for the walk and its bookkeeping.
    // A path with a dot segment is looked up nowhere, and so ends as a 404.
    const dotted = hasDotSegment(path);
    const literal = dotted ? undefined : this.#literals.get(path);
    let route = literal && pick(literal, method);
    let values = NO_VALUES;
    let allowed: Set<string> | undefined;
    if (!route && !dotted) {
      values = [];
      allowed = new Set();
      route = search(
        this.#root,
        path === '/' ? [] : path.slice(1).split('/'),
        0,
        method,
        values,
        allowed,
      );
    }

    if (route) {
      let unsafe = false;
      if (values.length > 0) {
        const params: Record<string, string> = {};
        for (let i = 0; i < values.length; i++) {
          const name = route.names[i]!;
          const raw = values[i]!;
          const value = decode(raw);
          if (this.#strictParams && unsafeParam(value, name === '*', value !== raw)) {
            unsafe = true;
          }
          params[name] = value;
        }
        c.params = params;
      }
      if (unsafe) {
        stack.push(() => this.#fail(new RouteError(404), c));
      } else {
        for (const handler of route.handlers) stack.push(handler);
      }
    } else {
      const known = allowed ?? new Set<string>();
      // Answered directly rather than thrown: the outcome is the same, without unwinding.
      stack.push(() => {
        const answer = unmatched(method, literal, known);
        return answer instanceof Response ? answer : this.#fail(answer, c);
      });
    }

    const handlers = stack as unknown as Middleware<T>[];
    const run = async (index: number): Promise<Response> => {
      try {
        const handler = handlers[index];
        if (!handler) return await this.#fail(new RouteError(404), c);
        let advanced = false;
        const response = await handler(c, () => {
          if (advanced) throw new Error('next() was called more than once');
          advanced = true;
          return run(index + 1);
        });
        if (!(response instanceof Response)) {
          throw new TypeError('A handler finished without a Response');
        }
        return response;
      } catch (error) {
        return this.#fail(error, c);
      }
    };
    return run(0);
  }

  async #fail(error: unknown, c: Context<T>): Promise<Response> {
    c.error = error;
    if (this.#onError) {
      try {
        const response: unknown = await this.#onError(error, c);
        if (response instanceof Response) return response;
      } catch {
        // A handler that fails must not turn a 401 or a 404 into a 500: answer for the original.
      }
    }
    return defaultErrorResponse(error);
  }
}

/** Shared by every request with no parameters; nothing ever adds to it. */
const NO_VALUES: string[] = [];

function search(
  node: Node,
  segments: string[],
  index: number,
  method: string,
  values: string[],
  allowed: Set<string>,
): Route | undefined {
  if (index === segments.length) {
    if (node.endpoint) {
      const route = pick(node.endpoint, method);
      if (route) return route;
      for (const m of node.endpoint.keys()) allowed.add(m);
    }
    // "/files/*" also serves "/files", with an empty remainder.
    return wildcard(node, '', method, values, allowed);
  }

  const segment = segments[index]!;
  const literal = node.literal?.get(segment);
  if (literal) {
    const route = search(literal, segments, index + 1, method, values, allowed);
    if (route) return route;
  }
  if (node.param && segment !== '') {
    values.push(segment);
    const route = search(node.param, segments, index + 1, method, values, allowed);
    if (route) return route;
    values.pop();
  }
  // Joined only when there is a wildcard to receive it.
  if (!node.wildcard) return undefined;
  return wildcard(node, segments.slice(index).join('/'), method, values, allowed);
}

function wildcard(
  node: Node,
  rest: string,
  method: string,
  values: string[],
  allowed: Set<string>,
): Route | undefined {
  if (!node.wildcard) return undefined;
  const route = pick(node.wildcard, method);
  if (route) {
    values.push(rest);
    return route;
  }
  for (const m of node.wildcard.keys()) allowed.add(m);
  return undefined;
}

/** The answer for a request no route took: the `OPTIONS` response, or the error to fail with. */
function unmatched(
  method: string,
  literal: Endpoint | undefined,
  allowed: Set<string>,
): Response | RouteError {
  if (literal) for (const m of literal.keys()) allowed.add(m);
  if (allowed.size === 0) return new RouteError(404);
  if (allowed.has('GET')) allowed.add('HEAD');
  allowed.add('OPTIONS');
  const allow = [...allowed].sort().join(', ');
  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: { allow } });
  return new RouteError(405, { allow });
}

/**
 * The fallback when no error handler is set, or when it throws. It honours a `toResponse()` method
 * and a 4xx `status` on the error, and otherwise answers 500. An error's message is never sent,
 * except the router's own `Not Found` and `Method Not Allowed`.
 */
export function defaultErrorResponse(error: unknown): Response {
  try {
    const response = describedResponse(error);
    if (response) return response;
  } catch {
    // An error whose own properties throw when read gets the plain 500 as well.
  }
  return new Response('Internal Server Error', {
    status: 500,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}

function describedResponse(error: unknown): Response | undefined {
  if (typeof error === 'object' && error !== null) {
    const shaped = error as {
      toResponse?: () => unknown;
      status?: unknown;
      headers?: Record<string, string>;
      message?: unknown;
    };
    if (typeof shaped.toResponse === 'function') {
      try {
        const response = shaped.toResponse();
        if (response instanceof Response) return response;
      } catch {
        // Fall through to the generic response.
      }
    }
    const { status } = shaped;
    if (typeof status === 'number' && status >= 400 && status <= 499) {
      // Only the router's own messages are known to be safe to show.
      if (error instanceof RouteError) {
        return new Response(error.message, {
          status,
          headers: { ...error.headers, 'content-type': 'text/plain; charset=utf-8' },
        });
      }
      return new Response('Request failed', {
        status,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
  }
  return undefined;
}
