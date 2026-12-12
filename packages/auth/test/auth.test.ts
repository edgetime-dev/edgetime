import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorHandler, HttpError } from '@edgetime/http';
import { Router } from '@edgetime/router';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import {
  type AuthInfo,
  base64urlDecode,
  base64urlEncode,
  bearerChallenge,
  bearerToken,
  protectedResourceMetadata,
  requireScopes,
  seal,
  sha256Hex,
  timingSafeEqual,
  unseal,
} from '../src/index.ts';
import { createJwtVerifier, jwtAuth } from '../src/jwt.ts';
import { createSessionCodec } from '../src/session.ts';

const KEY = 'k'.repeat(43);
const OLD_KEY = 'o'.repeat(43);
const future = () => Math.floor(Date.now() / 1000) + 60;

test('encoding helpers round-trip and reject malformed input', async () => {
  const bytes = new Uint8Array([0, 250, 251, 252, 253, 254, 255]);
  assert.deepEqual(base64urlDecode(base64urlEncode(bytes)), bytes);
  assert.equal(base64urlDecode('not base64!'), undefined);
  assert.equal(
    await sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  assert.equal(await timingSafeEqual('secret', 'secret'), true);
  assert.equal(await timingSafeEqual('secret', 'secreT'), false);
  assert.equal(await timingSafeEqual('secret', 'longer-secret'), false);
});

test('seals open only for the right key, audience and time', async () => {
  const sealed = await seal(KEY, 'mcp', { subject: 'u1' }, future());
  assert.match(sealed, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.deepEqual(await unseal(sealed, 'mcp', KEY), { subject: 'u1' });
  assert.equal(await unseal(sealed, 'agent', KEY), undefined);
  assert.equal(await unseal(sealed, 'mcp', OLD_KEY), undefined);
  assert.equal(await unseal(sealed, 'mcp', KEY, [], future() + 1), undefined);
  assert.equal(await unseal(42, 'mcp', KEY), undefined);

  const [version, payload, mac] = sealed.split('.');
  const forged = base64urlEncode(
    new TextEncoder().encode(
      JSON.stringify({ aud: 'mcp', exp: future(), value: { subject: 'admin' } }),
    ),
  );
  assert.equal(await unseal(`${version}.${forged}.${mac}`, 'mcp', KEY), undefined);
  assert.equal(await unseal(`${version}.${payload}.${mac}x`, 'mcp', KEY), undefined);
});

test('seals accept retired keys and key bindings, and refuse short keys', async () => {
  const sealed = await seal(OLD_KEY, 'mcp', 1, future());
  assert.equal(await unseal(sealed, 'mcp', KEY, [undefined, OLD_KEY]), 1);
  const binding = { get: async () => KEY };
  assert.equal(await unseal(await seal(binding, 'a', 'v', future()), 'a', binding), 'v');
  await assert.rejects(seal('short', 'a', 1, future()), /at least 32/);
});

test('bearer helpers parse credentials and build challenges', async () => {
  const request = (authorization: string) =>
    new Request('https://example.test/', { headers: { authorization } });
  assert.equal(bearerToken(request('Bearer abc.def-123')), 'abc.def-123');
  assert.equal(bearerToken(request('bearer abc')), 'abc');
  assert.equal(bearerToken(request('Basic abc')), undefined);
  assert.equal(bearerToken(request('Bearer two tokens')), undefined);
  assert.equal(bearerToken(new Request('https://example.test/')), undefined);

  assert.equal(bearerChallenge(), 'Bearer');
  assert.equal(
    bearerChallenge({ error: 'invalid_token', resourceMetadata: 'https://r.test/.well-known/x' }),
    'Bearer error="invalid_token", resource_metadata="https://r.test/.well-known/x"',
  );

  const metadata = protectedResourceMetadata({
    resource: 'https://api.test',
    authorizationServers: ['https://auth.test'],
    scopesSupported: ['read'],
  });
  assert.deepEqual(await metadata.json(), {
    resource: 'https://api.test',
    authorization_servers: ['https://auth.test'],
    scopes_supported: ['read'],
  });
});

const SECRET = 's'.repeat(32);
const sign = (claims: Record<string, unknown>, secret = SECRET, expires = '2m') =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('https://issuer.test')
    .setAudience('api')
    .setExpirationTime(expires)
    .sign(new TextEncoder().encode(secret));

function app() {
  const verify = createJwtVerifier({
    keys: { secret: SECRET },
    issuer: 'https://issuer.test',
    audience: 'api',
  });
  type App = { vars: { auth: AuthInfo } };
  return new Router<App>()
    .use(jwtAuth<App>({ verifier: () => verify }))
    .get('/me', (c) => c.json({ sub: c.get('auth').subject, scopes: c.get('auth').scopes }))
    .get('/admin', requireScopes('admin'), (c) => c.text('admin'))
    .onError(errorHandler());
}

const call = (path: string, token?: string) =>
  app().fetch(
    new Request(`https://example.test${path}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    }),
  );

test('jwtAuth accepts a valid token and exposes the caller', async () => {
  const response = await call('/me', await sign({ sub: 'u1', scope: 'read write' }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { sub: 'u1', scopes: ['read', 'write'] });
});

test('jwtAuth rejects missing, forged, expired and mis-addressed tokens', async () => {
  const missing = await call('/me');
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get('www-authenticate'), 'Bearer');

  const cases = [
    await sign({ sub: 'u1' }, 'x'.repeat(32)),
    await sign({ sub: 'u1' }, SECRET, '-1m'),
    await sign({ scope: 'read' }),
    await new SignJWT({ sub: 'u1' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('https://issuer.test')
      .setAudience('other-api')
      .setExpirationTime('2m')
      .sign(new TextEncoder().encode(SECRET)),
    // An unsigned token must never be accepted.
    `${base64urlEncode(new TextEncoder().encode('{"alg":"none"}'))}.${base64urlEncode(
      new TextEncoder().encode(
        JSON.stringify({ sub: 'u1', iss: 'https://issuer.test', aud: 'api', exp: future() }),
      ),
    )}.`,
  ];
  for (const token of cases) {
    const response = await call('/me', token);
    assert.equal(response.status, 401);
    assert.match(String(response.headers.get('www-authenticate')), /error="invalid_token"/);
  }
});

test('an asymmetric verifier refuses a token signed with the public key as an HMAC secret', async () => {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const verify = createJwtVerifier({
    keys: { key: await exportJWK(publicKey) },
    issuer: 'https://issuer.test',
    audience: 'api',
  });
  const good = await new SignJWT({ sub: 'u1' })
    .setProtectedHeader({ alg: 'ES256' })
    .setIssuer('https://issuer.test')
    .setAudience('api')
    .setExpirationTime('2m')
    .sign(privateKey);
  assert.equal((await verify(good)).sub, 'u1');
  await assert.rejects(verify(await sign({ sub: 'u1' })), (error) => {
    return error instanceof HttpError && error.status === 401;
  });
});

test('requireScopes answers 403 with an insufficient_scope challenge', async () => {
  const denied = await call('/admin', await sign({ sub: 'u1', scope: 'read' }));
  assert.equal(denied.status, 403);
  assert.equal(
    denied.headers.get('www-authenticate'),
    'Bearer error="insufficient_scope", scope="admin"',
  );
  const allowed = await call('/admin', await sign({ sub: 'u1', scp: ['admin'] }));
  assert.equal(await allowed.text(), 'admin');
});

test('sessions round-trip through an encrypted cookie and survive key rotation', async (t) => {
  const sessions = createSessionCodec<{ user: string }>({ secret: KEY, ttl: 600 });
  const setCookie = await sessions.cookie({ user: 'u1' });
  assert.match(
    setCookie,
    /^__Host-session=[^;]+; Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/,
  );
  const value = setCookie.slice('__Host-session='.length, setCookie.indexOf(';'));
  assert.equal(value.includes('u1'), false);

  const request = new Request('https://example.test/', {
    headers: { cookie: `__Host-session=${value}` },
  });
  assert.deepEqual(await sessions.read(request), { user: 'u1' });
  assert.equal(await sessions.read(new Request('https://example.test/')), undefined);
  assert.equal(await sessions.open(`${value.slice(0, -2)}AA`), undefined);

  const rotated = createSessionCodec<{ user: string }>({
    secret: OLD_KEY,
    previous: [KEY],
    ttl: 600,
  });
  assert.deepEqual(await rotated.open(value), { user: 'u1' });
  const stranger = createSessionCodec<{ user: string }>({ secret: OLD_KEY, ttl: 600 });
  assert.equal(await stranger.open(value), undefined);

  assert.throws(() => createSessionCodec({ secret: KEY, ttl: -10 }), RangeError);
  const brief = createSessionCodec<{ user: string }>({ secret: KEY, ttl: 1 });
  const token = await brief.seal({ user: 'u1' });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(60_000);
  assert.equal(await sessions.open(token), undefined);
  t.mock.timers.reset();
  assert.match(sessions.clear(), /^__Host-session=; Path=\/; Max-Age=0/);
});

test('a verifier cannot be built without an issuer and an audience', () => {
  const keys = { secret: SECRET };
  const unset = undefined as unknown as string;
  assert.throws(() => createJwtVerifier({ keys, issuer: unset, audience: 'api' }), /issuer/);
  assert.throws(
    () => createJwtVerifier({ keys, issuer: 'https://issuer.test', audience: unset }),
    /audience/,
  );
  assert.throws(() => createJwtVerifier({ keys, issuer: '', audience: 'api' }), /issuer/);
  assert.throws(
    () => createJwtVerifier({ keys, issuer: 'https://issuer.test', audience: [] }),
    /audience/,
  );
});

test('unreachable signing keys are an outage, not an invalid token', async () => {
  const { privateKey } = await generateKeyPair('ES256');
  const token = await new SignJWT({ sub: 'u1' })
    .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
    .setIssuer('https://issuer.test')
    .setAudience('api')
    .setExpirationTime('2m')
    .sign(privateKey);
  const status = async (keys: Parameters<typeof createJwtVerifier>[0]['keys']) => {
    const verify = createJwtVerifier({ keys, issuer: 'https://issuer.test', audience: 'api' });
    return verify(token).then(
      () => 200,
      (error: HttpError) => error.status,
    );
  };
  assert.equal(await status(() => Promise.reject(new TypeError('fetch failed'))), 503);
  // Nothing listens on port 9 of the loopback interface.
  assert.equal(await status({ jwksUrl: 'http://127.0.0.1:9/jwks.json' }), 503);
});

test('oversized tokens are refused, and the subject can come from another claim', async () => {
  const verify = createJwtVerifier({
    keys: { secret: SECRET },
    issuer: 'https://issuer.test',
    audience: 'api',
    maxTokenLength: 64,
  });
  await assert.rejects(verify('a'.repeat(65)), (error: HttpError) => error.status === 401);

  const lenient = createJwtVerifier({
    keys: { secret: SECRET },
    issuer: 'https://issuer.test',
    audience: 'api',
  });
  type App = { vars: { auth: AuthInfo } };
  const service = new Router<App>()
    .use(
      jwtAuth<App>({
        verifier: () => lenient,
        subject: (claims) => claims.sub || (claims.common_name as string | undefined),
      }),
    )
    .get('/me', (c) => c.text(c.get('auth').subject))
    .onError(errorHandler());
  const ask = async (claims: Record<string, unknown>) =>
    service.fetch(
      new Request('https://example.test/me', {
        headers: { authorization: `Bearer ${await sign(claims)}` },
      }),
    );
  assert.equal(await (await ask({ sub: '', common_name: 'svc.access' })).text(), 'svc.access');
  assert.equal((await ask({ sub: '' })).status, 401);
});

test('sessions are bound to their cookie name and refuse to outgrow a cookie', async () => {
  const secret = 'session-secret-session-secret-0123456789';
  const user = createSessionCodec<{ id: string }>({ secret, ttl: 60 });
  const admin = createSessionCodec<{ id: string }>({ secret, ttl: 60, name: '__Host-admin' });
  const token = await user.seal({ id: 'u1' });
  assert.deepEqual(await user.open(token), { id: 'u1' });
  assert.equal(await admin.open(token), undefined);
  await assert.rejects(user.seal({ id: 'x'.repeat(4000) }), RangeError);
});

test('base64url has one spelling per value', () => {
  const canonical = base64urlEncode(new Uint8Array([1, 2, 3, 4]));
  assert.equal(canonical, 'AQIDBA');
  assert.ok(base64urlDecode(canonical));
  assert.equal(base64urlDecode('AQIDBB'), undefined);
});

test('nothing a token contains can produce a 503 or a 500', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const { privateKey: other } = await generateKeyPair('ES256');
  const wrongAlg = await new SignJWT({ sub: 'u1' })
    .setProtectedHeader({ alg: 'ES256', kid: 'unknown' })
    .setIssuer('https://issuer.test')
    .setAudience('api')
    .setExpirationTime('2m')
    .sign(other);
  const good = await new SignJWT({ sub: 'u1' })
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer('https://issuer.test')
    .setAudience('api')
    .setExpirationTime('2m')
    .sign(privateKey);
  const status = (keys: Parameters<typeof createJwtVerifier>[0]['keys'], token: string) =>
    createJwtVerifier({ keys, issuer: 'https://issuer.test', audience: 'api' })(token).then(
      () => 200,
      (error: HttpError) => error.status,
    );

  assert.equal(await status({ key: publicKey }, good), 200);
  assert.equal(await status({ key: publicKey }, wrongAlg), 401);
  assert.equal(await status(async () => publicKey, wrongAlg), 401);
  assert.equal(await status(async () => publicKey, good), 200);
});

test('the session size limit counts the cookie name', async () => {
  const secret = 'session-secret-session-secret-0123456789';
  const long = createSessionCodec<{ pad: string }>({
    secret,
    ttl: 60,
    name: `__Host-${'n'.repeat(200)}`,
  });
  const short = createSessionCodec<{ pad: string }>({ secret, ttl: 60, name: 's' });
  const data = { pad: 'x'.repeat(2850) };
  assert.ok((await short.seal(data)).length <= 4096);
  await assert.rejects(long.seal(data), RangeError);
});

test('jwtAuth asks whether a verified token has been revoked, and fails closed', async () => {
  const verify = createJwtVerifier({
    keys: { secret: SECRET },
    issuer: 'https://issuer.test',
    audience: 'api',
  });
  type App = { vars: { auth: AuthInfo } };
  const asked: unknown[] = [];
  const build = (revoked: (claims: { jti?: string }) => unknown) =>
    new Router<App>()
      .use(
        jwtAuth<App>({
          verifier: () => verify,
          revoked: (claims) => {
            asked.push(claims.jti);
            return revoked(claims) as boolean;
          },
        }),
      )
      .get('/me', (c) => c.text(c.get('auth').subject))
      .onError(errorHandler());
  const status = async (app: Router<App>, token: string) =>
    (
      await app.fetch(
        new Request('https://x.test/me', { headers: { authorization: `Bearer ${token}` } }),
      )
    ).status;
  const good = await sign({ sub: 'u1', jti: 'keep' });
  const gone = await sign({ sub: 'u1', jti: 'gone' });

  const listed = build(async (claims) => claims.jti === 'gone');
  assert.equal(await status(listed, good), 200);
  assert.equal(await status(listed, gone), 401);
  // Only a plain `false` lets a token through.
  assert.equal(
    await status(
      build(() => undefined),
      good,
    ),
    401,
  );
  assert.equal(
    await status(
      build(() => 0),
      good,
    ),
    401,
  );
  // A check that fails leaves the token unjudged.
  const down = build(() => {
    throw new Error('store down');
  });
  assert.equal(await status(down, good), 503);
  const refusing = build(() => {
    throw new HttpError(403);
  });
  assert.equal(await status(refusing, good), 403);
  // A token that does not verify is never looked up.
  asked.length = 0;
  assert.equal(await status(listed, `${good.slice(0, -2)}xx`), 401);
  assert.deepEqual(asked, []);
  assert.throws(() => jwtAuth({ verifier: () => verify, revoked: 'no' as never }), TypeError);
});
