import { assertEquals, assertRejects, assertStrictEquals } from '@std/assert';
import { createMemo } from './memo.ts';

/** A clock tests move by hand. */
const fakeClock = () => {
  let time = 0;
  return { now: () => time, advance: (ms: number) => void (time += ms) };
};

/** A task that counts its runs and settles when the test says so. */
const controlledTask = <T>() => {
  let runs = 0;
  let current = Promise.withResolvers<T>();
  const task = () => {
    runs++;
    current = Promise.withResolvers<T>();
    return current.promise;
  };
  return {
    task,
    runs: () => runs,
    resolve: (value: T) => current.resolve(value),
    reject: (error: Error) => current.reject(error),
  };
};

Deno.test('memo: concurrent calls for one key share one run', async () => {
  const memo = createMemo<string>({ ttlMs: 1000, errorTtlMs: 100 });
  const t = controlledTask<string>();

  const first = memo('a', t.task);
  const second = memo('a', t.task);
  assertStrictEquals(first, second);
  assertEquals(t.runs(), 1);

  t.resolve('done');
  assertEquals(await Promise.all([first, second]), ['done', 'done']);
});

Deno.test('memo: different keys run separately', async () => {
  const memo = createMemo<string>({ ttlMs: 1000, errorTtlMs: 100 });
  let runs = 0;
  const task = () => Promise.resolve(`run ${++runs}`);

  assertEquals(await memo('a', task), 'run 1');
  assertEquals(await memo('b', task), 'run 2');
});

Deno.test('memo: a success is reused for ttlMs', async () => {
  const clock = fakeClock();
  const memo = createMemo<number>({ ttlMs: 1000, errorTtlMs: 100, now: clock.now });
  let runs = 0;
  const task = () => Promise.resolve(++runs);

  assertEquals(await memo('a', task), 1);
  clock.advance(999);
  assertEquals(await memo('a', task), 1);
  clock.advance(1);
  assertEquals(await memo('a', task), 2);
});

Deno.test('memo: a failure is reused for errorTtlMs, then retried', async () => {
  const clock = fakeClock();
  const memo = createMemo<number>({ ttlMs: 1000, errorTtlMs: 100, now: clock.now });
  let runs = 0;
  const task = () => {
    runs++;
    return runs === 1 ? Promise.reject(new Error('boom')) : Promise.resolve(runs);
  };

  await assertRejects(() => memo('a', task), Error, 'boom');
  clock.advance(99);
  await assertRejects(() => memo('a', task), Error, 'boom');
  assertEquals(runs, 1);
  clock.advance(1);
  assertEquals(await memo('a', task), 2);
});

Deno.test('memo: the TTL counts from when the run settles, not when it started', async () => {
  const clock = fakeClock();
  const memo = createMemo<string>({ ttlMs: 100, errorTtlMs: 10, now: clock.now });
  const t = controlledTask<string>();

  const pending = memo('a', t.task);
  clock.advance(10_000);
  assertStrictEquals(memo('a', t.task), pending, 'in flight never expires');
  t.resolve('done');
  await pending;
  clock.advance(99);
  assertStrictEquals(memo('a', t.task), pending);
  assertEquals(t.runs(), 1);
});

Deno.test('memo: a task that throws synchronously becomes a rejection', async () => {
  const memo = createMemo<string>({ ttlMs: 1000, errorTtlMs: 100 });
  await assertRejects(
    () =>
      memo('a', () => {
        throw new Error('sync');
      }),
    Error,
    'sync',
  );
});

Deno.test('memo: an unawaited failure is not an unhandled rejection', async () => {
  const memo = createMemo<string>({ ttlMs: 1000, errorTtlMs: 100 });
  memo('a', () => Promise.reject(new Error('nobody listens')));
  // Deno fails the test on an unhandled rejection; give it the chance to.
  await new Promise((resolve) => setTimeout(resolve, 0));
});

Deno.test('memo: beyond maxEntries the oldest key is evicted', async () => {
  const memo = createMemo<string>({ ttlMs: 1000, errorTtlMs: 100, maxEntries: 2 });
  const runs: string[] = [];
  const task = (key: string) => () => {
    runs.push(key);
    return Promise.resolve(key);
  };

  await memo('a', task('a'));
  await memo('b', task('b'));
  await memo('c', task('c')); // evicts a
  await memo('b', task('b'));
  await memo('c', task('c'));
  await memo('a', task('a')); // runs again, evicts b
  assertEquals(runs, ['a', 'b', 'c', 'a']);
});

Deno.test('memo: expired entries are dropped before live ones', async () => {
  const clock = fakeClock();
  const memo = createMemo<string>({
    ttlMs: 1000,
    errorTtlMs: 10,
    maxEntries: 2,
    now: clock.now,
  });
  const runs: string[] = [];
  const task = (key: string, fail = false) => () => {
    runs.push(key);
    return fail ? Promise.reject(new Error(key)) : Promise.resolve(key);
  };

  await memo('failing', task('failing', true)).catch(() => {});
  await memo('live', task('live'));
  clock.advance(10); // `failing` has expired, `live` has not
  await memo('new', task('new'));
  await memo('live', task('live'));
  assertEquals(runs, ['failing', 'live', 'new']);
});

Deno.test('memo: the TTL can go by what the run resolved to, and at zero nothing is remembered', async () => {
  const clock = fakeClock();
  const memo = createMemo<number>({
    ttlMs: (value) => value % 2 === 0 ? 1000 : 0,
    errorTtlMs: 100,
    now: clock.now,
  });
  let runs = 0;
  const task = () => Promise.resolve(++runs);

  // Odd: shared while in flight, and gone the moment it settles.
  const first = memo('a', task);
  assertStrictEquals(memo('a', task), first);
  assertEquals(await first, 1);

  // Even: kept for its second.
  assertEquals(await memo('a', task), 2);
  clock.advance(999);
  assertEquals(await memo('a', task), 2);
  clock.advance(1);
  assertEquals(await memo('a', task), 3);
});

Deno.test('memo: how long a failure is reused can go by the failure, and at zero it is not', async () => {
  const clock = fakeClock();
  const memo = createMemo<number>({
    ttlMs: 1000,
    errorTtlMs: (error) => error instanceof Error && error.message === 'passing' ? 0 : 100,
    now: clock.now,
  });
  let runs = 0;
  const failing = (message: string) => () => {
    runs++;
    return Promise.reject(new Error(message));
  };

  await assertRejects(() => memo('a', failing('passing')), Error, 'passing');
  await assertRejects(() => memo('a', failing('passing')), Error, 'passing');
  assertEquals(runs, 2);

  await assertRejects(() => memo('b', failing('lasting')), Error, 'lasting');
  await assertRejects(() => memo('b', failing('lasting')), Error, 'lasting');
  assertEquals(runs, 3);
});
