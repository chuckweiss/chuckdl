/**
 * The download and encode pipeline: yt-dlp or, for a torrent, aria2c, then exactly one ffmpeg
 * pass, which copies whatever it can.
 */

import type { RetryOptions } from '@std/async';
import { basename, extname, join } from '@std/path';
import type { Logger, Media, MediaOptions, Torrents, VideoInfo } from './types.ts';
import {
  AVIF_SHORT_SIDE,
  avifArgs,
  avifSource,
  checkAvifLength,
  describeAvifPlan,
  planAvif,
} from './avif.ts';
import { checkFits, downloadLimits } from './budget.ts';
import {
  describePlan,
  encodeArgs,
  ffmpeg,
  type MediaProbe,
  planEncode,
  posterArgs,
  probeFile,
} from './ffmpeg.ts';
import { megabytes, SECOND, seconds, truncate, userMessage } from './format.ts';
import { createLimiter } from './limit.ts';
import { retrying } from './retry.ts';
import { NORMAL_SPEED } from './speed.ts';
import { isTorrentLink, shortLink } from './torrent.ts';
import { download, probe, type Wanted } from './ytdlp.ts';

/** Downloads go one level down, so the finished file can keep the download's name. */
const SOURCE_DIR = 'source';

/**
 * Downloads and encodes running at once; the rest wait their turn. A consumer NVIDIA driver
 * refuses NVENC sessions past a handful, and a burst of pasted links should not take the PC over.
 */
const CONCURRENT_JOBS = 2;

type Source = Readonly<{ path: string; probe: MediaProbe }>;

/** A probed file as a few words of log. */
const describeProbe = (probe: MediaProbe): string => {
  const { video, audio } = probe;
  return [
    megabytes(probe.bytes),
    seconds(probe.durationSeconds),
    video ? `${video.codec} ${video.width}x${video.height}` : 'no video',
    ...(video?.frames ? [`${video.frames} frames`] : []),
    audio ? audio.codec : 'no audio',
  ].join(', ');
};

/** `dir/<name of source>.<extension>`: where the finished file for `source` goes. */
const outputPath = (dir: string, source: string, extension: string): string =>
  join(dir, `${basename(source, extname(source))}.${extension}`);

/**
 * yt-dlp is run again when it fails, twice at most, whatever it failed for. Most failures
 * pass by themselves: a connection that hung, a name that did not resolve for a moment.
 * Telling those from a video that is gone would mean reading yt-dlp's wording, which has
 * more forms than can be listed, and a download lost to a form nobody listed costs more than
 * a final answer that comes some seconds late.
 */
const TRY_AGAIN: RetryOptions = {
  maxAttempts: 3,
  minTimeout: 2 * SECOND,
  multiplier: 2,
  jitter: 0,
};

/**
 * No new try once the asking has gone on this long. A failure that took minutes was yt-dlp
 * trying a video's bytes over and over by itself, or running into the bot's own deadline:
 * three rounds of that would outlast the 15 minutes Discord gives a command.
 */
const TRY_AGAIN_WITHIN = 90 * SECOND;

/** As much of a failure as a line of log takes. yt-dlp ends with the line that explains it. */
const REASON_LIMIT = 200;

/**
 * Runs `ask`, which has yt-dlp ask the site at `url` for something, and runs it again when
 * it fails and there is time left. Each failure is logged, since only the last one, if it
 * comes to that, reaches whoever ran the command.
 */
export const asking = <T>(
  url: string,
  ask: () => Promise<T>,
  log: Logger,
  options: RetryOptions = TRY_AGAIN,
  withinMs: number = TRY_AGAIN_WITHIN,
): Promise<T> => {
  const started = performance.now();
  let tries = 0;
  return retrying(async () => {
    tries += 1;
    try {
      return await ask();
    } catch (error) {
      const reason = userMessage(error).split('\n').at(-1) ?? '';
      log.warn(`try ${tries} at ${shortLink(url)} failed: ${truncate(reason, REASON_LIMIT)}`);
      throw error;
    }
  }, { ...options, isRetriable: () => performance.now() - started < withinMs });
};

export const createMedia = (options: MediaOptions, torrents: Torrents, log: Logger): Media => {
  const limit = createLimiter(CONCURRENT_JOBS);

  const fetchSource = async (info: VideoInfo, dir: string, wanted: Wanted): Promise<Source> => {
    const started = performance.now();
    const into = join(dir, SOURCE_DIR);
    // A torrent has one rendition of a video, so what is wanted of it changes nothing.
    const path = isTorrentLink(info.url)
      ? await torrents.download(info, into)
      : await asking(info.url, () => download(info.url, into, options, wanted), log);
    const elapsed = (performance.now() - started) / SECOND;
    const source = { path, probe: await probeFile(path) };
    log.info(
      `downloaded ${basename(path)} in ${seconds(elapsed)}: ${describeProbe(source.probe)}`,
    );
    return source;
  };

  /** Runs one ffmpeg pass and reports what came out of it. */
  const produce = async (output: string, args: readonly string[]): Promise<MediaProbe> => {
    const started = performance.now();
    await ffmpeg(args);
    const elapsed = (performance.now() - started) / SECOND;
    // The one look at the result: it goes in the log, and its size and dimensions to the caller.
    const produced = await probeFile(output);
    log.info(`produced ${basename(output)} in ${seconds(elapsed)}: ${describeProbe(produced)}`);
    return produced;
  };

  return {
    probe: (url, file) =>
      isTorrentLink(url) ? torrents.probe(url, file) : asking(url, () => probe(url, options), log),

    video: (info, dir, budget, speed) =>
      limit(async () => {
        // Worked out before the download: a video too long to post fails here, having cost nothing.
        const limits = downloadLimits(info.durationSeconds, budget, speed);
        // At another speed nothing is kept as it comes, so the size of the download is no concern.
        const wanted: Wanted = speed === NORMAL_SPEED
          ? { kind: 'video', limits }
          : { kind: 'source', shortSide: limits.shortSide };
        const source = await fetchSource(info, dir, wanted);
        const plan = planEncode(source.probe, options.codec, budget, speed);
        log.info(
          `plan for ${basename(source.path)} within ${megabytes(budget.aimBytes)}: ` +
            describePlan(plan),
        );
        // Even a plan that copies both streams goes through ffmpeg: the remux is cheap
        // and it is what guarantees faststart, the hvc1 tag and a container with nothing extra in it.
        const output = outputPath(dir, source.path, 'mp4');
        const { bytes, durationSeconds, video } = await produce(
          output,
          encodeArgs(source.path, output, plan),
        );
        if (!video) throw new Error('The finished file has no video stream');
        checkFits(bytes, budget);
        return { path: output, bytes, durationSeconds, width: video.width, height: video.height };
      }),

    poster: async (video, dir) => {
      const output = outputPath(dir, video.path, 'jpg');
      const { bytes } = await produce(
        output,
        posterArgs(video.path, output, video.durationSeconds),
      );
      return { path: output, bytes };
    },

    gif: (info, dir, speed) =>
      limit(async () => {
        // Before the download, like a video's limits: a clip too long to animate costs nothing.
        checkAvifLength(info.durationSeconds, speed);
        const source = await fetchSource(info, dir, {
          kind: 'source',
          shortSide: AVIF_SHORT_SIDE,
        });
        const plan = planAvif(avifSource(source.probe, speed));
        log.info(`plan for ${basename(source.path)}: ${describeAvifPlan(plan)}`);
        const output = outputPath(dir, source.path, 'avif');
        const { bytes } = await produce(output, avifArgs(source.path, output, plan));
        return { path: output, bytes };
      }),
  };
};
