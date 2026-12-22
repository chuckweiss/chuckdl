import { assertEquals, assertRejects } from '@std/assert';
import { reaching } from './media.ts';
import type { Logger } from './types.ts';
import { isNetworkFailure } from './ytdlp.ts';

const QUICK = { maxAttempts: 3, minTimeout: 1, jitter: 0, isRetriable: isNetworkFailure };
const URL = 'https://x.com/someone/status/1';

/** What yt-dlp said on 2026-12-22 when x.com did not answer. */
const TIMED_OUT = new Error(
  "yt-dlp exited with code 1\nERROR: [twitter] 1: Unable to download JSON metadata: (<HTTPSConnection(host='x.com', port=443) at 0x17335f02510>, 'Connection to x.com timed out. (connect timeout=20.0)') (caused by TransportError(\"(<HTTPSConnection(host='x.com', port=443) at 0x17335f02510>, 'Connection to x.com timed out. (connect timeout=20.0)')\"))",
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

Deno.test('reaching asks again when the network failed, and says so in the log', async () => {
  const { ask, attempts } = failingFirst([TIMED_OUT, TIMED_OUT]);
  const { log, warnings } = recordingLog();

  assertEquals(await reaching(URL, ask, log, QUICK), 'the video');
  assertEquals(attempts(), 3);
  assertEquals(warnings.length, 2);
  for (const warning of warnings) {
    // One line, short enough to read, that names the site and the reason.
    assertEquals(warning.includes('\n'), false);
    assertEquals(warning.startsWith(`yt-dlp could not reach ${URL}: ERROR: [twitter] 1: `), true);
    assertEquals(warning.length < 300, true);
  }
});

Deno.test('reaching gives up after three tries, with what yt-dlp said last', async () => {
  const { ask, attempts } = failingFirst([TIMED_OUT, TIMED_OUT, TIMED_OUT, TIMED_OUT]);
  const { log, warnings } = recordingLog();

  const error = await assertRejects(() => reaching(URL, ask, log, QUICK));
  assertEquals(error, TIMED_OUT);
  assertEquals(attempts(), 3);
  assertEquals(warnings.length, 3);
});

Deno.test('reaching does not ask again for what the site did answer', async () => {
  const gone = new Error(
    'yt-dlp exited with code 1\nERROR: [generic] 404: Unable to download webpage: HTTP Error 404: Not Found (caused by <HTTPError 404: Not Found>)',
  );
  const { ask, attempts } = failingFirst([gone, gone]);
  const { log, warnings } = recordingLog();

  await assertRejects(() => reaching(URL, ask, log, QUICK), Error, '404');
  assertEquals(attempts(), 1);
  assertEquals(warnings, []);
});
