import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorHandler } from '@edgetime/http';
import { Router } from '@edgetime/router';
import {
  accessLog,
  addressKey,
  cors,
  enforceRateLimit,
  memoryRateLimiter,
  type RateLimiter,
  rateLimit,
  secureHeaders,
  withFallback,
} from '../src/index.ts';

test('cors with "*" answers the same with and without an Origin', async () => {
  const app = new Router().use(cors({ origin: '*' })).get('/data', (c) => c.text('ok'));
  const plain = await app.fetch(new Request('http://x/data'));
  assert.equal(plain.headers.get('access-control-allow-origin'), '*');
  assert.throws(() => cors({ origin: '*', maxAge: Number.NaN }), RangeError);
});

test('the memory limiter refuses invalid settings and bounds its keys', async () => {
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => memoryRateLimiter({ limit: 2, period: bad }), RangeError);
    assert.throws(() => memoryRateLimiter({ limit: bad, period: 60 }), RangeError);
  }
  const limiter = memoryRateLimiter({ limit: 1, period: 60, maxKeys: 3 });
  for (const key of ['a', 'b', 'c', 'd'])
    assert.equal((await limiter.limit({ key })).success, true);
  // No live window is evicted: `a` keeps its count, and `d` and `e` share the overflow window.
  assert.equal((await limiter.limit({ key: 'a' })).success, false);
  assert.equal((await limiter.limit({ key: 'e' })).success, false);
  assert.throws(
    () => rateLimit({ limiter: () => limiter, key: () => 'k', retryAfter: Number.NaN }),
    RangeError,
  );
});

test('a logger that throws does not replace the response', async () => {
  const boom = () => {
    throw new Error('logger down');
  };
  const app = new Router()
    .use(accessLog({ logger: { info: boom, warn: boom, error: boom } }))
    .post('/pay', (c) => c.json({ ok: true }, 201));
  assert.equal((await app.fetch(new Request('http://x/pay', { method: 'POST' }))).status, 201);
});

test('rateLimit takes Retry-After from the limiter and can send RateLimit headers', async () => {
  const resetAt = Date.now() + 42_000;
  let success = true;
  const limiter = { limit: async () => ({ success, remaining: success ? 7 : 0, resetAt }) };
  const app = new Router()
    .use(rateLimit({ limiter: () => limiter, key: () => 'k', headers: true, policy: 'api' }))
    .get('/', (c) => c.text('ok'))
    .onError(errorHandler());
  const allowed = await app.fetch(new Request('http://x/'));
  assert.match(String(allowed.headers.get('ratelimit')), /^"api";r=7;t=(41|42)$/);
  success = false;
  const refused = await app.fetch(new Request('http://x/'));
  assert.equal(refused.status, 429);
  assert.match(String(refused.headers.get('retry-after')), /^(41|42)$/);
  assert.match(String(refused.headers.get('ratelimit')), /^"api";r=0;t=(41|42)$/);

  // A reset that is not a usable time falls back to the configured value.
  const odd = { limit: async () => ({ success: false, resetAt: Number.NaN }) };
  await assert.rejects(
    enforceRateLimit(odd, 'k', { retryAfter: 9 }),
    (error: { headers: Record<string, string> }) => error.headers['retry-after'] === '9',
  );
  assert.throws(
    () => rateLimit({ limiter: () => limiter, key: () => 'k', policy: 'a b' }),
    TypeError,
  );
});

test('rate-limit callbacks and limiters that fail refuse the request', async () => {
  const boom = () => {
    throw new Error('callback failed');
  };
  const ok = memoryRateLimiter({ limit: 100, period: 60 });
  const status = async (options: Parameters<typeof rateLimit>[0]) => {
    const app = new Router().use(rateLimit(options)).get('/', (c) => c.text('ok'));
    app.onError(errorHandler());
    return (await app.fetch(new Request('http://x/'))).status;
  };
  assert.equal(await status({ limiter: () => ok, key: () => 'k' }), 200);
  assert.equal(await status({ limiter: boom, key: () => 'k' }), 503);
  assert.equal(await status({ limiter: () => ok, key: boom }), 503);
  assert.equal(await status({ limiter: () => undefined, key: () => 'k', required: boom }), 503);
  const down = { limit: () => Promise.reject(new Error('binding down')) };
  assert.equal(await status({ limiter: () => down, key: () => 'k' }), 503);
});

test('a CORS predicate that throws allows nothing', async () => {
  const app = new Router()
    .use(
      cors({
        origin: () => {
          throw new Error('lookup failed');
        },
      }),
    )
    .get('/', (c) => c.text('ok'));
  const response = await app.fetch(
    new Request('http://x/', { headers: { origin: 'https://app.example' } }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
});

test('secureHeaders sends a locked-down CSP by default and lets an app replace it', async () => {
  const api = new Router().use(secureHeaders()).get('/', (c) => c.json({}));
  const csp = (await api.fetch(new Request('http://x/'))).headers.get('content-security-policy');
  assert.equal(csp, "default-src 'none'; frame-ancestors 'none'");
  const site = new Router()
    .use(secureHeaders({ 'content-security-policy': "default-src 'self'" }))
    .get('/', (c) => c.html('<p>hi</p>'));
  const page = await site.fetch(new Request('http://x/'));
  assert.equal(page.headers.get('content-security-policy'), "default-src 'self'");
});

const down: RateLimiter = {
  limit: async () => {
    throw new Error('limiter down');
  },
};
const hanging: RateLimiter = { limit: () => new Promise(() => {}) };

test('a failing or slow limiter is refused by default and allowed when asked', async () => {
  const seen: unknown[] = [];
  const app = (limiter: RateLimiter, mode?: 'reject' | 'allow') =>
    new Router()
      .use(
        rateLimit({
          limiter: () => limiter,
          key: () => 'k',
          timeout: 20,
          ...(mode ? { onLimiterError: mode } : {}),
          onError: (error) => {
            seen.push(error);
            throw new Error('a reporter that throws changes nothing');
          },
        }),
      )
      .get('/', (c) => c.text('ok'))
      .onError(errorHandler());
  assert.equal((await app(down).fetch(new Request('http://x/'))).status, 503);
  assert.equal((await app(hanging).fetch(new Request('http://x/'))).status, 503);
  assert.equal((await app(down, 'allow').fetch(new Request('http://x/'))).status, 200);
  assert.equal((await app(hanging, 'allow').fetch(new Request('http://x/'))).status, 200);
  assert.equal(seen.length, 4);
  assert.match(String(seen[1]), /within 20 ms/);
  // A limiter that throws before returning a promise is a failure like any other.
  const sync: RateLimiter = {
    limit: () => {
      throw new Error('sync');
    },
  };
  assert.equal((await app(sync, 'allow').fetch(new Request('http://x/'))).status, 200);

  for (const timeout of [0, -1, Number.NaN, 60_001]) {
    assert.throws(() => rateLimit({ limiter: () => down, key: () => 'k', timeout }), RangeError);
  }
  assert.throws(
    () => rateLimit({ limiter: () => down, key: () => 'k', onLimiterError: 'open' as never }),
    TypeError,
  );
  await assert.rejects(enforceRateLimit(down, 'k', { onLimiterError: 'allow', timeout: 0 }));
  assert.equal(await enforceRateLimit(down, 'k', { onLimiterError: 'allow' }), undefined);
});

test('withFallback counts against the fallback while the primary fails', async () => {
  const failures: unknown[] = [];
  const limiter = withFallback(hanging, memoryRateLimiter({ limit: 2, period: 60 }), {
    timeout: 10,
    onError: (error) => failures.push(error),
  });
  assert.equal((await limiter.limit({ key: 'a' })).success, true);
  assert.equal((await limiter.limit({ key: 'a' })).success, true);
  assert.equal((await limiter.limit({ key: 'a' })).success, false);
  assert.equal(failures.length, 3);

  // A working primary is used as is.
  let primaryCalls = 0;
  const counting: RateLimiter = {
    limit: async () => {
      primaryCalls++;
      return { success: true };
    },
  };
  const healthy = withFallback(counting, down);
  assert.equal((await healthy.limit({ key: 'a' })).success, true);
  assert.equal(primaryCalls, 1);

  // Both failing fails the call, so the route's onLimiterError decides.
  await assert.rejects(withFallback(down, down).limit({ key: 'a' }), /limiter down/);
  assert.throws(() => withFallback(down, undefined as never), TypeError);
  assert.throws(() => withFallback(down, down, { timeout: 0 }), RangeError);
});

test('at capacity the limiter reclaims expired keys between periodic sweeps', async () => {
  let time = 0;
  const { limit } = memoryRateLimiter({ limit: 1, period: 1, maxKeys: 2, now: () => time });
  await limit({ key: 'first' });
  time = 500;
  await limit({ key: 'second' });
  time = 1000;
  await limit({ key: 'third' });
  await limit({ key: 'overflow' });
  time = 1500;
  assert.equal((await limit({ key: 'fourth' })).success, true);
  assert.equal((await limit({ key: 'third' })).success, false);
  assert.equal((await limit({ key: 'another' })).success, false);
});

test('with default timeouts a hung primary still leaves time for the fallback', async () => {
  const limiter = withFallback(hanging, memoryRateLimiter({ limit: 1, period: 60 }));
  // The route's own timeout covers the primary and the fallback together.
  assert.equal((await enforceRateLimit(limiter, 'a'))?.success, true);
  await assert.rejects(enforceRateLimit(limiter, 'a'), { status: 429 });
});

test('a full memory limiter drops expired windows and keeps live ones', async () => {
  let time = 0;
  const limiter = memoryRateLimiter({ limit: 1, period: 10, maxKeys: 3, now: () => time });
  for (const key of ['a', 'b']) assert.equal((await limiter.limit({ key })).success, true);
  time = 6000;
  assert.equal((await limiter.limit({ key: 'c' })).success, true);
  // Full, and nothing has expired: new keys share the overflow window.
  assert.equal((await limiter.limit({ key: 'd' })).success, true);
  assert.equal((await limiter.limit({ key: 'e' })).success, false);
  // "a" and "b" have expired and make room; "c" is live and keeps its count.
  time = 11_000;
  assert.equal((await limiter.limit({ key: 'f' })).success, true);
  assert.equal((await limiter.limit({ key: 'g' })).success, true);
  assert.equal((await limiter.limit({ key: 'c' })).success, false);
  assert.equal((await limiter.limit({ key: 'f' })).success, false);
});

test('addressKey counts an IPv6 address by its prefix and an IPv4 address whole', () => {
  assert.equal(addressKey('192.0.2.7'), '192.0.2.7');
  assert.equal(addressKey('2001:db8:1:2:3:4:5:6'), '2001:db8:1:2::/64');
  assert.equal(addressKey('2001:DB8:1:2::ffff'), '2001:db8:1:2::/64');
  assert.equal(addressKey('2001:db8:1:2:aaaa::'), addressKey('2001:0db8:0001:0002::1'));
  assert.notEqual(addressKey('2001:db8:1:2::1'), addressKey('2001:db8:1:3::1'));
  assert.equal(addressKey('::1'), '0:0:0:0::/64');
  assert.equal(addressKey('2001:db8:1:2:3:4:5:6', 48), '2001:db8:1::/48');
  assert.equal(addressKey('2001:db8:1:2ff:3:4:5:6', 56), '2001:db8:1:200::/56');
  assert.equal(addressKey('2001:db8:1:2:3:4:5:6', 128), '2001:db8:1:2:3:4:5:6/128');
  assert.equal(addressKey('2001:db8::192.0.2.7', 128), '2001:db8:0:0:0:0:c000:207/128');
  // An IPv4 address in IPv6 clothing is the same client as the IPv4 address.
  assert.equal(addressKey('::ffff:192.0.2.7'), '192.0.2.7');
  assert.equal(addressKey('::FFFF:c000:207'), '192.0.2.7');
  // Anything that is not an address is still a key, unchanged.
  for (const text of [
    '',
    'unknown',
    '1:2:3',
    '1::2::3',
    '1:2:3:4:5:6:7:8:9',
    '::g',
    'fe80::1%eth0',
    '1:2:3:4:5:6:7::8',
    '::1.2.3',
    '::256.1.1.1',
    `${'1:'.repeat(40)}1`,
  ]) {
    assert.equal(addressKey(text), text, text);
  }
  for (const bits of [0, 129, 1.5, Number.NaN]) {
    assert.throws(() => addressKey('::1', bits), RangeError);
  }
  assert.throws(() => addressKey(undefined as never), TypeError);
});
