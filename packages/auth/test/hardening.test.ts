import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorHandler } from '@edgetime/http';
import { Router } from '@edgetime/router';
import { SignJWT } from 'jose';
import { requireScopes, seal, unauthorized, unseal } from '../src/index.ts';
import { createJwtVerifier, jwtAuth } from '../src/jwt.ts';
import { createSessionCodec } from '../src/session.ts';

const SECRET = 'k'.repeat(32);

test('a challenge with text a header cannot carry is still a 401', async () => {
  const app = new Router()
    .get('/', () => {
      throw unauthorized({
        errorDescription: 'Token abgelaufen – bitte neu anmelden',
        realm: 'a\u0001b',
      });
    })
    .onError(errorHandler());
  const response = await app.fetch(new Request('http://x/'));
  assert.equal(response.status, 401);
  assert.match(
    response.headers.get('www-authenticate') ?? '',
    /error_description="Token abgelaufen/,
  );
});

test('invalid verifier numbers are refused when the verifier is built', () => {
  const base = { keys: { secret: SECRET }, issuer: 'i', audience: 'a' };
  assert.throws(() => createJwtVerifier({ ...base, maxTokenLength: Number.NaN }), RangeError);
  for (const clockTolerance of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    assert.throws(() => createJwtVerifier({ ...base, clockTolerance }), RangeError);
  }
});

test('a short retired secret fails every call, not only the ones that reach it', async () => {
  const token = await seal(SECRET, 'dl', { a: 1 }, Math.floor(Date.now() / 1000) + 60);
  await assert.rejects(unseal(token, 'dl', SECRET, ['']), /at least 32/);
  assert.throws(
    () => createSessionCodec({ secret: SECRET, previous: ['short'], ttl: 60 }),
    /at least 32/,
  );
});

test('a token has one accepted spelling: unused trailing bits are refused', async () => {
  const next = (text: string): string => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    return text.slice(0, -1) + alphabet[alphabet.indexOf(text.at(-1)!) + 1];
  };
  const jwt = await new SignJWT({ sub: 'u' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('i')
    .setAudience('a')
    .setExpirationTime('2m')
    .sign(new TextEncoder().encode(SECRET));
  const verify = createJwtVerifier({ keys: { secret: SECRET }, issuer: 'i', audience: 'a' });
  assert.equal((await verify(jwt)).sub, 'u');
  await assert.rejects(verify(next(jwt)), { status: 401 });

  const codec = createSessionCodec<{ a: number }>({ secret: SECRET, ttl: 60 });
  const session = await codec.seal({ a: 1 });
  assert.deepEqual(await codec.open(session), { a: 1 });
  assert.equal(await codec.open(next(session)), undefined);
});

test('maxTokenAge refuses old tokens and is checked when the verifier is built', async () => {
  const verify = createJwtVerifier({
    keys: { secret: SECRET },
    issuer: 'https://issuer.test',
    audience: 'api',
    maxTokenAge: '1m',
  });
  const sign = (issuedAt?: number) => {
    const jwt = new SignJWT({ sub: 'u1' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('https://issuer.test')
      .setAudience('api')
      .setExpirationTime('1h');
    if (issuedAt !== undefined) jwt.setIssuedAt(issuedAt);
    return jwt.sign(new TextEncoder().encode(SECRET));
  };
  const now = Math.floor(Date.now() / 1000);
  assert.equal((await verify(await sign(now))).sub, 'u1');
  await assert.rejects(verify(await sign(now - 3600)), { status: 401 });
  // Without `iat` the age cannot be judged.
  await assert.rejects(verify(await sign()), { status: 401 });
  for (const bad of [0, -5, Number.NaN, '', 'soon', '1 fortnight']) {
    assert.throws(
      () =>
        createJwtVerifier({
          keys: { secret: SECRET },
          issuer: 'https://issuer.test',
          audience: 'api',
          maxTokenAge: bad,
        }),
      TypeError,
      String(bad),
    );
  }
});

test('jwtAuth callbacks that throw fail closed', async () => {
  const boom = () => {
    throw new Error('callback failed');
  };
  const verify = createJwtVerifier({ keys: { secret: SECRET }, issuer: 'i', audience: 'a' });
  const token = await new SignJWT({ sub: 'u1' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('i')
    .setAudience('a')
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(SECRET));
  const status = async (options: Parameters<typeof jwtAuth>[0]) => {
    const app = new Router().use(jwtAuth(options)).get('/', (c) => c.text('ok'));
    app.onError(errorHandler());
    const request = new Request('http://x/', { headers: { authorization: `Bearer ${token}` } });
    return (await app.fetch(request)).status;
  };
  assert.equal(await status({ verifier: () => verify }), 200);
  assert.equal(await status({ verifier: () => verify, token: boom }), 401);
  assert.equal(await status({ verifier: () => verify, subject: boom }), 401);
  assert.equal(await status({ verifier: boom }), 503);
  assert.equal(await status({ verifier: () => undefined as never }), 503);
});

test('requireScopes refuses names that are not scope tokens', () => {
  for (const bad of ['', 'a b', 'quo"te', 'back\\slash', 5 as never]) {
    assert.throws(() => requireScopes(bad), TypeError, String(bad));
  }
  assert.doesNotThrow(() => requireScopes('files:write', 'https://api.example/read'));
});

test('a secret read through get() is reused for a minute, then read again', async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  let reads = 0;
  let secret = 'a'.repeat(32);
  const store = {
    get: async () => {
      reads++;
      return secret;
    },
  };
  const sealed = await seal(store, 'aud', { id: 1 }, Math.floor(now / 1000) + 600);
  assert.deepEqual(await unseal(sealed, 'aud', store, [], Math.floor(now / 1000)), { id: 1 });
  assert.equal(reads, 1);
  // A rotated secret is picked up once the minute is over.
  secret = 'b'.repeat(32);
  now += 61_000;
  assert.equal(await unseal(sealed, 'aud', store, [], Math.floor(now / 1000)), undefined);
  assert.equal(reads, 2);
  // A failed or short read is not remembered.
  const failing = {
    get: async () => {
      reads++;
      return 'short';
    },
  };
  await assert.rejects(seal(failing, 'aud', 1, Math.floor(now / 1000) + 60), /at least 32/);
  await assert.rejects(seal(failing, 'aud', 1, Math.floor(now / 1000) + 60), /at least 32/);
  assert.equal(reads, 4);
});

test('a secret store that does not answer fails the call instead of hanging it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stuck = { get: () => new Promise<string>(() => {}) };
  const sealing = seal(stuck, 'aud', { id: 1 }, Math.floor(Date.now() / 1000) + 60);
  const outcome = assert.rejects(sealing, /not read within 5000 ms/);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(5000);
  await outcome;
  // One that throws outright is a rejection too, not an exception out of the call.
  const broken = {
    get: (): Promise<string> => {
      throw new Error('store down');
    },
  };
  await assert.rejects(seal(broken, 'aud', 1, Math.floor(Date.now() / 1000) + 60), /store down/);
});
