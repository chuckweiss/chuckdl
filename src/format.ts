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

/** Discord rejects message content longer than this. */
export const MESSAGE_LIMIT = 2000;

/** `text` cut to at most `max` UTF-16 units, marked with an ellipsis, never splitting a surrogate pair. */
export const truncate = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const end = max - 1;
  const code = text.charCodeAt(end - 1);
  const safeEnd = code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
  return `${text.slice(0, safeEnd)}…`;
};
