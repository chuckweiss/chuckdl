/** yt-dlp: metadata probes, downloads and self-update. */

import type { MediaOptions, VideoInfo } from './types.ts';
import type { DownloadLimits, SizeLimit } from './budget.ts';
import { MINUTE } from './format.ts';
import { isLocalLink, isRecord, parseHttpUrl, positive, text } from './narrow.ts';
import { run } from './process.ts';

const YT_DLP = 'yt-dlp';

/**
 * What is being fetched, which decides the rendition worth fetching. A video that may be kept
 * as it comes is chosen to fit `limits`. Something that is encoded whatever it is (a GIF, a
 * video at another speed) is only a source: all that matters is that it is big enough for
 * what it becomes, `shortSide` on the smaller side, and no bigger.
 */
export type Wanted =
  | Readonly<{ kind: 'video'; limits: DownloadLimits }>
  | Readonly<{ kind: 'source'; shortSide: number }>;

/**
 * H.264 or H.265 as sites spell them (`avc1.64002A`, `h264`, `hev1.1.6.L93.B0`, `hvc1`, `H.265`).
 * The `?` lets a format through when the site does not say what it is: that is found out
 * after the download, and it is H.264 far more often than not.
 */
const KEPT_CODEC = "[vcodec~=?'(?i)^(avc|hev|hvc|hevc|[hx][.]?26[45])']";

/** Of known size. A format with neither a codec nor a size is not worth more than a known video. */
const SIZED = '[height>0]';

/**
 * Big enough to be worth keeping: 360 or more on the smaller side. For a video of two hours
 * only 144p is small enough to keep, and at that length an encode has room for 360p, so
 * anything smaller is passed over and the video is encoded instead.
 */
const WATCHABLE = '[width>=?360][height>=?360]';

/**
 * No bigger than `limit`, by whatever the site states: a size, an estimate of one, or a
 * bitrate (in kbit/s, and all an HLS rendition has). A format that states none of them gets
 * through, and its size is found out after the download.
 */
const fits = ({ bytes, bitrate }: SizeLimit): string =>
  `[filesize<?${bytes}][filesize_approx<?${bytes}]` +
  (bitrate === undefined ? '' : `[tbr<?${Math.floor(bitrate / 1000)}]`);

/**
 * Pure. The formats to take for a video, in yt-dlp's selector language. yt-dlp tries the
 * alternatives in order and takes the first that matches anything. Each comes in two shapes,
 * as yt-dlp's own default does: separate video and audio, then a single file.
 *
 * 1. The best rendition that is H.264 or H.265 and small enough to keep, because that one is
 *    not encoded at all. A long video therefore gets a smaller rendition, still as a copy,
 *    down to the smallest worth watching.
 * 2. Nothing can be kept, so an encode is certain: a rendition no bigger than the encode will
 *    be, on the smaller side (landscape or unknown by its height, portrait by its width).
 * 3. Whatever there is.
 */
export const videoFormat = ({ video, total, shortSide }: DownloadLimits): string => {
  const landscape = `[aspect_ratio>=?1][height<=?${shortSide}]`;
  const portrait = `[width<=${shortSide}]`;
  return [
    `bv*${KEPT_CODEC}${SIZED}${WATCHABLE}${fits(video)}+ba`,
    `b${KEPT_CODEC}${SIZED}${WATCHABLE}${fits(total)}`,
    `(bv*${landscape}/bv*${portrait})+ba`,
    `b${landscape}`,
    `b${portrait}`,
    'bv*+ba',
    'b',
  ].join('/');
};

/** Extractor and id only: titles carry emoji and characters Windows refuses in file names. */
const OUTPUT_TEMPLATE = '%(extractor)s-%(id)s.%(ext)s';

/**
 * Printed as JSON because yt-dlp escapes JSON to ASCII, which survives whatever
 * code page a piped stdout has on Windows. A bare path would not.
 */
const PRINT_FINAL_PATH = 'after_move:%(filepath)j';

/** A probe that has not answered by now never will; Discord's own patience ends long before. */
const PROBE_TIMEOUT = 2 * MINUTE;
/** Generous for anything a person would share, and short enough that a stalled download ends. */
const DOWNLOAD_TIMEOUT = 30 * MINUTE;
const UPDATE_TIMEOUT = 5 * MINUTE;

/**
 * Shared by every invocation that touches a video.
 *
 * `--ignore-config`: the arguments built here are the whole story, whatever is in the user's yt-dlp.conf.
 * `--no-cache-dir`: nothing is written outside the directory the caller owns.
 * `!is_live`: a live stream never ends, so its download would never return.
 */
const BASE_ARGS: readonly string[] = [
  '--ignore-config',
  '--no-cache-dir',
  '--no-progress',
  '--match-filters',
  '!is_live',
];

/**
 * The url as the trailing positional argument. It comes from Discord users, so it is
 * refused unless it is http(s) and on the internet, and it only ever follows `--`: yt-dlp can
 * then never read it as an option such as `--exec`.
 */
const urlArgs = (url: string): string[] => {
  const href = parseHttpUrl(url);
  if (href === undefined || isLocalLink(href)) {
    throw new Error(`Not an http(s) URL on the internet: ${url}`);
  }
  return ['--', href];
};

/**
 * What "best" means among the formats a selector lets through, most important first:
 * the original language, resolution, frame rate, SDR before HDR (the result is 8-bit, and
 * HDR shown without tone mapping looks washed out), the configured codec where a site has
 * both, AAC before Opus because it plays everywhere and costs nothing where both exist, and
 * stereo before surround, which is kept as it comes and costs bits nobody hears in Discord.
 * yt-dlp's `res` is the smaller dimension, so a cap on it also caps portrait video by its width.
 */
const sortOrder = (options: MediaOptions, maxResolution?: number): string =>
  [
    'lang',
    maxResolution === undefined ? 'res' : `res:${maxResolution}`,
    'fps',
    'hdr:sdr',
    `vcodec:${options.codec}`,
    'acodec:aac',
    'channels:2',
  ].join(',');

/** Pure. Which of a site's formats to download. */
export const selectionArgs = (options: MediaOptions, wanted: Wanted): string[] =>
  wanted.kind === 'video'
    ? ['-f', videoFormat(wanted.limits), '-S', sortOrder(options)]
    : ['-S', sortOrder(options, wanted.shortSide)];

/**
 * One video from whatever is at the link, with the browser's logins when configured. No list
 * of extractors is given, so yt-dlp uses them all: a site it knows by name, and failing that
 * its catch-all, which takes a video file at the address itself or a player in the page there.
 */
const siteArgs = (options: MediaOptions): string[] => [
  '--extractor-args',
  'generic:impersonate',
  '--no-playlist',
  '--playlist-items',
  '1',
  ...(options.cookiesFromBrowser ? ['--cookies-from-browser', options.cookiesFromBrowser] : []),
];

/** Pure. Arguments that print one video's metadata as JSON and download nothing. */
export const probeArgs = (url: string, options: MediaOptions): string[] => [
  ...BASE_ARGS,
  ...siteArgs(options),
  '-j',
  ...urlArgs(url),
];

/** Pure. Arguments that download one video into `dir` and print where it ended up. */
export const downloadArgs = (
  url: string,
  dir: string,
  options: MediaOptions,
  wanted: Wanted,
): string[] => [
  ...BASE_ARGS,
  ...selectionArgs(options, wanted),
  ...siteArgs(options),
  '--merge-output-format',
  'mp4',
  '--restrict-filenames',
  '-P',
  dir,
  '-o',
  OUTPUT_TEMPLATE,
  // `--print` alone would only simulate.
  '--no-simulate',
  '--print',
  PRINT_FINAL_PATH,
  ...urlArgs(url),
];

/** Pure. Narrows yt-dlp's `-j` JSON to VideoInfo; throws a clear Error when extractor or id is missing. */
export const parseVideoInfo = (url: string, json: unknown): VideoInfo => {
  const info = isRecord(json) ? json : {};
  const extractor = text(info.extractor);
  const id = text(info.id);
  if (!extractor || !id) throw new Error(`yt-dlp did not identify a video at ${url}`);

  const durationSeconds = positive(info.duration);
  return {
    url,
    extractor,
    id,
    title: text(info.title) ?? id,
    ...(durationSeconds === undefined ? {} : { durationSeconds }),
  };
};

/** What a video is filed under when the catch-all found it, whichever part of it did. */
const CATCH_ALL = 'generic';

/**
 * The names yt-dlp gives what its catch-all found, as opposed to a site it knows: `generic`
 * for a file at the address or a player in the page, `html5` for a `<video>` tag in it, and
 * `generic:` followed by more for the variations.
 */
const isCatchAll = (extractor: string): boolean =>
  extractor === CATCH_ALL || extractor === 'html5' || extractor.startsWith(`${CATCH_ALL}:`);

/**
 * Pure. `info` under a name that is its own. A site yt-dlp knows numbers its videos, so its
 * extractor and id name one video and no other. The catch-all has only the end of the address
 * to go by: `clip` for `/clip.mp4` on every site there is, `watch` for every `/watch?v=`.
 * Videos are stored and found again by that name, so one site's video would be handed out for
 * another site's link. What the catch-all found is therefore named after its whole address:
 * the site, for whoever reads the bucket, and a digest of the rest.
 */
export const byAddress = async (info: VideoInfo): Promise<VideoInfo> => {
  if (!isCatchAll(info.extractor)) return info;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(info.url));
  const short = Array.from(
    new Uint8Array(digest).subarray(0, 8),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');
  return { ...info, extractor: CATCH_ALL, id: `${new URL(info.url).hostname}-${short}` };
};

/** Pure. The video yt-dlp described on stdout; nothing at all means the filter skipped it. */
export const parseProbeOutput = (url: string, stdout: string): VideoInfo => {
  if (stdout === '') throw new Error(`Nothing to download at ${url} (live streams are skipped)`);
  // A playlist would print one object per line; `--playlist-items 1` leaves the first.
  const [line = ''] = stdout.split('\n');
  return parseVideoInfo(url, JSON.parse(line));
};

/** Pure. The path yt-dlp printed after moving the finished file into place. */
export const parseDownloadOutput = (url: string, stdout: string): string => {
  if (stdout === '') {
    throw new Error(`Nothing was downloaded from ${url} (live streams are skipped)`);
  }
  const [line = ''] = stdout.split('\n');
  const path: unknown = JSON.parse(line);
  if (typeof path !== 'string' || path === '') {
    throw new Error(`yt-dlp did not say where it saved ${url}`);
  }
  return path;
};

/**
 * What yt-dlp calls a failure of the connection, whichever of its two HTTP clients made it: no
 * connection, no answer in time or a name that did not resolve (TransportError), an answer
 * that stopped halfway (IncompleteRead), a TLS handshake that broke (SSLError). A certificate
 * that does not verify has a name of its own and is not among them.
 */
const CONNECTION_FAILED = /\b(?:TransportError|IncompleteRead|SSLError)\b/;

/** A server that answered with an error of its own. */
const SERVER_FAILED = /\bHTTP Error 5\d\d\b/;

/**
 * Pure. Whether yt-dlp failed for the network or the server, and not for the video. Such a
 * failure is worth another try. What a site did answer is not: a video that is gone (404),
 * refused (403) or rate-limited (429) is the same the next time. yt-dlp tries again by itself
 * for a video's bytes, but for most sites not for the requests that find the video.
 */
export const isNetworkFailure = (error: unknown): boolean =>
  error instanceof Error &&
  (CONNECTION_FAILED.test(error.message) || SERVER_FAILED.test(error.message));

/** Metadata only (`yt-dlp -j`). Downloads nothing. */
export const probe = async (url: string, options: MediaOptions): Promise<VideoInfo> =>
  await byAddress(parseProbeOutput(
    url,
    await run(YT_DLP, probeArgs(url, options), { timeoutMs: PROBE_TIMEOUT }),
  ));

/** Downloads `url` into `dir` and resolves to the downloaded file's path. */
export const download = async (
  url: string,
  dir: string,
  options: MediaOptions,
  wanted: Wanted,
): Promise<string> =>
  parseDownloadOutput(
    url,
    await run(YT_DLP, downloadArgs(url, dir, options, wanted), { timeoutMs: DOWNLOAD_TIMEOUT }),
  );

/** Updates yt-dlp in place (`yt-dlp -U`) and resolves to its one-line summary. */
export const selfUpdate = async (): Promise<string> => {
  const stdout = await run(YT_DLP, ['--ignore-config', '-U'], { timeoutMs: UPDATE_TIMEOUT });
  return stdout.split('\n').at(-1)?.trim() ?? '';
};
