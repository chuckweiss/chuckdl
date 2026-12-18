/** Narrowing values we do not control: JSON from yt-dlp and ffprobe, URLs from users. */

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A non-empty string, or nothing. */
export const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

/** A finite number above zero, or nothing. */
export const positive = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

/**
 * `value` as a normalised http(s) URL, or nothing when it is not one.
 *
 * Everything downstream (yt-dlp, the log, replies, cache keys) gets this one spelling: the
 * URL parser has already dropped stray whitespace and line breaks, and the fragment goes too,
 * because a site never sees it and yt-dlp reads instructions of its own out of it.
 */
export const parseHttpUrl = (value: string): string | undefined => {
  const url = URL.parse(value);
  if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) return undefined;
  // A name without a dot is a machine on this network, never a video site.
  if (!url.hostname.includes('.')) return undefined;
  url.hash = '';
  return url.href;
};
