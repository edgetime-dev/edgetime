import { evictDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { durableIdempotencyStore, durableRateLimiter } from '@edgetime/cloudflare/durable';
import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

const worker = exports.default;

function token(claims: Record<string, unknown>, secret = env.JWT_SECRET): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(env.JWT_ISSUER)
    .setAudience(env.JWT_AUDIENCE)
    .setExpirationTime('2m')
    .sign(new TextEncoder().encode(secret));
}

function request(path: string, init: RequestInit & { bearer?: string } = {}): Request {
  const headers = new Headers(init.headers);
  // Cloudflare's edge sets the visitor's address on every request; the API limit counts by it.
  if (!headers.has('cf-connecting-ip')) headers.set('cf-connecting-ip', '203.0.113.7');
  if (init.bearer) headers.set('authorization', `Bearer ${init.bearer}`);
  return new Request(`https://api.example.com${path}`, { ...init, headers });
}

describe('example API in workerd', () => {
  it('serves health with a request ID and security headers', async () => {
    const response = await worker.fetch(request('/health'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
    expect(response.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('answers unknown routes and methods with problem details', async () => {
    const missing = await worker.fetch(request('/nope'));
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type')).toContain('application/problem+json');
    const body = await missing.json<{ title: string; requestId: string }>();
    expect(body.title).toBe('Not Found');
    expect(body.requestId).toBe(missing.headers.get('x-request-id'));

    const wrong = await worker.fetch(request('/health', { method: 'DELETE' }));
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
  });

  it('requires a valid token under /v1', async () => {
    const anonymous = await worker.fetch(request('/v1/me'));
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('www-authenticate')).toBe('Bearer');

    const forged = await token({ sub: 'u1' }, 'another-secret-another-secret-012345');
    expect((await worker.fetch(request('/v1/me', { bearer: forged }))).status).toBe(401);

    const valid = await token({ sub: 'u1', scope: 'reports:write' });
    const me = await worker.fetch(request('/v1/me', { bearer: valid }));
    expect(await me.json()).toEqual({ subject: 'u1', scopes: ['reports:write'] });
  });

  it('enforces scope, validates input and creates a report', async () => {
    const post = (bearer: string, body: unknown) =>
      worker.fetch(
        request('/v1/reports', {
          method: 'POST',
          bearer,
          body: JSON.stringify(body),
          headers: { 'content-type': 'application/json' },
        }),
      );

    const reader = await token({ sub: 'u2', scope: 'reports:read' });
    expect((await post(reader, { title: 'x' })).status).toBe(403);

    const writer = await token({ sub: 'u2', scope: 'reports:write' });
    const invalid = await post(writer, { title: '' });
    expect(invalid.status).toBe(422);
    expect((await invalid.json<{ errors: unknown[] }>()).errors).toEqual([
      { path: 'title', message: 'Must be 1 to 200 characters' },
    ]);

    const created = await post(writer, { title: 'Quarterly' });
    expect(created.status).toBe(201);
    expect((await created.json<{ title: string }>()).title).toBe('Quarterly');
  });

  it('creates a report once however often it is retried with one key', async () => {
    const bearer = await token({ sub: 'u5', scope: 'reports:write' });
    const post = (key: string, title: string) =>
      worker.fetch(
        request('/v1/reports', {
          method: 'POST',
          bearer,
          body: JSON.stringify({ title }),
          headers: { 'content-type': 'application/json', 'idempotency-key': key },
        }),
      );
    const first = await post('retry-1', 'Once');
    expect(first.status).toBe(201);
    const { id } = await first.json<{ id: string }>();

    const again = await post('retry-1', 'Once');
    expect(again.status).toBe(201);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect((await again.json<{ id: string }>()).id).toBe(id);
    // Replayed through the same middleware, so it still carries this request's own ID.
    expect(again.headers.get('x-request-id')).not.toBe(first.headers.get('x-request-id'));

    expect((await post('retry-1', 'Different')).status).toBe(422);
    const other = await post('retry-2', 'Once');
    expect((await other.json<{ id: string }>()).id).not.toBe(id);

    // Two requests with one key at the same moment: one runs, the other is told to wait or gets
    // its answer, and only one report exists.
    const [a, b] = await Promise.all([post('race-1', 'Race'), post('race-1', 'Race')]);
    const statuses = [a.status, b.status].sort();
    expect(statuses[0]).toBe(201);
    expect([201, 409]).toContain(statuses[1]);
    if (statuses[1] === 201) {
      expect((await a.json<{ id: string }>()).id).toBe((await b.json<{ id: string }>()).id);
    }
  });

  it('keeps an idempotency record until it expires, then clears it', async () => {
    const store = durableIdempotencyStore(exports.Idempotency);
    const record = { fingerprint: 'f', done: false };
    expect(await store.begin('k-1', record, 60)).toBeUndefined();
    expect(await store.begin('k-1', { fingerprint: 'g', done: false }, 60)).toEqual(record);
    await store.complete('k-1', { fingerprint: 'f', done: true }, 60);
    expect((await store.begin('k-1', record, 60))?.done).toBe(true);
    await store.release('k-1');
    expect(await store.begin('k-1', record, 60)).toBeUndefined();

    // The record lives in storage, and its alarm clears it only once it has expired.
    const object = exports.Idempotency.getByName('k-1');
    await evictDurableObject(object);
    expect(await store.begin('k-1', record, 60)).toEqual(record);
    expect(await runDurableObjectAlarm(object)).toBe(true);
    expect(await store.begin('k-1', record, 60)).toEqual(record);

    const brief = exports.Idempotency.getByName('k-2');
    expect(await brief.begin(record, 1)).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await runDurableObjectAlarm(brief);
    expect(await brief.begin(record, 60)).toBeUndefined();
    const fresh = exports.Idempotency.getByName('k-3');
    let thrown: unknown;
    try {
      await fresh.begin(record, 0);
    } catch (error) {
      thrown = error;
    }
    // Awaited directly: an RPC promise is not a plain promise, and `expect().rejects` misreads it.
    expect(thrown).toBeInstanceOf(RangeError);
    expect(() => durableIdempotencyStore(undefined as never)).toThrow(TypeError);
  });

  it('stores files in both buckets and reads from the replica when the first has no copy', async () => {
    const bearer = await token({ sub: 'u3', scope: 'files:write' });
    const put = await worker.fetch(
      request('/v1/files/notes.txt', { method: 'PUT', bearer, body: 'hello' }),
    );
    expect(put.status).toBe(204);
    expect(await (await env.FILES.get('files/notes.txt'))?.text()).toBe('hello');
    await expect
      .poll(async () => (await env.FILES_REPLICA?.get('files/notes.txt'))?.text())
      .toBe('hello');

    await env.FILES.delete('files/notes.txt');
    const read = await worker.fetch(request('/v1/files/notes.txt', { bearer }));
    expect(read.status).toBe(200);
    expect(new TextDecoder().decode(await read.arrayBuffer())).toBe('hello');

    expect((await worker.fetch(request('/v1/files/absent.txt', { bearer }))).status).toBe(404);
    expect((await worker.fetch(request('/v1/files/Bad%20Name', { bearer }))).status).toBe(400);
    // An encoded slash cannot make a parameter reach outside its place.
    expect((await worker.fetch(request('/v1/files/..%2Fsecret', { bearer }))).status).toBe(404);
  });

  it('bounds a body sent without a declared length', async () => {
    const bearer = await token({ sub: 'u4', scope: 'files:write' });
    const streamed = (bytes: number) =>
      request('/v1/files/big.bin', {
        method: 'PUT',
        bearer,
        body: new ReadableStream({
          start(controller) {
            for (let sent = 0; sent < bytes; sent += 64 * 1024) {
              controller.enqueue(new Uint8Array(Math.min(64 * 1024, bytes - sent)));
            }
            controller.close();
          },
        }),
        duplex: 'half',
      } as RequestInit & { bearer: string });
    expect((await worker.fetch(streamed(256 * 1024))).status).toBe(204);
    expect((await worker.fetch(streamed(256 * 1024 + 1))).status).toBe(413);
  });

  it('refuses API requests that arrive without a client address', async () => {
    const anonymous = request('/v1/me');
    anonymous.headers.delete('cf-connecting-ip');
    expect((await worker.fetch(anonymous)).status).toBe(503);
  });

  it('counts exactly in the Durable Object limiter', async () => {
    const limiter = exports.StrictLimiter.getByName('test-key');
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await limiter.hit(3, 60));
    expect(results.map((r) => r.success)).toEqual([true, true, true, false]);
    expect(results.map((r) => r.remaining)).toEqual([2, 1, 0, 0]);

    const other = await exports.StrictLimiter.getByName('other-key').hit(3, 60);
    expect(other.success).toBe(true);
  });

  it('keeps the limiter count across eviction and clears it when the window ends', async () => {
    const limiter = exports.StrictLimiter.getByName('window-key');
    expect((await limiter.hit(2, 60)).remaining).toBe(1);

    // The count lives in storage, not only in the instance's memory.
    await evictDurableObject(limiter);
    const second = await limiter.hit(2, 60);
    expect(second).toMatchObject({ success: true, remaining: 0 });
    expect((await limiter.hit(2, 60)).success).toBe(false);

    // A request for more than the limit is refused without consuming anything.
    const fresh = exports.StrictLimiter.getByName('delta-key');
    expect(await fresh.hit(3, 60, 5)).toMatchObject({ success: false, remaining: 3 });
    expect((await fresh.hit(3, 60, 3)).success).toBe(true);

    // An alarm that fires while the window is still open leaves the count alone.
    expect(await runDurableObjectAlarm(limiter)).toBe(true);
    expect((await limiter.hit(2, 60)).success).toBe(false);

    // Once a window is over, its alarm clears the key and the next request starts afresh.
    const brief = exports.StrictLimiter.getByName('brief-key');
    expect((await brief.hit(1, 0.05)).success).toBe(true);
    expect((await brief.hit(1, 0.05)).success).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 80));
    await runDurableObjectAlarm(brief);
    expect(await brief.hit(1, 0.05)).toMatchObject({ success: true, remaining: 0 });
  });

  it('keeps separate counts for limiters with different settings on one namespace', async () => {
    const loose = durableRateLimiter(exports.StrictLimiter, { limit: 100, period: 3600 });
    const strict = durableRateLimiter(exports.StrictLimiter, { limit: 1, period: 60 });
    for (let i = 0; i < 3; i++) await loose.limit({ key: 'shared' });
    expect((await strict.limit({ key: 'shared' })).success).toBe(true);
    expect((await strict.limit({ key: 'shared' })).success).toBe(false);
    expect((await loose.limit({ key: 'shared' })).remaining).toBe(96);
    expect(() => durableRateLimiter(exports.StrictLimiter, { limit: 0, period: 60 })).toThrow(
      RangeError,
    );
    // A window with no end would never reopen, and one under a millisecond never limits.
    for (const period of [1e306, 1e15, 1e-7]) {
      expect(() => durableRateLimiter(exports.StrictLimiter, { limit: 1, period })).toThrow(
        RangeError,
      );
    }
  });
});
