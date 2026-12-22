import { assertEquals, assertRejects } from '@std/assert';
import { asking } from './media.ts';
import type { Logger } from './types.ts';

const QUICK = { maxAttempts: 3, minTimeout: 1, jitter: 0 };
const URL = 'https://x.com/someone/status/1';

/** What yt-dlp said on 2026-12-22 when the name of X's video host did not resolve. */
const UNRESOLVED = new Error(
  "yt-dlp exited with code 1\nWARNING: [twitter] 1: Failed to download m3u8 information: HTTPSConnection(host='video.twimg.com', port=443): Failed to resolve 'video.twimg.com' ([Errno 11001] getaddrinfo failed)\nERROR: \n[download] Got error: HTTPSConnection(host='video.twimg.com', port=443): Failed to resolve 'video.twimg.com' ([Errno 11001] getaddrinfo failed). Giving up after 10 retries",
);

const recordingLog = () => {
  const warnings: string[] = [];
  const log: Logger = { info: () => {}, warn: (text) => void warnings.push(text), error: () => {} };
  return { log, warnings };
};

/** A task that fails with each of `failures` in turn, and then resolves. */
const failingFirst = (failures: readonly Error[]) => {
  let attempts = 0;
  const ask = (): Promise<string> => {
    const failure = failures[attempts];
    attempts += 1;
    return failure === undefined ? Promise.resolve('the video') : Promise.reject(failure);
  };
  return { ask, attempts: () => attempts };
};

Deno.test('asking asks again when yt-dlp failed, whatever for, and says so in the log', async () => {
  const { ask, attempts } = failingFirst([UNRESOLVED, new Error('something nobody listed')]);
  const { log, warnings } = recordingLog();

  assertEquals(await asking(URL, ask, log, QUICK), 'the video');
  assertEquals(attempts(), 3);
  // One line each, with the try, the site and the line of yt-dlp's that explains it.
  assertEquals(warnings, [
    `try 1 at ${URL} failed: [download] Got error: HTTPSConnection(host='video.twimg.com', port=443): Failed to resolve 'video.twimg.com' ([Errno 11001] getaddrinfo failed). Giving up after 10 retries`,
    `try 2 at ${URL} failed: something nobody listed`,
  ]);
});

Deno.test('asking gives up after three tries, with what yt-dlp said last', async () => {
  const last = new Error('the third failure');
  const { ask, attempts } = failingFirst([UNRESOLVED, UNRESOLVED, last, UNRESOLVED]);
  const { log, warnings } = recordingLog();

  assertEquals(await assertRejects(() => asking(URL, ask, log, QUICK)), last);
  assertEquals(attempts(), 3);
  assertEquals(warnings.length, 3);
});

Deno.test('asking does not ask again once the asking has taken its time', async () => {
  const { ask, attempts } = failingFirst([UNRESOLVED]);
  const { log, warnings } = recordingLog();

  assertEquals(await assertRejects(() => asking(URL, ask, log, QUICK, 0)), UNRESOLVED);
  assertEquals(attempts(), 1);
  assertEquals(warnings.length, 1);
});

Deno.test('asking keeps a long reason to a line of log', async () => {
  const { ask } = failingFirst([new Error(`yt-dlp exited with code 1\nERROR: ${'x'.repeat(900)}`)]);
  const { log, warnings } = recordingLog();

  await asking(URL, ask, log, QUICK);
  assertEquals(warnings.map((warning) => warning.length < 300), [true]);
});
