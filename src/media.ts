/** The download and encode pipeline: yt-dlp, then exactly one ffmpeg pass, which copies whatever it can. */

import { basename, extname, join } from '@std/path';
import type { Logger, Media, MediaFile, MediaOptions } from './types.ts';
import {
  describePlan,
  encodeArgs,
  ffmpeg,
  gifArgs,
  type MediaProbe,
  planEncode,
  probeFile,
} from './ffmpeg.ts';
import { megabytes, SECOND, seconds } from './format.ts';
import { createLimiter } from './limit.ts';
import { download, probe, type Purpose } from './ytdlp.ts';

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

export const createMedia = (options: MediaOptions, log: Logger): Media => {
  const limit = createLimiter(CONCURRENT_JOBS);

  const fetchSource = async (url: string, dir: string, purpose: Purpose): Promise<Source> => {
    const started = performance.now();
    const path = await download(url, join(dir, SOURCE_DIR), options, purpose);
    const elapsed = (performance.now() - started) / SECOND;
    const source = { path, probe: await probeFile(path) };
    log.info(
      `downloaded ${basename(path)} in ${seconds(elapsed)}: ${describeProbe(source.probe)}`,
    );
    return source;
  };

  /** Runs one ffmpeg pass and reports what came out of it. */
  const produce = async (output: string, args: readonly string[]): Promise<MediaFile> => {
    const started = performance.now();
    await ffmpeg(args);
    const elapsed = (performance.now() - started) / SECOND;
    // The one look at the result: its frames and dimensions go in the log, its size to the caller.
    const produced = await probeFile(output);
    log.info(`produced ${basename(output)} in ${seconds(elapsed)}: ${describeProbe(produced)}`);
    return { path: output, bytes: produced.bytes };
  };

  return {
    probe: (url) => probe(url, options),

    video: (url, dir) =>
      limit(async () => {
        const source = await fetchSource(url, dir, 'video');
        const plan = planEncode(source.probe, options.codec);
        log.info(`plan for ${basename(source.path)}: ${describePlan(plan)}`);
        // Even a plan that copies both streams goes through ffmpeg: the remux is cheap
        // and it is what guarantees faststart, the hvc1 tag and a container with nothing extra in it.
        const output = outputPath(dir, source.path, 'mp4');
        return await produce(output, encodeArgs(source.path, output, plan));
      }),

    gif: (url, dir) =>
      limit(async () => {
        const source = await fetchSource(url, dir, 'gif');
        const output = outputPath(dir, source.path, 'avif');
        return await produce(output, gifArgs(source.path, output));
      }),
  };
};
