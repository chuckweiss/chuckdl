import { assert, assertEquals, assertRejects, assertStrictEquals } from '@std/assert';
import { createShare, objectKey } from './share.ts';
import type { Encoding, Logger, Media, MediaFile, Store, VideoInfo } from './types.ts';

const info: VideoInfo = {
  url: 'https://www.youtube.com/watch?v=abc',
  extractor: 'youtube',
  id: 'abc',
  title: 'A video',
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

const H265: Encoding = { codec: 'h265', quality: 'low' };
const KEY = 'youtube-abc-h265-low.mp4';
const VIDEO_URL = `https://v.example.com/${KEY}`;

const fakeStore = (existing: readonly string[] = []) => {
  const keys = new Set(existing);
  const calls: string[] = [];
  const store: Store = {
    has: (key) => {
      calls.push(`has ${key}`);
      return Promise.resolve(keys.has(key));
    },
    put: (key, file) => {
      calls.push(`put ${key} ${file.bytes}`);
      keys.add(key);
      return Promise.resolve();
    },
    url: (key) => `https://v.example.com/${key}`,
  };
  return { store, calls };
};

const shareOf = (media: Media, store: Store, log: Logger = recordingLog().log) =>
  createShare({ media, encoding: H265, store, log });

type VideoTask = (url: string, dir: string) => Promise<MediaFile>;

const fakeMedia = (video: VideoTask, probe?: (url: string) => Promise<VideoInfo>) => {
  const calls: string[] = [];
  const media: Media = {
    probe: (url) => {
      calls.push(`probe ${url}`);
      return probe ? probe(url) : Promise.resolve({ ...info, url });
    },
    video: (url, dir) => {
      calls.push(`video ${url}`);
      return video(url, dir);
    },
    gif: () => Promise.reject(new Error('not used')),
  };
  return { media, calls };
};

const fileOf = (bytes: number): VideoTask => (_url, dir) =>
  Promise.resolve({ path: `${dir}/video.mp4`, bytes });

Deno.test('objectKey: extractor, id and encoding, made URL- and S3-safe', () => {
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ['youtube', 'dQw4w9WgXcQ', 'youtube-dQw4w9WgXcQ-h265-low.mp4'],
    ['Youtube', 'a-b_c', 'youtube-a-b_c-h265-low.mp4'],
    ['twitter:broadcast', '1/2?x', 'twitter_broadcast-1_2_x-h265-low.mp4'],
    ['TikTok', '7.3 é', 'tiktok-7_3__-h265-low.mp4'],
  ];
  for (const [extractor, id, expected] of cases) {
    assertEquals(objectKey({ ...info, extractor, id }, H265), expected);
  }
  // The same video in another codec is another object, so a change of codec never serves old files.
  assertEquals(objectKey(info, { codec: 'h264', quality: 'low' }), 'youtube-abc-h264-low.mp4');
});

Deno.test('share: videoUrl is where the store serves the object key', () => {
  const share = shareOf(fakeMedia(fileOf(1)).media, fakeStore().store);
  assertEquals(share.videoUrl(info), VIDEO_URL);
});

Deno.test('share: probe is remembered', async () => {
  const { media, calls } = fakeMedia(fileOf(1));
  const share = shareOf(media, fakeStore().store);
  const [a, b] = await Promise.all([share.probe(info.url), share.probe(info.url)]);
  await share.probe(info.url);
  assertEquals(a, b);
  assertEquals(calls, [`probe ${info.url}`]);
});

Deno.test('share: publish skips the download when the object exists', async () => {
  const { media, calls: mediaCalls } = fakeMedia(fileOf(1));
  const { store, calls } = fakeStore([KEY]);
  const share = shareOf(media, store);

  assertEquals(await share.publish(info), VIDEO_URL);
  assertEquals(calls, [`has ${KEY}`]);
  assertEquals(mediaCalls, []);
});

Deno.test('share: publish downloads into a temp dir and uploads', async () => {
  let seenDir = '';
  const { media } = fakeMedia((_url, dir) => {
    seenDir = dir;
    return Promise.resolve({ path: `${dir}/v.mp4`, bytes: 42 });
  });
  const { store, calls } = fakeStore();
  const { log, of } = recordingLog();
  const share = shareOf(media, store, log);

  assertEquals(await share.publish(info), VIDEO_URL);
  assertEquals(calls, [`has ${KEY}`, `put ${KEY} 42`]);
  assert(seenDir);
  assertEquals(await Deno.stat(seenDir).catch(() => 'removed'), 'removed');
  assertEquals(of('warn'), []);
});

Deno.test('share: concurrent publishes share one download', async () => {
  const gate = Promise.withResolvers<void>();
  const { media, calls: mediaCalls } = fakeMedia(async (_url, dir) => {
    await gate.promise;
    return { path: `${dir}/v.mp4`, bytes: 1 };
  });
  const { store, calls } = fakeStore();
  const share = shareOf(media, store);

  const first = share.publish(info);
  const second = share.publish({ ...info, title: 'same video, other request' });
  assertStrictEquals(first, second);
  gate.resolve();
  await Promise.all([first, second]);
  assertEquals(mediaCalls, [`video ${info.url}`]);
  assertEquals(calls, [`has ${KEY}`, `put ${KEY} 1`]);
});

Deno.test('share: a failed publish rejects for its waiters and is logged once', async () => {
  const { media } = fakeMedia(() => Promise.reject(new Error('yt-dlp exploded')));
  const { log, of } = recordingLog();
  const share = shareOf(media, fakeStore().store, log);

  await assertRejects(() => share.publish(info), Error, 'yt-dlp exploded');
  await assertRejects(() => share.publish(info), Error, 'yt-dlp exploded'); // remembered
  assertEquals(of('error').length, 1);
});

Deno.test('share: a store failure is reported as that and nothing more, with the original as its cause', async (t) => {
  const broken = new Error('R2 PUT k failed with 403: <Error>acct bucket</Error>');
  const stores: ReadonlyArray<readonly [string, Partial<Store>]> = [
    ['has', { has: () => Promise.reject(broken) }],
    ['put', { put: () => Promise.reject(broken) }],
  ];
  for (const [name, failing] of stores) {
    await t.step(name, async () => {
      const share = shareOf(fakeMedia(fileOf(1)).media, { ...fakeStore().store, ...failing });
      const error = await assertRejects(() => share.publish(info), Error);
      assertEquals(error.message, 'Storage is unavailable');
      assertStrictEquals(error.cause, broken);
    });
  }
});

Deno.test('share: a publish failing after every waiter left is logged, never unhandled', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (event: PromiseRejectionEvent) => {
    unhandled.push(event.reason);
    event.preventDefault();
  };
  globalThis.addEventListener('unhandledrejection', onUnhandled);

  try {
    const gate = Promise.withResolvers<void>();
    const { media } = fakeMedia(async () => {
      await gate.promise;
      throw new Error('too late');
    });
    const { log, of } = recordingLog();
    const share = shareOf(media, fakeStore().store, log);

    // Two callers that start a publish and never look at the result again.
    share.publish(info);
    share.publish(info);
    // Control: proves the listener sees a rejection nobody handles.
    Promise.reject(new Error('control'));

    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assertEquals(of('error').map(([, message]) => message), [
      `publishing ${KEY} from https://www.youtube.com/watch?v=abc failed`,
    ]);
    assertEquals(unhandled.map((reason) => (reason as Error).message), ['control']);
  } finally {
    globalThis.removeEventListener('unhandledrejection', onUnhandled);
  }
});
