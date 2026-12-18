import { assert, assertEquals, assertRejects, assertStrictEquals } from '@std/assert';
import { createShare, objectKey } from './share.ts';
import type { Logger, Media, MediaFile, Storage, VideoInfo } from './types.ts';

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

const fakeStorage = (existing: readonly string[] = []) => {
  const keys = new Set(existing);
  const calls: string[] = [];
  const storage: Storage = {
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
  return { storage, calls };
};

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

Deno.test('objectKey: extractor and id, made URL- and S3-safe', () => {
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ['youtube', 'dQw4w9WgXcQ', 'youtube-dQw4w9WgXcQ.mp4'],
    ['Youtube', 'a-b_c', 'youtube-a-b_c.mp4'],
    ['twitter:broadcast', '1/2?x', 'twitter_broadcast-1_2_x.mp4'],
    ['TikTok', '7.3 é', 'tiktok-7_3__.mp4'],
  ];
  for (const [extractor, id, expected] of cases) {
    assertEquals(objectKey({ ...info, extractor, id }), expected);
  }
});

Deno.test('share: videoUrl is the storage url of the object key', () => {
  const share = createShare({
    media: fakeMedia(fileOf(1)).media,
    storage: fakeStorage().storage,
    log: recordingLog().log,
  });
  assertEquals(share.videoUrl(info), 'https://v.example.com/youtube-abc.mp4');
});

Deno.test('share: probe is remembered', async () => {
  const { media, calls } = fakeMedia(fileOf(1));
  const share = createShare({
    media,
    storage: fakeStorage().storage,
    log: recordingLog().log,
  });
  const [a, b] = await Promise.all([share.probe(info.url), share.probe(info.url)]);
  await share.probe(info.url);
  assertEquals(a, b);
  assertEquals(calls, [`probe ${info.url}`]);
});

Deno.test('share: publish skips the download when the object exists', async () => {
  const { media, calls: mediaCalls } = fakeMedia(fileOf(1));
  const { storage, calls } = fakeStorage(['youtube-abc.mp4']);
  const share = createShare({ media, storage, log: recordingLog().log });

  assertEquals(await share.publish(info), 'https://v.example.com/youtube-abc.mp4');
  assertEquals(calls, ['has youtube-abc.mp4']);
  assertEquals(mediaCalls, []);
});

Deno.test('share: publish downloads into a temp dir and uploads', async () => {
  let seenDir = '';
  const { media } = fakeMedia((_url, dir) => {
    seenDir = dir;
    return Promise.resolve({ path: `${dir}/v.mp4`, bytes: 42 });
  });
  const { storage, calls } = fakeStorage();
  const { log, of } = recordingLog();
  const share = createShare({ media, storage, log });

  assertEquals(await share.publish(info), 'https://v.example.com/youtube-abc.mp4');
  assertEquals(calls, ['has youtube-abc.mp4', 'put youtube-abc.mp4 42']);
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
  const { storage, calls } = fakeStorage();
  const share = createShare({ media, storage, log: recordingLog().log });

  const first = share.publish(info);
  const second = share.publish({ ...info, title: 'same video, other request' });
  assertStrictEquals(first, second);
  gate.resolve();
  await Promise.all([first, second]);
  assertEquals(mediaCalls, [`video ${info.url}`]);
  assertEquals(calls, ['has youtube-abc.mp4', 'put youtube-abc.mp4 1']);
});

Deno.test('share: a failed publish rejects for its waiters and is logged once', async () => {
  const { media } = fakeMedia(() => Promise.reject(new Error('yt-dlp exploded')));
  const { log, of } = recordingLog();
  const share = createShare({ media, storage: fakeStorage().storage, log });

  await assertRejects(() => share.publish(info), Error, 'yt-dlp exploded');
  await assertRejects(() => share.publish(info), Error, 'yt-dlp exploded'); // remembered
  assertEquals(of('error').length, 1);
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
    const share = createShare({ media, storage: fakeStorage().storage, log });

    // Two callers that start a publish and never look at the result again.
    share.publish(info);
    share.publish(info);
    // Control: proves the listener sees a rejection nobody handles.
    Promise.reject(new Error('control'));

    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assertEquals(of('error').map(([, message]) => message), [
      'publishing youtube-abc.mp4 from https://www.youtube.com/watch?v=abc failed',
    ]);
    assertEquals(unhandled.map((reason) => (reason as Error).message), ['control']);
  } finally {
    globalThis.removeEventListener('unhandledrejection', onUnhandled);
  }
});
