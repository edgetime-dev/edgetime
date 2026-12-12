import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createListener, serve } from '../src/index.ts';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A GET over a keep-alive agent-less socket, resolving to status, a header and the body. */
function get(port: number, path: string) {
  return new Promise<{ status: number; connection: string | undefined; body: string }>(
    (resolve, reject) => {
      const req = httpRequest({ port, path, host: '127.0.0.1' }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, connection: res.headers.connection, body }),
        );
      });
      req.on('error', reject);
      req.end();
    },
  );
}

test('shutdown waits for requests in progress and their background work', async () => {
  const finished: string[] = [];
  let started: () => void = () => {};
  const inProgress = new Promise<void>((resolve) => {
    started = resolve;
  });
  const server = await serve(
    async (request, _env, ctx) => {
      const { pathname } = new URL(request.url);
      started();
      if (pathname === '/slow') await pause(80);
      ctx.waitUntil(pause(60).then(() => void finished.push(`background ${pathname}`)));
      finished.push(`response ${pathname}`);
      return new Response('done');
    },
    { env: {}, port: 0, hostname: '127.0.0.1' },
  );
  const { port } = server.address() as AddressInfo;
  const slow = get(port, '/slow');
  // Shutdown closes connections with no request in progress, so it must wait until this one is.
  await inProgress;
  const drained = await server.shutdown({ timeout: 2000 });
  const answer = await slow;
  assert.equal(drained, true);
  assert.equal(answer.status, 200);
  assert.equal(answer.body, 'done');
  // The response was sent with `Connection: close`, since the server was draining.
  assert.equal(answer.connection, 'close');
  assert.deepEqual(finished, ['response /slow', 'background /slow']);
  assert.equal(server.listening, false);
});

test('shutdown gives up after its timeout and closes what is left', async () => {
  let started: () => void = () => {};
  const inProgress = new Promise<void>((resolve) => {
    started = resolve;
  });
  const server = await serve(
    async () => {
      started();
      await pause(5000);
      return new Response('late');
    },
    { env: {}, port: 0, hostname: '127.0.0.1' },
  );
  const { port } = server.address() as AddressInfo;
  const stuck = get(port, '/').catch((error: unknown) => error);
  await inProgress;
  const shutdownAt = Date.now();
  assert.equal(await server.shutdown({ timeout: 50 }), false);
  assert.ok(Date.now() - shutdownAt < 2000);
  assert.ok((await stuck) instanceof Error);
});

test('server limits and drain timeouts are checked when they are set', async () => {
  const handler = () => new Response('ok');
  for (const bad of [-1, 1.5, Number.NaN, 86_400_001]) {
    assert.throws(() => serve(handler, { env: {}, headersTimeout: bad }), RangeError);
  }
  assert.throws(() => serve(handler, { env: {}, maxHeaderSize: 10 }), RangeError);
  for (const bad of [-1, 1.5, Number.NaN]) {
    assert.throws(() => serve(handler, { env: {}, socketTimeout: bad }), RangeError);
    assert.throws(() => serve(handler, { env: {}, maxConnections: bad }), RangeError);
    assert.throws(() => createListener(handler, { env: {}, backgroundTimeout: bad }), RangeError);
  }
  assert.throws(() => serve(handler, { env: {}, maxConnections: 0 }), RangeError);
  assert.throws(() => createListener(handler, { env: {}, backgroundTimeout: 0 }), RangeError);
  await assert.rejects(async () => createListener(handler, { env: {} }).drain(0), RangeError);
  assert.equal(await createListener(handler, { env: {} }).drain(10), true);

  const server = await serve(handler, {
    env: {},
    port: 0,
    hostname: '127.0.0.1',
    requestTimeout: 1000,
    headersTimeout: 500,
    keepAliveTimeout: 250,
    maxHeaderSize: 8192,
    socketTimeout: 2000,
    maxConnections: 50,
  });
  assert.equal(server.timeout, 2000);
  assert.equal(server.maxConnections, 50);
  assert.equal(server.requestTimeout, 1000);
  assert.equal(server.headersTimeout, 500);
  assert.equal(server.keepAliveTimeout, 250);
  assert.equal((server as unknown as { maxHeaderSize: number }).maxHeaderSize, 8192);
  assert.equal(await server.shutdown(), true);
});

test('detached drain calls wait independently for background work', async () => {
  let finish!: () => void;
  const work = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const listener = createListener(
    (_request, _env, { waitUntil }) => {
      waitUntil(work);
      return new Response('ok');
    },
    { env: {} },
  );
  const server = createServer(listener);
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    await get((server.address() as AddressInfo).port, '/');
    const { drain } = listener;
    const waiting = drain(5000);
    assert.equal(await drain(1), false);
    finish();
    assert.equal(await waiting, true);
    assert.equal(await drain(), true);
  } finally {
    finish();
    server.close();
  }
});

test('a connection that goes quiet is closed after socketTimeout', async () => {
  const server = await serve(() => new Promise<Response>(() => {}), {
    env: {},
    port: 0,
    hostname: '127.0.0.1',
    socketTimeout: 100,
  });
  const { port } = server.address() as { port: number };
  const started = Date.now();
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
  assert.ok(Date.now() - started < 5000);
  await server.shutdown({ timeout: 100 });
});

test('background work past backgroundTimeout is reported and no longer waited for', async () => {
  const errors: unknown[] = [];
  const listener = createListener(
    (_request, _env, ctx) => {
      ctx.waitUntil(new Promise(() => {}));
      ctx.waitUntil(Promise.resolve('done'));
      return new Response('ok');
    },
    { env: {}, backgroundTimeout: 50, onError: (error) => errors.push(error) },
  );
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'ok');
  assert.equal(await listener.drain(2000), true);
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /did not finish in 50 ms/);
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});
