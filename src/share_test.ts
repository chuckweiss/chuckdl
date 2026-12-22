import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from '@std/assert';
import { delay } from '@std/async';
import { join } from '@std/path';
import { LINK_BUDGET } from './budget.ts';
import { createShare, gifKey, isOwn, titleAt, videoKeys } from './share.ts';
import type {
  Budget,
  Logger,
  Media,
  Store,
  StoredObject,
  Upload,
  VideoFile,
  VideoInfo,
} from './types.ts';

const info: VideoInfo = {
  url: 'https://www.youtube.com/watch?v=abc',
  extractor: 'youtube',
  id: 'abc',
  title: 'A video',
  durationSeconds: 60,
};

const recordingLog = () => {
  const lines: Array<readonly ['info' | 'warn' | 'error', string]> = [];
  const log: Logger = {
    info: (message) => void lines.push(['info', message]),
    warn: (message) => void lines.push(['warn', message]),
    error: (message) => void lines.push(['error', message]),
  };
  return { log, lines, of: (level: string) => lines.filter(([l]) => l === level) };
};

const PAGE = 'video/youtube-abc';
const VIDEO = `${PAGE}.mp4`;
const POSTER = `${PAGE}.jpg`;
const PAGE_URL = `https://v.example.com/${PAGE}`;
const PUBLISHED = { title: 'A video', url: PAGE_URL };
const GIF = 'gif/youtube-abc.avif';
const GIF_PUBLISHED = { title: 'A video', url: `https://v.example.com/${GIF}` };

/**
 * A store that remembers what it holds. A bare key is an object of no weight; `weigh` says
 * what an upload adds, which a real store knows from the file.
 */
const fakeStore = (
  existing: ReadonlyArray<string | StoredObject> = [],
  weigh: (upload: Upload) => number = () => 0,
) => {
  const held = new Map<string, StoredObject>(
    existing
      .map((item) => typeof item === 'string' ? { key: item, bytes: 0, storedAt: 0 } : item)
      .map((object) => [object.key, object]),
  );
  const calls: string[] = [];
  const uploads = new Map<string, Upload>();
  const store: Store = {
    has: (key) => {
      calls.push(`has ${key}`);
      return Promise.resolve(held.has(key));
    },
    put: (key, upload) => {
      calls.push(`put ${key} as ${upload.contentType}`);
      held.set(key, { key, bytes: weigh(upload), storedAt: Date.now() });
      uploads.set(key, upload);
      return Promise.resolve();
    },
    list: () => {
      calls.push('list');
      return Promise.resolve([...held.values()]);
    },
    remove: (key) => {
      calls.push(`remove ${key}`);
      held.delete(key);
      return Promise.resolve();
    },
    url: (key) => `https://v.example.com/${key}`,
  };
  return { store, calls, uploads, keys: () => [...held.keys()] };
};

/** Far more than any test stores, unless the test is about running out. */
const ROOMY = 9_000_000_000;

const shareOf = (
  media: Media,
  store: Store,
  log: Logger = recordingLog().log,
  limitBytes = ROOMY,
) => createShare({ media, store, limitBytes, log });

type VideoTask = (info: VideoInfo, dir: string) => Promise<VideoFile>;

const videoOf = (bytes: number): VideoTask => (_info, dir) =>
  Promise.resolve({
    path: `${dir}/v.mp4`,
    bytes,
    width: 1920,
    height: 800,
    durationSeconds: 60,
  });

/** A video that is really on disk, for when it is read back to be posted as a file. */
const writtenVideo = (bytes: number): VideoTask => async (_info, dir) => {
  const path = join(dir, 'youtube-abc.mp4');
  await Deno.writeFile(path, new Uint8Array(bytes));
  return { path, bytes, width: 1920, height: 800, durationSeconds: 60 };
};

const fakeMedia = (video: VideoTask = videoOf(42)) => {
  const calls: string[] = [];
  const media: Media = {
    probe: (url) => {
      calls.push(`probe ${url}`);
      return Promise.resolve({ ...info, url });
    },
    video: (asked, dir) => {
      calls.push(`video ${asked.url}`);
      return video(asked, dir);
    },
    poster: (file, dir) => {
      calls.push(`poster ${file.path.slice(dir.length)}`);
      return Promise.resolve({ path: `${dir}/v.jpg`, bytes: 7 });
    },
    gif: (asked, dir) => {
      calls.push(`gif ${asked.url}`);
      return Promise.resolve({ path: `${dir}/v.avif`, bytes: 9 });
    },
  };
  return { media, calls };
};

Deno.test('videoKeys: a page, a video and a poster under video/, made URL- and S3-safe', () => {
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ['youtube', 'dQw4w9WgXcQ', 'video/youtube-dQw4w9WgXcQ'],
    ['Youtube', 'a-b_c', 'video/youtube-a-b_c'],
    ['twitter:broadcast', '1/2?x', 'video/twitter_broadcast-1_2_x'],
    ['TikTok', '7.3 é', 'video/tiktok-7_3__'],
    ['generic', '../../etc', 'video/generic-______etc'],
  ];
  for (const [extractor, id, page] of cases) {
    assertEquals(videoKeys({ extractor, id }), {
      page,
      video: `${page}.mp4`,
      poster: `${page}.jpg`,
    });
  }
});

Deno.test('gifKey: the animation under gif/, keeping its extension', () => {
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ['Youtube', 'dQw4w9WgXcQ', 'gif/youtube-dQw4w9WgXcQ.avif'],
    ['twitter:broadcast', '1/2?x', 'gif/twitter_broadcast-1_2_x.avif'],
  ];
  for (const [extractor, id, key] of cases) assertEquals(gifKey({ extractor, id }), key);
});

Deno.test('share: gif stores the animation as image/avif and links to the file itself', async () => {
  let seenDir = '';
  const { media, calls: mediaCalls } = fakeMedia();
  const watched: Media = {
    ...media,
    gif: (asked, dir, speed) => {
      seenDir = dir;
      return media.gif(asked, dir, speed);
    },
  };
  const { store, calls, uploads } = fakeStore();
  const { log, of } = recordingLog();

  assertEquals(await shareOf(watched, store, log).gif(info.url, 1), GIF_PUBLISHED);
  assertEquals(mediaCalls, [`probe ${info.url}`, `gif ${info.url}`]);
  assertEquals(calls, [`has ${GIF}`, 'list', `put ${GIF} as image/avif`]);
  assertEquals(uploads.get(GIF), { path: `${seenDir}/v.avif`, contentType: 'image/avif' });
  assert(seenDir);
  assertEquals(await Deno.stat(seenDir).catch(() => 'removed'), 'removed');
  assertEquals(of('info').map(([, message]) => message), [
    `published ${GIF} (0.0 MB) from ${info.url}`,
  ]);
});

Deno.test('share: gif skips the download when the animation is stored', async () => {
  const { media, calls: mediaCalls } = fakeMedia();
  const { store, calls } = fakeStore([GIF]);

  assertEquals(await shareOf(media, store).gif(info.url, 1), GIF_PUBLISHED);
  assertEquals(calls, [`has ${GIF}`]);
  assertEquals(mediaCalls, [`probe ${info.url}`]);
});

Deno.test('share: a video and its animation are stored apart, and neither stands in for the other', async () => {
  const { media, calls: mediaCalls } = fakeMedia();
  const { store } = fakeStore([PAGE, VIDEO, POSTER]);
  const share = shareOf(media, store);

  assertEquals(await share.gif(info.url, 1), GIF_PUBLISHED);
  assertEquals(await share.video(info.url, 1), PUBLISHED);
  assertEquals(mediaCalls, [`probe ${info.url}`, `gif ${info.url}`, `probe ${info.url}`]);
});

Deno.test('share: a failed gif rejects with its own reason and is logged once', async () => {
  const { media } = fakeMedia();
  const { store, calls } = fakeStore();
  const { log, of } = recordingLog();
  const share = shareOf(
    { ...media, gif: () => Promise.reject(new Error('The clip is 12:00 long')) },
    store,
    log,
  );

  await assertRejects(() => share.gif(info.url, 1), Error, 'The clip is 12:00 long');
  await assertRejects(() => share.gif(info.url, 1), Error, 'The clip is 12:00 long'); // remembered
  assertEquals(calls, [`has ${GIF}`]);
  assertEquals(of('error').map(([, message]) => message), [
    `publishing ${GIF} from ${info.url} failed`,
  ]);
});

Deno.test('share: video skips the download when the page and its video exist', async () => {
  const { media, calls: mediaCalls } = fakeMedia();
  const { store, calls } = fakeStore([PAGE, VIDEO]);

  assertEquals(await shareOf(media, store).video(info.url, 1), PUBLISHED);
  assertEquals(calls, [`has ${PAGE}`, `has ${VIDEO}`]);
  assertEquals(mediaCalls, [`probe ${info.url}`]);
});

Deno.test('share: a page whose video has expired is done again', async () => {
  const { media, calls: mediaCalls } = fakeMedia();
  const { store, calls } = fakeStore([PAGE, POSTER]);

  assertEquals(await shareOf(media, store).video(info.url, 1), PUBLISHED);
  assertEquals(mediaCalls, [`probe ${info.url}`, `video ${info.url}`, 'poster /v.mp4']);
  assertEquals(calls.filter((call) => call.startsWith('put')).length, 3);
});

Deno.test('share: a video without its page is an upload that stopped halfway, and is done again', async () => {
  const { media, calls: mediaCalls } = fakeMedia();
  const { store, calls } = fakeStore([VIDEO, POSTER]);

  assertEquals(await shareOf(media, store).video(info.url, 1), PUBLISHED);
  assertEquals(mediaCalls, [`probe ${info.url}`, `video ${info.url}`, 'poster /v.mp4']);
  assertEquals(calls.at(-1), `put ${PAGE} as text/html; charset=utf-8`);
});

Deno.test('share: video downloads into a temp dir and stores the video, the poster, then the page', async () => {
  let seenDir = '';
  const { media } = fakeMedia((asked, dir) => {
    seenDir = dir;
    return videoOf(42)(asked, dir);
  });
  const { store, calls, uploads } = fakeStore();
  const { log, of } = recordingLog();

  assertEquals(await shareOf(media, store, log).video(info.url, 1), PUBLISHED);
  assertEquals(calls, [
    `has ${PAGE}`,
    'list',
    `put ${VIDEO} as video/mp4`,
    `put ${POSTER} as image/jpeg`,
    `put ${PAGE} as text/html; charset=utf-8`,
  ]);
  assertEquals(uploads.get(VIDEO), { path: `${seenDir}/v.mp4`, contentType: 'video/mp4' });
  assertEquals(uploads.get(POSTER), { path: `${seenDir}/v.jpg`, contentType: 'image/jpeg' });

  // The page points at the two objects stored beside it, with the finished file's dimensions.
  const page = uploads.get(PAGE);
  assert(page && 'text' in page);
  for (
    const tag of [
      `<meta property="og:video" content="https://v.example.com/${VIDEO}">`,
      `<meta property="og:image" content="https://v.example.com/${POSTER}">`,
      '<meta property="og:video:width" content="1920">',
      '<meta property="og:video:height" content="800">',
      '<title>A video</title>',
    ]
  ) assertStringIncludes(page.text, tag);

  assert(seenDir);
  assertEquals(await Deno.stat(seenDir).catch(() => 'removed'), 'removed');
  assertEquals(of('info').map(([, message]) => message), [
    `published ${PAGE} (0.0 MB) from ${info.url}`,
  ]);
});

Deno.test('share: the video is asked for at the size Discord plays from a link', async () => {
  const budgets: Budget[] = [];
  const { media } = fakeMedia();
  const sized: Media = {
    ...media,
    video: (asked, dir, budget, speed) => {
      budgets.push(budget);
      return media.video(asked, dir, budget, speed);
    },
  };
  assertEquals(await shareOf(sized, fakeStore().store).video(info.url, 1), PUBLISHED);
  assertEquals(budgets, [LINK_BUDGET]);
});

Deno.test('share: a video that does not fit is not stored', async () => {
  const tooBig = new Error('The video came out at 600.0 MB, and Discord plays nothing over it.');
  const { store, calls } = fakeStore();
  const share = shareOf(fakeMedia(() => Promise.reject(tooBig)).media, store);

  await assertRejects(() => share.video(info.url, 1), Error, tooBig.message);
  assertEquals(calls, [`has ${PAGE}`]);
});

Deno.test('share: concurrent publishes share one download, and each gets its own title', async () => {
  const gate = Promise.withResolvers<void>();
  const { media, calls: mediaCalls } = fakeMedia(async (asked, dir) => {
    await gate.promise;
    return videoOf(1)(asked, dir);
  });
  const { store, calls } = fakeStore();
  const share = shareOf(media, store);

  const first = share.video(info.url, 1);
  // The same video under another address: the key is what the site says it is.
  const second = share.video('https://youtu.be/abc', 1);
  gate.resolve();
  assertEquals(await Promise.all([first, second]), [PUBLISHED, PUBLISHED]);
  assertEquals(mediaCalls.filter((call) => call.startsWith('video')), [`video ${info.url}`]);
  assertEquals(calls.filter((call) => call.startsWith('put')).length, 3);
});

Deno.test('share: a failed publish rejects for its waiters and is logged once', async () => {
  const { media } = fakeMedia(() => Promise.reject(new Error('yt-dlp exploded')));
  const { log, of } = recordingLog();
  const share = shareOf(media, fakeStore().store, log);

  await assertRejects(() => share.video(info.url, 1), Error, 'yt-dlp exploded');
  await assertRejects(() => share.video(info.url, 1), Error, 'yt-dlp exploded'); // remembered
  assertEquals(of('error').map(([, message]) => message), [
    `publishing ${PAGE} from ${info.url} failed`,
  ]);
});

Deno.test('share: a publish the network failed is not remembered, so the next ask tries again', async () => {
  const timedOut =
    "yt-dlp exited with code 1\nERROR: [twitter] 1: Unable to download JSON metadata: 'Connection to x.com timed out.' (caused by TransportError('timed out'))";
  let attempts = 0;
  const { media } = fakeMedia((...args) => {
    attempts += 1;
    return attempts === 1 ? Promise.reject(new Error(timedOut)) : videoOf(42)(...args);
  });
  const share = shareOf(media, fakeStore().store, recordingLog().log);

  await assertRejects(() => share.video(info.url, 1), Error, 'timed out');
  assertEquals(await share.video(info.url, 1), PUBLISHED);
  assertEquals(attempts, 2);
});

Deno.test('share: a probe that fails is the caller\u2019s to report, and nothing is stored', async () => {
  const { media } = fakeMedia();
  const { store, calls } = fakeStore();
  const share = shareOf(
    { ...media, probe: () => Promise.reject(new Error('no such video')) },
    store,
  );

  await assertRejects(() => share.video(info.url, 1), Error, 'no such video');
  assertEquals(calls, []);
});

Deno.test('share: a store failure is reported as that and nothing more, with the original as its cause', async (t) => {
  const broken = new Error('R2 PUT k failed with 403: <Error>acct bucket</Error>');
  const stores: ReadonlyArray<readonly [string, Partial<Store>]> = [
    ['has', { has: () => Promise.reject(broken) }],
    ['list', { list: () => Promise.reject(broken) }],
    ['remove', { remove: () => Promise.reject(broken) }],
    ['put', { put: () => Promise.reject(broken) }],
    // The video and the poster went up; the page did not.
    ['put of the page', {
      put: (key) => key === PAGE ? Promise.reject(broken) : Promise.resolve(),
    }],
  ];
  // An old video fills the store, so every publish has to remove it first.
  const full: StoredObject = { key: 'video/old-1.mp4', bytes: 1_000_000, storedAt: 1 };
  for (const [name, failing] of stores) {
    await t.step(name, async () => {
      const store = { ...fakeStore([full]).store, ...failing };
      const share = shareOf(fakeMedia().media, store, recordingLog().log, 1_000_000);
      const error = await assertRejects(() => share.video(info.url, 1), Error);
      assertEquals(error.message, 'Storage is unavailable');
      assertEquals(error.cause, broken);
    });
  }
});

Deno.test('isOwn: only what is under the folders the bot publishes to', () => {
  const cases: ReadonlyArray<readonly [string, boolean]> = [
    ['video/youtube-abc', true],
    ['video/youtube-abc.mp4', true],
    ['gif/youtube-abc.avif', true],
    ['videos/holiday.mp4', false],
    ['backup/video/youtube-abc.mp4', false],
    ['gif', false],
    ['notes.txt', false],
  ];
  for (const [key, expected] of cases) assertEquals(isOwn(key), expected, key);
});

Deno.test('share: the oldest publish makes way when a new one would not fit', async () => {
  const { store, calls, keys } = fakeStore([
    { key: 'backup.zip', bytes: 400_000, storedAt: 0 },
    { key: 'video/old-1', bytes: 1_000, storedAt: 1 },
    { key: 'video/old-1.mp4', bytes: 300_000, storedAt: 1 },
    { key: 'video/old-1.jpg', bytes: 9_000, storedAt: 1 },
    { key: 'gif/newer-2.avif', bytes: 200_000, storedAt: 2 },
  ]);
  const { log, of } = recordingLog();
  const share = shareOf(fakeMedia(videoOf(150_000)).media, store, log, 1_000_000);

  // 910 kB held and about 151 kB to come: the old video goes, the newer GIF and the file
  // that is not the bot's stay.
  assertEquals(await share.video(info.url, 1), PUBLISHED);
  assertEquals(calls, [
    `has ${PAGE}`,
    'list',
    'remove video/old-1',
    'remove video/old-1.mp4',
    'remove video/old-1.jpg',
    `put ${VIDEO} as video/mp4`,
    `put ${POSTER} as image/jpeg`,
    `put ${PAGE} as text/html; charset=utf-8`,
  ]);
  assertEquals(keys(), ['backup.zip', 'gif/newer-2.avif', VIDEO, POSTER, PAGE]);
  assertEquals(of('info').map(([, message]) => message), [
    'made room for 0.2 MB by removing video/old-1, video/old-1.mp4, video/old-1.jpg',
    `published ${PAGE} (0.1 MB) from ${info.url}`,
  ]);
});

Deno.test('share: nothing is stored when there is no room to make', async () => {
  const { store, calls } = fakeStore([{ key: 'backup.zip', bytes: 990_000, storedAt: 0 }]);
  const share = shareOf(fakeMedia(videoOf(150_000)).media, store, recordingLog().log, 1_000_000);

  const error = await assertRejects(
    () => share.video(info.url, 1),
    Error,
    'Storage is unavailable',
  );
  assert(error.cause instanceof Error);
  assertStringIncludes(error.cause.message, 'No room for 0.2 MB within 1.0 MB');
  assertEquals(calls, [`has ${PAGE}`, 'list']);
});

Deno.test('share: uploads take turns, so each measures the store after the one before it', async () => {
  const { media } = fakeMedia(videoOf(300_000));
  // Two different videos: the site's id is the last letter of the address.
  const sites: Media = {
    ...media,
    probe: (url) => Promise.resolve({ ...info, url, id: url.slice(-1) }),
  };
  const { store, calls, keys } = fakeStore(
    [{ key: 'video/old-1.mp4', bytes: 500_000, storedAt: 1 }],
    (upload) => upload.contentType === 'video/mp4' ? 300_000 : 0,
  );
  // Nothing is stored until the gate opens, which holds the first upload in the middle of
  // its turn for as long as the second needs to catch up.
  const gate = Promise.withResolvers<void>();
  const held: Store = {
    ...store,
    put: async (key, upload) => {
      await gate.promise;
      await store.put(key, upload);
    },
  };
  const share = shareOf(sites, held, recordingLog().log, 1_000_000);

  // Either fits beside the old video and both together do not. Measured at the same moment,
  // each would find room and the store would end up over its limit.
  const both = Promise.all([
    share.video('https://x.example/a', 1),
    share.video('https://x.example/b', 1),
  ]);
  await delay(50);
  assertEquals(calls.filter((call) => call === 'list').length, 1);
  gate.resolve();
  await both;
  assertEquals(calls.filter((call) => call.startsWith('remove')), ['remove video/old-1.mp4']);
  assertEquals(keys().includes('video/old-1.mp4'), false);
  assertEquals(keys().filter((key) => key.endsWith('.mp4')).length, 2);
});

Deno.test('videoKeys, gifKey and titleAt: another speed is another video, in a folder named for it', () => {
  const source = { extractor: 'youtube', id: 'abc' };
  const cases: ReadonlyArray<readonly [number, string, string, string]> = [
    [1, 'video/youtube-abc', 'gif/youtube-abc.avif', 'A video'],
    [2, 'video/2x/youtube-abc', 'gif/2x/youtube-abc.avif', 'A video (2x)'],
    [0.5, 'video/0.5x/youtube-abc', 'gif/0.5x/youtube-abc.avif', 'A video (0.5x)'],
    [1.25, 'video/1.25x/youtube-abc', 'gif/1.25x/youtube-abc.avif', 'A video (1.25x)'],
  ];
  for (const [speed, page, gif, title] of cases) {
    assertEquals(videoKeys(source, speed), { page, video: `${page}.mp4`, poster: `${page}.jpg` });
    assertEquals(gifKey(source, speed), gif);
    assertEquals(titleAt('A video', speed), title);
    // Whatever the speed, it is the bot's own and may be removed to make room.
    for (const key of [page, `${page}.mp4`, `${page}.jpg`, gif]) assert(isOwn(key), key);
  }
});

Deno.test('share: a video at another speed is made at that speed and stored apart from the one already there', async () => {
  const { media, calls: mediaCalls } = fakeMedia();
  const speeds: number[] = [];
  const watched: Media = {
    ...media,
    video: (asked, dir, budget, speed) => {
      speeds.push(speed);
      return media.video(asked, dir, budget, speed);
    },
  };
  // The video as it was made is in the store, and is not what was asked for.
  const { store, calls, uploads } = fakeStore([PAGE, VIDEO, POSTER]);
  const share = shareOf(watched, store);

  const fast = 'video/2x/youtube-abc';
  assertEquals(await share.video(info.url, 2), {
    title: 'A video (2x)',
    url: `https://v.example.com/${fast}`,
  });
  assertEquals(speeds, [2]);
  assertEquals(mediaCalls, [`probe ${info.url}`, `video ${info.url}`, 'poster /v.mp4']);
  assertEquals(calls.filter((call) => call.startsWith('put')), [
    `put ${fast}.mp4 as video/mp4`,
    `put ${fast}.jpg as image/jpeg`,
    `put ${fast} as text/html; charset=utf-8`,
  ]);
  // The page is about the fast one: its title says so, and it plays the fast file.
  const page = uploads.get(fast);
  assert(page && 'text' in page);
  assertStringIncludes(page.text, '<title>A video (2x)</title>');
  assertStringIncludes(
    page.text,
    `<meta property="og:video" content="https://v.example.com/${fast}.mp4">`,
  );

  // Asked for again, neither is made again.
  assertEquals(await share.video(info.url, 2), {
    title: 'A video (2x)',
    url: `https://v.example.com/${fast}`,
  });
  assertEquals(await share.video(info.url, 1), PUBLISHED);
  assertEquals(speeds, [2]);
});

Deno.test('share: a GIF at another speed is made at that speed and stored under it', async () => {
  const { media } = fakeMedia();
  const speeds: number[] = [];
  const watched: Media = {
    ...media,
    gif: (asked, dir, speed) => {
      speeds.push(speed);
      return media.gif(asked, dir, speed);
    },
  };
  const { store, keys } = fakeStore([GIF]);
  const share = shareOf(watched, store);

  const slow = 'gif/0.5x/youtube-abc.avif';
  assertEquals(await share.gif(info.url, 0.5), {
    title: 'A video (0.5x)',
    url: `https://v.example.com/${slow}`,
  });
  assertEquals(await share.gif(info.url, 1), GIF_PUBLISHED);
  assertEquals(speeds, [0.5]);
  assertEquals(keys(), [GIF, slow]);
});

Deno.test('share: what picks a video out of a torrent reaches the probe, and each video is published as its own', async () => {
  const hash = 'a'.repeat(40);
  const magnet = `magnet:?xt=urn:btih:${hash}`;
  const picks: Array<string | undefined> = [];
  const { media } = fakeMedia();
  const torrent: Media = {
    ...media,
    probe: (url, file) => {
      picks.push(file);
      const index = file ?? '1';
      return Promise.resolve({
        url,
        extractor: 'torrent',
        id: `${hash}-${index}`,
        title: `Episode ${index}`,
      });
    },
  };
  const { store, keys } = fakeStore();
  const { log, of } = recordingLog();
  const share = shareOf(torrent, store, log);

  // The trackers of a link are long, and say nothing the hash does not.
  const tracked = `${magnet}&tr=udp%3A%2F%2Ftracker.example.org%3A1337%2Fannounce`;
  assertEquals(await share.video(tracked, 1, '2'), {
    title: 'Episode 2',
    url: `https://v.example.com/video/torrent-${hash}-2`,
  });
  assertEquals(of('info').at(-1), [
    'info',
    `published video/torrent-${hash}-2 (0.0 MB) from ${magnet}`,
  ]);
  assertEquals(await share.gif(magnet, 1, '3'), {
    title: 'Episode 3',
    url: `https://v.example.com/gif/torrent-${hash}-3.avif`,
  });
  await share.video(magnet, 1);
  assertEquals(picks, ['2', '3', undefined]);
  assertEquals(keys().filter((key) => key.endsWith('.mp4')), [
    `video/torrent-${hash}-2.mp4`,
    `video/torrent-${hash}-1.mp4`,
  ]);
});

Deno.test('share: a video that fits is handed back as a file, and nothing is stored', async () => {
  const sizes: number[] = [];
  const { media, calls: mediaCalls } = fakeMedia(writtenVideo(42));
  const { store, calls } = fakeStore();
  const { log, of } = recordingLog();

  const shared = await shareOf(media, store, log).video(info.url, 1, undefined, (bytes) => {
    sizes.push(bytes);
    return true;
  });
  assert('file' in shared);
  assertEquals(shared.title, 'A video');
  assertEquals([shared.file.name, shared.file.blob.size], ['youtube-abc.mp4', 42]);
  // Asked once, of the finished file.
  assertEquals(sizes, [42]);
  // No poster and no page: those are what a link is made of.
  assertEquals(mediaCalls, [`probe ${info.url}`, `video ${info.url}`]);
  assertEquals(calls, [`has ${PAGE}`]);
  assertEquals(of('info').map(([, message]) => message), [
    `${PAGE} (0.0 MB) from ${info.url} fits as a file, and is not stored`,
  ]);
});

Deno.test('share: a video that does not fit is stored and linked', async () => {
  const { media } = fakeMedia(writtenVideo(42));
  const { store, calls } = fakeStore();

  const tooBig = (bytes: number) => bytes < 42;
  assertEquals(await shareOf(media, store).video(info.url, 1, undefined, tooBig), PUBLISHED);
  assertEquals(calls.filter((call) => call.startsWith('put')).length, 3);
});

Deno.test('share: what is in the store is linked without asking whether it fits', async () => {
  const { media, calls: mediaCalls } = fakeMedia();
  const notAsked = () => {
    throw new Error('not asked');
  };

  const videos = shareOf(media, fakeStore([PAGE, VIDEO]).store);
  assertEquals(await videos.video(info.url, 1, undefined, notAsked), PUBLISHED);
  const gifs = shareOf(media, fakeStore([GIF]).store);
  assertEquals(await gifs.gif(info.url, 1, undefined, notAsked), GIF_PUBLISHED);
  assertEquals(mediaCalls, [`probe ${info.url}`, `probe ${info.url}`]);
});

Deno.test('share: a GIF that fits is handed back as a file, and one that does not is stored', async () => {
  const written: Media = {
    ...fakeMedia().media,
    gif: async (_info, dir) => {
      const path = join(dir, 'youtube-abc.avif');
      await Deno.writeFile(path, new Uint8Array(9));
      return { path, bytes: 9 };
    },
  };
  const { store, calls } = fakeStore();
  const share = shareOf(written, store);

  const shared = await share.gif(info.url, 1, undefined, (bytes) => bytes <= 9);
  assert('file' in shared);
  assertEquals([shared.file.name, shared.file.blob.size], ['youtube-abc.avif', 9]);
  assertEquals(calls, [`has ${GIF}`]);

  assertEquals(await share.gif(info.url, 1, undefined, (bytes) => bytes < 9), GIF_PUBLISHED);
  assertEquals(calls.at(-1), `put ${GIF} as image/avif`);
});

Deno.test('share: a file is shared by those who asked while it was made, and kept for nobody after', async () => {
  const gate = Promise.withResolvers<void>();
  const { media, calls: mediaCalls } = fakeMedia(async (asked, dir) => {
    await gate.promise;
    return writtenVideo(5)(asked, dir);
  });
  const share = shareOf(media, fakeStore().store);
  const made = () => mediaCalls.filter((call) => call.startsWith('video')).length;
  const fits = () => true;

  const first = share.video(info.url, 1, undefined, fits);
  const second = share.video('https://youtu.be/abc', 1, undefined, fits);
  gate.resolve();
  const [one, other] = await Promise.all([first, second]);
  assert('file' in one && 'file' in other);
  assertStrictEquals(one.file, other.file);
  assertEquals(made(), 1);

  // Remembering it would be holding the whole file in memory.
  await share.video(info.url, 1, undefined, fits);
  assertEquals(made(), 2);
});
