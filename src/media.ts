/** The download and encode pipeline: yt-dlp, then exactly one ffmpeg pass. */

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
import { download, probe } from './ytdlp.ts';

/** Downloads go one level down, so the finished file can keep the download's name. */
const SOURCE_DIR = 'source';

type Source = Readonly<{ path: string; probe: MediaProbe }>;

const megabytes = (bytes: number): string => `${(bytes / 1_000_000).toFixed(1)} MB`;

const seconds = (value: number): string => `${value.toFixed(1)} s`;

/** Pure. A probed file as a few words of log. */
export const describeProbe = (probe: MediaProbe): string => {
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
  const fetch = async (url: string, dir: string): Promise<Source> => {
    const path = await download(url, join(dir, SOURCE_DIR), options);
    const source = { path, probe: await probeFile(path) };
    log.info(`downloaded ${basename(path)}: ${describeProbe(source.probe)}`);
    return source;
  };

  /** Runs one ffmpeg pass and reports what came out of it. */
  const produce = async (output: string, args: readonly string[]): Promise<MediaFile> => {
    const started = performance.now();
    await ffmpeg(args);
    const elapsed = (performance.now() - started) / 1000;
    log.info(
      `produced ${basename(output)} in ${seconds(elapsed)}: ${
        describeProbe(await probeFile(output))
      }`,
    );
    return { path: output, bytes: (await Deno.stat(output)).size };
  };

  return {
    probe: (url) => probe(url, options),

    video: async (url, dir) => {
      const source = await fetch(url, dir);
      const plan = planEncode(source.probe, options);
      log.info(`plan for ${basename(source.path)}: ${describePlan(plan)}`);
      // Even a plan that copies both streams goes through ffmpeg: the remux is cheap
      // and it is what guarantees faststart, the hvc1 tag and a container with nothing extra in it.
      const output = outputPath(dir, source.path, 'mp4');
      return await produce(output, encodeArgs(source.path, output, plan));
    },

    gif: async (url, dir) => {
      const source = await fetch(url, dir);
      const output = outputPath(dir, source.path, 'avif');
      return await produce(output, gifArgs(source.path, output));
    },
  };
};
