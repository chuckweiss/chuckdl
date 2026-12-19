import { assertEquals } from '@std/assert';
import { atSpeed, MAX_SPEED, MIN_SPEED, NORMAL_SPEED, parseSpeed, speedLabel } from './speed.ts';

Deno.test('parseSpeed takes a number from a quarter to four times, kept to the hundredth', () => {
  const cases: ReadonlyArray<readonly [unknown, number | undefined]> = [
    [1, 1],
    [2, 2],
    [0.5, 0.5],
    [1.5, 1.5],
    [MIN_SPEED, 0.25],
    [MAX_SPEED, 4],
    // Rounded first, so what is asked for and what is made are the same number.
    [1.234, 1.23],
    [1.999, 2],
    [0.249, 0.25],
    [4.004, 4],
    // Out of range, on either side of the rounding.
    [0.244, undefined],
    [4.006, undefined],
    [0, undefined],
    [-2, undefined],
    [100, undefined],
    // Not a number at all.
    [NaN, undefined],
    [Infinity, undefined],
    ['2', undefined],
    [true, undefined],
    [null, undefined],
    [undefined, undefined],
  ];
  for (const [value, expected] of cases) assertEquals(parseSpeed(value), expected, String(value));
});

Deno.test('speedLabel and atSpeed write a speed the way people do, and say nothing of the normal one', () => {
  const cases: ReadonlyArray<readonly [number, string, string]> = [
    [NORMAL_SPEED, '1x', ''],
    [2, '2x', ' at 2x'],
    [0.5, '0.5x', ' at 0.5x'],
    [1.25, '1.25x', ' at 1.25x'],
  ];
  for (const [speed, label, words] of cases) {
    assertEquals(speedLabel(speed), label);
    assertEquals(atSpeed(speed), words);
  }
});
