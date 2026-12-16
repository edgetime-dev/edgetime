import { type AuthInfo, requireScopes } from '@edgetime/auth';
import { createJwtVerifier, jwtAuth } from '@edgetime/auth/jwt';
import {
  errorHandler,
  HttpError,
  noContent,
  parseJson,
  readBytes,
  type StandardSchema,
} from '@edgetime/http';
import { createLogger } from '@edgetime/log';
import {
  accessLog,
  bodyLimit,
  type IdempotencyStore,
  idempotency,
  type RateLimiter,
  rateLimit,
  requestId,
  sameOrigin,
  secureHeaders,
  type TraceContext,
  traceContext,
} from '@edgetime/middleware';
import { firstAvailable, writeAll } from '@edgetime/resilience';
import { type Extension, perEnv, Router } from '@edgetime/router';

/**
 * Everything the routes depend on, described by what they call. Each runtime's entry file
 * supplies an implementation: `worker.ts` adapts Cloudflare bindings and `examples/node` uses
 * in-process ones. Optional members are features a deployment can leave off.
 */
export interface AppEnv {
  JWT_ISSUER: string;
  JWT_AUDIENCE: string;
  JWT_SECRET: string;
  /** The client address used as the key for the general limit; `undefined` when it is unknown. */
  clientAddress(request: Request): string | undefined;
  /** A general limit on every request. */
  apiLimit?: RateLimiter;
  /** An exact per-caller limit on creating reports. */
  reportLimit?: RateLimiter;
  files: FileStore;
  /** A second store that receives every write and serves reads the first cannot. */
  filesReplica?: FileStore;
  /** Where idempotency records are kept, so a retried report is not created twice. */
  idempotency: IdempotencyStore;
}

/** An object store, reduced to what the file routes use. */
export interface FileStore {
  get(key: string): Promise<{ body: ReadableStream; httpEtag: string } | null>;
  put(key: string, value: Uint8Array): Promise<unknown>;
}

interface AppContext {
  waitUntil(promise: Promise<unknown>): void;
}

type App = {
  env: AppEnv;
  ctx: AppContext;
  vars: { requestId: string; auth: AuthInfo; trace: TraceContext };
};

const log = createLogger({ base: { service: 'example-api' } });

// Built once per isolate: `env` is the same object for every request an isolate serves.
const verifier = perEnv((env: AppEnv) =>
  createJwtVerifier({
    keys: { secret: env.JWT_SECRET },
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
  }),
);

/** Any Standard Schema validator fits here; this one is written by hand to keep the example dependency-free. */
const reportInput: StandardSchema<unknown, { title: string }> = {
  '~standard': {
    version: 1,
    vendor: 'example',
    validate(value) {
      const title = (value as { title?: unknown } | null)?.title;
      if (typeof title !== 'string' || title.length === 0 || title.length > 200) {
        return { issues: [{ message: 'Must be 1 to 200 characters', path: ['title'] }] };
      }
      return { value: { title } };
    },
  },
};

const FILE_NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/;

function fileKey(name: string): string {
  if (!FILE_NAME.test(name)) throw new HttpError(400, 'Invalid file name');
  return `files/${name}`;
}

const v1 = new Router<App>()
  .use(jwtAuth<App>({ verifier: (c) => verifier(c.env) }), sameOrigin())
  .get('/me', (c) => {
    const { subject, scopes } = c.get('auth');
    return c.json({ subject, scopes });
  })
  .post(
    '/reports',
    requireScopes('reports:write'),
    // Applies only where the deployment supplies the limiter; otherwise the general limit does.
    rateLimit<App>({
      limiter: (c) => c.env.reportLimit,
      key: (c) => `reports:${c.get('auth').subject}`,
      // An exact limit on costly work: if the limiter is down, refuse rather than run unlimited.
      onLimiterError: 'reject',
      onError: (error) => log.error('report limiter failed', { error }),
    }),
    // A client that retries after a lost response gets the same report back, not a second one.
    idempotency<App>({
      store: (c) => c.env.idempotency,
      scope: (c) => c.get('auth').subject,
      onError: (error) => log.error('idempotency record failed', { error }),
    }),
    async (c) => {
      const input = await parseJson(c.req, reportInput, { limit: 16 * 1024 });
      return c.json({ id: crypto.randomUUID(), title: input.title }, 201);
    },
  )
  .put('/files/:name', requireScopes('files:write'), async (c) => {
    const key = fileKey(c.params.name);
    const bytes = await readBytes(c.req, { limit: 256 * 1024 });
    const replica = c.env.filesReplica;
    // The primary write decides the outcome. The replica is written after the response.
    await writeAll(
      [() => c.env.files.put(key, bytes), replica && (() => replica.put(key, bytes))],
      {
        onError: (error) => log.error('replica write failed', { file: key, error }),
        waitUntil: (pending) => c.ctx.waitUntil(pending),
      },
    );
    return noContent();
  })
  .get('/files/:name', async (c) => {
    const key = fileKey(c.params.name);
    const replica = c.env.filesReplica;
    // A store that is down may hold the file, so that is "try again", not "no such file".
    const object = await firstAvailable(
      [() => c.env.files.get(key), replica && (() => replica.get(key))],
      {
        onError: (error, index) =>
          log.warn('file read failed', { file: key, source: index, error }),
      },
    ).catch((cause: unknown) => {
      throw new HttpError(503, { detail: 'File storage is unavailable', cause });
    });
    if (!object) throw new HttpError(404, 'No such file');
    return new Response(object.body, {
      headers: { 'content-type': 'application/octet-stream', etag: object.httpEtag },
    });
  });

/** A feature packaged as an extension. It asks only for the request ID it reports. */
const health: Extension<{ vars: { requestId: string } }> = (router) => {
  router.get('/health', (c) => c.json({ status: 'ok' }));
};

export const app: Router<App> = new Router<App>()
  .use(requestId(), traceContext(), accessLog({ logger: log }), secureHeaders())
  // The limit covers the API only, so no client can make health probes fail. A deployment that
  // has no limiter answers 503 instead of serving the API unlimited. A limiter that fails at
  // run time lets requests through: this general limit protects capacity, not secrets, and the
  // entry files wrap it with a per-instance fallback.
  .use(
    '/v1',
    rateLimit<App>({
      limiter: (c) => c.env.apiLimit,
      key: (c) => c.env.clientAddress(c.req),
      required: true,
      onLimiterError: 'allow',
      onError: (error) => log.warn('api limiter failed', { error }),
    }),
    // No route accepts more than this, however the body is sent or read.
    bodyLimit(256 * 1024),
  )
  .extend(health)
  .mount('/v1', v1)
  .onError(errorHandler({ extensions: (c) => ({ requestId: c.get('requestId') }) }));
