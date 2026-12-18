/** Publishing videos to the store: download once, upload once, post the page. */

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

/**
 * Pure. The keys a video is stored under: `video/<extractor>-<id>` for the page, and the
 * same with `.mp4` and `.jpg`, e.g. `video/youtube-dQw4w9WgXcQ.mp4`.
 *
 * They have to be known before anything is downloaded, so they are made of what was asked
 * for and nothing that is only found out later, such as the codec the file ends up in.
 */
export const videoKeys = (info: Pick<VideoInfo, 'extractor' | 'id'>): VideoKeys => {
  const page = `video/${safe(info.extractor.toLowerCase())}-${safe(info.id)}`;
  return { page, video: `${page}.mp4`, poster: `${page}.jpg` };
};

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

  const upload = async (info: VideoInfo, keys: VideoKeys): Promise<string> => {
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

  const publishOnce = async (info: VideoInfo, keys: VideoKeys): Promise<string> => {
    try {
      return await upload(info, keys);
    } catch (error) {
      log.error(`publishing ${keys.page} from ${info.url} failed`, error);
      throw error;
    }
  };

  return {
    publish: async (url) => {
      // Every request asks the site again: the key is made of what it answers, and so is the title.
      const info = await media.probe(url);
      const keys = videoKeys(info);
      return { title: info.title, url: await publishes(keys.page, () => publishOnce(info, keys)) };
    },
  };
};
