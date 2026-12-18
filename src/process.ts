/** Running external programs and scoping temporary directories. */

export type RunOptions = Readonly<{
  signal?: AbortSignal;
}>;

const STDERR_TAIL_LINES = 12;

/** The last `lines` lines of `text`. Progress bars redraw with a bare `\r`, so that counts as a break. */
const tail = (text: string, lines: number): string =>
  text.trim().split(/[\r\n]+/).slice(-lines).join('\n');

/**
 * Runs `command` with `args`, never through a shell, and resolves to its trimmed stdout.
 *
 * A non-zero exit rejects with the end of stderr, which is where yt-dlp and ffmpeg
 * put the line that explains the failure.
 */
export const run = async (
  command: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<string> => {
  const { success, code, stdout, stderr } = await new Deno.Command(command, {
    args: [...args],
    stdin: 'null',
    stdout: 'piped',
    stderr: 'piped',
    signal: options.signal,
  }).output();

  const decoder = new TextDecoder();
  if (!success) {
    const reason = tail(decoder.decode(stderr), STDERR_TAIL_LINES);
    throw new Error(`${command} exited with code ${code}\n${reason}`);
  }

  return decoder.decode(stdout).trim();
};

/** Runs `use` with a fresh temporary directory, removed afterwards whether `use` succeeded or not. */
export const withTempDir = async <T>(use: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await Deno.makeTempDir({ prefix: 'chuckdl_' });
  try {
    return await use(dir);
  } finally {
    // A leftover temp directory is not worth failing the request over.
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
};
