/** Timestamped log lines, on the console and appended to a file. */

import type { Logger } from './types.ts';

export type Level = 'info' | 'warn' | 'error';

/** Once the log file passes this size it is moved aside to `<file>.1`. */
export const ROTATE_BYTES = 5 * 1024 * 1024;

/** Causes nest (a RetryError wraps the last attempt's error); a loop must not hang the logger. */
const MAX_CAUSE_DEPTH = 5;

export const formatLine = (time: Date, level: Level, message: string): string =>
  `${time.toISOString()} ${level.toUpperCase().padEnd(5)} ${message}`;

/** Message, stack and nested causes of `cause`, which may be anything that was thrown. */
export const describeCause = (cause: unknown, depth = 0): string => {
  if (!(cause instanceof Error)) return Deno.inspect(cause, { depth: 4 });
  // V8 stacks begin with `Name: message`; an error without one still needs its message.
  const own = cause.stack ?? `${cause.name}: ${cause.message}`;
  if (cause.cause === undefined || depth >= MAX_CAUSE_DEPTH) return own;
  return `${own}\nCaused by: ${describeCause(cause.cause, depth + 1)}`;
};

const ignoreNotFound = <T>(action: () => T): T | undefined => {
  try {
    return action();
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    return undefined;
  }
};

const CONSOLE: Readonly<Record<Level, (line: string) => void>> = {
  info: (line) => console.log(line),
  warn: (line) => console.warn(line),
  error: (line) => console.error(line),
};

/**
 * Lines go to the console and are appended to `file`. Writes are synchronous so lines keep
 * their order and nothing is lost when the process exits.
 *
 * The file is rotated whenever it has passed `ROTATE_BYTES`, at startup or in the middle of
 * a run: the bot stays up for weeks, and an outage alone can fill megabytes with reconnects.
 *
 * A failed write or rotation never throws. It is reported on the console the first time,
 * and every later line still tries the file again in case the problem was passing.
 */
export const createLogger = (file: string): Logger => {
  const encoder = new TextEncoder();
  /** Bytes in `file`, counted here instead of asked of the disk for every line. */
  let size: number | undefined;
  let failureReported = false;

  /** On the console only, and only once: the file is the thing that is broken. */
  const complain = (problem: string, error: unknown): void => {
    if (failureReported) return;
    failureReported = true;
    console.error(formatLine(new Date(), 'error', `${problem} ${file}\n${describeCause(error)}`));
  };

  const rotate = (): void => {
    // Counted from zero whether or not it works: a rotation that fails (the file is open in
    // another program) is tried again after another `ROTATE_BYTES`, not on every line.
    size = 0;
    try {
      ignoreNotFound(() => Deno.removeSync(`${file}.1`));
      Deno.renameSync(file, `${file}.1`);
    } catch (error) {
      complain('Cannot rotate log file', error);
    }
  };

  const append = (line: string): void => {
    try {
      size ??= ignoreNotFound(() => Deno.statSync(file).size) ?? 0;
      if (size > ROTATE_BYTES) rotate();
      const bytes = encoder.encode(`${line}\n`);
      Deno.writeFileSync(file, bytes, { append: true });
      size += bytes.byteLength;
    } catch (error) {
      complain('Cannot write log file', error);
    }
  };

  const write = (level: Level, message: string): void => {
    const line = formatLine(new Date(), level, message);
    CONSOLE[level](line);
    append(line);
  };

  return {
    info: (message) => write('info', message),
    warn: (message) => write('warn', message),
    error: (message, cause) =>
      write('error', cause === undefined ? message : `${message}\n${describeCause(cause)}`),
  };
};
