import { assert, assertEquals, assertMatch, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { withTempDir } from './process.ts';
import { createLogger, describeCause, formatLine, ROTATE_BYTES } from './log.ts';

/** Runs `body` with console output swallowed, so test output stays readable. */
const quietly = <T>(body: () => T): T => {
  const { log, warn, error } = console;
  console.log = console.warn = console.error = () => {};
  try {
    return body();
  } finally {
    Object.assign(console, { log, warn, error });
  }
};

const LINE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z (INFO |WARN |ERROR) /;

Deno.test('formatLine: ISO timestamp, padded level, message', () => {
  const time = new Date('2026-12-18T12:00:00.000Z');
  assertEquals(formatLine(time, 'info', 'hi'), '2026-12-18T12:00:00.000Z INFO  hi');
  assertEquals(formatLine(time, 'error', 'oh'), '2026-12-18T12:00:00.000Z ERROR oh');
});

Deno.test('describeCause: message, stack and nested causes', () => {
  const inner = new Error('inner problem');
  const text = describeCause(new Error('outer problem', { cause: inner }));
  assertStringIncludes(text, 'Error: outer problem');
  assertStringIncludes(text, 'log_test.ts');
  assertStringIncludes(text, 'Caused by: Error: inner problem');
  assertStringIncludes(describeCause({ status: 413 }), 'status: 413');
  assertEquals(describeCause('plain'), '"plain"');
});

Deno.test('describeCause: a cause cycle terminates', () => {
  const error = new Error('loop');
  error.cause = error;
  assertEquals(describeCause(error).split('Caused by:').length, 6);
});

Deno.test('lines are appended to the file', () =>
  withTempDir(async (dir) => {
    const file = join(dir, 'bot.log');
    await Deno.writeTextFile(file, 'earlier\n');
    quietly(() => {
      const log = createLogger(file);
      log.info('first');
      log.warn('second');
      log.error('third', new Error('boom'));
    });
    const lines = (await Deno.readTextFile(file)).split('\n');
    assertEquals(lines[0], 'earlier');
    assertMatch(lines[1] ?? '', LINE);
    assertStringIncludes(lines[1] ?? '', 'INFO  first');
    assertStringIncludes(lines[2] ?? '', 'WARN  second');
    assertStringIncludes(lines[3] ?? '', 'ERROR third');
    assertEquals(lines[4], 'Error: boom');
  }));

Deno.test('a file already oversized is rotated to .1 before the first line, replacing the old .1', () =>
  withTempDir(async (dir) => {
    const file = join(dir, 'bot.log');
    await Deno.writeTextFile(`${file}.1`, 'ancient');
    await Deno.writeFile(file, new Uint8Array(ROTATE_BYTES + 1));
    quietly(() => createLogger(file).info('fresh'));
    assertEquals((await Deno.stat(`${file}.1`)).size, ROTATE_BYTES + 1);
    assertStringIncludes(await Deno.readTextFile(file), 'fresh');
  }));

Deno.test('a small file is left alone', () =>
  withTempDir(async (dir) => {
    const file = join(dir, 'bot.log');
    await Deno.writeTextFile(file, 'kept\n');
    quietly(() => createLogger(file).info('more'));
    assertStringIncludes(await Deno.readTextFile(file), 'kept\n');
    assertEquals(await Deno.stat(`${file}.1`).catch(() => undefined), undefined);
  }));

Deno.test('a file that cannot be written does not throw', () =>
  withTempDir((dir) => {
    // A directory cannot be appended to.
    const log = quietly(() => createLogger(dir));
    quietly(() => {
      log.info('still fine');
      log.error('also fine', new Error('x'));
    });
    return Promise.resolve();
  }));

Deno.test('the file is rotated in the middle of a run once it passes the limit', () =>
  withTempDir(async (dir) => {
    const file = join(dir, 'bot.log');
    const filler = 'x'.repeat(1024 * 1024);
    quietly(() => {
      const log = createLogger(file);
      // Five lines of a megabyte and a timestamp each: just past the limit. Then two more.
      for (let i = 0; i < 5; i++) log.info(filler);
      log.info('after the limit');
      log.info('and one more');
    });
    const rotated = (await Deno.stat(`${file}.1`)).size;
    assert(rotated > ROTATE_BYTES, `${rotated}`);
    const lines = (await Deno.readTextFile(file)).trimEnd().split('\n');
    assertEquals(lines.length, 2);
    assertStringIncludes(lines[0] ?? '', 'after the limit');
    assertStringIncludes(lines[1] ?? '', 'and one more');
  }));

Deno.test('a rotation that fails does not stop the lines', () =>
  withTempDir(async (dir) => {
    const file = join(dir, 'bot.log');
    await Deno.writeFile(file, new Uint8Array(ROTATE_BYTES + 1));
    // A directory with something in it cannot be replaced by the rename.
    await Deno.mkdir(join(`${file}.1`, 'in the way'), { recursive: true });
    quietly(() => {
      const log = createLogger(file);
      log.info('still written');
      log.info('and again');
    });
    const text = await Deno.readTextFile(file);
    assertStringIncludes(text, 'still written');
    assertStringIncludes(text, 'and again');
  }));
