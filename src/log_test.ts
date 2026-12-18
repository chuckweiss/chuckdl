import { assertEquals, assertMatch, assertStringIncludes } from '@std/assert';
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

Deno.test('an oversized file is rotated to .1 at creation, replacing the old .1', () =>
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

Deno.test('no file means console only', () => {
  quietly(() => createLogger().info('console'));
});
