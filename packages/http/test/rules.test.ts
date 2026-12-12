import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  errorHandler,
  HttpError,
  parseRange,
  readBytes,
  serializeCookie,
  validate,
} from '../src/index.ts';

async function noUnhandled(run: () => unknown): Promise<void> {
  const seen: unknown[] = [];
  const listen = (reason: unknown) => seen.push(reason);
  process.on('unhandledRejection', listen);
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.off('unhandledRejection', listen);
  }
  assert.deepEqual(seen, []);
}
const rejects = async (): Promise<never> => {
  throw new Error('async callback failed');
};

test('errorHandler checks its options and ignores unusable callback results', async () => {
  for (const unexpectedStatus of [200, 404, '503', 500.5]) {
    assert.throws(() => errorHandler({ unexpectedStatus: unexpectedStatus as never }), RangeError);
  }
  assert.throws(() => errorHandler({ map: 'x' as never }), TypeError);
  const shaped = Object.assign(new Error('x'), {
    status: 401,
    headers: { 'www-authenticate': 'Bearer' },
  });
  const handle = errorHandler({
    map: (() => ({ status: 200 })) as never,
    extensions: (() => 'abc') as never,
    body: (async () => ({})) as never,
    report: rejects as never,
  });
  await noUnhandled(async () => {
    const response = handle(shaped, undefined);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('www-authenticate'), 'Bearer');
    assert.deepEqual(Object.keys(await response.json()), ['type', 'title', 'status']);
    assert.equal(handle(new Error('boom'), undefined).status, 500);
  });
});

test('cookie attributes cannot be injected or slip past the prefix rules', () => {
  const bad: [string, Parameters<typeof serializeCookie>[2]][] = [
    ['a', { sameSite: 'Lax; Domain=evil.example' as never }],
    ['a', { sameSite: 'none' as never, secure: false }],
    ['a', { sameSite: 'bogus' as never }],
    ['__host-sid', { secure: false }],
    ['__secure-sid', { secure: false }],
    ['a', { partitioned: true, secure: false }],
    ['a', { path: 'nope' }],
    ['a', { domain: '' }],
    ['a', { maxAge: 1e21 }],
  ];
  for (const [name, options] of bad) {
    assert.throws(() => serializeCookie(name, 'v', options), Error, JSON.stringify(options));
  }
  assert.throws(() => serializeCookie('a', undefined as never), TypeError);
  assert.match(serializeCookie('a', 'v', { sameSite: 'none' as never }), /SameSite=None$/);
});

test('validation reports a bounded number of issues', async () => {
  const schema = {
    '~standard': {
      version: 1 as const,
      vendor: 'test',
      validate: (value: unknown) => ({
        issues: (value as unknown[]).map((_, index) => ({
          message: 'm'.repeat(5000),
          path: [index],
        })),
      }),
    },
  };
  const failure = await validate(schema, new Array(50_000).fill(0)).catch((error) => error);
  assert.ok(failure instanceof HttpError);
  const body = await failure.toResponse().text();
  assert.ok(body.length < 100_000, String(body.length));
  assert.equal(JSON.parse(body).moreErrors, 49_900);
});

test('sizes and limits must be real numbers', async () => {
  for (const size of [Number.NaN, 10.5, Number.POSITIVE_INFINITY, -1]) {
    assert.throws(() => parseRange('bytes=0-9', size), RangeError);
  }
  for (const limit of ['5', true, []]) {
    await assert.rejects(
      readBytes(new Request('http://x/'), { limit: limit as never }),
      RangeError,
    );
  }
});

test('the error handler shapes a foreign error without recording another stack trace', () => {
  const handle = errorHandler();
  const limit = Error.stackTraceLimit;
  const original = Object.assign(new Error('nope'), { status: 404 });
  let reported: unknown;
  const response = errorHandler({
    unexpectedStatus: 503,
    report: (error) => {
      reported = error;
    },
  })(new Error('boom'), undefined);
  assert.equal(handle(original, undefined).status, 404);
  assert.equal(response.status, 503);
  // The original, with its trace, is what gets reported; the limit is as it was.
  assert.match((reported as Error).stack ?? '', /boom\n\s+at /);
  assert.equal(Error.stackTraceLimit, limit);
  assert.match(new Error('after').stack ?? '', /after\n\s+at /);
});
