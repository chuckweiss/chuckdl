import { assertEquals, assertRejects } from '@std/assert';
import { retrying } from './retry.ts';

const QUICK = { maxAttempts: 3, minTimeout: 1, jitter: 0 };

Deno.test('retrying resolves to the first attempt that works', async () => {
  let attempts = 0;
  const result = await retrying(() => {
    attempts += 1;
    return attempts < 3 ? Promise.reject(new Error('not yet')) : Promise.resolve('done');
  }, QUICK);

  assertEquals(result, 'done');
  assertEquals(attempts, 3);
});

Deno.test('retrying rejects with the last attempt\u2019s own error, not a wrapper', async () => {
  let attempts = 0;
  const error = await assertRejects(() =>
    retrying(() => {
      attempts += 1;
      return Promise.reject(new Error(`failure ${attempts}`));
    }, QUICK)
  );

  assertEquals((error as Error).message, 'failure 3');
});

Deno.test('retrying does not try again what is not worth it', async () => {
  let attempts = 0;
  await assertRejects(
    () =>
      retrying(() => {
        attempts += 1;
        return Promise.reject(new Error('gone'));
      }, { ...QUICK, isRetriable: () => false }),
    Error,
    'gone',
  );

  assertEquals(attempts, 1);
});
