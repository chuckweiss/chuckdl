/** Publishing to the store: download once, upload once, post the link. */

import { LINK_BUDGET } from './budget.ts';
import { HOUR, megabytes, SECOND } from './format.ts';
import { createLimiter } from './limit.ts';
import { createMemo } from './memo.ts';
import { previewPage } from './pages.ts';
import { withTempDir } from './process.ts';
import { evictions } from './room.ts';
import { NORMAL_SPEED, speedLabel } from './speed.ts';
import { shortLink } from './torrent.ts';
import type { Logger, Media, MediaFile, Share, Store, Upload, VideoInfo } from './types.ts';

export type ShareDeps = Readonly<{
  media: Media;
  store: Store;
  /** What the store may hold. The oldest of what was published goes to stay within it. */
  limitBytes: number;
  log: Logger;
}>;

/** The folders everything is published under. */
const VIDEOS = 'video/';
const GIFS = 'gif/';

/** Pure. Whether the bot stored `key`, and so may remove it: a bucket can hold other things. */
export const isOwn = (key: string): boolean => key.startsWith(VIDEOS) || key.startsWith(GIFS);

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
 * Where what plays at `speed` is kept: with everything else at the speed it was made, and in
 * a folder named for the speed otherwise (`2x/`). Each speed is then a video of its own, with
 * its own link, and asking for one never hands back another.
 */
const folderOf = (speed: number): string => speed === NORMAL_SPEED ? '' : `${speedLabel(speed)}/`;

/**
 * Pure. The keys a video is stored under: `video/<extractor>-<id>` for the page, and the
 * same with `.mp4` and `.jpg`, e.g. `video/youtube-dQw4w9WgXcQ.mp4`. At another speed,
 * `video/2x/youtube-dQw4w9WgXcQ`.
 */
export const videoKeys = (info: Source, speed: number = NORMAL_SPEED): VideoKeys => {
  const page = `${VIDEOS}${folderOf(speed)}${nameOf(info)}`;
  return { page, video: `${page}.mp4`, poster: `${page}.jpg` };
};

/**
 * Pure. The key a video's animation is stored under, e.g. `gif/youtube-dQw4w9WgXcQ.avif`. The
 * extension stays, because the link is the file itself and Discord shows it as a picture.
 */
export const gifKey = (info: Source, speed: number = NORMAL_SPEED): string =>
  `${GIFS}${folderOf(speed)}${nameOf(info)}.avif`;

/** Pure. A title that says so when the video does not play at the speed it was made. */
export const titleAt = (title: string, speed: number): string =>
  speed === NORMAL_SPEED ? title : `${title} (${speedLabel(speed)})`;

/** One object to store, and what it weighs. */
type Item = Readonly<{ key: string; upload: Upload; bytes: number }>;

const fileItem = (key: string, file: MediaFile, contentType: string): Item => ({
  key,
  upload: { path: file.path, contentType },
  bytes: file.bytes,
});

const textItem = (key: string, text: string, contentType: string): Item => ({
  key,
  upload: { text, contentType },
  bytes: new TextEncoder().encode(text).byteLength,
});

/**
 * What goes wrong with the store is the owner's to read in the log. The original names the
 * account and the bucket, so everyone else is told only this.
 */
const stored = <T>(work: Promise<T>): Promise<T> =>
  work.catch((cause) => {
    throw new Error('Storage is unavailable', { cause });
  });

export const createShare = (deps: ShareDeps): Share => {
  const { media, store, limitBytes, log } = deps;

  // A failure is remembered briefly, so a repeated command cannot restart a failing download
  // every few seconds.
  const publishes = createMemo<string>({ ttlMs: HOUR, errorTtlMs: 60 * SECOND });

  /**
   * The page is written last, so without it an upload stopped halfway. The video is asked
   * for as well, because a lifecycle rule removes the objects one at a time, as does making
   * room when it is interrupted, and a page whose video is gone plays nothing.
   */
  const isStored = async (keys: VideoKeys): Promise<boolean> =>
    await store.has(keys.page) && await store.has(keys.video);

  // One at a time. Room is made for what is about to be stored, and two uploads measuring
  // the store at once would each count the same space as free.
  const inTurn = createLimiter(1);

  const makeRoom = async (bytes: number): Promise<void> => {
    const going = evictions(await store.list(), bytes, limitBytes, isOwn);
    for (const key of going) await store.remove(key);
    if (going.length > 0) {
      log.info(`made room for ${megabytes(bytes)} by removing ${going.join(', ')}`);
    }
  };

  /** Stores what one publish is made of, in order, once there is room for all of it. */
  const keep = (items: readonly Item[]): Promise<void> =>
    inTurn(async () => {
      await stored(makeRoom(items.reduce((total, item) => total + item.bytes, 0)));
      for (const { key, upload } of items) await stored(store.put(key, upload));
    });

  const uploadVideo = async (info: VideoInfo, keys: VideoKeys, speed: number): Promise<string> => {
    const url = store.url(keys.page);
    if (await stored(isStored(keys))) return url;

    const bytes = await withTempDir(async (dir) => {
      const video = await media.video(info, dir, LINK_BUDGET, speed);
      const poster = await media.poster(video, dir);
      const page = previewPage({
        title: titleAt(info.title, speed),
        videoUrl: store.url(keys.video),
        posterUrl: store.url(keys.poster),
        width: video.width,
        height: video.height,
      });

      await keep([
        fileItem(keys.video, video, 'video/mp4'),
        fileItem(keys.poster, poster, 'image/jpeg'),
        // Last, because it is the one that is looked for first: an upload that stopped
        // halfway leaves no page, and is done again from the start.
        textItem(keys.page, page, 'text/html; charset=utf-8'),
      ]);
      return video.bytes;
    });
    log.info(`published ${keys.page} (${megabytes(bytes)}) from ${shortLink(info.url)}`);
    return url;
  };

  const uploadGif = async (info: VideoInfo, key: string, speed: number): Promise<string> => {
    const url = store.url(key);
    if (await stored(store.has(key))) return url;

    const bytes = await withTempDir(async (dir) => {
      const gif = await media.gif(info, dir, speed);
      await keep([fileItem(key, gif, 'image/avif')]);
      return gif.bytes;
    });
    log.info(`published ${key} (${megabytes(bytes)}) from ${shortLink(info.url)}`);
    return url;
  };

  /** One upload at a time for each key, and one line of log when it fails. */
  const once = (key: string, info: VideoInfo, upload: () => Promise<string>): Promise<string> =>
    publishes(key, async () => {
      try {
        return await upload();
      } catch (error) {
        log.error(`publishing ${key} from ${shortLink(info.url)} failed`, error);
        throw error;
      }
    });

  // Every request asks the site again: the key is made of what it answers, and so is the title.
  return {
    video: async (url, speed, file) => {
      const info = await media.probe(url, file);
      const keys = videoKeys(info, speed);
      return {
        title: titleAt(info.title, speed),
        url: await once(keys.page, info, () => uploadVideo(info, keys, speed)),
      };
    },
    gif: async (url, speed, file) => {
      const info = await media.probe(url, file);
      const key = gifKey(info, speed);
      return {
        title: titleAt(info.title, speed),
        url: await once(key, info, () => uploadGif(info, key, speed)),
      };
    },
  };
};
