import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLogger, type LogRecord } from '../src/index.ts';

function capture(options: Parameters<typeof createLogger>[0] = {}) {
  const records: LogRecord[] = [];
  return { records, log: createLogger({ ...options, sink: (record) => records.push(record) }) };
}

test('a record stays small however wide the data is', () => {
  const { records, log } = capture();
  const wide: Record<string, string> = {};
  for (let i = 0; i < 50_000; i++) wide[`key${i}`] = 'v';
  const longKeys: Record<string, number> = {};
  for (let i = 0; i < 100; i++) longKeys[`${i}`.padEnd(8000, 'k')] = i;
  const grid = Array.from({ length: 100 }, () =>
    Array.from({ length: 100 }, () => 's'.repeat(8192)),
  );
  log.info('m'.repeat(100_000), { wide });
  log.info('long keys', { longKeys });
  log.info('grid', { grid });
  for (const record of records) assert.ok(JSON.stringify(record).length < 100_000);
  assert.ok(records[0]!.message.endsWith('[truncated]'));
});

test('an unreadable top-level field costs only itself', () => {
  const { records, log } = capture();
  const fields = { kept: 1 };
  Object.defineProperty(fields, 'bad', {
    enumerable: true,
    get() {
      throw new Error('no');
    },
  });
  log.info('x', fields);
  assert.equal(records[0]!.kept, 1);
  assert.equal(records[0]!.bad, '[unreadable]');
});

test('URLs lose their credentials, and short sensitive names match whole', () => {
  const { records, log } = capture();
  log.info('x', {
    url: new URL('https://user:pw@host.example/cb?code=abc#frag'),
    auth: 'a',
    'X-Auth': 'b',
    key: 'c',
    accessKey: 'd',
    pin: 'e',
    keyboard: 'qwerty',
    author: 'someone',
    headers: [
      ['authorization', ['Bearer abc']],
      { name: 'Cookie', value: 'sid=1' },
      { name: 'accept', value: 'text/html' },
    ],
  });
  const [record] = records;
  assert.equal(record!.url, 'https://host.example/cb');
  for (const name of ['auth', 'X-Auth', 'key', 'accessKey', 'pin']) {
    assert.equal(record![name], '[redacted]', name);
  }
  assert.equal(record!.keyboard, 'qwerty');
  assert.equal(record!.author, 'someone');
  assert.deepEqual(record!.headers, [
    ['authorization', '[redacted]'],
    { name: 'Cookie', value: '[redacted]' },
    { name: 'accept', value: 'text/html' },
  ]);
});

test('the level is case-insensitive and an unknown one is refused', () => {
  const { records, log } = capture({ level: 'WARN' as never });
  log.info('dropped');
  log.warn('kept');
  assert.equal(records.length, 1);
  assert.throws(() => createLogger({ level: 'verbose' as never }), TypeError);
});

test('bound fields, nested log calls and later records have independent budgets', () => {
  const large = Array.from({ length: 10 }, () => 'x'.repeat(8192));
  const { records, log } = capture({ base: { large } });
  const { info } = log;
  const shared = { value: 42 };
  info('outer', {
    get nested() {
      info('inner', { large });
      return shared;
    },
    again: shared,
    large,
  });
  info('later', { shared });
  assert.deepEqual(
    records.map((record) => record.message),
    ['inner', 'outer', 'later'],
  );
  assert.deepEqual(records[1]!.nested, shared);
  assert.deepEqual(records[1]!.again, shared);
  assert.deepEqual(records[2]!.shared, shared);
});
