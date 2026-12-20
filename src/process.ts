/** Running external programs and scoping temporary directories. */

import { basename, dirname, join } from '@std/path';
import { span } from './format.ts';
import type { Attachment } from './types.ts';

export type RunOptions = Readonly<{
  /** The program is killed, and the run rejects, once it has taken this long. */
  timeoutMs: number;
}>;

const STDERR_TAIL_LINES = 12;

const TEMP_PREFIX = 'chuckdl_';

/** The last `lines` lines of `text`. Progress bars redraw with a bare `\r`, so that counts as a break. */
export const tail = (text: string, lines: number): string =>
  text.trim().split(/[\r\n]+/).slice(-lines).join('\n');

/** How a program ended. */
export type Outcome = Readonly<{
  success: boolean;
  code: number;
  /** Killed for passing its deadline, which is then why it did not succeed. */
  timedOut: boolean;
  stdout: string;
  stderr: string;
}>;

/**
 * Runs `command` with `args`, never through a shell, and resolves to how it ended, whatever
 * that was: for a program whose exit code says what went wrong. Every run has a deadline: a
 * program that never exits would otherwise hold its request, and everyone waiting on the same
 * video, forever.
 */
export const execute = async (
  command: string,
  args: readonly string[],
  { timeoutMs }: RunOptions,
): Promise<Outcome> => {
  const signal = AbortSignal.timeout(timeoutMs);
  const { success, code, stdout, stderr } = await new Deno.Command(command, {
    args: [...args],
    stdin: 'null',
    stdout: 'piped',
    stderr: 'piped',
    signal,
  }).output();

  const decoder = new TextDecoder();
  return {
    success,
    code,
    timedOut: !success && signal.aborted,
    stdout: decoder.decode(stdout).trim(),
    stderr: decoder.decode(stderr).trim(),
  };
};

/**
 * Runs `command` like `execute` and resolves to its trimmed stdout.
 *
 * A non-zero exit rejects with the end of stderr, which is where yt-dlp and ffmpeg
 * put the line that explains the failure.
 */
export const run = async (
  command: string,
  args: readonly string[],
  options: RunOptions,
): Promise<string> => {
  const { success, code, timedOut, stdout, stderr } = await execute(command, args, options);
  if (success) return stdout;
  if (timedOut) throw new Error(`${command} timed out after ${span(options.timeoutMs)}`);
  throw new Error(`${command} exited with code ${code}\n${tail(stderr, STDERR_TAIL_LINES)}`);
};

/** Runs `use` with a fresh temporary directory, removed afterwards whether `use` succeeded or not. */
export const withTempDir = async <T>(use: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await Deno.makeTempDir({ prefix: TEMP_PREFIX });
  try {
    return await use(dir);
  } finally {
    // A leftover temp directory is not worth failing the request over; the next boot sweeps it.
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
};

/**
 * The file at `path` read into memory under its own name: what is posted as a file is sent
 * after the temporary directory it was made in is gone.
 */
export const attachmentOf = async (path: string): Promise<Attachment> => ({
  name: basename(path),
  blob: new Blob([await Deno.readFile(path)]),
});

/** Where `withTempDir` makes its directories. Asked by making one, so the two can never disagree. */
const tempRoot = async (): Promise<string> => {
  const dir = await Deno.makeTempDir({ prefix: TEMP_PREFIX });
  await Deno.remove(dir);
  return dirname(dir);
};

/**
 * Removes the temp directories earlier runs left behind and resolves to their names.
 *
 * A directory outlives its request when the process is killed mid-download, or when another
 * program (a virus scanner, say) still has the video open at clean-up time. Only directories
 * untouched for `olderThanMs` go, so one that another process is working in is left alone.
 */
export const sweepTempDirs = async (olderThanMs: number, root?: string): Promise<string[]> => {
  const parent = root ?? await tempRoot();
  const cutoff = Date.now() - olderThanMs;
  const removed: string[] = [];

  for await (const entry of Deno.readDir(parent)) {
    if (!entry.isDirectory || !entry.name.startsWith(TEMP_PREFIX)) continue;
    const path = join(parent, entry.name);
    const modified = (await Deno.stat(path).catch(() => undefined))?.mtime?.getTime();
    if (modified === undefined || modified > cutoff) continue;
    // One that still cannot be removed is tried again at the next boot.
    const gone = await Deno.remove(path, { recursive: true }).then(() => true, () => false);
    if (gone) removed.push(entry.name);
  }

  return removed;
};
