/** Playing a video faster or slower than it was made: what a speed may be, and how it is written. */

/** As it was made. Nothing is re-timed at this speed, and a download can be kept as it comes. */
export const NORMAL_SPEED = 1;

/** A quarter of the speed still moves, and at four times it a video can still be followed. Chosen. */
export const MIN_SPEED = 0.25;
export const MAX_SPEED = 4;

/**
 * Pure. `value` as a speed, or nothing when it is not a number from `MIN_SPEED` to `MAX_SPEED`.
 * Kept to the hundredth, which leaves a speed an exact fraction for frame rates to be
 * multiplied by, and a short thing to write in a file name.
 */
export const parseSpeed = (value: unknown): number | undefined => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const speed = Math.round(value * 100) / 100;
  return speed >= MIN_SPEED && speed <= MAX_SPEED ? speed : undefined;
};

/** Pure. A speed as people write it: `2x`, `0.5x`, `1.25x`. */
export const speedLabel = (speed: number): string => `${speed}x`;

/**
 * Pure. The words that follow something said of a video at `speed`: ` at 2x`. Nothing at the
 * speed it was made, which is what everything is taken to be until it says otherwise.
 */
export const atSpeed = (speed: number): string =>
  speed === NORMAL_SPEED ? '' : ` at ${speedLabel(speed)}`;
