import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accessSubject, accessToken, createAccessVerifier } from '../src/access.ts';
import {
  byQueue,
  cached,
  connectingIp,
  consumeBatch,
  type QueueMessage,
  type ResponseCache,
  verifyTurnstile,
} from '../src/index.ts';

function message(id: string, body: unknown, attempts = 1) {
  const outcome: { acked: boolean; retried?: { delaySeconds?: number } } = { acked: false };
  const value: QueueMessage = {
    id,
    body,
    attempts,
    ack: () => {
      outcome.acked = true;
    },
    retry: (options) => {
      outcome.retried = options ?? {};
    },
  };
  return { value, outcome };
}

test('consumeBatch acks successes and retries failures one message at a time', async () => {
  const ok = message('1', { n: 1 });
  const bad = message('2', { n: -1 }, 3);
  const malformed = message('3', 'not an object');
  const failures: string[] = [];

  await consumeBatch<{ n: number }>(
    { queue: 'jobs', messages: [ok.value, bad.value, malformed.value] },
    async (body) => {
      if (body.n < 0) throw new Error('negative');
    },
    {
      parse: (body) => {
        if (typeof body !== 'object' || body === null) throw new TypeError('malformed');
        return body as { n: number };
      },
      onError: (error, failed, queue) => {
        failures.push(`${queue}/${failed.id}/${(error as Error).name}`);
      },
    },
  );

  assert.deepEqual(ok.outcome, { acked: true });
  assert.deepEqual(bad.outcome, { acked: false, retried: { delaySeconds: 120 } });
  assert.deepEqual(malformed.outcome, { acked: false, retried: { delaySeconds: 30 } });
  assert.deepEqual(failures, ['jobs/2/Error', 'jobs/3/TypeError']);
});

test('consumeBatch settles every message even when the reporter or delay function throws', async () => {
  const bad = message('1', null);
  const good = message('2', 'ok');
  await consumeBatch(
    { queue: 'jobs', messages: [bad.value, good.value] },
    async (body) => {
      if (body === null) throw new Error('x');
    },
    {
      onError: () => {
        throw new Error('logger down');
      },
      retryDelay: () => {
        throw new Error('bad delay');
      },
    },
  );
  assert.ok(bad.outcome.retried);
  assert.ok(good.outcome.acked);
  await assert.rejects(
    consumeBatch({ queue: 'jobs', messages: [good.value] }, async () => {}, {
      concurrency: Number.NaN,
    }),
    RangeError,
  );
});

test('byQueue dispatches on the queue name and refuses unknown queues', async () => {
  const seen: string[] = [];
  const consumers = { jobs: async () => void seen.push('jobs'), toString: undefined };
  await byQueue({ queue: 'jobs', messages: [] }, consumers);
  assert.deepEqual(seen, ['jobs']);
  assert.throws(() => byQueue({ queue: 'other', messages: [] }, consumers), /No consumer/);
  assert.throws(
    () => byQueue({ queue: 'constructor', messages: [] }, { jobs: undefined }),
    /No consumer/,
  );
});

test('cached loads once, then serves from the cache', async () => {
  const store = new Map<string, Response>();
  const cache: ResponseCache = {
    match: async (key) => store.get(key)?.clone(),
    put: async (key, response) => void store.set(key, response),
  };
  let loads = 0;
  const load = async () => ({ n: ++loads });
  const pending: Promise<unknown>[] = [];
  const options = {
    cache,
    key: 'grant/v1/abc',
    ttl: 60,
    waitUntil: (p: Promise<unknown>) => void pending.push(p),
  };

  assert.deepEqual(await cached(options, load), { n: 1 });
  await Promise.all(pending);
  assert.deepEqual(await cached(options, load), { n: 1 });
  assert.equal(loads, 1);
  const [key, stored] = [...store][0]!;
  assert.equal(key, 'https://cache.invalid/?key=grant%2Fv1%2Fabc');
  assert.equal(stored.headers.get('cache-control'), 'max-age=60');

  assert.deepEqual(await cached({ ...options, cache: undefined }, load), { n: 2 });
  assert.equal(await cached({ ...options, key: 'missing' }, async () => undefined), undefined);
  assert.equal(store.size, 1);
});

test('verifyTurnstile fails closed and checks host name and action', async () => {
  const sent: Record<string, string>[] = [];
  const answering =
    (body: unknown, status = 200): typeof fetch =>
    async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(body), { status });
    };
  const ok = { success: true, hostname: 'shop.example.test', action: 'checkout' };
  const base = {
    secret: 's3cret',
    token: 'tok',
    hostname: 'shop.example.test',
    action: 'checkout',
  };
  const reason = async (options: Parameters<typeof verifyTurnstile>[0]) => {
    const result = await verifyTurnstile(options);
    return result.success ? 'success' : result.reason;
  };

  const passed = await verifyTurnstile({
    ...base,
    remoteIp: '203.0.113.7',
    idempotencyKey: 'k1',
    fetch: answering(ok),
  });
  assert.equal(passed.success, true);
  assert.deepEqual(sent[0], {
    secret: 's3cret',
    response: 'tok',
    remoteip: '203.0.113.7',
    idempotency_key: 'k1',
  });

  const never: typeof fetch = () => assert.fail('Siteverify must not be called');
  assert.equal(await reason({ ...base, secret: undefined, fetch: never }), 'not-configured');
  assert.equal(await reason({ ...base, token: '', fetch: never }), 'missing-token');
  assert.equal(await reason({ ...base, token: 'x'.repeat(2049), fetch: never }), 'missing-token');

  const refuse = (...codes: string[]) => answering({ success: false, 'error-codes': codes });
  assert.equal(await reason({ ...base, fetch: refuse('timeout-or-duplicate') }), 'rejected');
  assert.equal(await reason({ ...base, fetch: refuse('invalid-input-secret') }), 'not-configured');
  assert.equal(await reason({ ...base, fetch: refuse('internal-error') }), 'unavailable');
  assert.equal(await reason({ ...base, fetch: answering('oops', 502) }), 'unavailable');
  assert.equal(
    await reason({ ...base, fetch: () => Promise.reject(new Error('network')) }),
    'unavailable',
  );
  assert.equal(
    await reason({ ...base, hostname: ['other.example.test'], fetch: answering(ok) }),
    'hostname-mismatch',
  );
  assert.equal(await reason({ ...base, action: 'login', fetch: answering(ok) }), 'action-mismatch');
  assert.equal(await reason({ ...base, fetch: answering({ success: true }) }), 'hostname-mismatch');
});

test('reads the Cloudflare visitor address and Access token headers', async () => {
  const request = new Request('https://example.test', {
    headers: { 'cf-connecting-ip': '203.0.113.7', 'cf-access-jwt-assertion': 'a.b.c' },
  });
  assert.equal(connectingIp(request), '203.0.113.7');
  assert.equal(connectingIp(new Request('https://example.test')), undefined);
  assert.equal(accessToken(request), 'a.b.c');
  assert.equal(accessToken(new Request('https://example.test')), undefined);

  const verify = createAccessVerifier({
    teamDomain: 'https://team.cloudflareaccess.example/',
    audience: 'aud-tag',
  });
  await assert.rejects(verify('not-a-jwt'), (error: { status?: number }) => error.status === 401);
});

test('cached treats a failing or unreadable cache as a miss', async () => {
  const load = async () => ({ n: 1 });
  const failing: ResponseCache = {
    match: () => Promise.reject(new Error('cache down')),
    put: () => Promise.reject(new Error('cache down')),
  };
  assert.deepEqual(await cached({ cache: failing, key: 'k', ttl: 60 }, load), { n: 1 });
  const corrupt: ResponseCache = {
    match: async () => new Response('not json'),
    put: async () => {},
  };
  assert.deepEqual(await cached({ cache: corrupt, key: 'k', ttl: 60 }, load), { n: 1 });
});

test('accessSubject falls back to common_name for service tokens', () => {
  assert.equal(accessSubject({ sub: 'user-1', common_name: 'svc' }), 'user-1');
  assert.equal(accessSubject({ sub: '', common_name: 'svc.access' }), 'svc.access');
  assert.equal(accessSubject({ sub: '' }), undefined);
});

test('retry delays are clamped to what a queue accepts, and unstorable values are still returned', async () => {
  const delays: (number | undefined)[] = [];
  const failing = (attempts: number) => ({
    id: String(attempts),
    body: null,
    attempts,
    ack() {},
    retry(options?: { delaySeconds?: number }) {
      const delay = options?.delaySeconds;
      if (delay !== undefined && (!Number.isInteger(delay) || delay > 43_200)) {
        throw new TypeError('invalid delay');
      }
      delays.push(delay);
    },
  });
  const delayFor = [Number.POSITIVE_INFINITY, 1.5, 1e9];
  await consumeBatch(
    { queue: 'jobs', messages: [failing(1), failing(2), failing(3)] },
    async () => {
      throw new Error('x');
    },
    { retryDelay: (attempts) => delayFor[attempts - 1] ?? 0 },
  );
  assert.deepEqual(delays, [43_200, 1, 43_200]);

  const store = new Map<string, Response>();
  const cache: ResponseCache = {
    match: async (key) => store.get(key)?.clone(),
    put: async (key, response) => void store.set(key, response),
  };
  const big = await cached({ cache, key: 'k', ttl: 60 }, async () => ({ n: 1n }));
  assert.deepEqual(big, { n: 1n });
  assert.equal(store.size, 0);
  assert.equal(await cached({ cache, key: '\ud800', ttl: 60 }, async () => 'loaded'), 'loaded');
});

test('cached serves a stale entry while it reloads, and instead of a failing load', async (t) => {
  const store = new Map<string, Response>();
  const cache: ResponseCache = {
    match: async (key) => store.get(key)?.clone(),
    put: async (key, response) => void store.set(key, response),
  };
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  let loads = 0;
  let failing = false;
  const load = async () => {
    if (failing) throw new Error('origin down');
    return { n: ++loads };
  };
  const pending: Promise<unknown>[] = [];
  const options = {
    cache,
    key: 'profile/v1/1',
    ttl: 60,
    staleWhileRevalidate: 30,
    waitUntil: (p: Promise<unknown>) => void pending.push(p),
  };
  assert.deepEqual(await cached(options, load), { n: 1 });
  await Promise.all(pending.splice(0));
  assert.equal([...store.values()][0]?.headers.get('cache-control'), 'max-age=90');

  // Expired but within the grace period: the old value now, the new one in the background.
  now += 70_000;
  assert.deepEqual(await cached(options, load), { n: 1 });
  await Promise.all(pending.splice(0));
  assert.equal(loads, 2);
  assert.deepEqual(await cached(options, load), { n: 2 });

  // Without waitUntil a stale entry is reloaded in line, and kept when the load fails.
  now += 70_000;
  failing = true;
  const inline = { ...options, waitUntil: undefined };
  assert.deepEqual(await cached(inline, load), { n: 2 });
  failing = false;
  assert.deepEqual(await cached(inline, load), { n: 3 });

  // Without a grace period an expired entry is a miss.
  now += 70_000;
  assert.deepEqual(await cached({ ...options, staleWhileRevalidate: 0 }, load), { n: 4 });
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(cached({ ...options, staleWhileRevalidate: bad }, load), RangeError);
  }
});

test('a stale entry is reloaded by one request at a time', async (t) => {
  const store = new Map<string, Response>();
  const cache: ResponseCache = {
    match: async (key) => store.get(key)?.clone(),
    put: async (key, response) => void store.set(key, response),
  };
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  let loads = 0;
  let release: (() => void) | undefined;
  let failing = false;
  const load = async () => {
    const n = ++loads;
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    if (failing) throw new Error('origin down');
    return { n };
  };
  const pending: Promise<unknown>[] = [];
  const options = {
    cache,
    key: 'profile/v1/2',
    ttl: 60,
    staleWhileRevalidate: 30,
    waitUntil: (p: Promise<unknown>) => void pending.push(p),
  };
  const first = cached(options, load);
  await new Promise((resolve) => setImmediate(resolve));
  release?.();
  assert.deepEqual(await first, { n: 1 });
  await Promise.all(pending.splice(0));

  // Three requests find it expired; only the first starts a load.
  now += 70_000;
  for (let i = 0; i < 3; i++) assert.deepEqual(await cached(options, load), { n: 1 });
  assert.equal(loads, 2);
  // The mark keeps the entry in the cache no longer than it would have stayed.
  assert.equal([...store.values()][0]?.headers.get('cache-control'), 'max-age=20');
  release?.();
  await Promise.all(pending.splice(0));
  assert.deepEqual(await cached(options, load), { n: 2 });
  assert.equal([...store.values()][0]?.headers.get('cache-control'), 'max-age=90');

  // A reload that fails is tried again once the mark has run out, and not before.
  now += 70_000;
  failing = true;
  assert.deepEqual(await cached(options, load), { n: 2 });
  release?.();
  await Promise.all(pending.splice(0));
  now += 5000;
  assert.deepEqual(await cached(options, load), { n: 2 });
  assert.equal(loads, 3);
  now += 6000;
  failing = false;
  assert.deepEqual(await cached(options, load), { n: 2 });
  assert.equal(loads, 4);
  release?.();
  await Promise.all(pending.splice(0));
  assert.deepEqual(await cached(options, load), { n: 4 });
});
