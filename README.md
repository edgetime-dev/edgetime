# edgetime

Small TypeScript packages for building HTTP services on the Fetch API. They run on Cloudflare
Workers, Node, Deno and Bun. Each package solves one problem and can be used without the others.

| Package | What it gives you | Runtime dependencies |
| --- | --- | --- |
| [`@edgetime/router`](packages/router) | Request router, middleware pipeline, typed per-request context, host dispatch | none |
| [`@edgetime/openapi`](packages/openapi) | OpenAPI documents from registered routes | none |
| [`@edgetime/http`](packages/http) | Problem-details errors, size-limited body readers, cookies, conditional and range requests, schema validation | none |
| [`@edgetime/log`](packages/log) | Structured JSON logger with child loggers and redaction | none |
| [`@edgetime/config`](packages/config) | Strict boolean flags and required variables | none |
| [`@edgetime/resilience`](packages/resilience) | Retry with backoff, circuit breaker, bounded concurrency, fallback reads, replicated writes | none |
| [`@edgetime/middleware`](packages/middleware) | Request ID, trace context, access log, CORS, security headers, cross-origin write protection, rate limiting, idempotency keys | none |
| [`@edgetime/auth`](packages/auth) | Sealed tokens, bearer and OAuth resource-server helpers, scope checks | none |
| `@edgetime/auth/jwt`, `@edgetime/auth/session` | JWT verification, encrypted cookie sessions | [jose](https://github.com/panva/jose) |
| [`@edgetime/cloudflare`](packages/cloudflare) | Queue consumers, Cache API read-through, Turnstile verification | `@edgetime/resilience` |
| `@edgetime/cloudflare/access` | Cloudflare Access token verification | jose, through `@edgetime/auth/jwt` |
| `@edgetime/cloudflare/durable` | Strict rate limiter and idempotency store as Durable Objects | none (Workers only) |
| [`@edgetime/node`](packages/node) | Serves a fetch handler on Node's HTTP server | none (Node only) |

Each package has its own README with the full API. `pnpm size` prints the bundled size of every
entry point. The router is about 4 kB gzipped; a Worker using every package, jose included, is
about 20 kB gzipped.

## Example

```ts
import { type AuthInfo, requireScopes } from '@edgetime/auth';
import { createJwtVerifier, jwtAuth } from '@edgetime/auth/jwt';
import { connectingIp } from '@edgetime/cloudflare';
import { errorHandler, HttpError, readJson } from '@edgetime/http';
import { createLogger } from '@edgetime/log';
import { accessLog, rateLimit, requestId, secureHeaders } from '@edgetime/middleware';
import { perEnv, Router } from '@edgetime/router';

type App = {
  env: Env;
  ctx: ExecutionContext;
  vars: { requestId: string; auth: AuthInfo };
};

const verifier = perEnv((env: Env) =>
  createJwtVerifier({
    keys: { jwksUrl: `${env.ISSUER}/.well-known/jwks.json` },
    issuer: env.ISSUER,
    audience: env.AUDIENCE,
  }),
);

const api = new Router<App>()
  .use(jwtAuth<App>({ verifier: (c) => verifier(c.env) }))
  .get('/orders/:id', async (c) => {
    const order = await c.env.ORDERS.get(c.params.id, 'json');
    if (!order) throw new HttpError(404, 'No such order');
    return c.json(order);
  })
  .post('/orders', requireScopes('orders:write'), async (c) => {
    const input = await readJson(c.req, { limit: 16 * 1024 });
    return c.json({ received: input }, 201);
  });

const app = new Router<App>()
  .use(
    requestId(),
    accessLog({ logger: createLogger({ base: { service: 'orders' } }) }),
    secureHeaders(),
  )
  .use(
    '/v1',
    rateLimit<App>({ limiter: (c) => c.env.API_LIMIT, key: (c) => connectingIp(c.req) }),
  )
  .get('/health', (c) => c.json({ status: 'ok' }))
  .mount('/v1', api)
  .onError(errorHandler({ extensions: (c) => ({ requestId: c.get('requestId') }) }));

export default { fetch: app.fetch } satisfies ExportedHandler<Env>;
```

[`examples/api`](examples/api) is a complete Worker built this way, with tests that run inside
the Workers runtime. [`examples/node`](examples/node) runs the same routes on Node with
in-process adapters.

## Architecture

edgetime is a small core and a set of primitives, not a framework of features. The core does
little and is strict about it; everything else is built on its public methods, by the other
packages here and by your code in the same way.

**The core** is `@edgetime/router`: matching a request to handlers, running the middleware
pipeline, carrying typed per-request values, and turning anything thrown into a response. It has
no dependencies and knows nothing about logging, authentication, storage or any platform.

**The primitives** are the other packages. Each solves one problem, validates its settings when
it is created, bounds what it reads and holds, and fails closed. None has access to the router
that an application lacks, so anything they do, an application or a third-party package can do
too.

**Extension points** are how a feature is added without changing the core:

| To add | Write | Install with |
| --- | --- | --- |
| Behaviour around requests: auth, limits, headers, logging | A middleware, `(c, next) => Response` | `use()`, or on a route |
| A dependency handlers read: a client, the current user | A provider factory | `provide()`, `perEnv()` |
| A backing service: a limiter, a cache, a store | An object with the methods the package calls | An option, or `env` |
| A whole feature: routes with their middleware and providers | An extension, `(router) => void` | `extend()`, or `mount()` for a router |
| Your own error types and error format | A mapping function | `errorHandler({ map, body })` |
| Where logs go | A sink function | `createLogger({ sink })` |
| Another runtime | An entry file that builds `env` and calls `router.fetch` | — |

**What is not built in** is left out on purpose, because it can be built on the above and one
choice would not suit every service:

- A schema library. `validate()` and `parseJson()` accept any Standard Schema validator.
- Database, storage and queue clients. Describe what the routes call as a port and supply it
  from the entry file.
- A dependency-injection container. `provide()` and `perEnv()` cover per-request and
  per-environment values.
- A server-side session store. `createSessionCodec()` seals the cookie; pair it with your own
  store where sessions must be revocable.
- Metrics and tracing exporters. Write a middleware or a log sink for the system you use.
- Templating and static file serving.

### Writing an extension

An extension is a function that receives the router and registers on it. Give it options through
a factory, and type it by the `env` and `vars` it needs, so it fits any application that has
them.

```ts
import type { Extension } from '@edgetime/router';

export function health(options: { path?: string } = {}): Extension {
  return (router) => {
    router.get(options.path ?? '/health', (c) => c.json({ status: 'ok' }));
  };
}

const app = new Router<App>().extend(health(), billing({ plans }));
```

The conventions the packages here follow make an extension safe to share:

- Validate options once, in the factory, and throw there. A bad setting should stop start-up,
  not fail requests.
- Keep nothing request-scoped at module level. Pass values through `c.set()` and `c.get()`.
- Ask for a port, the methods you call, and never a vendor's type.
- Guard every callback you accept: one that throws must not change the response.
- Use only the router's public exports, and add no dependency an application would not want
  bundled.

### Patterns

The packages share a small set of patterns. Following them in application code keeps a service
testable and movable between runtimes.

- **Ports and adapters.** A package asks for the methods it calls, such as `{ limit({ key }) }`
  or `{ match, put }`, never for a vendor's type. A platform binding, an in-memory implementation
  and a test double are all adapters for the same port. Everything vendor-specific lives in
  `@edgetime/cloudflare`; the other packages name no platform.
- **Composition root.** Routes live in a module with no platform imports and read their
  dependencies from `env` and the context. One entry file per runtime builds those dependencies:
  the examples do it from Cloudflare bindings in one and from in-process implementations in the
  other, around the same routes.
- **Dependencies on demand.** `provide()` registers factories for per-request values and
  `perEnv()` memoizes per-environment ones. Handlers read them with `c.get()` and never construct
  them, so a test swaps a factory instead of a handler.
- **Middleware as composition.** Cross-cutting behaviour is a function around `next()`.
  `compose()` joins middleware into reusable stacks, `mount()` joins routers and `extend()`
  installs a packaged feature.
- **Configured factories.** Anything with settings is made by a function that validates them once
  and returns a closure: `createJwtVerifier()`, `createSessionCodec()`, `createLogger()`.
- **Errors at the boundary, results inside.** A handler throws an `HttpError` and one error
  handler renders it. Operations whose failure is an expected outcome return a value instead:
  `unseal()` returns `undefined`, and `verifyTurnstile()` returns a result with a reason.
- **Optional steps as data.** Redundancy and other per-deployment behaviour is switched by a
  flag in a list of steps (`flag(...) && step`), not by branching through the code.
- **No hidden state.** Nothing request-scoped lives at module level, and imports have no side
  effects, so every entry point tree-shakes.

## How the pieces behave

**Routing.** Paths are literal segments, `:name` parameters and a trailing `*`. Literal segments
win over parameters, which win over the wildcard, and the router backtracks when a branch has no
route for the method. A trailing slash is ignored. `c.params` is typed from the path string. A
path that matches under another method gets `405` with an `Allow` header; `HEAD` is served from
the `GET` route and `OPTIONS` is answered automatically.

**Middleware.** `use()` applies to every request, or to requests under a literal prefix, in
registration order. It also wraps 404 and 405 responses, so headers such as CORS appear on them.

**Errors.** Anything a handler or middleware throws becomes a response at the point it was
thrown, then passes back out through the surrounding middleware. `errorHandler()` from
`@edgetime/http` renders [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem details.
`HttpError` messages reach the client; any other error becomes an opaque `500`, and the original
is kept on `c.error` for the access log. Pass `body` to `errorHandler()` to send another JSON
shape with the same status and headers.

**Per-request state.** Nothing request-scoped is stored at module level. Values pass between
middleware through `c.set()` and `c.get()`, typed by the app's `vars`. Use `provide()` for values
built on first use within a request, and `perEnv()` for clients and verifiers that are built from
bindings and reused across requests.

**Portability.** `router.fetch(request, env?, ctx?)` needs only the Fetch API. Bindings are
described by the methods used, so a Cloudflare binding, a Node implementation or a test double
all fit: `rateLimit()` takes anything with `limit({ key })`, and `cached()` anything with
`match` and `put`.

## Security defaults

- JWT verification requires an issuer, an audience and an algorithm allow-list, and refuses to
  start without them. The key source is fixed in configuration and never taken from the token.
- Routes and prefix middleware match the same normalised path, so percent-encoding a character
  cannot route around a guard.
- Body readers stop at a byte limit (1 MiB unless you set one) and reject invalid UTF-8.
- Cookies are `HttpOnly`, `Secure` and `SameSite=Lax` unless you say otherwise, and the `__Host-`
  and `__Secure-` prefix rules are enforced.
- `cors()` has no default origin and refuses `*` together with credentials.
- The logger redacts any field whose name contains `authorization`, `cookie`, `token`, `password`,
  `secret` or a similar word, at any depth, and the access log omits the query string. Records
  are bounded in size and safe against cyclic data.
- With `errorHandler()`, error responses never include the message or headers of an error the
  application did not create, apart from `Allow`, `Retry-After` and `WWW-Authenticate`.
- Settings are checked when a middleware, verifier or codec is created, so a bad one stops
  start-up. A callback that throws, or rejects, does not change the response.
- `requestId()` ignores caller-supplied IDs unless `trustInbound` is set.

`rateLimit()` skips limiting when its `limiter` function returns `undefined`, which lets local
runs work without the binding. Set `required: true` to answer `503` instead.

## Develop

Requires Node 24.13 or later (see `.nvmrc`) and the pnpm version in `package.json`.

```sh
pnpm install
pnpm test           # unit tests and the Node example, on node --test
pnpm coverage       # the same, with a coverage table
pnpm test:workers   # example Worker tests inside workerd
pnpm check-types
pnpm lint           # pnpm format applies fixes
pnpm build          # emits dist/ for publishing
pnpm size
pnpm bench
```

Packages export their TypeScript source inside the workspace, so nothing needs building to run
tests or the example. `publishConfig` points published packages at `dist/`.

To run the example locally, copy `examples/api/.dev.vars.example` to `examples/api/.dev.vars`,
then run `pnpm --filter @edgetime/example-api dev`.

## Releases and security

Packages are published from GitHub Actions with npm provenance; check what you installed with
`npm audit signatures`. Each GitHub release carries the package tarballs and an SPDX SBOM. Report
vulnerabilities as described in [SECURITY.md](SECURITY.md).
