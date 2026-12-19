import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

/** The execution context handed to the handler. Failures of background work are reported. */
export interface NodeContext {
  waitUntil(promise: Promise<unknown>): void;
}

export type FetchHandler<E> = (
  request: Request,
  env: E,
  ctx: NodeContext,
) => Response | Promise<Response>;

export interface ListenerOptions<E> {
  /** Passed to the handler as its environment: configuration and the adapters it depends on. */
  env: E;
  /**
   * The public origin, such as `https://api.example.com`. Set it behind a proxy that terminates
   * TLS. Without it the origin comes from the connection and the `Host` header.
   */
  origin?: string;
  /** Called when the handler throws, a response cannot be sent, or background work fails. */
  onError?: (error: unknown) => void;
  /**
   * Milliseconds `waitUntil` work may take. Work still running then is reported to `onError`
   * and no longer waited for by a shutdown; it is not stopped. Defaults to no limit.
   */
  backgroundTimeout?: number;
}

const HOST = /^(?:[A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

/**
 * The path and query of a request target. A target is normally origin-form (`/path?query`). The
 * authority of an absolute-form target is dropped, so only the `Host` header or the configured
 * origin ever decides which host a request is for.
 */
function pathOfTarget(target: string): string {
  if (target.charCodeAt(0) === 47) return target;
  const url = new URL(target);
  return url.pathname + url.search;
}

/**
 * Builds a Fetch API `Request` from a Node request. The body is streamed, not buffered. Throws a
 * `TypeError` for a request whose `Host` header or target is malformed. Pass the response object
 * as well to have the request's `signal` abort when the client disconnects before the response
 * is complete.
 */
export function toRequest(
  incoming: IncomingMessage,
  origin?: string,
  outgoing?: ServerResponse,
): Request {
  const encrypted = (incoming.socket as { encrypted?: boolean }).encrypted === true;
  let base = origin;
  let host: string | undefined;
  if (base === undefined) {
    // On HTTP/2 the host is `:authority`, which is what a proxy in front routes on; a `host`
    // header sent alongside it must not override it.
    const authority = incoming.headers[':authority'];
    host =
      incoming.httpVersionMajor >= 2 && typeof authority === 'string'
        ? authority
        : (incoming.headers.host ?? 'localhost');
    if (!HOST.test(host)) throw new TypeError('Malformed Host header');
    if (incoming.httpVersionMajor < 2) {
      // Two `Host` headers leave the URL and the header disagreeing about the host.
      let hosts = 0;
      for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
        if (incoming.rawHeaders[i]!.toLowerCase() === 'host') hosts++;
      }
      if (hosts > 1) throw new TypeError('Repeated Host header');
    }
    base = `${encrypted ? 'https' : 'http'}://${host}`;
  }
  // Joined as text: resolving the target against the base would let `//other.example/` replace
  // the host.
  let end = base.length;
  while (end > 0 && base.charCodeAt(end - 1) === 47) end--;
  const url = new URL(base.slice(0, end) + pathOfTarget(incoming.url ?? '/'));
  // The URL parser rewrites some hosts, such as `0x7f000001` to `127.0.0.1`. A host that does
  // not survive parsing unchanged is refused, so the URL never names a host the client did not.
  if (host !== undefined && url.hostname !== host.replace(/:\d+$/, '').toLowerCase()) {
    throw new TypeError('Malformed Host header');
  }
  const http2 = incoming.httpVersionMajor >= 2;
  const headers = new Headers();
  const raw = incoming.rawHeaders;
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i]!;
    // HTTP/2 pseudo-headers are not valid header names in the Fetch API.
    if (name.charCodeAt(0) === 58) continue;
    // On HTTP/2 the host is `:authority`; a `host` header beside it could say something else.
    if (http2 && name.toLowerCase() === 'host') continue;
    headers.append(name, raw[i + 1]!);
  }

  const controller = new AbortController();
  const abort = (): void => controller.abort();
  incoming.once('close', () => {
    if (!incoming.complete) abort();
  });
  // An HTTP/2 stream the client reset reports itself as complete, so it is told apart by event.
  if (http2) incoming.once('aborted', abort);
  // A client that goes away while the handler is still working has also given up. On HTTP/2
  // the response only counts as finished once the stream has closed, so "ended" is the test.
  outgoing?.once('close', () => {
    if (!(http2 ? outgoing.writableEnded : outgoing.writableFinished)) abort();
  });

  const method = incoming.method ?? 'GET';
  const init: RequestInit & { duplex?: 'half' } = { method, headers, signal: controller.signal };
  if (method !== 'GET' && method !== 'HEAD') {
    init.body = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
    init.duplex = 'half';
  }
  return new Request(url, init);
}

/** Headers that describe one connection and must not be relayed; HTTP/2 rejects them outright. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
]);

/** The content codings Node's `fetch()` decodes before handing over the body. */
const DECODED = new Set(['gzip', 'x-gzip', 'deflate', 'br', 'zstd']);

/**
 * Writes a Fetch API `Response` to a Node response, streaming the body with backpressure. A body
 * that does not match its declared `Content-Length` fails the response instead of being sent.
 */
export async function sendResponse(response: Response, outgoing: ServerResponse): Promise<void> {
  outgoing.statusCode = response.status;
  // HTTP/2 has no reason phrase.
  if (response.statusText && outgoing.req.httpVersionMajor < 2) {
    outgoing.statusMessage = response.statusText;
  }
  const cookies = response.headers.getSetCookie();
  // A response that came from `fetch()` has a decoded body but still carries the upstream
  // `Content-Encoding` and `Content-Length`, which no longer describe it.
  const coding = response.headers.get('content-encoding')?.trim().toLowerCase();
  const decoded =
    response.url !== '' && response.body !== null && coding !== undefined && DECODED.has(coding);
  for (const [name, value] of response.headers) {
    if (name === 'set-cookie' || HOP_BY_HOP.has(name)) continue;
    if (decoded && (name === 'content-encoding' || name === 'content-length')) continue;
    outgoing.setHeader(name, value);
  }
  if (cookies.length > 0) outgoing.setHeader('set-cookie', cookies);

  if (!response.body) {
    // A length that promises a body which is not there would make the peer read the next
    // response as this one's body. HEAD and 304 describe a body they do not carry.
    const promised = outgoing.getHeader('content-length');
    if (
      promised !== undefined &&
      Number(promised) !== 0 &&
      outgoing.req.method !== 'HEAD' &&
      response.status !== 304
    ) {
      throw new Error('Response has a Content-Length but no body');
    }
    outgoing.end();
    return;
  }
  if (outgoing.req.method === 'HEAD') {
    // A HEAD response has no body; release whatever was producing one.
    response.body.cancel().catch(() => {});
    outgoing.end();
    return;
  }
  const declared = outgoing.getHeader('content-length');
  await writeBody(response.body, outgoing, declared === undefined ? undefined : Number(declared));
}

/** Raised when the client goes away while the body is being written. */
function prematureClose(): Error {
  return Object.assign(new Error('The client closed the connection'), {
    code: 'ERR_STREAM_PREMATURE_CLOSE',
  });
}

/** Resolves once `outgoing` can take more data, and rejects if it closes first. */
function writable(outgoing: ServerResponse): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (error?: Error): void => {
      outgoing.off('drain', drained);
      outgoing.off('close', closed);
      outgoing.off('error', done);
      if (error) reject(error);
      else resolve();
    };
    const drained = (): void => done();
    const closed = (): void => done(prematureClose());
    outgoing.on('drain', drained);
    outgoing.on('close', closed);
    outgoing.on('error', done);
  });
}

/** Stands for "not settled yet" when peeking at a read. */
const PENDING = Promise.resolve(undefined);

/**
 * Writes a body with backpressure, each chunk as soon as it arrives. When the body turns out to
 * be a single chunk, because the stream had already ended by the time it was read, the chunk goes
 * out with `end()`, so Node sends it with a `Content-Length` instead of chunked encoding. With
 * `length`, the bytes are counted on their way out: a longer body would be read by the peer as a
 * second response and a shorter one would leave it waiting.
 */
async function writeBody(
  body: ReadableStream<Uint8Array>,
  outgoing: ServerResponse,
  length: number | undefined,
): Promise<void> {
  const reader = body.getReader();
  let sent = 0;
  const count = (chunk: Uint8Array): void => {
    sent += chunk.byteLength;
    if (length !== undefined && sent > length) {
      throw new Error('Response body is longer than its Content-Length');
    }
  };
  try {
    let held: Uint8Array | undefined;
    let first = true;
    // Each read is started ahead of time. Its rejection is still seen when it is awaited; the
    // guard only keeps one that is never awaited, after a failure, from going unhandled.
    const ahead = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
      const read = reader.read();
      read.catch(() => {});
      return read;
    };
    let next = ahead();
    for (;;) {
      const { done, value } = await next;
      if (outgoing.destroyed) throw prematureClose();
      if (done) break;
      next = ahead();
      if (value.byteLength === 0) continue;
      count(value);
      if (first) {
        first = false;
        // A read that has already settled wins the race; one still waiting does not, so a
        // stream that is still producing never has its first chunk held back.
        const peek = await Promise.race([next, PENDING]);
        if (peek?.done) {
          held = value;
          break;
        }
      }
      if (!outgoing.write(value)) await writable(outgoing);
    }
    if (length !== undefined && sent !== length) {
      throw new Error('Response body is shorter than its Content-Length');
    }
    await new Promise<void>((resolve, reject) => {
      const closed = (): void => {
        outgoing.off('error', failed);
        if (outgoing.writableFinished) resolve();
        else reject(prematureClose());
      };
      const failed = (error: Error): void => {
        outgoing.off('close', closed);
        reject(error);
      };
      outgoing.once('close', closed);
      outgoing.once('error', failed);
      outgoing.end(held);
    });
  } catch (error) {
    reader.cancel(error).catch(() => {});
    throw error;
  }
}

/** How much of an unread request body is read and thrown away to keep a connection usable. */
const MAX_DISCARD = 1024 * 1024;

/** How long a connection closed over an unread body is still read from; see `lingeringClose`. */
const LINGER_MS = 2000;

/**
 * Closes a connection whose request body is still arriving, without losing the response. A socket
 * destroyed while unread bytes sit in its receive buffer makes the kernel send a reset, and a
 * reset can discard the response at the client before the client has read it: the client sees
 * a dropped connection instead of, say, a 413. So the socket is half-closed, which tells the
 * client nothing more is coming, and what the client still sends is read and dropped until it
 * closes its side or {@link LINGER_MS} pass. Only then is the socket destroyed.
 */
function lingeringClose(incoming: IncomingMessage, reader?: ReadableStreamDefaultReader): void {
  const { socket } = incoming;
  if (socket.destroyed) return;
  const timer = setTimeout(() => socket.destroy(), LINGER_MS);
  // The deadline alone must not keep the process running.
  timer.unref();
  socket.once('close', () => clearTimeout(timer));
  socket.end();
  if (!reader) return;
  // Read and dropped as it arrives, so nothing accumulates; the deadline bounds how long.
  void (async () => {
    try {
      for (;;) if ((await reader.read()).done) return;
    } catch {
      // The socket was closed, which settles it as well.
    }
  })();
}

/**
 * Deals with a request body the handler did not read to the end. Left alone, the rest of it
 * blocks the next request on the same connection. Up to {@link MAX_DISCARD} bytes are read and
 * dropped; beyond that the connection is closed.
 */
async function discardBody(request: Request, incoming: IncomingMessage): Promise<void> {
  const body = request.body;
  // An HTTP/2 stream is closed as soon as its response is sent; see `closeWhenAnswered`.
  if (incoming.httpVersionMajor >= 2) return;
  if (body === null || incoming.complete || incoming.destroyed) return;
  // Cancelling the body would stop the reading but leave the connection open and stuck, so the
  // connection is closed instead. A body the handler is still reading cannot be read here.
  if (body.locked) {
    lingeringClose(incoming);
    return;
  }
  const reader = body.getReader();
  try {
    for (let seen = 0; seen <= MAX_DISCARD; ) {
      const { done, value } = await reader.read();
      if (done) return;
      seen += value.byteLength;
    }
  } catch {
    // The client went away, which settles it as well.
    return;
  }
  if (!incoming.complete) lingeringClose(incoming, reader);
}

/**
 * On HTTP/2 a stream stays open, and its response unfinished, until the client has sent its
 * whole request. When the response is complete and the request is not, the stream is closed
 * with "no error", which tells the client to stop sending and frees the stream.
 */
function closeWhenAnswered(incoming: IncomingMessage, outgoing: ServerResponse): void {
  const { stream } = outgoing as {
    stream?: { once(event: 'finish', listener: () => void): void; close(code?: number): void };
  };
  if (incoming.httpVersionMajor < 2 || !stream) return;
  stream.once('finish', () => {
    if (!incoming.complete) stream.close(0);
  });
}

/** The origin of a configured public URL, which must be an http(s) origin and nothing more. */
function publicOrigin(origin: string): string {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new TypeError(`origin must be a URL such as https://api.example.com: ${origin}`);
  }
  const plain = url.pathname === '/' && url.search === '' && url.hash === '';
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !plain || url.username !== '') {
    throw new TypeError(`origin must be an http(s) origin without a path: ${origin}`);
  }
  return url.origin;
}

/** A Node request listener that can also report when its work has finished. */
export interface Listener {
  (incoming: IncomingMessage, outgoing: ServerResponse): void;
  /**
   * Stops connections from being reused, then waits until no request is being handled and no
   * `waitUntil` work is pending. Resolves to `true` once that happens, or `false` when `timeout`
   * milliseconds (10 000 by default) pass first. Call it after the server stops accepting
   * connections.
   */
  drain(timeout?: number): Promise<boolean>;
}

/** The longest drain or server timeout accepted: a day. */
const MAX_WAIT_MS = 86_400_000;

function assertWait(name: string, value: unknown, allowZero: boolean): void {
  const ok =
    typeof value === 'number' &&
    Number.isInteger(value) &&
    (allowZero ? value >= 0 : value > 0) &&
    value <= MAX_WAIT_MS;
  if (!ok) {
    throw new RangeError(`${name} must be a whole number of milliseconds, at most a day`);
  }
}

/** A listener drains once both requests and their background work have finished. */
class DrainTracker {
  #active = 0;
  #pending = new Set<Promise<unknown>>();
  #waiters = new Set<() => void>();
  #draining = false;
  #report: (error: unknown) => void;
  /** How long background work is waited for, in milliseconds; `undefined` for no limit. */
  #backgroundTimeout: number | undefined;

  constructor(report: (error: unknown) => void, backgroundTimeout?: number) {
    this.#report = report;
    this.#backgroundTimeout = backgroundTimeout;
  }

  get draining(): boolean {
    return this.#draining;
  }

  get #idle(): boolean {
    return this.#active === 0 && this.#pending.size === 0;
  }

  begin(): void {
    this.#active++;
  }

  finish(): void {
    this.#active--;
    this.#settle();
  }

  waitUntil(promise: Promise<unknown>): void {
    let work = Promise.resolve(promise);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = this.#backgroundTimeout;
    if (limit !== undefined) {
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Background work did not finish in ${limit} ms`)),
          limit,
        );
        // The deadline alone must not keep the process running.
        timer.unref();
      });
      work = Promise.race([work, late]);
    }
    const tracked = work.catch(this.#report).finally(() => {
      clearTimeout(timer);
      this.#pending.delete(tracked);
      this.#settle();
    });
    this.#pending.add(tracked);
  }

  #settle(): void {
    if (this.#idle) for (const wake of this.#waiters) wake();
  }

  drain(timeout = 10_000): Promise<boolean> {
    assertWait('Drain timeout', timeout, false);
    this.#draining = true;
    if (this.#idle) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const done = (drained: boolean): void => {
        clearTimeout(timer);
        this.#waiters.delete(wake);
        resolve(drained);
      };
      const wake = (): void => done(true);
      const timer = setTimeout(() => done(false), timeout);
      this.#waiters.add(wake);
    });
  }
}

/**
 * Adapts a fetch handler, such as `router.fetch`, to Node's `(request, response)` listener, for
 * `node:http`, `node:https` and the HTTP/2 compatibility API. A handler that throws is answered
 * with a plain 500.
 */
export function createListener<E>(handler: FetchHandler<E>, options: ListenerOptions<E>): Listener {
  if (typeof handler !== 'function') throw new TypeError('The handler must be a function');
  if (options.onError !== undefined && typeof options.onError !== 'function') {
    throw new TypeError('onError must be a function');
  }
  // A failing reporter must not take the server down, whether it throws or, being async,
  // rejects: an unhandled rejection ends a Node process.
  const report = (error: unknown): void => {
    try {
      const result: unknown = options.onError?.(error);
      if (typeof (result as { then?: unknown } | undefined)?.then === 'function') {
        Promise.resolve(result).catch(() => {});
      }
    } catch {
      // Nothing more useful can be done with it.
    }
  };
  const { backgroundTimeout } = options;
  if (backgroundTimeout !== undefined) assertWait('backgroundTimeout', backgroundTimeout, false);
  const tracker = new DrainTracker(report, backgroundTimeout);
  const ctx: NodeContext = { waitUntil: (promise) => tracker.waitUntil(promise) };

  const origin = options.origin === undefined ? undefined : publicOrigin(options.origin);

  const listener = (incoming: IncomingMessage, outgoing: ServerResponse): void => {
    tracker.begin();
    void (async () => {
      let request: Request;
      try {
        request = toRequest(incoming, origin, outgoing);
      } catch {
        // The Fetch API has no request for these methods; that is not the client's syntax error.
        const unsupported = incoming.method === 'TRACE' || incoming.method === 'TRACK';
        outgoing.writeHead(unsupported ? 405 : 400, {
          'content-type': 'text/plain; charset=utf-8',
          // `Connection` is not a valid header in HTTP/2.
          ...(incoming.httpVersionMajor < 2 ? { connection: 'close' } : {}),
        });
        outgoing.end(unsupported ? 'Method Not Allowed' : 'Bad Request');
        return;
      }
      closeWhenAnswered(incoming, outgoing);
      try {
        const response = await handler(request, options.env, ctx);
        // While draining, every HTTP/1 response closes its connection, so no request follows.
        if (tracker.draining && incoming.httpVersionMajor < 2)
          outgoing.setHeader('connection', 'close');
        await sendResponse(response, outgoing);
        await discardBody(request, incoming);
      } catch (error) {
        // A client that disconnects is not a fault worth reporting.
        const gone =
          (error as { code?: string } | null)?.code === 'ERR_STREAM_PREMATURE_CLOSE' ||
          request.signal.aborted;
        if (!gone) report(error);
        if (outgoing.headersSent || outgoing.destroyed) {
          outgoing.destroy();
        } else {
          // Headers already set for the failed response must not ride on the error.
          for (const name of outgoing.getHeaderNames()) outgoing.removeHeader(name);
          outgoing.writeHead(500, {
            'content-type': 'text/plain; charset=utf-8',
            'cache-control': 'no-store',
          });
          outgoing.end('Internal Server Error');
        }
      }
    })().finally(() => {
      tracker.finish();
    });
  };
  listener.drain = (timeout?: number) => tracker.drain(timeout);
  return listener;
}

export interface ServeOptions<E> extends ListenerOptions<E> {
  /** Defaults to 3000. Use 0 for any free port. */
  port?: number;
  /** Defaults to all interfaces. */
  hostname?: string;
  /** Milliseconds to receive a whole request. Defaults to Node's 300 000; 0 turns it off. */
  requestTimeout?: number;
  /** Milliseconds to receive the request headers. Defaults to Node's 60 000. */
  headersTimeout?: number;
  /** Milliseconds an idle keep-alive connection stays open. Defaults to Node's 5 000. */
  keepAliveTimeout?: number;
  /** Largest request header block, in bytes. Defaults to Node's 16 KiB. */
  maxHeaderSize?: number;
  /**
   * Milliseconds a connection may go without sending or receiving anything before it is closed,
   * which frees one held open by a client that has stopped reading its response. It also ends
   * a request whose handler is silent for that long, so set it above the slowest one. Defaults
   * to 0, which is no limit.
   */
  socketTimeout?: number;
  /** The most connections open at once; further ones are refused. Defaults to no limit. */
  maxConnections?: number;
}

/** A listening server that can shut down without cutting off requests. */
export type ServedServer = Server & {
  /**
   * Stops accepting connections, lets requests in progress and their `waitUntil` work finish,
   * then closes every connection. Connections still busy after `timeout` milliseconds (10 000 by
   * default) are closed anyway. Resolves to `true` when everything finished in time.
   */
  shutdown(options?: { timeout?: number }): Promise<boolean>;
};

/** Starts an HTTP server for a fetch handler and resolves once it is listening. */
export function serve<E>(
  handler: FetchHandler<E>,
  options: ServeOptions<E>,
): Promise<ServedServer> {
  const settings: Record<string, number> = {};
  for (const name of ['requestTimeout', 'headersTimeout', 'keepAliveTimeout'] as const) {
    const value = options[name];
    if (value === undefined) continue;
    assertWait(name, value, name === 'requestTimeout');
    settings[name] = value;
  }
  if (options.maxHeaderSize !== undefined) {
    const size = options.maxHeaderSize;
    if (!Number.isInteger(size) || size < 1024 || size > 1024 * 1024) {
      throw new RangeError('maxHeaderSize must be a whole number of bytes, from 1 KiB to 1 MiB');
    }
    settings.maxHeaderSize = size;
  }
  const { socketTimeout, maxConnections } = options;
  if (socketTimeout !== undefined) assertWait('socketTimeout', socketTimeout, true);
  if (maxConnections !== undefined && !(Number.isInteger(maxConnections) && maxConnections >= 1)) {
    throw new RangeError('maxConnections must be a whole number, 1 or more');
  }
  const listener = createListener(handler, options);
  const server = createServer(settings, listener) as ServedServer;
  if (settings.keepAliveTimeout !== undefined) server.keepAliveTimeout = settings.keepAliveTimeout;
  if (socketTimeout !== undefined) server.timeout = socketTimeout;
  if (maxConnections !== undefined) server.maxConnections = maxConnections;
  server.shutdown = async ({ timeout = 10_000 } = {}) => {
    assertWait('Shutdown timeout', timeout, false);
    const closed = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    server.closeIdleConnections();
    const drained = await listener.drain(timeout);
    // Every request has finished, or ran out of time: no connection is worth keeping now.
    server.closeAllConnections();
    await closed;
    return drained;
  };
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 3000, options.hostname, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}
