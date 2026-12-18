/** Publishing to the store: download once, upload once, post the link. */

import { HARD_LIMIT_BYTES } from './budget.ts';
import { HOUR, megabytes, SECOND } from './format.ts';
import { createMemo } from './memo.ts';
import { previewPage } from './pages.ts';
import { withTempDir } from './process.ts';
import type { Logger, Media, Share, Store, VideoInfo } from './types.ts';

export type ShareDeps = Readonly<{
  media: Media;
  store: Store;
  log: Logger;
}>;

/** The objects one video is stored as. */
export type VideoKeys = Readonly<{
  /** The page that gets posted. No extension, so the link is short and says nothing false. */
  page: string;
  video: string;
  poster: string;
}>;

/** Keeps a key to characters that need no escaping in a URL path or an S3 key. */
const safe = (text: string): string => text.replace(/[^A-Za-z0-9_-]/g, '_');

type Source = Pick<VideoInfo, 'extractor' | 'id'>;

/**
 * What a video is called in the store, e.g. `youtube-dQw4w9WgXcQ`. It has to be known before
 * anything is downloaded, so it is made of what was asked for and nothing that is only found
 * out later, such as the codec the file ends up in.
 */
const nameOf = (info: Source): string => `${safe(info.extractor.toLowerCase())}-${safe(info.id)}`;

/**
 * Pure. The keys a video is stored under: `video/<extractor>-<id>` for the page, and the
 * same with `.mp4` and `.jpg`, e.g. `video/youtube-dQw4w9WgXcQ.mp4`.
 */
export const videoKeys = (info: Source): VideoKeys => {
  const page = `video/${nameOf(info)}`;
  return { page, video: `${page}.mp4`, poster: `${page}.jpg` };
};

/**
 * Pure. The key a video's animation is stored under, e.g. `gif/youtube-dQw4w9WgXcQ.avif`. The
 * extension stays, because the link is the file itself and Discord shows it as a picture.
 */
export const gifKey = (info: Source): string => `gif/${nameOf(info)}.avif`;

/**
 * What goes wrong with the store is the owner's to read in the log. The original names the
 * account and the bucket, so everyone else is told only this.
 */
const stored = <T>(work: Promise<T>): Promise<T> =>
  work.catch((cause) => {
    throw new Error('Storage is unavailable', { cause });
  });

export const createShare = (deps: ShareDeps): Share => {
  const { media, store, log } = deps;

  // A failure is remembered briefly, so a repeated command cannot restart a failing download
  // every few seconds.
  const publishes = createMemo<string>({ ttlMs: HOUR, errorTtlMs: 60 * SECOND });

  /**
   * The page is written last, so without it an upload stopped halfway. The video is asked
   * for as well, because a lifecycle rule removes the objects one at a time, and a page
   * whose video is gone plays nothing.
   */
  const isStored = async (keys: VideoKeys): Promise<boolean> =>
    await store.has(keys.page) && await store.has(keys.video);

  const uploadVideo = async (info: VideoInfo, keys: VideoKeys): Promise<string> => {
    const url = store.url(keys.page);
    if (await stored(isStored(keys))) return url;

    const bytes = await withTempDir(async (dir) => {
      const video = await media.video(info, dir);
      // The last line of defence: whatever the plan was, nothing Discord refuses is stored.
      if (video.bytes > HARD_LIMIT_BYTES) {
        throw new Error(
          `The video came out at ${megabytes(video.bytes)}, and Discord plays nothing over ` +
            `${megabytes(HARD_LIMIT_BYTES)} from a link.`,
        );
      }
      const poster = await media.poster(video, dir);
      const page = previewPage({
        title: info.title,
        videoUrl: store.url(keys.video),
        posterUrl: store.url(keys.poster),
        width: video.width,
        height: video.height,
      });

      await stored(store.put(keys.video, { path: video.path, contentType: 'video/mp4' }));
      await stored(store.put(keys.poster, { path: poster.path, contentType: 'image/jpeg' }));
      // Last, because it is the one that is looked for first: an upload that stopped
      // halfway leaves no page, and is done again from the start.
      await stored(store.put(keys.page, { text: page, contentType: 'text/html; charset=utf-8' }));
      return video.bytes;
    });
    log.info(`published ${keys.page} (${megabytes(bytes)}) from ${info.url}`);
    return url;
  };

  const uploadGif = async (info: VideoInfo, key: string): Promise<string> => {
    const url = store.url(key);
    if (await stored(store.has(key))) return url;

    const bytes = await withTempDir(async (dir) => {
      const gif = await media.gif(info, dir);
      await stored(store.put(key, { path: gif.path, contentType: 'image/avif' }));
      return gif.bytes;
    });
    log.info(`published ${key} (${megabytes(bytes)}) from ${info.url}`);
    return url;
  };

  /** One upload at a time for each key, and one line of log when it fails. */
  const once = (key: string, info: VideoInfo, upload: () => Promise<string>): Promise<string> =>
    publishes(key, async () => {
      try {
        return await upload();
      } catch (error) {
        log.error(`publishing ${key} from ${info.url} failed`, error);
        throw error;
      }
    });

  // Every request asks the site again: the key is made of what it answers, and so is the title.
  return {
    video: async (url) => {
      const info = await media.probe(url);
      const keys = videoKeys(info);
      return { title: info.title, url: await once(keys.page, info, () => uploadVideo(info, keys)) };
    },
    gif: async (url) => {
      const info = await media.probe(url);
      const key = gifKey(info);
      return { title: info.title, url: await once(key, info, () => uploadGif(info, key)) };
    },
  };
};
