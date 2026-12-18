/** Single-flight with a short memory: one task per key at a time, its outcome reused for a while. */

export type MemoOptions = Readonly<{
  /** How long a success is reused once it settles. */
  ttlMs: number;
  /** How long a failure is reused once it settles, so retries cannot hammer a failing task. */
  errorTtlMs: number;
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

export const createMemo = <T>(options: MemoOptions): Memo<T> => {
  const { ttlMs, errorTtlMs, maxEntries = DEFAULT_MAX_ENTRIES, now = Date.now } = options;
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

    const expireIn = (ms: number) => () => {
      entry.expiresAt = now() + ms;
    };
    promise.then(expireIn(ttlMs), expireIn(errorTtlMs));

    return promise;
  };
};
