/** Publishing videos to the store: probe once, download once, upload once. */

import { HOUR, megabytes, SECOND } from './format.ts';
import { createMemo } from './memo.ts';
import { withTempDir } from './process.ts';
import type { Codec, Logger, Media, Share, Store, VideoInfo } from './types.ts';

export type ShareDeps = Readonly<{
  media: Media;
  /** The codec `media` encodes to. Part of every object's key. */
  codec: Codec;
  store: Store;
  log: Logger;
}>;

/** Keeps a key to characters that need no escaping in a URL path or an S3 key. */
const safe = (text: string): string => text.replace(/[^A-Za-z0-9_-]/g, '_');

/**
 * Pure. The key a video is stored under: `<extractor>-<id>-<codec>.mp4`, e.g.
 * `youtube-dQw4w9WgXcQ-h265.mp4`.
 *
 * The key has to be known before anything is downloaded, so it is made of what was asked
 * for and nothing that is only found out later. `codec` is the configured one, the codec a
 * video is encoded to if it needs encoding: the file itself may be the site's own H.264.
 * It is in the name so a change of `VIDEO_CODEC` makes new objects instead of serving the
 * ones made before it.
 */
export const objectKey = (info: VideoInfo, codec: Codec): string =>
  `${safe(info.extractor.toLowerCase())}-${safe(info.id)}-${codec}.mp4`;

/**
 * What goes wrong with the store is the owner's to read in the log. The original names the
 * account and the bucket, so everyone else is told only this.
 */
const stored = <T>(work: Promise<T>): Promise<T> =>
  work.catch((cause) => {
    throw new Error('Storage is unavailable', { cause });
  });

export const createShare = (deps: ShareDeps): Share => {
  const { media, codec, store, log } = deps;

  // A failure is remembered briefly, so a refreshed page or a repeated command cannot restart
  // a failing download every few seconds.
  const probes = createMemo<VideoInfo>({ ttlMs: HOUR, errorTtlMs: 30 * SECOND });
  const publishes = createMemo<string>({ ttlMs: HOUR, errorTtlMs: 60 * SECOND });

  const upload = async (info: VideoInfo, key: string): Promise<string> => {
    if (await stored(store.has(key))) return store.url(key);

    const bytes = await withTempDir(async (dir) => {
      const file = await media.video(info.url, dir);
      await stored(store.put(key, file));
      return file.bytes;
    });
    log.info(`published ${key} (${megabytes(bytes)}) from ${info.url}`);
    return store.url(key);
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
    videoUrl: (info) => store.url(objectKey(info, codec)),
    // The memo's promise is returned as is: it always has a handler attached, so a failure
    // after every waiter has gone cannot become an unhandled rejection. Wrapping it in another
    // async function would create a new promise without one.
    publish: (info) => {
      const key = objectKey(info, codec);
      return publishes(key, () => publishOnce(info, key));
    },
  };
};
