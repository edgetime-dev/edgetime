import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLogger, type LogRecord, scrubSecrets } from '../src/index.ts';

function capture(options: Parameters<typeof createLogger>[0] = {}) {
  const records: LogRecord[] = [];
  const logger = createLogger({ ...options, sink: (record) => records.push(record) });
  return { logger, records };
}

test('writes structured records at or above the level', () => {
  const { logger, records } = capture({ level: 'warn', base: { service: 'api' } });
  logger.info('ignored');
  logger.warn('careful', { attempt: 2 });
  assert.equal(records.length, 1);
  const [record] = records;
  assert.equal(record?.level, 'warn');
  assert.equal(record?.message, 'careful');
  assert.equal(record?.service, 'api');
  assert.equal(record?.attempt, 2);
  assert.match(String(record?.time), /^\d{4}-\d{2}-\d{2}T/);
});

test('child loggers add fields without touching the parent', () => {
  const { logger, records } = capture();
  logger.child({ requestId: 'r1' }).info('child');
  logger.info('parent');
  assert.equal(records[0]?.requestId, 'r1');
  assert.equal(records[1]?.requestId, undefined);
});

test('redacts sensitive fields at any depth and serializes errors', () => {
  const { logger, records } = capture();
  const cause = new Error('socket closed');
  logger.error('failed', {
    headers: { Authorization: 'Bearer abc', accept: '*/*' },
    token: 'abc',
    error: new Error('upstream failed', { cause }),
    big: 10n,
  });
  const record = records[0] as Record<string, unknown>;
  assert.deepEqual(record.headers, { Authorization: '[redacted]', accept: '*/*' });
  assert.equal(record.token, '[redacted]');
  assert.equal(record.big, '10');
  const error = record.error as { message: string; cause: { message: string } };
  assert.equal(error.message, 'upstream failed');
  assert.equal(error.cause.message, 'socket closed');
});

test('redaction matches by word, and a field that cannot be read does not throw', () => {
  const { logger, records } = capture();
  logger.info('auth', {
    accessToken: 'a',
    refresh_token: 'b',
    client_secret: 'c',
    'x-api-key': 'd',
    'Proxy-Authorization': 'e',
    jwt: 'f',
    tokens: 3,
    username: 'kept',
  });
  const record = records[0] as Record<string, unknown>;
  for (const name of ['accessToken', 'refresh_token', 'client_secret', 'x-api-key', 'jwt']) {
    assert.equal(record[name], '[redacted]', name);
  }
  assert.equal(record['Proxy-Authorization'], '[redacted]');
  assert.equal(record.username, 'kept');

  const hostile = {
    get boom(): string {
      throw new Error('getter failed');
    },
  };
  assert.doesNotThrow(() => logger.info('still logged', { hostile, userId: 'u1' }));
  assert.equal(records[1]?.message, 'still logged');
  // Only the unreadable value is lost, not the record.
  assert.deepEqual(records[1]?.hostile, { boom: '[unreadable]' });
  assert.equal(records[1]?.userId, 'u1');
});

test('reserved fields cannot be overwritten by caller fields', () => {
  const { logger, records } = capture();
  logger.info('real', { level: 'error', message: 'spoofed' });
  assert.equal(records[0]?.level, 'info');
  assert.equal(records[0]?.message, 'real');
});

test('the default sink writes one JSON line per record and survives unserializable data', (t) => {
  const lines: string[] = [];
  t.mock.method(console, 'warn', (line: string) => void lines.push(line));
  const logger = createLogger({ base: { service: 'svc' } });
  logger.warn('careful', { n: 1 });
  const record = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
  assert.equal(record.service, 'svc');
  assert.equal(record.level, 'warn');
  assert.equal(record.n, 1);

  const circular: Record<string, unknown> = {};
  circular.self = circular;
  logger.warn('loop', { circular });
  assert.equal(JSON.parse(lines[1] ?? '{}').message, 'loop');
});

test('records are bounded against cycles, size and unusual values', () => {
  const { logger, records } = capture();
  const node: Record<string, unknown> = { name: 'root' };
  for (let i = 0; i < 40; i++) node[`ref${i}`] = node;
  const shared = { ok: true };
  logger.info('graph', {
    node,
    twice: [shared, shared],
    when: new Date(Number.NaN),
    list: Array.from({ length: 150 }, (_, i) => i),
    text: 'x'.repeat(9000),
    headers: [
      ['Authorization', 'Bearer abc'],
      ['accept', '*/*'],
    ],
    map: new Map([['api key', 'k']]),
    set: new Set([1, 2]),
    url: new URL('https://example.test/a'),
    bytes: new Uint8Array(16),
    sessionId: 's',
    'api.key': 'k',
  });
  const record = records[0] as Record<string, unknown>;
  assert.ok(JSON.stringify(record).length < 20_000);
  assert.equal((record.node as Record<string, unknown>).ref0, '[circular]');
  assert.deepEqual(record.twice, [{ ok: true }, { ok: true }]);
  assert.equal(record.when, '[invalid date]');
  assert.equal((record.list as unknown[]).length, 101);
  assert.equal((record.list as unknown[])[100], '[50 more]');
  assert.ok((record.text as string).endsWith('[truncated]'));
  assert.deepEqual(record.headers, [
    ['Authorization', '[redacted]'],
    ['accept', '*/*'],
  ]);
  assert.deepEqual(record.map, { 'api key': '[redacted]' });
  assert.deepEqual(record.set, [1, 2]);
  assert.equal(record.url, 'https://example.test/a');
  assert.equal(record.bytes, '[16 bytes]');
  assert.equal(record.sessionId, '[redacted]');
  assert.equal(record['api.key'], '[redacted]');

  const wide: Record<string, unknown> = {};
  for (let i = 0; i < 5000; i++) wide[`k${i}`] = { i };
  logger.info('wide', { wide });
  assert.ok(JSON.stringify(records[1]).includes('[truncated]'));
});

test('secrets inside values and the message are scrubbed', () => {
  const { logger, records } = capture();
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
  const failure = new Error(
    `upstream rejected Bearer ${jwt} for https://u:p@api.example.test/x?key=1`,
  );
  logger.error(`call to https://api.example.test/a?token=abc#t failed`, {
    error: failure,
    note: `sent Basic dXNlcjpwYXNz and ${jwt}`,
  });
  const line = JSON.stringify(records[0]);
  for (const secret of [jwt, 'u:p@', 'key=1', 'token=abc', '#t', 'dXNlcjpwYXNz']) {
    assert.ok(!line.includes(secret), secret);
  }
  assert.equal(records[0]?.message, 'call to https://api.example.test/a?[redacted] failed');

  // Prose after the scheme names, and URLs without credentials, are left alone.
  assert.equal(scrubSecrets('Bearer token missing'), 'Bearer token missing');
  assert.equal(
    scrubSecrets('GET https://api.example.test/p failed'),
    'GET https://api.example.test/p failed',
  );

  const raw = capture({ scrub: false });
  raw.logger.info('https://api.example.test/a?token=abc');
  assert.equal(raw.records[0]?.message, 'https://api.example.test/a?token=abc');
  assert.throws(() => createLogger({ scrub: 'yes' as never }), TypeError);
});

test('scrubbing stays linear on adversarial input', () => {
  for (const unit of [
    'Bearer ',
    'http://',
    'https://a@',
    'eyJaaaa.',
    'eyJaaaa-',
    'eyJaaaa.bbbb-',
    '-eyJ',
    'Basic a',
  ]) {
    const text = unit.repeat(25_000);
    const started = performance.now();
    scrubSecrets(text);
    assert.ok(performance.now() - started < 200, unit);
  }
});

test('a token is found wherever it starts in a run of token characters', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
  assert.equal(scrubSecrets(`id-${jwt} done`), 'id-[redacted] done');
  assert.equal(scrubSecrets(`a-b-${jwt}`), 'a-b-[redacted]');
  assert.equal(scrubSecrets(`eyJxx-${jwt}`), '[redacted]');
  assert.equal(scrubSecrets(`first.${jwt}`), 'first.[redacted]');
  assert.equal(scrubSecrets(`x=${jwt}&y=${jwt}`), 'x=[redacted]&y=[redacted]');
  // Not at the start of a word, so not a token, as before.
  assert.equal(scrubSecrets(`key_${jwt.slice(0, 20)}`), `key_${jwt.slice(0, 20)}`);
});

test('a long name is judged but not remembered', () => {
  const { logger, records } = capture();
  const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < 300; i++) {
    logger.info('x', {
      pair: [`${i}`.padEnd(1_000_000, 'n'), 'v'],
      entry: { name: `${i}`.padEnd(1_000_000, 'n'), value: 1 },
    });
    records.length = 0;
  }
  logger.info('x', { pair: [`password${'n'.repeat(1000)}`, 'hunter2'] });
  assert.deepEqual((records[0]?.pair as unknown[] | undefined)?.[1], '[redacted]');
  (globalThis as { gc?: () => void }).gc?.();
  // 600 MB of names went through; remembering them would have kept all of it.
  assert.ok(process.memoryUsage().heapUsed - before < 300_000_000);
});

test('bound fields are copied when the logger is made', () => {
  const { logger, records } = capture({ base: { service: 'api', apiKey: 'k' } });
  const context = { tenant: 't1' };
  const child = logger.child({ context });
  context.tenant = 't2';
  child.info('first');
  assert.deepEqual(records[0]?.context, { tenant: 't1' });
  assert.equal(records[0]?.apiKey, '[redacted]');
});

test('redaction stays right past the remembered names', () => {
  const { logger, records } = capture();
  for (let i = 0; i < 1500; i++) logger.info('x', { [`field${i}`]: 1, [`token${i}`]: 'secret' });
  const last = records.at(-1);
  assert.equal(last?.field1499, 1);
  assert.equal(last?.token1499, '[redacted]');
  logger.info('again', { token0: 'secret', field0: 2 });
  assert.equal(records.at(-1)?.token0, '[redacted]');
});

test('scrubPatterns redact secrets of the application inside values', () => {
  const key = /\bsk_live_[A-Za-z0-9]{8,}/;
  const { logger, records } = capture({ scrubPatterns: [key, /card \d{4}/i] });
  logger.info('charged with sk_live_abcdefgh1234 twice: sk_live_zzzzzzzz9999', {
    note: 'Card 4242 on file',
    nested: { list: ['sk_live_abcdefgh1234'] },
  });
  assert.equal(records[0]?.message, 'charged with [redacted] twice: [redacted]');
  assert.equal(records[0]?.note, '[redacted] on file');
  assert.deepEqual(records[0]?.nested, { list: ['[redacted]'] });
  // The caller's pattern is copied, so its own state is left alone.
  assert.equal(key.lastIndex, 0);
  assert.equal(key.global, false);

  // A secret that straddles the point where a long string is cut is still found whole.
  const long = `${'a'.repeat(8185)} sk_live_abcdefgh1234 tail`;
  logger.info('x', { long });
  assert.ok(!String(records[1]?.long).includes('sk_live'));

  // With scrubbing off, nothing inside a value is touched.
  const off = capture({ scrub: false, scrubPatterns: [key] });
  off.logger.info('sk_live_abcdefgh1234');
  assert.equal(off.records[0]?.message, 'sk_live_abcdefgh1234');

  assert.throws(() => createLogger({ scrubPatterns: ['sk_live' as never] }), TypeError);
  assert.throws(() => createLogger({ scrubPatterns: 'sk_live' as never }), TypeError);
  assert.throws(
    () => createLogger({ scrubPatterns: Array.from({ length: 17 }, () => /x/) }),
    TypeError,
  );
});
