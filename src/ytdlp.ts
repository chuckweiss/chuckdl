/** yt-dlp: metadata probes, downloads and self-update. */

import type { MediaOptions, VideoInfo } from './types.ts';
import { MINUTE } from './format.ts';
import { isRecord, parseHttpUrl, positive, text } from './narrow.ts';
import { run } from './process.ts';

const YT_DLP = 'yt-dlp';

/**
 * What a download is for, which decides the rendition worth fetching. A GIF is scaled down
 * whatever it starts as, so it never needs more than a small one.
 */
export type Purpose = 'video' | 'gif';

/** The cap an encode applies anyway, so nothing bigger is fetched when an encode is certain. */
const ENCODED_RESOLUTION = 720;

/**
 * H.264 or H.265 as sites spell them (`avc1.64002A`, `h264`, `hev1.1.6.L93.B0`, `hvc1`, `H.265`).
 * The `?` lets a format through when the site does not say what it is: that is found out
 * after the download, and it is H.264 far more often than not.
 */
const KEPT_CODEC = "[vcodec~=?'(?i)^(avc|hev|hvc|hevc|[hx][.]?26[45])']";

/** Of known size. A format with neither a codec nor a size is not worth more than a known video. */
const SIZED = '[height>0]';

/** At most 720 on the smaller side: landscape (or unknown) by its height, portrait by its width. */
const SMALL_LANDSCAPE = `[aspect_ratio>=?1][height<=?${ENCODED_RESOLUTION}]`;
const SMALL_PORTRAIT = `[width<=${ENCODED_RESOLUTION}]`;

/**
 * yt-dlp tries these in order and takes the first that matches anything. Each comes in two
 * shapes, as yt-dlp's own default does: separate video and audio, then a single file.
 *
 * 1. The best rendition that is H.264 or H.265, because that one is not encoded at all.
 * 2. The site has neither, so an encode is certain: a rendition of at most 720p.
 * 3. Whatever there is.
 */
const VIDEO_FORMAT = [
  `bv*${KEPT_CODEC}${SIZED}+ba`,
  `b${KEPT_CODEC}${SIZED}`,
  `(bv*${SMALL_LANDSCAPE}/bv*${SMALL_PORTRAIT})+ba`,
  `b${SMALL_LANDSCAPE}`,
  `b${SMALL_PORTRAIT}`,
  'bv*+ba',
  'b',
].join('/');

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
 * refused unless it is http(s), and it only ever follows `--`: yt-dlp can then never
 * read it as an option such as `--exec`.
 */
const urlArgs = (url: string): string[] => {
  const href = parseHttpUrl(url);
  if (href === undefined) throw new Error(`Not an http(s) URL: ${url}`);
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

/** Pure. Format selection shared by probe and download, so the probed width/height describe the file we will fetch. */
export const selectionArgs = (options: MediaOptions, purpose: Purpose): string[] => [
  ...(purpose === 'video'
    ? ['-f', VIDEO_FORMAT, '-S', sortOrder(options)]
    : ['-S', sortOrder(options, ENCODED_RESOLUTION)]),
  '--use-extractors',
  'default,-generic',
  '--no-playlist',
  '--playlist-items',
  '1',
  ...(options.cookiesFromBrowser ? ['--cookies-from-browser', options.cookiesFromBrowser] : []),
];

/** Pure. Arguments that print one video's metadata as JSON and download nothing. */
export const probeArgs = (url: string, options: MediaOptions): string[] => [
  ...BASE_ARGS,
  ...selectionArgs(options, 'video'),
  '-j',
  ...urlArgs(url),
];

/** Pure. Arguments that download one video into `dir` and print where it ended up. */
export const downloadArgs = (
  url: string,
  dir: string,
  options: MediaOptions,
  purpose: Purpose,
): string[] => [
  ...BASE_ARGS,
  ...selectionArgs(options, purpose),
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

  // The thumbnail ends up in a page other people load, so it has to be a web address too.
  const thumbnail = parseHttpUrl(text(info.thumbnail) ?? '');
  const width = positive(info.width);
  const height = positive(info.height);
  return {
    url,
    extractor,
    id,
    title: text(info.title) ?? id,
    ...(thumbnail === undefined ? {} : { thumbnail }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
  };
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

/** Metadata only (`yt-dlp -j`). Downloads nothing. */
export const probe = async (url: string, options: MediaOptions): Promise<VideoInfo> =>
  parseProbeOutput(
    url,
    await run(YT_DLP, probeArgs(url, options), { timeoutMs: PROBE_TIMEOUT }),
  );

/** Downloads `url` into `dir` and resolves to the downloaded file's path. */
export const download = async (
  url: string,
  dir: string,
  options: MediaOptions,
  purpose: Purpose,
): Promise<string> =>
  parseDownloadOutput(
    url,
    await run(YT_DLP, downloadArgs(url, dir, options, purpose), { timeoutMs: DOWNLOAD_TIMEOUT }),
  );

/** Updates yt-dlp in place (`yt-dlp -U`) and resolves to its one-line summary. */
export const selfUpdate = async (): Promise<string> => {
  const stdout = await run(YT_DLP, ['--ignore-config', '-U'], { timeoutMs: UPDATE_TIMEOUT });
  return stdout.split('\n').at(-1)?.trim() ?? '';
};
