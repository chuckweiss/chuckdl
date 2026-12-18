/** yt-dlp: metadata probes, downloads and self-update. */

import type { MediaOptions, VideoInfo } from './types.ts';
import { MINUTE } from './format.ts';
import { isRecord, parseHttpUrl, positive, text } from './narrow.ts';
import { run } from './process.ts';

const YT_DLP = 'yt-dlp';

/** yt-dlp's `res` is the smaller dimension, so this also caps portrait video at 720 wide. */
const MAX_RESOLUTION = 720;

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

/** Pure. Format selection shared by probe and download, so the probed width/height describe the file we will fetch. */
export const selectionArgs = (options: MediaOptions): string[] => [
  '-S',
  `res:${MAX_RESOLUTION},vcodec:${options.codec},acodec:aac`,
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
  ...selectionArgs(options),
  '-j',
  ...urlArgs(url),
];

/** Pure. Arguments that download one video into `dir` and print where it ended up. */
export const downloadArgs = (url: string, dir: string, options: MediaOptions): string[] => [
  ...BASE_ARGS,
  ...selectionArgs(options),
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
): Promise<string> =>
  parseDownloadOutput(
    url,
    await run(YT_DLP, downloadArgs(url, dir, options), { timeoutMs: DOWNLOAD_TIMEOUT }),
  );

/** Updates yt-dlp in place (`yt-dlp -U`) and resolves to its one-line summary. */
export const selfUpdate = async (): Promise<string> => {
  const stdout = await run(YT_DLP, ['--ignore-config', '-U'], { timeoutMs: UPDATE_TIMEOUT });
  return stdout.split('\n').at(-1)?.trim() ?? '';
};
