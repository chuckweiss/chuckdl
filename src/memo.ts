/** Single-flight with a short memory: one task per key at a time, its outcome reused for a while. */

export type MemoOptions<T> = Readonly<{
  /**
   * How long a success is reused once it settles: one span for all, or one that goes by what
   * it resolved to. At zero nothing is remembered, and only a run in flight is shared.
   */
  ttlMs: number | ((value: T) => number);
  /**
   * How long a failure is reused once it settles, so retries cannot hammer a failing task:
   * one span for all, or one that goes by the failure. At zero it is not remembered.
   */
  errorTtlMs: number | ((error: unknown) => number);
  /** Most keys remembered at once; the oldest go first. Defaults to 1000. */
  maxEntries?: number;
  now?: () => number;
}>;

/**
 * Runs `task` for `key` unless a run for `key` is in flight or settled recently,
 * in which case it resolves (or rejects) like that run.
 *
 * The returned promise always has a handler attached, so a failure nobody awaits
 * never becomes an unhandled rejection.
 */
export type Memo<T> = (key: string, task: () => Promise<T>) => Promise<T>;

type Entry<T> = {
  readonly promise: Promise<T>;
  /** `Infinity` while in flight. */
  expiresAt: number;
};

const DEFAULT_MAX_ENTRIES = 1000;

export const createMemo = <T>(options: MemoOptions<T>): Memo<T> => {
  const { ttlMs, errorTtlMs, maxEntries = DEFAULT_MAX_ENTRIES, now = Date.now } = options;
  const ttlOf = (value: T): number => typeof ttlMs === 'function' ? ttlMs(value) : ttlMs;
  const errorTtlOf = (error: unknown): number =>
    typeof errorTtlMs === 'function' ? errorTtlMs(error) : errorTtlMs;
  // A Map iterates in insertion order, so its first key is the oldest.
  const entries = new Map<string, Entry<T>>();

  const makeRoom = (at: number): void => {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= at) entries.delete(key);
    }
    for (const key of entries.keys()) {
      if (entries.size < maxEntries) return;
      entries.delete(key);
    }
  };

  return (key, task) => {
    const at = now();
    const cached = entries.get(key);
    if (cached && cached.expiresAt > at) return cached.promise;

    entries.delete(key);
    makeRoom(at);

    // The executor turns a synchronous throw from `task` into a rejection.
    const promise = new Promise<T>((resolve) => resolve(task()));
    const entry: Entry<T> = { promise, expiresAt: Infinity };
    entries.set(key, entry);

    const expireIn = (ms: number): void => {
      entry.expiresAt = now() + ms;
      // Let go of at once, with whatever it resolved to, and not when the next call makes room.
      if (ms <= 0 && entries.get(key) === entry) entries.delete(key);
    };
    promise.then((value) => expireIn(ttlOf(value)), (error) => expireIn(errorTtlOf(error)));

    return promise;
  };
};
