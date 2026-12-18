/** A concurrency limit: at most `max` tasks run at once, the rest wait their turn in order. */

export type Limiter = <T>(task: () => Promise<T>) => Promise<T>;

export const createLimiter = (max: number): Limiter => {
  let running = 0;
  const waiting: Array<() => void> = [];

  // A finished task hands its slot straight to the next in line. Giving the slot back and
  // letting the waiter take it again would let a newcomer slip in between the two.
  const release = (): void => {
    const next = waiting.shift();
    if (next) next();
    else running--;
  };

  return async (task) => {
    if (running < max) running++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      release();
    }
  };
};
