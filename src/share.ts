/** Publishing videos to storage: probe once, download once, upload once. */

import { createMemo } from './memo.ts';
import { withTempDir } from './process.ts';
import type { Logger, Media, Share, Storage, VideoInfo } from './types.ts';

export type ShareDeps = Readonly<{
  media: Media;
  storage: Storage;
  log: Logger;
}>;

const SECOND = 1000;
const HOUR = 3600 * SECOND;

/** Keeps a key to characters that need no escaping in a URL path or an S3 key. */
const safe = (text: string): string => text.replace(/[^A-Za-z0-9_-]/g, '_');

/** Pure. The storage key of a video: `<extractor>-<id>.mp4`, e.g. `youtube-dQw4w9WgXcQ.mp4`. */
export const objectKey = (info: VideoInfo): string =>
  `${safe(info.extractor.toLowerCase())}-${safe(info.id)}.mp4`;

const megabytes = (bytes: number): string => `${(bytes / 1_000_000).toFixed(1)} MB`;

export const createShare = (deps: ShareDeps): Share => {
  const { media, storage, log } = deps;

  // A failure is remembered briefly so an auto-refreshing page cannot restart it every few seconds.
  const probes = createMemo<VideoInfo>({ ttlMs: HOUR, errorTtlMs: 30 * SECOND });
  const publishes = createMemo<string>({ ttlMs: HOUR, errorTtlMs: 60 * SECOND });

  const upload = async (info: VideoInfo, key: string): Promise<string> => {
    if (await storage.has(key)) return storage.url(key);

    const bytes = await withTempDir(async (dir) => {
      const file = await media.video(info.url, dir);
      await storage.put(key, file);
      return file.bytes;
    });
    log.info(`published ${key} (${megabytes(bytes)}) from ${info.url}`);
    return storage.url(key);
  };

  const publishOnce = async (info: VideoInfo, key: string): Promise<string> => {
    try {
      return await upload(info, key);
    } catch (error) {
      // Logged here, once per attempt, because the request that started it may have stopped waiting.
      log.error(`publishing ${key} from ${info.url} failed`, error);
      throw error;
    }
  };

  return {
    probe: (url) => probes(url, () => media.probe(url)),
    videoUrl: (info) => storage.url(objectKey(info)),
    // The memo's promise is returned as is: it always has a handler attached, so a failure
    // after every waiter has gone cannot become an unhandled rejection. Wrapping it in another
    // async function would create a new promise without one.
    publish: (info) => {
      const key = objectKey(info);
      return publishes(key, () => publishOnce(info, key));
    },
  };
};
