import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byHost, type Extension, Router } from '../src/index.ts';

test('an error handler that throws does not change the status of the original error', async () => {
  const app = new Router()
    .get('/private', () => {
      throw Object.assign(new Error('nope'), { status: 401 });
    })
    .onError(() => {
      throw new Error('handler bug');
    });
  assert.equal((await app.fetch(new Request('http://x/private'))).status, 401);
  assert.equal((await app.fetch(new Request('http://x/missing'))).status, 404);
});

test('a registered path with characters the URL parser escapes still matches', async () => {
  let guarded = 0;
  const app = new Router()
    .use('/a{b}', (_c, next) => {
      guarded++;
      return next();
    })
    .get('/a{b}', (c) => c.text('braces'))
    .get('/q"^`<>', (c) => c.text('quotes'));
  assert.equal(await (await app.fetch(new Request('http://x/a{b}'))).text(), 'braces');
  assert.equal(guarded, 1);
  assert.equal(await (await app.fetch(new Request('http://x/q"^`<>'))).text(), 'quotes');
});

test('HEAD cancels the body the GET handler produced', async () => {
  let cancelled = false;
  const app = new Router().get(
    '/stream',
    () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
      ),
  );
  const response = await app.fetch(new Request('http://x/stream', { method: 'HEAD' }));
  assert.equal(response.status, 200);
  assert.equal(response.body, null);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(cancelled, true);
});

test('byHost treats a trailing dot as the same host', async () => {
  const route = byHost(
    {
      'admin.example.com': () => new Response('admin'),
      '*.example.com': () => new Response('sub'),
    },
    () => new Response('fallback'),
  );
  const ask = async (url: string) => (await route(new Request(url), undefined, undefined)).text();
  assert.equal(await ask('http://admin.example.com./'), 'admin');
  assert.equal(await ask('http://a.example.com./'), 'sub');
  assert.equal(await ask('http://other.test/'), 'fallback');
});

test('an extension installs routes and middleware through the public methods', async () => {
  const seen: string[] = [];
  const audit: Extension<{ vars: { who: string } }> = (router) => {
    router
      .use('/audited', (c, next) => {
        seen.push(c.get('who'));
        return next();
      })
      .get('/audited/ping', (c) => c.text('pong'));
  };
  const app = new Router<{ env: { NAME: string }; vars: { who: string; other: number } }>()
    .use((c, next) => {
      c.set('who', 'tester');
      return next();
    })
    .extend(audit);
  assert.equal(await (await app.fetch(new Request('http://x/audited/ping'))).text(), 'pong');
  assert.deepEqual(seen, ['tester']);
  assert.throws(() => new Router().extend((async () => {}) as never), /synchronously/);
});

test('strict parameters refuse decoded values that could leave their place', async () => {
  const router = new Router()
    .get('/files/:name', (c) => c.text(c.params.name))
    .get('/tree/*', (c) => c.text(c.params['*']));
  const status = async (path: string) =>
    (await router.fetch(new Request(`http://x${path}`))).status;
  for (const path of [
    '/files/..%2Fsecret',
    '/files/a%2Fb',
    '/files/a%5Cb',
    '/files/a%00b',
    '/tree/a/..%2F..%2Fsecret',
    '/tree/a%5Cb',
  ]) {
    assert.equal(await status(path), 404, path);
  }
  for (const path of ['/files/caf%C3%A9', '/files/a%20b', '/tree/a/b/c', '/tree/a%2Fb']) {
    assert.equal(await status(path), 200, path);
  }
  assert.throws(() => new Router({ strictParams: 'yes' as never }), TypeError);
});

test('replaceRequest swaps the request only for one with the same method and URL', async () => {
  const router = new Router()
    .use((c, next) => {
      assert.throws(() => c.replaceRequest(new Request('http://x/other')), TypeError);
      assert.throws(() => c.replaceRequest({} as never), TypeError);
      c.replaceRequest(new Request(c.req, { body: 'replaced', method: 'POST' }));
      return next();
    })
    .post('/', async (c) => c.text(await c.req.text()));
  const response = await router.fetch(
    new Request('http://x/', { method: 'POST', body: 'original' }),
  );
  assert.equal(await response.text(), 'replaced');
});

test('a path that still has a dot segment matches no route', async () => {
  const seen: string[] = [];
  const app = new Router()
    .use((c, next) => {
      seen.push(c.path);
      return next();
    })
    .use('/admin', (c) => c.text('guarded', 401))
    .get('/admin/secret', (c) => c.text('secret'))
    .get('/public/*', (c) => c.text(c.params['*']))
    .get('/files/:name', (c) => c.text(c.params.name))
    .get('/.well-known/:name', (c) => c.text(c.params.name))
    .get('/a/.../b', (c) => c.text('dots'))
    .all('/*', (c) => c.text('catch-all'));
  // A URL parser resolves these before the router sees them; some runtimes pass them through.
  const raw = (path: string, method = 'GET') =>
    app.fetch({ url: `http://x${path}`, method, headers: new Headers() } as Request);
  for (const path of [
    '/public/../admin/secret',
    '/public/%2e%2e/admin/secret',
    '/public/.%2E/admin/secret',
    '/public/x/./y',
    '/files/..',
    '/files/%2e',
    '/files/%2E%2E/',
    '/..',
    '/.',
    '/./admin/secret',
  ]) {
    assert.equal((await raw(path)).status, 404, path);
    assert.equal((await raw(path, 'OPTIONS')).status, 404, path);
  }
  // Global middleware still wraps the refusal.
  assert.ok(seen.includes('/public/../admin/secret'));
  // Dots that are not a whole segment are ordinary characters.
  assert.equal(await (await raw('/.well-known/security.txt')).text(), 'security.txt');
  assert.equal(await (await raw('/files/..a')).text(), '..a');
  assert.equal(await (await raw('/files/a..')).text(), 'a..');
  assert.equal(await (await raw('/files/...')).text(), '...');
  assert.equal(await (await raw('/a/.../b')).text(), 'dots');
  assert.equal(await (await raw('/public/.hidden/.x')).text(), '.hidden/.x');
  // A backslash that arrives undecoded is refused in a parameter all the same.
  assert.equal((await raw('/files/a\\b')).status, 404);
  assert.equal((await raw('/public/a\\b')).status, 404);
});
