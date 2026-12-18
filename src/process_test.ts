import { assert, assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { HOUR } from './format.ts';
import { run, sweepTempDirs, withTempDir } from './process.ts';

/** This very Deno as the program to run, so the tests need nothing else installed. */
const deno = (script: string, timeoutMs = 60_000): Promise<string> =>
  run(Deno.execPath(), ['eval', script], { timeoutMs });

Deno.test('run resolves to trimmed stdout', async () => {
  assertEquals(await deno('console.log("  hello  ")'), 'hello');
});

Deno.test('run rejects with the exit code and the end of stderr', async () => {
  const script = 'for (let i = 0; i < 20; i++) console.error("line " + i); Deno.exit(3)';
  const error = await assertRejects(() => deno(script), Error, 'exited with code 3');
  const lines = error.message.split('\n');
  assertEquals(lines.length, 13);
  assertEquals(lines.at(-1), 'line 19');
});

Deno.test('run kills a program that outlives its deadline and says so', async () => {
  const started = performance.now();
  const error = await assertRejects(
    () => deno('setTimeout(() => {}, 60_000)', 500),
    Error,
    'timed out after 0.5 s',
  );
  assert(!error.message.includes('exited with code'));
  assert(performance.now() - started < 30_000);
});

Deno.test('withTempDir removes its directory, also when the work fails', async () => {
  let seen = '';
  await assertRejects(
    () =>
      withTempDir(async (dir) => {
        seen = dir;
        await Deno.writeTextFile(join(dir, 'file'), 'x');
        throw new Error('boom');
      }),
    Error,
    'boom',
  );
  assertEquals(await Deno.stat(seen).catch(() => 'removed'), 'removed');
});

Deno.test('sweepTempDirs removes only old directories of ours', () =>
  withTempDir(async (root) => {
    const old = new Date(Date.now() - 3 * HOUR);
    const make = async (name: string, mtime?: Date): Promise<void> => {
      await Deno.mkdir(join(root, name, 'source'), { recursive: true });
      await Deno.writeTextFile(join(root, name, 'source', 'video.mp4'), 'x');
      if (mtime) await Deno.utime(join(root, name), mtime, mtime);
    };
    await make('chuckdl_stale', old);
    await make('chuckdl_in_use');
    await make('someone_elses', old);
    await Deno.writeTextFile(join(root, 'chuckdl_a_file'), 'x');
    await Deno.utime(join(root, 'chuckdl_a_file'), old, old);

    assertEquals(await sweepTempDirs(HOUR, root), ['chuckdl_stale']);
    const left = (await Array.fromAsync(Deno.readDir(root), (entry) => entry.name)).sort();
    assertEquals(left, ['chuckdl_a_file', 'chuckdl_in_use', 'someone_elses']);
  }));
