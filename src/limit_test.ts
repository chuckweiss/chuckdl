import { assertEquals, assertRejects } from '@std/assert';
import { createLimiter } from './limit.ts';

Deno.test('limiter: never more than the limit at once, and everyone gets a turn in order', async () => {
  const limit = createLimiter(2);
  const gates = Array.from({ length: 5 }, () => Promise.withResolvers<void>());
  const started: number[] = [];
  let running = 0;
  let most = 0;

  const tasks = gates.map((gate, index) =>
    limit(async () => {
      started.push(index);
      most = Math.max(most, ++running);
      await gate.promise;
      running--;
      return index;
    })
  );

  await Promise.resolve();
  assertEquals(started, [0, 1]);

  // Finishing the second lets the third in, while the first is still running.
  gates[1]?.resolve();
  await tasks[1];
  assertEquals(started, [0, 1, 2]);

  for (const gate of gates) gate.resolve();
  assertEquals(await Promise.all(tasks), [0, 1, 2, 3, 4]);
  assertEquals(started, [0, 1, 2, 3, 4]);
  assertEquals(most, 2);
});

Deno.test('limiter: a failed task gives its slot back', async () => {
  const limit = createLimiter(1);
  await assertRejects(() => limit(() => Promise.reject(new Error('boom'))), Error, 'boom');
  assertEquals(await limit(() => Promise.resolve('next')), 'next');
});

Deno.test('limiter: a freed slot goes to whoever waited, not to a newcomer', async () => {
  const limit = createLimiter(1);
  const gate = Promise.withResolvers<void>();
  const order: string[] = [];

  const first = limit(() => gate.promise);
  const waiter = limit(() => Promise.resolve(void order.push('waiter')));
  gate.resolve();
  await first;
  // Arrives in the instant between the slot being freed and the waiter resuming.
  const newcomer = limit(() => Promise.resolve(void order.push('newcomer')));

  await Promise.all([waiter, newcomer]);
  assertEquals(order, ['waiter', 'newcomer']);
});
