import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorHandler } from '@edgetime/http';
import { Router } from '@edgetime/router';
import { type IdempotencyStore, idempotency, memoryIdempotencyStore } from '../src/index.ts';

type App = { env: { user: string } };

function build(store: IdempotencyStore | undefined, extra: object = {}) {
  let runs = 0;
  const app = new Router<App>()
    .onError(errorHandler())
    .use(idempotency<App>({ store: () => store, scope: (c) => c.env.user, ...extra }))
    .post('/orders', async (c) => {
      runs++;
      const body = (await c.req.json()) as { item: string; fail?: number };
      if (body.fail) return c.json({ error: 'down' }, body.fail);
      return c.json(
        { order: runs, item: body.item },
        { status: 201, headers: { 'set-cookie': 'a=b', 'x-order': String(runs) } },
      );
    })
    .post('/empty', () => {
      runs++;
      return new Response(null, { status: 204 });
    })
    .post('/big', () => {
      runs++;
      return new Response('x'.repeat(2000));
    })
    .get('/orders', (c) => c.text(String(++runs)));
  const send = (
    path: string,
    key: string | undefined,
    body: unknown = { item: 'a' },
    user = 'u1',
    method = 'POST',
  ) =>
    app.fetch(
      new Request(`https://api.example.test${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(key === undefined ? {} : { 'idempotency-key': key }),
        },
        ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
      }),
      { user },
    );
  return { send, runs: () => runs };
}

test('a repeated request gets the first response again without running twice', async () => {
  const { send, runs } = build(memoryIdempotencyStore());
  const first = await send('/orders', 'key-1');
  assert.equal(first.status, 201);
  assert.equal(first.headers.get('idempotent-replayed'), null);
  assert.equal(first.headers.get('set-cookie'), 'a=b');
  assert.deepEqual(await first.json(), { order: 1, item: 'a' });

  const again = await send('/orders', 'key-1');
  assert.equal(again.status, 201);
  assert.equal(again.headers.get('idempotent-replayed'), 'true');
  assert.equal(again.headers.get('x-order'), '1');
  assert.equal(again.headers.get('content-type'), 'application/json; charset=utf-8');
  // Credentials are not kept in the store.
  assert.equal(again.headers.get('set-cookie'), null);
  assert.deepEqual(await again.json(), { order: 1, item: 'a' });
  assert.equal(runs(), 1);

  // Another key, another caller and a request without a key each run.
  assert.deepEqual(await (await send('/orders', 'key-2')).json(), { order: 2, item: 'a' });
  assert.deepEqual(await (await send('/orders', 'key-1', { item: 'a' }, 'u2')).json(), {
    order: 3,
    item: 'a',
  });
  assert.deepEqual(await (await send('/orders', undefined)).json(), { order: 4, item: 'a' });
  // A method that is not covered is left alone.
  assert.equal(await (await send('/orders', 'key-1', undefined, 'u1', 'GET')).text(), '5');

  // A response without a body replays as one.
  assert.equal((await send('/empty', 'key-3')).status, 204);
  const empty = await send('/empty', 'key-3');
  assert.equal(empty.status, 204);
  assert.equal(empty.body, null);
  assert.equal(runs(), 6);
});

test('a key reused for another request, or while the first runs, is refused', async () => {
  const store = memoryIdempotencyStore();
  const { send, runs } = build(store);
  assert.equal((await send('/orders', 'key-1')).status, 201);
  assert.equal((await send('/orders', 'key-1', { item: 'b' })).status, 422);
  assert.equal((await send('/empty', 'key-1')).status, 422);
  assert.equal(runs(), 1);

  let release: (() => void) | undefined;
  const slow = new Router<App>()
    .onError(errorHandler())
    .use(idempotency<App>({ store: () => store, scope: (c) => c.env.user }))
    .post('/slow', async (c) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return c.text('done');
    });
  const post = () =>
    slow.fetch(
      new Request('https://x.test/slow', { method: 'POST', headers: { 'idempotency-key': 'k' } }),
      { user: 'u1' },
    );
  const running = post();
  await new Promise((resolve) => setImmediate(resolve));
  const during = await post();
  assert.equal(during.status, 409);
  assert.equal(during.headers.get('retry-after'), '1');
  release?.();
  assert.equal(await (await running).text(), 'done');
  const after = await post();
  assert.equal(after.headers.get('idempotent-replayed'), 'true');
  assert.equal(await after.text(), 'done');
});

test('a 5xx frees the key, and a response too large to keep is not run again', async () => {
  const { send, runs } = build(memoryIdempotencyStore(), { maxResponseBytes: 1000 });
  assert.equal((await send('/orders', 'key-1', { item: 'a', fail: 503 })).status, 503);
  assert.equal((await send('/orders', 'key-1', { item: 'a', fail: 503 })).status, 503);
  assert.equal(runs(), 2);
  // A 4xx is an answer and is kept.
  assert.equal((await send('/orders', 'key-2', { item: 'a', fail: 409 })).status, 409);
  assert.equal(
    (await send('/orders', 'key-2', { item: 'a', fail: 409 })).headers.get('idempotent-replayed'),
    'true',
  );
  assert.equal(runs(), 3);

  const big = await send('/big', 'key-3');
  assert.equal((await big.text()).length, 2000);
  const repeat = await send('/big', 'key-3');
  assert.equal(repeat.status, 409);
  assert.equal(runs(), 4);
});

test('idempotency refuses what it cannot decide', async () => {
  const errors: unknown[] = [];
  const down: IdempotencyStore = {
    begin: async () => {
      throw new Error('store down');
    },
    complete: async () => {},
    release: async () => {},
  };
  assert.equal((await build(down).send('/orders', 'key-1')).status, 503);
  assert.equal((await build(undefined).send('/orders', 'key-1')).status, 503);
  const odd = { ...down, begin: async () => 'yes' as never };
  assert.equal((await build(odd).send('/orders', 'key-1')).status, 503);
  const noScope = build(memoryIdempotencyStore(), { scope: () => undefined });
  assert.equal((await noScope.send('/orders', 'key-1')).status, 503);
  assert.equal(noScope.runs(), 0);
  const throwing = build(memoryIdempotencyStore(), {
    scope: () => {
      throw new Error('no session');
    },
  });
  assert.equal((await throwing.send('/orders', 'key-1')).status, 503);

  // A malformed or missing key, and a body too large to tell requests apart by.
  const strict = build(memoryIdempotencyStore(), { required: true, maxRequestBytes: 10 });
  assert.equal((await strict.send('/orders', undefined)).status, 400);
  assert.equal((await strict.send('/orders', 'has space')).status, 400);
  assert.equal((await strict.send('/orders', 'k'.repeat(256))).status, 400);
  assert.equal((await strict.send('/orders', 'key-1', { item: 'long enough' })).status, 413);
  assert.equal(strict.runs(), 0);

  // A response that cannot be recorded still goes out, and the failure is reported.
  const forgetful: IdempotencyStore = {
    begin: async () => undefined,
    complete: async () => {
      throw new Error('write failed');
    },
    release: async () => {
      throw new Error('release failed');
    },
  };
  const reported = build(forgetful, {
    onError: (error: unknown) => {
      errors.push(error);
      throw new Error('reporter bug');
    },
  });
  assert.equal((await reported.send('/orders', 'key-1')).status, 201);
  assert.equal((await reported.send('/orders', 'key-2', { item: 'a', fail: 500 })).status, 500);
  assert.equal(errors.length, 2);
});

test('idempotency and its memory store check their settings', async () => {
  const store = () => memoryIdempotencyStore();
  const scope = () => 'u';
  assert.throws(() => idempotency({ store, scope: undefined as never }), TypeError);
  assert.throws(() => idempotency({ store, scope, header: 'bad header' }), TypeError);
  assert.throws(() => idempotency({ store, scope, required: 'yes' as never }), TypeError);
  assert.throws(() => idempotency({ store, scope, methods: ['PO ST'] }), TypeError);
  assert.throws(() => idempotency({ store, scope, onError: 1 as never }), TypeError);
  for (const bad of [0, 1.5, Number.NaN, 1e9]) {
    assert.throws(() => idempotency({ store, scope, ttl: bad }), RangeError);
    assert.throws(() => idempotency({ store, scope, lock: bad }), RangeError);
  }
  assert.throws(() => idempotency({ store, scope, maxRequestBytes: -1 }), RangeError);
  assert.throws(() => idempotency({ store, scope, maxResponseBytes: Number.NaN }), RangeError);
  assert.throws(() => memoryIdempotencyStore({ maxKeys: 0 }), RangeError);

  // An unfinished request frees its key when its lock runs out; a full store refuses new keys.
  let time = 0;
  const memory = memoryIdempotencyStore({ maxKeys: 2, now: () => time });
  const record = { fingerprint: 'f', done: false };
  assert.equal(await memory.begin('a', record, 60), undefined);
  assert.deepEqual(await memory.begin('a', record, 60), record);
  assert.equal(await memory.begin('b', record, 60), undefined);
  await assert.rejects(memory.begin('c', record, 60), /full/);
  await memory.release('b');
  assert.equal(await memory.begin('c', record, 60), undefined);
  time = 61_000;
  assert.equal(await memory.begin('a', record, 60), undefined);
  assert.equal(await memory.begin('d', record, 60), undefined);
  await memory.complete('d', { fingerprint: 'f', done: true }, 60);
  assert.equal((await memory.begin('d', record, 60))?.done, true);
});
