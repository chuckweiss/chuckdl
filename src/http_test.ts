import { assert, assertEquals, assertFalse, assertStringIncludes } from '@std/assert';
import { createPageHandler, isCrawler, parseSource } from './http.ts';
import type { Logger, Share, VideoInfo } from './types.ts';

const KEY = 's3cret';
const ORIGIN = 'https://dl.example.com';

Deno.test('parseSource', async (t) => {
  const cases: ReadonlyArray<readonly [string, string | undefined]> = [
    [`/${KEY}/https://www.youtube.com/watch?v=abc`, 'https://www.youtube.com/watch?v=abc'],
    [`/${KEY}/https:/www.youtube.com/watch?v=abc`, 'https://www.youtube.com/watch?v=abc'],
    [`/${KEY}/https:www.youtube.com/watch?v=abc`, 'https://www.youtube.com/watch?v=abc'],
    [`/${KEY}/HTTP://example.com/a`, 'http://example.com/a'],
    [`/${KEY}/https%3A%2F%2Fyoutu.be%2Fabc`, 'https://youtu.be/abc'],
    [
      `/${KEY}/https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dabc`,
      'https://www.youtube.com/watch?v=abc',
    ],
    [`/${KEY}/youtu.be/abc`, 'https://youtu.be/abc'],
    [`/${KEY}/example.com:8443/a`, 'https://example.com:8443/a'],
    [`/${KEY}/https://x.com/u/status/1?_=2`, 'https://x.com/u/status/1'],
    [`/${KEY}/https://www.youtube.com/watch?v=abc&_=3`, 'https://www.youtube.com/watch?v=abc'],
    [
      `/${KEY}/https://www.youtube.com/watch?_=3&v=abc&t=1s`,
      'https://www.youtube.com/watch?v=abc&t=1s',
    ],
    [`/${KEY}/https://example.com/a?__=1&x_=2`, 'https://example.com/a?__=1&x_=2'],
    [`/${KEY}/https://example.com/a?q=a%20b+c`, 'https://example.com/a?q=a%20b+c'],
    [`/${KEY}/https://example.com/a%20b`, 'https://example.com/a%20b'],
    // A fragment is never part of the source, pasted encoded or not.
    [`/${KEY}/https%3A%2F%2Fexample.com%2Fa%3Fx%3D1%23frag?_=3`, 'https://example.com/a?x=1'],
    // Wrong or missing key.
    ['/wrong/https://www.youtube.com/watch?v=abc', undefined],
    [`/${KEY}x/https://youtu.be/abc`, undefined],
    ['/https://youtu.be/abc', undefined],
    [`/${KEY}`, undefined],
    ['/', undefined],
    // No usable URL.
    [`/${KEY}/`, undefined],
    [`/${KEY}/?v=abc`, undefined],
    [`/${KEY}/ftp://example.com/a`, undefined],
    [`/${KEY}/javascript:alert(1)`, undefined],
    [`/${KEY}/file:///C:/Windows`, undefined],
    [`/${KEY}/localhost/a`, undefined],
    [`/${KEY}/http://localhost:8080/a`, undefined],
    [`/${KEY}/https%3A%2F%2F%E0%A4%A`, undefined],
  ];
  for (const [path, expected] of cases) {
    await t.step(`${path} -> ${expected}`, () => {
      assertEquals(parseSource(new URL(`${ORIGIN}${path}`), KEY), expected);
    });
  }
});

Deno.test('isCrawler', () => {
  const discord = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)';
  assertEquals(isCrawler(discord), true);
  assertEquals(isCrawler('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0'), false);
  assertEquals(isCrawler(null), false);
});

// ---------------------------------------------------------------------------------------------

const SOURCE = 'https://www.youtube.com/watch?v=abc';
const VIDEO_URL = 'https://v.example.com/youtube-abc.mp4';
const CRAWLER_UA = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0';

const info: VideoInfo = {
  url: SOURCE,
  extractor: 'youtube',
  id: 'abc',
  title: 'A <video>',
  thumbnail: 'https://i.ytimg.com/vi/abc/hq.jpg',
  width: 1280,
  height: 720,
};

type Behaviour = 'done' | 'pending' | 'failed';

const never = <T>(): Promise<T> => new Promise<T>(() => {});

const outcome = <T>(behaviour: Behaviour, value: T, error: string): Promise<T> =>
  behaviour === 'done'
    ? Promise.resolve(value)
    : behaviour === 'failed'
    ? Promise.reject(new Error(`yt-dlp exited with code 1\nERROR: ${error}`))
    : never<T>();

const fakeShare = (probe: Behaviour, publish: Behaviour) => {
  const calls: string[] = [];
  const share: Share = {
    probe: (url) => {
      calls.push(`probe ${url}`);
      return outcome(probe, info, 'probe broke');
    },
    videoUrl: () => VIDEO_URL,
    publish: (published) => {
      calls.push(`publish ${published.id}`);
      return outcome(publish, VIDEO_URL, 'publish broke');
    },
  };
  return { share, calls };
};

const recordingLog = () => {
  const lines: string[] = [];
  const log: Logger = {
    info: (message) => void lines.push(`info ${message}`),
    warn: (message) => void lines.push(`warn ${message}`),
    error: (message) => void lines.push(`error ${message}`),
  };
  return { log, lines };
};

const request = (
  userAgent: string,
  path = `/${KEY}/${SOURCE}`,
  method = 'GET',
): Request => new Request(`${ORIGIN}${path}`, { method, headers: { 'User-Agent': userAgent } });

const WAIT = 30;

const handle = async (share: Share, req: Request) => {
  const { log, lines } = recordingLog();
  const handler = createPageHandler({
    share,
    key: KEY,
    log,
    crawlerWaitMs: WAIT,
    browserWaitMs: WAIT,
  });
  const response = await handler(req);
  const body = await response.text();
  return { response, body, lines };
};

type Expected = Readonly<
  { status: number; includes?: string; location?: string; retryAfter?: boolean }
>;

Deno.test('handler: crawler and browser against ready, pending and failed', async (t) => {
  const cases: ReadonlyArray<readonly [string, string, Behaviour, Behaviour, Expected]> = [
    ['crawler', CRAWLER_UA, 'done', 'done', {
      status: 200,
      includes: `<meta property="og:video" content="${VIDEO_URL}">`,
    }],
    ['crawler', CRAWLER_UA, 'done', 'pending', {
      status: 200,
      includes: '<meta property="og:video:width" content="1280">',
    }],
    ['crawler', CRAWLER_UA, 'done', 'failed', { status: 502 }],
    ['crawler', CRAWLER_UA, 'failed', 'done', { status: 502 }],
    ['crawler', CRAWLER_UA, 'pending', 'done', { status: 503, retryAfter: true }],
    ['browser', BROWSER_UA, 'done', 'done', { status: 302, location: VIDEO_URL }],
    ['browser', BROWSER_UA, 'done', 'pending', {
      status: 503,
      retryAfter: true,
      includes: 'http-equiv="refresh"',
    }],
    ['browser', BROWSER_UA, 'pending', 'done', {
      status: 503,
      retryAfter: true,
      includes: 'http-equiv="refresh"',
    }],
    ['browser', BROWSER_UA, 'done', 'failed', { status: 502, includes: 'ERROR: publish broke' }],
    ['browser', BROWSER_UA, 'failed', 'done', { status: 502, includes: 'ERROR: probe broke' }],
  ];
  for (const [who, userAgent, probe, publish, expected] of cases) {
    await t.step(`${who}, probe ${probe}, publish ${publish} -> ${expected.status}`, async () => {
      const { share } = fakeShare(probe, publish);
      const { response, body, lines } = await handle(share, request(userAgent));

      assertEquals(response.status, expected.status);
      assertEquals(response.headers.get('cache-control'), 'no-store');
      assertEquals(response.headers.get('location'), expected.location ?? null);
      assertEquals(response.headers.has('retry-after'), expected.retryAfter ?? false);
      if (expected.includes) assertStringIncludes(body, expected.includes);
      assertEquals(lines.length, 1);
      assertStringIncludes(lines[0] ?? '', `${who} ${expected.status} ${SOURCE}`);
      assertFalse(lines[0]?.includes(KEY));
    });
  }
});

Deno.test('handler: the crawler gets the embed with every Open Graph tag', async () => {
  const { body, response } = await handle(fakeShare('done', 'done').share, request(CRAWLER_UA));
  assertEquals(response.headers.get('content-type'), 'text/html; charset=utf-8');
  for (
    const tag of [
      '<meta property="og:type" content="video.other">',
      '<meta property="og:title" content="A &lt;video&gt;">',
      '<meta property="og:image" content="https://i.ytimg.com/vi/abc/hq.jpg">',
      '<meta property="og:video:type" content="video/mp4">',
      '<meta property="og:video:height" content="720">',
    ]
  ) {
    assertStringIncludes(body, tag);
  }
});

Deno.test('handler: starts the publish even when answering before it finishes', async () => {
  const { share, calls } = fakeShare('done', 'pending');
  await handle(share, request(BROWSER_UA));
  assertEquals(calls, [`probe ${SOURCE}`, 'publish abc']);
});

Deno.test('handler: wrong key is a bare 404 and touches nothing', async () => {
  const { share, calls } = fakeShare('done', 'done');
  const { response, body, lines } = await handle(share, request(BROWSER_UA, `/nope/${SOURCE}`));
  assertEquals(response.status, 404);
  assertEquals(body, 'Not found');
  assertEquals(response.headers.get('cache-control'), 'no-store');
  assertEquals(calls, []);
  assertFalse(lines.join('\n').includes('nope'));
});

Deno.test('handler: a right key with no usable URL is the same 404', async () => {
  const { response, body } = await handle(
    fakeShare('done', 'done').share,
    request(BROWSER_UA, `/${KEY}/ftp://example.com/a`),
  );
  assertEquals(response.status, 404);
  assertEquals(body, 'Not found');
});

Deno.test('handler: methods other than GET and HEAD are 405', async () => {
  const { share, calls } = fakeShare('done', 'done');
  const { response } = await handle(share, request(BROWSER_UA, undefined, 'POST'));
  assertEquals(response.status, 405);
  assertEquals(response.headers.get('allow'), 'GET, HEAD');
  assertEquals(response.headers.get('cache-control'), 'no-store');
  assertEquals(calls, []);
});

Deno.test('handler: HEAD gets the status and headers of GET without a body', async (t) => {
  const cases: ReadonlyArray<readonly [string, Behaviour, number]> = [
    [CRAWLER_UA, 'done', 200],
    [BROWSER_UA, 'done', 302],
    [BROWSER_UA, 'pending', 503],
  ];
  for (const [userAgent, publish, status] of cases) {
    await t.step(`${status}`, async () => {
      const get = await handle(fakeShare('done', publish).share, request(userAgent));
      const head = await handle(
        fakeShare('done', publish).share,
        request(userAgent, undefined, 'HEAD'),
      );
      assertEquals(head.response.status, status);
      assertEquals(head.body, '');
      assertEquals([...head.response.headers], [...get.response.headers]);
    });
  }
});

Deno.test('handler: probe time counts against the deadline', async () => {
  const wait = 300;
  const share: Share = {
    probe: () => new Promise((resolve) => setTimeout(() => resolve(info), 200)),
    videoUrl: () => VIDEO_URL,
    publish: () => never(),
  };
  const handler = createPageHandler({
    share,
    key: KEY,
    log: recordingLog().log,
    browserWaitMs: wait,
  });

  const started = performance.now();
  const response = await handler(request(BROWSER_UA));
  const elapsed = performance.now() - started;
  await response.body?.cancel();

  assertEquals(response.status, 503);
  // Restarting the wait after the probe would take about 500 ms.
  assert(elapsed < 450, `took ${elapsed} ms`);
});

Deno.test('handler: the error page shows the error itself, never what caused it', async () => {
  const share: Share = {
    probe: () => Promise.resolve(info),
    videoUrl: () => VIDEO_URL,
    publish: () =>
      Promise.reject(
        new Error('Storage is unavailable', {
          cause: new Error('error sending request for url (https://acct.r2.example/bucket/k)'),
        }),
      ),
  };
  const { response, body, lines } = await handle(share, request(BROWSER_UA));
  assertEquals(response.status, 502);
  assertStringIncludes(body, 'Could not get this video. Storage is unavailable');
  assertFalse(body.includes('acct'));
  assertFalse(lines.join('\n').includes('acct'));
});

Deno.test('handler: an unexpected error is a logged 500, never a throw', async () => {
  const share: Share = {
    probe: () => {
      throw new Error('bug');
    },
    videoUrl: () => VIDEO_URL,
    publish: () => never(),
  };
  const { response, body, lines } = await handle(share, request(BROWSER_UA));
  assertEquals(response.status, 500);
  assertEquals(response.headers.get('cache-control'), 'no-store');
  assertEquals(body, 'Internal error');
  assertEquals(lines.length, 1);
  assert(lines[0]?.startsWith('error browser 500'));
});
