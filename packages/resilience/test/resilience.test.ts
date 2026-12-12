import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  backoff,
  CircuitOpenError,
  circuitBreaker,
  firstAvailable,
  mapLimit,
  retry,
  writeAll,
} from '../src/index.ts';

test('backoff doubles from the base and stops at the cap', () => {
  assert.deepEqual(
    [1, 2, 3, 6, 20].map((n) => backoff(n)),
    [30, 60, 120, 900, 900],
  );
  assert.equal(backoff(3, { base: 1, max: 10 }), 4);
});

test('mapLimit keeps order and bounds concurrency', async () => {
  let active = 0;
  let peak = 0;
  const results = await mapLimit([1, 2, 3, 4, 5], 2, async (n) => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    active--;
    return n * 2;
  });
  assert.deepEqual(results, [2, 4, 6, 8, 10]);
  assert.equal(peak, 2);
  assert.deepEqual(await mapLimit([], 3, async () => 1), []);
});

test('firstAvailable falls through misses and failures, and never reports an outage as a miss', async () => {
  const errors: number[] = [];
  const onError = (_error: unknown, index: number) => void errors.push(index);
  const down = () => Promise.reject(new Error('primary down'));

  assert.equal(await firstAvailable([down, false, async () => 'replica'], { onError }), 'replica');
  assert.deepEqual(errors, [0]);
  assert.equal(await firstAvailable([async () => null, async () => 0]), 0);
  await assert.rejects(firstAvailable([down, async () => undefined]), /primary down/);
  assert.equal(await firstAvailable([async () => null, async () => undefined]), undefined);
  await assert.rejects(firstAvailable([down, undefined]), /primary down/);
  assert.equal(await firstAvailable([]), undefined);
});

test('writeAll requires the primary and tolerates replica failures', async () => {
  const calls: string[] = [];
  const ok = (name: string) => async () => void calls.push(name);
  const errors: number[] = [];
  const onError = (_error: unknown, index: number) => void errors.push(index);
  const broken = () => Promise.reject(new Error('replica down'));

  assert.equal(await writeAll([ok('primary'), false, broken, ok('second')], { onError }), 1);
  assert.deepEqual(calls, ['primary', 'second']);
  assert.deepEqual(errors, [2]);

  calls.length = 0;
  await assert.rejects(
    writeAll([() => Promise.reject(new Error('primary down')), ok('replica')]),
    /primary down/,
  );
  assert.deepEqual(calls, []);

  const pending: Promise<unknown>[] = [];
  const deferred = await writeAll([ok('primary'), broken], {
    onError,
    waitUntil: (p) => void pending.push(p),
  });
  assert.equal(deferred, 0);
  await Promise.all(pending);
  assert.deepEqual(errors, [2, 1]);
  await assert.rejects(writeAll([false]), TypeError);
});

test('retry repeats until success, honours retryable and gives up after the last attempt', async () => {
  const waits: number[] = [];
  const sleep = async (ms: number) => void waits.push(ms);
  const delay = (n: number) => n * 10;
  let calls = 0;
  const flaky = async (attempt: number) => {
    calls++;
    if (attempt < 3) throw new Error(`fail ${attempt}`);
    return 'done';
  };

  assert.equal(await retry(flaky, { delay, sleep }), 'done');
  assert.deepEqual(waits, [10, 20]);

  calls = 0;
  await assert.rejects(retry(flaky, { attempts: 2, delay, sleep }), /fail 2/);
  assert.equal(calls, 2);

  calls = 0;
  await assert.rejects(retry(flaky, { retryable: () => false, sleep }), /fail 1/);
  assert.equal(calls, 1);

  const controller = new AbortController();
  const waiting = retry(() => Promise.reject(new Error('down')), {
    delay: () => 60_000,
    signal: controller.signal,
  });
  controller.abort(new Error('cancelled'));
  await assert.rejects(waiting, /cancelled/);
});

test('invalid limits are refused and a failure stops further work', async () => {
  await assert.rejects(
    mapLimit([1], Number.NaN, async (n) => n),
    RangeError,
  );
  await assert.rejects(
    mapLimit([1], 0, async (n) => n),
    RangeError,
  );
  await assert.rejects(
    retry(async () => 1, { attempts: Number.NaN }),
    RangeError,
  );

  const started: number[] = [];
  await assert.rejects(
    mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
      started.push(n);
      await new Promise((resolve) => setTimeout(resolve, n === 1 ? 1 : 10));
      if (n === 1) throw new Error('first failed');
    }),
    /first failed/,
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(started.length <= 3, `started ${started.length} items`);
});

test('retry notices an abort that happened during the operation', async () => {
  const controller = new AbortController();
  const began = Date.now();
  await assert.rejects(
    retry(
      async () => {
        controller.abort(new Error('cancelled'));
        throw new Error('down');
      },
      { delay: () => 5_000, signal: controller.signal },
    ),
    /cancelled/,
  );
  assert.ok(Date.now() - began < 1_000);
});

test('retry waits on a real timer by default', async () => {
  let calls = 0;
  const result = await retry(
    async () => {
      if (++calls < 2) throw new Error('once');
      return calls;
    },
    { delay: () => 5 },
  );
  assert.equal(result, 2);
  assert.equal(await retry(async () => 'first try'), 'first try');
});

test('failing reporters and invalid delays do not change the outcome', async () => {
  const value = await firstAvailable(
    [() => Promise.reject(new Error('primary down')), async () => 'replica'],
    {
      onError: () => {
        throw new Error('logger down');
      },
    },
  );
  assert.equal(value, 'replica');

  const waits: number[] = [];
  const sleep = async (ms: number) => void waits.push(ms);
  let calls = 0;
  const twice = async () => {
    if (++calls % 2 === 1) throw new Error('once');
    return 'ok';
  };
  assert.equal(await retry(twice, { delay: () => Number.NaN, sleep }), 'ok');
  assert.equal(await retry(twice, { delay: () => -5, sleep }), 'ok');
  assert.equal(await retry(twice, { delay: () => Number.POSITIVE_INFINITY, sleep }), 'ok');
  assert.deepEqual(waits, [0, 0, 0]);
  await retry(twice, {
    delay: () => {
      throw new Error('bad delay');
    },
    sleep,
  });
  assert.ok(Number.isFinite(waits[3]) && (waits[3] ?? -1) >= 0);
});

test('a circuit opens after failures in a row, tries once, and closes on success', async () => {
  let time = 0;
  const states: string[] = [];
  const breaker = circuitBreaker({
    failures: 2,
    resetAfter: 1000,
    now: () => time,
    onStateChange: (state) => {
      states.push(state);
      throw new Error('listener bug');
    },
  });
  const fail = () => breaker.run(async () => Promise.reject(new Error('down')));
  const ok = () => breaker.run(async () => 'ok');
  let calls = 0;
  const counted = () =>
    breaker.run(async () => {
      calls++;
      return 'ok';
    });

  // A success between failures starts the count again.
  await assert.rejects(fail(), /down/);
  assert.equal(await ok(), 'ok');
  await assert.rejects(fail(), /down/);
  assert.equal(breaker.state, 'closed');
  await assert.rejects(fail(), /down/);
  assert.equal(breaker.state, 'open');

  // Open: nothing is called, and the error says how long to wait.
  time = 400;
  await assert.rejects(
    counted(),
    (error) => error instanceof CircuitOpenError && error.retryAfter === 600,
  );
  assert.equal(calls, 0);

  // One trial is let through; while it runs, the others are still refused.
  time = 1000;
  assert.equal(breaker.state, 'half-open');
  let finish: ((value: string) => void) | undefined;
  const trial = breaker.run(
    () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  await assert.rejects(counted(), CircuitOpenError);
  finish?.('recovered');
  assert.equal(await trial, 'recovered');
  assert.equal(breaker.state, 'closed');
  assert.equal(await counted(), 'ok');

  // A failed trial opens it again for the full time.
  await assert.rejects(fail(), /down/);
  await assert.rejects(fail(), /down/);
  time = 2500;
  await assert.rejects(fail(), /down/);
  assert.equal(breaker.state, 'open');
  await assert.rejects(
    counted(),
    (error) => error instanceof CircuitOpenError && error.retryAfter === 1000,
  );
  assert.deepEqual(states, ['open', 'half-open', 'closed', 'open', 'half-open', 'open']);
});

test('a circuit ignores failures that are answers, late results and a stuck trial', async () => {
  let time = 0;
  class NotFound extends Error {}
  const breaker = circuitBreaker({
    failures: 1,
    resetAfter: 1000,
    now: () => time,
    isFailure: (error) => {
      if (error instanceof RangeError) throw new Error('predicate bug');
      return !(error instanceof NotFound);
    },
  });
  await assert.rejects(
    breaker.run(async () => Promise.reject(new NotFound())),
    NotFound,
  );
  assert.equal(breaker.state, 'closed');
  // A predicate that throws has not said "ignore it".
  await assert.rejects(
    breaker.run(async () => Promise.reject(new RangeError('x'))),
    RangeError,
  );
  assert.equal(breaker.state, 'open');

  // A trial that never settles is given up on, and the next call becomes the trial.
  time = 1000;
  const stuck = breaker.run(() => new Promise<string>(() => {}));
  void stuck;
  time = 1500;
  await assert.rejects(
    breaker.run(async () => 'x'),
    CircuitOpenError,
  );
  time = 2000;
  // A trial that fails with an answer shows the dependency is back.
  await assert.rejects(
    breaker.run(async () => Promise.reject(new NotFound())),
    NotFound,
  );
  assert.equal(breaker.state, 'closed');

  // A call that began before the circuit opened and settles afterwards changes nothing.
  let settle: (() => void) | undefined;
  const slow = breaker.run(
    () =>
      new Promise<string>((resolve) => {
        settle = () => resolve('late');
      }),
  );
  await assert.rejects(
    breaker.run(async () => Promise.reject(new Error('down'))),
    /down/,
  );
  assert.equal(breaker.state, 'open');
  settle?.();
  assert.equal(await slow, 'late');
  assert.equal(breaker.state, 'open');

  // A function that throws before returning a promise is a failure like any other.
  const sync = circuitBreaker({ failures: 1 });
  await assert.rejects(
    sync.run(() => {
      throw new Error('sync');
    }),
    /sync/,
  );
  assert.equal(sync.state, 'open');
  await assert.rejects(sync.run(undefined as never), TypeError);

  for (const bad of [0, 1.5, Number.NaN])
    assert.throws(() => circuitBreaker({ failures: bad }), RangeError);
  for (const bad of [0, -1, Number.NaN, 86_400_001])
    assert.throws(() => circuitBreaker({ resetAfter: bad }), RangeError);
  assert.throws(() => circuitBreaker({ isFailure: 'no' as never }), TypeError);
  assert.equal(circuitBreaker({ now: () => Number.NaN }).state, 'closed');
});
