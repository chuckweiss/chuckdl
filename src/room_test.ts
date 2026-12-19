import { assertEquals, assertThrows } from '@std/assert';
import { evictions } from './room.ts';
import type { StoredObject } from './types.ts';

const MB = 1_000_000;

/** `[key, megabytes, day stored]`, the way the cases below are easiest to read. */
const stored = (rows: ReadonlyArray<readonly [string, number, number]>): StoredObject[] =>
  rows.map(([key, megabytes, day]) => ({ key, bytes: megabytes * MB, storedAt: day * 86_400_000 }));

const own = (key: string): boolean => key.startsWith('video/') || key.startsWith('gif/');

/** Three publishes, 600 MB in all: a video stored on day 1, a GIF on day 2, a video on day 3. */
const SHELF = stored([
  ['video/b-2.mp4', 290, 3],
  ['video/a-1', 0, 1],
  ['video/a-1.mp4', 199, 1],
  ['gif/c-3.avif', 100, 2],
  ['video/b-2.jpg', 10, 3],
  ['video/b-2', 0, 3],
  ['video/a-1.jpg', 1, 1],
]);

const A = ['video/a-1', 'video/a-1.mp4', 'video/a-1.jpg'];
const B = ['video/b-2.mp4', 'video/b-2.jpg', 'video/b-2'];
const C = ['gif/c-3.avif'];

Deno.test('evictions: whole publishes go, oldest first, and no more than it takes', () => {
  const cases: ReadonlyArray<readonly [string, number, number, readonly string[]]> = [
    ['an empty store has nothing to give and needs to give nothing', 0, 1000, []],
    ['it fits', 100, 1000, []],
    ['it fits exactly', 400, 1000, []],
    ['one byte over: the oldest publish goes, all three objects of it', 400.000001, 1000, A],
    ['more than the oldest frees: the next oldest too', 601, 1000, [...A, ...C]],
    ['all of it', 1000, 1000, [...A, ...C, ...B]],
  ];
  for (const [name, incoming, limit, expected] of cases) {
    const objects = name.startsWith('an empty') ? [] : SHELF;
    assertEquals(evictions(objects, incoming * MB, limit * MB, own), expected, name);
  }
});

Deno.test('evictions: a publish is as old as the last thing stored for it', () => {
  // The page of `a` was stored again on day 4, after everything else: it is no longer the oldest.
  const objects = stored([
    ['video/a-1.mp4', 200, 1],
    ['video/a-1', 0, 4],
    ['gif/c-3.avif', 100, 2],
  ]);
  assertEquals(evictions(objects, 800 * MB, 1000 * MB, own), ['gif/c-3.avif']);
});

Deno.test('evictions: what the bot did not store counts, and is never removed', () => {
  const objects = [...SHELF, ...stored([['backup.zip', 300, 0], ['videos/old.mp4', 50, 0]])];

  // 950 MB held, 350 of it not the bot's: 100 more is 50 over, and the oldest of its own goes.
  assertEquals(evictions(objects, 100 * MB, 1000 * MB, own), A);
  // 650 more needs all 600 MB of its own gone.
  assertEquals(evictions(objects, 650 * MB, 1000 * MB, own), [...A, ...C, ...B]);
  // One megabyte more than that cannot be had.
  assertThrows(
    () => evictions(objects, 651 * MB, 1000 * MB, own),
    Error,
    "No room for 651.0 MB within 1000.0 MB: 350.0 MB of what the store holds is not the bot's to remove",
  );
});

Deno.test('evictions: a video at another speed is a publish of its own, whatever its folder is called', () => {
  // The same video three times over: as it was made, at 2x, and at 1.5x, whose folder has a dot in it.
  const shelf = stored([
    ['video/a-1', 0, 3],
    ['video/a-1.mp4', 100, 3],
    ['video/a-1.jpg', 1, 3],
    ['video/1.5x/a-1', 0, 1],
    ['video/1.5x/a-1.mp4', 100, 1],
    ['video/1.5x/a-1.jpg', 1, 1],
    ['video/2x/a-1', 0, 2],
    ['video/2x/a-1.mp4', 100, 2],
    ['video/2x/a-1.jpg', 1, 2],
    ['gif/0.5x/a-1.avif', 50, 4],
  ]);
  const oldest = ['video/1.5x/a-1', 'video/1.5x/a-1.mp4', 'video/1.5x/a-1.jpg'];
  const next = ['video/2x/a-1', 'video/2x/a-1.mp4', 'video/2x/a-1.jpg'];
  assertEquals(evictions(shelf, 1 * MB, 353 * MB, own), oldest);
  assertEquals(evictions(shelf, 102 * MB, 353 * MB, own), [...oldest, ...next]);
});
