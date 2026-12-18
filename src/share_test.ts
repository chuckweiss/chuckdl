import { assert, assertEquals, assertRejects, assertStringIncludes } from '@std/assert';
import { HARD_LIMIT_BYTES } from './budget.ts';
import { createShare, gifKey, videoKeys } from './share.ts';
import type { Logger, Media, Store, Upload, VideoFile, VideoInfo } from './types.ts';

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

const fakeStore = (existing: readonly string[] = []) => {
  const keys = new Set(existing);
  const calls: string[] = [];
  const uploads = new Map<string, Upload>();
  const store: Store = {
    has: (key) => {
      calls.push(`has ${key}`);
      return Promise.resolve(keys.has(key));
    },
    put: (key, upload) => {
      calls.push(`put ${key} as ${upload.contentType}`);
      keys.add(key);
      uploads.set(key, upload);
      return Promise.resolve();
    },
    url: (key) => `https://v.example.com/${key}`,
  };
  return { store, calls, uploads };
};

const shareOf = (media: Media, store: Store, log: Logger = recordingLog().log) =>
  createShare({ media, store, log });

type VideoTask = (info: VideoInfo, dir: string) => Promise<VideoFile>;

const videoOf = (bytes: number): VideoTask => (_info, dir) =>
  Promise.resolve({
    path: `${dir}/v.mp4`,
    bytes,
    width: 1920,
    height: 800,
    durationSeconds: 60,
  });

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
    gif: (asked, dir) => {
      seenDir = dir;
      return media.gif(asked, dir);
    },
  };
  const { store, calls, uploads } = fakeStore();
  const { log, of } = recordingLog();

  assertEquals(await shareOf(watched, store, log).gif(info.url), GIF_PUBLISHED);
  assertEquals(mediaCalls, [`probe ${info.url}`, `gif ${info.url}`]);
  assertEquals(calls, [`has ${GIF}`, `put ${GIF} as image/avif`]);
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

  assertEquals(await shareOf(media, store).gif(info.url), GIF_PUBLISHED);
  assertEquals(calls, [`has ${GIF}`]);
  assertEquals(mediaCalls, [`probe ${info.url}`]);
});

Deno.test('share: a video and its animation are stored apart, and neither stands in for the other', async () => {
  const { media, calls: mediaCalls } = fakeMedia();
  const { store } = fakeStore([PAGE, VIDEO, POSTER]);
  const share = shareOf(media, store);

  assertEquals(await share.gif(info.url), GIF_PUBLISHED);
  assertEquals(await share.video(info.url), PUBLISHED);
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

  await assertRejects(() => share.gif(info.url), Error, 'The clip is 12:00 long');
  await assertRejects(() => share.gif(info.url), Error, 'The clip is 12:00 long'); // remembered
  assertEquals(calls, [`has ${GIF}`]);
  assertEquals(of('error').map(([, message]) => message), [
    `publishing ${GIF} from ${info.url} failed`,
  ]);
});

Deno.test('share: video skips the download when the page and its video exist', async () => {
  const { media, calls: mediaCalls } = fakeMedia();
  const { store, calls } = fakeStore([PAGE, VIDEO]);

  assertEquals(await shareOf(media, store).video(info.url), PUBLISHED);
  assertEquals(calls, [`has ${PAGE}`, `has ${VIDEO}`]);
  assertEquals(mediaCalls, [`probe ${info.url}`]);
});

Deno.test('share: a page whose video has expired is done again', async () => {
  const { media, calls: mediaCalls } = fakeMedia();
  const { store, calls } = fakeStore([PAGE, POSTER]);

  assertEquals(await shareOf(media, store).video(info.url), PUBLISHED);
  assertEquals(mediaCalls, [`probe ${info.url}`, `video ${info.url}`, 'poster /v.mp4']);
  assertEquals(calls.filter((call) => call.startsWith('put')).length, 3);
});

Deno.test('share: a video without its page is an upload that stopped halfway, and is done again', async () => {
  const { media, calls: mediaCalls } = fakeMedia();
  const { store, calls } = fakeStore([VIDEO, POSTER]);

  assertEquals(await shareOf(media, store).video(info.url), PUBLISHED);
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

  assertEquals(await shareOf(media, store, log).video(info.url), PUBLISHED);
  assertEquals(calls, [
    `has ${PAGE}`,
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

Deno.test('share: nothing over the hard limit is stored', async () => {
  const cases: ReadonlyArray<readonly [number, boolean]> = [
    [HARD_LIMIT_BYTES, true],
    [HARD_LIMIT_BYTES + 1, false],
  ];
  for (const [bytes, accepted] of cases) {
    const { store, calls } = fakeStore();
    const share = shareOf(fakeMedia(videoOf(bytes)).media, store);
    if (accepted) {
      assertEquals(await share.video(info.url), PUBLISHED);
      assertEquals(calls.length, 4);
    } else {
      await assertRejects(
        () => share.video(info.url),
        Error,
        'The video came out at 524.3 MB, and Discord plays nothing over 524.3 MB from a link.',
      );
      assertEquals(calls, [`has ${PAGE}`]);
    }
  }
});

Deno.test('share: concurrent publishes share one download, and each gets its own title', async () => {
  const gate = Promise.withResolvers<void>();
  const { media, calls: mediaCalls } = fakeMedia(async (asked, dir) => {
    await gate.promise;
    return videoOf(1)(asked, dir);
  });
  const { store, calls } = fakeStore();
  const share = shareOf(media, store);

  const first = share.video(info.url);
  // The same video under another address: the key is what the site says it is.
  const second = share.video('https://youtu.be/abc');
  gate.resolve();
  assertEquals(await Promise.all([first, second]), [PUBLISHED, PUBLISHED]);
  assertEquals(mediaCalls.filter((call) => call.startsWith('video')), [`video ${info.url}`]);
  assertEquals(calls.filter((call) => call.startsWith('put')).length, 3);
});

Deno.test('share: a failed publish rejects for its waiters and is logged once', async () => {
  const { media } = fakeMedia(() => Promise.reject(new Error('yt-dlp exploded')));
  const { log, of } = recordingLog();
  const share = shareOf(media, fakeStore().store, log);

  await assertRejects(() => share.video(info.url), Error, 'yt-dlp exploded');
  await assertRejects(() => share.video(info.url), Error, 'yt-dlp exploded'); // remembered
  assertEquals(of('error').map(([, message]) => message), [
    `publishing ${PAGE} from ${info.url} failed`,
  ]);
});

Deno.test('share: a probe that fails is the caller\u2019s to report, and nothing is stored', async () => {
  const { media } = fakeMedia();
  const { store, calls } = fakeStore();
  const share = shareOf(
    { ...media, probe: () => Promise.reject(new Error('no such video')) },
    store,
  );

  await assertRejects(() => share.video(info.url), Error, 'no such video');
  assertEquals(calls, []);
});

Deno.test('share: a store failure is reported as that and nothing more, with the original as its cause', async (t) => {
  const broken = new Error('R2 PUT k failed with 403: <Error>acct bucket</Error>');
  const stores: ReadonlyArray<readonly [string, Partial<Store>]> = [
    ['has', { has: () => Promise.reject(broken) }],
    ['put', { put: () => Promise.reject(broken) }],
    // The video and the poster went up; the page did not.
    ['put of the page', {
      put: (key) => key === PAGE ? Promise.reject(broken) : Promise.resolve(),
    }],
  ];
  for (const [name, failing] of stores) {
    await t.step(name, async () => {
      const share = shareOf(fakeMedia().media, { ...fakeStore().store, ...failing });
      const error = await assertRejects(() => share.video(info.url), Error);
      assertEquals(error.message, 'Storage is unavailable');
      assertEquals(error.cause, broken);
    });
  }
});
