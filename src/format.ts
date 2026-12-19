/** Units of time, and text for people and logs: durations, sizes, what a user is told about an error. */

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** `12.3 s`, from a number of seconds. */
export const seconds = (value: number): string => `${value.toFixed(1)} s`;

/** A deadline in words, from milliseconds: `30 s`, `15 min`. */
export const span = (ms: number): string => ms < MINUTE ? `${ms / SECOND} s` : `${ms / MINUTE} min`;

/** `4.2 MB`, in the decimal megabytes Discord and Cloudflare count in. */
export const megabytes = (bytes: number): string => `${(bytes / 1_000_000).toFixed(1)} MB`;

/** `4.2 GB`, for what a megabyte count would make hard to read. */
export const gigabytes = (bytes: number): string => `${(bytes / 1_000_000_000).toFixed(1)} GB`;

/**
 * What a user is told about `error`: its own message and nothing else. The cause chain
 * stays in the log, because it names things that are nobody else's business (the storage
 * endpoint and bucket, Discord's raw answers).
 */
export const userMessage = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).trim() || 'Unknown error';
