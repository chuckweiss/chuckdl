/** Timestamped log lines on the console and, under the scheduled task, in a file. */

import type { Logger } from './types.ts';

export type Level = 'info' | 'warn' | 'error';

/** A log file over this size at startup is moved aside to `<file>.1`. */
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

const ignoreNotFound = (action: () => void): void => {
  try {
    action();
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
};

/** Moves an oversized `file` to `<file>.1`, replacing any older one. A missing file is fine. */
const rotate = (file: string): void => {
  let size = 0;
  ignoreNotFound(() => size = Deno.statSync(file).size);
  if (size <= ROTATE_BYTES) return;
  ignoreNotFound(() => Deno.removeSync(`${file}.1`));
  Deno.renameSync(file, `${file}.1`);
};

const CONSOLE: Readonly<Record<Level, (line: string) => void>> = {
  info: (line) => console.log(line),
  warn: (line) => console.warn(line),
  error: (line) => console.error(line),
};

/**
 * Lines go to the console and, when `file` is given, are appended to it. Writes are
 * synchronous so lines keep their order and nothing is lost when the process exits.
 * A failed write never throws; it is reported on the console the first time, and every
 * later line still tries the file again in case the problem was passing.
 */
export const createLogger = (file?: string): Logger => {
  let failureReported = false;

  const append = (line: string): void => {
    if (file === undefined) return;
    try {
      Deno.writeTextFileSync(file, `${line}\n`, { append: true });
    } catch (error) {
      if (failureReported) return;
      failureReported = true;
      console.error(
        formatLine(new Date(), 'error', `Cannot write log file ${file}\n${describeCause(error)}`),
      );
    }
  };

  const write = (level: Level, message: string): void => {
    const line = formatLine(new Date(), level, message);
    CONSOLE[level](line);
    append(line);
  };

  if (file !== undefined) {
    try {
      rotate(file);
    } catch (error) {
      write('warn', `Cannot rotate log file ${file}\n${describeCause(error)}`);
    }
  }

  return {
    info: (message) => write('info', message),
    warn: (message) => write('warn', message),
    error: (message, cause) =>
      write('error', cause === undefined ? message : `${message}\n${describeCause(cause)}`),
  };
};
